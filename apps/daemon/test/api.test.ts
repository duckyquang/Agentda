import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { Agent, request, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, type ApprovalRequest, defaultPolicy, openDb, type Persona } from '@agentda/core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ControlApi } from '../src/api'
import type { Schedule } from '../src/schedule'
import type { Setup } from '../src/setup'

// SYNTHETIC: the requests, bots and cards are made up. The API runs for real
// on loopback, and nothing here reaches a model or a service.

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-api-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const persona = (id: string): Persona => ({
  id,
  dir: join(dir, id),
  name: id,
  prompt: '',
  provider: 'claude',
  providers: [{ provider: 'claude' }],
  allowMeteredFailover: false,
  policy: defaultPolicy(),
  tools: [],
  agentdaTools: true,
  browser: false,
  desktop: false,
  email: false,
  browserSurface: 'shadow',
  scope: [],
  routines: [],
  packs: [],
  coordinator: false,
  triggers: [],
  skills: [],
  code: false,
})

let n = 0
async function serve(over: Partial<ConstructorParameters<typeof ControlApi>[0]> = {}) {
  const db = openDb(join(dir, `api${n++}.db`))
  const queue = new ApprovalQueue(db, {})
  const sent: { bot: string; text: string; literal?: boolean; clientId?: string; card?: string }[] = []
  const deps: ConstructorParameters<typeof ControlApi>[0] = {
    db,
    queue,
    personas: () => [persona('chief')],
    pending: () => [],
    send: (bot, text, opts) => void sent.push({ bot, text, ...opts }),
    setMode: () => {},
    pause: () => {},
    isPaused: () => false,
    voiceNote: async () => 'transcript',
    createBot: (spec) => persona(spec.id),
    updateBot: (id) => persona(id),
    archiveBot: (id) => join(dir, '.trash', id),
    setToken: () => {},
    clearToken: () => {},
    tokenIds: () => [],
    reload: () => 1,
    packs: () => [],
    recordings: () => [],
    startRecording: async () => {},
    stopRecording: async () => ({ path: '', steps: 0, notes: [] }),
    discardRecording: async () => false,
    routineSteps: () => undefined,
    reviewRoutine: () => {},
    ...over,
  }
  const api = new ControlApi(deps)
  const port = await api.listen(0)
  const url = (p: string) => `http://127.0.0.1:${port}${p}`
  const auth = { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' }
  return { api, db, deps, queue, sent, url, auth }
}

describe('control API', () => {
  it('refuses every data route without the token — anything on the box could ask otherwise', async () => {
    const s = await serve()
    for (const path of ['/api/state', '/api/audit']) {
      expect((await fetch(s.url(path))).status).toBe(401)
    }
    expect((await fetch(s.url('/api/send'), { method: 'POST', body: '{}' })).status).toBe(401)
    // A wrong token is no better than none.
    expect((await fetch(s.url('/api/state'), { headers: { authorization: 'Bearer nope' } })).status).toBe(401)
    await s.api.close()
  })

  it('serves state with the token', async () => {
    const s = await serve()
    const body = await (await fetch(s.url('/api/state'), { headers: s.auth })).json()
    expect(body.bots[0]).toMatchObject({ id: 'chief', mode: 'ask' })
    await s.api.close()
  })

  it('accepts a send immediately rather than holding the request while a bot thinks', async () => {
    const s = await serve()
    const res = await fetch(s.url('/api/send'), {
      method: 'POST',
      headers: s.auth,
      body: JSON.stringify({ bot: 'chief', text: 'hello' }),
    })
    // 202: a turn can pause on an approval for as long as the human takes, so
    // the reply comes back on the event stream instead.
    expect(res.status).toBe(202)
    expect(s.sent).toEqual([{ bot: 'chief', text: 'hello' }])
    await s.api.close()
  })

  it('an approval tap from the desktop settles the same queue as Telegram', async () => {
    const s = await serve()
    let id = ''
    const q = new ApprovalQueue(s.db, { ask: (r) => void (id = r.id) })
    const api2 = new ControlApi({ ...s.deps, queue: q })
    const port = await api2.listen(0)
    const pending = q.request({ bot: 'chief', tool: 'mcp__x__send', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))

    await fetch(`http://127.0.0.1:${port}/api/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api2.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id, decision: 'allow' }),
    })
    await expect(pending).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })
    await api2.close()
    await s.api.close()
  })

  it('lets EventSource authenticate by query param, since it cannot set headers', async () => {
    const s = await serve()
    // Without this the browser's stream 401s and every reply is lost — the UI
    // looks alive and silently never updates.
    const res = await fetch(s.url(`/api/events?token=${s.api.token}`))
    expect(res.status).toBe(200)
    await res.body!.cancel()
    expect((await fetch(s.url('/api/events?token=wrong'))).status).toBe(401)
    await s.api.close()
  })

  it('refuses a non-loopback Host, so a rebinding page cannot read the token', async () => {
    const s = await serve()
    const port = Number(new URL(s.url('/')).port)
    // fetch forbids setting Host, so this needs a raw request.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/api/state', headers: { host: 'evil.example.com', ...s.auth } },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(403)
    await s.api.close()
  })

  it('survives a nonsense audit limit instead of taking the daemon down', async () => {
    const s = await serve()
    for (const q of ['abc', '-1', '999999']) {
      const res = await fetch(s.url(`/api/audit?limit=${q}`), { headers: s.auth })
      expect(res.status).toBe(200)
      expect((await res.json()).rows).toEqual([])
    }
    await s.api.close()
  })

  it('close() returns even with an open event stream', async () => {
    const s = await serve()
    const res = await fetch(s.url(`/api/events?token=${s.api.token}`))
    void res.body!.getReader().read()
    // server.close() waits on active connections and an SSE response never
    // ends on its own, so shutdown must end the streams itself.
    await expect(Promise.race([s.api.close(), new Promise((_, r) => setTimeout(() => r(new Error('hung')), 3000))]))
      .resolves.toBeUndefined()
  })

  it('streams events to a connected client', async () => {
    const s = await serve()
    const res = await fetch(s.url('/api/events'), { headers: s.auth })
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    expect(dec.decode((await reader.read()).value)).toContain(': connected') // stream is live
    s.api.emit('approval', { id: 'x1', bot: 'chief', tool: 'mcp__x__send' })
    const chunk = dec.decode((await reader.read()).value)
    expect(chunk).toContain('event: approval')
    expect(chunk).toContain('"id":"x1"')
    await reader.cancel()
    await s.api.close()
  })

  // A fetch-based reader gives up on a stream silent for 300 s, and what is
  // emitted while it reconnects is lost: a wait on a card is often that long.
  it('says something on a quiet stream every 25 s, without holding the process open, and stops when the stream does', async () => {
    const s = await serve()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const every = vi.spyOn(globalThis, 'setInterval')
    try {
      const res = await fetch(s.url('/api/events'), { headers: s.auth })
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      expect(dec.decode((await reader.read()).value)).toContain(': connected')
      const i = every.mock.calls.findIndex(([, ms]) => ms !== undefined && ms >= 25_000 && ms <= 30_000)
      expect(i).toBeGreaterThanOrEqual(0)
      expect((every.mock.results[i].value as NodeJS.Timeout).hasRef()).toBe(false)
      vi.advanceTimersByTime(30_000)
      expect(dec.decode((await reader.read()).value)).toBe(': ping\n\n')
      await reader.cancel()
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0))
    } finally {
      every.mockRestore()
      vi.useRealTimers()
      await s.api.close()
    }
  })

  it('goes on quietly when an event comes after close() ended the streams but before they closed, rather than write after the end, which crashes the daemon on its way out', async () => {
    const s = await serve()
    // The daemon handles no error on a stream. Watched here, a write after
    // the end fails this test, not the whole run a tick later.
    const errors: string[] = []
    const watch = (m: unknown) => void (m as { response: ServerResponse }).response.on('error', (e: NodeJS.ErrnoException) => errors.push(e.code ?? e.message))
    subscribe('http.server.request.start', watch)
    try {
      const res = await fetch(s.url('/api/events'), { headers: s.auth })
      const reader = res.body!.getReader()
      await reader.read()
      const closed = s.api.close()
      // A turn still streaming at shutdown does exactly this.
      s.api.emit('activity', { kind: 'text', text: 'late' })
      await closed
      await new Promise((r) => setTimeout(r, 50))
      expect(errors).toEqual([])
    } finally {
      unsubscribe('http.server.request.start', watch)
    }
  })
})

describe('persona management over the API', () => {
  it('creates, edits, and archives a bot, and reports a bad id as a 400', async () => {
    const created: string[] = []
    const patched: unknown[] = []
    const s = await serve({
      createBot: (spec) => {
        if (spec.id === 'Bad Id') throw new Error('bot id must be lowercase letters, digits or dashes (max 32)')
        created.push(spec.id)
        return persona(spec.id)
      },
      updateBot: (id, patch) => {
        patched.push({ id, patch })
        return persona(id)
      },
      archiveBot: (id) => `/tmp/.trash/${id}`,
    })

    const post = (path: string, body: unknown) =>
      fetch(s.url(path), { method: 'POST', headers: s.auth, body: JSON.stringify(body) })

    expect((await post('/api/bots', { id: 'scout', name: 'Scout' })).status).toBe(200)
    expect(created).toEqual(['scout'])

    const bad = await post('/api/bots', { id: 'Bad Id' })
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toMatch(/lowercase/)

    expect((await post('/api/bots/chief', { mode: 'auto', browser: true })).status).toBe(200)
    expect(patched).toEqual([{ id: 'chief', patch: { mode: 'auto', browser: true } }])

    const gone = await fetch(s.url('/api/bots/chief'), { method: 'DELETE', headers: s.auth })
    expect((await gone.json()).archivedTo).toContain('.trash')
  })

  it('serves the editor everything it needs, including the prompt', async () => {
    const p = { ...persona('chief'), prompt: 'You are Chief.', model: 'llama3.1:8b' }
    const s = await serve({ personas: () => [p], tokenIds: () => ['chief'] })
    const detail = await (await fetch(s.url('/api/bots/chief'), { headers: s.auth })).json()
    expect(detail).toMatchObject({ id: 'chief', prompt: 'You are Chief.', model: 'llama3.1:8b', ownIdentity: true })
    expect((await fetch(s.url('/api/bots/nobody'), { headers: s.auth })).status).toBe(404)
  })

  it('takes a bot token in and never hands one back out', async () => {
    const stored: Record<string, string> = {}
    const s = await serve({ setToken: (bot, token) => void (stored[bot] = token), tokenIds: () => Object.keys(stored) })
    await fetch(s.url('/api/bots/chief/token'), {
      method: 'POST',
      headers: s.auth,
      body: JSON.stringify({ token: '8123456789:AAHfake-token-material-that-is-long' }),
    })
    expect(stored.chief).toContain('8123456789')
    const state = await (await fetch(s.url('/api/state'), { headers: s.auth })).json()
    expect(JSON.stringify(state)).not.toContain('8123456789')
    expect(state.bots[0].ownIdentity).toBe(true)
  })

  it('rejects a token the registry would not accept, without pretending it worked', async () => {
    const s = await serve({
      setToken: () => {
        throw new Error('that does not look like a BotFather token (expected 123456789:AA...)')
      },
    })
    const r = await fetch(s.url('/api/bots/chief/token'), { method: 'POST', headers: s.auth, body: JSON.stringify({ token: 'nope' }) })
    expect(r.status).toBe(400)
    expect((await r.json()).error).toMatch(/BotFather/)
  })
})

describe('amendments and preview frames', () => {
  it('an amendment denies the call and hands the model the instruction', async () => {
    const s = await serve()
    const q = new ApprovalQueue(s.db, {})
    const api2 = new ControlApi({ ...s.deps, queue: q })
    const port = await api2.listen(0)
    const pending = q.request({ bot: 'chief', tool: 'mcp__email__email_send', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    const id = q.open()[0].id

    await fetch(`http://127.0.0.1:${port}/api/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api2.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id, decision: 'amend', instruction: 'cc anna@example.com' }),
    })
    const res = await pending
    expect(res.decision).toBe('deny')
    expect(res.source).toBe('human-text')
    expect(res.reason).toContain('cc anna@example.com')
    // Kept apart as well, for the note in the thread and the page that drew
    // the card: they say a change was asked for, and which.
    expect(res).toMatchObject({ by: 'desktop', amendment: 'cc anna@example.com' })
    await api2.close()
    await s.api.close()
  })

  it('refuses a preview frame that is not base64, since the page renders it into an img', async () => {
    const s = await serve()
    const post = (body: string) =>
      fetch(s.url('/api/preview/chief'), { method: 'POST', headers: { authorization: `Bearer ${s.api.token}` }, body })
    expect((await post('" onerror="alert(1)')).status).toBe(400)
    expect((await post('/9j/4AAQSkZJRg==')).status).toBe(200)
    await s.api.close()
  })

  // The page and the browser server keep their connection for the next
  // request. Left half read, a body over the cap held it: the next request
  // waited out the 5 s keep-alive timeout and was then reset.
  it('reads a frame or a recording over the cap to its end, so the next request on that connection is answered, and one for a bot that is not there too', async () => {
    const s = await serve()
    const port = Number(new URL(s.url('/')).port)
    const send = (agent: Agent, path: string, body?: string | Buffer) =>
      new Promise<number | string>((resolve) => {
        const req = request({ host: '127.0.0.1', port, path, agent, method: body ? 'POST' : 'GET', headers: s.auth }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        })
        req.setTimeout(2000, () => req.destroy(new Error('no answer in 2 s')))
        req.on('error', (err) => resolve(err.message))
        req.end(body)
      })
    for (const [path, body, status] of [
      ['/api/preview/chief', 'A'.repeat(4_200_000), 413],
      ['/api/voice?bot=chief', Buffer.alloc(26_000_000), 413],
      // Refused before a byte is read, which leaves the reading to Node.
      ['/api/voice?bot=nobody', Buffer.alloc(26_000_000), 404],
    ] as const) {
      const agent = new Agent({ keepAlive: true, maxSockets: 1 })
      expect(await send(agent, path, body), path).toBe(status)
      expect(await send(agent, '/api/state'), path).toBe(200)
      agent.destroy()
    }
    await s.api.close()
  })

  it('take over and hand back are readable by the browser server that has to obey them', async () => {
    const s = await serve()
    const control = (c: string) =>
      fetch(s.url('/api/preview/chief/control'), { method: 'POST', headers: s.auth, body: JSON.stringify({ control: c }) })
    const read = async () => (await (await fetch(s.url('/api/preview/chief/control'), { headers: s.auth })).json()).control

    expect(await read()).toBeNull()
    await control('take-over')
    expect(await read()).toBe('take-over')
    // A frame POST answers with the same state, so a working browser learns it
    // was taken over without a second request.
    const framed = await fetch(s.url('/api/preview/chief'), {
      method: 'POST',
      headers: { authorization: `Bearer ${s.api.token}` },
      body: '/9j/4AAQ',
    })
    expect((await framed.json()).control).toBe('take-over')
    await control('hand-back')
    expect(await read()).toBe('hand-back')
    await s.api.close()
  })
})

