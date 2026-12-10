import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connector } from '@agentda/mcp-connectors'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// LIVE, and nothing in it is a stand-in: the daemon as a person starts it, on
// a home it has never seen, talking to the Ollama server on this machine and,
// when GITHUB_TOKEN is set, to GitHub.
//
// GitHub is read, never written. The bot is in Ask mode, every approval it
// asks for is denied the moment it arrives, and the audit log is checked
// afterwards for anything that ran without being a read.
//
//   AGENTDA_LIVE=1 pnpm test:live apps/daemon/test/chat-live.test.ts
//   GITHUB_TOKEN=$(gh auth token) AGENTDA_LIVE=1 pnpm test:live apps/daemon/test/chat-live.test.ts
const live = process.env.AGENTDA_LIVE === '1'
const github = process.env.GITHUB_TOKEN
const MODEL = 'gemma4:latest'
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

// Made in beforeAll: the unit suite collects this file too, and a skipped
// file never reaches its afterAll to remove what it made.
let root = ''
let base = ''
let token = ''
let out = ''
let daemon: ReturnType<typeof spawn> | undefined
const seen: { event: string; data: any }[] = []
const stream = new AbortController()
// Off only while a test answers a card itself.
let autoDeny = true

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

const until = async <T>(find: () => T | undefined, ms: number, what: string): Promise<T> => {
  const end = Date.now() + ms
  for (;;) {
    const v = find()
    if (v !== undefined) return v
    if (Date.now() > end) throw new Error(`no ${what} within ${ms / 1000} s`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

// The event stream as the page reads it. Any approval is denied at once.
async function listen(): Promise<void> {
  const res = await fetch(`${base}/api/events?token=${token}`, { signal: stream.signal })
  const dec = new TextDecoder()
  let buf = ''
  void (async () => {
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true })
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const event = /^event: (.*)$/m.exec(block)?.[1]
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (!event || !data) continue
        const parsed = JSON.parse(data)
        seen.push({ event, data: parsed })
        if (event === 'approval' && autoDeny) void api('POST', '/api/approve', { id: parsed.id, decision: 'deny' })
      }
    }
  })().catch(() => {})
}

// One message, through the same route the page uses, until its reply is in
// the log and its turn has ended.
async function send(text: string, clientId: string) {
  const started = Date.now()
  expect((await api('POST', '/api/send', { bot: 'assistant', text, clientId })).status).toBe(202)
  const mine = await until(() => seen.find((e) => e.event === 'chat' && e.data.message.meta?.clientId === clientId)?.data.message, 10_000, 'logged message')
  const reply = await until(
    () =>
      seen.find((e) => e.event === 'chat' && e.data.message.id > mine.id && (e.data.message.role === 'bot' || e.data.message.meta?.kind === 'error'))
        ?.data.message,
    600_000,
    'reply',
  )
  if (reply.role !== 'bot') throw new Error(`the turn failed: ${reply.text}`)
  const turn = reply.meta.turn
  await until(() => seen.find((e) => e.event === 'activity' && e.data.turn === turn && e.data.kind === 'end'), 10_000, 'end of the turn')
  const activity = seen.filter((e) => e.event === 'activity' && e.data.turn === turn).map((e) => e.data)
  return { mine, reply, activity, seconds: (Date.now() - started) / 1000 }
}

