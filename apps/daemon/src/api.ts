import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { amendmentReason, parseApprovalReply, safeMemoryName } from '@agentda/core'
import type { ApprovalQueue, ApprovalRequest, ChatMessage, Db, Persona, PersonaPatch, Room, RoomMessage, RoomSpec, RoutineRun } from '@agentda/core'
import type { Schedule } from './schedule'
import type { Setup } from './setup'

// An open approval as a page is shown it. replaces: what the memory file a
// memory_write would replace holds now.
export type Card = ApprovalRequest & { replaces?: string }

// The routine a turn runs for, as the turn under way and what it leaves in
// its bot's thread carry it, so the page can say which one it was and when:
// the slot it ran for, the zone its time is in if it names one, and whether
// it ran late or a person asked for it. readsOnly: the brief the page sets
// and runs, rather than a routine of the bot.toml's that shares its id.
export type RoutineMeta = RoutineRun & { id: string; tz?: string; readsOnly?: boolean }

// Loopback-only control API for the desktop app.
//
// Bound to 127.0.0.1 and gated on a bearer token: anything else on the machine
// could otherwise read the audit log and, worse, answer approvals. Same
// reasoning as the gate's own server.
export interface ApiDeps {
  // The daemon keeps one across restarts, so an open page and the link it
  // printed keep working. Without one the API makes its own for this run.
  token?: string
  db: Db
  queue: ApprovalQueue
  personas: () => Persona[]
  pending: () => ApprovalRequest[]
  // Fire-and-forget: a turn can wait minutes on a human, so the reply comes
  // back over the event stream rather than holding an HTTP request open.
  // literal: the text goes to the model even when it reads like an answer to
  // an open approval card. clientId comes back on the logged message, so the
  // page can match it to the one it drew before the server answered. card:
  // the card the person was reading, which a typed answer is for.
  send: (botId: string, text: string, opts?: { literal?: boolean; clientId?: string; card?: string }) => void
  // The setup page's routes. Optional so a client built before it constructs.
  setup?: Setup
  // The chat page's Scheduled view, under the setup routes: the bot in view's
  // routines, and the morning brief to turn on, move, remove or run now.
  schedule?: Schedule
  // A bot's desktop thread as the daemon logged it. busy: a turn of this bot
  // runs or waits, in any chat. running: the turn under way in this thread,
  // if any, with its tool steps, the text streamed so far, the seq of the
  // newest of its activity events these hold, and the routine it runs for.
  // clear() starts a new conversation and throws while a turn is running.
  // peek() is what the chat page's picker shows of the thread: busy there
  // means a turn runs in it, last is the id of its newest message that counts
  // as unread (ChatLog.newest), and brief that the thread's newest message is
  // the morning brief's reply.
  chat?: {
    read: (botId: string) => {
      messages: ChatMessage[]
      busy: boolean
      running?: { turn: string; steps: { name: string; input?: unknown; ok?: boolean }[]; text: string; seq: number; routine?: RoutineMeta }
    }
    clear: (botId: string) => number
    peek: (botId: string) => { busy: boolean; last: number | null; brief?: boolean }
  }
  // What a voice note from the desktop mic says. It only transcribes: the
  // route sends what was heard the way /api/send sends typed words, except
  // that a recording that names no card is words for the bot.
  voiceNote: (botId: string, audio: Buffer) => Promise<string>
  setMode: (botId: string, mode: 'ask' | 'auto') => void
  pause: (on: boolean) => void
  isPaused: () => boolean
  // Persona management (PLAN Phase 2). The daemon owns the files; the API is
  // just the door the desktop app knocks on.
  createBot: (spec: { id: string; name?: string } & PersonaPatch) => Persona
  updateBot: (botId: string, patch: PersonaPatch) => Persona
  archiveBot: (botId: string) => string
  setToken: (botId: string, token: string) => void
  clearToken: (botId: string) => void
  tokenIds: () => string[]
  // Re-read the bot directories: the files are the truth, and people edit them
  // by hand while the daemon is up.
  reload: () => number
  // Tool packs available to install on a bot, with what each still needs.
  packs: () => { id: string; name: string; description: string; docs?: string; verified?: string; missing: string[]; outbound: string[] }[]
  // Watch-and-learn: record what the human does, then replay it.
  recordings: () => { bot: string; startedAt: string; steps: number }[]
  startRecording: (botId: string, url?: string) => Promise<void>
  stopRecording: (botId: string, routineId: string, cron: string) => Promise<{ path: string; steps: number; notes: string[] }>
  discardRecording: (botId: string) => Promise<boolean>
  // The recorded script behind a routine, so the human can read it before
  // turning it on — and say that they have.
  routineSteps: (botId: string, routineId: string) => { path: string; source: string } | undefined
  reviewRoutine: (botId: string, routineId: string, reviewed: boolean) => void
  // Rooms: group chats where bots discuss with each other. Optional so a
  // client built before rooms still constructs.
  rooms?: {
    list: () => { id: string }[]
    // The rooms whose room.toml no longer loads, by folder, with why.
    broken?: () => { id: string; why: string }[]
    messages: (id: string, limit?: number) => RoomMessage[]
    board: (id: string) => string
    post: (id: string, text: string) => string // returns the discussion id
    stop: (id: string) => boolean
    // With no id, the room is named from its name, as the chat page makes one.
    create: (spec: Omit<RoomSpec, 'id'> & { id?: string }) => Room
    // Starts the panel's conversation with the room over. Throws, with words
    // for the person, while the room is still talking.
    reset: (id: string) => void
  }
  // Event triggers: fires a bot's webhook trigger. Returns an HTTP status and
  // message; the route itself authenticates with the trigger's secret, not the
  // control token, because the caller is GitHub or Stripe, not the app.
  // Every trigger with its webhook URL and secret, for the app only.
  triggers?: () => unknown[]
  webhook?: (bot: string, trigger: string, req: { headers: Record<string, string | string[] | undefined>; body: Buffer }) => Promise<{ status: number; message: string }>
}