describe('what a credential is allowed to do', () => {
  it('serves both pages to anyone, because they are markup without the token, and keeps every route they call behind it but the one that trades a ticket for it', async () => {
    const s = await serve()
    // The page used to be served with the token substituted into it, and
    // without auth, so anything on the machine could read the secret that
    // answers approvals. Both pages are plain markup: a reload that lost its
    // ?token= still gets a page that can say which link to open, and the
    // chat page links to the control panel without the token in the address.
    for (const path of ['/', '/advanced', '/index.html']) {
      const page = await fetch(s.url(path))
      expect(page.status, path).toBe(200)
      expect((await page.text()).includes(s.api.token), path).toBe(false)
    }
    expect((await fetch(s.url('/api/state'))).status).toBe(401)
    expect((await fetch(s.url('/api/chat/chief'))).status).toBe(401)
    await s.api.close()
  })

  it('keeps the token it is given, so a restart does not strand the page that is open', async () => {
    const s = await serve({ token: 'f'.repeat(48) })
    expect(s.api.token).toBe('f'.repeat(48))
    expect(s.api.url()).toContain(`?token=${'f'.repeat(48)}`)
    expect((await fetch(s.url('/api/state'), { headers: { authorization: `Bearer ${'f'.repeat(48)}` } })).status).toBe(200)
    await s.api.close()
  })

  it('gives a bot’s browser its own credential, not the one that answers approvals', async () => {
    const s = await serve()
    const preview = new URL(s.api.previewUrl('chief')).searchParams.get('token')!
    // The URL goes into the environment of a subprocess running the bot's own
    // turn, so it must not be the key to the approval queue.
    expect(preview).not.toBe(s.api.token)

    const frame = (token: string, bot = 'chief') =>
      fetch(`${s.url(`/api/preview/${bot}`)}?token=${token}`, { method: 'POST', body: '/9j/4AAQ' })
    expect((await frame(preview)).status).toBe(200)
    // Its own bot only.
    expect((await frame(preview, 'scout')).status).toBe(401)
    await s.api.close()
  })

  it('a browser credential cannot approve, read the audit log, or take itself over', async () => {
    const s = await serve()
    const preview = new URL(s.api.previewUrl('chief')).searchParams.get('token')!
    const headers = { authorization: `Bearer ${preview}`, 'content-type': 'application/json' }

    // Not a valid credential for these routes at all, so they never see it.
    expect((await fetch(s.url('/api/approve'), { method: 'POST', headers, body: '{"id":"x","decision":"allow"}' })).status).toBe(401)
    expect((await fetch(s.url('/api/state'), { headers })).status).toBe(401)
    expect((await fetch(s.url('/api/audit'), { headers })).status).toBe(401)
    // Handing the page to a human is the human's call, not the browser's.
    const takeover = await fetch(s.url('/api/preview/chief/control'), { method: 'POST', headers, body: '{"control":"take-over"}' })
    expect(takeover.status).toBe(403)
    // Reading whether it has been taken over is exactly what it is for.
    expect((await fetch(s.url('/api/preview/chief/control'), { headers })).status).toBe(200)
    await s.api.close()
  })
})