beforeAll(async () => {
  if (!live) return
  root = mkdtempSync(join(tmpdir(), 'agentda-chat-live-'))
  mkdirSync(join(root, 'bots'))
  // Only what the page connects counts: no key or token from this shell
  // reaches the daemon. test:live reads .env.local, where the README puts a
  // chat bridge's token, and with one this daemon would join the real chat.
  const env: NodeJS.ProcessEnv = { ...process.env, AGENTDA_HOME: root, AGENTDA_BOTS: join(root, 'bots'), AGENTDA_API_PORT: '0' }
  for (const k of Object.keys(env)) if (/_(KEY|TOKEN|SECRET)$|^GOOGLE_/.test(k)) delete env[k]
  const started = Date.now()
  daemon = spawn(process.execPath, [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, 'apps/daemon/src/index.ts')], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  daemon.stdout!.on('data', (c) => (out += c))
  daemon.stderr!.on('data', (c) => (out += c))
  const url = await until(() => /desktop UI at (\S+)/.exec(out)?.[1], 60_000, 'daemon')
  console.log(`daemon up in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  base = url.split('/?')[0]
  token = url.split('token=')[1]
  await listen()
}, 120_000)

afterAll(async () => {
  stream.abort()
  if (daemon && daemon.exitCode === null) {
    const exited = new Promise((r) => daemon!.once('exit', r))
    daemon.kill('SIGTERM')
    await exited
  }
  if (root) rmSync(root, { recursive: true, force: true })
})

describe.runIf(live)('chatting with the assistant on a fresh home', () => {
  it(`installs the assistant, moves it onto ${MODEL}, and holds a conversation across two messages`, async () => {
    expect(out).toContain('first run: installed the assistant')
    let setup = (await api('GET', '/api/setup')).body
    expect(setup.assistant).toMatchObject({ id: 'assistant', provider: 'openai-api', ready: false })
    expect(setup.local.ollama.models).toContain(MODEL)

    expect((await api('POST', '/api/setup/use', { provider: 'ollama', model: MODEL })).body).toEqual({ ok: true })
    setup = (await api('GET', '/api/setup')).body
    expect(setup.assistant).toMatchObject({ provider: 'ollama', model: MODEL, ready: true })
    expect(seen).toContainEqual({ event: 'setup', data: { changed: 'assistant' } })

    // The second message means nothing without the first: Ollama keeps no
    // session, so only the logged thread can carry the number across.
    const first = await send("Let's play a quick game. My number is 41. Reply with just: OK", 'live-1')
    const second = await send('Add 1 to my number and reply with only the result.', 'live-2')
    for (const [i, t] of [first, second].entries()) {
      console.log(`turn ${i + 1} on ${MODEL}: ${t.seconds.toFixed(1)} s, ${t.activity.filter((a) => a.kind === 'text').length} text deltas, tools ${JSON.stringify(t.reply.meta.tools)}, reply ${JSON.stringify(t.reply.text)}`)
    }
    expect(second.reply.text).toMatch(/\b42\b/)

    for (const t of [first, second]) {
      // Streamed while it was written, and the logged reply is exactly what
      // streamed when nothing failed over.
      const kinds = t.activity.map((a) => a.kind)
      expect(kinds[0]).toBe('start')
      expect(kinds.at(-1)).toBe('end')
      expect(kinds).toContain('text')
      expect(t.activity.filter((a) => a.kind === 'text').map((a) => a.text).join('')).toBe(t.reply.text)
      expect(t.activity.every((a) => a.chat === 'desktop:assistant' && a.bot === 'assistant')).toBe(true)
      expect(t.mine).toMatchObject({ role: 'user', chat: 'desktop:assistant' })
      expect(Array.isArray(t.reply.meta.tools)).toBe(true)
    }

    const thread = (await api('GET', '/api/chat/assistant')).body
    expect(thread.busy).toBe(false)
    expect(thread.pending).toEqual([])
    const talk = thread.messages.filter((m: any) => m.role !== 'note')
    expect(talk.map((m: any) => m.role)).toEqual(['user', 'bot', 'user', 'bot'])
    expect(talk[0].meta.clientId).toBe('live-1')
    expect(talk[3].text).toBe(second.reply.text)

    const cleared = (await api('DELETE', '/api/chat/assistant')).body
    expect(cleared.cleared).toBe(thread.messages.length)
    expect((await api('GET', '/api/chat/assistant')).body.messages).toEqual([])
    await until(() => seen.find((e) => e.event === 'chat-cleared'), 5000, 'chat-cleared event')
  }, 900_000)

  it('answers an open card from the composer, and sends literal text to the model even then', async () => {
    const from = seen.length
    autoDeny = false
    let card: any
    try {
      await api('POST', '/api/send', { bot: 'assistant', text: 'Save a note that my favourite colour is blue.', clientId: 'live-note' })
      card = await until(() => seen.slice(from).find((e) => e.event === 'approval')?.data, 180_000, 'approval card')
      expect(card).toMatchObject({ bot: 'assistant', chat: 'desktop:assistant' })
      expect(card.expiresAt).toBeGreaterThan(Date.now())

      // "no" would answer the card. Sent as literal it is words for the model,
      // queued behind the turn the card holds up.
      await api('POST', '/api/send', { bot: 'assistant', text: 'no', literal: true, clientId: 'live-literal' })
      await until(() => seen.find((e) => e.event === 'chat' && e.data.message.meta?.clientId === 'live-literal'), 10_000, 'literal message')
      const held = (await api('GET', '/api/chat/assistant')).body
      expect(held.pending.map((p: any) => p.id)).toEqual([card.id])
      expect(held.busy).toBe(true)

      // Typed plainly, the same word answers it.
      await api('POST', '/api/send', { bot: 'assistant', text: 'no', clientId: 'live-answer' })
      const note = await until(() => seen.find((e) => e.event === 'chat' && e.data.message.meta?.kind === 'approval')?.data.message, 10_000, 'approval note')
      expect(note.meta).toMatchObject({ approval: card.id, tool: card.tool, decision: 'deny' })
      await until(() => seen.find((e) => e.event === 'resolved' && e.data.id === card.id), 10_000, 'resolved event')
    } finally {
      autoDeny = true
    }

    // Both turns run to the end: the one the card held up, then the literal "no".
    const started = Date.now()
    while ((await api('GET', '/api/chat/assistant')).body.busy) {
      if (Date.now() - started > 300_000) throw new Error('the turns never finished')
      await new Promise((r) => setTimeout(r, 500))
    }
    const thread = (await api('GET', '/api/chat/assistant')).body.messages as any[]
    const at = (clientId: string) => thread.findIndex((m) => m.meta?.clientId === clientId)
    console.log(`card ${card.tool}, then: ${JSON.stringify(thread.map((m) => `${m.role}${m.meta?.kind ? `/${m.meta.kind}` : ''}: ${m.text.slice(0, 80)}`))}`)
    expect(at('live-note')).toBeGreaterThanOrEqual(0)
    // Two turns ran, each ending in a reply or, when a small model says
    // nothing, a "(no reply)" note: never an error.
    expect(new Set(thread.filter((m) => m.meta?.turn).map((m) => m.meta.turn)).size).toBe(2)
    expect(thread.filter((m) => m.meta?.kind === 'error')).toEqual([])
    const audit = (await api('GET', '/api/audit?bot=assistant&limit=1000')).body.rows as { tool: string; decision: string; source: string }[]
    // Denied by the typed word, which the audit log records as text, not a tap.
    expect(audit.some((r) => r.tool === card.tool && r.decision === 'deny' && r.source === 'human-text')).toBe(true)
    expect((await api('DELETE', '/api/chat/assistant')).status).toBe(200)
  }, 900_000)

  it.runIf(!!github)('connects GitHub from the page and answers who the person is from a read tool', async () => {
    const connected = await api('POST', '/api/setup/github', { token: github })
    // The route's words, never the token: the error says why GitHub refused.
    expect(connected.body.error).toBeUndefined()
    expect(connected.status).toBe(200)
    const login: string = connected.body.account
    expect((await api('GET', '/api/setup')).body.services.github).toMatchObject({ connected: true, source: 'stored', account: login })

    const asked = await send('Who am I on GitHub? Look it up with your GitHub tool, then tell me my login.', 'live-gh')
    const reads = new Set([...connector('github')!.tools.filter((t) => t.risk === 'read').map((t) => `mcp__github__${t.name}`)])
    const done = asked.activity.filter((a) => a.kind === 'tool-done')
    console.log(
      `GitHub turn on ${MODEL}: ${asked.seconds.toFixed(1)} s, tools ${JSON.stringify(done.map((a) => `${a.name}:${a.ok}`))}, reply ${JSON.stringify(asked.reply.text.split(login).join('<login>'))}`,
    )
    expect(done.some((a) => reads.has(a.name) && a.ok)).toBe(true)
    expect(asked.reply.meta.tools.some((t: any) => reads.has(t.name) && t.ok)).toBe(true)
    expect(asked.reply.text.toLowerCase().includes(login.toLowerCase())).toBe(true)

    // Read only: nothing but a read ran, by the audit log's own account.
    const own = new Set(['mcp__agentda__memory_read', 'mcp__agentda__skill_list', 'mcp__agentda__skill_read', 'mcp__agentda__file_list', 'mcp__agentda__file_read'])
    const rows = (await api('GET', '/api/audit?bot=assistant&limit=1000')).body.rows as { tool: string; decision: string }[]
    expect(rows.filter((r) => r.decision === 'allow' && !reads.has(r.tool) && !own.has(r.tool))).toEqual([])
  }, 900_000)

  it('shuts down cleanly, with nothing left running', async () => {
    const exited = new Promise<number | null>((r) => daemon!.once('exit', r))
    daemon!.kill('SIGTERM')
    expect(await exited).toBe(0)
    expect(out).toContain('shutting down')
    expect(out).not.toContain('unhandled rejection')
  }, 30_000)
})
