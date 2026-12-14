import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { amendmentReason, ApprovalQueue, ChatLog, defaultPolicy, OUTSIDE, openDb, type Persona } from '@agentda/core'
import { PROVIDERS } from '@agentda/provider-api'
import { CronExpressionParser } from 'cron-parser'
import { type Browser, type BrowserContext, type BrowserContextOptions, chromium, type Locator, type Page } from 'playwright'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type ApiDeps, ControlApi } from '../src/api'
import type { Schedule } from '../src/schedule'
import type { Setup } from '../src/setup'

// SYNTHETIC: the chat page in a real Chromium, against a real ControlApi with
// everything behind it stubbed. No daemon runs, no model, no vendor, no
// GitHub or Google. The setup answers, the logged messages and the activity
// events are written here, in the order the daemon sends them, to stand in
// for a first run and for turns. The cards go through a real ApprovalQueue,
// so Approve, a typed yes and an amendment settle what a real turn would be
// waiting on, and each one settled logs its note the way the daemon does.
//
// What this shows is the page: that it reads what the daemon sends, sends
// what the daemon reads, and does both under its content security policy.
// Whether a model answers well through it takes a run against a real one.
//
// Opt-in via AGENTDA_LIVE=1: it launches Chromium.
const live = process.env.AGENTDA_LIVE === '1'

// A real browser over a real HTTP server; the default 5 s is a stopwatch on
// Chromium's startup, not on the page.
vi.setConfig({ testTimeout: 30_000 })

const BOT = 'assistant'
const CHAT = `desktop:${BOT}`
// What the stub takes as a working key, and the models it says the key reaches.
const GOOD_KEY = 'sk-test-accepted'
const MODELS = ['gpt-test-large', 'gpt-test-small']

let dir: string
let browser: Browser
let page: Page
let api: ControlApi
let deps: ApiDeps
let port: number
let queue: ApprovalQueue
let chatLog: ChatLog
// The bots replying, anywhere, and the turn under way in each one's desktop
// thread, kept as the daemon keeps it for a page that opens during one, with
// the routine it runs for.
const busy = new Set<string>()
const running = new Map<string, { turn: string; steps: { name: string; input?: unknown; ok?: boolean; card?: string }[]; text: string; seq: number; routine?: Run }>()
const token = randomBytes(24).toString('hex')
const sent: { text: string; clientId?: string; card?: string; literal?: boolean }[] = []
const said: string[] = []
const refused: string[] = []
const errors: string[] = []
const elsewhere: string[] = []

// The setup the page talks to, in place of the real one: a first run where
// the assistant is on OpenAI with no key yet and Ollama has two models.
const state = {
  name: 'Assistant',
  provider: 'openai-api',
  model: null as string | null,
  keys: new Map<string, string[]>(),
  github: undefined as string | undefined,
  // The Google account signed in, with its client saved.
  google: undefined as string | undefined,
  checkedAt: undefined as number | undefined,
  // The models Ollama says can use tools; undefined when it can't tell.
  tools: undefined as string[] | undefined,
}
// Every bot the daemon has. The assistant's name and model are in `state`,
// where the tests change them, and any other bot's in its persona.
const bots: Persona[] = []
const other = (id?: string) => (id === BOT ? undefined : bots.find((b) => b.id === id))
const ready = (provider: string) => provider === 'ollama' || state.keys.has(provider)
// The bot asked about moves, as Setup's updatePersona moves it. One that is
// gone is refused in Setup's words, and no other moves in its place.
const move = (id: string | undefined, provider: string, model: string | null) => {
  const b = other(id)
  if (b) Object.assign(b, { provider, providers: [{ provider }], model: model ?? undefined })
  else if (id && id !== BOT) throw new Error(`there is no bot called ${id} any more: reload the page`)
  else Object.assign(state, { provider, model })
}
const setup = {
  defaultId: () => BOT,
  // Asked about an id it has no bot for, it describes the default bot, as Setup does.
  async status(id?: string) {
    const b = other(id)
    return {
      assistant: b
        ? { id: b.id, name: b.name, provider: b.provider, model: b.model ?? null, ready: ready(b.provider), default: false }
        : { id: BOT, name: state.name, provider: state.provider, model: state.model, ready: ready(state.provider), default: true },
      providers: PROVIDERS.map((s) => ({
        id: s.id,
        label: s.label,
        keyUrl: s.keyUrl,
        defaultModel: s.defaultModel,
        connected: state.keys.has(s.id),
        source: state.keys.has(s.id) ? 'stored' : null,
        ...(state.keys.has(s.id) && { models: state.keys.get(s.id) }),
      })),
      local: { ollama: { running: true, models: ['gemma4:latest', 'llama3.1:8b'], ...(state.tools && { tools: state.tools }) }, claude: { installed: false } },
      services: {
        github: { connected: !!state.github, source: state.github ? 'stored' : null, ...(state.github && { account: state.github }) },
        google: { client: !!state.google, connected: !!state.google, source: state.google ? 'stored' : null, pending: false, ...(state.google && { account: state.google }) },
      },
      checkedAt: state.checkedAt,
    }
  },
  async check(id?: string) {
    state.checkedAt = Date.now()
    api.emit('setup', { changed: 'check' })
    return setup.status(id)
  },
  async saveKey(provider: string, key: string, id?: string) {
    const spec = PROVIDERS.find((s) => s.id === provider)!
    // Long enough for the page to show that it is checking.
    await new Promise((r) => setTimeout(r, 400))
    // Worded as Setup words it, so the page is shown the words it will meet.
    if (key.trim() !== GOOD_KEY) {
      throw Object.assign(new Error(`${spec.label} refused that key: check you copied all of it, or create a new one at ${spec.keyUrl}`), { kind: 'auth' })
    }
    state.keys.set(provider, MODELS)
    move(id, provider, MODELS[0])
    api.emit('setup', { changed: provider })
    return { ok: true as const, models: MODELS, model: MODELS[0] }
  },
  async use(provider: string, model?: string, id?: string) {
    move(id, provider, model ?? null)
    api.emit('setup', { changed: 'assistant' })
    return { ok: true as const }
  },
  removeKey(provider: string) {
    state.keys.delete(provider)
    api.emit('setup', { changed: provider })
    return { ok: true as const }
  },
  async connectGithub(pat: string) {
    if (pat.trim() !== 'ghp-test') throw new Error('GitHub refused that token: check that it has not expired')
    state.github = 'octo-test'
    api.emit('setup', { changed: 'github' })
    return { ok: true as const, account: 'octo-test' }
  },
  disconnectGithub() {
    state.github = undefined
    api.emit('setup', { changed: 'github' })
    return { ok: true as const }
  },
  saveGoogleClient(): never {
    throw new Error('Google is not part of this test')
  },
  async connectGoogle(): Promise<never> {
    throw new Error('Google is not part of this test')
  },
  disconnectGoogle(): never {
    throw new Error('Google is not part of this test')
  },
  // Worded as Setup words it. The rest of what Setup checks is setup.test.ts's.
  newBot(from: string | undefined, body: { name?: string; instructions?: string }) {
    const name = String(body.name ?? '').trim()
    const same = deps.personas().find((p) => p.name.toLowerCase() === name.toLowerCase())
    if (same) throw Object.assign(new Error(`you already have a bot called ${same.name}: pick another name`), { kind: 'invalid', field: 'name' })
    const base = other(from)
    const made = Object.assign(persona(name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, base?.provider ?? state.provider), { model: base ? base.model : (state.model ?? undefined) })
    bots.push(made)
    api.emit('bots', { changed: made.id })
    return { ok: true as const, id: made.id, name }
  },
}

// A routine's run, as the daemon puts it on what the run leaves in its
// thread (RoutineMeta): the slot it ran for, its zone, whether it ran late or
// a person asked for it, and whether it only reads, as the brief does.
type Run = { id: string; occurrence: string; tz?: string; late?: 'asleep' | 'stopped'; manual?: true; readsOnly?: true }

// A routine as Scheduled's read lists it (Schedule.list).
type Listed = {
  id: string
  name: string
  cron: string
  tz: string | null
  time: string | null
  days: number[] | null
  enabled: boolean
  editable: boolean
  recorded: boolean
  prompt: string
  running: boolean
  next: string | null
  last: { occurrence: string; status: string; detail: string | null; ranAt: string; late?: 'asleep' | 'stopped'; manual?: true } | null
}

// Where the daemon's computer is, and every tab that names no other zone.
const ZONE = 'Europe/London'
// When it is for the tabs that open Scheduled and for what it answers them:
// a Monday morning in London.
const NOW = new Date('2026-12-14T10:30:00Z')

// Scheduled's routes, answered from memory in Schedule's shapes, per bot: a
// bot with no plan has nothing scheduled and no brief to offer. What each
// request sent is kept, and a change is announced as the daemon's reload
// announces it. So is a change by hand, once a request finds it, as the
// daemon reads bot.toml again then; a brief gone by then, or from the offer
// set up, is refused as the daemon refuses it (schedule.test.ts).
type Plan = { state: 'offer' | 'on' | 'paused' | 'none'; canRead: boolean; routines: Listed[] }
const plans = new Map<string, Plan>()
const scheduled: { method: string; bot: string; body?: unknown }[] = []
// What the next change or Run now is refused with, in the daemon's words.
let refusal: (Error & { field?: string; kind?: string }) | undefined
const refuseNext = () => {
  const no = refusal
  refusal = undefined
  if (no) throw no
}
const plan = (bot: string) => {
  if (!plans.has(bot)) plans.set(bot, { state: 'none', canRead: false, routines: [] })
  return plans.get(bot)!
}
// The bots whose bot.toml was changed by hand since a request last read it.
const byHand = new Set<string>()
const handEdit = (bot: string, change: Partial<Plan>) => {
  Object.assign(plan(bot), change)
  byHand.add(bot)
}
const noticed = (bot: string) => void (byHand.delete(bot) && api.emit('bots', { changed: bot }))
const daemonBot = (bot: string) => deps.personas().find((p) => p.id === bot)
const moved = (bot: string, kind: 'gone' | 'already') => {
  const name = daemonBot(bot)?.name ?? bot
  return Object.assign(new Error(kind === 'gone' ? `There's no morning brief for ${name} any more: reload the page.` : `${name} has a morning brief already: reload the page.`), { kind })
}
const briefRow = (over: Partial<Listed> = {}): Listed => ({
  id: 'morning-brief',
  name: 'Morning brief',
  cron: '0 8 * * 1-5',
  tz: ZONE,
  time: '08:00',
  days: [1, 2, 3, 4, 5],
  enabled: true,
  editable: true,
  recorded: false,
  prompt: 'Write my morning brief.',
  running: false,
  next: '2026-12-15T08:00:00.000Z',
  last: null,
  ...over,
})
const schedule = {
  list(bot = BOT) {
    noticed(bot)
    const p = plan(bot)
    return { zone: ZONE, quietHours: null, brief: { state: p.state, canRead: p.canRead }, routines: structuredClone(p.routines) }
  },
  // The page changes nothing but the brief, and says whether it showed it on,
  // paused or offered. Its cron and next run follow what was set, as the
  // daemon reads them off bot.toml.
  set(bot = BOT, _id: string, body: { time?: string; days?: number[]; tz?: string; enabled?: boolean; shown?: string }) {
    scheduled.push({ method: 'POST', bot, body })
    noticed(bot)
    refuseNext()
    const p = plan(bot)
    let brief = p.routines.find((r) => r.editable)
    if (!brief && body.shown !== 'offer') throw moved(bot, 'gone')
    if (brief && body.shown === 'offer') throw moved(bot, 'already')
    if (!brief) p.routines.unshift((brief = briefRow({ enabled: false })))
    const { shown: _shown, ...change } = body
    Object.assign(brief, change)
    const [hour, minute] = brief.time!.split(':').map(Number)
    brief.cron = `${minute} ${hour} * * ${brief.days!.join(',')}`
    brief.next = brief.enabled ? CronExpressionParser.parse(brief.cron, { currentDate: NOW, tz: brief.tz ?? ZONE }).next().toISOString() : null
    p.state = brief.enabled ? 'on' : 'paused'
    api.emit('bots', { changed: bot })
    return schedule.list(bot)
  },
  // Offered again to a bot that could run it: one with GitHub's tools, on a
  // provider other than codex, which runs none.
  remove(bot = BOT) {
    scheduled.push({ method: 'DELETE', bot })
    noticed(bot)
    refuseNext()
    const p = plan(bot)
    if (!p.routines.some((r) => r.editable)) throw moved(bot, 'gone')
    p.routines = p.routines.filter((r) => !r.editable)
    const b = daemonBot(bot)
    p.state = b?.packs.includes('github') && b.provider !== 'codex' ? 'offer' : 'none'
    api.emit('bots', { changed: bot })
    return schedule.list(bot)
  },
  // Running from then on, as the scheduler has it, until a test says not.
  run(bot = BOT) {
    scheduled.push({ method: 'run', bot })
    noticed(bot)
    refuseNext()
    const brief = plan(bot).routines.find((r) => r.editable)
    if (!brief) throw moved(bot, 'gone')
    brief.running = true
    return { ok: true as const }
  },
}

const persona = (id = BOT, name = 'Assistant', provider = 'openai-api'): Persona =>
  ({
    id,
    dir: join(dir, id),
    name,
    prompt: 'You help.',
    provider,
    providers: [{ provider }],
    allowMeteredFailover: false,
    policy: { ...defaultPolicy(), grants: ['*'] },
    tools: [],
    agentdaTools: true,
    browser: false,
    desktop: false,
    email: false,
    browserSurface: 'shadow',
    scope: [],
    routines: [],
    triggers: [],
    skills: [],
    packs: ['github', 'gmail'],
    coordinator: false,
    code: false,
  }) as Persona

const origin = () => api.url().split('/?')[0]

// A bot's name as the page puts it in a sentence: isolated, so a direction
// mark in it can't turn the words after it round.
const iso = (name: string) => `\u2068${name}\u2069`

// Logged the way the daemon logs to a desktop thread: stored, then sent.
function log(role: 'user' | 'bot' | 'note', text: string, meta?: Record<string, unknown>, bot = BOT) {
  const message = chatLog.add(bot, `desktop:${bot}`, role, text, meta)
  api.emit('chat', { bot, message })
  return message
}

// Logged as if at the moment given: a routine's reply came when it ran, and
// its label says so.
function logAt(when: string, role: 'user' | 'bot' | 'note', text: string, meta?: Record<string, unknown>) {
  vi.useFakeTimers({ now: new Date(when), toFake: ['Date'] })
  try {
    return log(role, text, meta)
  } finally {
    vi.useRealTimers()
  }
}

// Numbered as the daemon numbers a turn's activity, and kept in what a read
// returns in the same breath as it is sent. A step's end names its step: the
// one given, or the newest of that tool still under way, as the daemon has it.
// routine: the run a routine's turn is for, which its start carries.
function startTurn(bot = BOT, routine?: Run) {
  const id = randomUUID()
  const now = { turn: id, steps: [] as { name: string; input?: unknown; ok?: boolean; card?: string }[], text: '', seq: 0, ...(routine && { routine }) }
  const act = (kind: string, extra: Record<string, unknown> = {}) => {
    let step: number | undefined
    if (kind === 'tool') step = now.steps.push({ name: String(extra.name), input: extra.input }) - 1
    if (kind === 'tool-done') {
      step = (extra.step as number | undefined) ?? now.steps.map((s) => s.name === extra.name && s.ok === undefined).lastIndexOf(true)
      if (step < 0) return
      now.steps[step].ok = extra.ok !== false
    }
    if (kind === 'text') now.text += String(extra.text)
    api.emit('activity', { bot, chat: `desktop:${bot}`, turn: id, seq: ++now.seq, kind, ...extra, ...(step !== undefined && { step }) })
  }
  busy.add(bot)
  running.set(bot, now)
  act('start', routine && { routine })
  return {
    id,
    act,
    end() {
      busy.delete(bot)
      if (running.get(bot) === now) running.delete(bot)
      act('end')
    },
  }
}

// A card raised the way a gated tool call raises one.
async function ask(tool: string, input: unknown, bot = BOT) {
  const decided = queue.request({ bot, chat: `desktop:${bot}`, tool, input }, { ...defaultPolicy(), grants: ['*'] })
  await new Promise((r) => setImmediate(r))
  return { decided, id: queue.open()[0].id }
}

function watch(p: Page): Page {
  p.on('pageerror', (err) => void errors.push(err.message))
  p.on('console', (m) => {
    said.push(m.text())
    if (/Content Security Policy/i.test(m.text())) refused.push(m.text())
  })
  p.on('request', (r) => {
    if (!r.url().startsWith(`${origin()}/`) && !r.url().startsWith('data:')) elsewhere.push(r.url())
  })
  return p
}

const inDialog = (p: Page) => p.evaluate(() => document.activeElement?.closest('dialog')?.id ?? null)

// What a screen reader says after a field's name.
const described = (l: Locator) => l.evaluate((el) => (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent).join(' '))

// What a part of the page reads, line by line, with the narrow space before
// AM that some locales use as a plain one.
const plain = (s: string | null) => (s ?? '').replace(/ /g, ' ')
const reads = (l: Locator) =>
  l.evaluate((el) =>
    (el as HTMLElement).innerText
      .split('\n')
      .map((s) => s.replace(/ /g, ' ').trim())
      .filter(Boolean),
  )

// Text on the page as it is that fails WCAG 2.2 AA contrast against what it
// sits on: 4.5:1, or 3:1 when large (24 px, or 18.66 px and bold). Disabled
// controls are exempt, as WCAG has them.
const lowContrast = (p: Page) =>
  p.evaluate(() => {
    type C = { r: number; g: number; b: number; a: number }
    const parse = (c: string): C => {
      const [r, g, b, a = 1] = (c.match(/[\d.]+/g) ?? []).map(Number)
      return { r, g, b, a }
    }
    const over = (top: C, base: C): C => ({
      r: top.r * top.a + base.r * (1 - top.a),
      g: top.g * top.a + base.g * (1 - top.a),
      b: top.b * top.a + base.b * (1 - top.a),
      a: 1,
    })
    const lum = (c: C) => {
      const f = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
    }
    const ground = (from: Element) => {
      const layers: C[] = []
      for (let el: Element | null = from; el; el = el.parentElement) {
        const c = parse(getComputedStyle(el).backgroundColor)
        if (c.a > 0) layers.push(c)
        if (c.a === 1) break
      }
      return layers.reverse().reduce((base, c) => over(c, base), { r: 255, g: 255, b: 255, a: 1 })
    }
    const low: string[] = []
    for (const el of document.querySelectorAll('body *')) {
      if (!el.getClientRects().length || el.closest('.vh, [aria-hidden="true"], :disabled')) continue
      if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) continue
      const cs = getComputedStyle(el)
      if (cs.visibility === 'hidden') continue
      const bg = ground(el)
      const [hi, lo] = [lum(over(parse(cs.color), bg)), lum(bg)].sort((a, b) => b - a)
      const ratio = (hi + 0.05) / (lo + 0.05)
      const size = parseFloat(cs.fontSize)
      const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700)
      if (ratio < (large ? 3 : 4.5)) low.push(`${el.textContent?.trim().slice(0, 40)}: ${ratio.toFixed(2)}`)
    }
    return low
  })

// Once what an element is doing has run its course, such as sliding in.
const still = (l: Locator) => l.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))

// How far a page scrolls sideways. The thread scrolls on its own, so it can
// go sideways while the page does not.
const overflow = (p: Page) =>
  p.evaluate(() => Math.max(...[document.documentElement, document.getElementById('thread')!].map((el) => el.scrollWidth - el.clientWidth)))

// The controls on a page under 44 px either way. A link inside a sentence is
// exempt from target size (WCAG 2.5.8), and the file input is a hidden
// stand-in for the 'Choose the JSON file' button.
const tooSmall = (p: Page) =>
  p.evaluate(() =>
    [...document.querySelectorAll('button, a, select, input, textarea, summary')]
      .filter((el) => el.getClientRects().length && !el.classList.contains('vh') && getComputedStyle(el).display !== 'inline')
      .map((el) => ({ what: el.textContent?.trim() || el.getAttribute('aria-label'), box: el.getBoundingClientRect() }))
      .filter(({ box }) => Math.min(box.width, box.height) < 44)
      .map(({ what, box }) => `${what}: ${Math.round(box.width)}x${Math.round(box.height)}`),
  )

// Whether a control is inside the window, not scrolled out of it.
const inView = async (p: Page, name: string) => {
  const box = await p.getByRole('button', { name, exact: true }).boundingBox()
  return !!box && box.y >= 0 && box.y + box.height <= p.viewportSize()!.height
}

// The activity a page's event stream has brought it, as Chromium takes it in.
// A page still reading the thread holds it back, so nothing drawn says so.
async function heard(p: Page) {
  const cdp = await p.context().newCDPSession(p)
  await cdp.send('Network.enable')
  const got: { turn: string; seq: number }[] = []
  cdp.on('Network.eventSourceMessageReceived', (e) => {
    if (e.eventName === 'activity') got.push(JSON.parse(e.data))
  })
  return (turn: string, seq: number) => got.some((a) => a.turn === turn && a.seq === seq)
}

// Opens the chat on a page whose read of the thread waits: the page has asked
// for it when this returns, and gets it once go() is called.
async function holdRead(p: Page) {
  let asking!: () => void
  const asked = new Promise<void>((r) => (asking = r))
  let go!: () => void
  const going = new Promise<void>((r) => (go = r))
  await p.route('**/api/chat/*', async (route) => {
    asking()
    await going
    await route.continue()
  })
  await p.goto(api.url())
  await asked
  return go
}

// Holds the first request that matches until go() is called. The route
// stays after it: with none left, Playwright stops intercepting and lets
// through what another hold still has. Early, the daemon answers it at once,
// and the page gets that answer only on go().
async function hold(match: (url: URL) => boolean, p = page, early = false) {
  let asking!: () => void
  const asked = new Promise<void>((r) => (asking = r))
  let go!: () => void
  const going = new Promise<void>((r) => (go = r))
  let used = false
  await p.route(match, async (route) => {
    if (used) return route.fallback()
    used = true
    const res = early ? await route.fetch() : undefined
    asking()
    await going
    await (res ? route.fulfill({ response: res }) : route.continue())
  })
  return { asked, go }
}

// A turn's steps as drawn: what each says, and where it stands.
const steps = (turn: Locator) => turn.locator('.step').evaluateAll((els) => els.map((li) => [li.querySelector('.what')?.textContent, (li as HTMLElement).dataset.state]))

// The thread as a reader meets it, top to bottom: what each side said, each
// note, and each card by its title or by the line it settled to.
const inOrder = (p: Page) =>
  p.locator('#list').evaluate((list) =>
    [...list.querySelectorAll('.me, .reply, .note, article.card h2, details.done > summary')].map((el) => {
      const shown = [...el.childNodes].filter((n) => !(n instanceof Element && n.matches('.vh, svg'))).map((n) => n.textContent).join('')
      return el.matches('.me') ? `you: ${shown}` : el.matches('.reply') ? `reply: ${shown}` : shown
    }),
  )

// The newest thing the person said, as logged.
const lastSaid = () => chatLog.list(BOT, CHAT).filter((m) => m.role === 'user').at(-1)!

// The last thing in the thread, and not inside a turn.
const lastInThread = (el: Element) => el.parentElement?.id === 'list' && !el.nextElementSibling

// Asked for in words, a note's card comes up in the turn that answers.
async function askForNote(request: string, content: string) {
  await page.locator('#input').fill(request)
  await page.locator('#input').press('Enter')
  await page.locator('.me[data-id]', { hasText: request }).waitFor()
  const t = startTurn()
  t.act('tool', { name: 'mcp__agentda__memory_write', input: { file: 'team.md', content } })
  const { decided, id } = await ask('mcp__agentda__memory_write', { file: 'team.md', content })
  const card = page.locator('.turn').last().locator('article.card', { hasText: content })
  await card.waitFor()
  return { t, decided, id, card }
}

// What the turn says once the note is saved, and its end.
async function finish(t: ReturnType<typeof startTurn>, reply: string) {
  t.act('tool-done', { name: 'mcp__agentda__memory_write', ok: true })
  const m = log('bot', reply, { turn: t.id, tools: [{ name: 'mcp__agentda__memory_write', ok: true }] })
  t.end()
  await page.locator(`.reply[data-id="${m.id}"]`).waitFor()
  return m
}

