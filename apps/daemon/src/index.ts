import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ApprovalQueue,
  type ApprovalRequest,
  archivePersona,
  BRIEF_READS,
  ChatLog,
  type ChatMessage,
  createPersona,
  HookServer,
  DirWatch,
  installPersona,
  type LiveChecklist,
  loadPacks,
  type Pack,
  type ProviderAdapter,
  RateLimiter,
  SecretStore,
  TriggerSecrets,
  verifyWebhook,
  watchPrompt,
  webhookPrompt,
  loadPersonas,
  loadRoutine,
  missingEnv,
  openDb,
  Owners,
  type Persona,
  type PersonaPatch,
  refuseReplayOnCodex,
  type Resolution,
  routineName,
  type RoutineOutcome,
  Scheduler,
  SessionStore,
  setPersonaMode,
  TokenStore,
  transcribe,
  tryHandoff,
  type TurnResult,
  TurnRunner,
  updatePersona,
  voiceConfigFromEnv,
  withPacks,
} from '@agentda/core'
import { ClaudeAdapter } from '@agentda/provider-claude'
import { CodexAdapter } from '@agentda/provider-codex'
import { ApiAdapter, ollamaAdapter } from '@agentda/provider-api'
import { ReplayAdapter } from '@agentda/watch'
import { CONNECTORS, connectorPacks, untrustedTools } from '@agentda/mcp-connectors'
import { ControlApi, type RoutineMeta } from './api'
import { briefing } from './briefing'
import { createDiscordBridge } from './discord'
import { createSlackBridge } from './slack'
import { Recordings } from './recording'
import { RoomHub } from './rooms'
import { handsOffFrom, planDispatch, Serial, type Speaker, Speakers } from './routing'
import { canRead, NOTHING_TO_READ, Schedule } from './schedule'
import { ownServers } from './servers'
import { Setup } from './setup'
import { createBridge } from './telegram'

const home = process.env.AGENTDA_HOME ?? join(homedir(), '.agentda')
mkdirSync(home, { recursive: true })
// Else SQLite says only that it cannot open a file. The cloud image meets this
// with a host folder that root owns, and a laptop after one start under sudo.
try {
  accessSync(home, constants.W_OK)
} catch {
  const uid = process.getuid?.()
  console.error(`cannot write to ${home}: give it to the user the daemon runs as${uid === undefined ? '' : ` (uid ${uid})`}, or set AGENTDA_HOME to a folder it can write`)
  process.exit(1)
}
const db = openDb(join(home, 'agentda.db'))
const sessions = new SessionStore(join(home, 'agentda.db'))
const owners = new Owners(db)
// Bot tokens live here rather than in bot.toml: a bot directory is meant to be
// copied and shared, a token is a password.
const tokens = new TokenStore(join(home, 'telegram.json'))
// API keys and service tokens saved from the setup page. They reach the code
// that uses them through env() and are never put in process.env, which child
// processes inherit, the vendor CLIs less only what cliEnv can tell by its
// name or by a password in a URL. A value saved here wins over one from the
// shell.
const secrets = new SecretStore(join(home, 'secrets.json'))
const env = () => secrets.env()

// A promise nobody handled is a bug, but not one worth dropping every open
// conversation for. Said with any credential blanked out: a fetch error can
// quote the header it would not send.
process.on('unhandledRejection', (err) => {
  let text = err instanceof Error ? (err.stack ?? err.message) : String(err)
  for (const [k, v] of Object.entries(env())) {
    if (v && v.length >= 8 && /KEY|TOKEN|SECRET|PASS/.test(k)) text = text.split(v).join('[hidden]')
  }
  console.error(`unhandled rejection, carrying on: ${text}`)
})

const botsDir = process.env.AGENTDA_BOTS ?? join(home, 'bots')
// Rooms are folders too, next to the bots they seat.
const roomsDir = process.env.AGENTDA_ROOMS ?? join(home, 'rooms')
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
// Our own MCP servers run from source through tsx, like the rest of the workspace.
const tsxLoader = join(repoRoot, 'node_modules/tsx/dist/cli.mjs')

// Packs ship with the repo and can be added per user; a user copy of the same
// id wins.
const packDirs = [join(repoRoot, 'packs'), join(home, 'packs')]

