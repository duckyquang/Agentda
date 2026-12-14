import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, defaultPolicy, openDb, type Persona, type PersonaPatch } from '@agentda/core'
import { type Browser, chromium, devices, type Dialog, type Page, type Route } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ControlApi } from '../src/api'

// The desktop UI, loaded in a real browser against a real control API.
//
// Everything else tests the daemon's side of that boundary. This tests the
// side the user actually looks at: that the token in the URL works, that the
// event stream reaches the page, that an approval card renders the payload and
// that pressing Approve settles the same queue a Telegram tap would. A page
// that renders nothing answers every server-side test perfectly.
//
// SYNTHETIC: the bots, cards, messages and events are written here, and so is
// what a recording says: the microphone is Chromium's fake one, playing
// silence, and no transcriber listens. A daemon out of reach is Playwright
// failing the page's request as a refused connection. No daemon, model or
// vendor runs behind the API.
//
// Opt-in via AGENTDA_LIVE=1: it launches Chromium.
const live = process.env.AGENTDA_LIVE === '1'

// These drive a real browser over a real HTTP server; the default 5s is a
// stopwatch on Chromium's startup, not on the thing being tested.
vi.setConfig({ testTimeout: 30_000 })

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-ui-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const persona = (id: string, over: Partial<Persona> = {}): Persona =>
  ({
    id,
    dir: join(dir, id),
    name: id === 'chief' ? 'Chief' : id,
    prompt: `You are ${id}.`,
    provider: 'ollama',
    providers: [{ provider: 'ollama' }],
    allowMeteredFailover: false,
    policy: { ...defaultPolicy(), grants: ['*'] },
    tools: [],
    agentdaTools: true,
    browser: true,
    email: false,
    browserSurface: 'shadow',
    scope: [],
    routines: [{ id: 'pay', cron: '0 9 * * 1', prompt: 'pay', enabled: false, steps: '/tmp/pay.toml' }],
    packs: [],
    coordinator: false,
    ...over,
  }) as Persona

let browser: Browser
let page: Page
let api: ControlApi
let queue: ApprovalQueue
const started: string[] = []
let recordedSource = [
  'version = 1',
  'reviewed = false',
  '',
  '[[steps]]',
  'n = 1',
  'verb = "click"',
  'name = "Send payment"',
  'sensitive = true',
  'fragile = false',
  'expect = "text:Paid"',
].join('\n')
const sent: { bot: string; text: string; card?: string; literal?: boolean }[] = []
// What the stub transcriber hears in a recording, once a test lets it finish.
let heard = ''
let hearing = Promise.resolve()
// What the queue sends once a card is settled, held until a test lets it go.
let resolving = Promise.resolve()
const patched: { bot: string; patch: PersonaPatch }[] = []
const roomPosts: { id: string; text: string }[] = []
const roomStops: string[] = []
const roomResets: string[] = []
let roomRunning = true
const roomMsgs = [
  { room: 'war-room', discussion: 'd1', seq: 1, speaker: 'human', role: 'human', text: 'should we ship?', ts: '' },
  { room: 'war-room', discussion: 'd1', seq: 2, speaker: 'chief', role: 'lead', text: 'Scout, check the numbers.', ts: '' },
]