// What the browser server is told to do next. Frames flow one way; this is the
// only thing that flows back.
export type BrowserControl = 'take-over' | 'hand-back' | null

const UI_DIR = fileURLToPath(new URL('../../desktop/ui', import.meta.url))

const TOO_LATE = 'that card was answered, ran out of time or was withdrawn before this reached it, so this answer was not used'

// How long the link --open hands the browser stays good. Long enough for a
// browser that has to start first, on a slow machine; a link nobody opened
// in that time is no use to anyone after it.
const TICKET_MS = 2 * 60_000

const ALLOWED_HOSTS = [
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
  ...(process.env.AGENTDA_API_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean),
]

// The pages run their own script and style and nothing else. Each response
// gets a fresh nonce, written onto the page's own <script> and <style> tags,
// so markup that ends up in the page some other way (a bot's reply, an email
// subject) cannot run, and nothing loads from anywhere but here.
const csp = (nonce: string) =>
  [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    // Both pages put style="" on elements they build. An attribute cannot
    // carry a nonce, and styling cannot reach anything img-src forbids.
    "style-src-attr 'unsafe-inline'",
    // The bot-screen preview is a data: JPEG.
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')

export class ControlApi {
  readonly token: string
  // A separate, narrower secret per bot, handed to that bot's browser server so
  // it can post frames. It is NOT the control token: the browser server is a
  // subprocess of the provider CLI running the bot's own turn, so a bot that
  // got hold of the control token could answer its own approvals.
  private previewTokens = new Map<string, string>()
  private server: Server
  private port = 0
  private listeners = new Set<(event: string, data: unknown) => void>()
  // Open SSE responses, so shutdown can end them: server.close() waits for
  // active connections, and an event stream never ends on its own.
  private streams = new Set<import('node:http').ServerResponse>()
  // Per-bot browser control, read by the browser server as it works. Take over
  // stops the bot touching the page and puts the window on screen; hand back
  // gives it to the bot again.
  private browserControl = new Map<string, BrowserControl>()
  // The ticket in the link --open hands the browser. Kept once used, so a
  // second try is told it was used rather than that it expired.
  private ticket?: { value: string; until: number; used: boolean }

  constructor(private deps: ApiDeps) {
    this.token = deps.token ?? randomBytes(24).toString('hex')
    this.server = createServer((req, res) => void this.handle(req, res).catch((err) => {
      // A thrown handler must answer the request and leave the daemon standing.
      // Only a body over the cap has a status of its own: any other an error
      // carries came from somewhere else, and a vendor's 401 passed on would
      // lock the page out.
      try {
        if (!res.headersSent) res.writeHead((err as { status?: number }).status === 413 ? 413 : 500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: (err as Error).message }))
      } catch {
        // client already gone
      }
    }))
  }

  private async handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const json = (code: number, body: unknown) =>
        res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body))

      // Event-trigger webhooks (SPEC T3). Before the host and token checks on
      // purpose: the caller is GitHub or Stripe through a tunnel, so it neither
      // knows the control token nor uses a loopback Host header. It is
      // authenticated by the trigger's own secret instead, and reaches nothing
      // but "start this bot's turn with this payload as untrusted data".
      const hookRoute = /^\/hooks\/([\w-]+)\/([\w-]+)$/.exec(url.pathname)
      if (hookRoute) {
        if (!this.deps.webhook) return void json(404, { error: 'no triggers' })
        if (req.method !== 'POST') return void json(405, { error: 'POST only' })
        const chunks: Buffer[] = []
        let size = 0
        for await (const c of req) {
          size += (c as Buffer).length
          if (size > 1_000_000) {
            // Answer and hang up: otherwise the sender keeps streaming a body
            // nobody will read, and the socket stays open until it gives up.
            res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ error: 'payload too large' }))
            req.destroy()
            return
          }
          chunks.push(c as Buffer)
        }
        const r = await this.deps.webhook(hookRoute[1], hookRoute[2], { headers: req.headers, body: Buffer.concat(chunks) })
        return void json(r.status, { message: r.message })
      }

      // Only names we expect may talk to us. Without this a page on the open
      // internet could DNS-rebind to 127.0.0.1 and then answer approvals — the
      // gate's own server avoids that with a random port plus a path secret,
      // and this one needs the equivalent.
      //
      // Loopback by default. A cloud box or a tailnet address has to be named
      // explicitly, because a wildcard here is how a private daemon becomes a
      // public one by accident.
      const host = (req.headers.host ?? '').split(':')[0]
      if (host && !ALLOWED_HOSTS.includes(host)) {
        return void json(403, { error: `this daemon only answers to ${ALLOWED_HOSTS.join(', ')} — set AGENTDA_API_HOSTS to add one` })
      }

      // The browser asks for this on its own and has no token to offer; a 401
      // here is a red console error on every page load for nothing.
      if (req.method === 'GET' && url.pathname === '/favicon.ico') return void res.writeHead(204).end()

      // Both pages are served without the token. Each is markup and script
      // with nothing secret in it: the token is in the link the daemon
      // printed, never in a page, and every route a page calls still asks for
      // it, but the one below that trades a ticket for it. Served openly, a
      // bookmark or a reload that lost its ?token= gets a page that can say
      // which link to open, where a 401 would be a blank window, and the
      // control panel needs no token in its address: it reads the one the
      // chat page keeps for the tab.
      if (req.method === 'GET' && url.pathname === '/') return this.page(res, 'chat.html')
      if (req.method === 'GET' && (url.pathname === '/advanced' || url.pathname === '/index.html')) return this.page(res, 'index.html')

      // The page --open opens trades its ticket for the token here: before the
      // token check, since it has none yet, and after the Host check, so a
      // rebinding page cannot. Spent only by this POST from the page's own
      // script, so a prefetch or a link preview that loads the page leaves it.
      if (req.method === 'POST' && url.pathname === '/api/ticket') {
        const given = String((await readBody(req)).ticket ?? '')
        const t = this.ticket
        if (t?.used && given === t.value) return void json(410, { error: 'that link was already used', kind: 'used' })
        if (!t || given !== t.value || Date.now() > t.until) return void json(410, { error: 'that link has expired', kind: 'expired' })
        t.used = true
        return void json(200, { token: this.token })
      }

      // EventSource cannot set headers, so the stream authenticates by query
      // param. Same secret either way.
      const presented = req.headers.authorization?.replace(/^Bearer /, '') ?? url.searchParams.get('token')

      // Bot-scoped preview credentials, checked before the control token so a
      // browser server never needs one. They reach these two routes for their
      // own bot and nothing else.
      const previewRoute = /^\/api\/preview\/([\w-]+)(\/control)?$/.exec(url.pathname)
      const previewBot = previewRoute?.[1]
      const scoped = !!previewBot && presented === this.previewTokens.get(previewBot)

      if (!scoped && presented !== this.token) return void json(401, { error: 'unauthorized' })

      // Connecting a model and services from the page. Before the shared POST
      // block below, which reads the body for routes that all want it.
      if (url.pathname === '/api/setup' || url.pathname.startsWith('/api/setup/')) {
        const setup = this.deps.setup
        if (!setup) return void json(404, { error: 'not found' })
        const path = url.pathname.slice('/api/setup'.length)
        const keyRoute = /^\/provider\/([\w-]+)$/.exec(path)
        // The bot the page has in view. Removing a key and connecting GitHub or
        // Google are about the machine, and take none.
        const bot = url.searchParams.get('bot') || undefined
        try {
          if (req.method === 'GET' && path === '') return void json(200, await setup.status(bot))
          if (req.method === 'POST' && path === '/check') return void json(200, await setup.check(bot))
          if (req.method === 'POST' && path === '/provider') {
            const body = await readBody(req)
            return void json(200, await setup.saveKey(String(body.provider ?? ''), String(body.key ?? ''), bot))
          }
          if (req.method === 'POST' && path === '/use') {
            const body = await readBody(req)
            return void json(200, await setup.use(String(body.provider ?? ''), body.model ? String(body.model) : undefined, bot))
          }
          if (req.method === 'POST' && path === '/bot') return void json(200, setup.newBot(bot, await readBody(req)))
          const sched = /^\/schedule(?:\/([\w-]+)(\/run)?)?$/.exec(path)
          if (sched && this.deps.schedule) {
            const [, id, run] = sched
            if (req.method === 'GET' && !id) return void json(200, this.deps.schedule.list(bot))
            if (req.method === 'POST' && id && !run) return void json(200, this.deps.schedule.set(bot, id, await readBody(req)))
            if (req.method === 'DELETE' && id && !run) return void json(200, this.deps.schedule.remove(bot, id))
            if (req.method === 'POST' && id && run) return void json(200, this.deps.schedule.run(bot, id))
          }
          if (req.method === 'DELETE' && keyRoute) return void json(200, setup.removeKey(keyRoute[1]))
          if (req.method === 'POST' && path === '/github') return void json(200, await setup.connectGithub(String((await readBody(req)).token ?? '')))
          if (req.method === 'DELETE' && path === '/github') return void json(200, setup.disconnectGithub())
          if (req.method === 'POST' && path === '/google/client') return void json(200, setup.saveGoogleClient(await readBody(req)))
          if (req.method === 'POST' && path === '/google/connect') return void json(200, await setup.connectGoogle())
          if (req.method === 'DELETE' && path === '/google') return void json(200, setup.disconnectGoogle(url.searchParams.get('client') === '1'))
        } catch (err) {
          // 409 is the one status setup chooses: a value from the environment
          // that the page cannot remove. 413 is a body over the cap, as on
          // every route. Anything else the person can fix.
          const e = err as Error & { status?: number; kind?: string; field?: string }
          return void json(e.status === 409 || e.status === 413 ? e.status : 400, { error: e.message, ...(e.kind && { kind: e.kind }), ...(e.field && { field: e.field }) })
        }
        return void json(404, { error: 'not found' })
      }

      const chatRoute = /^\/api\/chat\/([\w-]+)$/.exec(url.pathname)
      if (chatRoute && this.deps.chat) {
        const bot = chatRoute[1]
        if (!this.deps.personas().some((p) => p.id === bot)) return void json(404, { error: `no bot called ${bot}` })
        if (req.method === 'GET') {
          // The cards waiting in this thread, which are the ones a reply typed
          // here answers, and not this bot's from a chat bridge.
          const pending = this.deps.pending().filter((r) => r.chat === `desktop:${bot}`).map((r) => this.card(r))
          return void json(200, { ...this.deps.chat.read(bot), pending })
        }
        if (req.method === 'DELETE') {
          try {
            return void json(200, { cleared: this.deps.chat.clear(bot) })
          } catch (err) {
            return void json(409, { error: (err as Error).message })
          }
        }
        return void json(405, { error: 'GET or DELETE' })
      }

      // What the chat page's picker shows: counts, never a card's contents.
      if (req.method === 'GET' && url.pathname === '/api/chats' && this.deps.chat) {
        const chat = this.deps.chat
        const open = this.deps.pending()
        const first = this.deps.setup?.defaultId()
        return void json(200, {
          bots: this.deps.personas().map((p) => ({
            id: p.id,
            name: p.name,
            provider: p.provider,
            default: p.id === first,
            // Counted as the chat route counts them: the cards a reply typed in
            // this bot's thread answers.
            waiting: open.filter((r) => r.chat === `desktop:${p.id}`).length,
            ...chat.peek(p.id),
          })),
        })
      }

      const botRoute = /^\/api\/bots\/([\w-]+)(\/token)?$/.exec(url.pathname)

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return void json(200, {
          paused: this.deps.isPaused(),
          bots: this.deps.personas().map((p) => ({
            id: p.id,
            name: p.name,
            mode: p.policy.mode,
            provider: p.provider,
            providers: p.providers.map((x) => x.provider),
            tools: { browser: p.browser, email: p.email, memory: p.agentdaTools },
            ownIdentity: this.deps.tokenIds().includes(p.id),
          })),
          pending: this.deps.pending().map((r) => this.card(r)),
        })
      }

      // Everything the persona editor needs, including the prompt, which is a
      // file rather than a config key.
      if (req.method === 'GET' && botRoute && !botRoute[2]) {
        const p = this.deps.personas().find((x) => x.id === botRoute[1])
        if (!p) return void json(404, { error: 'no such bot' })
        return void json(200, {
          id: p.id,
          name: p.name,
          dir: p.dir,
          mode: p.policy.mode,
          prompt: p.prompt,
          providers: p.providers.map((x) => x.provider),
          model: p.model ?? '',
          allowMeteredFailover: p.allowMeteredFailover,
          agentdaTools: p.agentdaTools,
          browser: p.browser,
          browserSurface: p.browserSurface,
          email: p.email,
          scope: p.scope,
          autoApprove: p.policy.autoApprove,
          alwaysAsk: p.policy.alwaysAsk,
          dailyTurnCap: p.dailyTurnCap ?? null,
          weeklyTurnCap: p.weeklyTurnCap ?? null,
          packs: p.packs,
          packNotices: p.packNotices ?? [],
          routines: p.routines,
          ownIdentity: this.deps.tokenIds().includes(p.id),
        })
      }

      const recordRoute = /^\/api\/record\/([\w-]+)$/.exec(url.pathname)
      if (recordRoute) {
        const bot = recordRoute[1]
        if (req.method === 'GET') return void json(200, { recording: this.deps.recordings().find((r) => r.bot === bot) ?? null })
        const body = await readBody(req)
        try {
          if (req.method === 'DELETE') return void json(200, { discarded: await this.deps.discardRecording(bot) })
          if (body.action === 'stop') {
            return void json(200, await this.deps.stopRecording(bot, String(body.routine ?? 'recorded'), String(body.cron ?? '0 9 * * 1')))
          }
          await this.deps.startRecording(bot, body.url ? String(body.url) : undefined)
          return void json(200, { recording: true })
        } catch (err) {
          return void json(400, { error: (err as Error).message })
        }
      }

      const routineRoute = /^\/api\/routines\/([\w-]+)\/([\w-]+)$/.exec(url.pathname)
      if (routineRoute) {
        const [, bot, routine] = routineRoute
        if (req.method === 'GET') {
          const steps = this.deps.routineSteps(bot, routine)
          return steps ? void json(200, steps) : void json(404, { error: 'that routine has no recorded steps' })
        }
        if (req.method === 'POST') {
          const body = await readBody(req)
          try {
            this.deps.reviewRoutine(bot, routine, body.reviewed !== false)
            return void json(200, { ok: true })
          } catch (err) {
            return void json(400, { error: (err as Error).message })
          }
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/packs') {
        return void json(200, { packs: this.deps.packs() })
      }

      // Routine history: at-most-once firing is only believable if you can see
      // what actually fired.
      if (req.method === 'GET' && url.pathname === '/api/routines') {
        const bot = url.searchParams.get('bot')
        const rows = bot
          ? this.deps.db
              .prepare('SELECT * FROM routine_runs WHERE bot = ? ORDER BY ran_at DESC LIMIT 100')
              .all(bot)
          : this.deps.db.prepare('SELECT * FROM routine_runs ORDER BY ran_at DESC LIMIT 100').all()
        return void json(200, { rows })
      }

      if (req.method === 'DELETE' && botRoute) {
        if (botRoute[2]) {
          this.deps.clearToken(botRoute[1])
          return void json(200, { ok: true })
        }
        // Archived, not deleted: a bot's memory is the user's own writing.
        try {
          return void json(200, { archivedTo: this.deps.archiveBot(botRoute[1]) })
        } catch (err) {
          return void json(400, { error: (err as Error).message })
        }
      }

      // Bot-screen preview (PLAN Phase 2). The browser runs inside an MCP
      // server the CLI spawned, not in the daemon, so frames come to us rather
      // than us reaching into it. JPEG bytes straight through: re-encoding a
      // screencast frame to JSON would cost more than the frame is worth.
      if (previewRoute && req.method === 'POST' && !previewRoute[2]) {
        // CDP hands us base64 JPEG already, so it travels as-is: decoding it
        // here only to re-encode it for the browser would be work for nobody.
        // Read to the end past the cap as well: a body left half read holds
        // its connection, and the next request sent down it is never answered.
        let jpeg = ''
        for await (const c of req) if (jpeg.length <= 4_000_000) jpeg += c
        if (jpeg.length > 4_000_000) return void json(413, { error: 'frame too large' })
        // The page renders this straight into an <img src>, so it has to be
        // base64 and nothing else.
        if (!/^[A-Za-z0-9+/=]*$/.test(jpeg)) return void json(400, { error: 'frame must be base64' })
        this.emit('frame', { bot: previewRoute[1], jpeg })
        // The response carries the control state, so a working browser learns
        // it has been taken over on its next frame without a second request.
        return void json(200, { control: this.browserControl.get(previewRoute[1]) ?? null })
      }
      if (previewRoute && previewRoute[2] && req.method === 'GET') {
        return void json(200, { control: this.browserControl.get(previewRoute[1]) ?? null })
      }
      if (previewRoute && previewRoute[2] && req.method === 'POST') {
        // Take over and hand back are the human's call, so the browser's own
        // credential does not get to make it.
        if (scoped) return void json(403, { error: 'only the desktop app may take a browser over' })
        const body = await readBody(req)
        const control: BrowserControl = body.control === 'take-over' ? 'take-over' : body.control === 'hand-back' ? 'hand-back' : null
        this.browserControl.set(previewRoute[1], control)
        this.emit('browser-control', { bot: previewRoute[1], control })
        return void json(200, { control })
      }

      if (req.method === 'POST' && url.pathname === '/api/voice') {
        const bot = url.searchParams.get('bot') ?? ''
        // Before a word is transcribed, which may mean sending the recording
        // to a vendor. A body nobody read is drained by Node itself.
        if (!this.deps.personas().some((p) => p.id === bot)) return void json(404, { error: `no bot called ${bot}` })
        const chunks: Buffer[] = []
        let size = 0
        // To the end, as a frame is.
        for await (const c of req) {
          size += (c as Buffer).length
          if (size <= 25_000_000) chunks.push(c as Buffer)
        }
        if (size > 25_000_000) return void json(413, { error: 'that recording is too long' })
        let text: string
        try {
          text = await this.deps.voiceNote(bot, Buffer.concat(chunks))
        } catch (err) {
          return void json(400, { error: (err as Error).message })
        }
        if (!text.trim()) return void json(400, { error: 'nothing was heard in that recording' })
        // The body is the recording, so what the panel shows goes in the
        // address: the card a typed answer would name, or literal. One that
        // names no card is words for the bot either way: only a panel opened
        // before the mic named its cards sends neither, and its yes would
        // answer the newest card, drawn there or not.
        const card = url.searchParams.get('card') || undefined
        const literal = !card || url.searchParams.get('literal') === '1'
        // With what was heard, which the panel shows before why it was not used.
        if (this.tooLate(bot, text, { literal, card })) return void json(409, { error: TOO_LATE, text })
        // The panel marks these words as spoken, so nothing but the mic sends message-in.
        this.emit('message-in', { bot, text })
        this.deps.send(bot, text, { ...(literal && { literal }), ...(card && { card }) })
        return void json(200, { text })
      }

      const roomRoute = /^\/api\/rooms\/([\w-]+)\/(messages|board|post|stop|new)$/.exec(url.pathname)
      if (this.deps.rooms && (url.pathname === '/api/rooms' || roomRoute)) {
        const rooms = this.deps.rooms
        try {
          if (req.method === 'GET' && url.pathname === '/api/rooms') {
            // Counted as /api/chats counts a bot's: the cards a reply typed in
            // the room answers. The rooms that can't open go beside the rest,
            // never among them: the panel reads a protocol and members from
            // every room in the list.
            const open = this.deps.pending()
            return void json(200, {
              rooms: rooms.list().map((r) => ({ ...r, waiting: open.filter((c) => c.chat === `room:${r.id}`).length })),
              broken: rooms.broken?.() ?? [],
            })
          }
          if (req.method === 'POST' && url.pathname === '/api/rooms') return void json(200, { room: rooms.create(await readBody(req)) })
          if (roomRoute && req.method === 'GET' && roomRoute[2] === 'messages') {
            const asked = Number(url.searchParams.get('limit') ?? 200)
            const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 1000) : 200
            const pending = this.deps.pending().filter((r) => r.chat === `room:${roomRoute[1]}`).map((r) => this.card(r))
            return void json(200, { messages: rooms.messages(roomRoute[1], limit), pending })
          }
          if (roomRoute && req.method === 'GET' && roomRoute[2] === 'board') return void json(200, { board: rooms.board(roomRoute[1]) })
          if (roomRoute && req.method === 'POST' && roomRoute[2] === 'post') {
            const body = await readBody(req)
            const text = String(body.text ?? '').trim()
            if (!text) return void json(400, { error: 'text is required' })
            // A yes or a no typed at the card in view is for that card or for
            // none, and never joins the discussion: the rule /api/send keeps.
            const card = typeof body.card === 'string' && body.card ? body.card : undefined
            if (card && parseApprovalReply(text)) {
              const answered = this.deps.queue.answerByText(text, { chat: `room:${roomRoute[1]}`, card }, 'desktop')
              return void json(answered ? 200 : 409, answered ? { answered } : { error: TOO_LATE })
            }
            return void json(200, { discussion: rooms.post(roomRoute[1], text) })
          }
          if (roomRoute && req.method === 'POST' && roomRoute[2] === 'stop') return void json(200, { stopped: rooms.stop(roomRoute[1]) })
          if (roomRoute && req.method === 'POST' && roomRoute[2] === 'new') {
            rooms.reset(roomRoute[1])
            return void json(200, { ok: true })
          }
        } catch (err) {
          const e = err as Error & { status?: number; kind?: string; field?: string }
          return void json(e.status === 413 ? 413 : 400, { error: e.message, ...(e.kind && { kind: e.kind }), ...(e.field && { field: e.field }) })
        }
        return void json(405, { error: 'method not allowed' })
      }

      if (req.method === 'GET' && url.pathname === '/api/triggers') return void json(200, { triggers: this.deps.triggers?.() ?? [] })

      if (req.method === 'GET' && url.pathname === '/api/audit') {
        const asked = Number(url.searchParams.get('limit') ?? 100)
        // A non-numeric or negative limit must not reach SQLite: it throws a
        // datatype mismatch that would otherwise take the daemon down.
        const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 1000) : 100
        const bot = url.searchParams.get('bot')
        const rows = bot
          ? this.deps.db.prepare('SELECT * FROM audit_log WHERE bot = ? ORDER BY id DESC LIMIT ?').all(bot, limit)
          : this.deps.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit)
        return void json(200, { rows })
      }

      if (req.method === 'POST') {
        const body = await readBody(req)
        if (url.pathname === '/api/approve') {
          // An amendment denies this call and hands the model the change to
          // make, so the next card shows a real payload rather than one we
          // edited behind the model's back (FR-21).
          const amending = body.decision === 'amend' && String(body.instruction ?? '').trim()
          const ok = this.deps.queue.settle(
            body.id,
            amending
              ? { decision: 'deny', source: 'human-text', reason: amendmentReason(amending), by: 'desktop', amendment: amending }
              : { decision: body.decision === 'allow' ? 'allow' : 'deny', source: 'human-tap', by: 'desktop' },
          )
          return void json(200, { settled: ok })
        }
        if (url.pathname === '/api/mode') {
          this.deps.setMode(body.bot, body.mode === 'auto' ? 'auto' : 'ask')
          return void json(200, { ok: true })
        }
        if (url.pathname === '/api/reload') {
          return void json(200, { bots: this.deps.reload() })
        }
        if (url.pathname === '/api/pause') {
          this.deps.pause(!!body.on)
          return void json(200, { paused: this.deps.isPaused() })
        }
        if (url.pathname === '/api/send') {
          const bot = String(body.bot ?? '')
          const text = String(body.text ?? '')
          if (!this.deps.personas().some((p) => p.id === bot)) return void json(404, { error: `no bot called ${bot}` })
          if (!text.trim()) return void json(400, { error: 'type a message first' })
          const clientId = typeof body.clientId === 'string' && body.clientId ? body.clientId.slice(0, 200) : undefined
          const literal = body.literal === true
          const card = typeof body.card === 'string' && body.card ? body.card : undefined
          if (this.tooLate(bot, text, { literal, card })) return void json(409, { error: TOO_LATE })
          this.deps.send(bot, text, { ...(literal && { literal }), ...(clientId && { clientId }), ...(card && { card }) })
          return void json(202, { accepted: true })
        }
        if (url.pathname === '/api/bots') {
          try {
            return void json(200, { bot: this.deps.createBot(body).id })
          } catch (err) {
            return void json(400, { error: (err as Error).message })
          }
        }
        if (botRoute) {
          try {
            if (botRoute[2]) {
              // The token never comes back out of this API — it goes in and
              // stays in the 0600 registry.
              this.deps.setToken(botRoute[1], String(body.token ?? ''))
              return void json(200, { ok: true })
            }
            this.deps.updateBot(botRoute[1], body as PersonaPatch)
            return void json(200, { ok: true })
          } catch (err) {
            return void json(400, { error: (err as Error).message })
          }
        }
      }

      // Server-sent events: the UI learns about approvals and replies without
      // polling. SSE rather than WebSocket because this is one-way and it is
      // three lines of client code.
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        res.write(': connected\n\n') // flush headers so the client knows it is live
        // Ended by close() but not closed yet, a write raises an error nothing
        // handles, and that takes the daemon down on its way out.
        const send = (chunk: string) => res.writableEnded || res.write(chunk)
        const push = (event: string, data: unknown) => send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        // A quiet stream still says something: a fetch-based reader gives up
        // on one silent for 300 s, and what is emitted while it reconnects is
        // lost.
        const beat = setInterval(() => send(': ping\n\n'), 25_000)
        beat.unref()
        this.listeners.add(push)
        this.streams.add(res)
        req.on('close', () => {
          clearInterval(beat)
          this.listeners.delete(push)
          this.streams.delete(res)
        })
        return
      }

      json(404, { error: 'not found' })
    }
  }

  private page(res: import('node:http').ServerResponse, file: string): void {
    let html: string
    try {
      html = readFileSync(join(UI_DIR, file), 'utf8')
    } catch {
      return void res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('desktop UI not found')
    }
    const nonce = randomBytes(16).toString('base64')
    res
      .writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': csp(nonce),
        // The address carries the token: no page this one links to gets it.
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      })
      .end(html.replace(/<(script|style)(?=[\s>])/gi, `<$1 nonce="${nonce}"`))
  }

  // An answer to a card that has closed since the person read it is for
  // nothing: a newer card they have not seen must not take it, and the model
  // must not hear it as words. The same for typed words and spoken ones.
  private tooLate(bot: string, text: string, opts: { literal?: boolean; card?: string }): boolean {
    return !!opts.card && !opts.literal && !!parseApprovalReply(text) && !this.deps.queue.open({ chat: `desktop:${bot}` }).some((r) => r.id === opts.card)
  }

  // The one way a card is built, for the event that raises it and for both
  // reads. A memory note replaces its whole file, so that card also carries
  // what the file holds now, read as the card is built: approving it drops
  // whatever the new text leaves out, and the person should see what that is.
  // An empty file has nothing to drop.
  card(req: ApprovalRequest): Card {
    const { id, bot, chat, tool, input, reason, expiresAt } = req
    const file = (input as { file?: unknown } | null)?.file
    const replaces = tool === 'mcp__agentda__memory_write' && typeof file === 'string' ? this.memoryNow(bot, file) : undefined
    return { id, bot, chat, tool, input, reason, expiresAt, ...(replaces && { replaces }) }
  }

  // Found the way the agentda server finds it. A name that server refuses,
  // or a file that is not there or will not read, has nothing to show.
  private memoryNow(bot: string, file: string): string | undefined {
    const dir = this.deps.personas().find((p) => p.id === bot)?.dir
    if (!dir) return undefined
    try {
      const text = readFileSync(join(dir, 'memory', safeMemoryName(file)), 'utf8')
      // Cut between characters: half an emoji shows as a broken glyph.
      const chars = Array.from(text)
      return chars.length > 2000 ? `${chars.slice(0, 2000).join('')}…` : text
    } catch {
      return undefined
    }
  }

  emit(event: string, data: unknown): void {
    for (const l of this.listeners) {
      try {
        l(event, data)
      } catch {
        // a dead client must not take the daemon down
      }
    }
  }

  async listen(preferred = Number(process.env.AGENTDA_API_PORT ?? 4599)): Promise<number> {
    // Loopback unless told otherwise. Inside a container that means nothing can
    // reach it, which is why the cloud image sets this — a container is its own
    // network namespace, and what the host publishes is the operator's call.
    const bind = process.env.AGENTDA_API_BIND ?? '127.0.0.1'
    // If the preferred port is taken (another daemon, or anything else), take
    // any free one rather than refusing to start.
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EADDRINUSE') return reject(err)
        this.server.listen(0, bind, resolve)
      }
      this.server.once('error', onError)
      this.server.listen(preferred, bind, () => {
        this.server.off('error', onError)
        resolve()
      })
    })
    this.port = (this.server.address() as { port: number }).port
    return this.port
  }

  url(): string {
    return `http://127.0.0.1:${this.port}/?token=${this.token}`
  }

  // The link --open hands to the program that opens a browser. Anyone on the
  // machine can read that program's command line (ps, or /proc on Linux), and
  // on Linux a browser it starts can keep the link in its own for as long as
  // it runs. So this one carries a ticket, not the token: random, good once and
  // for TICKET_MS, and traded for the token at /api/ticket. A new one
  // replaces the last.
  ticketUrl(): string {
    this.ticket = { value: randomBytes(24).toString('hex'), until: Date.now() + TICKET_MS, used: false }
    return `http://127.0.0.1:${this.port}/?ticket=${this.ticket.value}`
  }

  // A routine that gave up hands the human its browser where it stopped, which
  // is the same thing the desktop's Take over button does.
  setBrowserControl(botId: string, control: BrowserControl): void {
    this.browserControl.set(botId, control)
    this.emit('browser-control', { bot: botId, control })
  }

  // Handed to each bot's browser server so it knows where to send frames. Its
  // own credential, not the control token — this URL is passed in the
  // environment of a subprocess running the bot's own turn.
  previewUrl(botId: string): string {
    let token = this.previewTokens.get(botId)
    if (!token) {
      token = randomBytes(24).toString('hex')
      this.previewTokens.set(botId, token)
    }
    return `http://127.0.0.1:${this.port}/api/preview/${encodeURIComponent(botId)}?token=${token}`
  }

  close(): Promise<void> {
    for (const s of this.streams) s.end()
    this.streams.clear()
    return new Promise((resolve) => this.server.close(() => resolve()))
  }
}

// A body over the cap is refused in words. Cut off, it parsed as nothing, and
// a long pasted message came back as "no bot called" or "type a message first".
async function readBody(req: import('node:http').IncomingMessage): Promise<any> {
  // Decoded as one stream: a chunk at a time, a character split between two
  // chunks came out as replacement characters.
  req.setEncoding('utf8')
  return new Promise((resolve, reject) => {
    let raw = ''
    let over = false
    req.on('data', (c: string) => {
      if (raw.length < 1_000_000) raw += c
      else over = true
    })
    req.on('end', () => {
      if (over) return reject(Object.assign(new Error('that is too long to send in one go: the most is about 1 MB'), { status: 413 }))
      try {
        resolve(JSON.parse(raw || '{}') ?? {})
      } catch {
        resolve({})
      }
    })
  })
}