// Bots are always loaded with their packs attached, so nothing downstream has
// to remember to do it.
// Every connector (Gmail, GitHub, Slack, …) is offered as a pack, served by one
// engine. A pack folder with the same id wins, so a user can swap any of them
// for a server they prefer.
const allPacks = (): Pack[] => {
  const byId = new Map<string, Pack>()
  const launch = { command: process.execPath, args: [tsxLoader, join(repoRoot, 'packages/mcp-connectors/src/server.ts')] }
  for (const p of connectorPacks(launch, CONNECTORS, env())) byId.set(p.id, p)
  for (const p of loadPacks(...packDirs)) byId.set(p.id, p)
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

// The packs as of the last reload, for the briefing: it names each by what
// people call it, not by its id.
let packsById = new Map<string, Pack>()

const readPersonas = () => {
  const packs = allPacks()
  packsById = new Map(packs.map((p) => [p.id, p]))
  const e = env()
  return loadPersonas(botsDir).map((p) => {
    const withThem = withPacks(p, packs, e)
    for (const n of withThem.packNotices ?? []) console.warn(`${p.id}: ${n}`)
    return withThem
  })
}

// The first run gets the assistant, so the page has someone to talk to before
// anything is set up. A folder that already has a bot is left as it is.
if (!loadPersonas(botsDir).length) {
  try {
    installPersona(join(repoRoot, 'bots/assistant'), botsDir)
    console.log(`first run: installed the assistant in ${botsDir}`)
  } catch (err) {
    console.error(`no bots in ${botsDir}, and the assistant could not be installed there: ${(err as Error).message}`)
    process.exit(1)
  }
}
let personas = readPersonas()

// The control token outlives a restart, so the link the daemon printed and a
// page already open keep working. AGENTDA_API_TOKEN wins, for a shell or a
// test that hands one in.
function controlToken(): string {
  const handed = process.env.AGENTDA_API_TOKEN
  // Out of the environment once read: this token answers approvals, and a
  // process the daemon starts without an environment of its own inherits it.
  // The vendor CLIs and the API loop's servers get a filtered one.
  delete process.env.AGENTDA_API_TOKEN
  if (handed) return handed
  const path = join(home, 'control-token')
  let token = ''
  try {
    token = readFileSync(path, 'utf8').trim()
  } catch {
    // first run
  }
  if (!/^[0-9a-f]{48}$/.test(token)) {
    token = randomBytes(24).toString('hex')
    // A new file, not the old one rewritten: mode only applies to a file
    // being created, and a handle opened while the old one was readable
    // would read the new token through it.
    rmSync(path, { force: true })
    writeFileSync(path, token, { mode: 0o600 })
  }
  // A file someone loosened by hand is a token anyone on the machine can read.
  chmodSync(path, 0o600)
  return token
}

// One global pause switch that drops every bot back to Ask instantly (FR-44).
let paused = false
const chatFor = new Map<string, string>() // botId -> last chat, so approvals reach the right thread

// Open approvals, so a desktop client that connects mid-wait still sees them.
const openApprovals = new Map<string, any>()
// The edit-in-place checklist a chat sees while a turn runs, one per bot.
const liveLists = new Map<string, LiveChecklist>()
// Every turn under way, by its id, with what it has done so far, so a page
// opened mid-turn can show it. Kept per turn rather than per bot: in a room or
// a chat bridge, a bot's turn can run in a thread it shares with other bots.
// seq is the number of the newest activity event already in it.
interface Running {
  chat: string
  turn: string
  // card: how the card the step waited on ended, when it let nothing run.
  steps: { name: string; input?: unknown; ok?: boolean; card?: 'denied' | 'withdrawn' }[]
  text: string
  seq: number
  // So a page opened mid-turn can head it as the routine's, not as a reply.
  routine?: RoutineMeta
}
const running = new Map<string, Running>()
// The step each open card waits on, as the page draws it: the newest call of
// its tool, in the turn under way in its chat, that no open card waits on and
// no card has stopped. A CLI that runs tools in parallel asks about them all
// at once.
const cardSteps = new Map<string, Running['steps'][number]>()
// The chat of each handoff on its way, once per hop, from when it is queued on
// the next bot until that bot has answered.
const hops: string[] = []
// Whether a turn is under way in this chat, whichever bot's it is, or a
// handoff in it is still on its way.
const replying = (chat: string) => hops.includes(chat) || [...running.values()].some((r) => r.chat === chat)

const queue = new ApprovalQueue(db, {
  timeoutMs: Number(process.env.AGENTDA_APPROVAL_TIMEOUT_MS ?? 30 * 60_000),
  ask: (req) => {
    openApprovals.set(req.id, req)
    const taken = new Set(cardSteps.values())
    const steps = [...running.values()].reverse().find((t) => t.chat === req.chat)?.steps ?? []
    const step = [...steps].reverse().find((s) => s.name === req.tool && !s.card && !taken.has(s))
    if (step) cardSteps.set(req.id, step)
    api?.emit('approval', api.card(req))
    liveLists.get(req.bot)?.mark(req.tool, 'wait')
    // Only real Telegram chat ids go to Telegram. A desktop turn carries
    // `desktop:<bot>`, and sending to that id makes the API reject and, being
    // unawaited, take the daemon down with it.
    // Desktop turns carry `desktop:<bot>`, which no chat bridge can post to;
    // those cards live in the app's own inbox.
    const chat = req.chat && speakers.knows(req.chat) ? req.chat : chatFor.get(req.bot)
    const speaker = chat ? speakers.for(req.bot, chat) : undefined
    if (chat && speaker) void speaker.ask(req, chat).catch((e: Error) => console.warn(`${speaker.platform} ask failed: ${e.message}`))
  },
  onResolved: (req, r) => {
    openApprovals.delete(req.id)
    // On its step before the call goes on, so the reply and a read of the
    // turn say what the page said: a step its card stopped did not run.
    const step = cardSteps.get(req.id)
    cardSteps.delete(req.id)
    if (step && r.decision === 'deny') step.card = r.source === 'withdrawn' ? 'withdrawn' : 'denied'
    noteApproval(req, r)
    api?.emit('resolved', { id: req.id, decision: r.decision, source: r.source, ...(r.by && { by: r.by }), ...(r.amendment && { amendment: r.amendment }) })
    liveLists.get(req.bot)?.mark(req.tool, r.decision === 'allow' ? 'ok' : 'deny')
    // Whichever bridge posted the card owns it; the others no-op on an id they
    // never saw.
    if (r.source !== 'human-tap') {
      const outcome = r.source === 'withdrawn' ? `withdrawn: ${r.reason}` : `${r.decision} (${r.source})`
      for (const s of speakers.list()) void s.closeCard(req.id, outcome)
    }
  },
})

// The hook payload identifies the provider session, not the bot, so we record
// which bot owns which session as turns produce results.
const sessionOwner = new Map<string, string>()

const hook = new HookServer(
  queue,
  // The bot comes from the hook URL, which each turn's own settings file
  // carries. The session id is only a fallback for a turn started before this
  // existed, and it resolves to nothing rather than to somebody else's policy.
  (sessionId, fromUrl) => {
    const id = fromUrl ?? sessionOwner.get(sessionId)
    const p = personas.find((x) => x.id === id)
    if (!p) throw new Error(`gate could not tell which bot is asking (session ${sessionId})`)
    return { bot: p.id, chat: chatFor.get(p.id) ?? null, policy: p.policy, paused }
  },
  randomBytes(16).toString('hex'),
)

const port = await hook.listen()
console.log(`gate listening on 127.0.0.1:${port}`)

// One map for the whole run, read on every turn. Setup adds, replaces and
// removes the API providers in it as keys come and go, so a bot naming one
// without a key fails with "no adapter" rather than a confusing auth error.
const adapters = new Map<string, ProviderAdapter>([
  ['claude', new ClaudeAdapter()],
  ['codex', new CodexAdapter()],
  // Replay is a provider like any other, which is what puts a recorded step
  // through the same gate a model's tool call goes through.
  ['replay', new ReplayAdapter()],
  // A local server needs no key. Whether one is running is the setup page's
  // question, and the turn's if nobody asked.
  ['ollama', ollamaAdapter()],
])

const setup = new Setup({
  secrets,
  adapters,
  personas: () => personas,
  reload: () => {
    personas = readPersonas()
    api.emit('bots', { changed: null })
  },
  emit: (event, data) => api?.emit(event, data),
  create: makeBot,
  // An archived bot leaves its thread, its sessions, its outside-content mark,
  // its turn count and its audit rows under its id, and a new bot given that id
  // would take all of them on.
  used: (id) =>
    existsSync(join(botsDir, id)) ||
    !!db
      .prepare(
        'SELECT 1 FROM chat_messages WHERE bot = @id UNION ALL SELECT 1 FROM sessions WHERE bot = @id UNION ALL SELECT 1 FROM tainted_chats WHERE bot = @id UNION ALL SELECT 1 FROM turn_ledger WHERE bot = @id UNION ALL SELECT 1 FROM audit_log WHERE bot = @id LIMIT 1',
      )
      .get({ id }),
  shipped: join(repoRoot, 'bots/assistant'),
})

// The one way a bot is made, from the panel's form or the chat page's.
function makeBot(spec: { id: string; name?: string } & PersonaPatch): Persona {
  const p = createPersona(botsDir, spec)
  personas = readPersonas()
  api.emit('bots', { changed: p.id })
  return p
}

const schedule = new Schedule({
  personas: () => personas,
  reload: (bot) => {
    personas = readPersonas()
    api.emit('bots', { changed: bot })
  },
  shipped: join(repoRoot, 'bots/assistant'),
  db,
  // Made further down: the API answers nothing before it is.
  scheduler: {
    runNow: (p, id) => scheduler.runNow(p, id),
    isRunning: (bot, id) => scheduler.isRunning(bot, id),
    arm: (now) => scheduler.arm(now),
  },
})

// Declared before anything below can start a turn.
const turns = new Serial()
// A recording holds the bot's browser profile, so it takes the bot's turn slot
// like anything else that runs for that bot.
const recordings = new Recordings()
const chatLog = new ChatLog(db)

// The MCP server runs as a stdio child of the CLI. Spawned through tsx so it
// runs from source like the rest of the workspace (no build step yet).
const runner = new TurnRunner({
  db,
  sessions,
  queue,
  hook,
  adapters,
  isPaused: () => paused,
  guardrails: { perWindow: Number(process.env.AGENTDA_TURNS_PER_WINDOW ?? 60) },
  untrustedTools: untrustedTools(),
  // The date, and which of the bot's services answer right now. A model has
  // no clock, and without this it offers to read mail it cannot reach.
  briefing: (p) => {
    try {
      return briefing(
        p.packs.map((id) => {
          const pack = packsById.get(id)
          return {
            name: pack?.name ?? id,
            connected: !!pack && pack.servers.every((s) => p.packServers?.[s.name]),
            seen: setup.seen(id),
          }
        }),
      )
    } catch (err) {
      // A turn without the date is better than no turn.
      console.warn(`${p.id}: briefing left out: ${(err as Error).message}`)
      return ''
    }
  },
  mcpEntries: (p) => ownServers(p, env(), repoRoot, () => api.previewUrl(p.id)),
})

// What a desktop message does, shared with the mic so both take exactly the
// same path — including answering an open card.
function sendToBot(botId: string, text: string, opts: { literal?: boolean; clientId?: string; card?: string } = {}): void {
  const p = personas.find((x) => x.id === botId)
  if (!p) return api.emit('message-out', { bot: botId, text: `no bot named ${botId}` })
  const chat = `desktop:${botId}`
  // Same rule as chat: type "yes" at an open card and it answers the card
  // (FR-21). The desktop has buttons too, but the composer is where your hands
  // already are. Unless the page says the words are for the model: "no" is
  // also an answer to a question the bot asked in its reply. The note saying
  // how the card ended comes from the queue, as it does for a button.
  const answered = opts.literal ? undefined : queue.answerByText(text, { chat, card: opts.card }, 'desktop')
  // Logged once that is known, naming the card it answered: the page draws
  // such a message inside that card's turn. It still comes before the card's
  // note, which the queue writes when the settled card's promise resumes,
  // after this returns.
  const meta = { ...(opts.clientId && { clientId: opts.clientId }), ...(answered && { answers: answered.id }) }
  const said = log(p.id, chat, 'user', text, Object.keys(meta).length ? meta : undefined)
  if (answered) return
  // Deliberately not awaited: the turn may pause on an approval for as long as
  // the human takes, and the UI shows that card meanwhile. Same path as a chat
  // message, so the desktop gets provider notices too.
  void enqueueTurn(p, chat, text, randomUUID(), { answering: said?.id })
}

// How a card shown in a desktop thread ended, as one note in that thread,
// whatever settled it: a button or a typed answer, on the page or elsewhere,
// the timeout, a pause, the daemon stopping, or the turn that asked ending.
function noteApproval(req: ApprovalRequest, r: Resolution): void {
  const owner = req.chat?.match(/^desktop:(.+)$/)?.[1]
  if (!owner) return
  const text = r.amendment
    ? `Sent back for a change: ${r.amendment} — expect a revised ${req.tool} card.`
    : r.source === 'withdrawn'
      ? `Withdrawn — ${req.tool}: ${r.reason}.`
      : `${r.decision === 'allow' ? 'Approved' : 'Denied'} — ${req.tool}${r.source === 'timeout' && r.reason ? `: ${r.reason}` : ''}.`
  log(owner, req.chat!, 'note', text, {
    kind: 'approval',
    approval: req.id,
    tool: req.tool,
    decision: r.decision,
    source: r.source,
    ...(r.by && { by: r.by }),
    ...(r.amendment && { amendment: r.amendment }),
  })
  api.emit('message-out', { bot: owner, text })
}

// A bot's own desktop thread is logged, so a reload or a restart shows it
// again and a provider with no session of its own hears what was said. A room
// and a chat bridge keep their history where they always have.
function log(bot: string, chat: string, role: ChatMessage['role'], text: string, meta?: Record<string, unknown>): ChatMessage | undefined {
  if (chat !== `desktop:${bot}`) return undefined
  const message = chatLog.add(bot, chat, role, text, meta)
  api.emit('chat', { bot, message })
  return message
}

// Event triggers. Secrets live in one 0600 file in the Agentda home, never in a
// bot folder; rate limits are per trigger; watches restart on every reload.
const triggerSecrets = new TriggerSecrets(join(home, 'triggers.json'))
const triggerLimits = new RateLimiter()
const watches = new Map<string, DirWatch>()
function syncWatches(): void {
  for (const w of watches.values()) w.stop()
  watches.clear()
  for (const p of personas) {
    for (const t of p.triggers) {
      if (t.kind !== 'watch' || !t.enabled || !t.path) continue
      try {
        const path = t.path.startsWith('~') ? join(homedir(), t.path.slice(1)) : t.path
        const w = new DirWatch(path, p.scope, t.debounceMs, (files) => {
          if (!triggerLimits.allow(`${p.id}/${t.id}`, t.minIntervalSec)) return
          void enqueueTurn(p, homeChat(p), watchPrompt(t, w.root, files), `trigger:${t.id}:${randomUUID()}`, {
            scheduled: true,
            untrusted: true,
          })
        }).start()
        watches.set(`${p.id}/${t.id}`, w)
      } catch (err) {
        console.warn(`${p.id}: watch trigger ${t.id} not started — ${(err as Error).message}`)
      }
    }
  }
}

// Group chats where bots discuss with each other. Every member turn is an
// ordinary turn through enqueueTurn — same gate, same budgets, same audit log —
// marked silent so a member's @mentions steer the room rather than starting a
// handoff chain of their own.
const roomHub = new RoomHub({
  db,
  roomsDir,
  personas: () => personas,
  runTurn: (p, chat, prompt, task, outside) => enqueueTurn(p, chat, prompt, task, { silent: true, outside }),
  tainted: (task): boolean => runner.taskTainted(task),
  notice: async (lead, chat, text) => {
    if (lead) await say(lead, chat, text)
    else api.emit('message-out', { bot: 'room', text })
  },
  emit: (event, data) => api?.emit(event, data),
})
for (const e of roomHub.load().errors) console.warn(`room skipped: ${e}`)

const api = new ControlApi({
  token: controlToken(),
  db,
  queue,
  personas: () => personas,
  pending: () => [...openApprovals.values()],
  setup,
  schedule,
  chat: {
    read: (botId) => {
      const chat = `desktop:${botId}`
      // busy is about the bot, in any chat. What runs is about this thread.
      const now = [...running.values()].reverse().find((r) => r.chat === chat)
      return {
        messages: chatLog.list(botId, chat),
        busy: turns.isBusy(botId),
        ...(now && { running: { turn: now.turn, steps: now.steps, text: now.text, seq: now.seq, routine: now.routine } }),
      }
    },
    clear: (botId) => {
      // The reply under way would land in the new conversation, and its
      // session would be saved over the one cleared here.
      const chat = `desktop:${botId}`
      if (turns.isBusy(botId) || replying(chat)) throw new Error('a reply is still in progress: start a new conversation when it has finished')
      sessions.forget(chat)
      const cleared = chatLog.clear(botId, chat)
      api.emit('chat-cleared', { bot: botId, cleared })
      return cleared
    },
    peek: (botId) => {
      const chat = `desktop:${botId}`
      // A reply always counts as unread, so when the newest message is the
      // brief's, it is the one the picker's New stands for: "New brief".
      const [newest] = chatLog.list(botId, chat, 1)
      const brief = newest?.role === 'bot' && (newest.meta?.routine as RoutineMeta | undefined)?.id === 'morning-brief'
      // Working… means a turn in this thread, not the bot busy somewhere else.
      return { busy: replying(chat), last: chatLog.newest(botId, chat), brief }
    },
  },
  setMode: (botId, mode) => {
    const p = personas.find((x) => x.id === botId)
    if (p) setPersonaMode(p, mode)
  },
  pause: (on) => {
    paused = on
    if (on) queue.denyAll('paused by the owner')
  },
  isPaused: () => paused,
  // The panel names a bot by the chat page's rules, which every page that
  // shows a name counts on, and takes no id the chat page would pass over.
  // The id is checked first: a bot given no name goes by it.
  createBot: (spec) => {
    const id = setup.checkId(spec.id)
    return makeBot({ ...spec, id, name: setup.checkName(spec.name === undefined ? id : spec.name) })
  },
  updateBot: (botId, patch) => {
    const p = personas.find((x) => x.id === botId)
    if (!p) throw new Error(`no bot named ${botId}`)
    // Only a new name is checked, so a bot named before these rules still
    // saves its other settings when a page sends its name back as it was.
    const name = patch.name === undefined || patch.name === p.name ? patch.name : setup.checkName(patch.name, p.id)
    const next = updatePersona(p, { ...patch, name })
    personas = readPersonas()
    api.emit('bots', { changed: botId })
    return next
  },
  archiveBot: (botId) => {
    const p = personas.find((x) => x.id === botId)
    if (!p) throw new Error(`no bot named ${botId}`)
    const dest = archivePersona(botsDir, p)
    tokens.remove(botId)
    personas = readPersonas()
    syncBridges()
    api.emit('bots', { changed: botId })
    return dest
  },
  setToken: (botId, token) => {
    if (!personas.some((x) => x.id === botId)) throw new Error(`no bot named ${botId}`)
    tokens.set(botId, token)
    syncBridges()
    api.emit('bots', { changed: botId })
  },
  clearToken: (botId) => {
    tokens.remove(botId)
    syncBridges()
    api.emit('bots', { changed: botId })
  },
  tokenIds: () => tokens.ids(),
  recordings: () => recordings.list(),
  startRecording: async (botId, url) => {
    const p = personas.find((x) => x.id === botId)
    if (!p) throw new Error(`no bot named ${botId}`)
    if (turns.isBusy(botId)) throw new Error(`${botId} is in the middle of a turn — a recording opens the same browser profile`)
    await recordings.start(p, url, (n) => api.emit('recording', { bot: botId, steps: n }))
    api.emit('recording', { bot: botId, steps: 0 })
  },
  stopRecording: async (botId, routineId, cron) => {
    const p = personas.find((x) => x.id === botId)
    if (!p) throw new Error(`no bot named ${botId}`)
    const out = await recordings.stop(p, routineId, cron)
    personas = readPersonas()
    api.emit('bots', { changed: botId })
    api.emit('recording', { bot: botId, steps: 0, stopped: true })
    return out
  },
  discardRecording: async (botId) => {
    const stopped = await recordings.discard(botId)
    api.emit('recording', { bot: botId, steps: 0, stopped: true })
    return stopped
  },
  routineSteps: (botId, routineId) => {
    const routine = personas.find((x) => x.id === botId)?.routines.find((r) => r.id === routineId)
    return routine?.steps ? { path: routine.steps, source: readFileSync(routine.steps, 'utf8') } : undefined
  },
  reviewRoutine: (botId, routineId, reviewed) => {
    const routine = personas.find((x) => x.id === botId)?.routines.find((r) => r.id === routineId)
    if (!routine?.steps) throw new Error('that routine has no recorded steps')
    // The one line that decides whether a recording may run at all, flipped in
    // the file the human just read rather than in a database they cannot see.
    const src = readFileSync(routine.steps, 'utf8')
    writeFileSync(routine.steps, src.replace(/^reviewed = (true|false)$/m, `reviewed = ${reviewed}`))
    api.emit('bots', { changed: botId })
  },
  packs: () => {
    const packs = allPacks()
    return packs.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      docs: p.docs,
      verified: p.verified,
      missing: missingEnv(p, env()),
      outbound: p.servers.flatMap((s) => s.outbound),
    }))
  },
  reload: () => {
    const n = reloadBots()
    api.emit('bots', { changed: null })
    return n
  },
  // The desktop mic goes through the same transcriber as a Telegram voice note
  // (ADR 0004). The route then sends what was heard the way typed words go,
  // except that a recording that names no card is words for the bot.
  voiceNote: (_, audio) => transcribe(audio, voiceConfigFromEnv(env())),
  send: sendToBot,
  webhook: async (botId, triggerId, { headers, body }) => {
    const p = personas.find((x) => x.id === botId)
    const t = p?.triggers.find((x) => x.id === triggerId && x.kind === 'webhook')
    if (!p || !t) return { status: 404, message: 'no such trigger' }
    const v = verifyWebhook(headers, body, triggerSecrets.get(p.id, t.id))
    if (!v.ok) {
      console.warn(`webhook ${p.id}/${t.id} refused: ${v.reason}`)
      return { status: 401, message: v.reason }
    }
    if (!t.enabled) return { status: 409, message: 'trigger is disabled' }
    if (!triggerLimits.allow(`${p.id}/${t.id}`, t.minIntervalSec)) return { status: 429, message: `at most one event every ${t.minIntervalSec}s` }
    void enqueueTurn(p, homeChat(p), webhookPrompt(t, headers, body), `trigger:${t.id}:${randomUUID()}`, {
      scheduled: true,
      untrusted: true,
    })
    return { status: 202, message: 'accepted' }
  },
  triggers: (): unknown[] =>
    personas.flatMap((p): unknown[] =>
      p.triggers.map((t) => ({
        bot: p.id,
        id: t.id,
        kind: t.kind,
        enabled: t.enabled,
        path: t.path,
        url: t.kind === 'webhook' ? `${(api as ControlApi).url().split('/?')[0]}/hooks/${p.id}/${t.id}` : undefined,
        secret: t.kind === 'webhook' ? triggerSecrets.get(p.id, t.id) : undefined,
        watching: watches.has(`${p.id}/${t.id}`),
      })),
    ),
  rooms: {
    list: () => roomHub.status(),
    messages: (id, limit) => roomHub.messages(id, limit),
    board: (id) => roomHub.board(id),
    post: (id, text) => roomHub.post(id, `room:${id}`, text).discussion,
    stop: (id) => roomHub.stop(id),
    create: (spec) => roomHub.create(spec),
    // The panel's chat with a room, started over: the members forget it, and
    // what was read in it no longer makes their writes ask. Not mid-discussion,
    // for the same reason as Start new chat.
    reset: (id) => {
      if (!roomHub.get(id)) throw new Error(`no room called ${id}`)
      if (roomHub.isRunning(id) || replying(`room:${id}`)) throw new Error('the room is still talking: start a new conversation when it has finished')
      sessions.forget(`room:${id}`)
    },
  },
})
await api.listen()
// The desktop shell reads this line, prefix and all.
console.log(`desktop UI at ${api.url()}`)
if (process.argv.includes('--open')) openInBrowser(api.ticketUrl())