// pnpm start --open hands its link to the program that opens a browser, whose
// command line every user of the machine can read. So that link carries a
// ticket, and the page trades it for the token.
describe('the ticket in the link --open hands the browser', () => {
  const trade = (s: Awaited<ReturnType<typeof serve>>, ticket: unknown) =>
    fetch(s.url('/api/ticket'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) })
  const ticketOf = (link: string) => new URL(link).searchParams.get('ticket')!

  it('carries a ticket and never the token, and trades it for the token once', async () => {
    const s = await serve()
    const link = s.api.ticketUrl()
    expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?ticket=[0-9a-f]{48}$/)
    expect(link.startsWith(s.url('/'))).toBe(true)
    expect(link.includes(s.api.token)).toBe(false)
    const first = await trade(s, ticketOf(link))
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ token: s.api.token })
    const second = await trade(s, ticketOf(link))
    expect(second.status).toBe(410)
    expect(await second.json()).toEqual({ error: 'that link was already used', kind: 'used' })
    await s.api.close()
  })

  it('gives the token to one of two trades that race for the same ticket, and tells the other it was used', async () => {
    const s = await serve()
    const ticket = ticketOf(s.api.ticketUrl())
    const both = await Promise.all([trade(s, ticket), trade(s, ticket)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 410])
    expect(await Promise.all(both.map((r) => r.json()))).toContainEqual({ error: 'that link was already used', kind: 'used' })
    await s.api.close()
  })

  it('is not a credential itself, and asking with it spends nothing', async () => {
    const s = await serve()
    const ticket = ticketOf(s.api.ticketUrl())
    expect((await fetch(s.url('/api/state'), { headers: { authorization: `Bearer ${ticket}` } })).status).toBe(401)
    expect((await fetch(s.url(`/api/state?token=${ticket}`))).status).toBe(401)
    expect((await trade(s, ticket)).status).toBe(200)
    await s.api.close()
  })

  // Only the page's own script spends it, so a prefetch or a link preview
  // that loads the link leaves it for the page.
  it('is left for the page by a load of the page and by a GET of the route', async () => {
    const s = await serve()
    const link = s.api.ticketUrl()
    const page = await fetch(link)
    expect(page.status).toBe(200)
    expect((await page.text()).includes(s.api.token)).toBe(false)
    expect((await fetch(s.url(`/api/ticket?ticket=${ticketOf(link)}`))).status).toBe(401)
    expect((await trade(s, ticketOf(link))).status).toBe(200)
    await s.api.close()
  })

  it('works for two minutes and not after, and refuses one it never made or a newer one replaced', async () => {
    const s = await serve()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const onTime = ticketOf(s.api.ticketUrl())
      vi.setSystemTime(Date.now() + 2 * 60_000)
      expect((await trade(s, onTime)).status).toBe(200)

      const late = ticketOf(s.api.ticketUrl())
      vi.setSystemTime(Date.now() + 2 * 60_000 + 1)
      const refused = await trade(s, late)
      expect(refused.status).toBe(410)
      expect(await refused.json()).toEqual({ error: 'that link has expired', kind: 'expired' })

      // Tickets live in memory, so one from an earlier run is one it never made.
      const replaced = ticketOf(s.api.ticketUrl())
      const newest = ticketOf(s.api.ticketUrl())
      for (const t of [replaced, 'f'.repeat(48), '', undefined, 42]) {
        const res = await trade(s, t)
        expect(res.status, String(t)).toBe(410)
        expect((await res.json()).kind, String(t)).toBe('expired')
      }
      expect((await trade(s, newest)).status).toBe(200)
      // Used is said as used, however long ago.
      vi.setSystemTime(Date.now() + 10 * 60_000)
      expect(await (await trade(s, newest)).json()).toEqual({ error: 'that link was already used', kind: 'used' })
    } finally {
      vi.useRealTimers()
      await s.api.close()
    }
  })

  it('is traded only under a loopback Host, so a rebinding page cannot spend it', async () => {
    const s = await serve()
    const port = Number(new URL(s.url('/')).port)
    const ticket = ticketOf(s.api.ticketUrl())
    // fetch forbids setting Host, so this needs a raw request.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, method: 'POST', path: '/api/ticket', headers: { host: 'evil.example.com', 'content-type': 'application/json' } },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify({ ticket }))
    })
    expect(status).toBe(403)
    expect((await trade(s, ticket)).status).toBe(200)
    await s.api.close()
  })
})