beforeAll(async () => {
  if (!live) return
  dir = mkdtempSync(join(tmpdir(), 'agentda-chat-ui-'))
  const db = openDb(join(dir, 'chat.db'))
  chatLog = new ChatLog(db)
  queue = new ApprovalQueue(db, {
    timeoutMs: 30 * 60_000,
    ask: (req) => api.emit('approval', api.card(req)),
    // As the daemon does it: one note in the desktop thread the card was
    // raised in for every card settled, however it was, then the event. The
    // note's words are the daemon's, for other readers of the log; the page
    // goes by its meta.
    onResolved: (req, r) => {
      const how = { decision: r.decision, source: r.source, ...(r.by && { by: r.by }), ...(r.amendment && { amendment: r.amendment }) }
      const words = r.amendment
        ? `Sent back for a change: ${r.amendment} — expect a revised ${req.tool} card.`
        : r.source === 'withdrawn'
          ? `Withdrawn — ${req.tool}: ${r.reason}.`
          : `${r.decision === 'allow' ? 'Approved' : 'Denied'} — ${req.tool}${r.source === 'timeout' && r.reason ? `: ${r.reason}` : ''}.`
      const owner = req.chat?.match(/^desktop:(.+)$/)?.[1]
      if (owner) log('note', words, { kind: 'approval', approval: req.id, tool: req.tool, ...how }, owner)
      api.emit('resolved', { id: req.id, ...how })
    },
  })
  bots.push(persona())
  deps = {
    token,
    db,
    queue,
    personas: () => bots.map((p) => (p.id === BOT ? { ...p, name: state.name, provider: state.provider } : p)),
    // Oldest first, as the daemon keeps them.
    pending: () => queue.open().reverse(),
    setup: setup as unknown as Setup,
    schedule: schedule as unknown as Schedule,
    chat: {
      read: (bot) => {
        const now = running.get(bot)
        return { messages: chatLog.list(bot, `desktop:${bot}`), busy: busy.has(bot), ...(now && { running: structuredClone(now) }) }
      },
      clear: (bot) => {
        if (busy.has(bot)) throw new Error('a reply is still in progress: start a new conversation when it has finished')
        const cleared = chatLog.clear(bot, `desktop:${bot}`)
        api.emit('chat-cleared', { bot, cleared })
        return cleared
      },
      // Working… is a turn in this thread, as the daemon's peek has it, and
      // brief that the thread's newest message is the morning brief's reply.
      peek: (bot) => {
        const [newest] = chatLog.list(bot, `desktop:${bot}`, 1)
        const brief = newest?.role === 'bot' && (newest.meta?.routine as Run | undefined)?.id === 'morning-brief'
        return { busy: running.has(bot), last: chatLog.newest(bot, `desktop:${bot}`), brief }
      },
    },
    // What sendToBot does: offer the words to the card they were typed at (the
    // newest when none is named), log them, with that card's id if they
    // answered it, and only then hand them to a turn. A card they answer notes
    // itself after them, as any card does, once its answer's promise goes on.
    send: (bot, text, opts) => {
      sent.push({ text, clientId: opts?.clientId, card: opts?.card, literal: opts?.literal })
      const answered = opts?.literal ? undefined : queue.answerByText(text, { chat: `desktop:${bot}`, card: opts?.card }, 'desktop')
      const meta = { ...(opts?.clientId && { clientId: opts.clientId }), ...(answered && { answers: answered.id }) }
      log('user', text, Object.keys(meta).length ? meta : undefined, bot)
    },
    voiceNote: async () => '',
    setMode: () => {},
    pause: () => {},
    isPaused: () => false,
    createBot: () => {
      throw new Error('not in this test')
    },
    updateBot: () => {
      throw new Error('not in this test')
    },
    archiveBot: () => {
      throw new Error('not in this test')
    },
    setToken: () => {},
    clearToken: () => {},
    tokenIds: () => [],
    reload: () => bots.length,
    packs: () => [],
    recordings: () => [],
    startRecording: async () => {},
    stopRecording: async () => ({ path: '', steps: 0, notes: [] }),
    discardRecording: async () => false,
    routineSteps: () => undefined,
    reviewRoutine: () => {},
  }
  api = new ControlApi(deps)
  port = await api.listen(0)
  browser = await chromium.launch({ channel: 'chromium', executablePath: process.env.AGENTDA_CHROMIUM })
  page = watch(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
}, 180_000)

afterAll(async () => {
  await browser?.close()
  await api?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe.runIf(live)('chat page in a real browser, against a stubbed daemon', () => {
  it('asks for the link the daemon printed when it has no token', async () => {
    const bare = watch(await browser.newPage())
    await bare.goto(`${origin()}/`)
    await bare.getByRole('heading', { name: 'Open Agentda from its link' }).waitFor()
    expect(await bare.locator('#gate-example').textContent()).toBe(`${origin()}/?token=…`)
    expect(await bare.locator('#gate').textContent()).toContain('pnpm start')
    await bare.close()
  })

  it('takes the token out of the address bar and keeps it for this tab only', async () => {
    await page.goto(api.url())
    await page.getByRole('heading', { name: 'Choose a model' }).waitFor()
    expect(page.url()).toBe(`${origin()}/`)
    expect(await page.evaluate(() => sessionStorage.getItem('agentda-token'))).toBe(token)
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(token)
  })

  it('lists the local models that can use tools, and says in words why the others can’t be chosen', async () => {
    const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
    await local.locator('.row-head').click()
    const pick = local.getByLabel('Model')
    const offered = () =>
      pick.locator('option').evaluateAll((els) =>
        els.map((o) => `${o.parentElement instanceof HTMLOptGroupElement ? `${o.parentElement.label}: ` : ''}${o.textContent}${(o as HTMLOptionElement).disabled ? ' (off)' : ''}`),
      )
    const why = local.locator('.about', { hasText: 'use tools' })
    const use = local.getByRole('button', { name: 'Use this model' })
    // Read out with the list while it shows, and not once it is put away.
    const described = async () => {
      const id = await why.getAttribute('id')
      return !!id && (await pick.getAttribute('aria-describedby')) === id
    }
    // Ollama didn't say which can, so every one is offered.
    expect(await offered()).toEqual(['gemma4:latest', 'llama3.1:8b'])
    expect(await why.isVisible()).toBe(false)
    expect(await pick.getAttribute('aria-describedby')).toBeNull()

    state.tools = ['llama3.1:8b']
    api.emit('setup', { changed: 'check' })
    await expect.poll(offered).toEqual(['llama3.1:8b', 'Can’t use tools: gemma4:latest (off)'])
    expect(await pick.inputValue()).toBe('llama3.1:8b')
    // Not the bot's name, as in the lede above it: "Assistant needs" reads as
    // if a word were missing.
    expect(await why.textContent()).toBe('Models that can’t use tools can’t be chosen: your assistant needs tools to look things up for you.')
    expect(await described()).toBe(true)
    expect(await use.isVisible()).toBe(true)

    state.tools = []
    api.emit('setup', { changed: 'check' })
    await expect.poll(offered).toEqual(['Can’t use tools: gemma4:latest (off)', 'Can’t use tools: llama3.1:8b (off)'])
    expect(await why.textContent()).toBe('None of these models can use tools, which your assistant needs to look things up for you. Pull one that can with ollama pull gemma4, then come back here.')
    expect(await described()).toBe(true)
    expect(await use.isVisible()).toBe(false)

    state.tools = undefined
    api.emit('setup', { changed: 'check' })
    await expect.poll(offered).toEqual(['gemma4:latest', 'llama3.1:8b'])
    expect(await why.isVisible()).toBe(false)
    expect(await pick.getAttribute('aria-describedby')).toBeNull()
    await local.locator('.row-head').click()
  })

  it('says what the first step is for without the bot’s name, which as Assistant reads as a word missing', async () => {
    expect(await page.locator('#setup .lede').textContent()).toBe(
      'Your assistant needs a model to think with. Paste an API key from one of these companies, or use one that runs on this computer.',
    )
  })

  it('leads with the model: the providers from the status, a refused key in the server’s words, a saved one moving on', async () => {
    expect(await page.locator('#setup-count').textContent()).toBe('Step 1 of 2')
    const rows = page.locator('#setup .row-head:visible')
    expect(await rows.allTextContents()).toEqual(['OpenAI', 'Anthropic', 'Gemini', 'A model on this computer'])
    // xAI is there, behind More providers.
    expect(await page.locator('#setup .row-head', { hasText: 'xAI' }).count()).toBe(1)

    const openai = page.locator('#setup .row').filter({ hasText: /^OpenAI/ })
    await openai.locator('.row-head').click()
    expect(await openai.getByRole('link', { name: 'Get a key from OpenAI' }).getAttribute('href')).toBe('https://platform.openai.com/api-keys')
    await openai.getByLabel('API key').fill('sk-wrong')
    await openai.getByRole('button', { name: 'Check and save' }).click()
    await openai.getByText('Checking with OpenAI. This can take up to 15 seconds.').waitFor()
    await openai.getByText('OpenAI refused that key: check you copied all of it').waitFor()
    expect(await openai.locator('.error a').getAttribute('href')).toBe('https://platform.openai.com/api-keys')

    await openai.getByLabel('API key').fill(GOOD_KEY)
    await openai.getByRole('button', { name: 'Check and save' }).click()
    await openai.getByText(`Saved. Your assistant uses ${MODELS[0]} now.`).waitFor()
    expect(await openai.locator('.row-state').textContent()).toBe('In use')
    expect(await openai.getByLabel('Model').inputValue()).toBe(MODELS[0])
    await openai.getByLabel('Model').selectOption(MODELS[1])
    await expect.poll(() => state.model, { timeout: 10_000 }).toBe(MODELS[1])

    // However far the row opened, the way on stays in the window.
    await page.setViewportSize({ width: 1280, height: 600 })
    expect(await inView(page, 'Continue')).toBe(true)
    await page.setViewportSize({ width: 1280, height: 860 })
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('heading', { name: 'Connect your services' }).waitFor()
    expect(await page.locator('#setup-count').textContent()).toBe('Step 2 of 2')
  })

  it('connects GitHub with a token, shows the account, and opens the chat', async () => {
    const github = page.locator('#setup section', { has: page.getByRole('heading', { name: 'GitHub' }) })
    expect(await github.getByRole('link', { name: 'Create a token on GitHub' }).getAttribute('href')).toBe('https://github.com/settings/personal-access-tokens/new')
    await github.getByLabel('Personal access token').fill('ghp-wrong')
    await github.getByRole('button', { name: 'Connect', exact: true }).click()
    await github.getByText('GitHub refused that token').waitFor()
    await github.getByLabel('Personal access token').fill('ghp-test')
    await github.getByRole('button', { name: 'Connect', exact: true }).click()
    await github.getByText('Connected as octo-test').waitFor()

    await page.getByRole('button', { name: 'Start chatting' }).click()
    await page.getByRole('heading', { name: 'Assistant', exact: true }).waitFor()
    expect(await page.locator('#bot-model').textContent()).toBe(`${MODELS[1]} · OpenAI`)
    // GitHub is connected, so that is what the suggestions are about.
    await page.getByRole('button', { name: 'What pull requests do I have open?' }).waitFor()
  })

  it('sends a message once: Enter sends, Shift+Enter is a new line, Enter during IME composition does not send', async () => {
    await page.getByRole('button', { name: 'What pull requests do I have open?' }).click()
    const box = page.locator('#input')
    expect(await box.inputValue()).toBe('What pull requests do I have open?')
    // An Enter that ends an IME composition belongs to the IME.
    await box.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
    await box.press('Shift+Enter')
    await box.pressSequentially('Mine only.')
    expect(sent).toEqual([])
    const text = 'What pull requests do I have open?\nMine only.'
    expect(await box.inputValue()).toBe(text)

    await box.press('Enter')
    await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(1)
    expect(sent[0].text).toBe(text)
    expect(sent[0].clientId).toMatch(/^[0-9a-f-]{32,36}$/)
    // Drawn at once, then matched to the logged copy rather than drawn again.
    await expect.poll(() => page.locator('.me[data-id]').count(), { timeout: 10_000 }).toBe(1)
    expect(await page.locator('.me').count()).toBe(1)
    expect(await page.locator('.me').textContent()).toBe(`You said: ${text}`)
    expect(await box.inputValue()).toBe('')

    // The box has focus most of the time, so its ring is grey: blue is kept
    // for what waits on the person.
    await box.focus()
    const ring = await page.locator('#composer').evaluate((el) => {
      const cs = getComputedStyle(el)
      const [r, g, b] = cs.outlineColor.match(/\d+/g)!.map(Number)
      return { shown: cs.outlineStyle === 'solid' && parseFloat(cs.outlineWidth) >= 2, tint: Math.max(r, g, b) - Math.min(r, g, b) }
    })
    expect(ring.shown).toBe(true)
    expect(ring.tint).toBeLessThan(10)
  })

  it('keeps the words in the box until Agentda has them, so a refused or lost message can be sent again', async () => {
    const box = page.locator('#input')
    const unsent = page.locator('#unsent')
    const words = 'Draft the release notes from what was merged this week.'
    const asked = sent.length
    // While the line shows, the box is described by it and marked as not sent.
    const marked = async () => [await box.getAttribute('aria-describedby'), await box.getAttribute('aria-invalid')]
    // More than the daemon reads in one request.
    const long = `${words}\n${'All of the changelog. '.repeat(50_000)}`
    await box.fill(long)
    await box.press('Enter')
    await unsent.getByText('That is too long to send in one go: the most is about 1 MB').waitFor()
    expect(await box.inputValue()).toBe(long)
    expect(await page.locator('.me').count()).toBe(1)
    expect(await marked()).toEqual(['unsent hint', 'true'])

    await box.fill(words)
    // Typing again puts the error away.
    expect(await unsent.isVisible()).toBe(false)
    expect(await marked()).toEqual(['hint', null])
    await page.route('**/api/send', (route) => route.abort('connectionreset'))
    await box.press('Enter')
    await unsent.getByText('Agentda is not answering. Check that it is still running, then try again.').waitFor()
    expect(await box.inputValue()).toBe(words)
    expect(await page.locator('.me').count()).toBe(1)
    expect(await marked()).toEqual(['unsent hint', 'true'])
    await page.unroute('**/api/send')

    await box.press('Enter')
    await expect.poll(() => sent.length).toBe(asked + 1)
    expect(sent.at(-1)!.text).toBe(words)
    await expect.poll(() => page.locator('.me[data-id]').count()).toBe(2)
    expect(await page.locator('.me').count()).toBe(2)
    expect(await box.inputValue()).toBe('')
    expect(await unsent.isVisible()).toBe(false)
    expect(await marked()).toEqual(['hint', null])
  })

  it('streams a reply in, puts the logged one in its place, and says the steps in words', async () => {
    const t = startTurn()
    t.act('tool', { name: 'mcp__github__prs_list', input: { owner: 'o', repo: 'r' } })
    t.act('tool-done', { name: 'mcp__github__prs_list', ok: true })
    t.act('tool', { name: 'mcp__github__issues_search', input: { q: 'is:open' } })
    t.act('tool-done', { name: 'mcp__github__issues_search', ok: false })
    t.act('text', { text: 'Let me look at ' })
    t.act('text', { text: 'what is **op' })
    await page.locator('.step[data-state="ok"]', { hasText: 'Listing pull requests' }).waitFor()
    await page.locator('.step[data-state="fail"]', { hasText: 'Searching GitHub issues' }).waitFor()
    // Bold still open mid-stream is drawn closed, not as two asterisks.
    await page.locator('.turn .reply strong', { hasText: 'op' }).waitFor()
    expect(await page.locator('.turn .reply').textContent()).toBe('Let me look at what is op')
    t.act('text', { text: 'en**…' })
    await page.locator('.turn .reply', { hasText: 'Let me look at what is open…' }).waitFor()

    // A provider that failed over streamed words that are not the reply.
    const reply = [
      'You have **two** pull requests open:',
      '',
      '- [#12 Fix the parser](https://github.com/o/r/pull/12)',
      '- [#13 Do not click](javascript:alert(document.domain))',
      '',
      '`main` is green.',
    ].join('\n')
    log('bot', reply, { turn: t.id, tools: [{ name: 'mcp__github__prs_list', ok: true }, { name: 'mcp__github__issues_search', ok: false }] })
    t.end()
    await page.locator('.steps summary', { hasText: '2 steps · 1 failed' }).waitFor()
    expect(await page.locator('.reply').count()).toBe(1)
    expect(await page.locator('.reply[data-id]').count()).toBe(1)
    expect(await page.locator('#list').textContent()).not.toContain('Let me look at')

    const link = page.locator('.reply a')
    expect(await link.count()).toBe(1) // the javascript: one is words, not a link
    expect(await link.textContent()).toBe('#12 Fix the parser')
    expect(await link.getAttribute('href')).toBe('https://github.com/o/r/pull/12')
    expect(await link.getAttribute('target')).toBe('_blank')
    expect(await link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(await page.locator('.reply li').nth(1).textContent()).toBe('#13 Do not click')
    expect(await page.locator('.reply strong').textContent()).toBe('two')
    expect(await page.locator('.reply code').textContent()).toBe('main')

    // A list after a paragraph is spaced like any other block, and the steps
    // stay open over the reply rather than folding and pulling it up.
    expect(await page.locator('.reply[data-id] ul').evaluate((el) => parseFloat(getComputedStyle(el).marginTop))).toBeGreaterThan(0)
    expect(await page.locator('.turn .steps').first().evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true)
  })

  it('shows a page opened mid-turn the steps so far and the words so far, then carries on once', async () => {
    const t = startTurn()
    t.act('tool', { name: 'mcp__github__prs_list', input: { owner: 'o', repo: 'r' } })
    t.act('tool-done', { name: 'mcp__github__prs_list', ok: true })
    t.act('tool', { name: 'mcp__github__issues_search', input: { q: 'is:open' } })
    t.act('text', { text: 'Two are **open**' })
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    const turn = fresh.locator('.turn').last()
    await turn.locator('.step[data-state="ok"]', { hasText: 'Listing pull requests' }).waitFor()
    await turn.locator('.step[data-state="run"]', { hasText: 'Searching GitHub issues' }).waitFor()
    await turn.locator('.reply', { hasText: 'Two are open' }).waitFor()
    expect(await turn.locator('.steps > summary').textContent()).toBe('Working')

    t.act('tool-done', { name: 'mcp__github__issues_search', ok: true })
    t.act('text', { text: ', both yours.' })
    await turn.locator('.reply', { hasText: 'Two are open, both yours.' }).waitFor()
    const tools = [{ name: 'mcp__github__prs_list', ok: true }, { name: 'mcp__github__issues_search', ok: true }]
    const m = log('bot', 'Two are **open**, both yours.', { turn: t.id, tools })
    t.end()
    await turn.locator(`.reply[data-id="${m.id}"]`).waitFor()
    await turn.locator('.steps > summary', { hasText: '2 steps' }).waitFor()
    expect(await turn.locator('.step').count()).toBe(2)
    expect(await turn.locator('.reply').count()).toBe(1)
    await fresh.close()
  })

  it('says Working only for a turn in this thread, and draws nothing another chat is doing', async () => {
    // The bot is busy in another chat: a reason to refuse New chat, not to
    // say this thread is working.
    busy.add(BOT)
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    await fresh.locator('#chat').waitFor()
    const elsewhere = randomUUID()
    const there = (kind: string, extra: Record<string, unknown> = {}) => api.emit('activity', { bot: BOT, chat: 'telegram:42', turn: elsewhere, kind, ...extra })
    there('start')
    there('tool', { name: 'mcp__gmail__message_send', input: {} })
    there('text', { text: 'Said somewhere else.' })
    // The stream keeps its order: once this shows, the page has had the rest.
    const m = log('note', 'A note in this thread.')
    for (const p of [page, fresh]) {
      await p.locator(`[data-id="${m.id}"]`).waitFor()
      expect(await p.getByText('Said somewhere else.').count()).toBe(0)
      expect(await p.locator('.step', { hasText: 'Sending an email' }).count()).toBe(0)
      expect(await p.locator('.turn .steps > summary', { hasText: 'Working' }).count()).toBe(0)
    }
    there('end')
    busy.delete(BOT)
    await fresh.close()
  })

  it('shows an email on a card as text, runs nothing in it, and settles the queue on Approve', async () => {
    const t = startTurn()
    t.act('tool', { name: 'mcp__gmail__message_send', input: {} })
    const body = 'Hi Anna,\n<img src=x onerror="window.__pwned = 1">\nThe numbers are in.'
    const { decided } = await ask('mcp__gmail__message_send', { to: ['anna@example.com'], subject: 'Numbers', body })
    const card = page.locator('article.card')
    await card.waitFor()
    expect(await card.getByRole('heading').textContent()).toBe('Send email · Gmail')
    expect(await card.locator('dd').first().textContent()).toBe('anna@example.com')
    expect(await card.locator('.block').textContent()).toBe(body)
    expect(await page.locator('#list img').count()).toBe(0)
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined()
    // One time on the card, the one that says what happens at it.
    expect(await card.locator('.by').textContent()).toMatch(/^No answer by \d{1,2}:\d{2}(\s[AP]M)? counts as Deny\.$/)
    expect(await card.textContent()).not.toMatch(/\d+ (min|s) left|Time is up/)
    expect(await card.textContent()).toContain('It sends an email from your account.')
    expect(await page.locator('#hint').textContent()).toBe('Type yes or no to answer “Send email · Gmail”, or use its buttons.')
    await page.locator('.step[data-state="wait"]', { hasText: 'Sending an email' }).waitFor()
    // Nothing runs while the card waits, and the turn says so in words.
    const summary = page.locator('.turn .steps > summary').last()
    expect(await summary.textContent()).toBe('Waiting for you')
    expect(await summary.locator('.spin').isVisible()).toBe(false)
    // The card's dot pulses as it arrives, then keeps still: under the 5 s
    // after which moving things need a way to stop them (WCAG 2.2.2).
    const pulse = await card.locator('.waiting .dot').evaluate((el) => {
      const cs = getComputedStyle(el)
      return Number(cs.animationIterationCount) * parseFloat(cs.animationDuration)
    })
    expect(pulse).toBeLessThan(5)
    expect(await lowContrast(page)).toEqual([])

    await card.getByRole('button', { name: 'Approve' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })
    await page.locator('details.done', { hasText: 'Approved · Send email · Gmail' }).waitFor()
    expect(await summary.textContent()).toBe('Working')
    expect(await page.locator('article.card').count()).toBe(0)
    expect(await page.locator('#hint').isVisible()).toBe(false)
    t.act('tool-done', { name: 'mcp__gmail__message_send', ok: true })
    log('bot', 'Sent it to Anna.', { turn: t.id, tools: [{ name: 'mcp__gmail__message_send', ok: true }] })
    t.end()
    await page.getByText('Sent it to Anna.').waitFor()
    expect(refused).toEqual([])
  })

  it('sends a card back with a change, as a denial that carries the instruction', async () => {
    const { decided } = await ask('mcp__github__issue_create', { owner: 'o', repo: 'r', title: 'Parser drops the last line', body: 'Steps:\n1. Feed it a file\n2. Look at the end' })
    const card = page.locator('article.card')
    await card.waitFor()
    expect(await card.getByRole('heading').textContent()).toBe('Create issue · GitHub')
    expect(await card.locator('dd').first().textContent()).toBe('o/r')
    await card.getByRole('button', { name: 'Ask for a change' }).click()
    await card.getByLabel('What should change?').fill('add the label bug')
    await card.getByRole('button', { name: 'Ask for this change' }).click()
    const r = await decided
    expect(r.decision).toBe('deny')
    expect(r.reason).toContain('add the label bug')
    await page.locator('details.done', { hasText: 'Asked for a change · Create issue · GitHub: “add the label bug”' }).waitFor()
  })

  it('says who sees an issue edit, a commit, a new branch or a Drive change, since none of them stays private', async () => {
    const seen: [string, unknown, string][] = [
      ['mcp__github__issue_update', { owner: 'o', repo: 'r', number: 7, state: 'closed' }, 'It changes an issue as you, and everyone with access to the repository sees the change.'],
      [
        'mcp__github__file_put',
        { owner: 'o', repo: 'r', path: 'README.md', message: 'Fix a typo', content: 'Hello.' },
        'It commits a file as you. Everyone with access to the repository sees it, and it can start the repository’s workflows.',
      ],
      [
        'mcp__github__branch_create',
        { owner: 'o', repo: 'r', branch: 'fix-typo', from: 'main' },
        'It creates a branch as you. Everyone with access to the repository sees it, and it can start the repository’s workflows.',
      ],
      ['mcp__gdrive__file_update', { fileId: 'f1', content: 'Q3 numbers.' }, 'It changes a file in your Drive, and everyone the file is shared with sees the change.'],
    ]
    for (const [tool, input, why] of seen) {
      const { decided } = await ask(tool, input)
      const card = page.locator('article.card')
      expect(await card.locator('.why').textContent()).toBe(`${why} Nothing happens until you approve.`)
      await card.getByRole('button', { name: 'Deny' }).click()
      await expect(decided).resolves.toMatchObject({ decision: 'deny' })
      await card.waitFor({ state: 'detached' })
    }
  })

  // A bot in Auto that asks needs to say why, and when the mark is the
  // conversation's, what ends it. The second card is for a tool the page has
  // no words for. The third is in a conversation from before Agentda kept
  // track, which may have read anything and is not said to have.
  it('says a card came up because outside content came into the conversation, or may have before Agentda kept track, even in Auto, and when the conversation keeps it, how to stop that', async () => {
    const cards: [string, string, unknown, string][] = [
      [
        OUTSIDE.read,
        'mcp__gdrive__file_create',
        { name: 'notes.txt', parentId: 'f1' },
        'It creates a file in your Drive. It asks because outside content, such as an email or a web page, came into this conversation, and after that every change asks, even in Auto mode. Nothing happens until you approve.',
      ],
      [
        OUTSIDE.chat,
        'mcp__acme__thing_update',
        { thing: 't1', state: 'done' },
        'It can change something outside this chat. It asks because outside content, such as an email or a web page, came into this conversation, and after that every change asks, even in Auto mode. Start a new chat to stop that. Nothing happens until you approve.',
      ],
      [
        OUTSIDE.untracked,
        'mcp__gdrive__folder_create',
        { name: 'Invoices', parentId: 'f1' },
        'It creates a folder in your Drive. It asks because this conversation started before Agentda kept track of outside content, so nobody knows what came into it, and every change asks, even in Auto mode. Start a new chat to stop that. Nothing happens until you approve.',
      ],
    ]
    for (const [cause, tool, input, why] of cards) {
      const run = randomUUID()
      queue.startRun(run, { cause })
      // Ended however this goes: a card left open would answer the next test.
      try {
        const decided = queue.request({ bot: BOT, chat: CHAT, tool, input, run }, { ...defaultPolicy('auto'), grants: ['*'] })
        const card = page.locator('article.card')
        await card.waitFor()
        expect(await card.locator('.why').textContent()).toBe(why)
        await card.getByRole('button', { name: 'Deny' }).click()
        await expect(decided).resolves.toMatchObject({ decision: 'deny' })
        await card.waitFor({ state: 'detached' })
      } finally {
        queue.endRun(run)
      }
    }
  })

  it('answers the newest card when yes is typed, naming that card so no other can take the answer', async () => {
    const { decided, id } = await ask('mcp__agentda__memory_write', { file: 'people.md', content: 'Anna prefers mornings.' })
    await page.locator('article.card').waitFor()
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    expect(sent.at(-1)).toMatchObject({ text: 'yes', card: id })
    await page.locator('details.done', { hasText: 'Approved by your reply · Save note · Memory' }).waitFor()
    expect(await page.locator('.note', { hasText: 'Approved' }).count()).toBe(0) // the card says it; no second line
    // Steps of finished turns fold once the next message goes, which is when
    // the send is answered, not when the card says so.
    await expect.poll(() => page.locator('.turn .steps[open]').count()).toBe(0)
  })

  it('keeps a typed answer, in the daemon’s words why, when its card closed before the answer reached it', async () => {
    const { decided, id } = await ask('mcp__github__issue_create', { owner: 'o', repo: 'r', title: 'Typo in the README', body: 'Second line.' })
    await page.locator('article.card', { hasText: 'Typo in the README' }).waitFor()
    let posting!: () => void
    const posted = new Promise<void>((r) => (posting = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/api/send', async (route) => {
      posting()
      await held
      await route.continue()
    })
    const box = page.locator('#input')
    await box.fill('no')
    await box.press('Enter')
    await posted
    // Its time runs out while the answer is on its way.
    queue.settle(id, { decision: 'deny', source: 'timeout', reason: 'no answer in time' })
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'timeout' })
    await page.locator('details.done', { hasText: 'Denied automatically · Create issue · GitHub' }).waitFor()
    const asked = sent.length
    const said = chatLog.list(BOT, CHAT).length
    release()
    await page.locator('#unsent', { hasText: 'That card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used' }).waitFor()
    expect(await box.inputValue()).toBe('no')
    // Not logged, not handed to a turn, and not drawn as said.
    expect(sent.length).toBe(asked)
    expect(chatLog.list(BOT, CHAT).length).toBe(said)
    expect(await page.locator('.me', { hasText: /^You said: no$/ }).count()).toBe(0)
    await page.unroute('**/api/send')
    await box.fill('')
  })

  it('says how each card was answered, from the note that logged it, live and after a reload', async () => {
    const lines: string[] = []
    const settled = async (content: string, settle: (id: string) => Promise<void> | void, line: string) => {
      const { decided, id } = await ask('mcp__agentda__memory_write', { file: 'notes.md', content })
      const card = page.locator('article.card', { hasText: content })
      await card.waitFor()
      await settle(id)
      await decided
      await page.locator('details.done summary', { hasText: line }).waitFor()
      lines.push(line)
    }
    await settled('One.', () => page.locator('article.card', { hasText: 'One.' }).getByRole('button', { name: 'Approve' }).click(), 'Approved · Save note · Memory')
    await settled('Two.', () => page.locator('article.card', { hasText: 'Two.' }).getByRole('button', { name: 'Deny' }).click(), 'Denied · Save note · Memory')
    await settled('Three.', (id) => void queue.settle(id, { decision: 'deny', source: 'timeout', reason: 'no answer in time' }), 'Denied automatically · Save note · Memory')
    await settled(
      'Four.',
      async () => {
        await page.locator('#input').fill('no')
        await page.locator('#input').press('Enter')
      },
      'Denied by your reply · Save note · Memory',
    )
    // Asked for a change somewhere else: the note and the event both carry it.
    await settled(
      'Five.',
      (id) => void queue.settle(id, { decision: 'deny', source: 'human-text', reason: amendmentReason('file it under people'), by: 'telegram:1', amendment: 'file it under people' }),
      'Asked for a change · Save note · Memory: “file it under people”',
    )
    // Nobody answered: the turn that asked ended first.
    await settled(
      'Six.',
      (id) => void queue.settle(id, { decision: 'deny', source: 'withdrawn', reason: 'the CLI that asked had stopped' }),
      'Withdrawn: the bot stopped before you answered · Save note · Memory',
    )
    // A card answered here says it once, on the card.
    expect(await page.locator('.note', { hasText: 'Save note' }).count()).toBe(0)

    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    const notes = fresh.locator('.note', { hasText: 'Save note · Memory' })
    await expect.poll(() => notes.allTextContents()).toEqual(expect.arrayContaining(lines))
    expect((await notes.allTextContents()).slice(-lines.length)).toEqual(lines)
    // The daemon's own words are for other readers of the log.
    expect(await fresh.getByText('mcp__agentda__memory_write').count()).toBe(0)
    await fresh.close()
  })

  // The daemon withdraws the card as the turn ends, before its end reaches
  // the page. The end turns a step still waiting into ✓, so the withdrawal
  // has to have marked it by then.
  it('marks the step of a withdrawn card withdrawn, and the end of its turn leaves it so', async () => {
    const { t, decided, id } = await askForNote('remember that Mai runs the team', 'Mai runs the team.')
    const turn = page.locator('.turn').last()
    queue.settle(id, { decision: 'deny', source: 'withdrawn', reason: 'the CLI that asked had stopped' })
    await decided
    await turn.locator('details.done summary', { hasText: 'Withdrawn: the bot stopped before you answered · Save note · Memory' }).waitFor()
    t.end()
    await expect.poll(() => steps(turn)).toEqual([['Saving a note', 'withdrawn']])
    expect(await turn.locator('.step .tag').textContent()).toBe('withdrawn')
  })

  // A yes that answered a card is logged with the card's id. Drawn at the
  // end, below the reply it let through, it reads as the answer to whatever
  // that reply ends by asking.
  it('draws a yes that answered a card under it, in its running turn and above the reply, when the yes’s event comes before the answer to the send', async () => {
    const { t, decided } = await askForNote('Remember that my manager is Lena Park.', 'Manager: Lena Park')
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/api/send', async (route) => {
      const res = await route.fetch()
      await held
      await route.fulfill({ response: res })
    })
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    // Drawn from its event while the answer to the send still waits.
    await page.locator(`.me[data-id="${lastSaid().id}"]`).waitFor()
    release()
    await expect.poll(() => page.locator('#input').inputValue()).toBe('')
    await page.unroute('**/api/send')
    await finish(t, 'Saved. Is there anyone else on the team I should note?')
    expect((await inOrder(page)).slice(-4)).toEqual([
      'you: Remember that my manager is Lena Park.',
      'Approved by your reply · Save note · Memory',
      'you: yes',
      'reply: Saved. Is there anyone else on the team I should note?',
    ])
  })

  it('moves a yes drawn at the end, when the answer to the send came first, under its card once its event says which card it answered', async () => {
    const { t, decided } = await askForNote('Remember that my dentist is Dr. Okafor.', 'Dentist: Dr. Okafor')
    // Answered before the daemon has the words, so their event comes after:
    // the test hands them on, as a stream running late would bring them.
    let asked!: (body: { text: string; clientId: string; card?: string }) => void
    const posted = new Promise<{ text: string; clientId: string; card?: string }>((r) => (asked = r))
    await page.route('**/api/send', (route) => {
      asked(route.request().postDataJSON())
      return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ accepted: true }) })
    })
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    const body = await posted
    await expect.poll(() => page.locator('#input').inputValue()).toBe('')
    await page.unroute('**/api/send')
    expect(await page.locator('#list > :last-child').evaluate((el) => el.matches('.me:not([data-id])'))).toBe(true)
    deps.send(BOT, body.text, { clientId: body.clientId, card: body.card })
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    await page.locator(`.me[data-id="${lastSaid().id}"]`).waitFor()
    await finish(t, 'Saved. Do you want a reminder before your next visit?')
    expect((await inOrder(page)).slice(-4)).toEqual([
      'you: Remember that my dentist is Dr. Okafor.',
      'Approved by your reply · Save note · Memory',
      'you: yes',
      'reply: Saved. Do you want a reminder before your next visit?',
    ])
  })

  // A turn is spaced for what the assistant does, more tightly than the
  // thread is between who speaks.
  it('gives a yes drawn in a turn the room the person’s words have outside one, on a phone too', async () => {
    const { t, decided } = await askForNote('Remember that our designer is Mia Chen.', 'Designer: Mia Chen')
    const asked = lastSaid()
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    const yes = lastSaid()
    await finish(t, 'Saved. Anyone else?')
    const room = () =>
      page.evaluate(
        ([asked, yes]) => {
          const space = (a: Element, b: Element) => Math.round(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom)
          const before = document.querySelector(`.me[data-id="${asked}"]`)!
          const given = document.querySelector(`.turn > .me[data-id="${yes}"]`)!
          return [space(before, before.nextElementSibling!), space(given.previousElementSibling!, given), space(given, given.nextElementSibling!)]
        },
        [asked.id, yes.id],
      )
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 860 })
      const [between, above, below] = await room()
      expect([above, below]).toEqual([between, between])
    }
    await page.setViewportSize({ width: 1280, height: 860 })
  })

  // By then the card is closed and not drawn, so nothing says where else the
  // yes would go.
  it('draws a yes that answered a card where the log has it on a page opened later, mid-turn or after it', async () => {
    const { t, decided } = await askForNote('Remember that my gym days are Tuesdays.', 'Gym: Tuesdays')
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    await fresh.locator(`.me[data-id="${lastSaid().id}"]`).waitFor()
    const m = await finish(t, 'Saved. Shall I put Tuesdays in your calendar too?')
    await fresh.locator(`.reply[data-id="${m.id}"]`).waitFor()
    expect(chatLog.list(BOT, CHAT).slice(-4).map((x) => `${x.role}: ${x.text}`)).toEqual([
      'user: Remember that my gym days are Tuesdays.',
      'user: yes',
      'note: Approved — mcp__agentda__memory_write.',
      'bot: Saved. Shall I put Tuesdays in your calendar too?',
    ])
    const logged = [
      'you: Remember that my gym days are Tuesdays.',
      'you: yes',
      'Approved by your reply · Save note · Memory',
      'reply: Saved. Shall I put Tuesdays in your calendar too?',
    ]
    expect((await inOrder(fresh)).slice(-4)).toEqual(logged)
    await fresh.reload()
    await fresh.locator(`.reply[data-id="${m.id}"]`).waitFor()
    expect((await inOrder(fresh)).slice(-4)).toEqual(logged)
    await fresh.close()
  })

  it('draws words typed at a card that don’t answer it at the end of the thread, below the running turn, since they are for the model', async () => {
    const { t, decided, id, card } = await askForNote('Remember that our designer is Sam Ortiz.', 'Designer: Sam Ortiz')
    await page.locator('#input').fill('What does this do?')
    await page.locator('#input').press('Enter')
    await expect.poll(() => sent.at(-1)).toMatchObject({ text: 'What does this do?', card: id })
    const words = page.locator(`.me[data-id="${lastSaid().id}"]`)
    await words.waitFor()
    expect(await words.evaluate(lastInThread)).toBe(true)
    expect(queue.open().map((r) => r.id)).toContain(id)
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
    const m = log('bot', 'All right, I won’t save it.', { turn: t.id, tools: [{ name: 'mcp__agentda__memory_write', ok: false }] })
    t.end()
    await page.locator(`.reply[data-id="${m.id}"]`).waitFor()
    expect((await inOrder(page)).slice(-4)).toEqual([
      'you: Remember that our designer is Sam Ortiz.',
      'Denied · Save note · Memory',
      'reply: All right, I won’t save it.',
      'you: What does this do?',
    ])
  })

  // Only the card's own turn, and only while it runs, takes the yes.
  it('draws a yes at the end of the thread when the card it answered is in no running turn: raised outside one, or left open by one that ended', async () => {
    const outside = await ask('mcp__agentda__memory_write', { file: 'team.md', content: 'Office: fourth floor' })
    await page.locator('#list > article.card', { hasText: 'fourth floor' }).waitFor()
    // Another turn under way is not the card's.
    const other = startTurn()
    other.act('tool', { name: 'mcp__github__prs_list', input: {} })
    await page.locator('.turn').last().locator('.step', { hasText: 'Listing pull requests' }).waitFor()
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    await expect(outside.decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    const first = page.locator(`.me[data-id="${lastSaid().id}"]`)
    await first.waitFor()
    expect(await first.evaluate(lastInThread)).toBe(true)
    other.act('tool-done', { name: 'mcp__github__prs_list', ok: true })
    other.end()

    const t = startTurn()
    t.act('tool', { name: 'mcp__agentda__memory_write', input: {} })
    const left = await ask('mcp__agentda__memory_write', { file: 'team.md', content: 'Office: fifth floor' })
    const turn = page.locator('.turn').last()
    await turn.locator('article.card', { hasText: 'fifth floor' }).waitFor()
    t.end()
    await turn.locator('.steps > summary', { hasText: '1 step' }).waitFor()
    await page.locator('#input').fill('yes')
    await page.locator('#input').press('Enter')
    await expect(left.decided).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    const second = page.locator(`.me[data-id="${lastSaid().id}"]`)
    await second.waitFor()
    expect(await second.evaluate(lastInThread)).toBe(true)
  })

  it('turns a refused key into a way to fix it: Connections, holding focus until Escape', async () => {
    log('note', 'auth: The provider refused this API key. Check it on the settings page or enter a new one.', {
      kind: 'error',
      error: 'auth',
      provider: 'openai-api',
      turn: randomUUID(),
    })
    // Said as well as shown, and at once: no reply comes until it is fixed.
    await expect.poll(() => page.locator('#shout').textContent()).toBe('OpenAI refused the API key. Open Connections to check it, or add a new one.')
    const fix = page.locator('.note').getByRole('button', { name: 'Open Connections' })
    await fix.click()
    const drawer = page.getByRole('dialog', { name: 'Connections' })
    await drawer.waitFor()
    expect(await inDialog(page)).toBe('connections')
    expect(await drawer.locator('.key', { hasText: 'OpenAI' }).textContent()).toContain('Saved on this computer')
    expect(await drawer.getByText('Connected as octo-test').count()).toBe(1)
    // Three Add key buttons, each saying whose key it adds.
    const names = await drawer.locator('button:visible').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim()))
    expect(new Set(names).size).toBe(names.length)
    await drawer.getByRole('button', { name: 'Add key for Anthropic', exact: true }).waitFor()
    for (let n = 0; n < 30; n++) {
      await page.keyboard.press('Tab')
      expect(await inDialog(page)).toBe('connections')
    }
    for (let n = 0; n < 5; n++) {
      await page.keyboard.press('Shift+Tab')
      expect(await inDialog(page)).toBe('connections')
    }
    await drawer.getByRole('button', { name: 'Check all now' }).click()
    await drawer.getByText(/^Last checked at /).waitFor()
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'hidden' })
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Open Connections')
  })

  it('refuses a new chat while a reply is running, in the daemon’s words, and starts one after', async () => {
    busy.add(BOT)
    await page.getByRole('button', { name: 'New chat' }).click()
    const sheet = page.getByRole('dialog', { name: 'Start a new chat?' })
    await sheet.getByRole('button', { name: 'Start new chat' }).click()
    await sheet.getByText('A reply is still in progress: start a new conversation when it has finished', { exact: true }).waitFor()
    // Disabled while it was asked, the button has focus back.
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('confirm-go')
    busy.delete(BOT)
    await sheet.getByRole('button', { name: 'Start new chat' }).click()
    await sheet.waitFor({ state: 'hidden' })
    await page.locator('#empty').waitFor()
    expect(chatLog.list(BOT, CHAT)).toEqual([])
    expect(await page.locator('.me, .reply, .note, details.done').count()).toBe(0)
  })

  // "Assistant looks things up" and "Message Assistant" read as if a word
  // were missing; a name someone chose does not.
  it('calls a bot that kept the default name your assistant in a sentence, and one given a name by that name', async () => {
    const drawer = page.locator('#connections')
    const words = () =>
      Promise.all([
        page.locator('#empty-text').textContent(),
        page.locator('#input').getAttribute('placeholder'),
        drawer.locator('section', { hasText: 'Change model' }).locator('p').first().textContent(),
        drawer.locator('.about', { hasText: 'read your repositories' }).textContent(),
      ])
    const said = async () => {
      const m = log('bot', 'Done.')
      return page.locator(`.reply[data-id="${m.id}"] .vh`).textContent()
    }
    expect(await words()).toEqual([
      'Your assistant looks things up on its own. Anything that sends, changes or deletes waits here for your approval.',
      'Message your assistant',
      `Your assistant runs on ${MODELS[1]} from OpenAI.`,
      'Lets your assistant read your repositories, issues and pull requests. Anything it would post or change waits for your approval.',
    ])

    state.name = 'Maya'
    api.emit('setup', { changed: 'assistant' })
    await page.getByRole('heading', { name: 'Maya', exact: true }).waitFor()
    expect(await words()).toEqual([
      `${iso('Maya')} looks things up on its own. Anything that sends, changes or deletes waits here for your approval.`,
      `Message ${iso('Maya')}`,
      `${iso('Maya')} runs on ${MODELS[1]} from OpenAI.`,
      `Lets ${iso('Maya')} read your repositories, issues and pull requests. Anything it would post or change waits for your approval.`,
    ])
    expect(await said()).toBe(`${iso('Maya')} said:`)

    state.name = 'Assistant'
    api.emit('setup', { changed: 'assistant' })
    await page.getByRole('heading', { name: 'Assistant', exact: true }).waitFor()
    expect(await said()).toBe('Your assistant said:')
  })

  it('reads the thread again when the daemon comes back, since what it said meanwhile is gone', async () => {
    await api.close()
    await page.locator('.bar .net').waitFor()
    chatLog.add(BOT, CHAT, 'bot', 'This was said while the page could not hear it.', { turn: randomUUID(), tools: [] })
    // A turn that started meanwhile: only the read can say it is under way.
    const t = startTurn()
    t.act('tool', { name: 'mcp__github__prs_list', input: {} })
    t.act('text', { text: 'Still looking.' })
    api = new ControlApi(deps)
    expect(await api.listen(port)).toBe(port)
    await page.getByText('This was said while the page could not hear it.').waitFor({ timeout: 20_000 })
    await page.locator('.bar .net').waitFor({ state: 'hidden' })
    const turn = page.locator('.turn').last()
    await turn.locator('.step[data-state="run"]', { hasText: 'Listing pull requests' }).waitFor()
    expect(await turn.locator('.reply').textContent()).toBe('Still looking.')
    expect(await turn.locator('.steps > summary').textContent()).toBe('Working')
    t.end()
    await turn.locator('.steps > summary', { hasText: '1 step' }).waitFor()
    // Streamed words nobody logged were not the reply.
    expect(await turn.locator('.reply').count()).toBe(0)
  })

  it('gives words typed while no card is shown to the model, so a card the page has not drawn yet can’t take an ok', async () => {
    await api.close()
    await page.locator('.bar .net').waitFor()
    // Back again, the page reads the thread, and what the stream says
    // meanwhile waits for that read: this card among it.
    let reading!: () => void
    const read = new Promise<void>((r) => (reading = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await page.route(
      '**/api/chat/*',
      async (route) => {
        reading()
        await held
        await route.continue()
      },
      { times: 1 },
    )
    api = new ControlApi(deps)
    expect(await api.listen(port)).toBe(port)
    await read
    const { decided, id } = await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Payroll', body: 'Attached.' })
    const asked = sent.length
    const box = page.locator('#input')
    await box.fill('ok')
    await box.press('Enter')
    await expect.poll(() => sent.length).toBe(asked + 1)
    const open = queue.open().map((r) => r.id)
    release()
    // Drawn once the read is in, open or answered, so a failure here leaves
    // the next test a page that is done loading.
    await page.locator('article.card, details.done', { hasText: 'Payroll' }).waitFor()
    expect(open).toContain(id)
    expect(sent.at(-1)).toEqual({ text: 'ok', clientId: expect.any(String), card: undefined, literal: true })
    await page.locator('article.card', { hasText: 'Payroll' }).getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  it('fits a 375 px phone in the dark: no sideways scroll, every control at least 44 px', async () => {
    const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, colorScheme: 'dark' })
    const small = watch(await phone.newPage())
    await small.goto(api.url())
    await small.locator('#chat').waitFor()
    // Not the box, which would bring the keyboard up over the thread.
    expect(await small.evaluate(() => document.activeElement?.id)).toBe('bot-name')
    const { decided } = await ask('mcp__gmail__message_send', {
      to: ['anna@example.com', 'a.very.long.address.that.does.not.wrap@example.com'],
      subject: 'A subject long enough to wrap on a phone, and then some more words',
      body: `${'All of the numbers, '.repeat(80)}\nEnd.`,
    })
    const card = small.locator('article.card')
    await card.waitFor()
    // Measured once it has slid in: a 44 px button read 43.99998 px for a frame
    // or two of the slide in Chromium 151, and failed a CI run.
    await still(card)
    expect(await overflow(small)).toBe(0)
    expect(await lowContrast(small)).toEqual([])
    expect((await card.boundingBox())!.width).toBeGreaterThan(375 * 0.85)
    expect(await tooSmall(small)).toEqual([])

    // Blue for the one action that answers yes; the other filled buttons are
    // translucent, as on the site's dark demo, not white and brighter than it.
    await card.getByRole('button', { name: 'Ask for a change' }).click()
    const fills = await card.evaluate((el) => [...el.querySelectorAll('.btn.primary, .btn.strong')].map((b) => [b.textContent, getComputedStyle(b).backgroundColor]))
    expect(fills).toEqual([
      ['Approve', 'rgb(47, 95, 184)'],
      ['Ask for this change', 'rgba(255, 255, 255, 0.16)'],
    ])
    expect(await lowContrast(small)).toEqual([])
    // The logo's tile stands off the page: it was the page's own colour, near enough.
    const tile = await small.evaluate(() => {
      const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number)
      const lum = (c: string) => {
        const [r, g, b] = rgb(c).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const [hi, lo] = [lum(getComputedStyle(document.querySelector('#avatar .tile')!).fill), lum(getComputedStyle(document.body).backgroundColor)].sort((a, b) => b - a)
      return (hi + 0.05) / (lo + 0.05)
    })
    expect(tile).toBeGreaterThan(1.5)
    await card.getByRole('button', { name: 'Cancel' }).click()

    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
    await small.getByRole('button', { name: 'Connections', exact: true }).click()
    const drawer = small.getByRole('dialog', { name: 'Connections' })
    await drawer.waitFor()
    await still(drawer)
    expect(await overflow(small)).toBe(0)
    expect(await tooSmall(small)).toEqual([])
    await phone.close()
  })

  it('keeps the bar and the box on screen however long the thread gets, since hidden labels far down it made the whole page scroll', async () => {
    for (let i = 1; i <= 4; i++) {
      log('user', `Question ${i}`)
      log('bot', 'A reply long enough to fill the window. '.repeat(60))
    }
    const last = log('bot', 'The last reply.')
    const spare = (p: Page) => p.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)
    await page.locator(`.reply[data-id="${last.id}"]`).waitFor()
    expect(await spare(page)).toBe(0)
    const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
    const small = watch(await phone.newPage())
    await small.goto(api.url())
    await small.locator(`.reply[data-id="${last.id}"]`).waitFor()
    expect(await spare(small)).toBe(0)
    await phone.close()
  })

  it('links only to http and https, however a reply dresses a link up', async () => {
    const tricks = [
      '[a](javascript:alert(1))',
      '[b](JaVaScRiPt:alert(1))',
      '[c]( javascript:alert(1))',
      '[d](java\tscript:alert(1))',
      '[e](&#106;avascript:alert(1))',
      '[f](data:text/html,<script>alert(1)</script>)',
      '[g](vbscript:msgbox(1))',
      '[h](//evil.example/x)',
      '[i](/api/chat/assistant)',
      '<javascript:alert(1)>',
      '`[j](https://example.com/code)`',
      '[k](https://example.com/ok)',
    ]
    const m = log('bot', tricks.join('\n\n'))
    const reply = page.locator(`.reply[data-id="${m.id}"]`)
    await reply.waitFor()
    expect(await reply.locator('a').evaluateAll((links) => links.map((a) => a.getAttribute('href')))).toEqual(['https://example.com/ok'])
    expect(await reply.locator('code').textContent()).toBe('[j](https://example.com/code)')
  })

  it('draws a reply quoted deeper than anyone quotes, and still loads the thread after it', async () => {
    // A reply that throws as it is drawn stops every later load of the thread
    // at that message, and the cards after it never show.
    const m = log('bot', `${'> '.repeat(20_000)}x`)
    await page.locator(`.reply[data-id="${m.id}"]`).waitFor()
    const { decided } = await ask('mcp__agentda__memory_write', { file: 'people.md', content: 'Anna prefers mornings.' })
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    expect(await fresh.locator(`.reply[data-id="${m.id}"]`).textContent()).toMatch(/x$/)
    await fresh.locator('article.card', { hasText: 'Anna prefers mornings.' }).getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
    await fresh.close()
  })

  it('parses what a model can be talked into writing without stalling the page', async () => {
    // Seconds each where the parse is quadratic, and a streamed reply is parsed
    // again on every frame.
    const times = await page.evaluate(() => {
      const markdown = (window as unknown as { markdown: (text: string) => unknown }).markdown
      const replies = {
        'a link followed by brackets': `https://example.com/${')'.repeat(30_000)}`,
        'a heading with a run of spaces': `# a${' '.repeat(60_000)}b`,
        'a table rule with a run of spaces': `a|b\n|-${' '.repeat(80_000)}x`,
        'a line of open brackets': '['.repeat(60_000),
        'runs of backticks, each shorter than the last': Array.from({ length: 800 }, (_, k) => '`'.repeat(800 - k)).join('x'),
        'addresses the browser refuses, back to back': 'http://[.'.repeat(13_334),
        'a heading with a run of spaces and a line separator': `# ${' '.repeat(100_000)}b\u2028`,
        'a list item with a run of spaces and a line separator': `- ${' '.repeat(100_000)}b\u2028`,
        'a fence with a line separator': `${'`'.repeat(100_000)}\u2028`,
      }
      return Object.entries(replies).map(([what, text]) => {
        const start = performance.now()
        markdown(text)
        return [what, Math.round(performance.now() - start)] as const
      })
    })
    expect(times.filter(([, ms]) => ms >= 1000)).toEqual([])
    // The model names the tools it calls, and the page reads those names too.
    const name = JSON.stringify(`mcp__${'a__'.repeat(50_000)}x\u2028`)
    const naming = await page.evaluate(`(() => { const start = performance.now(); parts(${name}); return performance.now() - start })()`)
    expect(naming).toBeLessThan(1000)
  })

  it('draws as many table cells as a reply wrote, not one per column on every row', async () => {
    const drawn = await page.evaluate(() => {
      const markdown = (window as unknown as { markdown: (text: string) => Node }).markdown
      const draw = (text: string) => {
        const box = document.createElement('div')
        box.append(markdown(text))
        return box
      }
      // 900 characters: padded a cell per column, 90,000 cells.
      const wide = draw(`${'|'.repeat(300)}\n|-\n${Array(300).fill('|').join('\n')}`)
      const short = draw('a|b|c\n-|-|-\n|1|')
      return { cells: wide.querySelectorAll('td, th').length, spans: [...short.querySelectorAll('td')].map((td) => td.colSpan) }
    })
    // 299 in the head; each row, its one cell and one across the rest.
    expect(drawn).toEqual({ cells: 299 + 300 * 2, spans: [1, 2] })
  })

  it('draws a turn once when it happens while the page is still reading the thread', async () => {
    const fresh = watch(await browser.newPage())
    let reading!: () => void
    const read = new Promise<void>((r) => (reading = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    // By its path: the page asks about the bot in view.
    await fresh.route((url) => url.pathname === '/api/setup', async (route) => {
      reading()
      await held
      await route.continue()
    })
    await fresh.goto(api.url())
    await read
    const t = startTurn()
    t.act('tool', { name: 'mcp__github__prs_list', input: {} })
    t.act('tool-done', { name: 'mcp__github__prs_list', ok: true })
    t.act('text', { text: 'One is open.' })
    const m = log('bot', 'One is open.', { turn: t.id, tools: [{ name: 'mcp__github__prs_list', ok: true }] })
    t.end()
    release()
    await fresh.locator(`.reply[data-id="${m.id}"]`).waitFor()
    // The stream keeps its order: once this shows, all of the turn has been drawn.
    const after = log('bot', 'Anything else?')
    await fresh.locator(`[data-id="${after.id}"]`).waitFor()
    expect(await fresh.locator('details.steps', { hasText: 'Listing pull requests' }).count()).toBe(1)
    await fresh.close()
  })

  // What the stream says while the page reads the thread waits for the read,
  // and some of it the read already holds: what came before the daemon took
  // the read is in it, and what came after is not.
  it('draws a turn the read caught running once, and everything it did after the daemon took the read', async () => {
    const fresh = watch(await browser.newPage())
    const got = await heard(fresh)
    let asking!: () => void
    const asked = new Promise<void>((r) => (asking = r))
    let go!: () => void
    const going = new Promise<void>((r) => (go = r))
    let reading!: () => void
    const read = new Promise<void>((r) => (reading = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await fresh.route('**/api/chat/*', async (route) => {
      asking()
      await going
      const res = await route.fetch()
      reading()
      await held
      await route.fulfill({ response: res })
    })
    await fresh.goto(api.url())
    await asked
    const t = startTurn()
    t.act('tool', { name: 'mcp__github__prs_list', input: {} })
    t.act('text', { text: 'Looking.' })
    go()
    await read
    t.act('tool-done', { name: 'mcp__github__prs_list', ok: false })
    t.act('tool', { name: 'mcp__github__issues_search', input: { q: 'is:open' } })
    t.act('text', { text: ' Still looking.' })
    // All six reached the page, which holds them until the read is drawn.
    await expect.poll(() => got(t.id, 6)).toBe(true)
    release()
    const turn = fresh.locator('.turn').last()
    await turn.locator('.step[data-state="fail"]').waitFor()
    expect(await steps(turn)).toEqual([
      ['Listing pull requests', 'fail'],
      ['Searching GitHub issues', 'run'],
    ])
    await expect.poll(() => turn.locator('.reply').textContent()).toBe('Looking. Still looking.')
    t.end()
    await fresh.close()
  })

  // The read then holds the note that logged its answer, and the stream still
  // brings the card after it.
  it('shows a card raised and answered while the page reads the thread once, as answered', async () => {
    const fresh = watch(await browser.newPage())
    const go = await holdRead(fresh)
    const { decided, id } = await ask('mcp__github__issue_create', { owner: 'o', repo: 'r', title: 'Parser drops a middle line', body: 'Feed it a file.' })
    queue.settle(id, { decision: 'deny', source: 'human-tap', by: 'telegram:1' })
    await decided
    go()
    // The stream keeps its order: once this shows, the card's events have been handled.
    const after = log('bot', 'Anything else?')
    await fresh.locator(`[data-id="${after.id}"]`).waitFor()
    expect(await fresh.getByText('Denied · Create issue · GitHub').count()).toBe(1)
    expect(await fresh.locator('article.card').count()).toBe(0)
    await fresh.close()
  })

  // The daemon ends the newest step of a tool still under way, and a read
  // can hold one look's end and the next look's start.
  it('ends only the step an end names, so one held back for an earlier look leaves the next look of that tool running', async () => {
    const fresh = watch(await browser.newPage())
    const got = await heard(fresh)
    const go = await holdRead(fresh)
    const t = startTurn()
    t.act('tool', { name: 'mcp__github__prs_list', input: { state: 'open' } })
    t.act('tool-done', { name: 'mcp__github__prs_list', ok: true })
    t.act('tool', { name: 'mcp__github__prs_list', input: { state: 'closed' } })
    await expect.poll(() => got(t.id, 4)).toBe(true)
    go()
    const turn = fresh.locator('.turn').last()
    await turn.locator('.step').first().waitFor()
    expect(await steps(turn)).toEqual([
      ['Listing pull requests', 'ok'],
      ['Listing pull requests', 'run'],
    ])

    // Live as well: the step named, even with a newer one of its tool running.
    t.act('tool', { name: 'mcp__github__prs_list', input: { state: 'merged' } })
    t.act('tool-done', { name: 'mcp__github__prs_list', ok: false, step: 1 })
    await turn.locator('.step[data-state="fail"]').waitFor()
    expect(await steps(turn)).toEqual([
      ['Listing pull requests', 'ok'],
      ['Listing pull requests', 'fail'],
      ['Listing pull requests', 'run'],
    ])
    t.end()
    await fresh.close()
  })

  // While a turn runs, a step its card stopped says how, and only a call that
  // failed counts as failed. A reply read back draws its steps from what the
  // daemon kept with it, so it says the same.
  it('draws the steps of a reply read back as its turn drew them: one a card stopped says how, and does not count as failed', async () => {
    const write = 'mcp__agentda__memory_write'
    const m = log('bot', 'I saved the first one.', {
      turn: randomUUID(),
      tools: [
        { name: write, ok: true },
        // On the API loop the denied call ends as failed too; a CLI says nothing.
        { name: write, ok: false, card: 'denied' },
        { name: write, card: 'denied' },
        { name: write, card: 'withdrawn' },
        { name: 'mcp__github__issues_search', ok: false },
      ],
    })
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    const turn = fresh.locator('.turn', { has: fresh.locator(`.reply[data-id="${m.id}"]`) })
    await turn.waitFor()
    expect(await turn.locator('.steps summary').textContent()).toBe('5 steps · 1 failed')
    expect(await steps(turn)).toEqual([
      ['Saving a note', 'ok'],
      ['Saving a note', 'denied'],
      ['Saving a note', 'denied'],
      ['Saving a note', 'withdrawn'],
      ['Searching GitHub issues', 'fail'],
    ])
    await fresh.close()
  })

  it('draws a step its card stopped as stopped, not failed, when the read catches its turn running', async () => {
    const t = startTurn()
    t.act('tool', { name: 'mcp__agentda__memory_write', input: { file: 'team.md', content: 'Mai runs the team.' } })
    // Denied, as the daemon keeps it on the step, and then the call's end,
    // as failed on the API loop.
    running.get(BOT)!.steps[0].card = 'denied'
    t.act('tool-done', { name: 'mcp__agentda__memory_write', ok: false })
    t.act('text', { text: 'All right, I won’t save it.' })
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    const turn = fresh.locator('.turn').last()
    await turn.locator('.step').waitFor()
    expect(await steps(turn)).toEqual([['Saving a note', 'denied']])
    t.end()
    await expect.poll(() => turn.locator('.steps summary').textContent()).toBe('1 step')
    await fresh.close()
  })

  it('says a card was approved when it was, even if this page was sending it back at the time', async () => {
    const { decided, id } = await ask('mcp__github__issue_create', { owner: 'o', repo: 'r', title: 'Parser drops the last line', body: 'Feed it a file.' })
    const card = page.locator('article.card', { hasText: 'Parser drops the last line' })
    await card.waitFor()
    let posting!: () => void
    const posted = new Promise<void>((r) => (posting = r))
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/api/approve', async (route) => {
      posting()
      await held
      await route.continue()
    })
    await card.getByRole('button', { name: 'Ask for a change' }).click()
    await card.getByLabel('What should change?').fill('add a label')
    await card.getByRole('button', { name: 'Ask for this change' }).click()
    await posted
    // Approved on another surface while the page's own answer is on its way.
    queue.settle(id, { decision: 'allow', source: 'human-tap', by: 'telegram:1' })
    await expect(decided).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })
    // Once this shows, the page has heard the approval too: the stream keeps its order.
    const m = log('note', 'Approved on Telegram.')
    await page.locator(`[data-id="${m.id}"]`).waitFor()
    release()
    const done = page.locator('details.done', { hasText: 'Parser drops the last line' })
    await done.waitFor()
    expect(await done.locator('summary').textContent()).toBe('Approved · Create issue · GitHub')
    await page.unroute('**/api/approve')
  })

  // The stream can say a card was settled before the request that settled it
  // returns, and what it says of an amendment is a plain denial.
  it('says a card sent back here was sent back, even when the stream says so first', async () => {
    const { decided } = await ask('mcp__github__issue_create', { owner: 'o', repo: 'r', title: 'Parser drops the first line', body: 'Feed it a file.' })
    const card = page.locator('article.card', { hasText: 'Parser drops the first line' })
    await card.waitFor()
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/api/approve', async (route) => {
      const res = await route.fetch()
      await held
      await route.fulfill({ response: res })
    })
    await card.getByRole('button', { name: 'Ask for a change' }).click()
    await card.getByLabel('What should change?').fill('add a label')
    await card.getByRole('button', { name: 'Ask for this change' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-text' })
    // Once this shows, the page has heard the denial while its request still waits.
    const m = log('bot', 'I will add the label.')
    await page.locator(`[data-id="${m.id}"]`).waitFor()
    release()
    const done = page.locator('details.done', { hasText: 'Parser drops the first line' })
    await done.waitFor()
    expect(await done.locator('summary').textContent()).toBe('Asked for a change · Create issue · GitHub: “add a label”')
    await page.unroute('**/api/approve')
  })

  it('shows the end of a card’s text however many empty lines come before it', async () => {
    const body = `Thanks, will do.${'\n'.repeat(60)}P.S. The payroll file is attached.`
    const { decided } = await ask('mcp__gmail__message_send', { to: ['anna@example.com'], subject: 'Re: numbers', body })
    const card = page.locator('article.card', { hasText: 'Re: numbers' })
    const block = card.locator('.block')
    await block.waitFor()
    expect(await block.textContent()).toBe('Thanks, will do.\n(59 empty lines)\nP.S. The payroll file is attached.')
    // In the box as drawn, not below where it scrolls to.
    const shown = await block.evaluate((box) => {
      const range = document.createRange()
      range.selectNodeContents([...box.childNodes].find((n) => n.textContent?.includes('P.S.'))!)
      return range.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom
    })
    expect(shown).toBe(true)
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  it('shows a value in the order it is in, whatever direction marks it carries', async () => {
    // Drawn as it is, the override turns the end of the name around, and the
    // card reads invoiceexe.pdf.
    const { decided } = await ask('mcp__agentda__file_write', { file: 'invoice\u202Efdp.exe', content: 'Due on Friday.' })
    const card = page.locator('article.card', { hasText: 'Due on Friday.' })
    const name = card.locator('dd', { hasText: 'invoice' })
    await name.waitFor()
    expect(await name.textContent()).toBe('invoice(direction mark)fdp.exe')
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  // A note is the whole file once written, so approving one drops whatever
  // the new text leaves out.
  it('shows what a note would be written over, below what it writes, and nothing more for a file not written yet', async () => {
    const memory = join(dir, BOT, 'memory')
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'people.md'), 'Manager: Lena Park\n')
    const { decided } = await ask('mcp__agentda__memory_write', { file: 'people.md', content: 'Dentist: Dr. Okafor' })
    const card = page.locator('article.card', { hasText: 'Dr. Okafor' })
    await card.waitFor()
    expect(await card.locator('dt').allTextContents()).toEqual(['File', 'Content', 'Replaces what people.md holds now:'])
    expect(await card.locator('.block').allTextContents()).toEqual(['Dentist: Dr. Okafor', 'Manager: Lena Park\n'])
    // Read with the card by a page opened now, too.
    const fresh = watch(await browser.newPage())
    await fresh.goto(api.url())
    await fresh.locator('article.card', { hasText: 'Dr. Okafor' }).locator('.block', { hasText: 'Lena Park' }).waitFor()
    await fresh.close()
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })

    const next = await ask('mcp__agentda__memory_write', { file: 'places.md', content: 'Office: fourth floor' })
    const plain = page.locator('article.card', { hasText: 'fourth floor' })
    await plain.waitFor()
    expect(await plain.locator('dt').allTextContents()).toEqual(['File', 'Content'])
    await plain.getByRole('button', { name: 'Deny' }).click()
    await expect(next.decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  it('keeps a long note it would replace inside the card, scrolling, and shows markup and direction marks in it as text', async () => {
    const memory = join(dir, BOT, 'memory')
    // More than the daemon sends: it cuts at 2,000 characters.
    writeFileSync(join(memory, 'log.md'), 'Met Anna about the budget.\n'.repeat(100))
    const long = await ask('mcp__agentda__memory_write', { file: 'log.md', content: 'Met Anna.' })
    const card = page.locator('article.card', { hasText: 'Met Anna.' })
    const was = card.locator('.block', { hasText: 'about the budget' })
    await was.waitFor()
    expect(await was.textContent()).toMatch(/^Met Anna about the budget\.\n[\s\S]*…$/)
    // Scrolled inside a card that still fits the window, and reached by the
    // keyboard, so it scrolls without a pointer.
    const box = await was.evaluate((el) => ({
      scrolls: el.scrollHeight > el.clientHeight,
      fits: el.closest('article')!.getBoundingClientRect().height < innerHeight,
      keys: el.tabIndex,
      name: el.getAttribute('aria-label'),
    }))
    expect(box).toEqual({ scrolls: true, fits: true, keys: 0, name: 'What log.md holds now' })
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(long.decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })

    writeFileSync(join(memory, 'files.md'), 'Invoice: <img src=x onerror="window.__held = 1">invoice\u202Efdp.exe\n')
    const odd = await ask('mcp__agentda__memory_write', { file: 'files.md', content: 'Invoices are paid.' })
    const shown = page.locator('article.card', { hasText: 'Invoices are paid.' }).locator('.block', { hasText: 'Invoice:' })
    await shown.waitFor()
    expect(await shown.textContent()).toBe('Invoice: <img src=x onerror="window.__held = 1">invoice(direction mark)fdp.exe\n')
    expect(await page.locator('#list img').count()).toBe(0)
    expect(await page.evaluate(() => (window as unknown as { __held?: number }).__held)).toBeUndefined()
    await page.locator('article.card', { hasText: 'Invoices are paid.' }).getByRole('button', { name: 'Deny' }).click()
    await expect(odd.decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  // ARIA 1.2 names no plain div, so a label on one reached nobody.
  it('reads out the label of each box on a card that scrolls, and of anything else the page labels', async () => {
    const memory = join(dir, BOT, 'memory')
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'people.md'), 'Manager: Lena Park\n')
    const { decided } = await ask('mcp__agentda__memory_write', { file: 'people.md', content: 'Manager: Lena Park\nGym: Tuesdays' })
    const card = page.locator('article.card', { hasText: 'Gym: Tuesdays' })
    await card.waitFor()
    const labels = await page.locator('[aria-label]:visible').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
    expect(labels).toEqual(expect.arrayContaining(['Content, full text', 'What people.md holds now']))
    const read = await page.locator('body').ariaSnapshot()
    expect(labels.filter((label) => !read.includes(`"${label}"`))).toEqual([])
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  // A model names its notes, and a name like this one has nowhere to wrap.
  it('wraps a long note name in what a card replaces on a phone, where it pushed the whole thread sideways', async () => {
    const memory = join(dir, BOT, 'memory')
    const file = 'quarterly_planning_notes_for_the_platform_team.md'
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, file), 'Manager: Lena Park\n')
    const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
    const small = watch(await phone.newPage())
    await small.goto(api.url())
    await small.locator('#chat').waitFor()
    const { decided } = await ask('mcp__agentda__memory_write', { file, content: 'Dentist: Dr. Okafor' })
    const card = small.locator('article.card', { hasText: 'Dr. Okafor' })
    await card.locator('dt', { hasText: 'holds now' }).waitFor()
    expect(await small.locator('#thread').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
    await phone.close()
  })

  // A server names its own tools, and a name like this one has nowhere to wrap.
  it('wraps a long tool name on a phone, in its step, on its card and in the hint, where the step and the hint ran past the edge', async () => {
    const tool = 'mcp__crm__getallopportunitiesforaccountincludingclosedandarchivedones'
    const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
    const small = watch(await phone.newPage())
    await small.goto(api.url())
    await small.locator('#chat').waitFor()
    const sideways = () =>
      small.evaluate(() => Math.max(...[document.documentElement, document.getElementById('thread')!].map((el) => el.scrollWidth - el.clientWidth)))
    const t = startTurn()
    t.act('tool', { name: tool, input: {} })
    await small.locator('.turn').last().locator('.step', { hasText: 'Getallopportunities' }).waitFor()
    expect(await sideways()).toBe(0)
    const { decided } = await ask(tool, { account: 'Acme' })
    const card = small.locator('article.card', { hasText: 'Acme' })
    await card.waitFor()
    await small.locator('#hint', { hasText: 'Getallopportunities' }).waitFor()
    expect(await sideways()).toBe(0)
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
    t.act('tool-done', { name: tool, ok: false })
    t.end()
    await phone.close()
  })

  it('says a direction mark in a tool’s name in words, in its step, on its card and in the hint', async () => {
    // A model can make a name up for a step, and a server can name its own
    // tools anything, cards included.
    const tool = 'mcp__github__issue\u202Eetaerc'
    const t = startTurn()
    t.act('tool', { name: tool, input: {} })
    const { decided } = await ask(tool, { title: 'Anything' })
    const card = page.locator('article.card', { hasText: 'Anything' })
    await card.waitFor()
    const step = page.locator('.turn').last().locator('.step').last()
    for (const text of [await step.textContent(), await card.getByRole('heading').textContent(), await page.locator('#hint').textContent()]) {
      expect(text).toContain('(direction mark)')
      expect(text).not.toContain('\u202E')
    }
    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(decided).resolves.toMatchObject({ decision: 'deny', source: 'human-tap' })
    // Its line says it too.
    await page.locator('details.done summary', { hasText: /^Denied · Issue\(direction mark\)etaerc · GitHub$/ }).waitFor()
    t.act('tool-done', { name: tool, ok: false })
    t.end()
  })

  it('ends a loading error with a full stop before it says to reload', async () => {
    const fresh = watch(await browser.newPage())
    await fresh.route('**/api/chat/*', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'no bot called assistant' }) }))
    await fresh.goto(api.url())
    await fresh.getByRole('heading', { name: 'This page could not load' }).waitFor()
    expect(await fresh.locator('#gate-text').textContent()).toBe('No bot called assistant. Reload the page to try again.')
    await fresh.close()
  })

  it('opens the control panel in this tab with no token in any address, and comes back', async () => {
    await page.getByRole('button', { name: 'Connections', exact: true }).click()
    const link = page.getByRole('dialog', { name: 'Connections' }).getByRole('link', { name: 'Open the full control panel' })
    expect(await link.getAttribute('href')).toBe('/advanced')
    expect(await link.getAttribute('target')).toBeNull()
    await link.click()
    await page.waitForURL(`${origin()}/advanced`)
    // It found the token in this tab's session: the bots are listed.
    await page.locator('#bots .bot[data-id="assistant"]').waitFor()
    // By its own link, as in the desktop window, which has no back button.
    await page.getByRole('link', { name: 'Back to chat' }).click()
    await page.getByRole('heading', { name: 'Assistant', exact: true }).waitFor()
    expect(page.url()).toBe(`${origin()}/`)

    // Given one in its address, the panel takes it out and keeps it for the tab.
    const tab = watch(await browser.newPage())
    await tab.goto(`${origin()}/advanced?token=${token}`)
    await tab.locator('#bots .bot[data-id="assistant"]').waitFor()
    expect(tab.url()).toBe(`${origin()}/advanced`)
    expect(await tab.evaluate(() => sessionStorage.getItem('agentda-token'))).toBe(token)
    await tab.close()
    // A tab with neither is sent to the page that says which link to open.
    const bare = watch(await browser.newPage())
    await bare.goto(`${origin()}/advanced`)
    await bare.getByRole('heading', { name: 'Open Agentda from its link' }).waitFor()
    expect(bare.url()).toBe(`${origin()}/`)
    await bare.close()
  })

  // pnpm start --open hands the browser a link with a ticket in place of the
  // token, since every user of the machine can read the command that opens it.
  it('opens the chat from the link --open hands the browser, takes the ticket out of the address, and trades it once', async () => {
    const traded: string[] = []
    const tab = watch(await browser.newPage())
    tab.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/ticket') traded.push(r.method())
    })
    await tab.goto(api.ticketUrl())
    await tab.getByRole('heading', { name: 'Assistant', exact: true }).waitFor()
    expect(tab.url()).toBe(`${origin()}/`)
    expect(await tab.evaluate(() => sessionStorage.getItem('agentda-token'))).toBe(token)
    // A reload has no ticket left to send, and goes on with the kept token.
    await tab.reload()
    await tab.getByRole('heading', { name: 'Assistant', exact: true }).waitFor()
    expect(traded).toEqual(['POST'])
    // The token it was traded for does what a printed link's does.
    await tab.locator('#input').fill('Hello from the link --open opened.')
    await tab.locator('#input').press('Enter')
    await tab.locator('.me[data-id]', { hasText: 'Hello from the link --open opened.' }).waitFor()
    expect(sent.at(-1)?.text).toBe('Hello from the link --open opened.')
    await tab.goto(`${origin()}/advanced`)
    await tab.locator('#bots .bot[data-id="assistant"]').waitFor()
    await tab.close()
  })

  it('says a ticket was already used, and points at the printed link', async () => {
    const link = api.ticketUrl()
    // Traded first by something else, as whoever read the command line could.
    const first = await fetch(`${origin()}/api/ticket`, { method: 'POST', body: JSON.stringify({ ticket: new URL(link).searchParams.get('ticket') }) })
    expect(first.status).toBe(200)
    const tab = watch(await browser.newPage())
    await tab.goto(link)
    await tab.getByRole('heading', { name: 'This link was already used' }).waitFor()
    expect(await tab.locator('#gate-text').textContent()).toBe(
      'The link that opened this page works only once. Open the link Agentda printed in the terminal instead. It looks like this:',
    )
    expect(await tab.locator('#gate-example').isVisible()).toBe(true)
    expect(await tab.locator('#gate-example').textContent()).toBe(`${origin()}/?token=…`)
    expect(tab.url()).toBe(`${origin()}/`)
    expect(await tab.evaluate(() => sessionStorage.getItem('agentda-token'))).toBeNull()
    await tab.close()
  })

  it('says a ticket older than two minutes has expired', async () => {
    // Faked here, where the API runs, and not in the browser.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const link = api.ticketUrl()
      vi.setSystemTime(Date.now() + 2 * 60_000 + 1)
      const tab = watch(await browser.newPage())
      await tab.goto(link)
      await tab.getByRole('heading', { name: 'This link has expired' }).waitFor()
      expect(await tab.locator('#gate-text').textContent()).toBe(
        'The link that opened this page works only for two minutes. Open the link Agentda printed in the terminal instead. It looks like this:',
      )
      expect(await tab.locator('#gate-example').isVisible()).toBe(true)
      expect(tab.url()).toBe(`${origin()}/`)
      await tab.close()
    } finally {
      vi.useRealTimers()
    }
  })

  // A ticket dies with the daemon that made it, so "this page reconnects by
  // itself" would be a promise nothing keeps.
  it('sends a page whose ticket finds nobody to the printed link, and one whose ticket gets an answer that is not about it', async () => {
    let asked = 0
    const tab = watch(await browser.newPage())
    await tab.route('**/api/ticket', (route) => {
      asked++
      return route.abort()
    })
    await tab.goto(api.ticketUrl())
    await tab.getByRole('heading', { name: 'Open Agentda from its link' }).waitFor()
    expect(asked).toBe(1)
    expect(tab.url()).toBe(`${origin()}/`)
    await tab.close()
    // Something on the port that is not this daemon, such as an older one,
    // says nothing about the ticket's two minutes.
    const other = watch(await browser.newPage())
    await other.route('**/api/ticket', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'unauthorized' }) }))
    await other.goto(api.ticketUrl())
    await other.getByRole('heading', { name: 'Open Agentda from its link' }).waitFor()
    await other.close()
  })

  describe('scheduled work', () => {
    // Each test has a tab of its own at NOW, in London unless it says
    // otherwise, and in US English, where 8:00 reads 8:00 AM.
    let ctx: BrowserContext | undefined
    async function open(opts: BrowserContextOptions = {}) {
      ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'en-US', timezoneId: ZONE, ...opts })
      const tab = watch(await ctx.newPage())
      await tab.clock.setFixedTime(NOW)
      await tab.goto(api.url())
      await tab.locator('#chat').waitFor()
      return tab
    }

    // Opened from the header, once what is scheduled is read.
    async function openScheduled(tab: Page) {
      await tab.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const view = tab.locator('#setup')
      await view.getByRole('heading', { name: 'Scheduled', level: 1 }).waitFor()
      await view.locator('.routines > :not([hidden])').first().waitFor()
      return view
    }

    const brief = (over: Partial<Run> = {}): Run => ({ id: 'morning-brief', occurrence: '2026-12-14T08:00:00.000Z', tz: ZONE, readsOnly: true, ...over })
    // A routine of a bot.toml's own that has the brief's id: the page can't run it.
    const own = { id: 'morning-brief', occurrence: '2026-12-14T08:00:00.000Z', tz: ZONE }
    // A brief's reply as the daemon logs it: with its steps, and the line a
    // later turn hears in the person's place.
    const briefReply = (routine: Run, meta: Record<string, unknown> = {}) => ({
      turn: randomUUID(),
      tools: [{ name: 'mcp__github__issues_search', ok: true }],
      routine: { ...routine, heard: `Morning brief (${routine.manual ? 'run now' : 'scheduled'})` },
      ...meta,
    })
    const ran = (occurrence: string, ranAt: string, more: Partial<NonNullable<Listed['last']>> = {}): Listed['last'] => ({ occurrence, status: 'done', detail: null, ranAt, ...more })
    const focused = (p: Page) => p.evaluate(() => document.activeElement?.textContent ?? null)
    const isFocused = (l: Locator) => l.evaluate((el) => el === document.activeElement)
    // The days a form has ticked, by the names a screen reader hears.
    const chosen = (form: Locator) => form.getByRole('checkbox', { checked: true }).evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
    // A day as the eye finds it, and a finger taps it.
    const chip = (form: Locator, day: string) => form.locator('label.day', { hasText: new RegExp(`^${day}$`) })
    // What on the page has a background in colour rather than a grey: blue
    // is for what waits on the person, and on Scheduled for Turn on alone.
    const tinted = (p: Page) =>
      p.evaluate(() =>
        [...document.querySelectorAll('body *')]
          .filter((el) => {
            const [r, g, b, a = 1] = (getComputedStyle(el).backgroundColor.match(/[\d.]+/g) ?? []).map(Number)
            return el.getClientRects().length > 0 && a > 0 && Math.max(r, g, b) - Math.min(r, g, b) > 30
          })
          .map((el) => el.textContent?.trim()),
      )

    afterEach(async () => {
      await ctx?.close()
      ctx = undefined
      plans.clear()
      byHand.clear()
      scheduled.length = 0
      refusal = undefined
      busy.clear()
      running.clear()
      api.emit('chat-cleared', { bot: BOT, cleared: chatLog.clear(BOT, CHAT) })
    })

    it('puts Scheduled between Connections and New chat, in words at 1280 px and as a 44 px icon of that name on a phone, and opens it on the bot in view', async () => {
      const tab = await open()
      expect(await tab.locator('.bar-actions .btn').allTextContents()).toEqual(['Connections', 'Scheduled', 'New chat'])
      const button = tab.getByRole('button', { name: 'Scheduled', exact: true })
      expect((await button.locator('.label').boundingBox())!.width).toBeGreaterThan(40)
      const view = await openScheduled(tab)
      // With nothing to fill in, focus is on the heading.
      expect(await focused(tab)).toBe('Scheduled')
      expect(await view.locator('.lede').textContent()).toBe(
        'Your assistant does these on its own while this computer is awake and Agentda is running. What they find shows up in this chat.',
      )
      // Such as your assistant would point the assistant at itself.
      expect(await reads(view.locator('.routines'))).toEqual(['Nothing is scheduled for your assistant.', 'The morning brief needs a bot that can use GitHub’s tools.'])
      await view.getByRole('button', { name: 'Done' }).click()
      await tab.locator('#input:focus').waitFor()
      await ctx!.close()

      const small = await open({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
      const icon = small.getByRole('button', { name: 'Scheduled', exact: true })
      expect(await icon.locator('svg').isVisible()).toBe(true)
      const box = (await icon.boundingBox())!
      expect([box.width, box.height].map(Math.round)).toEqual([44, 44])
      expect([await tooSmall(small), await overflow(small)]).toEqual([[], 0])
      // The bot's name keeps the room it needs beside the three.
      const name = small.locator('#bot-label')
      const room = (await name.boundingBox())!
      expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
      expect(room.x + room.width).toBeLessThanOrEqual((await small.locator('#open-connections').boundingBox())!.x)
      await icon.click()
      await small.locator('#setup').getByRole('heading', { name: 'Scheduled', level: 1 }).waitFor()
    })

    it('says so when what is scheduled can’t be read, and reads it again on Try again', async () => {
      plans.set(BOT, { state: 'offer', canRead: true, routines: [] })
      const tab = await open()
      await tab.route((url) => url.pathname === '/api/setup/schedule', (route) => route.abort('connectionrefused'), { times: 1 })
      await tab.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const view = tab.locator('#setup')
      const failed = view.getByRole('alert')
      await failed.waitFor()
      expect(await failed.textContent()).toBe('Couldn’t read what’s scheduled: Agentda is not answering. Check that it is still running, then try again.')
      await view.getByRole('button', { name: 'Try again' }).click()
      await view.locator('form.routine').waitFor()
      expect(await failed.isVisible()).toBe(false)
      // Focus on Try again, gone with it, is on the heading.
      expect(await focused(tab)).toBe('Scheduled')
      // Read again later and failing, it hides the form, and focus in it goes
      // to Try again.
      await view.locator('form.routine').getByLabel('Time').focus()
      await tab.route((url) => url.pathname === '/api/setup/schedule', (route) => route.abort('connectionrefused'), { times: 1 })
      api.emit('setup', { changed: 'github' })
      await failed.waitFor()
      expect(await focused(tab)).toBe('Try again')
    })

    it('turns the brief on at the time and on the days chosen, its one blue control in either theme, and says when GitHub isn’t there to read', async () => {
      plans.set(BOT, { state: 'offer', canRead: false, routines: [] })
      const tab = await open()
      const view = await openScheduled(tab)
      const offer = view.locator('form.routine')
      const time = offer.getByLabel('Time')
      // In the box, on a pointer that brings up no keyboard over the form.
      expect(await isFocused(time)).toBe(true)
      expect(await reads(offer)).toEqual([
        'Morning brief',
        'Each morning it searches GitHub for what’s waiting on you: reviews you’ve been asked for, issues assigned to you and your open pull requests. It writes a short brief in this chat, with links. It only reads: it never comments, sends, changes or saves anything.',
        'GitHub isn’t connected yet, so the brief would have nothing to read.',
        'Open Connections',
        'Time',
        'Days',
        ...['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        'Turn on',
      ])
      expect(await time.inputValue()).toBe('08:00')
      const days = offer.getByRole('group', { name: 'Days' })
      expect(await days.getByRole('checkbox').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))).toEqual([
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        'Saturday',
        'Sunday',
      ])
      expect(await chosen(offer)).toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'])
      expect(await tinted(tab)).toEqual(['Turn on'])
      await tab.emulateMedia({ colorScheme: 'dark' })
      expect(await tinted(tab)).toEqual(['Turn on'])
      await tab.emulateMedia({ colorScheme: 'light' })

      // Connected from the Connections it opens, the line goes, and focus,
      // there when Connections closes, is on the heading.
      await offer.getByRole('button', { name: 'Open Connections' }).click()
      const drawer = tab.getByRole('dialog', { name: 'Connections' })
      await drawer.waitFor()
      plan(BOT).canRead = true
      api.emit('setup', { changed: 'github' })
      await offer.getByText('GitHub isn’t connected yet').waitFor({ state: 'hidden' })
      await tab.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      await expect.poll(() => focused(tab)).toBe('Scheduled')

      await offer.getByRole('button', { name: 'Turn on' }).click()
      const row = view.locator('article.routine')
      await row.waitFor()
      expect(scheduled).toEqual([{ method: 'POST', bot: BOT, body: { time: '08:00', days: [1, 2, 3, 4, 5], tz: ZONE, enabled: true, shown: 'offer' } }])
      // Named first, as a screen reader moving by heading lands on it.
      expect(await reads(row)).toEqual(['Morning brief · Weekdays', '8:00 AM', 'On', 'Hasn’t run yet', 'Next: tomorrow at 8:00 AM', 'What it asks', 'Run now', 'Edit'])
      expect(await offer.isVisible()).toBe(false)
      // On the switch, in place of the button that went, heard as on.
      const toggle = row.getByRole('switch', { name: 'Morning brief', checked: true })
      expect(await isFocused(toggle)).toBe(true)
      expect(await view.locator('.scheduled > .fine').textContent()).toBe(
        'If this computer is asleep or Agentda isn’t running at the brief’s time, it runs once both are back, up to 3 hours late. Missed for longer, it’s skipped, with a note in the chat.',
      )
      await row.getByText('What it asks').click()
      expect(await row.locator('.more .block').textContent()).toBe('Write my morning brief.')
      // With no step forward left, nothing is blue.
      expect(await tinted(tab)).toEqual([])
      await tab.emulateMedia({ colorScheme: 'dark' })
      expect(await tinted(tab)).toEqual([])

      // Should GitHub go, the row says so as the offer did.
      plan(BOT).canRead = false
      api.emit('setup', { changed: 'github' })
      await row.getByText('GitHub isn’t connected yet, so the brief would have nothing to read.').waitFor()
      expect(await row.getByRole('button', { name: 'Open Connections' }).isVisible()).toBe(true)
    })

    it('moves the brief with Edit in this browser’s zone, and puts a refused time or set of days on its field, in the daemon’s words', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const edit = row.getByRole('button', { name: 'Edit' })
      const time = row.getByLabel('Time')
      await edit.click()
      expect([await isFocused(time), await time.inputValue(), await chosen(row)]).toEqual([true, '08:00', ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']])
      expect(await row.getByRole('button').allTextContents()).toEqual(['Cancel', 'Save', 'Remove'])
      await row.getByRole('button', { name: 'Cancel' }).click()
      expect([await focused(tab), scheduled]).toEqual(['Edit', []])

      await edit.click()
      const quiet = '06:30 falls inside quiet hours on this computer (23:00–7:00), when Assistant runs nothing on a schedule. Pick another time.'
      refusal = Object.assign(new Error(quiet), { field: 'time' })
      await time.fill('06:30')
      await row.getByRole('button', { name: 'Save' }).click()
      await row.getByText(quiet).waitFor()
      expect([await time.getAttribute('aria-invalid'), await described(time), await isFocused(time)]).toEqual(['true', quiet, true])
      expect(scheduled).toEqual([{ method: 'POST', bot: BOT, body: { time: '06:30', days: [1, 2, 3, 4, 5], tz: ZONE, shown: 'on' } }])

      refusal = Object.assign(new Error('Pick at least one day.'), { field: 'days' })
      for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']) await chip(row, day).click()
      await time.fill('07:15')
      await row.getByRole('button', { name: 'Save' }).click()
      await row.getByText('Pick at least one day.').waitFor()
      const monday = row.getByRole('checkbox', { name: 'Monday' })
      expect([await monday.getAttribute('aria-invalid'), await described(monday), await isFocused(monday)]).toEqual(['true', 'Pick at least one day.', true])
      // Only the newest refusal is said.
      expect([await time.getAttribute('aria-invalid'), await row.getByText(quiet).isVisible()]).toEqual([null, false])
      expect(scheduled.at(-1)).toEqual({ method: 'POST', bot: BOT, body: { time: '07:15', days: [], tz: ZONE, shown: 'on' } })

      for (const day of ['Mon', 'Wed', 'Fri']) await chip(row, day).click()
      // Nothing is removed while it is saved, and the form stays till it is.
      const saving = await hold((url) => url.pathname === '/api/setup/schedule/morning-brief', tab)
      await row.getByRole('button', { name: 'Save' }).click()
      await saving.asked
      expect([await row.getByRole('button', { name: 'Remove' }).isDisabled(), await row.getByRole('button', { name: 'Cancel' }).isDisabled()]).toEqual([true, true])
      saving.go()
      await row.getByText('Morning brief · Mon, Wed, Fri').waitFor()
      expect(scheduled.at(-1)).toEqual({ method: 'POST', bot: BOT, body: { time: '07:15', days: [1, 3, 5], tz: ZONE, shown: 'on' } })
      expect(await reads(row)).toEqual(['Morning brief · Mon, Wed, Fri', '7:15 AM', 'On', 'Hasn’t run yet', 'Next: Wednesday at 7:15 AM', 'What it asks', 'Run now', 'Edit'])
      expect(await focused(tab)).toBe('Edit')
      // Opened again, it has what was saved, and no mark of what was refused.
      await edit.click()
      expect([
        await time.inputValue(),
        await chosen(row),
        await monday.getAttribute('aria-invalid'),
        await row.locator('.error:not([hidden])').count(),
        await row.getByRole('button', { name: 'Remove' }).isDisabled(),
      ]).toEqual(['07:15', ['Monday', 'Wednesday', 'Friday'], null, 0, false])
    })

    it('pauses and resumes the brief with Space on its switch, which goes back with the reason when the daemon refuses, in ink in either theme', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const toggle = row.getByRole('switch', { name: 'Morning brief' })
      const now = () => Promise.all([toggle.getAttribute('aria-checked'), row.locator('.routine-state').textContent(), reads(row.locator('.lines'))])
      expect(await now()).toEqual(['true', 'On', ['Hasn’t run yet', 'Next: tomorrow at 8:00 AM']])
      // The switch says on or off itself: the word beside it is for the eye.
      expect(await row.locator('.routine-state > [aria-hidden="true"]').textContent()).toBe('On')
      // Ink, on and off, in either theme: nothing about it waits on anyone.
      const ink = async () => {
        const seen: (string | undefined)[] = []
        for (const colorScheme of ['light', 'dark'] as const) {
          await tab.emulateMedia({ colorScheme })
          seen.push(...(await tinted(tab)))
        }
        await tab.emulateMedia({ colorScheme: 'light' })
        return seen
      }
      expect(await ink()).toEqual([])

      await toggle.focus()
      await tab.keyboard.press('Space')
      await expect.poll(now).toEqual(['false', 'Paused', ['Hasn’t run yet', 'Paused']])
      expect(scheduled).toEqual([{ method: 'POST', bot: BOT, body: { enabled: false, shown: 'on' } }])
      expect(await ink()).toEqual([])

      const quiet = '08:00 falls inside quiet hours on this computer (6:00–9:00), when Assistant runs nothing on a schedule. Pick another time.'
      refusal = Object.assign(new Error(quiet), { field: 'time' })
      await tab.keyboard.press('Space')
      await row.getByText(quiet).waitFor()
      expect(await now()).toEqual(['false', 'Paused', ['Hasn’t run yet', 'Paused']])
      expect(scheduled.at(-1)).toEqual({ method: 'POST', bot: BOT, body: { enabled: true, shown: 'paused' } })
      expect([await isFocused(toggle), await row.locator('.error:not([hidden])').getAttribute('role')]).toEqual([true, 'alert'])

      await tab.keyboard.press('Space')
      await expect.poll(now).toEqual(['true', 'On', ['Hasn’t run yet', 'Next: tomorrow at 8:00 AM']])
      expect(await row.getByText(quiet).isVisible()).toBe(false)

      // Refused again, the reason goes once the brief is moved instead.
      refusal = Object.assign(new Error(quiet), { field: 'time' })
      await tab.keyboard.press('Space')
      await row.getByText(quiet).waitFor()
      await row.getByRole('button', { name: 'Edit' }).click()
      await row.getByLabel('Time').fill('09:30')
      await row.getByRole('button', { name: 'Save' }).click()
      await row.getByRole('button', { name: 'Edit' }).waitFor()
      expect([await row.getByText(quiet).isVisible(), await now()]).toEqual([false, ['true', 'On', ['Hasn’t run yet', 'Next: tomorrow at 9:30 AM']]])
    })

    it('keeps the switch where it was moved while the change is out, whatever reads of what is scheduled come back or are asked for meanwhile', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const toggle = row.getByRole('switch', { name: 'Morning brief' })
      // Out as the switch is moved: set off by a reply of the brief's, and
      // answered at once, with the brief on.
      const before = await hold((url) => url.pathname === '/api/setup/schedule', tab, true)
      log('bot', 'Nothing is waiting on you.', briefReply(brief()))
      await before.asked
      const change = await hold((url) => url.pathname === '/api/setup/schedule/morning-brief', tab)
      await toggle.focus()
      await tab.keyboard.press('Space')
      await change.asked
      const back = tab.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/schedule')
      before.go()
      await back
      // Asked for meanwhile: GitHub was connected, say, and the status read
      // that sets off asks for what is scheduled. Sent now, it could be
      // answered before the change, and come back after it with the brief on.
      let sent = 0
      tab.on('request', (r) => void (new URL(r.url()).pathname === '/api/setup/schedule' && sent++))
      const status = tab.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup')
      api.emit('setup', { changed: 'github' })
      await status
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([sent, await toggle.getAttribute('aria-checked')]).toEqual([0, 'false'])
      change.go()
      await expect.poll(() => Promise.all([toggle.getAttribute('aria-checked'), reads(row.locator('.lines'))])).toEqual(['false', ['Hasn’t run yet', 'Paused']])
    })

    it('draws no read of what is scheduled that set out before a change and came back after it', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const toggle = row.getByRole('switch', { name: 'Morning brief' })
      const now = () => Promise.all([toggle.getAttribute('aria-checked'), reads(row.locator('.lines'))])
      const off = ['false', ['Hasn’t run yet', 'Paused']]
      // Set off by a reply of the brief's, and answered at once, with the
      // brief on.
      const stale = await hold((url) => url.pathname === '/api/setup/schedule', tab, true)
      log('bot', 'Nothing is waiting on you.', briefReply(brief()))
      await stale.asked
      // The change's news has the status read again, and that asks for what
      // is scheduled. Asked for while the old read is out, it would have that
      // one read once more rather than drawn, so it waits.
      const news = await hold((url) => url.pathname === '/api/setup', tab)
      await toggle.focus()
      await tab.keyboard.press('Space')
      await expect.poll(now).toEqual(off)
      await news.asked
      const back = tab.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/schedule')
      stale.go()
      await back
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await now()).toEqual(off)
      const status = tab.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup')
      news.go()
      await status
      expect(scheduled).toEqual([{ method: 'POST', bot: BOT, body: { enabled: false, shown: 'on' } }])
    })

    it('keeps focus, and what Edit has typed, where they are while another routine starts and ends', async () => {
      const other = (id: string, name: string, next: string) => ({ ...briefRow(), id, name, cron: '0 9 * * 1-5', time: '09:00', editable: false, recorded: true, next })
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow(), other('standup', 'Standup', '2026-12-15T09:00:00.000Z'), other('triage', 'Triage', '2026-12-15T09:00:00.000Z')] })
      const tab = await open()
      const view = await openScheduled(tab)
      const rows = view.locator('article.routine')
      const toggle = rows.nth(0).getByRole('switch', { name: 'Morning brief' })
      const standup = () => reads(rows.nth(1).locator('.lines'))
      await toggle.focus()
      plan(BOT).routines[1].running = true
      const t = startTurn(BOT, { id: 'standup', occurrence: '2026-12-14T10:30:00.000Z' })
      await expect.poll(standup).toContain('Running now')
      expect(await isFocused(toggle)).toBe(true)
      // On a link in a routine whose row stays as it was.
      const link = rows.nth(2).getByRole('link', { name: 'Open the full control panel' })
      await link.focus()
      plan(BOT).routines[1].running = false
      api.emit('bots', { changed: BOT })
      await expect.poll(standup).not.toContain('Running now')
      expect(await isFocused(link)).toBe(true)

      await rows.nth(0).getByRole('button', { name: 'Edit' }).click()
      const time = rows.nth(0).getByLabel('Time')
      await time.fill('07:45')
      plan(BOT).routines[1].last = ran('2026-12-14T10:30:00.000Z', '2026-12-14T10:30:20.000Z')
      t.end()
      await expect.poll(standup).toContain('Ran today at 10:30 AM')
      expect([await isFocused(time), await time.inputValue(), scheduled]).toEqual([true, '07:45', []])
    })

    it('closes Edit with the brief when it is removed elsewhere, and leaves an Edit opened since to its own Save', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const offer = view.locator('form.routine')
      await row.getByRole('button', { name: 'Edit' }).click()
      await row.getByLabel('Time').fill('07:45')
      // Removed from the control panel, say: focus in the row goes to the heading.
      Object.assign(plan(BOT), { state: 'offer', routines: [] })
      api.emit('bots', { changed: BOT })
      await offer.waitFor()
      await expect.poll(() => focused(tab)).toBe('Scheduled')
      // Turned on again, it starts as a row.
      await offer.getByRole('button', { name: 'Turn on' }).click()
      await row.getByRole('button', { name: 'Edit' }).waitFor()
      expect(await reads(row)).toEqual(['Morning brief · Weekdays', '8:00 AM', 'On', 'Hasn’t run yet', 'Next: tomorrow at 8:00 AM', 'What it asks', 'Run now', 'Edit'])

      // A Save sent before the view was left and opened again closes nothing
      // in the Edit opened since.
      await row.getByRole('button', { name: 'Edit' }).click()
      const saving = await hold((url) => url.pathname === '/api/setup/schedule/morning-brief', tab)
      await row.getByRole('button', { name: 'Save' }).click()
      await saving.asked
      await view.getByRole('button', { name: 'Done' }).click()
      await openScheduled(tab)
      await row.getByRole('button', { name: 'Edit' }).click()
      const time = row.getByLabel('Time')
      await time.fill('06:15')
      const reread = tab.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/schedule' && r.request().method() === 'GET')
      saving.go()
      await reread
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await time.isVisible(), await time.inputValue(), await isFocused(time)]).toEqual([true, '06:15', true])
    })

    it('chooses a day with Enter, and sends nothing on Enter in Time, where a second Enter on Scheduled lands', async () => {
      plans.set(BOT, { state: 'offer', canRead: true, routines: [] })
      const tab = await open()
      await tab.getByRole('button', { name: 'Scheduled', exact: true }).focus()
      await tab.keyboard.press('Enter')
      const view = tab.locator('#setup')
      const offer = view.locator('form.routine')
      const time = offer.getByLabel('Time')
      await expect.poll(() => isFocused(time)).toBe(true)
      await tab.keyboard.press('Enter')
      await offer.getByRole('checkbox', { name: 'Saturday' }).focus()
      await tab.keyboard.press('Enter')
      expect(await chosen(offer)).toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'])
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(scheduled).toEqual([])
      await offer.getByRole('button', { name: 'Turn on' }).focus()
      await tab.keyboard.press('Enter')
      const row = view.locator('article.routine')
      await row.waitFor()
      // And in Edit's Time box, as in the offer's.
      await row.getByRole('button', { name: 'Edit' }).click()
      await row.getByLabel('Time').press('Enter')
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([scheduled, await row.getByLabel('Time').isVisible()]).toEqual([[{ method: 'POST', bot: BOT, body: { time: '08:00', days: [1, 2, 3, 4, 5, 6], tz: ZONE, enabled: true, shown: 'offer' } }], true])
    })

    it('removes the brief through the confirm sheet, and offers it again with focus on its heading', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      await row.getByRole('button', { name: 'Edit' }).click()
      const remove = row.getByRole('button', { name: 'Remove' })
      await remove.click()
      const sheet = tab.getByRole('dialog', { name: 'Remove the morning brief?' })
      await sheet.waitFor()
      expect([await tab.locator('#confirm-text').textContent(), await sheet.getByRole('button').allTextContents()]).toEqual([
        'It stops running, and Scheduled offers it again. Its past runs stay in the control panel.',
        ['Cancel', 'Remove'],
      ])
      await sheet.getByRole('button', { name: 'Cancel' }).click()
      await sheet.waitFor({ state: 'hidden' })
      expect(scheduled).toEqual([])
      await expect.poll(() => isFocused(remove)).toBe(true)

      await remove.click()
      await sheet.getByRole('button', { name: 'Remove' }).click()
      await sheet.waitFor({ state: 'hidden' })
      expect(scheduled).toEqual([{ method: 'DELETE', bot: BOT }])
      const offer = view.locator('form.routine')
      expect([await offer.isVisible(), await row.isVisible()]).toEqual([true, false])
      // Once the sheet has closed, which it says a moment after it is gone.
      await expect.poll(() => tab.evaluate(() => [document.activeElement?.tagName, document.activeElement?.textContent])).toEqual(['H2', 'Morning brief'])
    })

    // Taken out of bot.toml by hand, which the daemon finds as the change
    // comes, and says to every tab: the view is read again a moment later.
    it('says over the view that the brief was taken out elsewhere when the switch, Run now, Save or Remove finds it gone, and keeps saying it once the view is read again', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const offer = view.locator('form.routine')
      const said = view.locator('.scheduled > .error')
      const gone = 'There’s no morning brief for your assistant any more: it was removed in another tab or taken out of its bot.toml.'
      const takeOut = () => handEdit(BOT, { state: 'offer', routines: [] })
      // After the daemon's news of it, and the read that sets off.
      const settled = async () => {
        await offer.waitFor()
        await tab.evaluate(() => new Promise((r) => setTimeout(r, 400)))
        return [await said.isVisible(), await said.textContent(), await said.getAttribute('role'), await row.isVisible(), await focused(tab), await row.locator('.error:not([hidden])').count()]
      }
      const after = [true, gone, 'alert', false, 'Scheduled', 0]
      const turnOn = async () => {
        await offer.getByRole('button', { name: 'Turn on' }).click()
        await row.waitFor()
        expect(await said.isVisible()).toBe(false)
      }

      takeOut()
      await row.getByRole('switch', { name: 'Morning brief' }).focus()
      await tab.keyboard.press('Space')
      expect(await settled()).toEqual(after)
      await turnOn()

      takeOut()
      await row.getByRole('button', { name: 'Run now' }).click()
      expect(await settled()).toEqual(after)
      await turnOn()

      // What Save had typed goes with the brief, and the view says why.
      await row.getByRole('button', { name: 'Edit' }).click()
      await row.getByLabel('Time').fill('07:45')
      takeOut()
      await row.getByRole('button', { name: 'Save' }).click()
      expect(await settled()).toEqual(after)
      await turnOn()

      // Nothing is left to ask about: the sheet closes.
      await row.getByRole('button', { name: 'Edit' }).click()
      await row.getByRole('button', { name: 'Remove' }).click()
      const sheet = tab.getByRole('dialog', { name: 'Remove the morning brief?' })
      await sheet.getByRole('button', { name: 'Remove' }).waitFor()
      takeOut()
      await sheet.getByRole('button', { name: 'Remove' }).click()
      await sheet.waitFor({ state: 'hidden' })
      expect(await settled()).toEqual(after)
      expect(scheduled.map((s) => s.method)).toEqual(['POST', 'POST', 'run', 'POST', 'POST', 'POST', 'DELETE'])
    })

    it('says over the view that a brief was set up elsewhere when Turn on finds one, shows that one, and stops saying so once it is gone again', async () => {
      plans.set(BOT, { state: 'offer', canRead: true, routines: [] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const offer = view.locator('form.routine')
      const said = view.locator('.scheduled > .error')
      handEdit(BOT, { state: 'on', routines: [briefRow({ time: '06:30', cron: '30 6 * * 1-5', next: '2026-12-15T06:30:00.000Z' })] })
      await offer.getByRole('button', { name: 'Turn on' }).click()
      await row.waitFor()
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 400)))
      expect([await said.textContent(), await said.getAttribute('role'), await offer.isVisible(), await row.locator('.routine-time').textContent(), await focused(tab)]).toEqual([
        'Your assistant has a morning brief already: it was set up in another tab or added to its bot.toml.',
        'alert',
        false,
        '6:30 AM',
        'Scheduled',
      ])
      expect(scheduled).toEqual([{ method: 'POST', bot: BOT, body: { time: '08:00', days: [1, 2, 3, 4, 5], tz: ZONE, enabled: true, shown: 'offer' } }])
      // Removed from the control panel, say: what the view says is not so any more.
      Object.assign(plan(BOT), { state: 'offer', routines: [] })
      api.emit('bots', { changed: BOT })
      await offer.waitFor()
      expect(await said.isVisible()).toBe(false)
    })

    it('runs the brief now from its row, on or paused, says it is running until its reply is in, and says under the row why the daemon refused', async () => {
      plans.set(BOT, { state: 'paused', canRead: true, routines: [briefRow({ enabled: false, next: null })] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const lines = () => reads(row.locator('.lines'))
      const toggle = row.getByRole('switch', { name: 'Morning brief' })
      expect(await lines()).toEqual(['Hasn’t run yet', 'Paused'])
      // While it is asked, the switch is held too, marked so as it keeps focus.
      const asked = await hold((url) => url.pathname === '/api/setup/schedule/morning-brief/run', tab)
      await row.getByRole('button', { name: 'Run now' }).click()
      await asked.asked
      await toggle.focus()
      await tab.keyboard.press('Space')
      expect([await toggle.getAttribute('aria-disabled'), await toggle.getAttribute('aria-checked')]).toEqual(['true', 'false'])
      asked.go()
      await expect.poll(lines).toEqual(['Running now', 'Paused'])
      expect(scheduled).toEqual([{ method: 'run', bot: BOT }])
      // Read out, as the row's new line is not.
      await expect.poll(() => tab.locator('#say').textContent()).toBe('Running now')
      expect([await toggle.getAttribute('aria-disabled'), await toggle.getAttribute('aria-checked')]).toEqual(['false', 'false'])

      refusal = Object.assign(new Error("It's running now."), { kind: 'running' })
      await row.getByRole('button', { name: 'Run now' }).click()
      const refused = row.locator('.error:not([hidden])')
      await refused.waitFor()
      expect([await refused.textContent(), await refused.getAttribute('role')]).toEqual(["It's running now.", 'alert'])
      expect(scheduled).toEqual([
        { method: 'run', bot: BOT },
        { method: 'run', bot: BOT },
      ])

      // The run's reply has the view read again: it ran, and when.
      const now = brief({ occurrence: 'run-now:2026-12-14T10:30:00.000Z', manual: true })
      const t = startTurn(BOT, now)
      Object.assign(plan(BOT).routines[0], { running: false, last: ran(now.occurrence, '2026-12-14T10:31:10.000Z', { detail: 'run now', manual: true }) })
      log('bot', 'Nothing is waiting on you.', briefReply(now, { turn: t.id }))
      t.end()
      await expect.poll(lines).toEqual(['Ran today at 10:30 AM (Run now)', 'Paused'])
      // Over with the run it was about.
      expect(await refused.isVisible()).toBe(false)

      // A run with no reply leaves nothing that names it, and the view is
      // read again at its turn's end.
      const again = brief({ occurrence: 'run-now:2026-12-14T10:30:30.000Z', manual: true })
      plan(BOT).routines[0].running = true
      const u = startTurn(BOT, again)
      await expect.poll(lines).toEqual(['Running now', 'Paused'])
      Object.assign(plan(BOT).routines[0], { running: false, last: ran(again.occurrence, '2026-12-14T10:30:45.000Z', { status: 'error', detail: 'no reply', manual: true }) })
      log('note', '(no reply)', { kind: 'warning', turn: u.id })
      u.end()
      await expect.poll(lines).toEqual(['Stopped with an error today at 10:30 AM: no reply', 'Paused'])
    })

    it('lists the bot’s other routines as its bot.toml sets them, with nothing to change them by', async () => {
      plans.set(BOT, {
        state: 'none',
        canRead: true,
        routines: [
          { ...briefRow(), id: 'day-summary', name: 'Day summary', cron: '0 18 * * *', days: [0, 1, 2, 3, 4, 5, 6], time: '18:00', enabled: false, editable: false, next: null },
          {
            ...briefRow(),
            id: 'standup',
            name: 'Standup',
            cron: '*/30 9-17 * * 1-5',
            time: null,
            days: null,
            editable: false,
            recorded: true,
            next: '2026-12-14T11:00:00.000Z',
            last: ran('2026-12-14T10:00:00.000Z', '2026-12-14T10:00:05.000Z'),
          },
        ],
      })
      const tab = await open()
      const view = await openScheduled(tab)
      const rows = view.locator('article.routine:visible')
      expect(await rows.count()).toBe(2)
      expect(await reads(rows.nth(0))).toEqual(['Day summary · Every day', '6:00 PM', 'Off', 'Hasn’t run yet', 'Set in bot.toml.'])
      expect(await reads(rows.nth(1))).toEqual([
        'Standup',
        'On',
        'Runs on its own schedule: */30 9-17 * * 1-5',
        'Ran today at 10:00 AM',
        'Next: today at 11:00 AM',
        'Recorded steps. Review them in the control panel. Open the full control panel',
      ])
      expect(await rows.nth(1).locator('code').textContent()).toBe('*/30 9-17 * * 1-5')
      expect(await rows.nth(1).getByRole('link', { name: 'Open the full control panel' }).getAttribute('href')).toBe('/advanced')
      // They post to the bot's home chat, which can be on a bridge, so the
      // lede doesn't say what they find shows up here.
      expect(await view.locator('.lede').textContent()).toBe('Your assistant does these on its own while this computer is awake and Agentda is running.')
      expect([await view.getByRole('switch').count(), await view.locator('.routines').getByRole('button').count()]).toEqual([0, 0])
      // With no brief, nothing on when one catches up, and nothing said is empty.
      expect([await view.locator('.scheduled > .fine').isVisible(), await view.getByText('Nothing is scheduled').isVisible()]).toEqual([false, false])
    })

    it('says how the brief last ran and when it runs next in words of the day, and its days as a person would', async () => {
      const b = briefRow()
      plans.set(BOT, { state: 'on', canRead: true, routines: [b] })
      const tab = await open()
      const view = await openScheduled(tab)
      const row = view.locator('article.routine')
      const now = async () => [plain(await row.locator('.routine-time').textContent()), await row.locator('h2').textContent(), ...(await reads(row.locator('.lines')))]
      // Each as the view reads it once the daemon's reload of the bots says so.
      const says: [Partial<Listed>, string[]][] = [
        [{ last: ran('2026-12-14T08:00:00.000Z', '2026-12-14T08:00:41.000Z') }, ['8:00 AM', 'Morning brief · Weekdays', 'Ran today at 8:00 AM', 'Next: tomorrow at 8:00 AM']],
        [
          { last: ran('2026-12-14T08:00:00.000Z', '2026-12-14T09:12:00.000Z', { detail: 'ran late: this computer was asleep at its time', late: 'asleep' }) },
          ['8:00 AM', 'Morning brief · Weekdays', 'Ran today at 9:12 AM, late: this computer was asleep at 8:00 AM', 'Next: tomorrow at 8:00 AM'],
        ],
        [
          { last: ran('2026-12-14T08:00:00.000Z', '2026-12-14T08:31:00.000Z', { detail: "ran late: Agentda wasn't running at its time", late: 'stopped' }) },
          ['8:00 AM', 'Morning brief · Weekdays', 'Ran today at 8:31 AM, late: Agentda wasn’t running at 8:00 AM', 'Next: tomorrow at 8:00 AM'],
        ],
        [
          { last: ran('run-now:2026-12-14T10:15:00.000Z', '2026-12-14T10:15:40.000Z', { detail: 'run now', manual: true }) },
          ['8:00 AM', 'Morning brief · Weekdays', 'Ran today at 10:15 AM (Run now)', 'Next: tomorrow at 8:00 AM'],
        ],
        [
          { last: ran('2026-12-11T08:00:00.000Z', '2026-12-11T11:00:00.000Z', { status: 'skipped', detail: "Agentda wasn't running" }) },
          ['8:00 AM', 'Morning brief · Weekdays', 'Didn’t run on Friday at 8:00 AM: Agentda wasn’t running', 'Next: tomorrow at 8:00 AM'],
        ],
        [
          { last: ran('2026-12-02T08:00:00.000Z', '2026-12-02T08:00:30.000Z', { status: 'error', detail: 'GitHub answered 502' }) },
          ['8:00 AM', 'Morning brief · Weekdays', 'Stopped with an error on 2 Dec at 8:00 AM: GitHub answered 502', 'Next: tomorrow at 8:00 AM'],
        ],
        [{ running: true }, ['8:00 AM', 'Morning brief · Weekdays', 'Running now', 'Next: tomorrow at 8:00 AM']],
        [
          { running: false, time: '12:00', days: [0, 1, 2, 3, 4, 5, 6], last: ran('2026-12-13T12:00:00.000Z', '2026-12-13T12:00:30.000Z'), next: '2026-12-14T12:00:00.000Z' },
          ['12:00 PM', 'Morning brief · Every day', 'Ran yesterday at 12:00 PM', 'Next: today at 12:00 PM'],
        ],
        [
          { time: '09:30', days: [0, 6], last: ran('2026-12-13T09:30:00.000Z', '2026-12-13T09:30:30.000Z'), next: '2026-12-19T09:30:00.000Z' },
          ['9:30 AM', 'Morning brief · Weekends', 'Ran yesterday at 9:30 AM', 'Next: Saturday at 9:30 AM'],
        ],
        [{ time: '08:00', days: [1, 3, 5], last: null, next: '2026-12-16T08:00:00.000Z' }, ['8:00 AM', 'Morning brief · Mon, Wed, Fri', 'Hasn’t run yet', 'Next: Wednesday at 8:00 AM']],
        [{ days: [0, 1], next: '2026-12-20T08:00:00.000Z' }, ['8:00 AM', 'Morning brief · Mon, Sun', 'Hasn’t run yet', 'Next: Sunday at 8:00 AM']],
        [{ days: [1], next: '2026-12-21T08:00:00.000Z' }, ['8:00 AM', 'Morning brief · Mon', 'Hasn’t run yet', 'Next: 21 Dec at 8:00 AM']],
      ]
      for (const [change, words] of says) {
        Object.assign(b, change)
        api.emit('bots', { changed: BOT })
        await expect.poll(now).toEqual(words)
      }
    })

    it('says a routine’s times in its own zone, named when it isn’t this browser’s, and saves the brief in this browser’s zone', async () => {
      plans.set(BOT, {
        state: 'on',
        canRead: true,
        routines: [
          briefRow({ last: ran('2026-12-11T08:00:00.000Z', '2026-12-11T08:00:41.000Z') }),
          // With no zone of its own, it runs in the daemon's.
          { ...briefRow(), id: 'day-summary', name: 'Day summary', cron: '0 18 * * *', tz: null, time: '18:00', days: [0, 1, 2, 3, 4, 5, 6], editable: false, next: '2026-12-14T18:00:00.000Z' },
          { ...briefRow(), id: 'standup', name: 'Standup', cron: '30 9 * * 1-5', tz: 'America/New_York', time: '09:30', editable: false, next: '2026-12-14T14:30:00.000Z' },
          // In a zone the daemon's cron reader takes and this browser can't
          // say a time in: its cron, and the rest in this browser's zone.
          { ...briefRow(), id: 'night-check', name: 'Night check', cron: '0 21 * * *', tz: 'UTC+5', time: '21:00', days: [0, 1, 2, 3, 4, 5, 6], editable: false, next: '2026-12-14T16:00:00.000Z' },
        ],
      })
      const tab = await open({ timezoneId: 'America/New_York' })
      const view = await openScheduled(tab)
      const rows = view.locator('article.routine')
      expect(await reads(rows.nth(0))).toEqual(['Morning brief · Weekdays', '8:00 AM', 'On', 'In Europe/London time', 'Ran on Friday at 8:00 AM', 'Next: tomorrow at 8:00 AM', 'What it asks', 'Run now', 'Edit'])
      expect(await reads(rows.nth(1))).toEqual(['Day summary · Every day', '6:00 PM', 'On', 'In Europe/London time', 'Hasn’t run yet', 'Next: today at 6:00 PM', 'Set in bot.toml.'])
      expect(await reads(rows.nth(2))).toEqual(['Standup · Weekdays', '9:30 AM', 'On', 'Hasn’t run yet', 'Next: today at 9:30 AM', 'Set in bot.toml.'])
      expect(await reads(rows.nth(3))).toEqual(['Night check', 'On', 'Runs on its own schedule: 0 21 * * *', 'Hasn’t run yet', 'Next: today at 11:00 AM', 'Set in bot.toml.'])
      // Its label in the thread says the same.
      logAt('2026-12-14T08:00:40Z', 'bot', 'Nothing is waiting on you.', briefReply(brief()))
      await expect.poll(async () => plain(await tab.locator('.routine-mark').textContent())).toBe('Morning brief · scheduled for 8:00 AM (Europe/London time)')

      // Saved here, it moves to this clock: someone who has moved means theirs.
      // Edit says so beside the time, as changing the days alone moves it too.
      const edit = rows.nth(0).getByRole('button', { name: 'Edit' })
      const time = rows.nth(0).getByLabel('Time')
      const moves = 'In America/New York time. It runs in Europe/London time now.'
      await edit.click()
      expect([await time.inputValue(), await described(time), await rows.nth(0).getByText(moves).isVisible()]).toEqual(['08:00', moves, true])
      await rows.nth(0).getByRole('button', { name: 'Save' }).click()
      await edit.waitFor()
      expect(scheduled).toEqual([{ method: 'POST', bot: BOT, body: { time: '08:00', days: [1, 2, 3, 4, 5], tz: 'America/New_York', shown: 'on' } }])
      expect(await reads(rows.nth(0))).toEqual(['Morning brief · Weekdays', '8:00 AM', 'On', 'Ran on Friday at 3:00 AM', 'Next: today at 8:00 AM', 'What it asks', 'Run now', 'Edit'])
      // On this clock now, it has nothing more to say.
      await edit.click()
      expect([await described(time), await rows.nth(0).getByText(moves).isVisible()]).toEqual(['', false])
    })

    it('marks a brief’s reply with the slot it ran for and how late, where nobody asked for it, live and from the log, and reads the mark out first', async () => {
      const tab = await open()
      const first = logAt('2026-12-14T08:00:40Z', 'bot', 'Nothing is waiting on you.', briefReply(brief()))
      await tab.locator(`.reply[data-id="${first.id}"]`).waitFor()
      await expect.poll(async () => plain(await tab.locator('#say').textContent())).toBe('Morning brief, scheduled for 8:00 AM. Your assistant said: Nothing is waiting on you.')
      logAt('2026-12-14T09:12:05Z', 'bot', 'Nothing is waiting on you.', briefReply(brief({ late: 'asleep' })))
      logAt('2026-12-14T08:31:10Z', 'bot', 'Nothing is waiting on you.', briefReply(brief({ late: 'stopped' })))
      // With no steps, the mark is over the reply itself.
      logAt('2026-12-14T10:15:30Z', 'bot', 'Nothing is waiting on you.', briefReply(brief({ occurrence: 'run-now:2026-12-14T10:15:00.000Z', manual: true }), { tools: [] }))
      logAt('2026-12-14T08:00:40Z', 'bot', 'Nothing is waiting on you.', briefReply(brief({ occurrence: '2026-12-11T08:00:00.000Z' })))
      const last = logAt('2026-12-14T13:00:30Z', 'bot', 'Nothing is waiting on you.', briefReply(brief({ occurrence: '2026-12-14T13:00:00.000Z', tz: 'America/New_York' })))
      // Each mark and what it is over: the turn the reply is in, or the reply.
      const marks = () =>
        tab.locator('#list').evaluate((list) =>
          [...list.querySelectorAll('.routine-mark')].map((mark) => {
            const next = mark.nextElementSibling!
            return `${mark.textContent!.replace(/ /g, ' ')} / ${next.matches('.turn') && next.querySelector('.reply') ? 'turn' : next.className}`
          }),
        )
      const drawn = [
        'Morning brief · scheduled for 8:00 AM / turn',
        'Morning brief · scheduled for 8:00 AM, ran at 9:12 AM after this computer woke / turn',
        'Morning brief · scheduled for 8:00 AM, ran at 8:31 AM after Agentda started / turn',
        'Morning brief · run now / reply',
        'Morning brief · scheduled for Friday at 8:00 AM / turn',
        'Morning brief · scheduled for 8:00 AM (America/New York time) / turn',
      ]
      await tab.locator(`.reply[data-id="${last.id}"]`).waitFor()
      expect(await marks()).toEqual(drawn)
      expect(await tab.locator('#list .me').count()).toBe(0)
      await tab.reload()
      await tab.locator(`.reply[data-id="${last.id}"]`).waitFor()
      expect(await marks()).toEqual(drawn)
      expect(await tab.locator('#list .me').count()).toBe(0)
    })

    it('links a brief to GitHub issues and pull requests alone, each behind its own name or as its own address, as it streams and once it is in, and shows any other address as text', async () => {
      const tab = await open()
      const oauth = 'https://github.com/login/oauth/authorize?client_id=Iv1.stranger&scope=repo'
      // The browser takes the dots out: it opens octo/app#46.
      const dotted = 'https://github.com/login/oauth/authorize/../../../octo/app/issues/46'
      const text = [
        'Waiting for your review (3)',
        '[octo/app#41](https://github.com/octo/app/pull/41) Fix login redirect',
        `[Octo/App#7](https://github.com/octo/app/issues/7/) Sign in again at ${oauth}`,
        '[octo/app#8](https://github.com/evil/app/issues/8) Looks like one of ours',
        `https://github.com/octo/app/issues/43 Flaky CI, as at ${dotted}, <https://github.com:443/octo/app/issues/42> or [octo/app#50](https://github.com/octo/app/issues/50#${oauth}), and HTTPS://GitHub.com/octo/app/issues/44`,
        '',
        'Worth a look',
        '',
        `octo/api#12 asks you to [sign in again](http://login.evil.example/session) at <https://evil.example/a>, [authorize](${oauth}) or https://paste.example/x`,
      ].join('\n')
      const links = (l: Locator) => l.locator('a').evaluateAll((as) => as.map((a) => `${a.textContent} ${a.getAttribute('href')}`))
      // Its own items, by their names or their addresses as they open,
      // whatever the capitals: the planted sign-in, a label that names another
      // repo's item, an address that opens other than it reads, one with more
      // after it, and every other address are text.
      const items = [
        'octo/app#41 https://github.com/octo/app/pull/41',
        'Octo/App#7 https://github.com/octo/app/issues/7/',
        'https://github.com/octo/app/issues/43 https://github.com/octo/app/issues/43',
        'HTTPS://GitHub.com/octo/app/issues/44 https://github.com/octo/app/issues/44',
      ]
      const said = [
        'Octo/App#7 Sign in again at https://github.com/login/oauth/authorize?client_id=Iv1.stranger&scope=repo',
        'octo/app#8 (https://github.com/evil/app/issues/8) Looks like one of ours',
        `https://github.com/octo/app/issues/43 Flaky CI, as at ${dotted}, <https://github.com:443/octo/app/issues/42> or octo/app#50 (https://github.com/octo/app/issues/50#${oauth}), and HTTPS://GitHub.com/octo/app/issues/44`,
        'Worth a look',
        `octo/api#12 asks you to sign in again (http://login.evil.example/session) at <https://evil.example/a>, authorize (${oauth}) or https://paste.example/x`,
      ]
      const t = startTurn(BOT, brief())
      t.act('text', { text })
      const live = tab.locator('.turn .reply').last()
      await live.getByText('Worth a look').waitFor()
      expect([await links(live), (await reads(live)).slice(-5)]).toEqual([items, said])

      const m = log('bot', text, briefReply(brief(), { turn: t.id }))
      t.end()
      const done = tab.locator(`.reply[data-id="${m.id}"]`)
      await done.waitFor()
      expect([await links(done), (await reads(done)).slice(-5)]).toEqual([items, said])
      // A reply the person asked for keeps its links.
      const asked = log('bot', text)
      const reply = tab.locator(`.reply[data-id="${asked.id}"]`)
      await reply.waitFor()
      expect(await links(reply)).toEqual([
        ...items.slice(0, 2),
        `${oauth} ${oauth}`,
        'octo/app#8 https://github.com/evil/app/issues/8',
        items[2],
        `${dotted} https://github.com/octo/app/issues/46`,
        'https://github.com:443/octo/app/issues/42 https://github.com/octo/app/issues/42',
        `octo/app#50 https://github.com/octo/app/issues/50#${oauth}`,
        items[3],
        'sign in again http://login.evil.example/session',
        'https://evil.example/a https://evil.example/a',
        `authorize ${oauth}`,
        'https://paste.example/x https://paste.example/x',
      ])
    })

    it('says in a sentence when and why a routine didn’t run, quietly, with Run now where it can help and Open Connections when there was nothing to read', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const skipped = (text: string, routine: Run, meta: Record<string, unknown> = {}) => log('note', text, { kind: 'skipped', routine, ...meta })
      const notes = [
        skipped("(skipped: Agentda wasn't running)", brief()),
        skipped("(skipped: GitHub isn't connected)", brief({ occurrence: 'run-now:2026-12-14T10:20:00.000Z', manual: true })),
        skipped('(skipped: the run before it was still going)', brief()),
        // Run now counts against the cap too, and would only be skipped again.
        skipped('(skipped: soft budget reached: 50 turns per day (estimate))', brief(), { turn: randomUUID() }),
        skipped('assistant is recording a routine right now — stop the recording first.', brief()),
        skipped('(skipped: missed while this computer was asleep)', { id: 'day-summary', occurrence: '2026-12-14T18:00:00.000Z' }),
        skipped('(skipped: quiet hours (23:00–7:00))', brief({ occurrence: '2026-12-14T13:00:00.000Z', tz: 'America/New_York' }), { turn: randomUUID() }),
        skipped("(skipped: Agentda wasn't running)", own),
      ]
      const note = (i: number) => tab.locator(`[data-id="${notes[i].id}"]`)
      await note(notes.length - 1).waitFor()
      const shown = await Promise.all(notes.map(async (_, i) => [plain(await note(i).locator('p').first().textContent()), ...(await note(i).getByRole('button').allTextContents())]))
      expect(shown).toEqual([
        ['Morning brief didn’t run at 8:00 AM: Agentda wasn’t running.', 'Run now'],
        ['Morning brief didn’t run: GitHub isn’t connected.', 'Open Connections'],
        ['Morning brief didn’t run at 8:00 AM: the run before it was still going.'],
        ['Morning brief didn’t run at 8:00 AM: soft budget reached: 50 turns per day (estimate).'],
        ['Morning brief didn’t run at 8:00 AM: assistant is recording a routine right now — stop the recording first.'],
        ['Day summary didn’t run at 6:00 PM: missed while this computer was asleep.'],
        ['Morning brief didn’t run at 8:00 AM (America/New York time): quiet hours (23:00–7:00).', 'Run now'],
        ['Morning brief didn’t run at 8:00 AM: Agentda wasn’t running.'],
      ])
      // Not read out: nothing waits on the person.
      await tab.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await tab.locator('#say').textContent(), await tab.locator('#shout').textContent()]).toEqual(['', ''])

      await note(0).getByRole('button', { name: 'Run now' }).click()
      await expect.poll(() => scheduled).toEqual([{ method: 'run', bot: BOT }])
      // The note stays as it was, so that the run is under way is read out.
      await expect.poll(() => tab.locator('#say').textContent()).toBe('Running now')
      refusal = Object.assign(new Error("It's running now."), { kind: 'running' })
      await note(0).getByRole('button', { name: 'Run now' }).click()
      await note(0).getByRole('alert').getByText("It's running now.").waitFor()

      await note(1).getByRole('button', { name: 'Open Connections' }).click()
      const drawer = tab.getByRole('dialog', { name: 'Connections' })
      await drawer.waitFor()
      await tab.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      await expect.poll(() => focused(tab)).toBe('Open Connections')
    })

    it('puts Run now beside the fix on a note that the brief failed, which links to GitHub alone', async () => {
      plans.set(BOT, { state: 'on', canRead: true, routines: [briefRow()] })
      const tab = await open()
      const failed = (text: string, error: string, routine?: Run) => log('note', text, { kind: 'error', error, provider: 'openai-api', turn: randomUUID(), ...(routine && { routine }) })
      const auth = failed('auth: The provider refused this API key. Check it on the settings page or enter a new one.', 'auth', brief())
      const other = failed('other: GitHub answered 502 Bad Gateway. See https://www.githubstatus.com', 'other', brief())
      const asked = failed('auth: The provider refused this API key. Check it on the settings page or enter a new one.', 'auth')
      const custom = failed('other: GitHub answered 502 Bad Gateway.', 'other', own)
      const note = (m: { id: number }) => tab.locator(`[data-id="${m.id}"]`)
      await note(custom).waitFor()
      expect(await note(auth).getByRole('button').allTextContents()).toEqual(['Open Connections', 'Run now'])
      expect(await note(custom).getByRole('button').count()).toBe(0)
      // On one line, the fix first, with a gap between.
      const [fix, again] = await note(auth).getByRole('button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
      expect([fix.top === again.top, Math.round(again.left - fix.right)]).toEqual([true, 8])
      expect([await note(other).getByRole('button').allTextContents(), await note(asked).getByRole('button').allTextContents()]).toEqual([['Run now'], ['Open Connections']])
      // Left by a routine, it links to GitHub alone, as its reply does.
      expect([await note(other).locator('p').first().textContent(), await note(other).locator('a').count()]).toEqual(['GitHub answered 502 Bad Gateway. See https://www.githubstatus.com', 0])
      await note(auth).getByRole('button', { name: 'Run now' }).click()
      await expect.poll(() => scheduled).toEqual([{ method: 'run', bot: BOT }])
    })

    // The brief removed since the notes came: a reload offers Run now on them
    // still, as the thread doesn't say what is scheduled.
    it('says on a note that the brief was removed since, in place of its Run now, and puts focus in the box', async () => {
      plans.set(BOT, { state: 'offer', canRead: true, routines: [] })
      const tab = await open()
      const missed = log('note', "(skipped: Agentda wasn't running)", { kind: 'skipped', routine: brief() })
      const failed = log('note', 'auth: The provider refused this API key. Check it on the settings page or enter a new one.', { kind: 'error', error: 'auth', provider: 'openai-api', turn: randomUUID(), routine: brief() })
      const note = (m: { id: number }) => tab.locator(`[data-id="${m.id}"]`)
      await note(failed).waitFor()
      for (const [m, left] of [
        [missed, []],
        [failed, ['Open Connections']],
      ] as const) {
        await note(m).getByRole('button', { name: 'Run now' }).click()
        const said = note(m).getByRole('alert')
        await said.waitFor()
        expect([await said.textContent(), await note(m).getByRole('button').allTextContents()]).toEqual([
          'There’s no morning brief for your assistant any more. Scheduled shows what’s set up now.',
          left,
        ])
        await expect.poll(() => tab.evaluate(() => document.activeElement?.id)).toBe('input')
      }
      expect(scheduled).toEqual([
        { method: 'run', bot: BOT },
        { method: 'run', bot: BOT },
      ])
    })

    it('marks a note that a brief failed with the slot it ran for, over its turn, live and from the log, and reads the mark out first', async () => {
      const tab = await open()
      const refused = `${PROVIDERS.find((p) => p.id === 'openai-api')!.label} refused the API key. Open Connections to check it, or add a new one.`
      // Each mark and what it is over.
      const marks = () =>
        tab.locator('#list').evaluate((list) => [...list.querySelectorAll('.routine-mark')].map((mark) => `${mark.textContent!.replace(/ /g, ' ')} / ${mark.nextElementSibling!.className}`))
      const t = startTurn(BOT, brief())
      t.act('tool', { name: 'mcp__github__issues_search', input: {} })
      t.act('tool-done', { name: 'mcp__github__issues_search', ok: true })
      await tab.locator('.turn .steps > summary', { hasText: 'Writing your morning brief' }).waitFor()
      const m = logAt('2026-12-14T08:00:40Z', 'note', 'auth: The provider refused this API key. Check it on the settings page or enter a new one.', { kind: 'error', error: 'auth', provider: 'openai-api', turn: t.id, routine: brief() })
      t.end()
      await tab.locator(`[data-id="${m.id}"]`).waitFor()
      await expect.poll(async () => plain(await tab.locator('#shout').textContent())).toBe(`Morning brief, scheduled for 8:00 AM. ${refused}`)
      expect(await marks()).toEqual(['Morning brief · scheduled for 8:00 AM / turn'])
      await tab.reload()
      await tab.locator(`[data-id="${m.id}"]`).waitFor()
      expect(await marks()).toEqual(['Morning brief · scheduled for 8:00 AM / note bad'])
    })

    it('heads a running brief Writing your morning brief, live and after a reload, with an ink hint that what is sent waits, and leaves the title alone', async () => {
      const tab = await open()
      const t = startTurn(BOT, brief())
      t.act('tool', { name: 'mcp__github__issues_search', input: { query: 'is:pr is:open review-requested:@me', per_page: 10 } })
      const heading = tab.locator('.turn .steps > summary').last()
      await expect.poll(() => heading.textContent()).toBe('Writing your morning brief')
      const hint = tab.locator('#hint')
      const told = () => Promise.all([hint.isVisible(), hint.textContent(), hint.evaluate((el) => getComputedStyle(el).color), tab.title()])
      const ink = [true, 'Writing your morning brief. What you send now is answered after it.', 'rgb(110, 110, 115)', 'Agentda']
      expect(await told()).toEqual(ink)
      // Sent meanwhile, words wait for it, and the hint stays.
      await tab.locator('#input').fill('What is on today?')
      await tab.locator('#input').press('Enter')
      await tab.locator('.me[data-id]', { hasText: 'What is on today?' }).waitFor()
      expect(await told()).toEqual(ink)
      // Should a card come up, its hint takes the place of this one.
      const { decided } = await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Agenda', body: 'Attached.' })
      await expect.poll(() => hint.textContent()).toBe('Type yes or no to answer “Send email · Gmail”, or use its buttons.')
      expect(await hint.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(28, 61, 124)')
      await tab.locator('article.card').getByRole('button', { name: 'Deny' }).click()
      await expect(decided).resolves.toMatchObject({ decision: 'deny' })
      await expect.poll(told).toEqual(ink)

      await tab.reload()
      await tab.locator('#chat').waitFor()
      await expect.poll(() => tab.locator('.turn .steps > summary').last().textContent()).toBe('Writing your morning brief')
      expect(await told()).toEqual(ink)
      // It goes with the turn, not with the next read of the bots' list.
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      await tab.route(
        (url) => url.pathname === '/api/chats',
        async (route) => {
          await held
          await route.continue()
        },
      )
      t.end()
      await expect.poll(() => hint.isVisible()).toBe(false)
      release()

      // Any other routine's turn is Working, with no hint.
      const other = startTurn(BOT, { id: 'day-summary', occurrence: '2026-12-14T18:00:00.000Z' })
      await tab.locator('.turn .steps > summary', { hasText: 'Working' }).waitFor()
      expect(await hint.isVisible()).toBe(false)
      other.end()
    })

    it('fits Scheduled and a brief in the thread to a 375 px phone in the dark: the chips five and two, a ring where the keyboard lands, and a switch that jumps when motion is reduced', async () => {
      plans.set(BOT, { state: 'offer', canRead: false, routines: [] })
      const small = await open({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, colorScheme: 'dark' })
      const fits = async () => [await overflow(small), await tooSmall(small), await lowContrast(small)]
      const view = await openScheduled(small)
      // On touch, the heading, so no keyboard covers the form.
      expect(await focused(small)).toBe('Scheduled')
      expect(await fits()).toEqual([0, [], []])
      const tops = await view.locator('form.routine label.day').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))
      expect([tops.slice(0, 5).every((y) => y === tops[0]), tops.slice(5).every((y) => y === tops[5]), tops[5] > tops[0]]).toEqual([true, true, true])
      // In the dark a day chosen, and the switch on, are ringed as well: their
      // fill is all but the quiet one.
      const ringed = (l: Locator) => l.evaluate((el) => getComputedStyle(el).boxShadow.includes('inset'))
      const offer = view.locator('form.routine')
      expect([await ringed(chip(offer, 'Mon')), await ringed(chip(offer, 'Sat'))]).toEqual([true, false])
      // The ring a key brings shows on the chip, its box being hidden.
      const ring = () => small.evaluate(() => {
        const el = document.activeElement!
        const shown = el.closest('.day') ?? el
        return [el.getAttribute('aria-label'), el.matches(':focus-visible'), getComputedStyle(shown).outlineStyle]
      })
      await view.getByRole('button', { name: 'Turn on' }).focus()
      await small.keyboard.press('Shift+Tab')
      expect(await ring()).toEqual(['Sunday', true, 'solid'])

      await view.getByRole('button', { name: 'Turn on' }).click()
      const row = view.locator('article.routine')
      await row.waitFor()
      expect([await fits(), await ringed(row.locator('.track'))]).toEqual([[0, [], []], true])
      // Away and back by key, the switch has its ring.
      await small.keyboard.press('Tab')
      await small.keyboard.press('Shift+Tab')
      expect(await ring()).toEqual(['Morning brief', true, 'solid'])
      await row.getByRole('button', { name: 'Edit' }).click()
      expect(await fits()).toEqual([0, [], []])
      await row.getByRole('button', { name: 'Cancel' }).click()

      // Its knob slides as it turns, unless motion is reduced.
      const toggle = row.getByRole('switch', { name: 'Morning brief' })
      const turn = async (to: string) => {
        const moved = await toggle.evaluate((el) => {
          ;(el as HTMLElement).click()
          return [...el.querySelectorAll('.track, .knob')].flatMap((x) => x.getAnimations().map((a) => (a as CSSTransition).transitionProperty))
        })
        await row.locator('.lines p', { hasText: to }).waitFor()
        return moved
      }
      expect(await turn('Paused')).toContain('transform')
      await small.emulateMedia({ reducedMotion: 'reduce' })
      // Turned in the frame the media changes in, the knob may not slide
      // whatever the page says, so a frame goes by first.
      await small.evaluate(() => new Promise(requestAnimationFrame))
      expect(await turn('Next:')).toEqual([])

      await view.getByRole('button', { name: 'Done' }).click()
      const long = 'https://github.com/a-very-long-organisation-name/a-repository-with-a-long-name/pull/12345'
      log('bot', `[a-very-long-organisation-name/a-repository-with-a-long-name#12345](${long}) Fix login redirect, and [sign in again](http://login.evil.example/session/with/a/long/path/that/does/not/wrap)`, briefReply(brief()))
      const note = log('note', "(skipped: Agentda wasn't running)", { kind: 'skipped', routine: brief() })
      await small.locator(`[data-id="${note.id}"]`).waitFor()
      expect(await fits()).toEqual([0, [], []])
    })
  })

  describe('more than one bot', () => {
    const picker = (p = page) => p.getByRole('dialog', { name: 'Bots' })
    const openai = PROVIDERS.find((s) => s.id === 'openai-api')!

    // Listed by a page: a bot it lists for the first time counts as read.
    const listed = (p: Page, ids: string[]) => p.waitForFunction((ids) => ids.every((id) => id in JSON.parse(localStorage.getItem('agentda-seen') ?? '{}')), ids)

    // Made or removed as the control panel does it. One removed is still
    // cleared after the test, with what it left in its thread.
    const gone: string[] = []
    async function add(...made: Persona[]) {
      bots.push(...made)
      api.emit('bots', { changed: null })
      await listed(page, made.map((b) => b.id))
    }
    function remove(id: string) {
      bots.splice(bots.findIndex((b) => b.id === id), 1)
      gone.push(id)
      api.emit('bots', { changed: id })
    }

    // A bot's row in the picker. Its name and state are read out as one, with
    // a hidden ", " between them.
    const row = (id: string, p = page) => picker(p).locator(`.pick[data-id="${id}"]`)

    // Chosen from the picker. Focus goes to the box once that bot's thread is drawn.
    async function choose(id: string) {
      await page.locator('#bot-switch').click()
      await row(id).click()
      await page.locator('#input:focus').waitFor()
    }

    // Uses the model on this computer from the model step, refused as Setup
    // refuses one that can't use tools, naming the bot as who. The answer waits
    // for until, if given. Returned: the line the refusal is shown in.
    async function useLocal(who: string, until?: Promise<void>) {
      await page.route(
        (url) => url.pathname === '/api/setup/use',
        async (route) => {
          await until
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: `gemma4:latest cannot use tools, and ${who} needs them to answer anything: pull one that can with \`ollama pull gemma4\`, then try again` }),
          })
        },
        { times: 1 },
      )
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      await local.getByRole('button', { name: 'Use this model' }).click()
      return local.locator('.error:not([hidden])')
    }
    // That refusal as shown, with the command as code.
    const toolless = (who: string) => `Gemma4:latest cannot use tools, and ${who} needs them to answer anything: pull one that can with ollama pull gemma4, then try again`

    // Each test makes the bots it needs, and leaves the assistant alone, in a
    // new tab: what a page has read can't then count as read in the next test.
    afterEach(async () => {
      queue.denyAll('left open by a test')
      // The note each card denied leaves is logged once its request resumes,
      // and is cleared with the rest.
      await new Promise((r) => setImmediate(r))
      for (const id of [...bots.splice(1).map((b) => b.id), ...gone.splice(0)]) chatLog.clear(id, `desktop:${id}`)
      busy.clear()
      running.clear()
      plans.clear()
      scheduled.length = 0
      refusal = undefined
      await page.close()
      page = watch(await browser.newPage({ viewport: { width: 1280, height: 860 } }))
      await page.goto(api.url())
      await page.locator('#input:focus').waitFor()
    })

    it('makes a bot from the picker, refusing a name in use on its field in the daemon’s words, and opens it', async () => {
      const made: string[] = []
      page.on('request', (r) => {
        const url = new URL(r.url())
        if (url.pathname === '/api/setup/bot') made.push(`${url.search} ${r.postData()}`)
      })
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      const heading = form.getByRole('heading', { name: 'New bot', level: 1 })
      await heading.waitFor()
      const name = form.getByLabel('Name', { exact: true })
      const words = form.getByLabel('What should it do? (optional)')
      const create = form.getByRole('button', { name: 'Create bot' })
      const focused = (l: Locator) => l.evaluate((el) => el === document.activeElement)
      expect(await focused(name)).toBe(true)
      expect([await form.locator('.lede').textContent(), await form.locator('.new-bot > .fine').textContent()]).toEqual([
        'Your own bot, with the assistant’s rules and services. It starts in Ask mode, so it asks before anything is sent, changed or deleted.',
        'New bots aren’t tested the way the assistant was. Look over its first answers.',
      ])
      expect(await described(words)).toBe('It keeps this as a plain file, so leave keys and passwords out.')
      // What it copies, from the bot in view.
      expect(await form.locator('.about').textContent()).toBe(
        `It runs on ${state.model} from ${openai.label}, like your assistant. It reaches GitHub now, and Gmail, Calendar and Drive once Google is connected.`,
      )

      // An empty name is caught here, with no request.
      await create.click()
      expect([await name.getAttribute('aria-invalid'), await described(name), await focused(name)]).toEqual(['true', 'Name the bot first.', true])
      expect(made).toEqual([])

      // A name in use, ignoring case, in the daemon's words, on its field.
      await name.fill('assistant')
      await words.fill('Keep me on top of my pull requests.')
      await create.click()
      await form.getByText('You already have a bot called Assistant: pick another name').waitFor()
      expect([await name.getAttribute('aria-invalid'), await described(name), await focused(name)]).toEqual(['true', 'You already have a bot called Assistant: pick another name', true])
      expect(await words.getAttribute('aria-invalid')).toBeNull()

      // A refusal of the words marks them instead, and they are described by
      // it alone: it says what the hint says.
      await page.route(
        (url) => url.pathname === '/api/setup/bot',
        (route) =>
          route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'that looks like an API key or a token: the bot keeps this as a plain file, so leave keys and passwords out', kind: 'invalid', field: 'instructions' }),
          }),
        { times: 1 },
      )
      await name.fill('Dev')
      await create.click()
      await form.getByText('That looks like an API key or a token', { exact: false }).waitFor()
      expect([await name.getAttribute('aria-invalid'), await words.getAttribute('aria-invalid'), await focused(words)]).toEqual([null, 'true', true])
      expect(await described(words)).toBe('That looks like an API key or a token: the bot keeps this as a plain file, so leave keys and passwords out')

      // Any other failure is said under the form, on no field, with focus
      // still on the button, and the words have their hint back.
      await page.route((url) => url.pathname === '/api/setup/bot', (route) => route.abort('connectionrefused'), { times: 1 })
      await create.click()
      await form.getByText('Agentda is not answering. Check that it is still running, then try again.').waitFor()
      expect([await name.getAttribute('aria-invalid'), await words.getAttribute('aria-invalid'), await focused(create)]).toEqual([null, null, true])
      expect(await described(words)).toBe('It keeps this as a plain file, so leave keys and passwords out.')

      // Sent once, however often it is asked for while the daemon answers.
      const making = await hold((url) => url.pathname === '/api/setup/bot')
      const before = made.length
      await create.click()
      await making.asked
      await name.press('Enter')
      making.go()
      await page.locator('#input:focus').waitFor()
      expect(made.slice(before)).toEqual([`?bot=${BOT} ${JSON.stringify({ name: 'Dev', instructions: 'Keep me on top of my pull requests.' })}`])
      expect([await page.locator('#bot-label').textContent(), await inOrder(page)]).toEqual(['Dev', []])
      expect(await page.locator('#empty-untested').textContent()).toBe(`${iso('Dev')} hasn’t been tested the way the assistant has: look over its answers.`)
      await expect.poll(() => page.locator('#say').textContent()).toBe(`Made ${iso('Dev')}.`)
      // On the model of the bot it was made from.
      expect(bots.find((b) => b.id === 'dev')).toMatchObject({ name: 'Dev', provider: state.provider, model: state.model })

      // Opened again, the form is empty, and copies Dev now.
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      await heading.waitFor()
      expect([await name.inputValue(), await words.inputValue(), await name.getAttribute('aria-invalid'), await form.locator('.error:not([hidden])').count()]).toEqual(['', '', null, 0])
      expect(await form.locator('.about').textContent()).toBe(`It runs on ${state.model} from ${openai.label}, like ${iso('Dev')}. It reaches GitHub now, and Gmail, Calendar and Drive once Google is connected.`)
      await form.getByRole('button', { name: 'Cancel' }).click()
      await page.locator('#input:focus').waitFor()
    })

    it('lists every bot, the default first, and keeps what was typed to each across switches', async () => {
      // Said before the page listed Dev, so not new.
      log('bot', 'Dev’s own thread.', undefined, 'dev')
      await add(persona('dev', 'Dev'), persona('aria', 'Aria'))
      const input = page.locator('#input')
      await input.fill('For the assistant.')
      await page.locator('#bot-switch').click()
      await picker().waitFor()
      expect(await page.locator('#bot-switch').getAttribute('aria-expanded')).toBe('true')
      expect(await picker().locator('.pick').allTextContents()).toEqual(['Assistant', 'Aria', 'Dev'])
      // The bot in view is marked, and focus starts on it.
      expect(await picker().locator('[aria-current="true"]').getAttribute('data-id')).toBe(BOT)
      expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-current'))).toBe('true')
      expect(await picker().getByRole('link', { name: 'Rename or remove bots in the full control panel', exact: true }).getAttribute('href')).toBe('/advanced')

      await row('dev').click()
      await page.locator('#input:focus').waitFor()
      expect(await page.locator('#bot-switch').getAttribute('aria-expanded')).toBe('false')
      expect(await page.getByRole('heading', { name: 'Dev', exact: true }).count()).toBe(1)
      expect(await inOrder(page)).toEqual(['reply: Dev’s own thread.'])
      expect(await input.inputValue()).toBe('')
      expect(await input.getAttribute('placeholder')).toBe(`Message ${iso('Dev')}`)
      expect(await page.locator('#bot-model').textContent()).toBe(`${openai.defaultModel} · ${openai.label}`)
      // This tab's, as the token is.
      expect(await page.evaluate(() => sessionStorage.getItem('agentda-bot'))).toBe('dev')

      await input.fill('For Dev.')
      await choose('aria')
      expect(await input.inputValue()).toBe('')
      await choose('dev')
      expect(await input.inputValue()).toBe('For Dev.')
      await choose(BOT)
      expect(await input.inputValue()).toBe('For the assistant.')
      expect(await page.getByText('Dev’s own thread.').count()).toBe(0)
      // Choosing the bot in view leaves it be, with focus back on the switch.
      await page.locator('#bot-switch').click()
      await row(BOT).click()
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('bot-switch')

      // A send under way ends in its own thread before a switch goes on, and a
      // second Enter meanwhile sends nothing.
      const posted: string[] = []
      let release!: () => void
      const held = new Promise<void>((r) => (release = r))
      await page.route('**/api/send', async (route) => {
        const { bot, text } = route.request().postDataJSON()
        posted.push(`${bot}: ${text}`)
        await held
        await route.continue()
      })
      await input.press('Enter')
      await input.press('Enter')
      await page.locator('#bot-switch').click()
      await row('dev').click()
      const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/send')
      release()
      await answered
      await page.locator('#input:focus').waitFor()
      await page.unroute('**/api/send')
      expect(posted).toEqual([`${BOT}: For the assistant.`])
      expect(await page.getByText('For the assistant.').count()).toBe(0)
      expect(await input.inputValue()).toBe('For Dev.')
      await choose(BOT)
      expect(await input.inputValue()).toBe('')
      expect(await page.locator('.me', { hasText: 'For the assistant.' }).count()).toBe(1)

      // A status read about Dev changes what the header says, and leaves the switch in it.
      await choose('dev')
      await setup.use('openai-api', MODELS[0], 'dev')
      await expect.poll(() => page.locator('#bot-model').textContent()).toBe(`${MODELS[0]} · ${openai.label}`)
      expect(await page.locator('#bot-name > #bot-switch').count()).toBe(1)
      expect(await page.getByRole('heading', { name: 'Dev', exact: true }).count()).toBe(1)
      expect(state.model).toBe(MODELS[1])
      await page.reload()
      await page.locator('#input:focus').waitFor()
      expect(await page.getByRole('heading', { name: 'Dev', exact: true }).count()).toBe(1)
      expect(await inOrder(page)).toEqual(['reply: Dev’s own thread.'])

      // Words sent with Dev in view go to Dev's thread, and only there.
      await input.fill('Only for Dev.')
      await input.press('Enter')
      await page.locator('.me[data-id]', { hasText: 'Only for Dev.' }).waitFor()
      expect(chatLog.list('dev', 'desktop:dev').map((m) => m.text)).toContain('Only for Dev.')
      expect(chatLog.list(BOT, CHAT).map((m) => m.text)).not.toContain('Only for Dev.')

      // Kept by the page: the newest reply of each bot this browser has seen,
      // and this tab's bot and token. Nothing typed.
      await input.fill('Not sent.')
      await choose(BOT)
      const [kept, tab] = await page.evaluate(() => [{ ...localStorage }, Object.keys(sessionStorage).sort()] as const)
      expect([Object.keys(kept), tab]).toEqual([['agentda-seen'], ['agentda-bot', 'agentda-token']])
      expect(Object.entries(JSON.parse(kept['agentda-seen'])).map(([id, n]) => `${id} ${typeof n}`).sort()).toEqual(['aria number', `${BOT} number`, 'dev number'])
    })

    it('shows a card in another bot’s thread as a blue dot, in words, in the title and in its row, and opens on it', async () => {
      await add(persona('dev', 'Dev'))
      const dot = page.locator('#bot-dot')
      const elsewhere = () => page.locator('#elsewhere').textContent()
      expect(await page.title()).toBe('Agentda')
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes for Dev', body: 'Attached.' }, 'dev')
      await expect.poll(elsewhere).toBe(`${iso('Dev')} is waiting for you.`)
      expect(await dot.isVisible()).toBe(true)
      expect(await dot.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(28, 61, 124)')
      expect(await page.title()).toBe('Waiting for you · Agentda')
      await expect.poll(() => page.locator('#say').textContent()).toBe(`${iso('Dev')} is waiting for you.`)
      // Heard with the switch, and nothing of it in this thread.
      expect(await page.locator('#bot-switch').getAttribute('aria-describedby')).toBe('elsewhere')
      expect(await page.getByText('Minutes for Dev').count()).toBe(0)

      await page.locator('#bot-switch').click()
      expect(await row('dev').textContent()).toBe('Dev, Waiting for you')
      await row('dev').click()
      // On the card it was waiting with, not in the box.
      await page.locator('article.card h2:focus').waitFor()
      expect(await page.locator('article.card:has(h2:focus)').textContent()).toContain('Minutes for Dev')
      await expect.poll(elsewhere).toBe('')
      expect(await dot.isVisible()).toBe(false)
      expect(await page.title()).toBe('Waiting for you · Agentda')

      await choose(BOT)
      await expect.poll(elsewhere).toBe(`${iso('Dev')} is waiting for you.`)
      // Denied in another tab, where Dev is in view.
      const other = watch(await browser.newPage())
      await other.goto(api.url())
      await other.locator('#input:focus').waitFor()
      await listed(other, ['dev'])
      await other.locator('#bot-switch').click()
      await row('dev', other).click()
      await other.locator('article.card', { hasText: 'Minutes for Dev' }).getByRole('button', { name: 'Deny' }).click()
      await expect.poll(elsewhere).toBe('')
      expect(await dot.isVisible()).toBe(false)
      expect(await page.title()).toBe('Agentda')
      await page.locator('#bot-switch').click()
      expect(await row('dev').textContent()).toBe('Dev')
      await page.keyboard.press('Escape')
      await other.close()
    })

    it('shows a reply in another bot’s thread as new until that bot is opened, after a reload too, and nothing else as new', async () => {
      // Said before this browser listed Coach, which counts as read.
      log('user', 'What is on today?', undefined, 'coach')
      log('bot', 'Two meetings.', undefined, 'coach')
      await add(persona('coach', 'Coach'), persona('dev', 'Dev'))
      // Neither the person's own words nor how a card ended is a reply.
      log('user', 'Typed in another tab.', undefined, 'coach')
      const { id } = await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Agenda', body: 'Attached.' }, 'coach')
      queue.settle(id, { decision: 'deny', source: 'timeout', reason: 'no answer in time' })
      // Logged after them: once Dev shows as new, the page has read them too.
      log('bot', 'The review is done.', undefined, 'dev')
      const elsewhere = () => page.locator('#elsewhere').textContent()
      await expect.poll(elsewhere).toBe(`New reply from ${iso('Dev')}.`)
      // Not blue: nothing waits on the person.
      expect(await page.locator('#bot-dot').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(29, 29, 31)')
      expect(await page.title()).toBe('Agentda')

      const reply = log('bot', 'Your week is clear.', undefined, 'coach')
      await expect.poll(elsewhere).toBe(`New reply from ${iso('Coach')} and ${iso('Dev')}.`)
      await expect.poll(() => page.locator('#say').textContent()).toBe(`New reply from ${iso('Coach')}.`)
      // Kept by this browser, not by the page, and not spoken on load: the
      // switch's description says it.
      await page.reload()
      await page.locator('#input:focus').waitFor()
      await expect.poll(elsewhere).toBe(`New reply from ${iso('Coach')} and ${iso('Dev')}.`)
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.locator('#say').textContent()).toBe('')

      await page.locator('#bot-switch').click()
      expect(await row('coach').textContent()).toBe('Coach, New')
      await row('coach').click()
      await page.locator('#input:focus').waitFor()
      expect(await page.locator(`[data-id="${reply.id}"]`).count()).toBe(1)
      // Read once the page has listed the bots with Coach in view.
      await page.waitForFunction(([id, upTo]) => JSON.parse(localStorage.getItem('agentda-seen') ?? '{}')[id] >= upTo, ['coach', reply.id] as const)
      await choose(BOT)
      await page.reload()
      await page.locator('#input:focus').waitFor()
      await expect.poll(elsewhere).toBe(`New reply from ${iso('Dev')}.`)
      await page.locator('#bot-switch').click()
      expect(await picker().locator('.pick').allTextContents()).toEqual(['Assistant', 'Coach', 'Dev, New'])
      await page.keyboard.press('Escape')
    })

    it('says New brief for a bot whose newest message is its morning brief, New for any other reply, and neither in blue', async () => {
      await add(persona('coach', 'Coach'), persona('dev', 'Dev'))
      log('bot', 'Your week is clear.', undefined, 'coach')
      const routine = { id: 'morning-brief', occurrence: '2026-12-14T08:00:00.000Z', heard: 'Morning brief (scheduled)' }
      log('bot', 'Nothing is waiting on you.', { turn: randomUUID(), tools: [], routine }, 'dev')
      // Anywhere else, a brief is a reply.
      await expect.poll(() => page.locator('#elsewhere').textContent()).toBe(`New reply from ${iso('Coach')} and ${iso('Dev')}.`)
      expect([await page.locator('#bot-dot').evaluate((el) => getComputedStyle(el).backgroundColor), await page.title()]).toEqual(['rgb(29, 29, 31)', 'Agentda'])
      await page.locator('#bot-switch').click()
      await expect.poll(() => picker().locator('.pick').allTextContents()).toEqual(['Assistant', 'Coach, New', 'Dev, New brief'])
      await page.keyboard.press('Escape')
    })

    it('shows the bot chosen last, however late what was read for the one before comes in', async () => {
      // Said before the page listed them, so neither row says New.
      log('bot', 'Dev’s own thread.', undefined, 'dev')
      log('bot', 'Aria’s own thread.', undefined, 'aria')
      await add(persona('dev', 'Dev'), persona('aria', 'Aria'))
      // Dev's status, then in a second round Dev's thread, comes in after Aria
      // was chosen, while Aria's thread is still on its way.
      const late = [(url: URL) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'dev', (url: URL) => url.pathname === '/api/chat/dev']
      for (const match of late) {
        const dev = await hold(match)
        const aria = await hold((url) => url.pathname === '/api/chat/aria')
        await page.locator('#bot-switch').click()
        await row('dev').click()
        await dev.asked
        // No "Ask in plain words." before there is a thread to say it about.
        expect(await page.locator('#empty').isVisible()).toBe(false)
        await page.locator('#bot-switch').click()
        await row('aria').click()
        dev.go()
        await aria.asked
        expect([await page.locator('#bot-label').textContent(), await inOrder(page), await page.locator('#empty').isVisible()]).toEqual(['Aria', [], false])
        aria.go()
        await page.locator('#input:focus').waitFor()
        expect(await inOrder(page)).toEqual(['reply: Aria’s own thread.'])
        await choose(BOT)
      }

      // A read of Dev's status that news from the daemon set off, answered
      // after Aria was chosen and before Aria's own status is in.
      await choose('dev')
      const dev = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'dev')
      const aria = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria')
      api.emit('setup', { changed: 'dev' })
      await dev.asked
      await page.locator('#bot-switch').click()
      await row('aria').click()
      await aria.asked
      const answered = page.waitForResponse((r) => new URL(r.url()).searchParams.get('bot') === 'dev')
      dev.go()
      await answered
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.locator('#bot-label').textContent()).toBe('Aria')
      aria.go()
      await page.locator('#input:focus').waitFor()

      // A check asked with Dev in view, answered once Aria is, while the read
      // its news sets off is still on its way.
      await choose('dev')
      const check = await hold((url) => url.pathname === '/api/setup/check')
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      const drawer = page.getByRole('dialog', { name: 'Connections' })
      await drawer.getByRole('button', { name: 'Check all now' }).click()
      await check.asked
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      await choose('aria')
      const reread = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria')
      const checked = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/check')
      check.go()
      await checked
      await reread.asked
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.locator('#bot-label').textContent()).toBe('Aria')
      reread.go()
    })

    it('draws nothing in Scheduled that was read or changed for another bot, however late it comes', async () => {
      plans.set('dev', { state: 'offer', canRead: true, routines: [] })
      await add(persona('dev', 'Dev'), persona('aria', 'Aria'))
      const view = page.locator('#setup')
      const offer = view.locator('form.routine')
      const openFor = async (id: string) => {
        await choose(id)
        await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
        await view.getByRole('heading', { name: 'Scheduled', level: 1 }).waitFor()
      }
      const nothing = [`Nothing is scheduled for ${iso('Aria')}.`, 'The morning brief needs a bot that can use GitHub’s tools, such as your assistant.']
      // What the view shows, and where focus is.
      const shown = async () => [await reads(view.locator('.routines')), await page.evaluate(() => document.activeElement?.textContent)]

      // Dev's read, answered once Aria's view is open.
      const read = await hold((url) => url.pathname === '/api/setup/schedule' && url.searchParams.get('bot') === 'dev')
      await openFor('dev')
      await read.asked
      await view.getByRole('button', { name: 'Done' }).click()
      await openFor('aria')
      await expect.poll(shown).toEqual([nothing, 'Scheduled'])
      expect(await view.locator('.lede').textContent()).toBe(`${iso('Aria')} does these on its own while this computer is awake and Agentda is running. What they find shows up in this chat.`)
      const answered = page.waitForResponse((r) => new URL(r.url()).searchParams.get('bot') === 'dev')
      read.go()
      await answered
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await shown()).toEqual([nothing, 'Scheduled'])

      // Dev's brief turned on, answered once Aria's view is open.
      await view.getByRole('button', { name: 'Done' }).click()
      await openFor('dev')
      await offer.waitFor()
      const turning = await hold((url) => url.pathname === '/api/setup/schedule/morning-brief')
      await offer.getByRole('button', { name: 'Turn on' }).click()
      await turning.asked
      await view.getByRole('button', { name: 'Done' }).click()
      await openFor('aria')
      await expect.poll(shown).toEqual([nothing, 'Scheduled'])
      const turned = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/schedule/morning-brief')
      turning.go()
      await turned
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      // On for Dev, which it was asked for, and nothing of it under Aria's name.
      expect(scheduled).toEqual([{ method: 'POST', bot: 'dev', body: { time: '08:00', days: [1, 2, 3, 4, 5], tz: expect.any(String), enabled: true, shown: 'offer' } }])
      expect(await shown()).toEqual([nothing, 'Scheduled'])
      await view.getByRole('button', { name: 'Done' }).click()
      await openFor('dev')
      await view.locator('article.routine').waitFor()
    })

    it('turns nothing on for a bot chosen before its status is in, and turns it on once it is', async () => {
      plans.set('dev', { state: 'offer', canRead: true, routines: [] })
      await add(persona('dev', 'Dev'))
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'dev')
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await status.asked
      // What is scheduled is read for the bot chosen, and said of it by the
      // name the list has for it.
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const view = page.locator('#setup')
      const offer = view.locator('form.routine')
      await offer.waitFor()
      expect(await view.locator('.lede').textContent()).toBe(`${iso('Dev')} does these on its own while this computer is awake and Agentda is running. What they find shows up in this chat.`)
      const early = 'The bot you chose has not loaded yet: wait a moment, or reload the page'
      await offer.getByRole('button', { name: 'Turn on' }).click()
      await offer.getByText(early).waitFor()
      expect(scheduled).toEqual([])

      const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup' && new URL(r.url()).searchParams.get('bot') === 'dev')
      status.go()
      await answered
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      await offer.getByRole('button', { name: 'Turn on' }).click()
      await view.locator('article.routine').waitFor()
      const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
      expect(scheduled).toEqual([{ method: 'POST', bot: 'dev', body: { time: '08:00', days: [1, 2, 3, 4, 5], tz: zone, enabled: true, shown: 'offer' } }])
      expect(await offer.getByText(early).isVisible()).toBe(false)
    })

    it('closes Scheduled when the bot it is open for is removed, and draws nothing that comes back for that bot', async () => {
      plans.set('dev', { state: 'on', canRead: true, routines: [briefRow()] })
      plans.set(BOT, { state: 'offer', canRead: true, routines: [] })
      await add(persona('dev', 'Dev'))
      await choose('dev')
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const view = page.locator('#setup')
      const brief = view.locator('article.routine')
      await brief.waitFor()
      const run = await hold((url) => url.pathname === '/api/setup/schedule/morning-brief/run')
      await brief.getByRole('button', { name: 'Run now' }).click()
      await run.asked
      remove('dev')
      await page.locator('#chat').waitFor()
      expect(await page.locator('#bot-label').textContent()).toBe('Assistant')
      const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/schedule/morning-brief/run')
      run.go()
      await answered
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await page.locator('#chat').isVisible(), scheduled]).toEqual([true, [{ method: 'run', bot: 'dev' }]])
      // Opened again, it is the assistant's.
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      await view.locator('form.routine').waitFor()
      expect(await brief.isVisible()).toBe(false)
    })

    it('says which routine failed when its note comes while the thread it goes in could not be read', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      const m = log('note', 'auth: The provider refused this API key.', { kind: 'error', error: 'auth', provider: 'openai-api', turn: randomUUID(), routine: { id: 'morning-brief', occurrence: new Date().toISOString(), readsOnly: true } }, 'dev')
      await expect.poll(async () => plain(await page.locator('#shout').textContent())).toMatch(new RegExp(`^Morning brief, scheduled for [^.]+\\. ${openai.label} refused the API key\\.`))
      // Read again for it, the thread has it, under its mark.
      await page.locator(`[data-id="${m.id}"]`).waitFor()
      expect(await page.locator(`[data-id="${m.id}"]`).evaluate((el) => el.previousElementSibling?.className)).toBe('routine-mark')
    })

    it('counts nothing as seen in a thread whose read failed on a reconnect, and says so where the thread goes', async () => {
      await add(persona('dev', 'Dev'))
      const tabs = await browser.newContext({ viewport: { width: 1280, height: 860 } })
      try {
        const here = watch(await tabs.newPage())
        const there = watch(await tabs.newPage())
        for (const p of [here, there]) {
          await p.goto(api.url())
          await p.locator('#input:focus').waitFor()
          await listed(p, ['dev'])
        }
        await here.locator('#bot-switch').click()
        await row('dev', here).click()
        await here.locator('#input:focus').waitFor()
        const seen = () => here.evaluate(() => JSON.parse(localStorage.getItem('agentda-seen') ?? '{}').dev ?? null)
        const before = await seen()
        await api.close()
        await here.locator('.bar .net').waitFor()
        const m = chatLog.add('dev', 'desktop:dev', 'bot', 'Said while away.')
        await here.route(
          (url) => url.pathname === '/api/chat/dev',
          (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
          { times: 1 },
        )
        api = new ControlApi(deps)
        expect(await api.listen(port)).toBe(port)
        await here.locator('#thread-failed').waitFor({ timeout: 25_000 })
        // Seen nowhere, it is new in the tab on the assistant.
        await expect.poll(() => there.locator('#elsewhere').textContent(), { timeout: 25_000 }).toBe(`New reply from ${iso('Dev')}.`)
        expect([await seen(), await here.getByText('Said while away.').count()]).toEqual([before, 0])
        await here.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
        await here.getByText('Said while away.').waitFor()
        await expect.poll(seen).toBe(m.id)
        await expect.poll(() => there.locator('#elsewhere').textContent()).toBe('')
      } finally {
        await tabs.close()
      }
    })

    it('counts nothing as seen in the thread in view while it is read again on a reconnect', async () => {
      await add(persona('dev', 'Dev'))
      const tabs = await browser.newContext({ viewport: { width: 1280, height: 860 } })
      try {
        const here = watch(await tabs.newPage())
        const there = watch(await tabs.newPage())
        for (const p of [here, there]) {
          await p.goto(api.url())
          await p.locator('#input:focus').waitFor()
          await listed(p, ['dev'])
        }
        await here.locator('#bot-switch').click()
        await row('dev', here).click()
        await here.locator('#input:focus').waitFor()
        const seen = () => here.evaluate(() => JSON.parse(localStorage.getItem('agentda-seen') ?? '{}').dev ?? null)
        const before = await seen()
        await api.close()
        await here.locator('.bar .net').waitFor()
        const m = chatLog.add('dev', 'desktop:dev', 'bot', 'Said while away.')
        const reading = await hold((url) => url.pathname === '/api/chat/dev', here)
        api = new ControlApi(deps)
        expect(await api.listen(port)).toBe(port)
        await reading.asked
        // Brought into sight meanwhile, the tab reads what each bot has.
        const listing = here.waitForResponse((r) => new URL(r.url()).pathname === '/api/chats')
        await here.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        await listing
        await expect.poll(() => there.locator('#elsewhere').textContent(), { timeout: 25_000 }).toBe(`New reply from ${iso('Dev')}.`)
        expect(await seen()).toBe(before)
        reading.go()
        await here.getByText('Said while away.').waitFor()
        await expect.poll(seen).toBe(m.id)
      } finally {
        await tabs.close()
      }
    })

    it('counts a reply drawn in a tab out of sight as new until that tab is in sight', async () => {
      await add(persona('dev', 'Dev'))
      const tabs = await browser.newContext({ viewport: { width: 1280, height: 860 } })
      try {
        const here = watch(await tabs.newPage())
        const there = watch(await tabs.newPage())
        // Behind another window, say, till the test brings it forward.
        await there.addInitScript(() => {
          const w = window as unknown as { away: boolean }
          w.away = true
          Object.defineProperty(document, 'visibilityState', { get: () => (w.away ? 'hidden' : 'visible') })
          Object.defineProperty(document, 'hidden', { get: () => w.away })
        })
        for (const p of [here, there]) {
          await p.goto(api.url())
          await p.locator('#input:focus').waitFor()
          await listed(p, ['dev'])
        }
        await there.locator('#bot-switch').click()
        await row('dev', there).click()
        await there.locator('#input:focus').waitFor()
        log('bot', 'Dev has news.', undefined, 'dev')
        await there.getByText('Dev has news.').waitFor()
        await expect.poll(() => here.locator('#elsewhere').textContent()).toBe(`New reply from ${iso('Dev')}.`)
        await there.evaluate(() => {
          ;(window as unknown as { away: boolean }).away = false
          document.dispatchEvent(new Event('visibilitychange'))
        })
        await expect.poll(() => here.locator('#elsewhere').textContent()).toBe('')
      } finally {
        await tabs.close()
      }
    })

    it('says a model was saved for the bot it was chosen for, though another is in view when the answer comes', async () => {
      await add(persona('dev', 'Dev'))
      await choose('dev')
      const using = await hold((url) => url.pathname === '/api/setup/use')
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      await local.getByRole('button', { name: 'Use this model' }).click()
      await using.asked
      await page.getByRole('button', { name: 'Back to chat' }).click()
      await choose(BOT)
      using.go()
      await expect.poll(() => local.locator('.said').textContent()).toBe(`Saved. ${iso('Dev')} uses gemma4:latest now.`)
      expect([bots.find((b) => b.id === 'dev')?.provider, state.provider]).toEqual(['ollama', 'openai-api'])
    })

    it('gives focus back to the button pressed when what it asked for failed', async () => {
      const { decided } = await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' })
      const card = page.locator('article.card', { hasText: 'anna@example.com' })
      await page.route((url) => url.pathname === '/api/approve', (route) => route.abort('connectionrefused'), { times: 1 })
      const approve = card.getByRole('button', { name: 'Approve' })
      await approve.focus()
      await page.keyboard.press('Enter')
      await card.locator('.error:not([hidden])').waitFor()
      await expect.poll(() => approve.evaluate((el) => el === document.activeElement)).toBe(true)
      await card.getByRole('button', { name: 'Deny' }).click()
      await expect(decided).resolves.toMatchObject({ decision: 'deny' })

      const refuse = () =>
        page.route((url) => url.pathname === '/api/setup/use', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'That model is not there any more.' }) }), { times: 1 })
      await refuse()
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      const use = local.getByRole('button', { name: 'Use this model' })
      await use.focus()
      await page.keyboard.press('Enter')
      await local.locator('.error:not([hidden])').waitFor()
      await expect.poll(() => use.evaluate((el) => el === document.activeElement)).toBe(true)

      // A key's Use, too.
      state.keys.set('anthropic-api', MODELS)
      api.emit('setup', { changed: 'anthropic-api' })
      try {
        const anthropic = page.locator('#setup .row').filter({ hasText: /^Anthropic/ })
        await anthropic.locator('.row-head').click()
        const useKey = anthropic.getByRole('button', { name: 'Use Anthropic' })
        await refuse()
        await useKey.focus()
        await page.keyboard.press('Enter')
        await anthropic.locator('.error:not([hidden])').waitFor()
        await expect.poll(() => useKey.evaluate((el) => el === document.activeElement)).toBe(true)
      } finally {
        state.keys.delete('anthropic-api')
      }

      // And the model chosen for the key in use, which goes back to the one it uses.
      const inUse = page.locator('#setup .row').filter({ hasText: /^OpenAI/ })
      await inUse.locator('.row-head').click()
      const model = inUse.getByLabel('Model')
      const was = await model.inputValue()
      await refuse()
      await model.focus()
      await model.selectOption(MODELS.find((m) => m !== was)!)
      await inUse.locator('.error:not([hidden])').waitFor()
      await expect.poll(() => model.evaluate((el) => el === document.activeElement)).toBe(true)
      expect(await model.inputValue()).toBe(was)
    })

    it('gives focus back to Show the other models, Use Claude, Check all now and Connect Google when what they asked for failed', async () => {
      // Claude Code on this computer and a Google client saved, which the stub
      // has neither of, and no models listed for the key in use.
      await page.route(
        (url) => url.pathname === '/api/setup',
        async (route) => {
          const res = await route.fetch()
          const s = await res.json()
          s.local.claude.installed = true
          s.services.google.client = true
          await route.fulfill({ response: res, json: s })
        },
      )
      const models = state.keys.get('openai-api')!
      state.keys.set('openai-api', [])
      api.emit('setup', { changed: 'openai-api' })
      const failed = async (path: string, button: Locator, at: Locator) => {
        await page.route((url) => url.pathname === path, (route) => route.abort('connectionrefused'), { times: 1 })
        await button.focus()
        await page.keyboard.press('Enter')
        await at.locator('.error:not([hidden])').waitFor()
        await expect.poll(() => button.evaluate((el) => el === document.activeElement)).toBe(true)
      }
      try {
        await page.getByRole('button', { name: 'Connections', exact: true }).click()
        const drawer = page.getByRole('dialog', { name: 'Connections' })
        const section = (name: string) => drawer.locator('section', { has: page.getByRole('heading', { name, exact: true }) })
        await failed('/api/setup/check', drawer.getByRole('button', { name: 'Check all now' }), section('Check'))
        await failed('/api/setup/google/connect', drawer.getByRole('button', { name: 'Connect Google' }), section('Google'))

        await drawer.getByRole('button', { name: 'Change model' }).click()
        const openai = page.locator('#setup .row').filter({ hasText: /^OpenAI/ })
        await openai.locator('.row-head').click()
        await failed('/api/setup/check', openai.getByRole('button', { name: 'Show the other models' }), openai)
        const claude = page.locator('#setup .row').filter({ hasText: /^Your Claude login/ })
        await claude.locator('.row-head').click()
        await failed('/api/setup/use', claude.getByRole('button', { name: 'Use Claude' }), claude)
      } finally {
        state.keys.set('openai-api', models)
      }
    })

    it('keeps the words after a bot’s name in a refusal in their order, though the name has a direction mark', async () => {
      const name = 'Dev\u202e'
      await add(persona('dev', name))
      await choose('dev')
      // Whether each letter of words sits right of the one before, as drawn.
      const ltr = (l: Locator, words: string) =>
        l.evaluate((el, words) => {
          const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
          for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
            const at = n.data.indexOf(words)
            if (at < 0) continue
            const xs = [...words].map((_, i) => {
              const r = document.createRange()
              r.setStart(n!, at + i)
              r.setEnd(n!, at + i + 1)
              return r.getBoundingClientRect().left
            })
            return xs.every((x, i) => i === 0 || x > xs[i - 1])
          }
          return null
        }, words)
      const error = await useLocal(name)
      await error.waitFor()
      expect([await error.textContent(), await error.locator('code').count(), await ltr(error, 'needs them')]).toEqual([toolless(name), 1, true])
      await page.getByRole('button', { name: 'Back to chat' }).click()

      // On the New bot form, as Setup refuses a name in use. Another bot's
      // name is isolated where it is a word, and not in another.
      await add(persona('an', 'an'))
      await page.route(
        (url) => url.pathname === '/api/setup/bot',
        (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: `you already have a bot called ${name}: pick another name`, kind: 'invalid', field: 'name' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      await form.getByLabel('Name', { exact: true }).fill('dev')
      await form.getByRole('button', { name: 'Create bot' }).click()
      const refusal = form.locator('.error:not([hidden])')
      await refusal.waitFor()
      expect([await refusal.textContent(), await ltr(refusal, 'pick another'), await refusal.locator('bdi').allTextContents()]).toEqual([
        `You already have a bot called ${name}: pick another name`,
        true,
        [name],
      ])
    })

    it('takes the question whether to remove a brief away with the bot it is about', async () => {
      plans.set('dev', { state: 'on', canRead: true, routines: [briefRow()] })
      await add(persona('dev', 'Dev'))
      await choose('dev')
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const brief = page.locator('#setup article.routine')
      await brief.getByRole('button', { name: 'Edit' }).click()
      await brief.getByRole('button', { name: 'Remove' }).click()
      const sheet = page.getByRole('dialog', { name: 'Remove the morning brief?' })
      await sheet.waitFor()
      remove('dev')
      await sheet.waitFor({ state: 'hidden' })
      await page.locator('#chat').waitFor()
      expect([await page.locator('#bot-label').textContent(), scheduled]).toEqual(['Assistant', []])
    })

    // GitHub's pack taken off the bot by hand since its brief was set up, say.
    it('offers nothing once the brief of a bot without GitHub’s tools is removed, and says what it would need', async () => {
      plans.set('plain', { state: 'paused', canRead: false, routines: [briefRow({ enabled: false, next: null })] })
      await add(Object.assign(persona('plain', 'Plain'), { packs: ['gmail'] }))
      await choose('plain')
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const view = page.locator('#setup')
      const brief = view.locator('article.routine')
      await brief.getByRole('button', { name: 'Edit' }).click()
      await brief.getByRole('button', { name: 'Remove' }).click()
      const sheet = page.getByRole('dialog', { name: 'Remove the morning brief?' })
      await sheet.getByRole('button', { name: 'Remove' }).click()
      await sheet.waitFor({ state: 'hidden' })
      expect([scheduled, await reads(view.locator('.routines'))]).toEqual([
        [{ method: 'DELETE', bot: 'plain' }],
        [`Nothing is scheduled for ${iso('Plain')}.`, 'The morning brief needs a bot that can use GitHub’s tools, such as your assistant.'],
      ])
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Scheduled')
    })

    it('opens Scheduled on the bot chosen while a send was under way, once the send is in', async () => {
      plans.set('dev', { state: 'offer', canRead: true, routines: [] })
      await add(persona('dev', 'Dev'))
      const sending = await hold((url) => url.pathname === '/api/send')
      await page.locator('#input').fill('Before Dev.')
      await page.locator('#input').press('Enter')
      await sending.asked
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const drawnDev = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      sending.go()
      await drawnDev
      const view = page.locator('#setup')
      const offer = view.locator('form.routine')
      await offer.waitFor()
      expect(await view.locator('.lede').textContent()).toBe(`${iso('Dev')} does these on its own while this computer is awake and Agentda is running. What they find shows up in this chat.`)
      await offer.getByRole('button', { name: 'Turn on' }).click()
      await view.locator('article.routine').waitFor()
      expect(scheduled).toEqual([{ method: 'POST', bot: 'dev', body: { time: '08:00', days: [1, 2, 3, 4, 5], tz: expect.any(String), enabled: true, shown: 'offer' } }])
    })

    it('fits Scheduled for a bot with a 40-letter name and no space in it to a 375 px phone', async () => {
      await add(persona('wide', 'W'.repeat(40)))
      const ctx = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
      try {
        await ctx.addInitScript(() => sessionStorage.setItem('agentda-bot', 'wide'))
        const small = watch(await ctx.newPage())
        await small.goto(api.url())
        await small.locator('#chat').waitFor()
        await small.getByRole('button', { name: 'Scheduled', exact: true }).click()
        const view = small.locator('#setup')
        await view.locator('.routines > :not([hidden])').first().waitFor()
        expect(await reads(view.locator('.routines'))).toEqual([`Nothing is scheduled for ${iso('W'.repeat(40))}.`, 'The morning brief needs a bot that can use GitHub’s tools, such as your assistant.'])
        expect(await overflow(small)).toBe(0)
      } finally {
        await ctx.close()
      }
    })

    it('shows what the newest list of the bots says, however late an older one comes in', async () => {
      await add(persona('dev', 'Dev'))
      const elsewhere = () => page.locator('#elsewhere').textContent()
      const { id } = await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' }, 'dev')
      await expect.poll(elsewhere).toBe(`${iso('Dev')} is waiting for you.`)
      // Read while the card waits, and let in after the read made once it was answered.
      let took!: () => void
      const taken = new Promise<void>((r) => (took = r))
      let go!: () => void
      const going = new Promise<void>((r) => (go = r))
      await page.route(
        (url) => url.pathname === '/api/chats',
        async (route) => {
          const stale = await route.fetch()
          took()
          await going
          await route.fulfill({ response: stale })
        },
        { times: 1 },
      )
      api.emit('bots', { changed: null })
      await taken
      queue.settle(id, { decision: 'deny', source: 'human-tap', by: 'desktop' })
      await expect.poll(elsewhere).toBe('')
      const late = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chats')
      go()
      await late
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await elsewhere(), await page.locator('#bot-dot').isVisible()]).toEqual(['', false])
    })

    it('reads the list of bots again when a turn starts or ends, not for every word it streams', async () => {
      // Counted once the page has read them as it loaded.
      await listed(page, [BOT])
      const reads: string[] = []
      page.on('request', (r) => {
        if (new URL(r.url()).pathname === '/api/chats') reads.push(r.url())
      })
      const t = startTurn()
      await expect.poll(() => reads.length).toBe(1)
      // Further apart than the page waits to read once for a burst of news.
      for (const word of ['One', ' two', ' three']) {
        t.act('text', { text: word })
        await page.evaluate(() => new Promise((r) => setTimeout(r, 200)))
      }
      expect(reads.length).toBe(1)
      t.end()
      await expect.poll(() => reads.length).toBe(2)
    })

    it('starts a new chat with the bot in view only, and says the others keep theirs', async () => {
      await add(persona('dev', 'Dev'))
      const kept = log('bot', 'The assistant’s own thread.')
      log('user', 'Review my pull request.', undefined, 'dev')
      log('bot', 'It looks good.', undefined, 'dev')
      const before = chatLog.list(BOT, CHAT)
      await choose('dev')
      await page.getByRole('button', { name: 'New chat' }).click()
      const sheet = page.getByRole('dialog', { name: `Start a new chat with ${iso('Dev')}?` })
      await sheet.waitFor()
      expect(await page.locator('#confirm-text').textContent()).toBe(
        `This clears the conversation here, and ${iso('Dev')} forgets it too, so outside content read in it no longer makes changes ask. Notes it saved to its memory stay. Your other bots’ conversations stay as they are.`,
      )
      await sheet.getByRole('button', { name: 'Start new chat' }).click()
      await sheet.waitFor({ state: 'hidden' })
      await page.locator('#empty').waitFor()
      expect(chatLog.list('dev', 'desktop:dev')).toEqual([])
      expect(chatLog.list(BOT, CHAT)).toEqual(before)
      // Dev was never measured the way the assistant was.
      expect(await page.locator('#empty-untested').textContent()).toBe(`${iso('Dev')} hasn’t been tested the way the assistant has: look over its answers.`)

      // Removed in the control panel while the question is open: the page goes
      // back to the assistant, and the answer is still for Dev's thread.
      log('bot', 'Anything else?', undefined, 'dev')
      await page.getByRole('button', { name: 'New chat' }).click()
      await sheet.waitFor()
      remove('dev')
      await expect.poll(() => page.locator('#bot-label').textContent()).toBe('Assistant')
      const cleared = page.waitForRequest((r) => r.method() === 'DELETE')
      await sheet.getByRole('button', { name: 'Start new chat' }).click()
      expect(new URL((await cleared).url()).pathname).toBe('/api/chat/dev')
      await sheet.getByText('No bot called dev', { exact: true }).waitFor()
      await sheet.getByRole('button', { name: 'Cancel' }).click()
      expect(chatLog.list(BOT, CHAT)).toEqual(before)
      expect(await page.locator(`[data-id="${kept.id}"]`).count()).toBe(1)

      // Removed after its thread was cleared and before the page heard back:
      // the assistant's thread, in view by then, stays.
      await add(persona('coach', 'Coach'))
      log('bot', 'Coach’s own thread.', undefined, 'coach')
      await choose('coach')
      let gone!: () => void
      const emptied = new Promise<void>((r) => (gone = r))
      let go!: () => void
      const going = new Promise<void>((r) => (go = r))
      await page.route(
        (url) => url.pathname === '/api/chat/coach',
        async (route) => {
          if (route.request().method() !== 'DELETE') return route.continue()
          const res = await route.fetch()
          gone()
          await going
          await route.fulfill({ response: res })
        },
      )
      await page.getByRole('button', { name: 'New chat' }).click()
      await page.getByRole('dialog', { name: `Start a new chat with ${iso('Coach')}?` }).getByRole('button', { name: 'Start new chat' }).click()
      await emptied
      remove('coach')
      await page.locator(`[data-id="${kept.id}"]`).waitFor()
      go()
      await page.locator('#confirm').waitFor({ state: 'hidden' })
      expect(chatLog.list('coach', 'desktop:coach')).toEqual([])
      expect(await page.locator(`[data-id="${kept.id}"]`).count()).toBe(1)

      // Chosen, and its status still on its way: the question and the box
      // name the bot they are for.
      await add(persona('aria', 'Aria'))
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria')
      await page.locator('#bot-switch').click()
      await row('aria').click()
      await status.asked
      expect(await page.locator('#input').getAttribute('placeholder')).toBe(`Message ${iso('Aria')}`)
      await page.getByRole('button', { name: 'New chat' }).click()
      expect(await page.locator('#confirm-title').textContent()).toBe(`Start a new chat with ${iso('Aria')}?`)
      await page.locator('#confirm-cancel').click()
      status.go()
      await page.locator('#input:focus').waitFor()
    })

    it('goes back to the default bot when the one in view is removed, and opens a bot that can’t answer at its chat', async () => {
      await add(persona('dev', 'Dev'))
      const kept = log('bot', 'The assistant’s own thread.')
      await choose('dev')
      remove('dev')
      await page.locator(`[data-id="${kept.id}"]`).waitFor()
      expect(await page.locator('#bot-label').textContent()).toBe('Assistant')
      await expect.poll(() => page.locator('#say').textContent()).toBe(`The bot you had open was removed. This is ${iso('Assistant')}.`)
      expect(await page.evaluate(() => sessionStorage.getItem('agentda-bot'))).toBe(BOT)
      // Removed while the tab was away: it opens on the default bot, quietly.
      await page.evaluate(() => sessionStorage.setItem('agentda-bot', 'dev'))
      await page.reload()
      await page.locator(`[data-id="${kept.id}"]`).waitFor()
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await page.locator('#say').textContent(), await page.evaluate(() => sessionStorage.getItem('agentda-bot'))]).toEqual(['', BOT])

      // With no Anthropic key Scout can't answer. Its thread can't be read the
      // first time: the person goes on to choose it a model, and the next read,
      // once the daemon is back, leaves them there.
      await add(persona('scout', 'Scout', 'anthropic-api'))
      await page.route(
        (url) => url.pathname === '/api/chat/scout',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('scout').click()
      await expect.poll(() => page.locator('#shout').textContent()).toBe('The thread could not be read.')
      await page.getByRole('button', { name: 'Choose a model' }).click()
      const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/scout', { timeout: 20_000 })
      await api.close()
      api = new ControlApi(deps)
      expect(await api.listen(port)).toBe(port)
      await read
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.locator('#setup').isVisible()).toBe(true)

      // On load it opens at its chat: the first run's two steps are the default bot's.
      await page.reload()
      await page.locator('#input:focus').waitFor()
      expect(await page.locator('#setup').isVisible()).toBe(false)
      expect(await page.locator('#banner-text').textContent()).toBe(`${iso('Scout')} cannot answer yet: there is no Anthropic key. Add one, or choose another model.`)
      expect(await page.locator('#empty-untested').textContent()).toBe(`${iso('Scout')} hasn’t been tested the way the assistant has: look over its answers.`)
      await page.getByRole('button', { name: 'Choose a model' }).click()
      expect(await page.locator('#setup-count').textContent()).toBe('')
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      await local.getByRole('button', { name: 'Use this model' }).click()
      await local.getByText(`Saved. ${iso('Scout')} uses gemma4:latest now.`).waitFor()
      // Scout moved, and the assistant stayed where it was.
      expect(bots.find((b) => b.id === 'scout')).toMatchObject({ provider: 'ollama', model: 'gemma4:latest' })
      expect(state).toMatchObject({ provider: 'openai-api', model: MODELS[1] })
      await local.locator('.row-head').click()
    })

    it('names every bot on a key it would remove, and says none of them can reach GitHub without it', async () => {
      await add(persona('dev', 'Dev'), persona('coach', 'Coach', 'anthropic-api'))
      state.keys.set('anthropic-api', MODELS)
      api.emit('setup', { changed: 'anthropic-api' })
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      const drawer = page.getByRole('dialog', { name: 'Connections' })
      // What the question says, answered with Cancel.
      const asked = async (button: string) => {
        await drawer.getByRole('button', { name: button, exact: true }).click()
        const text = await page.locator('#confirm-text').textContent()
        await page.locator('#confirm').getByRole('button', { name: 'Cancel' }).click()
        return text
      }
      expect(await asked(`Remove the ${openai.label} key`)).toBe(
        `Agentda forgets it. ${iso('Assistant')} and ${iso('Dev')} run on ${openai.label} now, so they cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      expect(await asked('Remove the Anthropic key')).toBe(
        `Agentda forgets it. ${iso('Coach')} runs on Anthropic now, so it cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      expect(await asked('Disconnect GitHub')).toBe('Agentda forgets the token, and none of your bots can reach GitHub. You can connect again with a token at any time.')
      state.google = 'anna@example.com'
      api.emit('setup', { changed: 'google' })
      await drawer.getByRole('button', { name: 'Disconnect Google', exact: true }).waitFor()
      expect(await asked('Disconnect Google')).toBe(
        'Agentda forgets the sign-in, and none of your bots can reach Gmail, Calendar or Drive. The client stays, so connecting again takes one click.',
      )
      state.google = undefined
      api.emit('setup', { changed: 'google' })
      await drawer.getByRole('button', { name: 'Disconnect Google', exact: true }).waitFor({ state: 'hidden' })

      // With the assistant alone, it is the one named.
      remove('dev')
      remove('coach')
      state.keys.delete('anthropic-api')
      await expect
        .poll(() => asked('Disconnect GitHub'))
        .toBe('Agentda forgets the token, and your assistant can no longer reach GitHub. You can connect again with a token at any time.')
      expect(await asked(`Remove the ${openai.label} key`)).toBe(
        `Agentda forgets it. Your assistant runs on ${openai.label} now, so it cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      await page.keyboard.press('Escape')

      // On a page that could not read the bots, the bot in view is named, from its status.
      const unread = watch(await browser.newPage())
      await unread.route((url) => url.pathname === '/api/chats', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }))
      await unread.goto(api.url())
      await unread.locator('#input:focus').waitFor()
      await unread.getByRole('button', { name: 'Connections', exact: true }).click()
      await unread.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: `Remove the ${openai.label} key`, exact: true }).click()
      expect(await unread.locator('#confirm-text').textContent()).toBe(
        `Agentda forgets it. Your assistant runs on ${openai.label} now, so it cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      await unread.close()

      // Chosen, and its status still on its way: the bot named is the one chosen.
      state.keys.set('anthropic-api', MODELS)
      await add(persona('mentor', 'Mentor', 'anthropic-api'))
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await drawer.getByRole('button', { name: 'Remove the Anthropic key', exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'mentor')
      await page.locator('#bot-switch').click()
      await row('mentor').click()
      await status.asked
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      expect(await asked('Remove the Anthropic key')).toBe(
        `Agentda forgets it. ${iso('Mentor')} runs on Anthropic now, so it cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      status.go()
      await page.locator('#input:focus').waitFor()

      // The default bot alone on a key is your assistant, whichever bot is in view.
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      expect(await asked(`Remove the ${openai.label} key`)).toBe(
        `Agentda forgets it. Your assistant runs on ${openai.label} now, so it cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      await page.keyboard.press('Escape')
      state.keys.delete('anthropic-api')
    })

    it('fits the picker and the new-bot form to a 375 px phone in the dark, the picker as a sheet from the bottom that keeps still when motion is reduced', async () => {
      await add(persona('dev', 'Dev'), persona('coach', 'Coach'))
      const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, colorScheme: 'dark' })
      const small = watch(await phone.newPage())
      await small.goto(api.url())
      await small.locator('#chat').waitFor()
      await listed(small, ['dev', 'coach'])
      // Each state a row can be in, against the sheet.
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' }, 'dev')
      log('bot', 'Your week is clear.', undefined, 'coach')
      await expect.poll(() => small.locator('#elsewhere').textContent()).toBe(`${iso('Dev')} is waiting for you. New reply from ${iso('Coach')}.`)
      const t = startTurn()
      // Short enough for the 44 px a finger needs, and no more.
      expect((await small.locator('header.bar').boundingBox())!.height).toBeLessThanOrEqual(80)

      await small.locator('#bot-switch').focus()
      await small.keyboard.press('Enter')
      const sheet = picker(small)
      await sheet.waitFor()
      await still(sheet)
      await expect.poll(() => sheet.locator('.pick').allTextContents()).toEqual(['Assistant, Working…', 'Coach, New', 'Dev, Waiting for you'])
      expect(await overflow(small)).toBe(0)
      expect(await tooSmall(small)).toEqual([])
      // Across the bottom of the window.
      const box = (await sheet.boundingBox())!
      expect([box.x, box.width, box.y + box.height].map(Math.round)).toEqual([0, 375, 740])
      // The ring shows on the row focus went to.
      expect(await small.evaluate(() => [document.activeElement?.textContent, document.activeElement?.matches(':focus-visible'), getComputedStyle(document.activeElement!).outlineStyle])).toEqual(['Assistant, Working…', true, 'solid'])
      expect(await lowContrast(small)).toEqual([])
      // In the dark the waiting blue is the lighter ink, which reads on the
      // dark ground: --blue is 3.1:1 there. Rows are 48 px for a finger, and
      // the rest of the page is under the veil.
      expect([
        await small.locator('#bot-dot').evaluate((el) => getComputedStyle(el).backgroundColor),
        await sheet.locator('.pick-state.wait').evaluate((el) => getComputedStyle(el).fontWeight),
        await sheet.locator('.pick').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height)),
        await sheet.evaluate((el) => getComputedStyle(el, '::backdrop').backgroundColor),
        await small.locator('#bot-switch').getAttribute('aria-haspopup'),
      ]).toEqual(['rgb(111, 155, 232)', '600', [48, 48, 48], 'rgba(0, 0, 0, 0.55)', 'dialog'])
      await small.keyboard.press('Escape')
      await sheet.waitFor({ state: 'hidden' })
      expect(await small.evaluate(() => document.activeElement?.id)).toBe('bot-switch')
      t.end()

      // The form, before and after a refusal. On touch, focus goes to its
      // heading, as openChat() does it, so no keyboard covers the form.
      await small.locator('#bot-switch').click()
      await picker(small).getByRole('button', { name: 'New bot' }).click()
      const heading = small.getByRole('heading', { name: 'New bot', level: 1 })
      await heading.waitFor()
      expect(await heading.evaluate((el) => el === document.activeElement)).toBe(true)
      const fits = async () => [await overflow(small), await tooSmall(small), await lowContrast(small)]
      expect(await fits()).toEqual([0, [], []])
      await small.getByLabel('Name', { exact: true }).fill('Assistant')
      await small.getByRole('button', { name: 'Create bot' }).click()
      await small.getByText('You already have a bot called Assistant: pick another name').waitFor()
      expect(await fits()).toEqual([0, [], []])
      expect(await small.locator('#setup .error:not([hidden])').getAttribute('role')).toBe('alert')
      await small.getByRole('button', { name: 'Cancel' }).click()
      await small.locator('#bot-switch').waitFor()

      // It slides up as it opens, and the switch's chevron turns. When motion
      // is reduced the sheet only fades, and the chevron flips.
      const moves = () =>
        small.evaluate(() => {
          const opened = document.getElementById('bots') as HTMLDialogElement
          document.getElementById('bot-switch')!.click()
          const props = [opened, document.querySelector('#bot-switch .chev')!].flatMap((el) => el.getAnimations().map((a) => (a as CSSTransition).transitionProperty))
          opened.close()
          return props
        })
      expect(await moves()).toContain('transform')
      await small.emulateMedia({ reducedMotion: 'reduce' })
      expect(await moves()).toEqual(['opacity'])
      await phone.close()
    })

    it('puts a bot’s name on the page as text wherever it goes, markup and all', async () => {
      const img = '<img src=x onerror="window.__pwned = 1">'
      const ops = '<i>Ops</i> & co'
      await add(persona('img', img), persona('ops', ops))
      const elsewhere = () => page.locator('#elsewhere').textContent()
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' }, 'img')
      await expect.poll(elsewhere).toBe(`${iso(img)} is waiting for you.`)
      log('bot', 'Done.', undefined, 'ops')
      await expect.poll(elsewhere).toBe(`${iso(img)} is waiting for you. New reply from ${iso(ops)}.`)
      await expect.poll(() => page.locator('#say').textContent()).toBe(`New reply from ${iso(ops)}.`)
      await page.locator('#bot-switch').click()
      expect([await row('img').textContent(), await row('ops').textContent()]).toEqual([`${img}, Waiting for you`, `${ops}, New`])
      await row('ops').click()
      await page.locator('#input:focus').waitFor()
      expect([await page.locator('#bot-label').textContent(), await page.locator('#input').getAttribute('placeholder')]).toEqual([ops, `Message ${iso(ops)}`])
      await page.getByRole('button', { name: 'New chat' }).click()
      expect([await page.locator('#confirm-title').textContent(), await page.locator('#confirm-text').textContent()]).toEqual([
        `Start a new chat with ${iso(ops)}?`,
        `This clears the conversation here, and ${iso(ops)} forgets it too, so outside content read in it no longer makes changes ask. Notes it saved to its memory stay. Your other bots’ conversations stay as they are.`,
      ])
      await page.locator('#confirm').getByRole('button', { name: 'Start new chat' }).click()
      await page.locator('#empty').waitFor()
      expect(await page.locator('#empty-untested').textContent()).toBe(`${iso(ops)} hasn’t been tested the way the assistant has: look over its answers.`)
      // Every bot on the key, with no comma before the "and".
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: `Remove the ${openai.label} key`, exact: true }).click()
      expect(await page.locator('#confirm-text').textContent()).toBe(
        `Agentda forgets it. ${iso('Assistant')}, ${iso(ops)} and ${iso(img)} run on ${openai.label} now, so they cannot answer until you add a key or choose another model. API keys are shown only once, so keep a copy if you want it back.`,
      )
      await page.locator('#confirm').getByRole('button', { name: 'Cancel' }).click()
      await page.keyboard.press('Escape')

      const bold = '<b>Bold</b>'
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      await page.locator('#setup').getByLabel('Name', { exact: true }).fill(bold)
      await page.locator('#setup').getByRole('button', { name: 'Create bot' }).click()
      await page.locator('#input:focus').waitFor()
      await expect.poll(() => page.locator('#say').textContent()).toBe(`Made ${iso(bold)}.`)
      expect(await page.locator('#bot-label').textContent()).toBe(bold)
      expect(await page.locator('img, i, b').count()).toBe(0)
      expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined()
    })

    it('keeps the words after a bot’s name in their order, whatever direction mark the name ends in', async () => {
      // Each letter of the words further right than the one before, as typed.
      const leftToRight = (l: Locator, words: string) =>
        l.evaluate((el, words) => {
          const text = [...el.childNodes].find((n): n is Text => n.nodeType === Node.TEXT_NODE && (n as Text).data.includes(words))!
          const at = text.data.indexOf(words)
          const xs = [...words].map((_, i) => {
            const r = document.createRange()
            r.setStart(text, at + i)
            r.setEnd(text, at + i + 1)
            return r.getBoundingClientRect().left
          })
          return xs.every((x, i) => i === 0 || x > xs[i - 1])
        }, words)
      // On Anthropic, with no key: the banner says why it can't answer.
      await add(persona('rlo', 'Dev\u202E', 'anthropic-api'))
      // A name alone, in a row or the header, is a paragraph of its own, and
      // the mark ends with it.
      const t = startTurn('rlo')
      await page.locator('#bot-switch').click()
      await expect.poll(() => row('rlo').textContent()).toBe('Dev\u202E, Working…')
      expect(await leftToRight(row('rlo').locator('.pick-state'), 'Working')).toBe(true)
      t.end()
      await row('rlo').click()
      await page.locator('#empty').waitFor()
      for (const [where, words] of [
        ['#banner-text', 'cannot'],
        ['#empty-text', 'looks'],
        ['#empty-untested', 'hasn’t'],
      ]) {
        expect(await leftToRight(page.locator(where), words), where).toBe(true)
      }
      await page.getByRole('button', { name: 'New chat' }).click()
      expect(await leftToRight(page.locator('#confirm-text'), 'forgets')).toBe(true)
      await page.locator('#confirm-cancel').click()
    })

    it('calls a bot with a blank name by its id, and only the default bot your assistant', async () => {
      await add(persona('quiet', '   '), persona('helper', 'Assistant'))
      await page.locator('#bot-switch').click()
      expect(await picker().locator('.pick').allTextContents()).toEqual(['Assistant', 'Assistant', 'quiet'])
      await row('quiet').click()
      await page.locator('#empty').waitFor()
      const named = () =>
        Promise.all([page.locator('#bot-label').textContent(), page.locator('#input').getAttribute('placeholder'), page.locator('#empty-untested').textContent()])
      expect(await named()).toEqual(['quiet', `Message ${iso('quiet')}`, `${iso('quiet')} hasn’t been tested the way the assistant has: look over its answers.`])
      await page.getByRole('button', { name: 'New chat' }).click()
      expect(await page.locator('#confirm-title').textContent()).toBe(`Start a new chat with ${iso('quiet')}?`)
      await page.locator('#confirm-cancel').click()
      await choose('helper')
      expect(await named()).toEqual(['Assistant', `Message ${iso('Assistant')}`, `${iso('Assistant')} hasn’t been tested the way the assistant has: look over its answers.`])
    })

    it('shows a refusal that repeats a bot’s name as it is, markdown and all', async () => {
      const md = '[Ops](https://example.com)'
      await add(persona('md', md))
      // On the form, as a name in use.
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      await form.getByLabel('Name', { exact: true }).fill(md)
      await form.getByRole('button', { name: 'Create bot' }).click()
      const refusal = form.locator('.error:not([hidden])')
      await refusal.waitFor()
      expect([await refusal.textContent(), await refusal.locator('a').count()]).toEqual([`You already have a bot called ${md}: pick another name`, 0])
      await form.getByRole('button', { name: 'Cancel' }).click()

      // In the model step, as the bot that needs tools.
      await choose('md')
      const error = await useLocal(md)
      await error.waitFor()
      // The rest of it as Setup wrote it, the command as code.
      expect([await error.textContent(), await error.locator('a').count(), await error.locator('code').count()]).toEqual([toolless(md), 0, 1])
    })

    it('shows a bot’s name in a refusal on the confirm sheet as it is, markdown and all', async () => {
      const md = '[Ops](https://example.com)'
      plans.set('md', { state: 'on', canRead: true, routines: [briefRow()] })
      await add(persona('md', md))
      await choose('md')
      await page.getByRole('button', { name: 'Scheduled', exact: true }).click()
      const brief = page.locator('#setup article.routine')
      await brief.getByRole('button', { name: 'Edit' }).click()
      await brief.getByRole('button', { name: 'Remove' }).click()
      const sheet = page.getByRole('dialog', { name: 'Remove the morning brief?' })
      await sheet.waitFor()
      // The brief turned into a routine of the bot.toml's own by hand, say.
      const custom = `Only the morning brief is set here. ${md}'s other routines are set in its bot.toml.`
      refusal = Object.assign(new Error(custom), { kind: 'custom' })
      await sheet.getByRole('button', { name: 'Remove' }).click()
      const error = page.locator('#confirm-error')
      await error.waitFor()
      expect([await error.textContent(), await error.locator('a').count(), await error.locator('bdi').allTextContents()]).toEqual([custom, 0, [md]])
    })

    it('keeps the command in a refusal as code when the bot’s name is part of it', async () => {
      await add(persona('gemma', 'gemma'))
      await choose('gemma')
      const error = await useLocal('gemma')
      await error.waitFor()
      expect([await error.textContent(), await error.locator('code').count()]).toEqual([toolless('gemma'), 1])
    })

    it('shows a refusal all as text when the bot’s name has a backtick, which could end the command’s code early', async () => {
      await add(persona('tick', 'gemma4`'))
      await choose('tick')
      const error = await useLocal('gemma4`')
      await error.waitFor()
      expect([await error.textContent(), await error.locator('code').count()]).toEqual([
        'Gemma4:latest cannot use tools, and gemma4` needs them to answer anything: pull one that can with `ollama pull gemma4`, then try again',
        0,
      ])
    })

    it('keeps the command in a refusal as code when the refusal doesn’t repeat the bot’s name, though the name has a backtick', async () => {
      await add(persona('tick', 'tick`'))
      await choose('tick')
      const error = await useLocal('tick`')
      await error.waitFor()
      await page.route(
        (url) => url.pathname === '/api/setup/use',
        (route) =>
          route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Ollama has no models yet: pull one with `ollama pull gemma4`, then try again' }) }),
        { times: 1 },
      )
      await page.locator('#setup .row').filter({ hasText: /^A model on this computer/ }).getByRole('button', { name: 'Use this model' }).click()
      await expect.poll(() => error.locator('code').count()).toBe(1)
      expect(await error.textContent()).toBe('Ollama has no models yet: pull one with ollama pull gemma4, then try again')
    })

    it('shows the name a refusal starts with as it is, though the refusal’s first letter is made a capital', async () => {
      await add(persona('star', 'ops *star*'))
      await choose('star')
      const error = await useLocal('ops *star*')
      await error.waitFor()
      await page.route(
        (url) => url.pathname === '/api/setup/use',
        (route) =>
          route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'ops *star* cannot run on ollama from here: pick one of openai-api, ollama' }) }),
        { times: 1 },
      )
      await page.locator('#setup .row').filter({ hasText: /^A model on this computer/ }).getByRole('button', { name: 'Use this model' }).click()
      await expect.poll(() => error.textContent()).toBe('Ops *star* cannot run on ollama from here: pick one of openai-api, ollama')
    })

    it('shows a refusal that repeats a bot’s name as it is when another bot was chosen before it came', async () => {
      const md = '[Ops](https://example.com)'
      await add(persona('md', md))
      await choose('md')
      let go!: () => void
      const error = await useLocal(md, new Promise<void>((r) => (go = r)))
      await page.getByRole('button', { name: 'Back to chat' }).click()
      await choose(BOT)
      go()
      // In the step, out of view now.
      await error.waitFor({ state: 'attached' })
      expect([await error.textContent(), await error.locator('a').count()]).toEqual([toolless(md), 0])
    })

    it('draws the markup in a refusal about the default bot, which calls it the assistant, whatever its name', async () => {
      // A bot.toml with name = "" loads with its name blank. The page reads it
      // once; the tests after this one get the name back.
      state.name = ''
      const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup')
      api.emit('setup', { changed: 'assistant' })
      await read
      state.name = 'Assistant'
      const error = await useLocal('the assistant')
      await error.waitFor()
      expect([await error.textContent(), await error.locator('code').count()]).toEqual([toolless('the assistant'), 1])
    })

    it('sends a change of model once every bot is removed, and shows what the daemon says to it', async () => {
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      // Every bot archived from the control panel: the status read on that
      // news describes none, and the step stays open.
      await page.route(
        (url) => url.pathname === '/api/setup',
        async (route) => {
          const res = await route.fetch()
          await route.fulfill({ response: res, json: { ...(await res.json()), assistant: null } })
        },
        { times: 1 },
      )
      api.emit('bots', { changed: BOT })
      await expect.poll(() => page.locator('#bot-model').textContent()).toBe('')
      await page.route(
        (url) => url.pathname === '/api/setup/use',
        (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'there is no bot called assistant any more: reload the page' }) }),
        { times: 1 },
      )
      await local.getByRole('button', { name: 'Use this model' }).click()
      const error = local.locator('.error:not([hidden])')
      await error.waitFor()
      expect(await error.textContent()).toBe('There is no bot called assistant any more: reload the page')
    })

    it('takes the last bot’s cards, turn, hint and unsent line off the page as a switch starts, and sizes the box to the words put back', async () => {
      await add(persona('dev', 'Dev'))
      const input = page.locator('#input')
      // On the assistant: a turn with a card in it, and three lines that could not be sent.
      const t = startTurn()
      t.act('tool', { name: 'mcp__gmail__message_send' })
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' })
      await page.locator('article.card').waitFor()
      await page.route('**/api/send', (route) => route.abort('connectionrefused'), { times: 1 })
      await input.fill('One\nTwo\nThree')
      await input.press('Enter')
      await page.locator('#unsent').waitFor()
      const box = () =>
        Promise.all([input.evaluate((el) => el.getBoundingClientRect().height), page.locator('#send').isDisabled(), input.getAttribute('aria-invalid'), page.locator('#unsent').isVisible()])
      const [tall] = await box()

      // While Dev's thread is on its way, nothing on the page is the assistant's.
      const dev = await hold((url) => url.pathname === '/api/chat/dev')
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await dev.asked
      expect([await page.locator('article.card').count(), await page.locator('.turn').count(), await page.locator('#hint').isVisible()]).toEqual([0, 0, false])
      const [short, ...rest] = await box()
      expect([short < tall, ...rest]).toEqual([true, true, null, false])
      dev.go()
      await page.locator('#input:focus').waitFor()
      // Back on the card that waits, with the words as they were.
      await page.locator('#bot-switch').click()
      await row(BOT).click()
      await page.locator('article.card h2:focus').waitFor()
      expect(await box()).toEqual([tall, false, null, false])
      t.end()
    })

    it('gives the box back the default bot’s words when the bot in view or the one just chosen is removed, and sends them there', async () => {
      await add(persona('dev', 'Dev'), persona('aria', 'Aria'))
      const input = page.locator('#input')
      const posted = () => page.waitForRequest((r) => new URL(r.url()).pathname === '/api/send').then((r) => r.postDataJSON())
      await input.fill('For the assistant.')
      await choose('dev')
      await input.fill('For Dev only.')
      remove('dev')
      await expect.poll(() => page.locator('#bot-label').textContent()).toBe('Assistant')
      expect(await input.inputValue()).toBe('For the assistant.')
      await expect.poll(() => page.locator('#say').textContent()).toBe(`The bot you had open was removed. This is ${iso('Assistant')}.`)
      let posting = posted()
      await input.press('Enter')
      expect(await posting).toMatchObject({ bot: BOT, text: 'For the assistant.' })
      await expect.poll(() => input.inputValue()).toBe('')

      // Chosen from a row the open picker still had: the bot in view was the
      // assistant all along, and its words come back.
      await input.fill('Still for the assistant.')
      await page.locator('#bot-switch').click()
      await picker().waitFor()
      remove('aria')
      await row('aria').click()
      await page.locator('#input:focus').waitFor()
      expect([await page.locator('#bot-label').textContent(), await input.inputValue()]).toEqual(['Assistant', 'Still for the assistant.'])
      await expect.poll(() => page.locator('#say').textContent()).toBe(`${iso('Aria')} was removed. This is ${iso('Assistant')}.`)
      posting = posted()
      await input.press('Enter')
      expect(await posting).toMatchObject({ bot: BOT, text: 'Still for the assistant.' })
    })

    it('closes a step or Connections opened for a bot that is then removed, so nothing chosen there lands on the default bot', async () => {
      await add(persona('scout', 'Scout', 'anthropic-api'), persona('coach', 'Coach'))
      await choose('scout')
      await page.getByRole('button', { name: 'Choose a model' }).click()
      await page.locator('#setup').getByRole('heading', { name: 'Choose a model' }).waitFor()
      remove('scout')
      await expect.poll(() => page.locator('#chat').isVisible()).toBe(true)
      expect([await page.locator('#setup').isVisible(), await page.locator('#bot-label').textContent()]).toEqual([false, 'Assistant'])

      await choose('coach')
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      const drawer = page.getByRole('dialog', { name: 'Connections' })
      await drawer.waitFor()
      remove('coach')
      await drawer.waitFor({ state: 'hidden' })
      expect(await page.locator('#bot-label').textContent()).toBe('Assistant')
      expect(state).toMatchObject({ provider: 'openai-api', model: MODELS[1] })
    })

    it('lands nothing of a send to a bot removed before it was answered on the default bot, sent or refused', async () => {
      await add(persona('dev', 'Dev'), persona('ops', 'Ops'))
      const input = page.locator('#input')
      await input.fill('For the assistant.')
      // Held till the bot is removed, then answered as given. Returned: whether
      // the words show in the default bot's thread, and the line under the box.
      async function sendRemoved(id: string, status: number, body: unknown) {
        let release!: () => void
        const released = new Promise<void>((r) => (release = r))
        await page.route('**/api/send', async (route) => {
          await released
          await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
        })
        await choose(id)
        await input.fill(`For ${id} alone.`)
        const sent = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/send')
        await input.press('Enter')
        await sent
        remove(id)
        await expect.poll(() => input.inputValue()).toBe('For the assistant.')
        release()
        // Answered once the box can send again.
        await page.locator('#send:enabled').waitFor()
        await page.unroute('**/api/send')
        return [await page.locator('#list .me', { hasText: `For ${id} alone.` }).count(), await page.locator('#unsent').isVisible()]
      }
      expect(await sendRemoved('dev', 200, {})).toEqual([0, false])
      expect(await sendRemoved('ops', 404, { error: 'there is no bot called ops any more: reload the page' })).toEqual([0, false])
    })

    it('keeps the New bot form open, with what was typed, when the bot in view is removed, and makes the bot from the default one it then describes', async () => {
      await add(persona('dev', 'Dev'))
      await choose('dev')
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      await form.getByLabel('Name', { exact: true }).fill('Half typed')
      const about = form.locator('.new-bot .about')
      expect(await about.textContent()).toContain(`, like ${iso('Dev')}.`)
      remove('dev')
      await expect.poll(() => page.locator('#say').textContent()).toBe(`The bot you had open was removed. This is ${iso('Assistant')}.`)
      await expect.poll(() => about.textContent()).toContain(', like your assistant.')
      expect([await form.isVisible(), await form.getByLabel('Name', { exact: true }).inputValue()]).toEqual([true, 'Half typed'])
      await form.getByRole('button', { name: 'Create bot' }).click()
      await expect.poll(() => page.locator('#bot-label').textContent()).toBe('Half typed')
      expect(bots.find((b) => b.id === 'half-typed')).toMatchObject({ name: 'Half typed', provider: 'openai-api', model: MODELS[1] })
    })

    it('shows nothing of the last bot’s status under the next one’s name, and changes neither until the next one’s is in', async () => {
      // With no Anthropic key, Scout's banner and model line say it can't answer.
      await add(persona('scout', 'Scout', 'anthropic-api'))
      await choose('scout')
      expect(await page.locator('#banner').isVisible()).toBe(true)
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === BOT)
      await page.locator('#bot-switch').click()
      await row(BOT).click()
      await status.asked
      expect([await page.locator('#bot-label').textContent(), await page.locator('#banner').isVisible(), await page.locator('#bot-model').textContent()]).toEqual(['Assistant', false, ''])

      // A step opened meanwhile from Connections is Scout's, and changes nothing.
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      await local.getByRole('button', { name: 'Use this model' }).click()
      await local.getByText('The bot you chose has not loaded yet: wait a moment, or reload the page', { exact: true }).waitFor()
      expect([state.provider, state.model, bots.find((b) => b.id === 'scout')?.provider]).toEqual(['openai-api', MODELS[1], 'anthropic-api'])

      // Once the assistant's status is in, the step is the assistant's, and stays open.
      const thread = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/chat/${BOT}`)
      status.go()
      await thread
      await expect.poll(() => page.locator('#setup .lede').textContent()).toMatch(/^Your assistant needs a model/)
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await page.locator('#setup').isVisible(), await page.locator('#bot-model').textContent()]).toEqual([true, `${MODELS[1]} · ${openai.label}`])
    })

    it('checks every key for a bot whose status could not be read, and shows that bot’s status the check brings back', async () => {
      // With no Anthropic key, Scout can't answer.
      await add(persona('scout', 'Scout', 'anthropic-api'))
      await page.route(
        (url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'scout',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The status could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('scout').click()
      await page.locator('#list .note.bad').waitFor()
      expect([await page.locator('#bot-label').textContent(), await page.locator('#bot-model').textContent()]).toEqual(['Scout', ''])
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      // Sent, not refused for want of the status: a status read again on its
      // own would bring the same line.
      const checked = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/setup/check' && r.method() === 'POST', { timeout: 5000 })
      const drawer = page.getByRole('dialog', { name: 'Connections' })
      await drawer.getByRole('button', { name: 'Check all now' }).click()
      await checked
      await expect.poll(() => page.locator('#bot-model').textContent()).toBe('Not set up yet')
      expect(await drawer.locator('.error:not([hidden])').count()).toBe(0)
    })

    it('reads a bot’s status again when a change is refused for want of it, so the change can be made a moment later', async () => {
      await add(persona('scout', 'Scout', 'anthropic-api'))
      await page.route(
        (url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'scout',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The status could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('scout').click()
      await page.locator('#list .note.bad').waitFor()
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      await local.getByRole('button', { name: 'Use this model' }).click()
      await local.getByText('The bot you chose has not loaded yet: wait a moment, or reload the page', { exact: true }).waitFor()
      await expect.poll(() => page.locator('#bot-model').textContent()).toBe('Not set up yet')
      await local.getByRole('button', { name: 'Use this model' }).click()
      await expect.poll(() => bots.find((b) => b.id === 'scout')?.provider).toBe('ollama')
    })

    it('keeps a key it could not save yet for want of the chosen bot’s status, without calling it wrong', async () => {
      await add(persona('scout', 'Scout', 'anthropic-api'))
      await page.route(
        (url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'scout',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The status could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('scout').click()
      await page.locator('#thread-failed').waitFor()
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const gemini = page.locator('#setup .row').filter({ hasText: /^Gemini/ })
      await gemini.locator('.row-head').click()
      const key = gemini.getByLabel('API key')
      await key.fill('gemini-test')
      await gemini.getByRole('button', { name: 'Check and save' }).click()
      await gemini.getByText('The bot you chose has not loaded yet: wait a moment, or reload the page', { exact: true }).waitFor()
      expect([await key.getAttribute('aria-invalid'), await key.inputValue()]).toEqual([null, 'gemini-test'])
    })

    it('keeps the New bot form open when a switch begun before it lands', async () => {
      await add(persona('aria', 'Aria'))
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria')
      await page.locator('#bot-switch').click()
      await row('aria').click()
      await status.asked
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      await form.getByRole('heading', { name: 'New bot', level: 1 }).waitFor()
      await form.getByLabel('Name', { exact: true }).fill('Half typed')
      const thread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/aria')
      status.go()
      await thread
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([await form.isVisible(), await page.locator('#chat').isVisible(), await form.getByLabel('Name', { exact: true }).inputValue()]).toEqual([true, false, 'Half typed'])
    })

    it('shows no empty state under a bot whose thread is not in yet, though the New bot form was opened and closed meanwhile', async () => {
      await add(persona('aria', 'Aria'))
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria')
      await page.locator('#bot-switch').click()
      await row('aria').click()
      await status.asked
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      await form.getByRole('heading', { name: 'New bot', level: 1 }).waitFor()
      await form.getByRole('button', { name: 'Cancel' }).click()
      await page.locator('#chat').waitFor()
      expect(await page.locator('#empty').isVisible()).toBe(false)
      status.go()
      await expect.poll(() => page.locator('#empty').isVisible()).toBe(true)
      expect(await page.locator('#empty-text').textContent()).toBe(`${iso('Aria')} looks things up on its own. Anything that sends, changes or deletes waits here for your approval.`)
    })

    it('shows no empty state under a bot made again with the name of one removed while in view, when its status could not be read', async () => {
      await add(persona('dev', 'Dev'))
      await choose('dev')
      // Gone, and the assistant's thread it went back to could not be read.
      await page.route(
        (url) => url.pathname === `/api/chat/${BOT}`,
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      remove('dev')
      await page.locator('#thread-failed').waitFor()
      // Made again in the control panel, and chosen from the list once the page has it.
      const again = page.waitForResponse(
        async (r) => new URL(r.url()).pathname === '/api/chats' && ((await r.json()) as { bots: { id: string }[] }).bots.some((b) => b.id === 'dev'),
      )
      await add(persona('dev', 'Dev'))
      await again
      await page.route(
        (url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The status could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await expect.poll(() => page.locator('#thread-failed').textContent()).toBe('The status could not be read.Try again')
      expect([await page.locator('#bot-label').textContent(), await page.locator('#empty').isVisible()]).toEqual(['Dev', false])
    })

    it('names a bot removed after it was chosen and before its thread came, though the New bot form was opened meanwhile', async () => {
      await add(persona('aria', 'Aria'))
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria')
      await page.locator('#bot-switch').click()
      await row('aria').click()
      await status.asked
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      await page.locator('#setup').getByRole('heading', { name: 'New bot', level: 1 }).waitFor()
      remove('aria')
      status.go()
      await expect.poll(() => page.locator('#say').textContent()).toBe(`${iso('Aria')} was removed. This is ${iso('Assistant')}.`)
    })

    it('lands in the box, not on a card of the default bot, when a bot whose row said it was waiting is gone once chosen', async () => {
      await add(persona('dev', 'Dev'))
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes for Dev', body: 'Attached.' }, 'dev')
      await ask('mcp__gmail__message_send', { to: 'ben@example.com', subject: 'Minutes for the assistant', body: 'Attached.' })
      await page.locator('article.card').waitFor()
      await page.locator('#bot-switch').click()
      await expect.poll(() => row('dev').textContent()).toBe('Dev, Waiting for you')
      remove('dev')
      await row('dev').click()
      await expect.poll(() => page.locator('#say').textContent()).toBe(`${iso('Dev')} was removed. This is ${iso('Assistant')}.`)
      await expect.poll(() => page.locator('#input:focus').count()).toBe(1)
    })

    it('says in the thread when a bot’s thread could not be read, once, and reads it again when asked to, when the daemon comes back or when that bot is chosen again', async () => {
      log('bot', 'Dev’s own thread.', undefined, 'dev')
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 3 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      const failed = page.locator('#list .note.bad')
      await failed.waitFor()
      expect([await page.locator('#bot-label').textContent(), await inOrder(page)]).toEqual(['Dev', ['The thread could not be read.Try again']])
      const first = await failed.elementHandle()
      await failed.getByRole('button', { name: 'Try again' }).click()
      // Failed again: said in a note in the first one's place, with focus on
      // the way to try once more.
      await expect.poll(() => first.evaluate((el) => el.isConnected)).toBe(false)
      expect([await failed.count(), await page.locator('#list .note.bad button:focus').count()]).toEqual([1, 1])

      // Read again on the reconnect, and failed the same way: the note stays as
      // it is, with focus on its button, and nothing more is read out. What
      // was is swapped for a mark, to see that nothing replaces it, once both
      // failures are read out: the page does that 60 ms after each, so a wait
      // of its own begun after both ends after them.
      const last = await failed.elementHandle()
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.locator('#shout').textContent()).toBe('The thread could not be read.')
      await page.locator('#shout').evaluate((el) => (el.textContent = 'Read out before.'))
      const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev', { timeout: 20_000 })
      await api.close()
      api = new ControlApi(deps)
      expect(await api.listen(port)).toBe(port)
      await read
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect([
        await last.evaluate((el) => el.isConnected),
        await failed.count(),
        await page.locator('#list .note.bad button:focus').count(),
        await page.locator('#shout').textContent(),
      ]).toEqual([true, 1, 1, 'Read out before.'])
      await choose('dev')
      expect(await inOrder(page)).toEqual(['reply: Dev’s own thread.'])
    })

    it('lands in the box when a thread whose note had focus is read on a reconnect', async () => {
      log('bot', 'Dev’s own thread.', undefined, 'dev')
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 2 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      const first = await page.locator('#thread-failed').elementHandle()
      await page.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
      // Failed again: the note in the first one's place has focus.
      await expect.poll(() => first.evaluate((el) => el.isConnected)).toBe(false)
      await page.locator('#thread-failed button:focus').waitFor()
      await api.close()
      api = new ControlApi(deps)
      expect(await api.listen(port)).toBe(port)
      await page.locator('#input:focus').waitFor({ timeout: 20_000 })
      expect(await inOrder(page)).toEqual(['reply: Dev’s own thread.'])
    })

    it('keeps a reply new while the thread it is in could not be read', async () => {
      await add(persona('dev', 'Dev'))
      log('bot', 'Not seen yet.', undefined, 'dev')
      const elsewhere = () => page.locator('#elsewhere').textContent()
      await expect.poll(elsewhere).toBe(`New reply from ${iso('Dev')}.`)
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      // Its row says so with Dev in view, and the switch once it is not.
      await page.locator('#bot-switch').click()
      await expect.poll(() => row('dev').textContent()).toBe('Dev, New')
      await page.keyboard.press('Escape')
      await choose(BOT)
      await expect.poll(elsewhere).toBe(`New reply from ${iso('Dev')}.`)
    })

    it('keeps words that could not be sent marked so when the thread of the bot in view is read again', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      await page.route('**/api/send', (route) => route.abort('connectionrefused'), { times: 1 })
      const input = page.locator('#input')
      await input.fill('Still here.')
      await input.press('Enter')
      await page.locator('#unsent').waitFor()
      await page.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
      await page.locator('#input:focus').waitFor()
      expect([await page.locator('#unsent').isVisible(), await input.inputValue(), await input.getAttribute('aria-invalid')]).toEqual([true, 'Still here.', 'true'])
    })

    it('keeps the banner and model line of the bot in view when its thread is read again and its status can’t be', async () => {
      // With no Anthropic key, Scout's banner and model line say it can't answer.
      await add(persona('scout', 'Scout', 'anthropic-api'))
      await page.route(
        (url) => url.pathname === '/api/chat/scout',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('scout').click()
      await page.locator('#thread-failed').waitFor()
      const header = () => Promise.all([page.locator('#banner').isVisible(), page.locator('#bot-model').textContent()])
      expect(await header()).toEqual([true, 'Not set up yet'])
      await page.route(
        (url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'scout',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The status could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
      await expect.poll(() => page.locator('#thread-failed').textContent()).toBe('The status could not be read.Try again')
      expect(await header()).toEqual([true, 'Not set up yet'])
    })

    it('draws nothing said meanwhile under the note of a thread that could not be read, reads a reply out as it comes, and reads the thread again for it', async () => {
      await add(persona('dev', 'Dev'))
      const again = await hold((url) => url.pathname === '/api/chat/dev')
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      const t = startTurn('dev')
      t.act('text', { text: 'Typing meanwhile.' })
      log('bot', 'Said meanwhile.', undefined, 'dev')
      // Asked for once the message is heard, so after the turn's steps too.
      await again.asked
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again'])
      await expect.poll(() => page.locator('#say').textContent()).toBe(`${iso('Dev')} said: Said meanwhile.`)
      t.end()
      again.go()
      await expect.poll(() => inOrder(page)).toEqual(['reply: Said meanwhile.'])
    })

    it('reads out a warning or a failure that comes in a thread that could not be read, as drawing it would', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 3 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      // Each has the thread read again, which fails the same way and says nothing more.
      for (const [text, meta] of [
        ['(no reply)', { kind: 'warning' }],
        ['error: The model could not be reached.', { kind: 'error', error: 'other' }],
      ] as const) {
        const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
        log('note', text, meta, 'dev')
        await reread
      }
      await expect.poll(() => Promise.all([page.locator('#say').textContent(), page.locator('#shout').textContent()])).toEqual([
        'No reply came back. Try again, or ask in other words.',
        'The model could not be reached.',
      ])
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again'])
    })

    it('shows words sent while a thread could not be read under its note, so they aren’t sent again, and once in the thread when it is read', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 2 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      // Read again once the words are logged, and failed the same way.
      const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      const input = page.locator('#input')
      await input.fill('Still here.')
      await input.press('Enter')
      await reread
      await expect.poll(() => input.inputValue()).toBe('')
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again', 'you: Still here.'])
      await page.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
      await expect.poll(() => inOrder(page)).toEqual(['you: Still here.'])
    })

    it('keeps words sent and a card raised under the note of a thread that could not be read when trying again fails too', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 3 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      const input = page.locator('#input')
      await input.fill('Still here.')
      await input.press('Enter')
      await reread
      await expect.poll(() => input.inputValue()).toBe('')
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' }, 'dev')
      await page.locator('article.card').waitFor()
      const last = await page.locator('#thread-failed').elementHandle()
      await page.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
      // Failed again, and said so again: a new note in the last one's place.
      await expect.poll(() => last.evaluate((el) => el.isConnected)).toBe(false)
      expect([await inOrder(page), await page.locator('#thread-failed button:focus').count()]).toEqual([
        ['The thread could not be read.Try again', 'you: Still here.', 'Send email · Gmail'],
        1,
      ])
    })

    it('takes words sent under the note of a thread that could not be read away with the rest when that thread is cleared', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 3 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      const input = page.locator('#input')
      await input.fill('Still here.')
      await input.press('Enter')
      await reread
      await expect.poll(() => input.inputValue()).toBe('')
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again', 'you: Still here.'])
      // Cleared from another tab: read again, and failed the same way.
      const cleared = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      api.emit('chat-cleared', { bot: 'dev', cleared: chatLog.clear('dev', 'desktop:dev') })
      await cleared
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again'])
    })

    it('gives words back to the box when they can’t be sent though their thread was cleared meanwhile, read or not', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 2 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      const input = page.locator('#input')
      // Cleared from another tab while the send is on its way, which is then
      // refused. Its route stays till then: with none left, as once the
      // thread's is used up, Playwright would let the send through.
      async function sendCleared(seen: () => Promise<unknown>) {
        let refuse!: () => void
        const refused = new Promise<void>((r) => (refuse = r))
        await page.route('**/api/send', async (route) => {
          await refused
          await route.abort('connectionrefused')
        })
        const sent = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/send')
        await input.fill('Still here.')
        await input.press('Enter')
        await sent
        const cleared = seen()
        api.emit('chat-cleared', { bot: 'dev', cleared: chatLog.clear('dev', 'desktop:dev') })
        await cleared
        refuse()
        await expect.poll(() => Promise.all([input.inputValue(), page.locator('#unsent').isVisible()])).toEqual(['Still here.', true])
        await page.unroute('**/api/send')
      }
      // Under the note, cleared means read again, which fails the same way.
      await sendCleared(() => page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev'))
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again'])
      await page.locator('#thread-failed').getByRole('button', { name: 'Try again' }).click()
      await page.locator('#input:focus').waitFor()
      log('bot', 'Said before.', undefined, 'dev')
      const before = page.locator('#list .reply', { hasText: 'Said before.' })
      await before.waitFor()
      await sendCleared(() => expect.poll(() => before.count()).toBe(0))
    })

    it('shows no words under the note of a thread that could not be read when they were logged and the thread cleared before their send was answered', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 3 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      // Logged, so read again, while the answer is held.
      let answer!: () => void
      const answering = new Promise<void>((r) => (answer = r))
      await page.route('**/api/send', async (route) => {
        const response = await route.fetch()
        await answering
        await route.fulfill({ response })
      })
      const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      const input = page.locator('#input')
      await input.fill('Still here.')
      await input.press('Enter')
      await reread
      const cleared = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      api.emit('chat-cleared', { bot: 'dev', cleared: chatLog.clear('dev', 'desktop:dev') })
      await cleared
      answer()
      await expect.poll(() => input.inputValue()).toBe('')
      expect(await inOrder(page)).toEqual(['The thread could not be read.Try again'])
      await page.unroute('**/api/send')
    })

    it('takes words as sent once they are logged in a thread that could not be read, though the answer to their send is lost', async () => {
      await add(persona('dev', 'Dev'))
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 2 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      // Logged, so read again, and the answer lost with the connection.
      let lose!: () => void
      const losing = new Promise<void>((r) => (lose = r))
      await page.route('**/api/send', async (route) => {
        await route.fetch()
        await losing
        await route.abort('connectionreset')
      })
      const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      const input = page.locator('#input')
      await input.fill('Still here.')
      await input.press('Enter')
      await reread
      lose()
      await expect.poll(() => input.inputValue()).toBe('')
      expect([await page.locator('#unsent').isVisible(), await inOrder(page)]).toEqual([false, ['The thread could not be read.Try again', 'you: Still here.']])
      await page.unroute('**/api/send')
    })

    it('reads the thread again when a new chat is started with a bot whose thread could not be read, rather than lose the way to try again', async () => {
      await add(persona('dev', 'Dev'))
      log('bot', 'Dev’s own thread.', undefined, 'dev')
      await page.route(
        (url) => url.pathname === '/api/chat/dev',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await page.locator('#thread-failed').waitFor()
      await page.getByRole('button', { name: 'New chat' }).click()
      const sheet = page.getByRole('dialog', { name: `Start a new chat with ${iso('Dev')}?` })
      await sheet.getByRole('button', { name: 'Start new chat' }).click()
      await sheet.waitFor({ state: 'hidden' })
      await expect.poll(() => page.locator('#empty').isVisible()).toBe(true)
      expect([await page.locator('#thread-failed').count(), chatLog.list('dev', 'desktop:dev')]).toEqual([0, []])
    })

    it('says so when the thread of a bot chosen back mid-switch could not be read, and reads it when that bot is chosen again', async () => {
      await add(persona('dev', 'Dev'))
      const status = await hold((url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'dev')
      await page.locator('#bot-switch').click()
      await row('dev').click()
      await status.asked
      await page.route(
        (url) => url.pathname === `/api/chat/${BOT}`,
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      const thread = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/chat/${BOT}`)
      await page.locator('#bot-switch').click()
      await row(BOT).click()
      status.go()
      await thread
      // The note is this one: the assistant's thread may hold failed turns of its own.
      await expect.poll(() => page.locator('#thread-failed').count()).toBe(1)
      expect([await page.locator('#bot-label').textContent(), await page.locator('#empty').isVisible()]).toEqual(['Assistant', false])
      await choose(BOT)
      expect(await page.locator('#thread-failed').count()).toBe(0)
    })

    it('opens the chat of a bot just made when its thread could not be read, where the note says so', async () => {
      await page.route(
        (url) => url.pathname === '/api/chat/scribe',
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await picker().getByRole('button', { name: 'New bot' }).click()
      const form = page.locator('#setup')
      await form.getByLabel('Name', { exact: true }).fill('Scribe')
      const thread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/scribe')
      await form.getByRole('button', { name: 'Create bot' }).click()
      await thread
      await expect.poll(() => page.locator('#list .note.bad').isVisible()).toBe(true)
      expect([await form.isVisible(), await page.locator('#bot-label').textContent()]).toEqual([false, 'Scribe'])
    })

    it('lands a switch begun while the last one was still being read, even when that read fails', async () => {
      await add(persona('dev', 'Dev'), persona('aria', 'Aria'))
      await ask('mcp__gmail__message_send', { to: 'anna@example.com', subject: 'Minutes', body: 'Attached.' }, 'dev')
      await expect.poll(() => page.locator('#elsewhere').textContent()).toBe(`${iso('Dev')} is waiting for you.`)
      // Aria's status is refused, but only once Dev has been chosen.
      let asking!: () => void
      const asked = new Promise<void>((r) => (asking = r))
      let go!: () => void
      const going = new Promise<void>((r) => (go = r))
      await page.route(
        (url) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'aria',
        async (route) => {
          asking()
          await going
          await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The status could not be read.' }) })
        },
        { times: 1 },
      )
      await page.locator('#bot-switch').click()
      await row('aria').click()
      await asked
      await page.locator('#bot-switch').click()
      await row('dev').click()
      const thread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/chat/dev')
      go()
      await thread
      // On Dev's card, as its row said, with nothing of Aria's failure in Dev's thread.
      await expect.poll(() => page.locator('article.card h2:focus').count()).toBe(1)
      expect([await page.locator('#bot-label').textContent(), await page.locator('#list .note.bad').count()]).toEqual(['Dev', 0])
    })

    it('takes a removed bot’s thread off the page at once, even when the default bot’s can’t be read', async () => {
      log('bot', 'Dev’s own thread.', undefined, 'dev')
      await add(persona('dev', 'Dev'))
      await choose('dev')
      await page.route(
        (url) => url.pathname === `/api/chat/${BOT}`,
        (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The thread could not be read.' }) }),
        { times: 1 },
      )
      remove('dev')
      await page.locator('#list .note.bad').waitFor()
      expect([await page.locator('#bot-label').textContent(), await inOrder(page)]).toEqual(['Assistant', ['The thread could not be read.Try again']])
    })

    it('counts a reply another tab of this browser has on screen as read here too', async () => {
      await add(persona('dev', 'Dev'))
      const tabs = await browser.newContext({ viewport: { width: 1280, height: 860 } })
      const here = watch(await tabs.newPage())
      const there = watch(await tabs.newPage())
      // There, a read of the list with the reply in it waits until this tab
      // has painted the reply as new.
      let reply: { id: number } | undefined
      let go!: () => void
      const going = new Promise<void>((r) => (go = r))
      await there.route(
        (url) => url.pathname === '/api/chats',
        async (route) => {
          const response = await route.fetch()
          const { bots } = (await response.json()) as { bots: { id: string; last: number | null }[] }
          if (reply && (bots.find((b) => b.id === 'dev')?.last ?? 0) >= reply.id) await going
          await route.fulfill({ response })
        },
      )
      for (const p of [here, there]) {
        await p.goto(api.url())
        await p.locator('#input:focus').waitFor()
        await listed(p, ['dev'])
      }
      await there.locator('#bot-switch').click()
      await row('dev', there).click()
      await there.locator('#input:focus').waitFor()
      reply = log('bot', 'Read over there.', undefined, 'dev')
      await there.getByText('Read over there.').waitFor()
      await expect.poll(() => here.locator('#elsewhere').textContent()).toBe(`New reply from ${iso('Dev')}.`)
      go()
      await expect.poll(() => here.locator('#elsewhere').textContent()).toBe('')
      expect(await here.locator('#bot-dot').isVisible()).toBe(false)
      await tabs.close()
    })

    it('fills in a picker opened before the list of bots came in, and reads the list again whenever it opens', async () => {
      await add(persona('dev', 'Dev'))
      let go!: () => void
      const going = new Promise<void>((r) => (go = r))
      await page.route(
        (url) => url.pathname === '/api/chats',
        async (route) => {
          await going
          await route.continue()
        },
      )
      await page.reload()
      await page.locator('#input:focus').waitFor()
      await page.locator('#bot-switch').click()
      expect(await picker().locator('.pick').allTextContents()).toEqual(['Assistant'])
      go()
      await expect.poll(() => picker().locator('.pick').allTextContents()).toEqual(['Assistant', 'Dev'])
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-id'))).toBe(BOT)
      await page.keyboard.press('Escape')

      // Said with no event this page heard, as when it was reconnecting.
      chatLog.add('dev', 'desktop:dev', 'bot', 'Said quietly.')
      await page.locator('#bot-switch').click()
      await expect.poll(() => row('dev').textContent()).toBe('Dev, New')
      await page.keyboard.press('Escape')
    })

    it('closes the picker on a click beside it, with focus back on the switch, and keeps Tab inside it both ways', async () => {
      await add(persona('dev', 'Dev'))
      await page.locator('#bot-switch').click()
      await picker().waitFor()
      await picker().getByRole('link', { name: 'Rename or remove bots in the full control panel', exact: true }).focus()
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-id'))).toBe(BOT)
      await page.keyboard.press('Shift+Tab')
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('bots-panel')
      await page.mouse.click(1250, 840)
      await picker().waitFor({ state: 'hidden' })
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('bot-switch')
    })

    it('shows the whole of a name wider than the line under it', async () => {
      // With no Anthropic key, that line is "Not set up yet".
      await add(persona('research', 'Research Assistant', 'anthropic-api'))
      await choose('research')
      expect(await page.locator('#bot-model').textContent()).toBe('Not set up yet')
      expect(await page.locator('#bot-label').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    })

    it('wraps a long name of one word on a phone wherever the page says it: the empty state, the banner, New chat’s question, the New bot form, the model step and Connections', async () => {
      // As long as the form lets a name be, on Anthropic with no key, so the
      // banner shows. A local model that can't use tools has the model step
      // say why, with the name.
      await add(persona('long', 'W'.repeat(40), 'anthropic-api'))
      state.tools = ['llama3.1:8b']
      const phone = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })
      const small = watch(await phone.newPage())
      await small.goto(api.url())
      await small.locator('#chat').waitFor()
      await listed(small, ['long'])
      await small.locator('#bot-switch').click()
      await row('long', small).click()
      await small.locator('#empty-untested').waitFor()
      expect([await small.locator('#banner').isVisible(), await overflow(small)]).toEqual([true, 0])
      await small.getByRole('button', { name: 'New chat' }).click()
      const sheet = small.locator('#confirm')
      await sheet.waitFor()
      expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
      await small.locator('#confirm-cancel').click()
      await small.locator('#bot-switch').click()
      await picker(small).getByRole('button', { name: 'New bot' }).click()
      await small.getByRole('heading', { name: 'New bot', level: 1 }).waitFor()
      expect(await overflow(small)).toBe(0)
      await small.getByRole('button', { name: 'Cancel' }).click()
      await small.locator('#banner-fix').click()
      await small.getByRole('heading', { name: 'Choose a model', level: 1 }).waitFor()
      const local = small.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      // The rows are clipped, so a line too long for one is cut, not scrolled to.
      const why = local.locator('.about', { hasText: 'use tools' })
      await why.waitFor()
      expect([await overflow(small), await why.evaluate((el) => el.scrollWidth - el.clientWidth)]).toEqual([0, 0])
      await small.getByRole('button', { name: 'Back to chat' }).click()
      await small.locator('#open-connections').click()
      await still(small.getByRole('dialog', { name: 'Connections' }))
      expect(await small.locator('#connections-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
      state.tools = undefined
      await phone.close()
    })

    it('lets the end of a long list of bots be scrolled into a short window, a phone on its side', async () => {
      await add(persona('aria', 'Aria'), persona('coach', 'Coach'), persona('dev', 'Dev'), persona('lark', 'Lark'))
      const side = await browser.newContext({ viewport: { width: 740, height: 375 }, isMobile: true, hasTouch: true })
      const turned = watch(await side.newPage())
      await turned.goto(api.url())
      await turned.locator('#chat').waitFor()
      await listed(turned, ['aria', 'coach', 'dev', 'lark'])
      await turned.locator('#bot-switch').click()
      const list = picker(turned)
      await list.waitFor()
      await still(list)
      expect(await list.locator('.pick').count()).toBe(5)
      // It scrolls inside the dialog, never the dialog itself, so a click on
      // the dialog, a scroll bar's too, is only ever the backdrop.
      const [scrolled, itself, end] = await list.evaluate((el) => {
        const inner = el.querySelector('.picks-in')!
        inner.scrollTop = inner.scrollHeight
        return [inner.scrollTop, el.scrollHeight - el.clientHeight, document.getElementById('bots-panel')!.getBoundingClientRect().bottom]
      })
      expect([scrolled > 0, itself]).toEqual([true, 0])
      expect(end).toBeLessThanOrEqual(375)
      await side.close()
    })

    it('keeps the newer of two reads of a bot’s status when the older one comes back last', async () => {
      await add(persona('dev', 'Dev'))
      await choose('dev')
      // The first read is answered as things were when it was asked, but only
      // once the second is in.
      let asking!: () => void
      const asked = new Promise<void>((r) => (asking = r))
      let go!: () => void
      const going = new Promise<void>((r) => (go = r))
      const devs = (url: URL) => url.pathname === '/api/setup' && url.searchParams.get('bot') === 'dev'
      await page.route(
        devs,
        async (route) => {
          const response = await route.fetch()
          asking()
          await going
          await route.fulfill({ response })
        },
        { times: 1 },
      )
      api.emit('setup', { changed: 'check' })
      await asked
      await setup.use('openai-api', MODELS[0], 'dev')
      const newer = `${MODELS[0]} · ${openai.label}`
      await expect.poll(() => page.locator('#bot-model').textContent()).toBe(newer)
      const older = page.waitForEvent('requestfinished', (r) => devs(new URL(r.url())))
      go()
      await older
      await page.evaluate(() => new Promise((r) => setTimeout(r, 100)))
      expect(await page.locator('#bot-model').textContent()).toBe(newer)
    })

    it('refuses a model chosen for a bot removed meanwhile, and moves no other bot onto it', async () => {
      await add(persona('dev', 'Dev'))
      await choose('dev')
      const assistant = [state.provider, state.model]
      // Removed in the panel, with no word of it to this page yet.
      bots.splice(bots.findIndex((b) => b.id === 'dev'), 1)
      await page.getByRole('button', { name: 'Connections', exact: true }).click()
      await page.getByRole('dialog', { name: 'Connections' }).getByRole('button', { name: 'Change model' }).click()
      const local = page.locator('#setup .row').filter({ hasText: /^A model on this computer/ })
      await local.locator('.row-head').click()
      const answer = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/setup/use')
      await local.getByRole('button', { name: 'Use this model' }).click()
      expect((await answer).status()).toBe(400)
      await local.getByText('There is no bot called dev any more: reload the page', { exact: true }).waitFor()
      expect([state.provider, state.model]).toEqual(assistant)
    })
  })

  it('shows the open-the-link screen when the token stops working mid-session', async () => {
    await api.close()
    api = new ControlApi({ ...deps, token: randomBytes(24).toString('hex') })
    expect(await api.listen(port)).toBe(port)
    await page.getByRole('heading', { name: 'This link no longer works' }).waitFor({ timeout: 20_000 })
    expect(await page.evaluate(() => sessionStorage.getItem('agentda-token'))).toBeNull()
  })

  // Last, so it covers everything the tests above made the pages do.
  it('kept the token out of the console, loaded nothing from elsewhere, and broke no policy', async () => {
    expect(said.filter((s) => s.includes(token))).toEqual([])
    expect(elsewhere).toEqual([])
    expect(refused).toEqual([])
    expect(errors).toEqual([])
  })
})

// Not live: the file alone, so it runs with the unit tests.
describe('the chat page file', () => {
  it('has no <script or <style in its own text, where the server would write a nonce', () => {
    const html = readFileSync(fileURLToPath(new URL('../../desktop/ui/chat.html', import.meta.url)), 'utf8')
    // The server's own pattern, from api.ts: only the page's two tags may match.
    expect(html.match(/<(script|style)(?=[\s>])/gi)).toEqual(['<style', '<script'])
    expect(html.match(/<\/(script|style)/gi)).toEqual(['</style', '</script'])
  })

  it('writes direction marks as escapes, in the pages and here, since one written as itself shows the code after it out of order', () => {
    for (const file of ['../../desktop/ui/chat.html', '../../desktop/ui/index.html', 'chat-ui-live.test.ts', 'ui-live.test.ts']) {
      const text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
      expect(text.match(/[\u202A-\u202E\u2066-\u2069]/g), file).toBeNull()
    }
  })
})