// pnpm start --open: the chat page, opened once in the default browser. Its
// link carries a one-time ticket where the printed one has the token, since
// the command that opens it shows it to every user of the machine.
function openInBrowser(url: string): void {
  // start's first quoted argument is a window title, so it gets an empty one.
  const [cmd, ...args] =
    process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
  child.on('error', (err) => console.warn(`could not open a browser (${err.message}): open the link above yourself`))
  child.unref()
}

// One bridge per chat identity. On Telegram a persona with its own BotFather
// token speaks under its own name; everything else shares the daemon's token.
// Slack and Discord are one app each, which is what those platforms give you.
// Owner pairing is per platform account, so a second Telegram token needs no
// second pairing.
interface Bridged extends Speaker {
  ask: (req: ApprovalRequest, chat: string) => Promise<void>
  closeCard: (id: string, outcome: string) => Promise<void>
  checklist: (chat: string, title: string) => LiveChecklist
}

const speakers = new Speakers<Bridged>()

function bridgeHost(bound?: string) {
  return {
    owners,
    queue,
    personas: () => personas,
    bound: bound ? () => personas.find((p) => p.id === bound) : undefined,
    inRoom: (chat: string) => !!roomHub.log.boundRoom(chat),
    logDropped: (userId: string, why: string) => console.warn(`dropped update from ${userId}: ${why}`),
    // NOT awaited, and this is load-bearing. A chat bridge delivers updates one
    // at a time: while its handler waits for a turn, it cannot deliver the
    // Approve tap that same turn is waiting for, so every gated action would
    // time out to deny with the human staring at a card that does nothing.
    onMessage: async (persona: Persona, chat: string, text: string, reply: (s: string) => Promise<void>, from: ChatSender) => {
      // A chat bound to a room talks to the whole room, unless the message
      // opens by addressing one bot by name.
      const room = roomHub.log.boundRoom(chat)
      if (room && !new RegExp(`^\\s*@?${persona.id}\\b`, 'i').test(text)) {
        try {
          const busy = from.outside && outsideToRoom(room, chat)
          if (busy) return await reply(busy)
          roomHub.post(room, chat, text)
          return
        } catch (err) {
          console.warn(`room ${room}: ${(err as Error).message}`)
        }
      }
      // from.outside is why the turn's writes ask, if what was sent counts as
      // outside content: the runner marks the conversation after it too.
      void enqueueTurn(persona, chat, stripAddress(text, persona), randomUUID(), { outside: from.outside })
    },
    // Core's Bridge has checked the sender's role against the command already.
    onCommand: (cmd: string, args: string, chat: string, reply: (s: string) => Promise<void>, from: ChatSender) =>
      handleCommand(cmd, args, chat, reply, from),
  }
}