describe('webhook route (T3)', () => {
  const hook = (secret: string) => async (bot: string, trigger: string, req: { headers: Record<string, any>; body: Buffer }) => {
    if (bot !== 'chief' || trigger !== 'gh') return { status: 404, message: 'no such trigger' }
    if (req.headers['x-agentda-secret'] !== secret) return { status: 401, message: 'wrong secret' }
    return { status: 202, message: `accepted ${req.body.length} bytes` }
  }

  it('reaches the trigger without the control token, and with a foreign Host header (tunnels)', async () => {
    const s = await serve({ webhook: hook('k') })
    const res = await fetch(s.url('/hooks/chief/gh'), { method: 'POST', headers: { 'x-agentda-secret': 'k', host: 'abc.ngrok.app' }, body: '{"a":1}' })
    expect(res.status).toBe(202)
    expect((await res.json()).message).toBe('accepted 7 bytes')
    await s.api.close()
  })

  it('is refused without the right secret, and the control routes stay closed to that Host', async () => {
    const s = await serve({ webhook: hook('k') })
    expect((await fetch(s.url('/hooks/chief/gh'), { method: 'POST', headers: { 'x-agentda-secret': 'no' }, body: '{}' })).status).toBe(401)
    expect((await fetch(s.url('/hooks/chief/other'), { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await fetch(s.url('/hooks/chief/gh'))).status).toBe(405)
    // The secret opens one door only.
    expect((await fetch(s.url('/api/state'), { headers: { 'x-agentda-secret': 'k' } })).status).toBe(401)
    await s.api.close()
  })

  it('caps the payload size', async () => {
    const s = await serve({ webhook: hook('k') })
    const res = await fetch(s.url('/hooks/chief/gh'), { method: 'POST', headers: { 'x-agentda-secret': 'k' }, body: 'x'.repeat(1_100_000) }).catch(() => null)
    expect(res === null || res.status === 413).toBe(true)
    await s.api.close()
  })
})

describe('room routes (R10)', () => {
  it('lists rooms, posts, reads messages and the board, all behind the token', async () => {
    const posted: string[] = []
    const s = await serve({
      rooms: {
        list: () => [{ id: 'war', running: false }],
        messages: (id) => [{ room: id, discussion: 'd', seq: 1, speaker: 'human', role: 'human', text: 'hi', ts: '' }],
        board: () => '- decided',
        post: (id, text) => (posted.push(`${id}:${text}`), 'disc-1'),
        stop: () => true,
        create: (spec) => ({ id: spec.id }) as any,
        reset: () => {},
      },
    })
    expect((await fetch(s.url('/api/rooms'))).status).toBe(401)
    expect(await (await fetch(s.url('/api/rooms'), { headers: s.auth })).json()).toEqual({ rooms: [{ id: 'war', running: false, waiting: 0 }], broken: [] })
    expect((await (await fetch(s.url('/api/rooms/war/post'), { method: 'POST', headers: s.auth, body: JSON.stringify({ text: 'go' }) })).json()).discussion).toBe('disc-1')
    expect(posted).toEqual(['war:go'])
    expect((await fetch(s.url('/api/rooms/war/post'), { method: 'POST', headers: s.auth, body: '{}' })).status).toBe(400)
    expect((await (await fetch(s.url('/api/rooms/war/messages'), { headers: s.auth })).json()).messages[0].text).toBe('hi')
    expect((await (await fetch(s.url('/api/rooms/war/board'), { headers: s.auth })).json()).board).toBe('- decided')
    expect((await (await fetch(s.url('/api/rooms/war/stop'), { method: 'POST', headers: s.auth, body: '{}' })).json()).stopped).toBe(true)
    await s.api.close()
  })

  it('answers 413 for a body over the size cap, as every other route does, and posts or creates nothing', async () => {
    const done: string[] = []
    const s = await serve({
      rooms: {
        list: () => [],
        messages: () => [],
        board: () => '',
        post: (id) => (done.push(`post ${id}`), 'disc-1'),
        stop: () => true,
        create: (spec) => (done.push(`create ${spec.id}`), { id: spec.id }) as any,
        reset: () => {},
      },
    })
    for (const [path, body] of [
      ['/api/rooms/war/post', { text: 'x'.repeat(1_200_000) }],
      ['/api/rooms', { id: 'war', goal: 'x'.repeat(1_200_000) }],
    ] as const) {
      const res = await fetch(s.url(path), { method: 'POST', headers: s.auth, body: JSON.stringify(body) })
      expect(res.status, path).toBe(413)
      expect((await res.json()).error, path).toMatch(/too long/)
    }
    expect(done).toEqual([])
    await s.api.close()
  })

  it('starts a room’s conversation over, and says why when it cannot', async () => {
    const reset: string[] = []
    let talking = false
    const s = await serve({
      rooms: {
        list: () => [],
        messages: () => [],
        board: () => '',
        post: () => 'disc-1',
        stop: () => true,
        create: (spec) => ({ id: spec.id }) as any,
        reset: (id) => {
          if (talking) throw new Error('the room is still talking: start a new conversation when it has finished')
          reset.push(id)
        },
      },
    })
    const start = () => fetch(s.url('/api/rooms/war/new'), { method: 'POST', headers: s.auth, body: '{}' })
    expect((await fetch(s.url('/api/rooms/war/new'), { method: 'POST', body: '{}' })).status).toBe(401)
    expect(reset).toEqual([])
    expect((await start()).status).toBe(200)
    expect(reset).toEqual(['war'])
    talking = true
    const refused = await start()
    expect(refused.status).toBe(400)
    expect((await refused.json()).error).toBe('the room is still talking: start a new conversation when it has finished')
    expect(reset).toEqual(['war'])
    await s.api.close()
  })

  it('passes a room with no id on as sent, and says which field a refusal is about', async () => {
    const made: unknown[] = []
    const s = await serve({
      rooms: {
        list: () => [],
        messages: () => [],
        board: () => '',
        post: () => 'disc-1',
        stop: () => true,
        create: (spec) => {
          if (spec.members.length < 2) throw new Error('pick at least two bots')
          if (spec.name === 'Launch') throw Object.assign(new Error('you already have a room called Launch: pick another name'), { kind: 'invalid', field: 'name' })
          made.push(spec)
          return { id: 'planning' } as any
        },
        reset: () => {},
      },
    })
    const create = async (body: object) => {
      const res = await fetch(s.url('/api/rooms'), { method: 'POST', headers: s.auth, body: JSON.stringify(body) })
      return [res.status, await res.json()]
    }
    const spec = { name: 'Planning', members: [{ bot: 'chief', role: 'lead' }, { bot: 'ops' }] }
    expect(await create(spec)).toEqual([200, { room: { id: 'planning' } }])
    expect(made).toEqual([spec])
    expect(await create({ ...spec, name: 'Launch' })).toEqual([400, { error: 'you already have a room called Launch: pick another name', kind: 'invalid', field: 'name' }])
    expect(await create({ name: 'Planning', members: [{ bot: 'chief' }] })).toEqual([400, { error: 'pick at least two bots' }])
    expect(made).toEqual([spec])
    await s.api.close()
  })

  it('counts each room’s open cards, gives a room’s with its messages, and lists the rooms that can’t open beside the rest', async () => {
    const card = (id: string, chat: string) => ({ id, bot: 'chief', chat, tool: 'mcp__x__send', input: {}, reason: 'outbound', expiresAt: 5 })
    // Two in the war room, one in a room whose id starts the same, and one in
    // chief's own thread.
    const cards = [card('a1', 'room:war'), card('a2', 'room:war'), card('a3', 'room:war-room'), card('a4', 'desktop:chief')]
    const s = await serve({
      pending: () => cards,
      rooms: {
        list: () => [{ id: 'war', running: true }, { id: 'launch', running: false }],
        broken: () => [{ id: 'war-room', why: 'no bot called dev' }],
        messages: () => [],
        board: () => '',
        post: () => 'disc-1',
        stop: () => true,
        create: (spec) => ({ id: spec.id }) as any,
        reset: () => {},
      },
    })
    expect(await (await fetch(s.url('/api/rooms'), { headers: s.auth })).json()).toEqual({
      rooms: [
        { id: 'war', running: true, waiting: 2 },
        { id: 'launch', running: false, waiting: 0 },
      ],
      broken: [{ id: 'war-room', why: 'no bot called dev' }],
    })
    expect(await (await fetch(s.url('/api/rooms/war/messages'), { headers: s.auth })).json()).toEqual({ messages: [], pending: cards.slice(0, 2) })
    expect(await (await fetch(s.url('/api/rooms/launch/messages'), { headers: s.auth })).json()).toEqual({ messages: [], pending: [] })
    await s.api.close()
  })

  // The chat page sends the card the person was reading along with what they
  // typed, as it does to /api/send.
  it('answers the card in view with a typed yes, by desktop, and posts only words that are no answer', async () => {
    const posted: string[] = []
    const s = await serve({
      rooms: {
        list: () => [],
        messages: () => [],
        board: () => '',
        post: (id, text) => (posted.push(`${id}:${text}`), 'disc-1'),
        stop: () => true,
        create: (spec) => ({ id: spec.id }) as any,
        reset: () => {},
      },
    })
    const grants = { ...defaultPolicy(), grants: ['*'] }
    const asked = s.queue.request({ bot: 'chief', chat: 'room:war', tool: 'mcp__x__send', input: {} }, grants)
    const there = s.queue.request({ bot: 'chief', chat: 'room:launch', tool: 'mcp__x__send', input: {} }, grants)
    await new Promise((r) => setImmediate(r))
    const [open] = s.queue.open({ chat: 'room:war' })
    const [elsewhere] = s.queue.open({ chat: 'room:launch' })
    const post = async (body: object) => {
      const res = await fetch(s.url('/api/rooms/war/post'), { method: 'POST', headers: s.auth, body: JSON.stringify(body) })
      return [res.status, await res.json()]
    }
    const late = [409, { error: 'that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used' }]
    // A card answered already, and one open but in another room.
    expect(await post({ text: 'yes', card: 'answered-already' })).toEqual(late)
    expect(await post({ text: 'yes', card: elsewhere.id })).toEqual(late)
    expect(s.queue.open()).toHaveLength(2)

    expect(await post({ text: 'what would it send?', card: open.id })).toEqual([200, { discussion: 'disc-1' }])
    expect(await post({ text: 'yes', card: open.id })).toEqual([200, { answered: { id: open.id, tool: 'mcp__x__send', decision: 'allow' } }])
    expect(await asked).toMatchObject({ decision: 'allow', source: 'human-text', by: 'desktop' })
    expect(await post({ text: 'yes', card: open.id })).toEqual(late)
    // The panel posts with the text alone, so its yes is words, as before,
    // and so is one whose card isn't text.
    expect(await post({ text: 'yes' })).toEqual([200, { discussion: 'disc-1' }])
    expect(await post({ text: 'yes', card: 7 })).toEqual([200, { discussion: 'disc-1' }])
    expect(posted).toEqual(['war:what would it send?', 'war:yes', 'war:yes'])
    s.queue.denyAll()
    await there
    await s.api.close()
  })
})

describe('the pages and what they are sent with', () => {
  const nonceOf = (csp: string) => /script-src 'nonce-([^']+)'/.exec(csp)?.[1]

  it('lets each page run only its own script and style, with a nonce that changes every time', async () => {
    const s = await serve()
    const first = await fetch(s.url('/advanced'), { headers: s.auth })
    const csp = first.headers.get('content-security-policy') ?? ''
    const nonce = nonceOf(csp)!
    expect(nonce).toBeTruthy()
    expect(csp).toContain(`style-src 'nonce-${nonce}'`)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("connect-src 'self'")
    // Every script and style tag the page has carries it, and nothing else
    // in the page can run.
    const html = await first.text()
    const tags = html.match(/<(script|style)(?=[\s>])[^>]*>/gi) ?? []
    expect(tags.length).toBeGreaterThanOrEqual(2)
    for (const t of tags) expect(t).toContain(`nonce="${nonce}"`)

    const again = nonceOf((await fetch(s.url('/advanced'), { headers: s.auth })).headers.get('content-security-policy') ?? '')
    expect(again).not.toBe(nonce)
    await s.api.close()
  })

  it('sends both pages uncached, unframed, unsniffed and without a referrer, since the address carries the token', async () => {
    const s = await serve()
    for (const res of [await fetch(s.url('/')), await fetch(s.url('/advanced'), { headers: s.auth })]) {
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      await res.text()
    }
    await s.api.close()
  })

  it('still answers the old address of the control panel, for a bookmark made before the chat page', async () => {
    const s = await serve()
    const res = await fetch(s.url('/index.html'), { headers: s.auth })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<title>')
    await s.api.close()
  })
})

