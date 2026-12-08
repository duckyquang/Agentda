import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ApprovalQueue,
  type ApprovalRequest,
  archivePersona,
  createPersona,
  HookServer,
  DirWatch,
  type LiveChecklist,
  loadPacks,
  type Pack,
  RateLimiter,
  TriggerSecrets,
  verifyWebhook,
  watchPrompt,
  webhookPrompt,
  loadPersonas,
  loadRoutine,
  missingEnv,
  openDb,
  Owners,
  parseHandoffs,
  type Persona,
  refuseReplayOnCodex,
  Scheduler,
  SessionStore,
  setPersonaMode,
  TokenStore,
  transcribe,
  tryHandoff,
  TurnRunner,
  updatePersona,
  voiceConfigFromEnv,
  withPacks,
} from '@agentda/core'
import { ClaudeAdapter } from '@agentda/provider-claude'
import { CodexAdapter } from '@agentda/provider-codex'
import { AnthropicClient, ApiAdapter, GeminiClient, OpenAICompatClient } from '@agentda/provider-api'
import { ReplayAdapter } from '@agentda/watch'
import { connectorPacks, untrustedTools } from '@agentda/mcp-connectors'
import { ControlApi } from './api'
import { createDiscordBridge } from './discord'
import { createSlackBridge } from './slack'
import { Recordings } from './recording'
import { RoomHub } from './rooms'
import { planDispatch, Serial, type Speaker, Speakers } from './routing'
import { createBridge } from './telegram'

const home = process.env.AGENTDA_HOME ?? join(homedir(), '.agentda')
const db = openDb(join(home, 'agentda.db'))
const sessions = new SessionStore(join(home, 'agentda.db'))
const owners = new Owners(db)
// Bot tokens live here rather than in bot.toml: a bot directory is meant to be
// copied and shared, a token is a password.
const tokens = new TokenStore(join(home, 'telegram.json'))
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
  for (const p of connectorPacks({ command: process.execPath, args: [tsxLoader, join(repoRoot, 'packages/mcp-connectors/src/server.ts')] })) byId.set(p.id, p)
  for (const p of loadPacks(...packDirs)) byId.set(p.id, p)
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
}

const readPersonas = () => {
  const packs = allPacks()
  return loadPersonas(botsDir).map((p) => {
    const withThem = withPacks(p, packs)
    for (const n of withThem.packNotices ?? []) console.warn(`${p.id}: ${n}`)
    return withThem
  })
}

let personas = readPersonas()
if (!personas.length) {
  console.error(`no bots found in ${botsDir} — create one with a bot.toml (see docs/quickstart.md)`)
  process.exit(1)
}

// One global pause switch that drops every bot back to Ask instantly (FR-44).
let paused = false
const chatFor = new Map<string, string>() // botId -> last chat, so approvals reach the right thread

// Open approvals, so a desktop client that connects mid-wait still sees them.
const openApprovals = new Map<string, any>()
// The edit-in-place checklist a chat sees while a turn runs, one per bot.
const liveLists = new Map<string, LiveChecklist>()