// Who a message or a command came from, as the daemon uses it. outside is
// set when what they sent counts as outside content.
type ChatSender = { platform: string; id: string; outside?: string }

// Outside content said to a room reaches every member's turn in the chat its
// discussion runs in, so their conversations there are marked before it is
// posted. A discussion going on in another chat cannot be marked from here,
// so it is not joined from here either: what comes back says so. Nor is one
// while another room discusses too, since the discussion in this chat may be
// that room's, and then this one's chat is not known.
function outsideToRoom(id: string, chat: string): string | undefined {
  const room = roomHub.get(id)
  if (!room) return
  if (roomHub.isRunning(id)) {
    if (!roomHub.talkingIn(chat)) return `${id} is discussing in another chat right now: send this when it has finished.`
    if (roomHub.rooms().some((r) => r.id !== id && roomHub.isRunning(r.id))) return `${id} is discussing right now, and so is another room: send this when it has finished.`
  }
  for (const m of room.members) sessions.taint(m.bot, chat)
}

// Remembers which bridge a chat belongs to, so replies and approval cards go
// back the way they came. The holder exists because the host has to be built
// before the bridge, and the speaker wraps the bridge.
function withRoute(holder: { speaker?: Bridged }, host: ReturnType<typeof bridgeHost>): ReturnType<typeof bridgeHost> {
  const note = (chat: string) => {
    if (holder.speaker) speakers.remember(chat, holder.speaker)
  }
  return {
    ...host,
    onMessage: async (persona, chat, text, reply, from) => {
      note(chat)
      await host.onMessage(persona, chat, text, reply, from)
    },
    onCommand: async (cmd, args, chat, reply, from) => {
      note(chat)
      await host.onCommand(cmd, args, chat, reply, from)
    },
  }
}