describe('sending from the chat page', () => {
  const post = (s: Awaited<ReturnType<typeof serve>>, body: unknown) =>
    fetch(s.url('/api/send'), { method: 'POST', headers: s.auth, body: JSON.stringify(body) })

  it('passes literal and the page’s own id for the message through to the daemon', async () => {
    const s = await serve()
    expect((await post(s, { bot: 'chief', text: 'no', literal: true, clientId: 'c-1' })).status).toBe(202)
    // Only a real true counts: "literal": "false" must not skip the card.
    expect((await post(s, { bot: 'chief', text: 'yes', literal: 'false' })).status).toBe(202)
    expect(s.sent).toEqual([
      { bot: 'chief', text: 'no', literal: true, clientId: 'c-1' },
      { bot: 'chief', text: 'yes' },
    ])
    await s.api.close()
  })

  // The page sends the card the person was reading along with what they typed.
  it('turns a yes for a card that has closed since away in words, and neither logs it nor hands it to the model', async () => {
    const s = await serve()
    const grants = { ...defaultPolicy(), grants: ['*'] }
    const here = s.queue.request({ bot: 'chief', chat: 'desktop:chief', tool: 'mcp__x__send', input: {} }, grants)
    const there = s.queue.request({ bot: 'scout', chat: 'desktop:scout', tool: 'mcp__x__send', input: {} }, grants)
    await new Promise((r) => setImmediate(r))
    const [open] = s.queue.open({ chat: 'desktop:chief' })
    const [elsewhere] = s.queue.open({ chat: 'desktop:scout' })
    // A card answered already, and one open but in another thread: a card is
    // open here, and it is not the one the person read.
    for (const card of ['answered-already', elsewhere.id]) {
      const refused = await post(s, { bot: 'chief', text: 'yes', card })
      expect(refused.status).toBe(409)
      expect((await refused.json()).error).toBe('that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used')
    }
    expect(s.sent).toEqual([])
    expect(s.queue.open()).toHaveLength(2)

    expect((await post(s, { bot: 'chief', text: 'yes', card: open.id })).status).toBe(202)
    // Words that are no answer, and words the page says are for the model, go
    // on whatever card they name.
    expect((await post(s, { bot: 'chief', text: 'what would it send?', card: 'answered-already' })).status).toBe(202)
    expect((await post(s, { bot: 'chief', text: 'no', literal: true, card: 'answered-already' })).status).toBe(202)
    expect(s.sent).toEqual([
      { bot: 'chief', text: 'yes', card: open.id },
      { bot: 'chief', text: 'what would it send?', card: 'answered-already' },
      { bot: 'chief', text: 'no', literal: true, card: 'answered-already' },
    ])
    s.queue.denyAll()
    await Promise.all([here, there])
    await s.api.close()
  })

  it('reads a body of JSON null as an empty one, as it reads one that is not JSON, rather than fail with a server error', async () => {
    const s = await serve()
    const raw = (path: string) => fetch(s.url(path), { method: 'POST', headers: s.auth, body: 'null' })
    const send = await raw('/api/send')
    expect(send.status).toBe(404)
    expect((await send.json()).error).toBe('no bot called ')
    expect(await (await raw('/api/approve')).json()).toEqual({ settled: false })
    expect(s.sent).toEqual([])
    await s.api.close()
  })

  it('caps the client id, since it is stored with the message and echoed back', async () => {
    const s = await serve()
    await post(s, { bot: 'chief', text: 'hi', clientId: 'x'.repeat(5000) })
    expect(s.sent[0].clientId).toHaveLength(200)
    await s.api.close()
  })

  it('refuses an empty message and a bot that does not exist, instead of accepting work that goes nowhere', async () => {
    const s = await serve()
    const empty = await post(s, { bot: 'chief', text: '   ' })
    expect(empty.status).toBe(400)
    expect((await empty.json()).error).toMatch(/type a message/)
    const nobody = await post(s, { bot: 'nobody', text: 'hi' })
    expect(nobody.status).toBe(404)
    expect(s.sent).toEqual([])
    await s.api.close()
  })

  // A pasted log file is the likely way here. Cut off at the cap, the body
  // used to parse as nothing, and the page said there was no such bot.
  it('says a message is too long, rather than that there is none', async () => {
    const s = await serve()
    const res = await post(s, { bot: 'chief', text: 'x'.repeat(1_200_000) })
    expect(res.status).toBe(413)
    expect((await res.json()).error).toMatch(/too long/)
    expect(s.sent).toEqual([])
    // Just under the cap still goes through.
    expect((await post(s, { bot: 'chief', text: 'x'.repeat(900_000) })).status).toBe(202)
    await s.api.close()
  })

  // A long body arrives in pieces, and a character can be split between two.
  it('passes a long message on with every character intact', async () => {
    const s = await serve()
    const text = '😀'.repeat(100_000)
    expect((await post(s, { bot: 'chief', text })).status).toBe(202)
    expect(s.sent[0].text.split('\uFFFD').length - 1).toBe(0)
    expect(s.sent[0].text).toBe(text)
    await s.api.close()
  })
})

