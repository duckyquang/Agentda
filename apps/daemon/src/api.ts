import { createServer, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { amendmentReason } from '@agentda/core'
import type { ApprovalQueue, ApprovalRequest, Db, Persona, PersonaPatch, Room, RoomMessage, RoomSpec } from '@agentda/core'

// Loopback-only control API for the desktop app.
//
// Bound to 127.0.0.1 and gated on a per-run bearer token: anything else on the
// machine could otherwise read the audit log and, worse, answer approvals.
// Same reasoning as the gate's own server.
export interface ApiDeps {
  db: Db
  queue: ApprovalQueue
  personas: () => Persona[]
  pending: () => ApprovalRequest[]
  // Fire-and-forget: a turn can wait minutes on a human, so the reply comes
  // back over the event stream rather than holding an HTTP request open.
  send: (botId: string, text: string) => void
  // A voice note from the desktop mic. Same destination as typed text once it
  // has been transcribed — including answering an open approval card.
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
    list: () => unknown[]
    messages: (id: string, limit?: number) => RoomMessage[]
    board: (id: string) => string
    post: (id: string, text: string) => string // returns the discussion id
    stop: (id: string) => boolean
    create: (spec: RoomSpec) => Room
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

export class ControlApi {
  readonly token = randomBytes(24).toString('hex')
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

  constructor(private deps: ApiDeps) {
    this.server = createServer((req, res) => void this.handle(req, res).catch((err) => {
      // A thrown handler must answer the request and leave the daemon standing.
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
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

      // The page itself is markup and carries no secret — the token comes from
      // the URL the daemon printed. Serving it without a token used to hand the
      // control secret to anything on the machine that asked for the page.
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        try {
          return void res
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(readFileSync(join(UI_DIR, 'index.html'), 'utf8'))
        } catch {
          return void res.writeHead(404).end('desktop UI not found')
        }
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
          pending: this.deps.pending().map((r) => ({ id: r.id, bot: r.bot, tool: r.tool, input: r.input, reason: r.reason })),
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
        let jpeg = ''
        for await (const c of req) {
          jpeg += c
          if (jpeg.length > 4_000_000) return void json(413, { error: 'frame too large' })
        }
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
        const chunks: Buffer[] = []
        let size = 0
        for await (const c of req) {
          size += (c as Buffer).length
          if (size > 25_000_000) return void json(413, { error: 'that recording is too long' })
          chunks.push(c as Buffer)
        }
        try {
          return void json(200, { text: await this.deps.voiceNote(bot, Buffer.concat(chunks)) })
        } catch (err) {
          return void json(400, { error: (err as Error).message })
        }
      }

      const roomRoute = /^\/api\/rooms\/([\w-]+)\/(messages|board|post|stop)$/.exec(url.pathname)
      if (this.deps.rooms && (url.pathname === '/api/rooms' || roomRoute)) {
        const rooms = this.deps.rooms
        try {
          if (req.method === 'GET' && url.pathname === '/api/rooms') return void json(200, { rooms: rooms.list() })
          if (req.method === 'POST' && url.pathname === '/api/rooms') return void json(200, { room: rooms.create((await readBody(req)) as RoomSpec) })
          if (roomRoute && req.method === 'GET' && roomRoute[2] === 'messages') {
            const asked = Number(url.searchParams.get('limit') ?? 200)
            const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 1000) : 200
            return void json(200, { messages: rooms.messages(roomRoute[1], limit) })
          }
          if (roomRoute && req.method === 'GET' && roomRoute[2] === 'board') return void json(200, { board: rooms.board(roomRoute[1]) })
          if (roomRoute && req.method === 'POST' && roomRoute[2] === 'post') {
            const text = String((await readBody(req)).text ?? '').trim()
            if (!text) return void json(400, { error: 'text is required' })
            return void json(200, { discussion: rooms.post(roomRoute[1], text) })
          }
          if (roomRoute && req.method === 'POST' && roomRoute[2] === 'stop') return void json(200, { stopped: rooms.stop(roomRoute[1]) })
        } catch (err) {
          return void json(400, { error: (err as Error).message })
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
              ? { decision: 'deny', source: 'human-text', reason: amendmentReason(amending), by: 'desktop' }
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
          this.deps.send(body.bot, String(body.text ?? ''))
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
        const push = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        this.listeners.add(push)
        this.streams.add(res)
        req.on('close', () => {
          this.listeners.delete(push)
          this.streams.delete(res)
        })
        return
      }

      json(404, { error: 'not found' })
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

async function readBody(req: { on: (e: string, f: (c?: unknown) => void) => void }): Promise<any> {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => {
      if (raw.length < 1_000_000) raw += c
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'))
      } catch {
        resolve({})
      }
    })
  })
}