function register(holder: { speaker?: Bridged }, speaker: Bridged, telegramKey?: string): Bridged {
  holder.speaker = speaker
  announcePairing(speaker.platform)
  return speakers.add(speaker, telegramKey)
}

// A bot handle is public on every one of these platforms, so each one has to
// learn which human is the owner. Announced when a bridge starts rather than
// only at boot: a bot given its own token from the app starts its bridge
// later, and without this it could never be paired and would answer nobody.
function announcePairing(platform: string): void {
  if (owners.count(platform) > 0 || owners.hasUnusedCode(platform)) return
  console.log(
    `\nPAIRING CODE (${platform}): ${owners.mintCode(platform)}\nSend this code to your bot on ${platform} to claim it. Until then it answers nobody.\n`,
  )
}

function startTelegram(key: string, botToken: string, bound?: string): void {
  const holder: { speaker?: Bridged } = {}
  const bridge = createBridge({ token: botToken, voice: voiceConfigFromEnv(env()), ...withRoute(holder, bridgeHost(bound)) })
  const speaker = register(
    holder,
    { platform: 'telegram', send: bridge.send, ask: bridge.ask, closeCard: bridge.closeCard, checklist: bridge.checklist, stop: bridge.stop },
    key,
  )
  void bridge
    .start((me) => console.log(`${bound ?? 'shared'} Telegram bridge live as @${me.username}`))
    .catch((err) => {
      speakers.remove(speaker)
      const e = err as { error_code?: number; message: string }
      console.error(
        e.error_code === 401
          ? `Telegram rejected the token for ${bound ?? 'the shared bridge'}. Check it against what @BotFather gave you.`
          : e.error_code === 409
            ? `Another process is already polling the token for ${bound ?? 'the shared bridge'} — stop the other daemon first.`
            : `Telegram bridge (${bound ?? 'shared'}) failed: ${e.message}`,
      )
    })
}

// Starts bridges for newly-tokened personas and stops ones whose token was
// removed. Called at boot and whenever a token or the persona list changes.
function syncBridges(): void {
  for (const p of personas) {
    const t = tokens.get(p.id)
    if (t && !speakers.hasTelegram(p.id)) startTelegram(p.id, t, p.id)
  }
  // Walk the running bridges, not the registry: a token that was just removed
  // is no longer in the registry, and its bridge would poll on forever.
  for (const key of speakers.telegramKeys()) {
    if (key === Speakers.SHARED) continue
    if (!tokens.get(key) || !personas.some((p) => p.id === key)) {
      void speakers.removeTelegram(key)?.stop().catch(() => {})
    }
  }
}

// Every bridge is optional: with none of them the daemon still serves the
// desktop app, which is the whole point of not coupling them.
const sharedToken = process.env.TELEGRAM_BOT_TOKEN
if (sharedToken) startTelegram(Speakers.SHARED, sharedToken)
syncBridges()

if (process.env.SLACK_BOT_TOKEN && process.env.SLACK_APP_TOKEN) {
  const holder: { speaker?: Bridged } = {}
  const slack = createSlackBridge({
    botToken: process.env.SLACK_BOT_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    ...withRoute(holder, bridgeHost()),
  })
  register(holder, {
    platform: 'slack',
    send: slack.send,
    ask: slack.ask,
    closeCard: slack.closeCard,
    checklist: slack.checklist,
    stop: slack.stop,
  })
  void slack.start().then(() => console.log('Slack bridge live (socket mode)')).catch((e: Error) => console.error(`Slack bridge failed: ${e.message}`))
}

if (process.env.DISCORD_BOT_TOKEN) {
  const holder: { speaker?: Bridged } = {}
  const discord = createDiscordBridge({ token: process.env.DISCORD_BOT_TOKEN, ...withRoute(holder, bridgeHost()) })
  register(holder, {
    platform: 'discord',
    send: discord.send,
    ask: discord.ask,
    closeCard: discord.closeCard,
    checklist: discord.checklist,
    stop: async () => discord.stop(),
  })
  void discord.start().catch((e: Error) => console.error(`Discord bridge failed: ${e.message}`))
}

if (!speakers.size) {
  console.log('no chat bridge configured — running desktop-only (add a Telegram token in the app, or set SLACK_BOT_TOKEN / DISCORD_BOT_TOKEN)')
}

// Whatever the bot says, said by the right identity: its own bridge when it has
// one, the thread's bridge otherwise, and the desktop app either way.
async function say(persona: Persona, chat: string, text: string): Promise<void> {
  if (!text) return
  api.emit('message-out', { bot: persona.id, text })
  const speaker = speakers.for(persona.id, chat)
  if (!speaker) return
  await speaker.send(chat, text).catch((e: Error) => console.warn(`${speaker.platform} send failed: ${e.message}`))
}