const queue = new ApprovalQueue(db, {
  timeoutMs: Number(process.env.AGENTDA_APPROVAL_TIMEOUT_MS ?? 30 * 60_000),
  ask: (req) => {
    openApprovals.set(req.id, req)
    api?.emit('approval', { id: req.id, bot: req.bot, tool: req.tool, input: req.input, reason: req.reason })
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
    api?.emit('resolved', { id: req.id, decision: r.decision, source: r.source })
    liveLists.get(req.bot)?.mark(req.tool, r.decision === 'allow' ? 'ok' : 'deny')
    // Whichever bridge posted the card owns it; the others no-op on an id they
    // never saw.
    if (r.source !== 'human-tap') {
      for (const s of speakers.list()) void s.closeCard(req.id, `${r.decision} (${r.source})`)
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

// The MCP server runs as a stdio child of the CLI. Spawned through tsx so it
// runs from source like the rest of the workspace (no build step yet).
const runner = new TurnRunner({
  db,
  sessions,
  queue,
  hook,
  adapters: buildAdapters(),
  isPaused: () => paused,
  guardrails: { perWindow: Number(process.env.AGENTDA_TURNS_PER_WINDOW ?? 60) },
  untrustedTools: untrustedTools(),
  mcpEntries: (p) => ({
    ...(p.agentdaTools && {
      agentda: {
        command: process.execPath,
        args: [tsxLoader, join(repoRoot, 'packages/mcp-agentda/src/index.ts')],
        env: { AGENTDA_BOT_DIR: p.dir, AGENTDA_SCOPE: p.scope.join(':') },
      },
    }),
    ...(p.code && {
      code: {
        command: process.execPath,
        args: [tsxLoader, join(repoRoot, 'packages/mcp-code/src/index.ts')],
        // Rooted at the bot's scope; undo history lives with the bot, not in
        // the repository it is editing.
        env: { AGENTDA_CODE_ROOTS: p.scope.join(':'), AGENTDA_CODE_STATE: join(p.dir, 'code-state'), PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      },
    }),
    ...(p.email && {
      email: {
        command: process.execPath,
        args: [tsxLoader, join(repoRoot, 'packages/mcp-email/src/index.ts')],
        // Mailbox credentials come from the daemon's environment, never from
        // bot files on disk.
        env: Object.fromEntries(
          Object.entries(process.env).filter(([k]) => k.startsWith('AGENTDA_IMAP_') || k.startsWith('AGENTDA_SMTP_')),
        ) as Record<string, string>,
      },
    }),
    ...(p.desktop && {
      desktop: {
        command: process.execPath,
        args: [tsxLoader, join(repoRoot, 'packages/mcp-desktop/src/index.ts')],
        env: {
          // The desktop's own state lives with the bot, so a login it does
          // survives the container it was done in.
          AGENTDA_DESKTOP_STATE: join(p.dir, 'desktop'),
          AGENTDA_DESKTOP_CONTAINER: `agentda-desktop-${p.id}`,
          ...(process.env.AGENTDA_DESKTOP_IMAGE ? { AGENTDA_DESKTOP_IMAGE: process.env.AGENTDA_DESKTOP_IMAGE } : {}),
          PATH: process.env.PATH ?? '',
        },
      },
    }),
    ...(p.browser && {
      browser: {
        command: process.execPath,
        args: [tsxLoader, join(repoRoot, 'packages/mcp-browser/src/index.ts')],
        env: {
          AGENTDA_BROWSER_PROFILE: join(p.dir, 'browser-profile'),
          AGENTDA_BROWSER_SURFACE: p.browserSurface,
          // Where to send screencast frames, so the desktop can watch a shadow
          // session and take it over mid-run.
          AGENTDA_PREVIEW_URL: api.previewUrl(p.id),
        },
      },
    }),
  }),
})

// API providers register only when their key is present, so a bot naming one
// it cannot reach fails with "no adapter" rather than a confusing auth error.
function buildAdapters(): Map<string, any> {
  const m = new Map<string, any>([
    ['claude', new ClaudeAdapter()],
    ['codex', new CodexAdapter()],
    // Replay is a provider like any other, which is what puts a recorded step
    // through the same gate a model's tool call goes through.
    ['replay', new ReplayAdapter()],
  ])
  const model = (fallback: string) => process.env.AGENTDA_API_MODEL ?? fallback
  if (process.env.ANTHROPIC_API_KEY) {
    m.set('anthropic-api', new ApiAdapter(new AnthropicClient({ apiKey: process.env.ANTHROPIC_API_KEY, model: model('claude-sonnet-5') }), 'anthropic-api'))
  }
  if (process.env.OPENAI_API_KEY) {
    m.set('openai-api', new ApiAdapter(new OpenAICompatClient('openai-api', { baseUrl: 'https://api.openai.com/v1', apiKey: process.env.OPENAI_API_KEY, model: model('gpt-5.2') }), 'openai-api'))
  }
  if (process.env.XAI_API_KEY) {
    m.set('xai-api', new ApiAdapter(new OpenAICompatClient('xai-api', { baseUrl: 'https://api.x.ai/v1', apiKey: process.env.XAI_API_KEY, model: model('grok-4') }), 'xai-api'))
  }
  if (process.env.GEMINI_API_KEY) {
    m.set('gemini-api', new ApiAdapter(new GeminiClient({ apiKey: process.env.GEMINI_API_KEY, model: model('gemini-3-pro') }), 'gemini-api'))
  }
  // Local models cost nothing and need no key, so they are always available if
  // the user points at an Ollama server.
  m.set('ollama', new ApiAdapter(new OpenAICompatClient('ollama', {
    baseUrl: process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434/v1',
    model: process.env.OLLAMA_MODEL ?? 'llama3.1:8b',
  }), 'ollama'))
  return m
}

// What a desktop message does, shared with the mic so both take exactly the
// same path — including answering an open card.
function sendToBot(botId: string, text: string): void {
  const p = personas.find((x) => x.id === botId)
  if (!p) return api.emit('message-out', { bot: botId, text: `no bot named ${botId}` })
  // Same rule as chat: type "yes" at an open card and it answers the card
  // (FR-21). The desktop has buttons too, but the composer is where your hands
  // already are.
  const answered = queue.answerByText(text, { chat: `desktop:${botId}` })
  if (answered) {
    return api.emit('message-out', {
      bot: p.id,
      text: answered.amendment
        ? `Sent back for a change: ${answered.amendment} — expect a revised ${answered.tool} card.`
        : `${answered.decision === 'allow' ? 'Approved' : 'Denied'} — ${answered.tool}.`,
    })
  }
  // Deliberately not awaited: the turn may pause on an approval for as long as
  // the human takes, and the UI shows that card meanwhile. Same path as a chat
  // message, so the desktop gets handoffs and provider notices too.
  void enqueueTurn(p, `desktop:${botId}`, text, randomUUID())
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
          void enqueueTurn(p, chatFor.get(p.id) ?? `desktop:${p.id}`, watchPrompt(t, w.root, files), `trigger:${t.id}:${randomUUID()}`, {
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
  runTurn: (p, chat, prompt, task) => enqueueTurn(p, chat, prompt, task, { silent: true }),
  notice: async (lead, chat, text) => {
    if (lead) await say(lead, chat, text)
    else api.emit('message-out', { bot: 'room', text })
  },
  emit: (event, data) => api?.emit(event, data),
})
for (const e of roomHub.load().errors) console.warn(`room skipped: ${e}`)

const api = new ControlApi({
  db,
  queue,
  personas: () => personas,
  pending: () => [...openApprovals.values()],
  setMode: (botId, mode) => {
    const p = personas.find((x) => x.id === botId)
    if (p) setPersonaMode(p, mode)
  },
  pause: (on) => {
    paused = on
    if (on) queue.denyAll('paused by the owner')
  },
  isPaused: () => paused,
  createBot: (spec) => {
    const p = createPersona(botsDir, spec)
    personas = readPersonas()
    api.emit('bots', { changed: p.id })
    return p
  },
  updateBot: (botId, patch) => {
    const p = personas.find((x) => x.id === botId)
    if (!p) throw new Error(`no bot named ${botId}`)
    const next = updatePersona(p, patch)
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
      missing: missingEnv(p),
      outbound: p.servers.flatMap((s) => s.outbound),
    }))
  },
  reload: () => {
    personas = readPersonas()
    syncBridges()
    syncWatches()
    api.emit('bots', { changed: null })
    return personas.length
  },
  // The desktop mic goes through the same transcriber as a Telegram voice note
  // (ADR 0004), then down the same path as typing it.
  voiceNote: async (botId, audio) => {
    const text = await transcribe(audio, voiceConfigFromEnv())
    api.emit('message-in', { bot: botId, text })
    sendToBot(botId, text)
    return text
  },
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
    void enqueueTurn(p, chatFor.get(p.id) ?? `desktop:${p.id}`, webhookPrompt(t, headers, body), `trigger:${t.id}:${randomUUID()}`, {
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
  },
})
await api.listen()
console.log(`desktop UI at ${api.url()}`)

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
    logDropped: (userId: string, why: string) => console.warn(`dropped update from ${userId}: ${why}`),
    // NOT awaited, and this is load-bearing. A chat bridge delivers updates one
    // at a time: while its handler waits for a turn, it cannot deliver the
    // Approve tap that same turn is waiting for, so every gated action would
    // time out to deny with the human staring at a card that does nothing.
    onMessage: async (persona: Persona, chat: string, text: string) => {
      // A chat bound to a room talks to the whole room, unless the message
      // opens by addressing one bot by name.
      const room = roomHub.log.boundRoom(chat)
      if (room && !new RegExp(`^\\s*@?${persona.id}\\b`, 'i').test(text)) {
        try {
          roomHub.post(room, chat, text)
          return
        } catch (err) {
          console.warn(`room ${room}: ${(err as Error).message}`)
        }
      }
      void enqueueTurn(persona, chat, stripAddress(text, persona), randomUUID())
    },
    onCommand: (cmd: string, args: string, chat: string, reply: (s: string) => Promise<void>) =>
      handleCommand(cmd, args, chat, reply),
  }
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
    onMessage: async (persona, chat, text) => {
      note(chat)
      await host.onMessage(persona, chat, text)
    },
    onCommand: async (cmd, args, chat, reply) => {
      note(chat)
      await host.onCommand(cmd, args, chat, reply)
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
  const bridge = createBridge({ token: botToken, voice: voiceConfigFromEnv(), ...withRoute(holder, bridgeHost(bound)) })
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

async function handleCommand(cmd: string, args: string, chat: string, reply: (s: string) => Promise<void>): Promise<void> {
  if (cmd === 'room' || cmd === 'rooms') return roomHub.command(args, chat, reply)
  if (cmd === 'mode') {
    const [botId, mode] = args.split(/\s+/)
    const p = personas.find((x) => x.id === botId)
    if (!p || (mode !== 'ask' && mode !== 'auto')) return reply('usage: /mode <bot> ask|auto')
    setPersonaMode(p, mode)
    return reply(
      mode === 'auto'
        ? `${p.id} is now in AUTO mode. It will run gated actions without asking, except: ${p.policy.alwaysAsk.join(', ')}. Everything is still audited, budgets still apply, and /pause drops it back to Ask.`
        : `${p.id} is back in ASK mode.`,
    )
  }
  if (cmd === 'pause') {
    paused = true
    queue.denyAll('paused by the owner')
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
    if (!p) return reply('usage: /record <bot> <url>  ·  /record stop <bot> <name>')
    if (botId === 'stop') return reply('usage: /record stop <bot> <name>')
    try {
      await recordings.start(p, rest[0])
      return reply(`Recording ${p.id}. A browser window is open on this machine — do the task once, then send /record stop ${p.id} <name>.`)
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
    const platform = speakers.platforms()[0]
    if (!platform) return reply('no chat bridge is running, so there is nothing to invite anyone to')
    return reply(
      `Invite code for a ${role}: ${owners.mintCode(platform, role)}\n` +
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
  if (cmd === 'reload') {
    personas = readPersonas()
    syncBridges()
    syncWatches()
    return reply(`reloaded ${personas.length} bot(s)`)
  }
  return reply(
    'commands: /bots /room /triggers /mode <bot> ask|auto /pause /resume /audit /members /invite [member|approver|owner] /routines /record <bot> <url> /stop-recording <bot> <name> /reload',
  )
}

const scheduler = new Scheduler(
  db,
  () => personas,
  async (persona, routineId, prompt) => {
    // This bot's own chat only. Falling back to whatever chat some other bot
    // last used posts one bot's routine output into another bot's thread.
    const chat = chatFor.get(persona.id)
    // Nowhere to post is not success. Recording it as done would put a green
    // row in the ledger for a routine that never ran, and the ledger is the
    // only reason to believe at-most-once means anything.
    if (!chat) {
      return { status: 'error' as const, detail: 'no chat to post to yet — message this bot once so it knows where to reply' }
    }
    const routine = persona.routines.find((r) => r.id === routineId)
    const refusal = routine?.steps ? refuseReplayOnCodex(persona) : undefined
    if (refusal) return { status: 'error' as const, detail: refusal }

    // Same path as a chat message, so a routine gets the live checklist, the
    // activity stream, and handoffs, and so chatFor is set for the approval
    // card this run may raise. Awaited here — unlike a chat message — because
    // the ledger row is the outcome of this run.
    await enqueueTurn(persona, chat, prompt, `${routineId}:${randomUUID()}`, {
      scheduled: true,
      // A routine with a recorded script replays it; one without is a prompt,
      // as routines have always been.
      ...(routine?.steps ? { replay: replayOptions(persona, routine.steps) } : {}),
    })
    return { status: 'done' as const }
  },
)

// Turns for one bot run one at a time, and never on the caller's stack.
//
// Off the stack, because a chat bridge that awaits a turn cannot deliver the
// button press the turn is blocked on. One at a time, because two turns for the
// same bot share one browser profile and one memory directory, and Chromium
// will not open a profile twice.
const turns = new Serial()
// A recording holds the bot's browser profile, so it takes the bot's turn slot
// like anything else that runs for that bot.
const recordings = new Recordings()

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

function enqueueTurn(
  persona: Persona,
  chat: string,
  input: string,
  task: string,
  opts: { scheduled?: boolean; replay?: unknown; silent?: boolean; untrusted?: boolean } = {},
): Promise<string> {
  const queued = turns.run(persona.id, () => {
    if (recordings.has(persona.id)) {
      return Promise.resolve(`${persona.id} is recording a routine right now — stop the recording first.`).then((m) => {
        void say(persona, chat, m)
        return m
      })
    }
    return runTurn(persona, chat, input, task, opts)
  })
  void queued.catch((err: Error) => say(persona, chat, `error: ${err.message}`))
  return queued
}

// One turn, plus the handoff chain it may start. A bot ends its turn with
// `@other: do X` to pass work along; every hop is visible in the thread and
// counted against the per-task cap, so two bots cannot ping-pong forever.
async function runTurn(
  persona: Persona,
  chat: string,
  input: string,
  task: string,
  opts: { silent?: boolean; scheduled?: boolean; replay?: unknown; untrusted?: boolean } = {},
): Promise<string> {
  chatFor.set(persona.id, chat)
  // The desktop renders a live checklist off these, so they are emitted as the
  // turn happens rather than summarised at the end. Chat gets the same thing as
  // one message edited in place.
  api.emit('activity', { bot: persona.id, kind: 'start' })
  const list = speakers.for(persona.id, chat)?.checklist(chat, `${persona.id} is working on it…`)
  if (list) liveLists.set(persona.id, list)
  const res = await runner
    .run(persona, chat, input, {
      scheduled: opts.scheduled,
      untrustedInput: opts.untrusted,
      ...(opts.replay ? { provider: 'replay', adapterOptions: { replay: opts.replay } } : {}),
      onEvent: (e) => {
        if (e.type === 'result') sessionOwner.set(e.sessionId, persona.id)
        if (e.type === 'tool_call') {
          api.emit('activity', { bot: persona.id, kind: 'tool', name: e.name })
          list?.add(e.name)
        }
        if (e.type === 'warning') {
          api.emit('activity', { bot: persona.id, kind: 'warning', text: e.message })
          list?.add(e.message, 'deny')
        }
      },
    })
    .finally(async () => {
      api.emit('activity', { bot: persona.id, kind: 'end' })
      liveLists.delete(persona.id)
      await list?.finish()
    })
  for (const n of res.notices ?? []) await say(persona, chat, n) // e.g. a provider switch
  if (res.skipped) {
    await say(persona, chat, `(skipped: ${res.skipped})`)
    return ''
  }
  if (res.error) {
    await say(persona, chat, `${res.error.kind}: ${res.error.hint ?? res.error.message}`)
    return ''
  }
  await say(persona, chat, res.text || '(no reply)')
  if (res.memoryNotice) await say(persona, chat, res.memoryNotice)
  // The synthesis turn has already had its say; letting it dispatch again is
  // how a coordinator becomes a loop.
  if (opts.silent) return res.text

  await dispatchHandoffs(persona, chat, res.text, task)
  return res.text
}

// Where a reply's trailing `@bot: note` lines go. One line is the Phase 1
// chain: the next bot picks the work up and may pass it on again. A
// coordinator may name several, and gets one last turn to make sense of what
// came back (FR-38). Either way every hop is recorded and counted against the
// same per-task cap, because two models passing work back and forth is the
// fastest way to burn a plan window.
async function dispatchHandoffs(persona: Persona, chat: string, text: string, task: string): Promise<void> {
  const plan = planDispatch(text, persona, personas)
  if (plan.ignored) {
    await say(persona, chat, `↪︎ ignored ${plan.ignored} handoff line(s) that weren't at the end of the message`)
  }
  for (const name of plan.unknown) await say(persona, chat, `↪︎ there is no bot called ${name}`)
  if (!plan.targets.length) return

  const results: string[] = []
  for (const t of plan.targets) {
    const gate = tryHandoff(db, { chat, task, from: persona.id, to: t.persona.id, note: t.note })
    if (!gate.ok) {
      await say(persona, chat, `↪︎ ${gate.reason}`)
      break
    }
    await say(persona, chat, `↪︎ handing this to ${t.persona.id}`)
    // The receiving bot answers through its own bridge, so a handoff in a group
    // chat reads as two bots talking rather than one narrating both. Queued on
    // that bot rather than run directly: it may already be mid-turn from a
    // message of its own, and two turns for one bot share its browser profile.
    // Safe to await — a different bot's queue, so this cannot wait on itself.
    const answer = await enqueueTurn(t.persona, chat, `${persona.id} handed this to you: ${t.note}`, task)
    if (answer) results.push(`${t.persona.id}: ${answer}`)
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
  queue.denyAll('daemon shutting down') // never leave a turn blocked on a dead daemon
  // Denying the open approvals is what lets a parked routine finish; give the
  // ones already running a moment to write their ledger row, because the
  // database is closed a few lines below and a write into a closed database
  // throws.
  await scheduler.drain(3000)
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
