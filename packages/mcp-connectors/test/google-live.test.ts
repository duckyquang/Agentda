import { describe, expect, it } from 'vitest'
import { type CallResult, checkGoogle, connector, ConnectorRuntime, resolveBaseUrl } from '../src/index'

// Gmail, Calendar and Drive against the real Google APIs, not a mock of them.
// google.test.ts proves each tool sends the request the docs describe; only
// this proves Google takes it and answers in the shape the tools unpack. Every
// read tool of the three is called. Nothing is sent, created, changed, shared
// or trashed.
//
// Opt-in: AGENTDA_LIVE=1 with GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and
// GOOGLE_REFRESH_TOKEN, from a consent that covered all three services
// (`pnpm connect google gmail gcalendar gdrive` writes them to .env.local,
// which test:live loads). It runs against a person's own account, so what is
// compared is ids, counts and types: a failure prints none of their mail.
const env = process.env
const live = env.AGENTDA_LIVE === '1' && !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET && !!env.GOOGLE_REFRESH_TOKEN

const day = 86_400_000
const iso = (t: number) => new Date(t).toISOString()

describe.runIf(live)('Gmail, Calendar and Drive against the live Google APIs', { timeout: 30_000 }, () => {
  const runtimes: Record<string, ConnectorRuntime> = {}
  const runtime = (id: string) => (runtimes[id] ??= new ConnectorRuntime(connector(id)!, env))
  const call = async (id: string, tool: string, args: Record<string, unknown> = {}): Promise<CallResult> => {
    const r = await runtime(id).call(tool, args)
    expect(r.ok, r.text).toBe(true)
    return r
  }
  // One long mail runs past the engine's output cap, and what is left is not
  // JSON, so a field of a message is read out of the text. One space of indent
  // is the top level of what a tool returned.
  const top = (r: CallResult, key: string) => r.text.match(new RegExp(`^ "${key}": "(.*?)"`, 'm'))?.[1]

  it('checkGoogle finds all three working, and names the mailbox profile_get does', async () => {
    const creds = { clientId: env.GOOGLE_CLIENT_ID!, clientSecret: env.GOOGLE_CLIENT_SECRET!, refreshToken: env.GOOGLE_REFRESH_TOKEN! }
    const got = await checkGoogle(creds, ['gmail', 'gcalendar', 'gdrive'])
    expect(got.services).toEqual({ gmail: { ok: true }, gcalendar: { ok: true }, gdrive: { ok: true } })
    const profile = JSON.parse((await call('gmail', 'profile_get')).text)
    expect(profile.emailAddress).toMatch(/@/)
    expect(got.email).toBe(profile.emailAddress)
    expect(profile.messagesTotal).toEqual(expect.any(Number))
  })

  it('gmail labels_list has the inbox', async () => {
    const labels = JSON.parse((await call('gmail', 'labels_list')).text)
    expect(labels.map((l: any) => l.id)).toContain('INBOX')
  })

  it('gmail messages_list gives ids alone, and message_get and thread_get read what they point at', async (ctx) => {
    const { messages } = JSON.parse((await call('gmail', 'messages_list', { maxResults: 3 })).text)
    for (const m of messages) expect(Object.keys(m).sort()).toEqual(['id', 'threadId'])
    if (!messages.length) ctx.skip()
    let decoded = 0
    for (const m of messages) {
      const r = await call('gmail', 'message_get', { id: m.id })
      expect(top(r, 'id')).toBe(m.id)
      expect(top(r, 'threadId')).toBe(m.threadId)
      if (top(r, 'text')) decoded++
    }
    expect(decoded, 'none of the newest messages decoded to any text').toBeGreaterThan(0)
    const t = await call('gmail', 'thread_get', { id: messages[0].threadId })
    expect(top(t, 'id')).toBe(messages[0].threadId)
    expect(t.text.includes(`"threadId": "${messages[0].threadId}"`), 'the thread came back with no messages').toBe(true)
  })

  it('gcalendar calendars_list has the primary calendar', async () => {
    const list = JSON.parse((await call('gcalendar', 'calendars_list')).text)
    expect(list.filter((c: any) => c.primary)).toHaveLength(1)
  })

  it('gcalendar events_list and event_get agree on an event', async (ctx) => {
    const args = { timeMin: iso(Date.now() - 30 * day), timeMax: iso(Date.now() + 30 * day), maxResults: 1 }
    const { events } = JSON.parse((await call('gcalendar', 'events_list', args)).text)
    if (!events.length) ctx.skip()
    // A date for an all-day event, a date and time for the rest.
    expect(events[0].start).toMatch(/^\d{4}-\d{2}-\d{2}/)
    const e = JSON.parse((await call('gcalendar', 'event_get', { eventId: events[0].id })).text)
    expect(e.id).toBe(events[0].id)
  })

  it('gcalendar freebusy_query answers for "primary", the default it sends', async () => {
    const r = await call('gcalendar', 'freebusy_query', { timeMin: iso(Date.now()), timeMax: iso(Date.now() + day) })
    const calendars = Object.values(JSON.parse(r.text)) as any[]
    expect(calendars).toHaveLength(1)
    expect(calendars[0].errors).toBeUndefined()
    expect(Array.isArray(calendars[0].busy)).toBe(true)
  })

  it('gdrive files_search lists newest first, and file_get returns the file it listed', async (ctx) => {
    const { files } = JSON.parse((await call('gdrive', 'files_search', { pageSize: 5 })).text)
    for (const f of files) expect([typeof f.id, typeof f.name, typeof f.mimeType]).toEqual(['string', 'string', 'string'])
    const times = files.map((f: any) => Date.parse(f.modifiedTime))
    expect(times).toEqual([...times].sort((a, b) => b - a))
    if (!files.length) ctx.skip()
    const f = JSON.parse((await call('gdrive', 'file_get', { fileId: files[0].id })).text)
    expect(f.id).toBe(files[0].id)
    expect(f.mimeType).toBe(files[0].mimeType)
  })

  it('gdrive files_search looks inside files, which Drive refuses when a sort rides along', async () => {
    const query = "fullText contains 'the' and trashed = false"
    const r = await call('gdrive', 'files_search', { query, pageSize: 3, orderBy: 'modifiedTime desc' })
    expect(Array.isArray(JSON.parse(r.text).files)).toBe(true)
    // Why files_search drops the sort: the same search sent to Drive with one.
    // If Drive ever answers this, the special case in the tool can go.
    const rt = runtime('gdrive')
    const { headers } = await rt.auth.apply()
    const sorted = new URLSearchParams({ q: query, pageSize: '3', orderBy: 'modifiedTime desc' })
    const res = await fetch(`${resolveBaseUrl(rt.spec, env)}/files?${sorted}`, { headers })
    expect(res.status).toBe(400)
    expect(await res.text()).toMatch(/fullText/)
  })

  it('gdrive file_read exports a Google Doc as text', async (ctx) => {
    const query = "mimeType = 'application/vnd.google-apps.document' and 'me' in owners and trashed = false"
    const { files } = JSON.parse((await call('gdrive', 'files_search', { query, pageSize: 1 })).text)
    if (!files.length) ctx.skip()
    const r = await call('gdrive', 'file_read', { fileId: files[0].id, mimeType: files[0].mimeType })
    expect(r.status).toBe(200)
  })
})