async function handleCommand(cmd: string, args: string, chat: string, reply: (s: string) => Promise<void>, from: ChatSender): Promise<void> {
  if (cmd === 'room' || cmd === 'rooms') {
    // `/room <id> <message>` posts to the room like a message in a bound chat.
    const [id, ...words] = args.trim().split(/\s+/)
    const busy = from.outside && words.length > 0 && outsideToRoom(id, chat)
    if (busy) return reply(busy)
    return roomHub.command(args, chat, reply)
  }
  if (cmd === 'mode') {
    const [botId, mode] = args.split(/\s+/)
    const p = personas.find((x) => x.id === botId)
    if (!p || (mode !== 'ask' && mode !== 'auto')) return reply('usage: /mode <bot> ask|auto')
    setPersonaMode(p, mode)
    return reply(
      mode === 'auto'
        ? `${p.id} is now in AUTO mode. It will run gated actions without asking, except: ${p.policy.alwaysAsk.join(', ')}. Once a conversation has read outside content, such as mail or a web page, its writes there ask too, until you start it over with /new (Start new chat in the app). Everything is still audited, budgets still apply, and /pause drops it back to Ask.`
        : `${p.id} is back in ASK mode.`,
    )
  }
  if (cmd === 'new') {
    // Same reason as Start new chat: a reply under way would save its session
    // into the new conversation. A room discussion going on here would too,
    // and mark it again, even between its turns, when nothing runs.
    if (replying(chat) || roomHub.talkingIn(chat)) return reply('A reply is still in progress here: send /new when it has finished.')
    sessions.forget(chat)
    return reply('New conversation: the bots here forget this chat, and what was read in it no longer makes their writes ask. Their memory stays.')
  }
  if (cmd === 'pause') {
    paused = true
    // An approver may pause too, so the reason names who did.
    queue.denyAll(`paused by ${from.platform}:${from.id}`)
    return reply('Paused: every bot is back to Ask, and pending approvals were denied.')
  }
  if (cmd === 'resume') {
    paused = false
    return reply('Resumed: bots use their own modes again.')
  }
  if (cmd === 'audit') {
    const rows = db
      .prepare('SELECT ts, bot, tool, decision, source, mode, decided_by FROM audit_log ORDER BY id DESC LIMIT 15')
      .all() as any[]
    return reply(
      rows.length
        ? rows.map((r) => `${r.ts} ${r.bot} ${r.tool} → ${r.decision} (${r.source}, ${r.mode})`).join('\n')
        : 'audit log is empty',
    )
  }
  if (cmd === 'bots') {
    return reply(
      personas
        .map((p) => `${p.id} — ${p.policy.mode}${paused ? ' (paused)' : ''}${tokens.get(p.id) ? ' · own identity' : ''}`)
        .join('\n'),
    )
  }
  if (cmd === 'routines') {
    return reply(
      personas
        .flatMap((p) =>
          p.routines.map((r) => `${p.id}/${r.id} ${r.cron}${r.steps ? ' (recorded)' : ''}${r.enabled ? '' : ' — off'}`),
        )
        .join('\n') || 'no routines',
    )
  }
  if (cmd === 'record') {
    // Recording opens a window on this machine and needs a human in front of
    // it, so from chat this can only start and stop one — the reviewing happens
    // in the app.
    const [botId, ...rest] = args.split(/\s+/)
    const p = personas.find((x) => x.id === botId)
    if (!p) return reply('usage: /record <bot> <url>  ·  /stop-recording <bot> <name>')
    try {
      await recordings.start(p, rest[0])
      return reply(`Recording ${p.id}. A browser window is open on this machine — do the task once, then send /stop-recording ${p.id} <name>.`)
    } catch (err) {
      return reply(`Could not start recording: ${(err as Error).message}`)
    }
  }
  if (cmd === 'stop-recording') {
    const [botId, name] = args.split(/\s+/)
    const p = personas.find((x) => x.id === botId)
    if (!p || !name) return reply('usage: /stop-recording <bot> <name>')
    try {
      const out = await recordings.stop(p, name, '0 9 * * 1')
      personas = readPersonas()
      return reply(
        [
          `Recorded ${out.steps} steps into ${out.path}.`,
          ...out.notes.map((n) => `· ${n}`),
          'It is switched off until you read it and mark it reviewed in the app.',
        ].join('\n'),
      )
    } catch (err) {
      return reply(`Could not stop recording: ${(err as Error).message}`)
    }
  }
  if (cmd === 'members') {
    const rows = speakers.platforms().flatMap((platform) =>
      owners.list(platform).map((m) => `${platform}:${m.user_id}${m.label ? ` (${m.label})` : ''} — ${m.role}`),
    )
    return reply(rows.length ? rows.join('\n') : 'nobody is paired yet')
  }
  if (cmd === 'invite') {
    // Roles travel with the code, so the invite decides what someone gets
    // before they ever use it.
    const role = args.trim() === 'approver' ? 'approver' : args.trim() === 'owner' ? 'owner' : 'member'
    // On the platform it was asked on: pairing is per platform.
    return reply(
      `Invite code for a ${role} on ${from.platform}: ${owners.invite(from.platform, role)}\n` +
        `It works once, for ${Owners.INVITE_TTL_MS / 3_600_000} hours: they send it to the bot from their own account.\n` +
        (role === 'member'
          ? 'They will be able to talk to the bots. Their taps will not count as approvals.'
          : 'They will be able to answer approval cards, and every decision will be recorded under their name.'),
    )
  }
  if (cmd === 'triggers') {
    const rows = personas.flatMap((p) =>
      p.triggers.map((t) =>
        t.kind === 'webhook'
          ? `${p.id}/${t.id} — webhook POST /hooks/${p.id}/${t.id}${t.enabled ? '' : ' (off)'}`
          : `${p.id}/${t.id} — watching ${t.path}${watches.has(`${p.id}/${t.id}`) ? '' : ' (not running)'}`,
      ),
    )
    return reply(rows.length ? `${rows.join('\n')}\nWebhook secrets are in the app, never in chat.` : 'no triggers — add [[triggers]] to a bot.toml')
  }
  if (cmd === 'reload') return reply(`reloaded ${reloadBots()} bot(s)`)
  return reply(
    'commands: /new /bots /room /triggers /mode <bot> ask|auto /pause /resume /audit /members /invite [member|approver|owner] /routines /record <bot> <url> /stop-recording <bot> <name> /reload',
  )
}

// Every bot.toml read again after a hand edit, from the panel or by /reload
// in a chat. A routine turned on there is armed now, as the page's is.
function reloadBots(): number {
  personas = readPersonas()
  scheduler.arm()
  syncBridges()
  syncWatches()
  return personas.length
}

// Where a routine or a trigger posts: the bot's home chat, while a bridge that
// speaks for the bot there is running, and its own desktop thread otherwise.
// Never another bot's thread, which falling back to whatever chat some other
// bot last used would be.
function homeChat(p: Persona): string {
  const home = owners.home(p.id)
  // On Telegram a bot with no token of its own speaks through the shared one.
  if (!home || (home.platform === 'telegram' && !speakers.hasTelegram(p.id) && !speakers.hasTelegram(Speakers.SHARED))) return `desktop:${p.id}`
  if (!speakers.knows(home.chat)) {
    // After a restart nothing has come through the chat yet to say which
    // bridge it is on. The platform's first will do: on Telegram that is the
    // shared one, which starts before any bot's own, and a bot with its own
    // token speaks through that whichever is named here.
    const via = speakers.list().find((s) => s.platform === home.platform)
    if (via) speakers.remember(home.chat, via)
  }
  return speakers.for(p.id, home.chat) ? home.chat : `desktop:${p.id}`
}

const scheduler = new Scheduler(
  db,
  () => personas,
  async (persona, routineId, prompt, run) => {
    const routine = persona.routines.find((r) => r.id === routineId)
    // A reads-only routine, the morning brief, posts where the chat page
    // shows it. Every other routine keeps its home chat (FR-32).
    const chat = routine?.readsOnly ? `desktop:${persona.id}` : homeChat(persona)
    const meta: RoutineMeta = {
      id: routineId,
      occurrence: run.occurrence,
      ...(routine?.tz && { tz: routine.tz }),
      ...(run.late && { late: run.late }),
      ...(run.manual && { manual: true }),
    }
    const refusal = routine?.steps ? refuseReplayOnCodex(persona) : undefined
    if (refusal) return { status: 'error' as const, detail: refusal }
    // With none of its reads let through, a turn would only say so.
    if (routine?.readsOnly && !canRead(persona)) {
      log(persona.id, chat, 'note', `(skipped: ${NOTHING_TO_READ})`, { kind: 'skipped', routine: meta })
      return { status: 'skipped' as const, detail: NOTHING_TO_READ }
    }

    // Kept only when a daemon on its way out starts nothing.
    let outcome: RoutineOutcome = { status: 'skipped', detail: 'Agentda stopped before it ran' }
    // Same path as a chat message, so a routine gets the live checklist, the
    // activity stream and, outside a bot's own thread in the app, handoffs,
    // and so chatFor is set for the approval card this run may raise. Awaited
    // here — unlike a chat message — because the ledger row is the outcome of
    // this run.
    await enqueueTurn(persona, chat, prompt, `${routineId}:${randomUUID()}`, {
      // Run now isn't held to quiet hours: the person who asked is right there.
      scheduled: !run.manual,
      // The thread as it is now. A message sent from here on waits behind
      // this run for a turn of its own, and heard here too it would be acted
      // on twice.
      answering: (chatLog.list(persona.id, chat, 1)[0]?.id ?? 0) + 1,
      routine: meta,
      readsOnly: routine?.readsOnly,
      outcome: (o) => (outcome = o),
      // A routine with a recorded script replays it; one without is a prompt,
      // as routines have always been.
      ...(routine?.steps ? { replay: replayOptions(persona, routine.steps) } : {}),
    })
    return outcome
  },
  {
    // Today's slot of a routine that didn't run, said once, in the bot's own
    // thread: the chat page offers Run now there, and no bridge hears it.
    missed: (persona, routineId, occurrence, reason) => {
      const tz = persona.routines.find((r) => r.id === routineId)?.tz
      log(persona.id, `desktop:${persona.id}`, 'note', `(skipped: ${reason})`, {
        kind: 'skipped',
        routine: { id: routineId, occurrence, ...(tz && { tz }) },
      })
    },
  },
)