// The panel's mic. A spoken yes is held to the rule a typed one is: it names
// the card the panel shows in that thread, or says the words are for the
// model when the panel shows none, so it never answers a card nobody read.
describe('speaking from the panel', () => {
  const speak = (s: Awaited<ReturnType<typeof serve>>, query: string) =>
    fetch(s.url(`/api/voice?${query}`), { method: 'POST', headers: { authorization: `Bearer ${s.api.token}` }, body: 'a recording' })
  // Two cards open in the bot's own thread, and the older of them.
  const cards = async (s: Awaited<ReturnType<typeof serve>>) => {
    const grants = { ...defaultPolicy(), grants: ['*'] }
    const asked = [1, 2].map(() => s.queue.request({ bot: 'chief', chat: 'desktop:chief', tool: 'mcp__x__send', input: {} }, grants))
    await new Promise((r) => setImmediate(r))
    const done = async () => {
      s.queue.denyAll()
      await Promise.all(asked)
      await s.api.close()
    }
    return { older: s.queue.open()[1], done }
  }

  it('turns away a spoken yes for a card that has closed since, says what was heard, and neither logs it nor hands it to the model', async () => {
    const s = await serve({ voiceNote: async () => 'Yes.' })
    const { older, done } = await cards(s)
    s.queue.settle(older.id, { decision: 'deny', source: 'human-tap', by: 'desktop' })
    const emit = vi.spyOn(s.api, 'emit')
    const res = await speak(s, `bot=chief&card=${older.id}`)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used',
      text: 'Yes.',
    })
    expect(s.sent).toEqual([])
    expect(emit).not.toHaveBeenCalled()
    await done()
  })

  it('passes a spoken yes on with the open card it names, so it answers that card and not the newer one', async () => {
    const s = await serve({ voiceNote: async () => 'yes' })
    const { older, done } = await cards(s)
    const emit = vi.spyOn(s.api, 'emit')
    const res = await speak(s, `bot=chief&card=${older.id}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ text: 'yes' })
    expect(s.sent).toEqual([{ bot: 'chief', text: 'yes', card: older.id }])
    expect(emit.mock.calls).toEqual([['message-in', { bot: 'chief', text: 'yes' }]])
    await done()
  })

  it('hands what was heard to the model when the panel says it is for the model, though a card is open', async () => {
    const s = await serve({ voiceNote: async () => 'yes' })
    const { done } = await cards(s)
    expect((await speak(s, 'bot=chief&literal=1')).status).toBe(200)
    expect(s.sent).toEqual([{ bot: 'chief', text: 'yes', literal: true }])
    await done()
  })

  it('refuses a bot that is not there before a word is transcribed', async () => {
    const heard: string[] = []
    const s = await serve({ voiceNote: async (bot) => (heard.push(bot), 'yes') })
    const res = await speak(s, 'bot=nobody&literal=1')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'no bot called nobody' })
    expect(heard).toEqual([])
    expect(s.sent).toEqual([])
    await s.api.close()
  })

  it('says in words why a recording was not used when nothing was heard in it, or it could not be heard, and sends nothing', async () => {
    let transcribe = async () => ' \n'
    const s = await serve({ voiceNote: () => transcribe() })
    const emit = vi.spyOn(s.api, 'emit')
    const blank = await speak(s, 'bot=chief&literal=1')
    expect(blank.status).toBe(400)
    expect(await blank.json()).toEqual({ error: 'nothing was heard in that recording' })
    transcribe = async () => {
      throw new Error('whisper-cli is not installed')
    }
    const failed = await speak(s, 'bot=chief&literal=1')
    expect(failed.status).toBe(400)
    expect(await failed.json()).toEqual({ error: 'whisper-cli is not installed' })
    expect(s.sent).toEqual([])
    expect(emit).not.toHaveBeenCalled()
    await s.api.close()
  })

  // Only a panel tab opened before the mic named its cards sends neither, and
  // a yes from it must not answer a card that tab may never have drawn.
  describe('a recording that names no card', () => {
    it('hands what was heard to the model, though a card is open', async () => {
      const s = await serve({ voiceNote: async () => 'yes' })
      const { done } = await cards(s)
      for (const query of ['bot=chief', 'bot=chief&card=']) expect((await speak(s, query)).status).toBe(200)
      expect(s.sent).toEqual([
        { bot: 'chief', text: 'yes', literal: true },
        { bot: 'chief', text: 'yes', literal: true },
      ])
      await done()
    })
  })
})

describe('the chat routes', () => {
  const message = { id: 1, bot: 'chief', chat: 'desktop:chief', role: 'user' as const, text: 'hi', ts: 1, meta: { clientId: 'c-1' } }

  it('reads a bot’s thread with whether it is busy and the cards a reply typed there would answer', async () => {
    const card = (id: string, bot: string, chat: string) => ({ id, bot, chat, tool: 'mcp__github__issue_create', input: {}, reason: 'outbound', expiresAt: 5 })
    // Its own card here, another bot's in this same thread, and its own from a
    // Telegram chat, which belongs over there.
    const cards = [card('a1', 'chief', 'desktop:chief'), card('a2', 'scout', 'desktop:chief'), card('a3', 'chief', '42')]
    const s = await serve({ pending: () => cards, chat: { read: () => ({ messages: [message], busy: true }), clear: () => 0, peek: () => ({ busy: true, last: 1 }) } })
    const res = await fetch(s.url('/api/chat/chief'), { headers: s.auth })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ messages: [message], busy: true, pending: cards.slice(0, 2) })
    expect((await fetch(s.url('/api/chat/chief'))).status).toBe(401)
    expect((await fetch(s.url('/api/chat/nobody'), { headers: s.auth })).status).toBe(404)
    await s.api.close()
  })

  it('clears a thread, and says why not while the bot is still replying', async () => {
    let busy = false
    const s = await serve({
      chat: {
        read: () => ({ messages: [], busy }),
        clear: () => {
          if (busy) throw new Error('a reply is still in progress: start a new conversation when it has finished')
          return 3
        },
        peek: () => ({ busy, last: null }),
      },
    })
    const del = () => fetch(s.url('/api/chat/chief'), { method: 'DELETE', headers: s.auth })
    expect(await (await del()).json()).toEqual({ cleared: 3 })
    busy = true
    const refused = await del()
    expect(refused.status).toBe(409)
    expect((await refused.json()).error).toBe('a reply is still in progress: start a new conversation when it has finished')
    await s.api.close()
  })

  // The picker shows a dot, so it gets a number: a card's input can be an
  // email's body.
  it('lists every bot for the chat page’s picker, with counts and nothing of a card’s contents', async () => {
    const card = (id: string, bot: string, chat: string) => ({ id, bot, chat, tool: 'mcp__gmail__send_message', input: { body: 'private' }, reason: 'outbound', expiresAt: 5 })
    const cards = [card('a1', 'chief', 'desktop:chief'), card('a2', 'chief', 'desktop:chief'), card('a3', 'chief', '42'), card('a4', 'scout', 'desktop:scout')]
    const s = await serve({
      personas: () => [persona('chief'), { ...persona('scout'), name: 'Scout', provider: 'ollama' }],
      pending: () => cards,
      setup: { defaultId: () => 'scout' } as unknown as Setup,
      chat: {
        read: () => ({ messages: [], busy: false }),
        clear: () => 0,
        peek: (bot) => (bot === 'scout' ? { busy: true, last: 7 } : { busy: false, last: null }),
      },
    })
    expect((await fetch(s.url('/api/chats'))).status).toBe(401)
    const res = await fetch(s.url('/api/chats'), { headers: s.auth })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      bots: [
        { id: 'chief', name: 'chief', provider: 'claude', default: false, waiting: 2, busy: false, last: null },
        { id: 'scout', name: 'Scout', provider: 'ollama', default: true, waiting: 1, busy: true, last: 7 },
      ],
    })
    await s.api.close()
  })
})

// What each route hands the schedule and what it answers. The schedule is a
// stand-in here: schedule.test.ts has the real one.
describe('the Scheduled view’s routes', () => {
  const call = async (s: Awaited<ReturnType<typeof serve>>, method: string, path: string, body?: unknown) => {
    const res = await fetch(s.url(path), { method, headers: s.auth, body: body === undefined ? undefined : JSON.stringify(body) })
    return [res.status, await res.json()]
  }

  it('hands the schedule the bot the page has in view, the routine and what was sent, on four routes and no others', async () => {
    const calls: unknown[][] = []
    const schedule = {
      list: (...args: unknown[]) => (calls.push(['list', ...args]), { routines: [] }),
      set: (...args: unknown[]) => (calls.push(['set', ...args]), { routines: ['set'] }),
      remove: (...args: unknown[]) => (calls.push(['remove', ...args]), { routines: ['removed'] }),
      run: (...args: unknown[]) => (calls.push(['run', ...args]), { ok: true }),
    } as unknown as Schedule
    const s = await serve({ setup: {} as Setup, schedule })
    expect(await call(s, 'GET', '/api/setup/schedule?bot=scout')).toEqual([200, { routines: [] }])
    expect(await call(s, 'GET', '/api/setup/schedule')).toEqual([200, { routines: [] }])
    expect(await call(s, 'POST', '/api/setup/schedule/morning-brief?bot=scout', { time: '07:30', enabled: true })).toEqual([200, { routines: ['set'] }])
    expect(await call(s, 'DELETE', '/api/setup/schedule/morning-brief?bot=scout')).toEqual([200, { routines: ['removed'] }])
    expect(await call(s, 'POST', '/api/setup/schedule/morning-brief/run?bot=scout')).toEqual([200, { ok: true }])
    expect(calls).toEqual([
      ['list', 'scout'],
      ['list', undefined],
      ['set', 'scout', 'morning-brief', { time: '07:30', enabled: true }],
      ['remove', 'scout', 'morning-brief'],
      ['run', 'scout', 'morning-brief'],
    ])
    for (const [method, path] of [
      ['PUT', '/api/setup/schedule/morning-brief'],
      ['GET', '/api/setup/schedule/morning-brief'],
      ['DELETE', '/api/setup/schedule'],
      ['POST', '/api/setup/schedule'],
      ['DELETE', '/api/setup/schedule/morning-brief/run'],
      ['POST', '/api/setup/schedule/morning-brief/stop'],
    ]) {
      expect(await call(s, method, path), `${method} ${path}`).toEqual([404, { error: 'not found' }])
    }
    expect(calls).toHaveLength(5)
    expect((await fetch(s.url('/api/setup/schedule'))).status).toBe(401)
    await s.api.close()
  })

  it('answers a refusal with a 400, in its words, with the field or the kind it names', async () => {
    const refuse = (message: string, extra: object) => {
      throw Object.assign(new Error(message), extra)
    }
    const schedule = {
      set: () => refuse('Give a time like 08:00.', { field: 'time' }),
      run: () => refuse("It's running now.", { kind: 'running' }),
    } as unknown as Schedule
    const s = await serve({ setup: {} as Setup, schedule })
    expect(await call(s, 'POST', '/api/setup/schedule/morning-brief?bot=scout', { time: '8' })).toEqual([400, { error: 'Give a time like 08:00.', field: 'time' }])
    expect(await call(s, 'POST', '/api/setup/schedule/morning-brief/run?bot=scout')).toEqual([400, { error: "It's running now.", kind: 'running' }])
    await s.api.close()
  })

  it('answers 404 on each of them with no schedule to hand them to', async () => {
    const s = await serve({ setup: {} as Setup })
    for (const [method, path] of [
      ['GET', '/api/setup/schedule'],
      ['POST', '/api/setup/schedule/morning-brief'],
      ['DELETE', '/api/setup/schedule/morning-brief'],
      ['POST', '/api/setup/schedule/morning-brief/run'],
    ]) {
      expect(await call(s, method, path), `${method} ${path}`).toEqual([404, { error: 'not found' }])
    }
    await s.api.close()
  })
})

// memory_write replaces the whole file. A card that showed only the new text
// let a person approve "Dentist: Dr. Okafor" over "Manager: Lena Park" without
// seeing that the manager would go.
describe('what a memory card says it replaces', () => {
  const memory = () => join(dir, 'chief', 'memory')
  const note = (file: string, text: string) => {
    mkdirSync(memory(), { recursive: true })
    writeFileSync(join(memory(), file), text)
  }
  const card = (input: unknown, over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    id: 'c1',
    bot: 'chief',
    chat: 'desktop:chief',
    tool: 'mcp__agentda__memory_write',
    input,
    reason: 'always-ask tool — requires approval even in auto',
    expiresAt: 5,
    ...over,
  })

  it('carries what the file holds now on the event and in both reads, read when the card is built so a reload sees the file as it is then', async () => {
    note('people.md', 'Manager: Lena Park')
    const open = card({ file: 'people.md', content: 'Dentist: Dr. Okafor' })
    const s = await serve({ pending: () => [open], chat: { read: () => ({ messages: [], busy: true }), clear: () => 0, peek: () => ({ busy: true, last: null }) } })
    const thread = async () => (await (await fetch(s.url('/api/chat/chief'), { headers: s.auth })).json()).pending
    const state = async () => (await (await fetch(s.url('/api/state'), { headers: s.auth })).json()).pending
    // The approval event is this same card: the daemon emits api.card(req).
    expect(s.api.card(open)).toEqual({ ...open, replaces: 'Manager: Lena Park' })
    expect(await thread()).toEqual([{ ...open, replaces: 'Manager: Lena Park' }])
    expect(await state()).toEqual([{ ...open, replaces: 'Manager: Lena Park' }])
    note('people.md', 'Manager: Lena Park\nGym: Tuesdays')
    expect((await thread())[0].replaces).toBe('Manager: Lena Park\nGym: Tuesdays')
    await s.api.close()
  })

  it('carries nothing for a file that is not there or is empty, since writing it then loses nothing', async () => {
    note('empty.md', '')
    const s = await serve()
    for (const file of ['nobody-wrote-this.md', 'empty.md', 'empty']) {
      const open = card({ file, content: 'Dentist: Dr. Okafor' })
      expect(s.api.card(open), file).toEqual(open)
    }
    await s.api.close()
  })

  it('cuts a file over 2,000 characters there and says it was cut, and never through the middle of a character', async () => {
    const s = await serve()
    const replaces = (text: string) => {
      note('long.md', text)
      return s.api.card(card({ file: 'long.md', content: 'x' })).replaces
    }
    expect(replaces('a'.repeat(2000))).toBe('a'.repeat(2000))
    expect(replaces('a'.repeat(2001))).toBe(`${'a'.repeat(2000)}…`)
    // Each of these is two UTF-16 units: cut by units, the last one would
    // show as a broken glyph, and half as many would be kept.
    expect(replaces('😀'.repeat(2001))).toBe(`${'😀'.repeat(2000)}…`)
    await s.api.close()
  })

  it('reads nothing outside the memory folder for a name the agentda server refuses, and nothing for a call that names no file', async () => {
    note('people.md', 'Manager: Lena Park')
    // What a name the server would refuse points at, were it read anyway.
    writeFileSync(join(dir, 'chief', 'bot.md'), 'outside the memory folder')
    writeFileSync(join(dir, 'x.md'), 'outside the bot')
    // What a missing file, turned into a name, would find.
    note('undefined.md', 'not this one either')
    const s = await serve()
    const refused = ['../bot.md', '../../x.md', join(dir, 'x.md'), 'sub/people.md', '..', '']
    for (const file of refused) expect(s.api.card(card({ file, content: 'x' })).replaces, file).toBeUndefined()
    // Only a string is a name. An array of one would turn into one.
    for (const input of [{ content: 'x' }, { file: ['people.md'], content: 'x' }, null, 'people.md']) {
      expect(s.api.card(card(input)).replaces, JSON.stringify(input)).toBeUndefined()
    }
    await s.api.close()
  })

  it('carries nothing for another tool, another bot’s folder, or a file that will not read, and never fails the card for it', async () => {
    note('people.md', 'Manager: Lena Park')
    mkdirSync(join(memory(), 'folder.md'), { recursive: true })
    const s = await serve()
    expect(s.api.card(card({ file: 'people.md' }, { tool: 'mcp__agentda__file_write' })).replaces).toBeUndefined()
    expect(s.api.card(card({ file: 'people.md' }, { tool: 'mcp__notes__memory_write' })).replaces).toBeUndefined()
    // A bot that is not loaded has no folder to look in.
    expect(s.api.card(card({ file: 'people.md' }, { bot: 'scout' })).replaces).toBeUndefined()
    expect(s.api.card(card({ file: 'folder.md', content: 'x' }))).toEqual(card({ file: 'folder.md', content: 'x' }))
    await s.api.close()
  })
})