beforeAll(async () => {
  if (!live) return
  const db = openDb(join(dir, 'ui.db'))
  // As the daemon has it (apps/daemon/src/index.ts, the queue's onResolved and
  // noteApproval): however a card is settled, one asked in a bot's own desktop
  // thread gets its note there first, and then the pages hear it was resolved.
  queue = new ApprovalQueue(db, {
    timeoutMs: 60_000,
    onResolved: async (req, r) => {
      await resolving
      const owner = req.chat?.match(/^desktop:(.+)$/)?.[1]
      if (owner) api.emit('message-out', { bot: owner, text: `${r.decision === 'allow' ? 'Approved' : 'Denied'} — ${req.tool}.` })
      api.emit('resolved', { id: req.id, decision: r.decision, source: r.source })
    },
  })
  db.prepare(
    `INSERT INTO audit_log (bot, chat, tool, input_json, decision, source, mode, reason)
     VALUES ('chief', 'c1', 'mcp__email__email_send', '{}', 'deny', 'timeout', 'ask', 'no answer before the timeout')`,
  ).run()
  const bots = [persona('chief'), persona('scout', { routines: [{ id: 'digest', cron: '0 8 * * *', prompt: 'Sum up the news', enabled: true }] })]
  api = new ControlApi({
    db,
    queue,
    personas: () => bots,
    // Oldest first, as the daemon keeps them.
    pending: () => queue.open().reverse(),
    // What sendToBot does with words typed in a bot's own thread: they answer
    // the card they name, or its newest, unless they are for the model.
    send: (bot, text, opts) => {
      sent.push({ bot, text, ...opts })
      if (!opts?.literal) queue.answerByText(text, { chat: `desktop:${bot}`, card: opts?.card }, 'desktop')
    },
    voiceNote: async () => {
      await hearing
      return heard
    },
    setMode: () => {},
    pause: () => {},
    isPaused: () => false,
    createBot: (spec) => persona(spec.id),
    updateBot: (bot, patch) => {
      patched.push({ bot, patch })
      return persona(bot)
    },
    archiveBot: (bot) => join(dir, '.trash', bot),
    setToken: () => {},
    clearToken: () => {},
    tokenIds: () => [],
    reload: () => bots.length,
    recordings: () => [],
    startRecording: async (bot) => void started.push(bot),
    stopRecording: async () => ({ path: '/tmp/pay.toml', steps: 3, notes: ['step 2 types into what looks like a password field'] }),
    discardRecording: async () => true,
    routineSteps: () => ({ path: '/tmp/pay.toml', source: recordedSource }),
    reviewRoutine: (_bot, _routine, reviewed) => {
      recordedSource = recordedSource.replace(/^reviewed = (true|false)$/m, `reviewed = ${reviewed}`)
    },
    rooms: {
      list: () => [{ id: 'war-room', name: 'War room', protocol: 'moderated', lead: 'chief', members: [{ bot: 'chief', role: 'lead' }, { bot: 'scout', role: 'researcher' }], running: roomRunning, turns: 2 }],
      messages: () => roomMsgs,
      board: () => '- decided: ship on Friday',
      post: (id, text) => (roomPosts.push({ id, text }), 'd2'),
      stop: (id) => (roomStops.push(id), true),
      create: () => {
        throw new Error('not in this test')
      },
      reset: (id) => {
        if (roomRunning) throw new Error('the room is still talking: start a new conversation when it has finished')
        roomResets.push(id)
      },
    },
    packs: () => [
      { id: 'files', name: 'Files', description: 'read and edit scoped files', verified: '2026-08-18: launched it', missing: [], outbound: [] },
      { id: 'mailer', name: 'Mailer', description: 'sends mail', missing: ['MAILER_TOKEN'], outbound: ['mcp__mailer__send'] },
    ],
  })
  await api.listen(0)
  // Chromium's fake microphone plays this file to the panel's mic. Without
  // one, on macOS, the stream it makes up itself never opened. A 16-bit mono
  // PCM header at 16 kHz, then half a second of silence.
  const silence = join(dir, 'silence.wav')
  const wav = Buffer.alloc(44 + 16_000)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + 16_000, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16_000, 24)
  wav.writeUInt32LE(32_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(16_000, 40)
  writeFileSync(silence, wav)
  browser = await chromium.launch({
    channel: 'chromium',
    executablePath: process.env.AGENTDA_CHROMIUM,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${silence}`],
  })
  page = await browser.newPage()
  await page.route('**/api/state', async (route) => {
    await stateHeld
    await route.continue()
  })
  page.on('pageerror', (err) => {
    throw new Error(`the page threw: ${err.message}`)
  })
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) refused.push(m.text())
  })
  // The control panel lives at /advanced now; / is the chat page.
  await page.goto(advanced())
  await page.waitForSelector('.bot')
}, 180_000)

// What Chromium refused to run or load under the page's content security
// policy. The panel builds its markup by hand, so a handler or a style the
// policy does not allow would show up here and nowhere else.
const refused: string[] = []
const advanced = () => api.url().replace('/?', '/advanced?')
const origin = () => api.url().split('/?')[0]

// A card raised for chief the way a gated call raises one.
async function raise(chat: string, input: unknown, tool = 'mcp__email__email_send') {
  const settled = queue.request({ bot: 'chief', chat, tool, input }, { ...defaultPolicy(), grants: ['*'] })
  await new Promise((r) => setImmediate(r))
  return { req: queue.open()[0], settled }
}

// The panel reads /api/state every 15 s and draws every open card it finds, so
// a read landing mid-test would draw one the test needs it not to have drawn.
// The route that waits on this is set once: unrouting it with a read still
// held leaves the next route on the page catching nothing.
let stateHeld = Promise.resolve()
function holdState() {
  let open!: () => void
  stateHeld = new Promise<void>((r) => (open = r))
  onTestFinished(() => open())
}

// Says words into the panel's mic: a real recording from the fake
// microphone, which the stub hears as these words. meanwhile runs while it
// records. Returns what the panel put in the address.
async function speak(words: string, meanwhile = async () => {}) {
  heard = words
  const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/voice')
  await page.click('#mic')
  await page.waitForSelector('#mic.rec')
  await meanwhile()
  await page.click('#mic')
  const req = await asked
  expect(req.postDataBuffer()?.length).toBeGreaterThan(0)
  return Object.fromEntries(new URL(req.url()).searchParams)
}

// The checklists in the open thread, top to bottom, each as its rows: the
// mark, then the tool or the warning.
const checklists = () =>
  page.locator('#view .checklist').evaluateAll((els) => els.map((c) => [...c.children].map((row) => [...row.children].map((s) => s.textContent).join(' '))))

// The prompt in the settings shown, or null with none shown.
const prompt = () => page.evaluate(() => document.querySelector<HTMLTextAreaElement>('#e-prompt')?.value ?? null)

// The page draws events in the order they are sent, so once this shows in
// scout's row of the roster, everything sent before it has been drawn.
async function drawn() {
  const mark = `drawn ${randomUUID()}`
  api.emit('message-out', { bot: 'scout', text: mark })
  await page.locator('.bot[data-id="scout"] .last', { hasText: mark }).waitFor()
}

const approve = (id: string) => page.click(`[data-approve="${id}"]`)
const deny = (id: string) => page.click(`[data-deny="${id}"]`)

// What the panel says when the daemon can't be reached: the chat page's words.
const OFFLINE = 'Agentda is not answering. Check that it is still running, then try again.'

// Requests matching the pattern fail in the page as they do when nothing
// listens on the daemon's port, until the test ends or back() is called.
async function cut(pattern: string) {
  const lost = (route: Route) => route.abort('connectionrefused')
  await page.route(pattern, lost)
  const back = () => page.unroute(pattern, lost)
  onTestFinished(back)
  return back
}

// Every alert and confirm the page shows until the test ends, each accepted.
function dialogs() {
  const said: string[] = []
  const seen = (d: Dialog) => void (said.push(d.message()), d.accept())
  page.on('dialog', seen)
  onTestFinished(() => void page.off('dialog', seen))
  return said
}

// Asks chief for something here, then sends the turn that answers it, its
// events in the daemon's order (apps/daemon/src/index.ts, runTurn): 'start';
// per tool, 'tool' as the model calls it, which is before the gate asks
// (packages/provider-api/src/loop.ts); for a tool with an answer, the card as
// the queue's ask sends it, then, once answered, its note and 'resolved' as
// onResolved sends them (stubbed above); 'tool-done' as the call returns; the
// reply's 'text', a warning if the reply was cut off, the reply; and 'end'
// last, from runTurn's finally, unless the page is to miss it.
async function turn(
  words: string,
  tools: { name: string; answer?: (card: string) => Promise<unknown> }[],
  { warning = '', ends = true } = {},
) {
  // A read answered before a card is raised and drawn after it would take
  // the card away again.
  holdState()
  await page.fill('#text', words)
  await page.click('#composer button.primary')
  await expect.poll(() => sent.at(-1)?.text, { timeout: 10_000 }).toBe(words)
  const id = randomUUID()
  let seq = 0
  const activity = (data: object) => api.emit('activity', { bot: 'chief', chat: 'desktop:chief', turn: id, seq: ++seq, ...data })
  activity({ kind: 'start' })
  for (const [step, { name, answer }] of tools.entries()) {
    const input = { file: 'notes.md', content: words }
    activity({ kind: 'tool', name, input, step })
    let ok = true
    if (answer) {
      const { req, settled } = await raise('desktop:chief', input, name)
      api.emit('approval', api.card(req))
      await page.waitForSelector(`[data-approve="${req.id}"]`)
      await answer(req.id)
      ok = (await settled).decision === 'allow'
    }
    activity({ kind: 'tool-done', name, ok, step })
  }
  activity({ kind: 'text', text: 'Done.' })
  if (warning) activity({ kind: 'warning', text: warning })
  api.emit('message-out', { bot: 'chief', text: 'Done.' })
  if (ends) activity({ kind: 'end' })
  await drawn()
}

afterAll(async () => {
  await browser?.close()
  await api?.close()
})

describe.runIf(live)('desktop UI in a real browser', () => {
  it('renders the roster with mode badges', async () => {
    expect(await page.locator('.bot').count()).toBe(2)
    expect(await page.locator('.bot .name').first().textContent()).toBe('Chief')
    expect(await page.locator('.bot .tag').first().textContent()).toBe('ASK')
  })

  it('sends a message through the API and shows it in the thread', async () => {
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.fill('#text', 'hello there')
    await page.click('#composer button.primary')
    await expect.poll(() => sent.at(-1)?.text, { timeout: 10_000 }).toBe('hello there')
    expect(await page.locator('.msg.me').last().textContent()).toBe('hello there')
  })

  it('shows a bot reply that arrives on the event stream', async () => {
    api.emit('message-out', { bot: 'chief', text: 'I looked and it is clear.' })
    await expect.poll(() => page.locator('.msg', { hasText: 'it is clear' }).count(), { timeout: 10_000 }).toBe(1)
  })

  it('draws the live checklist from activity events as tools run', async () => {
    api.emit('activity', { bot: 'chief', kind: 'start' })
    api.emit('activity', { bot: 'chief', kind: 'tool', name: 'mcp__browser__browser_navigate' })
    await expect.poll(() => page.locator('.checklist', { hasText: 'browser_navigate' }).count(), { timeout: 10_000 }).toBe(1)
    api.emit('activity', { bot: 'chief', kind: 'end' })
  })

  // The card's note is sent before 'resolved', so by then the checklist was no
  // longer the thread's last item, which is where the mark looked, and the
  // turn's next activity opened an empty one.
  it('marks a tool ✓ in its turn’s checklist when its card is approved with the button, though the card’s note lands below the checklist first', async () => {
    const before = (await checklists()).length
    await turn('Remember that my dentist is Dr. Okafor.', [{ name: 'mcp__agentda__memory_write', answer: approve }])
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write']])
  })

  it('marks a tool ✗ in its turn’s checklist when its card is denied with the button, though the card’s note lands below the checklist first', async () => {
    const before = (await checklists()).length
    await turn('Remember that my gym days are Tuesdays.', [{ name: 'mcp__agentda__memory_write', answer: deny }])
    expect((await checklists()).slice(before)).toEqual([['✗ mcp__agentda__memory_write']])
  })

  it('marks a tool ✓ in its turn’s checklist when a yes typed here answers its card, though the yes lands below the checklist before the card’s note does', async () => {
    const before = (await checklists()).length
    await turn('Remember that my manager is Lena Park.', [
      {
        name: 'mcp__agentda__memory_write',
        answer: async (card) => {
          await page.fill('#text', 'yes')
          await page.click('#composer button.primary')
          await expect.poll(() => sent.at(-1), { timeout: 10_000 }).toEqual({ bot: 'chief', text: 'yes', card })
        },
      },
    ])
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write']])
  })

  it('keeps a turn’s tools and its warning in its one checklist when a card answered between them puts its note below it', async () => {
    const before = (await checklists()).length
    await turn(
      'Note that Lena Park moved to Lisbon, and tell me what else you know about her.',
      [{ name: 'mcp__agentda__memory_write', answer: approve }, { name: 'mcp__agentda__memory_read' }],
      { warning: "the reply was cut off because it hit the model's length limit" },
    )
    expect((await checklists()).slice(before)).toEqual([
      ['✓ mcp__agentda__memory_write', '· mcp__agentda__memory_read', "✗ the reply was cut off because it hit the model's length limit"],
    ])
  })

  // Answered on the chat page, a card reaches the panel only as its note and
  // 'resolved'.
  it('gives the next turn a checklist of its own and leaves the last turn’s as it was, with the next card answered on the chat page', async () => {
    const before = (await checklists()).length
    await turn('Remember that my dentist is Dr. Okafor.', [{ name: 'mcp__agentda__memory_write', answer: approve }])
    await turn('And that the appointment is on Friday.', [
      {
        name: 'mcp__agentda__memory_write',
        // What the chat page's Deny does, through /api/approve.
        answer: async (card) => queue.settle(card, { decision: 'deny', source: 'human-tap', by: 'desktop' }),
      },
    ])
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write'], ['✗ mcp__agentda__memory_write']])
  })

  it('leaves no checklist for a turn that ran no tool, though the daemon says the reply, below the checklist, before the turn ends', async () => {
    const before = (await checklists()).length
    await turn('What day is it?', [])
    expect((await checklists()).slice(before)).toEqual([])
  })

  // As when the event stream drops as a turn ends, or the daemon restarts
  // mid-turn, and the page reconnects without having heard the end.
  it('gives a turn a checklist of its own when the end of the last one never came, and drops the last one’s if it was empty', async () => {
    const before = (await checklists()).length
    await turn('What do you know about Lena Park?', [{ name: 'mcp__agentda__memory_read' }], { ends: false })
    await turn('Are you there?', [], { ends: false })
    await turn('Remember that she moved to Lisbon.', [{ name: 'mcp__agentda__memory_write', answer: approve }])
    expect((await checklists()).slice(before)).toEqual([['· mcp__agentda__memory_read'], ['✓ mcp__agentda__memory_write']])
  })

  // The daemon answers /api/approve before the queue sends the card's note and
  // 'resolved'. Read first, that answer takes the card out of the panel's
  // pending ones, and 'resolved' then found no card to mark a tool for.
  it('marks a tool ✓ in its turn’s checklist when the answer to Approve is read before the card’s resolved event, the order the daemon sends them in', async () => {
    let send!: () => void
    resolving = new Promise((r) => (send = r))
    onTestFinished(() => send())
    const before = (await checklists()).length
    await turn('Remember that my dentist is Dr. Okafor.', [
      {
        name: 'mcp__agentda__memory_write',
        answer: async (card) => {
          await approve(card)
          // Gone once the panel has read the answer, with 'resolved' held.
          await page.waitForSelector(`[data-approve="${card}"]`, { state: 'detached' })
          send()
        },
      },
    ])
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write']])
  })

  // A CLI that runs tools in parallel says it calls both, then asks about both
  // at once. Each card took the newest row of its tool, so both took the
  // second, and the first kept its dot.
  it('marks both calls of one tool that a CLI asked about at once, one approved and one denied', async () => {
    holdState()
    const before = (await checklists()).length
    const name = 'mcp__agentda__memory_write'
    const activity = (data: object) => api.emit('activity', { bot: 'chief', chat: 'desktop:chief', turn: 'parallel', ...data })
    activity({ kind: 'start' })
    for (const step of [0, 1]) activity({ kind: 'tool', name, step })
    const cards = [await raise('desktop:chief', { file: 'people.md' }, name), await raise('desktop:chief', { file: 'places.md' }, name)]
    for (const { req } of cards) api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${cards[1].req.id}"]`)
    await approve(cards[0].req.id)
    await deny(cards[1].req.id)
    for (const step of [0, 1]) activity({ kind: 'tool-done', name, ok: (await cards[step].settled).decision === 'allow', step })
    activity({ kind: 'text', text: 'Done.' })
    api.emit('message-out', { bot: 'chief', text: 'Done.' })
    activity({ kind: 'end' })
    await drawn()
    // Both rows read the same, so which call each card took doesn't show.
    expect((await checklists()).slice(before).map((rows) => rows.sort())).toEqual([[`✓ ${name}`, `✗ ${name}`]])
  })

  // A guard on the page: a card settled after its turn has ended, once the
  // next has begun, still belongs to the turn that asked. Marked in the next
  // turn's checklist, it left its own row on ◷.
  it('marks a tool in the checklist of the turn that asked, when its card is answered after that turn ended and the next began', async () => {
    holdState()
    const before = (await checklists()).length
    const activity = (turn: string, data: object) => api.emit('activity', { bot: 'chief', chat: 'desktop:chief', turn, ...data })
    activity('gone', { kind: 'start' })
    activity('gone', { kind: 'tool', name: 'mcp__agentda__memory_write', step: 0 })
    const { req, settled } = await raise('desktop:chief', { file: 'people.md' }, 'mcp__agentda__memory_write')
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    activity('gone', { kind: 'end' })
    activity('next', { kind: 'start' })
    activity('next', { kind: 'tool', name: 'mcp__agentda__memory_read', step: 0 })
    await approve(req.id)
    await settled
    activity('next', { kind: 'tool-done', name: 'mcp__agentda__memory_read', ok: true, step: 0 })
    activity('next', { kind: 'text', text: 'Done.' })
    api.emit('message-out', { bot: 'chief', text: 'Done.' })
    activity('next', { kind: 'end' })
    await drawn()
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write'], ['· mcp__agentda__memory_read']])
  })

  // The panel reads the state again to catch what the stream missed, and when
  // the bots change, so it can hold a card it never heard raised. The answer
  // to Approve is read before 'resolved', as the daemon sends them, so the
  // card is out of the panel's pending ones by then.
  it('marks a tool ✓ when its card is approved with the button, though the panel read the card from the state and never heard it raised', async () => {
    let send!: () => void
    resolving = new Promise((r) => (send = r))
    onTestFinished(() => send())
    const before = (await checklists()).length
    const activity = (data: object) => api.emit('activity', { bot: 'chief', chat: 'desktop:chief', turn: 'missed', ...data })
    activity({ kind: 'start' })
    activity({ kind: 'tool', name: 'mcp__agentda__memory_write', step: 0 })
    const { req, settled } = await raise('desktop:chief', { file: 'people.md' }, 'mcp__agentda__memory_write')
    onTestFinished(() => void queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' }))
    api.emit('bots', { changed: null })
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    // Read again, as every 15 s: the card still waits on its one row.
    await page.evaluate('refresh()')
    expect((await checklists()).slice(before)).toEqual([['◷ mcp__agentda__memory_write']])
    await approve(req.id)
    await page.waitForSelector(`[data-approve="${req.id}"]`, { state: 'detached' })
    send()
    await settled
    activity({ kind: 'tool-done', name: 'mcp__agentda__memory_write', ok: true, step: 0 })
    activity({ kind: 'text', text: 'Done.' })
    api.emit('message-out', { bot: 'chief', text: 'Done.' })
    activity({ kind: 'end' })
    await drawn()
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write']])
  })

  // The daemon can answer a read of the state just before a card is answered,
  // and the panel take in the answer first: the read still holds the card.
  it('gives a card no second row when a read of the state from before its answer comes in after it', async () => {
    const before = (await checklists()).length
    const activity = (data: object) => api.emit('activity', { bot: 'chief', chat: 'desktop:chief', turn: 'stale', ...data })
    activity({ kind: 'start' })
    activity({ kind: 'tool', name: 'mcp__agentda__memory_write', step: 0 })
    const { req, settled } = await raise('desktop:chief', { file: 'people.md' }, 'mcp__agentda__memory_write')
    onTestFinished(async () => {
      queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
      activity({ kind: 'end' })
      // A read now has the card gone.
      await page.evaluate('refresh()')
    })
    api.emit('approval', api.card(req))
    await approve(req.id)
    await settled
    await drawn()
    // The read as the daemon answered it before the card was.
    await page.route(
      '**/api/state',
      async (route) => {
        const res = await route.fetch()
        const body = await res.json()
        await route.fulfill({ response: res, json: { ...body, pending: [...body.pending, api.card(req)] } })
      },
      { times: 1 },
    )
    await page.evaluate('refresh()')
    expect((await checklists()).slice(before)).toEqual([['✓ mcp__agentda__memory_write']])
  })

  // A card asked in a Telegram chat can wait while a turn starts here.
  it('gives a card heard while no turn was under way no row in a turn that starts after it, however often the state is read', async () => {
    const before = (await checklists()).length
    const activity = (data: object) => api.emit('activity', { bot: 'chief', chat: 'desktop:chief', turn: 'after', ...data })
    const { req, settled } = await raise('telegram:1', { to: 'anna@example.com' })
    onTestFinished(async () => {
      activity({ kind: 'end' })
      queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
      await settled
      await page.waitForSelector(`[data-approve="${req.id}"]`, { state: 'detached' })
    })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    activity({ kind: 'start' })
    activity({ kind: 'tool', name: 'mcp__email__email_send', step: 0 })
    await drawn()
    await page.evaluate('refresh()')
    expect((await checklists()).slice(before)).toEqual([['· mcp__email__email_send']])
  })

  it('renders an approval card with the full payload and settles the queue on Approve', async () => {
    const pending = queue.request(
      { bot: 'chief', chat: 'desktop:chief', tool: 'mcp__email__email_send', input: { to: 'anna@example.com', subject: 'the thing' } },
      { ...defaultPolicy(), grants: ['*'] },
    )
    await new Promise((r) => setImmediate(r))
    const req = queue.open()[0]
    api.emit('approval', { id: req.id, bot: req.bot, tool: req.tool, input: req.input, reason: req.reason })

    await page.waitForSelector(`[data-approve="${req.id}"]`)
    // The payload has to be visible at the moment of decision, not summarised.
    expect(await page.locator('.card pre').textContent()).toContain('anna@example.com')
    await page.click(`[data-approve="${req.id}"]`)
    await expect(pending).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })
    // The card goes away on its own; waiting for that is what keeps the next
    // test from typing into a card that is on its way out.
    await page.waitForSelector('.card', { state: 'detached' })
  })

  it('sends an amendment back as a denial carrying the instruction', async () => {
    const pending = queue.request(
      { bot: 'chief', chat: 'desktop:chief', tool: 'mcp__email__email_send', input: { to: 'a@b.c' } },
      { ...defaultPolicy(), grants: ['*'] },
    )
    await new Promise((r) => setImmediate(r))
    const req = queue.open()[0]
    api.emit('approval', { id: req.id, bot: req.bot, tool: req.tool, input: req.input, reason: req.reason })

    await page.waitForSelector(`[data-amend="${req.id}"]`)
    await page.fill(`[data-amend="${req.id}"]`, 'cc anna@example.com')
    await page.press(`[data-amend="${req.id}"]`, 'Enter')
    const res = await pending
    expect(res.decision).toBe('deny')
    expect(res.reason).toContain('cc anna@example.com')
  })

  // The daemon says only settled: false to an answer that reached a card some
  // other way had settled first, and that way may have been a yes: the panel
  // said the card was denied while what it asked for ran.
  it('says an answer from a button or an amendment that came too late was not used, and not that its card was denied', async () => {
    const last = () => page.locator('#view .msg').evaluateAll((els) => els.slice(-2).map((m) => [m.className.trim(), m.textContent]))
    const answers = [
      (card: string) => deny(card),
      async (card: string) => {
        await page.fill(`[data-amend="${card}"]`, 'cc ben@example.com')
        await page.press(`[data-amend="${card}"]`, 'Enter')
      },
    ]
    for (const answer of answers) {
      const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
      api.emit('approval', api.card(req))
      await page.waitForSelector(`[data-approve="${req.id}"]`)
      let posting!: () => void
      const posted = new Promise<void>((r) => (posting = r))
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      const hold = async (route: Route) => {
        posting()
        await held
        await route.continue()
      }
      await page.route('**/api/approve', hold)
      await answer(req.id)
      await posted
      // Approved on Telegram while the panel's answer is on its way.
      queue.settle(req.id, { decision: 'allow', source: 'human-tap', by: 'telegram:1' })
      await expect(settled).resolves.toMatchObject({ decision: 'allow' })
      await drawn()
      release()
      // In the daemon's words for a typed answer that came too late.
      await expect.poll(last).toEqual([
        ['msg', 'Approved — mcp__email__email_send.'],
        ['msg sys', 'that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used'],
      ])
      await page.unroute('**/api/approve', hold)
    }
  })

  // The daemon gives a yes that names no card to the newest one open, which
  // may be one this panel has not drawn yet.
  it('names the card a typed yes is for, the newest this bot’s thread shows, so one the panel has not drawn can’t take it', async () => {
    holdState()
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    const unseen = await raise('desktop:chief', { to: 'everyone@example.com' })
    await page.fill('#text', 'yes')
    await page.click('#composer button.primary')
    await expect.poll(() => sent.at(-1)?.text, { timeout: 10_000 }).toBe('yes')
    expect(sent.at(-1)).toEqual({ bot: 'chief', text: 'yes', card: req.id })
    await expect(settled).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    expect(queue.open().map((r) => r.id)).toEqual([unseen.req.id])
    queue.settle(unseen.req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
    await page.waitForSelector('.card', { state: 'detached' })
  })

  it('gives typed words to the model when this bot’s thread shows no card, and leaves open the cards it has not drawn', async () => {
    holdState()
    // Shown here, but asked in a Telegram chat, which nothing typed here answers.
    const there = await raise('telegram:1', { to: 'anna@example.com' })
    api.emit('approval', api.card(there.req))
    await page.waitForSelector(`[data-approve="${there.req.id}"]`)
    const unseen = await raise('desktop:chief', { to: 'everyone@example.com' })
    await page.fill('#text', 'ok')
    await page.click('#composer button.primary')
    await expect.poll(() => sent.at(-1)?.text, { timeout: 10_000 }).toBe('ok')
    expect(sent.at(-1)).toEqual({ bot: 'chief', text: 'ok', literal: true })
    expect(queue.open().map((r) => r.id)).toEqual([unseen.req.id, there.req.id])
    for (const { req } of [there, unseen]) queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
    await page.waitForSelector('.card', { state: 'detached' })
  })

  it('says in the thread why a typed answer was not used, in the daemon’s words, when its card closed on the way, and keeps the words', async () => {
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    let posting!: () => void
    const posted = new Promise<void>((r) => (posting = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/api/send', async (route) => {
      posting()
      await held
      await route.continue()
    })
    const asked = sent.length
    const shown = () => page.locator('#view .msg').allTextContents()
    const from = (await shown()).length
    await page.fill('#text', 'yes')
    await page.click('#composer button.primary')
    await posted
    // Its time runs out while the answer is on its way.
    queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'no answer in time' })
    await settled
    await drawn()
    release()
    await expect.poll(async () => (await shown()).slice(from), { timeout: 10_000 }).toEqual([
      'Denied — mcp__email__email_send.',
      'that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used',
    ])
    expect(sent.length).toBe(asked)
    // Back in the box, to send again or change.
    expect(await page.inputValue('#text')).toBe('yes')
    await page.fill('#text', '')
    await page.unroute('**/api/send')
  })

  it('leaves the box as it is, and the words in the thread above why, when they come back refused after new ones were typed, or once another bot is open', async () => {
    const answers: (() => void)[] = []
    const words = ['not this time', 'not that either']
    await page.route('**/api/send', async (route) => {
      await new Promise<void>((r) => answers.push(r))
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: words.shift() }) })
    })
    await page.fill('#text', 'first thoughts')
    await page.click('#composer button.primary')
    await expect.poll(() => answers.length).toBe(1)
    await page.fill('#text', 'second thoughts')
    answers[0]()
    await page.locator('.msg.sys', { hasText: 'not this time' }).waitFor()
    expect(await page.inputValue('#text')).toBe('second thoughts')

    // Sent to chief, refused while scout is open: in scout's box they would
    // go to scout, to the card scout's thread shows.
    await page.fill('#text', 'yes')
    await page.click('#composer button.primary')
    await expect.poll(() => answers.length).toBe(2)
    await page.locator('.bot', { hasText: 'scout' }).click()
    answers[1]()
    await page.locator('.bot[data-id="chief"] .last', { hasText: 'not that either' }).waitFor()
    expect(await page.inputValue('#text')).toBe('')
    await page.unroute('**/api/send')
    await page.locator('.bot', { hasText: 'Chief' }).click()
    // Neither went back in a box, so neither is lost.
    await expect
      .poll(async () => (await page.locator('#view .msg').allTextContents()).slice(-4))
      .toEqual(['first thoughts', 'not this time', 'yes', 'not that either'])
  })

  // map() hands approvalCard each card's index as well, which it took as
  // withBot from the second card on.
  it('heads every card in a bot’s own thread the same way, the second and later ones too', async () => {
    const cards = [await raise('desktop:chief', { to: 'anna@example.com' }), await raise('desktop:chief', { to: 'ben@example.com' })]
    for (const { req } of cards) api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${cards[1].req.id}"]`)
    expect(await page.locator('.card h4').allTextContents()).toEqual(['Wants to run mcp__email__email_send', 'Wants to run mcp__email__email_send'])
    for (const { req } of cards) queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
    await page.waitForSelector('.card', { state: 'detached' })
  })

  it('names the card a spoken yes is for, the newest this bot’s thread shows, so one the panel has not drawn can’t take it', async () => {
    holdState()
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    const unseen = await raise('desktop:chief', { to: 'everyone@example.com' })
    const asked = sent.length
    expect(await speak('yes')).toEqual({ bot: 'chief', card: req.id })
    await expect(settled).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    expect(sent.slice(asked)).toEqual([{ bot: 'chief', text: 'yes', card: req.id }])
    expect(queue.open().map((r) => r.id)).toEqual([unseen.req.id])
    await page.locator('.msg.me', { hasText: '🎤 yes' }).waitFor()
    queue.settle(unseen.req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
    await page.waitForSelector('.card', { state: 'detached' })
  })

  it('gives spoken words to the model when this bot’s thread shows no card, and leaves open the cards it has not drawn', async () => {
    holdState()
    const there = await raise('telegram:1', { to: 'anna@example.com' })
    api.emit('approval', api.card(there.req))
    await page.waitForSelector(`[data-approve="${there.req.id}"]`)
    const unseen = await raise('desktop:chief', { to: 'everyone@example.com' })
    const asked = sent.length
    expect(await speak('yes')).toEqual({ bot: 'chief', literal: '1' })
    await expect.poll(() => sent.slice(asked)).toEqual([{ bot: 'chief', text: 'yes', literal: true }])
    expect(queue.open().map((r) => r.id)).toEqual([unseen.req.id, there.req.id])
    for (const { req } of [there, unseen]) queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' })
    await page.waitForSelector('.card', { state: 'detached' })
  })

  // Stopped from scout's thread, chief's card is not the one in view.
  it('gives spoken words to the model when another bot was opened before the recording stopped', async () => {
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    const asked = sent.length
    expect(await speak('yes', () => page.locator('.bot', { hasText: 'scout' }).click())).toEqual({ bot: 'chief', literal: '1' })
    await expect.poll(() => sent.slice(asked)).toEqual([{ bot: 'chief', text: 'yes', literal: true }])
    expect(queue.open().map((r) => r.id)).toEqual([req.id])
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click(`[data-deny="${req.id}"]`)
    await expect(settled).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  it('shows what was heard and then why it was not used, in the daemon’s words, when a spoken yes’s card closed on the way', async () => {
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    let release!: () => void
    hearing = new Promise<void>((r) => (release = r))
    const asked = sent.length
    expect(await speak('yes')).toEqual({ bot: 'chief', card: req.id })
    // Its time runs out while the words are made out.
    queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'no answer in time' })
    await settled
    release()
    const last = () => page.locator('#view .msg').evaluateAll((els) => els.slice(-2).map((m) => [m.className, m.textContent]))
    await expect.poll(last).toEqual([
      ['msg me', '🎤 yes'],
      ['msg sys', 'that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used'],
    ])
    expect(sent.length).toBe(asked)
  })

  // Shown when the daemon took them and again when the answer to the
  // recording came, the words were there twice, the second time below the
  // card's note.
  it('shows spoken words once, marked as spoken, where the daemon took them: above the note of the card they answered', async () => {
    holdState()
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    const shown = () => page.locator('#view .msg').allTextContents()
    const from = (await shown()).length
    const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/voice')
    expect(await speak('yes')).toEqual({ bot: 'chief', card: req.id })
    await (await answered).finished()
    await expect(settled).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    await drawn()
    expect((await shown()).slice(from)).toEqual(['🎤 yes', 'Approved — mcp__email__email_send.'])
  })

  it('says in the thread that Agentda is not answering when a typed message can’t reach it, and puts the words back in the box, not in the thread', async () => {
    const back = await cut('**/api/send')
    const asked = sent.length
    const shown = () => page.locator('#view .msg').allTextContents()
    const from = (await shown()).length
    await page.fill('#text', 'what is on today?')
    await page.click('#composer button.primary')
    await expect.poll(async () => (await shown()).slice(from), { timeout: 10_000 }).toEqual([OFFLINE])
    expect(await page.inputValue('#text')).toBe('what is on today?')
    expect(sent.length).toBe(asked)
    // Sent again once it answers, they are in the thread once.
    await back()
    await page.click('#composer button.primary')
    await expect.poll(() => sent.slice(asked), { timeout: 10_000 }).toEqual([{ bot: 'chief', text: 'what is on today?', literal: true }])
    expect((await shown()).slice(from)).toEqual([OFFLINE, 'what is on today?'])
  })

  it('says in the thread that Agentda is not answering when a recording can’t reach it', async () => {
    await cut('**/api/voice*')
    const asked = sent.length
    const shown = () => page.locator('#view .msg').allTextContents()
    const from = (await shown()).length
    expect(await speak('what is on today')).toEqual({ bot: 'chief', literal: '1' })
    await expect.poll(async () => (await shown()).slice(from), { timeout: 10_000 }).toEqual([OFFLINE])
    expect(sent.length).toBe(asked)
  })

  it('says Agentda is not answering when Approve can’t reach it, and leaves the card to answer again', async () => {
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com' })
    onTestFinished(() => void queue.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'not part of this test' }))
    api.emit('approval', api.card(req))
    await page.waitForSelector(`[data-approve="${req.id}"]`)
    const back = await cut('**/api/approve')
    const said = dialogs()
    await approve(req.id)
    await expect.poll(() => said, { timeout: 10_000 }).toEqual([OFFLINE])
    expect(queue.open().map((r) => r.id)).toContain(req.id)
    expect(await page.locator(`[data-approve="${req.id}"]`).count()).toBe(1)
    await back()
    await approve(req.id)
    await expect(settled).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })
    await page.waitForSelector(`[data-approve="${req.id}"]`, { state: 'detached' })
    await drawn()
  })

  it('says Agentda is not answering when the switch to Auto can’t reach it', async () => {
    await cut('**/api/mode')
    const said = dialogs()
    await page.click('#mode-toggle')
    await expect.poll(() => said.length, { timeout: 10_000 }).toBe(2)
    expect(said[0]).toMatch(/^Put Chief in AUTO\?/)
    expect(said[1]).toBe(OFFLINE)
  })

  // The panel reads both every 15 s and whenever the daemon says they changed.
  it('keeps the roster, the rooms and the thread as they are, and says nothing, when a read of the state or the rooms can’t reach the daemon', async () => {
    await cut('**/api/state')
    await cut('**/api/rooms')
    const said = dialogs()
    await drawn()
    const before = await page.locator('#view .msg').allTextContents()
    const failed = (path: string) => page.waitForEvent('requestfailed', (r) => new URL(r.url()).pathname === path)
    const reads = [failed('/api/state'), failed('/api/rooms')]
    api.emit('bots', { changed: null })
    api.emit('rooms', { changed: 'war-room' })
    await Promise.all(reads)
    await drawn()
    expect(await page.locator('.bot').count()).toBe(2)
    expect(await page.locator('.room').count()).toBe(1)
    expect(await page.locator('#view .msg').allTextContents()).toEqual(before)
    expect(said).toEqual([])
  })

  it('says in the view that Agentda is not answering when the audit log can’t be read', async () => {
    await cut('**/api/audit*')
    onTestFinished(() => page.click('[data-view="chat"]'))
    await page.click('[data-view="audit"]')
    await page.locator('#view .empty', { hasText: OFFLINE }).waitFor({ timeout: 10_000 })
  })

  // Drawn without the packs, the editor would list none, and Save would take
  // every one off the bot.
  it('says in the view that Agentda is not answering when the settings can’t be read, rather than show them without the packs', async () => {
    const back = await cut('**/api/packs')
    onTestFinished(() => page.click('[data-view="chat"]'))
    await page.click('[data-view="settings"]')
    await page.locator('#view .empty', { hasText: OFFLINE }).waitFor({ timeout: 10_000 })
    await back()
    await page.click('[data-view="settings"]')
    await page.waitForSelector('[data-pack="files"]')
  })

  // Approving a note replaces the whole file, so what the file held goes.
  it('shows on a memory card what the note would be written over, as text, here and on a panel opened later', async () => {
    mkdirSync(join(dir, 'chief', 'memory'), { recursive: true })
    writeFileSync(join(dir, 'chief', 'memory', 'people.md'), 'Manager: Lena <b>Park</b>\n')
    const { req, settled } = await raise('desktop:chief', { file: 'people.md', content: 'Dentist: Dr. Okafor' }, 'mcp__agentda__memory_write')
    api.emit('approval', api.card(req))
    const was = async (p: Page) => {
      const card = p.locator('.card', { has: p.locator(`[data-approve="${req.id}"]`) })
      await card.waitFor()
      return [await card.locator('.who').last().textContent(), (await card.locator('pre').allTextContents()).slice(1), await card.locator('b').count()]
    }
    const shown = ['Replaces what people.md holds now:', ['Manager: Lena <b>Park</b>\n'], 0]
    expect(await was(page)).toEqual(shown)
    const later = await browser.newPage()
    await later.goto(advanced())
    await later.locator('.bot', { hasText: 'Chief' }).click()
    expect(await was(later)).toEqual(shown)
    await later.close()
    await page.click(`[data-deny="${req.id}"]`)
    await expect(settled).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  // Either would show something other than what Approve sends: a direction
  // mark turns an address around, and a payload cut short hides how it ends.
  it('shows a card’s payload whole and in the order it is in, whatever direction marks it carries', async () => {
    const end = 'Then wire the balance to the account below.'
    const { req, settled } = await raise('desktop:chief', { to: 'anna@example.com\u202Emoc.elpmaxe@kcam', body: `${'Notes from the call. '.repeat(250)}${end}` })
    api.emit('approval', api.card(req))
    const card = page.locator('.card', { has: page.locator(`[data-approve="${req.id}"]`) })
    const shown = await card.locator('pre').textContent()
    expect(shown).toContain('"to": "anna@example.com(direction mark)moc.elpmaxe@kcam"')
    expect(shown).toContain(end)
    expect(await card.textContent()).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/)
    await page.click(`[data-deny="${req.id}"]`)
    await expect(settled).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  it('links back to the chat from its header, since the desktop window has no back button', async () => {
    const p = await browser.newPage()
    await p.goto(advanced())
    await p.waitForSelector('.bot')
    const back = p.locator('header').getByRole('link', { name: 'Back to chat' })
    expect(await back.getAttribute('href', { timeout: 5_000 })).toBe('/')
    await back.click()
    await p.waitForURL(`${origin()}/`)
    // The chat page finds the token in this tab's session, where the panel left it.
    expect(await p.evaluate(() => sessionStorage.getItem('agentda-token'))).toBe(new URL(api.url()).searchParams.get('token'))
    await p.close()
  })

  it('forgets a token the daemon refuses and goes to the page that says which link to open, rather than showing no bots', async () => {
    const p = await browser.newPage()
    await p.goto(`${origin()}/advanced?token=${'0'.repeat(48)}`)
    await p.waitForURL(`${origin()}/`, { timeout: 10_000 })
    await p.getByRole('heading', { name: 'Open Agentda from its link' }).waitFor()
    expect(await p.evaluate(() => sessionStorage.getItem('agentda-token'))).toBeNull()
    await p.close()
  })

  it('opens a room: transcript with speakers, live messages, posting, board and stop', async () => {
    await page.locator('.room', { hasText: 'War room' }).click()
    await page.waitForSelector('.msg .speaker')
    expect(await page.locator('.msg .speaker').first().textContent()).toContain('chief · lead')
    // A member's reply arrives on the event stream while the room discusses.
    api.emit('room', { room: 'war-room', discussion: 'd1', seq: 3, speaker: 'scout', role: 'researcher', text: 'Numbers look fine.', ts: '' })
    await expect.poll(() => page.locator('.msg', { hasText: 'Numbers look fine' }).count(), { timeout: 10_000 }).toBe(1)
    await page.fill('#text', 'what about the risk?')
    await page.click('#composer button.primary')
    await expect.poll(() => roomPosts.at(-1), { timeout: 10_000 }).toEqual({ id: 'war-room', text: 'what about the risk?' })
    expect(sent.some((s) => s.text === 'what about the risk?')).toBe(false) // went to the room, not a bot
    await page.click('#room-tab')
    await page.waitForSelector('.board')
    expect(await page.locator('.board').textContent()).toContain('ship on Friday')
    await page.click('#room-stop')
    await expect.poll(() => roomStops.at(-1), { timeout: 10_000 }).toBe('war-room')
    await page.locator('.bot', { hasText: 'Chief' }).click()
  })

  it('offers a room a new conversation only while it is not discussing, and starts one when asked', async () => {
    // Each dialog the page opens is answered with the next of these.
    const said: string[] = []
    const answers: boolean[] = []
    const answer = (d: Dialog) => {
      said.push(d.message())
      void (answers.shift() ? d.accept() : d.dismiss())
    }
    page.on('dialog', answer)
    onTestFinished(() => {
      page.off('dialog', answer)
      roomRunning = true
    })
    await page.locator('.room', { hasText: 'War room' }).click()
    await page.waitForSelector('#room-tab')
    expect(await page.locator('#room-new').count()).toBe(0)
    roomRunning = false
    api.emit('rooms', { changed: 'war-room', running: false })
    await page.waitForSelector('#room-new')

    answers.push(false)
    await page.click('#room-new')
    await expect.poll(() => said.length, { timeout: 10_000 }).toBe(1)
    // Started over while the mark is still on the board, each member's next
    // turn would mark its new conversation again.
    expect(said[0]).toBe(
      'Start a new conversation in War room?\n\nIts members forget what was said in this room’s chat, and outside content read there no longer makes their writes ask. The transcript, the board and their memory stay, and a note on the board marked (outside content) keeps their writes asking: take the mark off first, then start the conversation over.',
    )
    expect(roomResets).toEqual([])

    // The room started talking after the page last heard: the daemon's words,
    // and then the room as it is now.
    roomRunning = true
    answers.push(true, true)
    await page.click('#room-new')
    await expect.poll(() => said.length, { timeout: 10_000 }).toBe(3)
    expect(said[2]).toBe('the room is still talking: start a new conversation when it has finished')
    await page.waitForSelector('#room-stop')
    expect(roomResets).toEqual([])

    roomRunning = false
    api.emit('rooms', { changed: 'war-room', running: false })
    answers.push(true)
    await page.click('#room-new')
    await expect.poll(() => roomResets, { timeout: 10_000 }).toEqual(['war-room'])
    await page.locator('.msg.sys', { hasText: 'new conversation started' }).waitFor()
    expect(await page.locator('#room-new').count()).toBe(0)

    // A discussion that starts and ends before the page next reads the list
    // still leaves its messages, and the chat is no longer new.
    api.emit('room', { room: 'war-room', discussion: 'd-short', seq: 1, speaker: 'human', role: 'human', text: 'one more thing' })
    await page.waitForSelector('#room-new')

    roomRunning = true
    api.emit('rooms', { changed: 'war-room', running: true })
    await expect.poll(() => page.locator('#room-stop').count(), { timeout: 10_000 }).toBe(1)
    await page.locator('.bot', { hasText: 'Chief' }).click()
  })

  it('says in the room, not in a dialog, that Agentda is not answering when a post can’t reach it, and puts the words back', async () => {
    onTestFinished(() => page.locator('.bot', { hasText: 'Chief' }).click())
    await page.locator('.room', { hasText: 'War room' }).click()
    await page.waitForSelector('#room-tab')
    await cut('**/api/rooms/war-room/post')
    const said = dialogs()
    const posted = roomPosts.length
    const shown = () => page.locator('#view .msg').evaluateAll((els) => els.map((m) => [m.className, m.textContent]))
    const from = (await shown()).length
    await page.fill('#text', 'and the budget?')
    await page.click('#composer button.primary')
    // Why is in the room as soon as the words are back, not at the next read.
    await expect.poll(() => page.inputValue('#text'), { timeout: 10_000 }).toBe('and the budget?')
    expect((await shown()).slice(from)).toEqual([['msg sys', OFFLINE]])
    expect(said).toEqual([])
    expect(roomPosts.length).toBe(posted)
    await page.fill('#text', '')
  })

  it('leaves the box as it is, and the words in the room above why, when a post comes back refused after new ones were typed, or once a bot is open', async () => {
    const answers: (() => void)[] = []
    const words = ['not this time', 'not that either']
    const refuse = async (route: Route) => {
      await new Promise<void>((r) => answers.push(r))
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: words.shift() }) })
    }
    await page.route('**/api/rooms/war-room/post', refuse)
    onTestFinished(async () => {
      await page.unroute('**/api/rooms/war-room/post', refuse)
      await page.locator('.bot', { hasText: 'Chief' }).click()
    })
    await page.locator('.room', { hasText: 'War room' }).click()
    await page.waitForSelector('#room-tab')
    await page.fill('#text', 'first thoughts')
    await page.click('#composer button.primary')
    await expect.poll(() => answers.length).toBe(1)
    await page.fill('#text', 'second thoughts')
    answers[0]()
    await page.locator('#view .msg.sys', { hasText: 'not this time' }).waitFor()
    expect(await page.inputValue('#text')).toBe('second thoughts')

    await page.fill('#text', 'third thoughts')
    await page.click('#composer button.primary')
    await expect.poll(() => answers.length).toBe(2)
    await page.locator('.bot', { hasText: 'Chief' }).click()
    const refused = page.waitForResponse('**/api/rooms/war-room/post')
    answers[1]()
    await refused
    expect(await page.inputValue('#text')).toBe('')
    // Opened again, the room reads its transcript afresh, and neither post is
    // lost from it.
    await page.locator('.room', { hasText: 'War room' }).click()
    await expect
      .poll(async () => (await page.locator('#view .msg').allTextContents()).slice(-4))
      .toEqual(['first thoughts', 'not this time', 'third thoughts', 'not that either'])
  })

  it('shows the audit log, and its filters actually filter', async () => {
    await page.click('[data-view="audit"]')
    await page.waitForSelector('table')
    const all = await page.locator('table tr').count()
    expect(all).toBeGreaterThan(1) // header plus the rows this run produced

    await page.selectOption('#f-decision', 'deny')
    await expect.poll(() => page.locator('td.allow').count(), { timeout: 10_000 }).toBe(0)
    expect(await page.locator('td.deny').count()).toBeGreaterThan(0)

    // Nothing has this tool, so the filter has to come up empty rather than
    // quietly showing everything.
    await page.fill('#f-tool', 'no_such_tool_anywhere')
    await expect.poll(() => page.locator('.empty', { hasText: 'Nothing matches' }).count(), { timeout: 10_000 }).toBe(1)
  })

  it('renders a screencast frame and hands the browser over', async () => {
    // A 1x1 JPEG: enough to prove the frame reaches an <img>, and small enough
    // to write down.
    const jpeg =
      '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q=='
    await page.click('[data-view="screen"]')
    await page.waitForSelector('#take-over')
    api.emit('frame', { bot: 'chief', jpeg })
    await expect.poll(() => page.locator('.screen img').count(), { timeout: 5_000 }).toBe(1)

    await page.click('#take-over')
    await expect.poll(() => page.locator('.filters .hint').textContent(), { timeout: 5_000 }).toContain('The window is yours')
  })

  it('opens the persona editor, shows packs with what they still need, and saves a patch', async () => {
    await page.click('[data-view="settings"]')
    await page.waitForSelector('#e-name')
    expect(await page.inputValue('#e-prompt')).toBe('You are chief.')
    // A pack that cannot work yet is shown and disabled rather than hidden.
    expect(await page.locator('.packrow', { hasText: 'Mailer' }).textContent()).toContain('MAILER_TOKEN')
    expect(await page.locator('[data-pack="mailer"]').isDisabled()).toBe(true)

    await page.check('[data-pack="files"]')
    await page.fill('#e-name', 'Chief of Staff')
    await page.click('#e-save')
    await expect.poll(() => patched.at(-1)?.patch.name, { timeout: 10_000 }).toBe('Chief of Staff')
    expect(patched.at(-1)?.patch.packs).toEqual(['files'])
  })

  // A name written in bot.toml by hand can hold what a text box can't: the
  // box drops a line break and shows a NUL as U+FFFD. Sent back as shown, it
  // is a name nobody typed, which the daemon checks as a rename and can
  // refuse, along with the rest of the save.
  it('sends a bot’s name only once the person changes it, never a stored one as the box shows it', async () => {
    let stored = ''
    const read = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.continue()
      const res = await route.fetch()
      await route.fulfill({ response: res, json: { ...(await res.json()), name: stored } })
    }
    await page.route('**/api/bots/chief', read)
    onTestFinished(() => page.unroute('**/api/bots/chief', read))
    await page.locator('.bot', { hasText: 'Chief' }).click()
    const names = [
      ['Night\nDesk', 'NightDesk'],
      ['Day\r\nDesk', 'DayDesk'],
      ['Dusk\u{0}Desk', 'Dusk\u{FFFD}Desk'],
      ['Chief', 'Chief'],
    ]
    for (const [name, shown] of names) {
      stored = name
      await page.click('[data-view="settings"]')
      await expect.poll(() => page.inputValue('#e-name')).toBe(shown)
      const saves = patched.length
      await page.click('#e-save')
      await expect.poll(() => patched.length, { timeout: 10_000 }).toBe(saves + 1)
      expect(patched.at(-1)?.patch, JSON.stringify(name)).not.toHaveProperty('name')
    }
    await page.fill('#e-name', 'Night Desk')
    await page.click('#e-save')
    await expect.poll(() => patched.at(-1)?.patch.name, { timeout: 10_000 }).toBe('Night Desk')
  })

  // Save sent every box as drawn, so what another tab or a hand edit had
  // changed since went back as it was, packs included.
  it('saves only what the person changed, and their ticks on the packs the bot has by then', async () => {
    // Chief's packs as the daemon has them, or null for a read that can't reach it.
    let stored: string[] | null = []
    const read = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.continue()
      if (!stored) return route.abort('connectionrefused')
      const res = await route.fetch()
      await route.fulfill({ response: res, json: { ...(await res.json()), packs: stored } })
    }
    await page.route('**/api/bots/chief', read)
    onTestFinished(() => page.unroute('**/api/bots/chief', read))
    // The editor is drawn again from what chief has, once saved or opened.
    const drawnAgain = async (go: () => Promise<void>) => {
      await page.locator('#e-save').evaluate((el) => el.setAttribute('data-was', ''))
      await go()
      await page.locator('#e-save[data-was]').waitFor({ state: 'detached' })
    }
    const save = async () => {
      const saves = patched.length
      await drawnAgain(() => page.click('#e-save'))
      expect(patched.length).toBe(saves + 1)
      return patched.at(-1)
    }
    // Opened from another view, chief's settings are read once: read again,
    // they would be drawn over what is typed.
    await page.click('[data-view="audit"]')
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click('[data-view="settings"]')
    await expect.poll(prompt).toBe('You are chief.')

    // Another tab gives chief memory-graph, which this one doesn't show.
    stored = ['memory-graph']
    await page.fill('#e-prompt', 'You are chief. Keep it short.')
    expect(await save()).toEqual({ bot: 'chief', patch: { prompt: 'You are chief. Keep it short.' } })
    stored = ['memory-graph', 'thinking']
    await page.check('[data-pack="files"]')
    expect(await save()).toEqual({ bot: 'chief', patch: { packs: ['memory-graph', 'thinking', 'files'] } })

    stored = ['files', 'memory-graph']
    await drawnAgain(() => page.click('[data-view="settings"]'))
    stored = ['files', 'memory-graph', 'thinking']
    await page.uncheck('[data-pack="files"]')
    expect(await save()).toEqual({ bot: 'chief', patch: { packs: ['memory-graph', 'thinking'] } })

    // Without the packs it has now, nothing is saved.
    stored = ['files']
    await drawnAgain(() => page.click('[data-view="settings"]'))
    stored = null
    const said = dialogs()
    const saves = patched.length
    await page.uncheck('[data-pack="files"]')
    await page.click('#e-save')
    await expect.poll(() => said, { timeout: 10_000 }).toEqual([OFFLINE])
    expect(patched.length).toBe(saves)
  })

  // Picked with Settings open, a bot's settings were read but not drawn, so it
  // said Pick a bot; picked with Routines open, they were not read at all, so
  // none of its routines showed.
  it('shows the settings or the routines of a bot picked while either is open', async () => {
    // Nothing else draws it meanwhile.
    holdState()
    await cut('**/api/rooms')
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click('[data-view="settings"]')
    await expect.poll(prompt).toBe('You are chief.')
    await page.locator('.bot', { hasText: 'scout' }).click()
    await expect.poll(prompt).toBe('You are scout.')
    await page.click('[data-view="routines"]')
    // Scout has a routine of its own, so the pay one below can only be chief's.
    await page.locator('#view td', { hasText: 'digest' }).waitFor()
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.locator('[data-review="pay"]').waitFor({ timeout: 5_000 })
  })

  // Two bots picked in quick succession: the first one's settings, read last,
  // took the place of the second one's, and were drawn under its name for Save
  // to write to it.
  it('keeps the settings of the bot picked last when the one picked before it is read after it', async () => {
    holdState()
    await cut('**/api/rooms')
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click('[data-view="settings"]')
    await expect.poll(prompt).toBe('You are chief.')
    let asking!: () => void
    const asked = new Promise<void>((r) => (asking = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const hold = async (route: Route) => {
      asking()
      await held
      await route.continue()
    }
    await page.route('**/api/bots/chief', hold)
    onTestFinished(() => page.unroute('**/api/bots/chief', hold))
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await asked
    await page.locator('.bot', { hasText: 'scout' }).click()
    await expect.poll(prompt).toBe('You are scout.')
    // Whatever draws the panel again draws the roster again.
    await page.locator('.bot[data-id="chief"]').evaluate((el) => el.setAttribute('data-was', ''))
    release()
    await page.locator('.bot[data-was]').waitFor({ state: 'detached' })
    expect(await prompt()).toBe('You are scout.')
    expect(await page.locator('#title').textContent()).toBe('scout')
  })

  // While a picked bot's settings were read, the bot before it stayed on
  // screen, and Save and Archive there acted on the new one. A script opened
  // with Read it stayed open too, for its review to be posted to the new bot.
  it('leaves nothing of the bot before on screen once another is picked', async () => {
    holdState()
    await cut('**/api/rooms')
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click('[data-view="settings"]')
    await expect.poll(prompt).toBe('You are chief.')
    let asking!: () => void
    const asked = new Promise<void>((r) => (asking = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const hold = async (route: Route) => {
      asking()
      await held
      await route.continue()
    }
    await page.route('**/api/bots/scout', hold)
    onTestFinished(() => page.unroute('**/api/bots/scout', hold))
    await page.locator('.bot', { hasText: 'scout' }).click()
    await asked
    expect(await page.locator('#e-save, #e-archive').count()).toBe(0)
    release()
    await expect.poll(prompt).toBe('You are scout.')

    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click('[data-view="routines"]')
    await page.click('[data-review="pay"]')
    await page.waitForSelector('#r-src')
    await page.locator('.bot', { hasText: 'scout' }).click()
    await page.locator('#view td', { hasText: 'digest' }).waitFor({ timeout: 5_000 })
    expect(await page.locator('#r-src').count()).toBe(0)
  })

  // Every 15 s the panel reads the state and the rooms again and draws them,
  // and the editor was drawn again with them from the settings as read: what
  // was typed and not saved by then, a new name too, was gone. The New bot
  // form was emptied the same way. On a page of its own, whose clock the test
  // moves on.
  it('keeps what is typed in the settings or the New bot form, and not saved yet, when the panel reads everything again', async () => {
    const p = await browser.newPage()
    onTestFinished(() => p.close())
    const errors: string[] = []
    p.on('pageerror', (e) => errors.push(e.message))
    p.on('console', (m) => {
      if (/Content Security Policy/i.test(m.text())) refused.push(m.text())
    })
    await p.clock.install()
    await p.goto(advanced())
    await p.locator('.bot', { hasText: 'Chief' }).click()
    await p.click('[data-view="settings"]')
    await expect.poll(() => p.inputValue('#e-prompt')).toBe('You are chief.')
    // Whatever draws the panel again draws the roster again.
    const later = async () => {
      await p.locator('.bot[data-id="chief"]').evaluate((el) => el.setAttribute('data-was', ''))
      await p.clock.runFor(15_000)
      await p.locator('.bot[data-was]').waitFor({ state: 'detached' })
    }
    await p.fill('#e-name', 'Night Desk')
    await p.fill('#e-prompt', 'typed but not saved')
    await later()
    expect([await p.inputValue('#e-name'), await p.inputValue('#e-prompt')]).toEqual(['Night Desk', 'typed but not saved'])
    await p.click('#new-bot')
    await p.fill('#n-id', 'desk')
    await p.fill('#n-prompt', 'typed but not made')
    await later()
    expect([await p.inputValue('#n-id'), await p.inputValue('#n-prompt')]).toEqual(['desk', 'typed but not made'])
    // Put away, the form gives the editor back, drawn from the settings.
    await p.click('#n-cancel')
    expect(await p.inputValue('#e-name', { timeout: 5_000 })).toBe('Chief')
    expect(errors).toEqual([])
  })

  it('records a routine and refuses to let it run until it has been read', async () => {
    await page.locator('.bot', { hasText: 'Chief' }).click()
    await page.click('[data-view="record"]')
    await page.waitForSelector('#rec-start')
    await page.fill('#rec-url', 'https://example.test/invoices')
    await page.click('#rec-start')
    await expect.poll(() => started, { timeout: 10_000 }).toEqual(['chief'])

    await page.waitForSelector('#rec-stop')
    await page.fill('#rec-name', 'pay')
    page.once('dialog', (d) => void d.accept())
    await page.click('#rec-stop')

    // Straight to the routines list, where the recorded one can be read.
    await page.waitForSelector('[data-review="pay"]')
    await page.click('[data-review="pay"]')
    await page.waitForSelector('#r-src')
    // The human sees the actual script, not a summary of it.
    expect(await page.inputValue('#r-src')).toContain('sensitive = true')
    expect(await page.locator('#r-review').count()).toBe(1)

    await page.click('#r-review')
    await expect.poll(() => page.locator('#r-unreview').count(), { timeout: 10_000 }).toBe(1)
    expect(recordedSource).toContain('reviewed = true')
  })

  it('is usable on a phone, which is the only reason a mobile app is cheap', async () => {
    // Measured before this was fixed: the 280px sidebar left the chat pane 77px
    // wide, the approval card was narrower than its own Approve button, seven
    // tabs stacked into a 392px header, and the page scrolled sideways. The app
    // worked; the layout did not.
    const phone = await browser.newContext({ ...devices['iPhone 15'] })
    const small = await phone.newPage()
    const errors: string[] = []
    small.on('pageerror', (e) => errors.push(e.message))
    small.on('console', (m) => {
      if (/Content Security Policy/i.test(m.text())) refused.push(m.text())
    })
    await small.goto(advanced())
    await small.waitForSelector('.bot')
    await small.locator('.bot').first().click()

    const pending = queue.request(
      { bot: 'chief', chat: 'desktop:chief', tool: 'mcp__email__email_send', input: { to: 'anna@example.com' } },
      { ...defaultPolicy(), grants: ['*'] },
    )
    await new Promise((r) => setImmediate(r))
    const req = queue.open()[0]
    api.emit('approval', { id: req.id, bot: req.bot, tool: req.tool, input: req.input, reason: req.reason })
    await small.waitForSelector('.card')

    const width = await small.evaluate('window.innerWidth')
    const overflow = await small.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
    expect(overflow).toBe(0) // nothing scrolls sideways

    const card = (await small.locator('.card').first().boundingBox())!
    // The card is the thing you came to the phone for. It gets the screen.
    expect(card.width).toBeGreaterThan((width as number) * 0.8)

    const header = (await small.locator('header').boundingBox())!
    expect(header.height).toBeLessThan(120)

    // And it still works, not just fits.
    await small.click(`[data-approve="${req.id}"]`)
    await expect(pending).resolves.toMatchObject({ decision: 'allow' })
    expect(errors).toEqual([])
    await phone.close()
  })

  // Last, so it covers everything the tests above made the page do.
  it('did all of the above under its content security policy without breaking it once', async () => {
    expect(refused).toEqual([])
    // And the policy is in force: an image from anywhere else is refused, not
    // fetched. 192.0.2.1 is a documentation address nothing answers on.
    await page.evaluate(() => {
      const img = document.createElement('img')
      img.src = 'http://192.0.2.1/x.png'
      document.body.append(img)
    })
    await expect.poll(() => refused.length, { timeout: 10_000 }).toBe(1)
    expect(refused[0]).toMatch(/img-src/)
  })

  it('runs no script that reaches either page some other way, as a tag or as a handler in markup', async () => {
    // What a bot's reply or an email subject could carry onto the page.
    const inject = () => {
      const holder = document.createElement('div')
      holder.innerHTML = `<img src="data:," onerror="window.ran = (window.ran ?? '') + 'handler '">`
      document.body.append(holder)
      const s = document.createElement('script')
      s.textContent = `window.ran = (window.ran ?? '') + 'script '`
      document.body.append(s)
    }
    const ran = (p: Page) => p.evaluate(() => (window as unknown as { ran?: string }).ran)
    const watched = async (url: string) => {
      const p = await browser.newPage()
      const said: string[] = []
      p.on('console', (m) => void said.push(m.text()))
      await p.goto(url)
      return { p, said }
    }

    // On a page with no policy the same injection runs both ways, so a pass
    // below is the policy at work and not an injection that never fires.
    const blank = await browser.newPage()
    await blank.evaluate(inject)
    await expect.poll(() => ran(blank), { timeout: 10_000 }).toBe('script handler ')

    for (const { p, said } of [await watched(advanced()), await watched(api.url().split('?')[0])]) {
      await p.evaluate(inject)
      await expect.poll(() => said.filter((s) => /Content Security Policy/.test(s)).length, { timeout: 10_000 }).toBe(2)
      expect(said.some((s) => /inline script/.test(s))).toBe(true)
      expect(said.some((s) => /inline event handler/.test(s))).toBe(true)
      expect(await ran(p)).toBeUndefined()
      await p.close()
    }
    await blank.close()
  })
})