// What the replay provider needs to run one recorded routine for one bot.
function replayOptions(persona: Persona, stepsPath: string) {
  return {
    routine: loadRoutine(stepsPath),
    profileDir: join(persona.dir, 'browser-profile'),
    previewUrl: api.previewUrl(persona.id),
    onHandback: async (reason: string) => {
      // Where it stopped is where the human should pick it up, so the browser
      // is handed over rather than closed on them.
      api.setBrowserControl(persona.id, 'take-over')
      console.warn(`${persona.id} handed back a routine: ${reason}`)
    },
  }
}

// Turns for one bot run one at a time, and never on the caller's stack.
//
// Off the stack, because a chat bridge that awaits a turn cannot deliver the
// button press the turn is blocked on. One at a time, because two turns for the
// same bot share one browser profile and one memory directory, and Chromium
// will not open a profile twice.
function enqueueTurn(
  persona: Persona,
  chat: string,
  input: string,
  task: string,
  opts: {
    scheduled?: boolean
    replay?: unknown
    silent?: boolean
    untrusted?: boolean
    outside?: string
    answering?: number
    routine?: RoutineMeta
    readsOnly?: boolean
    outcome?: (o: RoutineOutcome) => void
  } = {},
): Promise<string> {
  // Read as the turn is queued, not as it starts: it can wait for longer than
  // a task's mark lasts, and starts on what reached the task all the same.
  const taskMarked = runner.taskTainted(task)
  const queued = turns.run(persona.id, async () => {
    // A daemon on its way out starts nothing: the database closes under it.
    if (shuttingDown) return ''
    // The bot as it is now, not as it was when this was queued: a key saved
    // or a service connected meanwhile counts from this turn on.
    const current = personas.find((x) => x.id === persona.id) ?? persona
    if (recordings.has(current.id)) {
      const m = `${current.id} is recording a routine right now — stop the recording first.`
      opts.outcome?.({ status: 'skipped', detail: m })
      await post(current, chat, 'note', m, { kind: 'skipped', ...(opts.routine && { routine: opts.routine }) })
      return m
    }
    return runTurn(current, chat, input, task, { ...opts, taskMarked })
  })
  void queued.catch((err: Error) => post(persona, chat, 'note', `error: ${err.message}`, { kind: 'error', error: 'other' }))
  return queued
}

// Said in the thread, by whichever bridge it came through, and logged when
// the thread is the bot's own desktop chat.
async function post(persona: Persona, chat: string, role: 'bot' | 'note', text: string, meta: Record<string, unknown>): Promise<void> {
  log(persona.id, chat, role, text, meta)
  await say(persona, chat, text)
}

// One turn, plus the handoff chain it may start. A bot ends its turn with
// `@other: do X` to pass work along; every hop is visible in the thread and
// counted against the per-task cap, so two bots cannot ping-pong forever.
async function runTurn(
  persona: Persona,
  chat: string,
  input: string,
  task: string,
  opts: {
    silent?: boolean
    scheduled?: boolean
    replay?: unknown
    untrusted?: boolean
    outside?: string
    taskMarked?: boolean
    answering?: number
    // A routine's run: the routine, kept on what the turn leaves in the
    // thread; whether it may only read; and where to say how it came out.
    routine?: RoutineMeta
    readsOnly?: boolean
    outcome?: (o: RoutineOutcome) => void
  } = {},
): Promise<string> {
  chatFor.set(persona.id, chat)
  // Ties what streams during the turn to what is logged at its end. Text a
  // provider streamed before failing over is not the reply: the logged
  // message with the same turn is, and the page puts it in place of the text.
  const turn = randomUUID()
  // What the turn has done so far, for a page that opens while it runs.
  const now: Running = { chat, turn, steps: [], text: '', seq: 0, routine: opts.routine }
  // The desktop renders a live checklist off these, so they are emitted as the
  // turn happens rather than summarised at the end. Chat gets the same thing as
  // one message edited in place. Each one is numbered and sent in the same
  // breath as it goes into `now`, never with an await between, so a page that
  // read `now` knows which of the events it held back the read already has.
  const activity = (data: Record<string, unknown>) => api.emit('activity', { bot: persona.id, chat, turn, seq: ++now.seq, ...data })
  const list = speakers.for(persona.id, chat)?.checklist(chat, `${persona.id} is working on it…`)
  if (list) liveLists.set(persona.id, list)
  // What was said before, read before this message joins it, for a provider
  // that keeps no session. A local model gets less: its context is small and
  // a long thread would crowd out the question. A turn started by a webhook
  // or a watched file gets none, since a stranger wrote its input. Its reply
  // still joins the thread, and on a CLI it resumes the chat's session and
  // saves its own over it, so the runner marks the chat: writes there ask
  // until it starts over. A reads-only routine, the brief, gets none either:
  // it asks for nothing the thread could help with. On a CLI it still resumes
  // the chat's session, as any turn does.
  const history =
    chat === `desktop:${persona.id}` && !opts.silent && !opts.replay && !opts.untrusted && !opts.readsOnly
      ? chatLog.history(persona.id, chat, { answering: opts.answering, maxChars: persona.provider === 'ollama' ? 6_000 : undefined })
      : undefined
  const warnings: string[] = []
  let res: TurnResult
  // Only now, so the finally below is sure to take it out again.
  running.set(turn, now)
  activity({ kind: 'start', ...(opts.routine && { routine: opts.routine }) })
  try {
    res = await runner
      .run(persona, chat, input, {
        scheduled: opts.scheduled,
        untrustedInput: opts.untrusted,
        outside: opts.outside,
        task,
        taskMarked: opts.taskMarked,
        history,
        // Nobody may be there to answer a card, so the gate refuses anything
        // but the brief's own reads, at once.
        reads: opts.readsOnly ? BRIEF_READS : undefined,
        ...(opts.replay ? { provider: 'replay', adapterOptions: { replay: opts.replay } } : {}),
        onEvent: (e) => {
          if (e.type === 'result') sessionOwner.set(e.sessionId, persona.id)
          if (e.type === 'text') {
            now.text += e.text
            activity({ kind: 'text', text: e.text })
          }
          if (e.type === 'tool_call') {
            now.steps.push({ name: e.name, input: e.input })
            activity({ kind: 'tool', name: e.name, input: e.input, step: now.steps.length - 1 })
            list?.add(e.name)
          }
          if (e.type === 'tool_result') {
            // The newest step of that name still under way. A result with no
            // such step settles nothing, and says nothing.
            const step = now.steps.map((s) => s.name === e.name && s.ok === undefined).lastIndexOf(true)
            if (step >= 0) {
              now.steps[step].ok = e.ok
              activity({ kind: 'tool-done', name: e.name, ok: e.ok, step })
            }
          }
          if (e.type === 'warning') {
            warnings.push(e.message)
            activity({ kind: 'warning', text: e.message })
            list?.add(e.message, 'deny')
          }
        },
      })
      .finally(async () => {
        liveLists.delete(persona.id)
        await list?.finish()
      })
    // A routine's ledger row says what came of it, not only that it ran.
    opts.outcome?.(
      res.skipped
        ? { status: 'skipped', detail: res.skipped }
        : res.error
          ? { status: 'error', detail: res.error.hint ?? res.error.message }
          : res.text.trim()
            ? { status: 'done' }
            : { status: 'error', detail: 'no reply' },
    )
    for (const n of res.notices ?? []) await post(persona, chat, 'note', n, { kind: 'notice', turn }) // e.g. a provider switch
    if (res.skipped) await post(persona, chat, 'note', `(skipped: ${res.skipped})`, { kind: 'skipped', turn, ...(opts.routine && { routine: opts.routine }) })
    else if (res.error) {
      await post(persona, chat, 'note', `${res.error.kind}: ${res.error.hint ?? res.error.message}`, {
        kind: 'error',
        error: res.error.kind,
        provider: res.provider,
        turn,
        ...(opts.routine && { routine: opts.routine }),
      })
    } else {
      // ok is left out for a provider that runs tools inside its own binary
      // and never says how they went, and card unless a card stopped the step.
      // heard is what a later turn hears in the person's place
      // (ChatLog.history): nobody typed the routine's prompt.
      if (res.text.trim()) {
        await post(persona, chat, 'bot', res.text, {
          turn,
          tools: now.steps.map(({ name, ok, card }) => ({ name, ok, card })),
          ...(opts.routine && {
            routine: { ...opts.routine, heard: `${routineName(opts.routine.id)} (${opts.routine.manual ? 'run now' : 'scheduled'})` },
          }),
        })
        for (const w of warnings) log(persona.id, chat, 'note', w, { kind: 'warning', turn })
      } else if (warnings.length) {
        // Why there is nothing, which "(no reply)" would leave unsaid.
        for (const w of warnings) await post(persona, chat, 'note', w, { kind: 'warning', turn })
      } else await post(persona, chat, 'note', '(no reply)', { kind: 'warning', turn })
      if (res.memoryNotice) await post(persona, chat, 'note', res.memoryNotice, { kind: 'notice', turn })
    }
  } finally {
    // After everything the turn leaves in the thread, so a page that drops
    // the streamed text here already has the reply, or the error, to show.
    running.delete(turn)
    activity({ kind: 'end' })
  }
  if (res.skipped || res.error) return ''
  // The synthesis turn has already had its say; letting it dispatch again is
  // how a coordinator becomes a loop.
  if (opts.silent) return res.text

  await dispatchHandoffs(persona, chat, res.text, task, turn)
  return res.text
}

// Where a reply's trailing `@bot: note` lines go. One line is the Phase 1
// chain: the next bot picks the work up and may pass it on again. A
// coordinator may name several, and gets one last turn to make sense of what
// came back (FR-38). Either way every hop is recorded and counted against the
// same per-task cap, because two models passing work back and forth is the
// fastest way to burn a plan window.
async function dispatchHandoffs(persona: Persona, chat: string, text: string, task: string, turn: string): Promise<void> {
  const plan = planDispatch(text, persona, personas)
  const notice = (t: string) => post(persona, chat, 'note', t, { kind: 'notice', turn })
  // A bot's own thread on the chat page hands nothing on (see handsOffFrom),
  // and says so: the line left at the end of the reply reads as work under way.
  if (!handsOffFrom(chat)) {
    const to = plan.targets.map((t) => t.persona.id)
    if (to.length) {
      await notice(`↪︎ not handed to ${to.join(' or ')}: a reply in a bot's own thread hands nothing on, so ask ${to.length > 1 ? 'each' : to[0]} in its own thread or use a room`)
    }
    return
  }
  if (plan.ignored) await notice(`↪︎ ignored ${plan.ignored} handoff line(s) that weren't at the end of the message`)
  if (!plan.targets.length) return

  const results: string[] = []
  for (const t of plan.targets) {
    const gate = tryHandoff(db, { chat, task, from: persona.id, to: t.persona.id, note: t.note })
    if (!gate.ok) {
      await notice(`↪︎ ${gate.reason}`)
      break
    }
    // Counted from before its notice, which on a chat bridge is a round trip,
    // until it has answered: while it waits there nothing runs in this chat,
    // and a conversation started over meanwhile would get the hop, and the
    // mark it carries.
    hops.push(chat)
    try {
      await notice(`↪︎ handing this to ${t.persona.id}`)
      // The receiving bot answers through its own bridge, so a handoff in a
      // group chat reads as two bots talking rather than one narrating both.
      // Queued on that bot rather than run directly: it may already be
      // mid-turn from a message of its own, and two turns for one bot share
      // its browser profile. Safe to await — a different bot's queue, so this
      // cannot wait on itself.
      const answer = await enqueueTurn(t.persona, chat, `${persona.id} handed this to you: ${t.note}`, task)
      if (answer) results.push(`${t.persona.id}: ${answer}`)
    } finally {
      hops.splice(hops.indexOf(chat), 1)
    }
  }

  // Only a coordinator gets the last word. Giving every bot one would make any
  // two of them a loop with extra steps. Called directly, NOT queued: this runs
  // inside the coordinator's own turn, so queueing it behind itself would wait
  // forever.
  if (!persona.coordinator || results.length < 2) return
  await runTurn(
    persona,
    chat,
    `Here is what you got back. Answer the original request using it, and do not hand this to anyone else.\n\n${results.join('\n\n')}`,
    task,
    { silent: true },
  )
}

function stripAddress(text: string, p: Persona): string {
  return text.replace(new RegExp(`(^|\\s)@?${p.id}\\b[:,]?`, 'i'), ' ').trim() || text
}

let shuttingDown = false
const shutdown = async (code = 0) => {
  if (shuttingDown) return
  shuttingDown = true
  console.log('\nshutting down…')
  scheduler.stop()
  roomHub.stopAll()
  for (const w of watches.values()) w.stop()
  await recordings.stopAll()
  setup.close()
  queue.denyAll('daemon shutting down') // never leave a turn blocked on a dead daemon
  // Denying the open approvals is what lets a parked routine or turn finish;
  // give the ones already running a moment to write their ledger row and
  // their reply, because the database is closed a few lines below and a write
  // into a closed database throws.
  await Promise.all([scheduler.drain(3000), turns.idle(5000)])
  // A turn still running after that dies with the daemon, and nothing would
  // remove its run directory, which holds the pack credentials. One on the
  // API loop or a replay gates by a call in this process, so its directory
  // goes now. A vendor CLI's stays, readable by this user only: it holds the
  // gate hook that CLI may still be calling, which with the daemon gone
  // answers deny, and deleted would answer nothing, which both CLIs take as
  // approval.
  runner.removeRunDirs((a) => a instanceof ApiAdapter || a instanceof ReplayAdapter)
  await Promise.all(speakers.list().map((s) => s.stop().catch(() => {})))
  await hook.close().catch(() => {})
  await api.close().catch(() => {})
  db.close()
  process.exit(code)
}
// Registered BEFORE start(): grammY's start() promise does not resolve while
// polling, so anything after it never runs and Ctrl-C would kill the daemon
// with approvals still parked and the db mid-write.
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
// Started by the desktop shell: when its pipe closes the window is gone, and a
// daemon nobody can see should not keep polling Telegram and firing routines.
// Opt-in, because under launchd/systemd stdin is /dev/null and ends at once.
if (process.env.AGENTDA_EXIT_WITH_PARENT === '1') {
  process.stdin.resume()
  process.stdin.on('end', () => void shutdown())
  process.stdin.on('close', () => void shutdown())
}

scheduler.start()
syncWatches()
// Bridges poll on their own; the daemon stays up for the desktop app and the
// scheduler until a signal arrives.
await new Promise(() => {})
