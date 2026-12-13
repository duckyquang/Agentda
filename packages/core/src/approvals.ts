import { randomUUID } from 'node:crypto'
import type { Db } from './db'
import { type BotPolicy, type DecisionSource, decide, type Mode, OUTSIDE, readsOnly, type ScheduledRead } from './gate'
import { amendmentReason, parseApprovalReply } from './reply'

export interface ApprovalRequest {
  id: string
  bot: string
  chat: string | null
  tool: string
  input: unknown
  reason: string
  expiresAt: number
  // The turn that asked, when the caller named one (see startRun).
  run?: string
}

export interface Resolution {
  decision: 'allow' | 'deny'
  source: DecisionSource
  reason?: string
  // Which human, once there is more than one — "platform:user_id". Absent for
  // the decisions no human made.
  by?: string
  // The change the person asked for, when that was their answer. The reason
  // carries it to the model; this is for whoever shows how the card ended.
  amendment?: string
}

const GONE = 'the CLI that asked had stopped'

// How outside content reached a run, once it has: one of the reasons in
// OUTSIDE. Empty while nothing has.
export interface Taint {
  cause?: string
}

// The gate's runtime half: turns a decision into a resolved outcome, blocking on
// a human when the gate says so, and writing the audit row in the SAME call —
// the co-location NFR-3 depends on. Nothing here talks to a specific chat
// platform; the daemon supplies an `ask` callback that renders the request
// wherever the human is.
export class ApprovalQueue {
  private waiting = new Map<string, { req: ApprovalRequest; resolve: (r: Resolution) => void; timer: NodeJS.Timeout }>()
  // Turns under way, by the run id their calls carry, with what each has let
  // in. Kept here because the queue is the one thing both gate paths reach.
  // A CLI killed while its hook waits on a card leaves the hook behind, and
  // the card stayed open for the whole timeout: a yes given to it was logged
  // as allowed for a call nothing would ever run. A run held to a read list
  // also counts what it has been let through, tool by tool.
  private runs = new Map<string, { taint: Taint; untrusted: (tool: string) => boolean; reads?: Record<string, ScheduledRead>; used: Map<string, number> }>()

  constructor(
    private db: Db,
    private opts: {
      timeoutMs?: number
      ask?: (req: ApprovalRequest) => void | Promise<void>
      onResolved?: (req: ApprovalRequest, r: Resolution) => void | Promise<void>
    } = {},
  ) {
    // A daemon restart must not leave a provider turn blocked on an approval
    // nobody can answer any more: those rows are dead, so clear them.
    this.db.prepare('DELETE FROM pending_approvals').run()
  }

  get timeoutMs(): number {
    return this.opts.timeoutMs ?? 30 * 60_000 // FR-22 default: 30 minutes
  }

  private log(req: Pick<ApprovalRequest, 'bot' | 'chat' | 'tool' | 'input'>, mode: Mode, r: Resolution): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (bot, chat, tool, input_json, decision, source, mode, reason, decided_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(req.bot, req.chat, req.tool, JSON.stringify(req.input ?? null), r.decision, r.source, mode, r.reason ?? null, r.by ?? null)
  }

  // taint is the caller's own object, shared by every attempt of one run, so a
  // failover to the next provider does not wash it. untrusted names the tools
  // whose output a stranger wrote (FR-26). reads, for a run nobody may be
  // there to answer a card for, is all it may call besides discovery
  // (BRIEF_READS): anything else is refused at once. Counted per run, since a
  // failover's next attempt starts its own and makes the reads again.
  startRun(run: string, taint: Taint = {}, untrusted: (tool: string) => boolean = () => false, reads?: Record<string, ScheduledRead>): void {
    this.runs.set(run, { taint, untrusted, reads, used: new Map() })
  }

  // The turn is over, so its cards are withdrawn. Forgotten before they are
  // settled: a call that reaches the gate from here on is refused in request.
  endRun(run: string): void {
    this.runs.delete(run)
    for (const { req } of [...this.waiting.values()]) {
      if (req.run === run) this.settle(req.id, { decision: 'deny', source: 'withdrawn', reason: GONE })
    }
  }

  // The one entry point. Returns only after the decision is final AND logged.
  async request(
    args: { bot: string; chat?: string | null; tool: string; input: unknown; run?: string },
    policy: BotPolicy,
    forceAsk = false,
  ): Promise<Resolution> {
    const chat = args.chat ?? null
    const mode: Mode = forceAsk ? 'ask' : policy.mode
    const run = args.run === undefined ? undefined : this.runs.get(args.run)

    // From a turn that has ended, or one this process never started: a hook
    // left behind by a killed CLI, say. Nobody is asked, since nothing is left
    // to carry out a yes.
    if (args.run !== undefined && !run) {
      const res: Resolution = { decision: 'deny', source: 'withdrawn', reason: GONE }
      this.log({ ...args, chat }, mode, res)
      return res
    }

    let outcome = decide(args.tool, policy, forceAsk, run?.taint.cause)
    // Before it can become a card: one raised at 8:00 waits out the timeout
    // for nobody, with the bot's other work queued behind it, and the run
    // asking has just read what strangers wrote.
    if (run?.reads) outcome = readsOnly(args.tool, args.input, outcome, run.reads, run.used.get(args.tool) ?? 0)
    // Marked as the gate lets a read of outside content through, before its
    // output exists, so whatever the model does after it is judged by it. A
    // read that was refused brought nothing in, and marks nothing.
    const letIn = () => {
      if (run?.untrusted(args.tool)) run.taint.cause ??= OUTSIDE.read
    }
    if (outcome.kind === 'allow') {
      const res: Resolution = { decision: 'allow', source: outcome.source, reason: outcome.reason }
      this.log({ ...args, chat }, mode, res)
      letIn()
      if (run?.reads) run.used.set(args.tool, (run.used.get(args.tool) ?? 0) + 1)
      return res
    }

    if (outcome.kind === 'deny') {
      // Ungranted, or beyond what a read list allows: refused outright and
      // logged, never put to the human.
      const res: Resolution = { decision: 'deny', source: 'auto-class', reason: outcome.reason }
      this.log({ ...args, chat }, mode, res)
      return res
    }

    const req: ApprovalRequest = {
      id: randomUUID(),
      bot: args.bot,
      chat,
      tool: args.tool,
      input: args.input,
      reason: outcome.reason,
      expiresAt: Date.now() + this.timeoutMs,
      run: args.run,
    }
    this.db
      .prepare(
        `INSERT INTO pending_approvals (id, bot, chat, tool, input_json, expires_at)
         VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
      )
      .run(req.id, req.bot, chat, req.tool, JSON.stringify(args.input ?? null), `+${Math.round(this.timeoutMs / 1000)} seconds`)

    const resolution = await new Promise<Resolution>((resolve) => {
      const timer = setTimeout(
        () => this.settle(req.id, { decision: 'deny', source: 'timeout', reason: 'no answer before the timeout' }),
        this.timeoutMs,
      )
      timer.unref?.() // a pending approval must never hold the process open
      this.waiting.set(req.id, { req, resolve, timer })
      void this.opts.ask?.(req)
    })

    if (resolution.decision === 'allow') letIn()
    // The row says why the call was put to a person as well as how that ended.
    // In Auto a card is the exception, and whoever reads the log later needs
    // to know which rule raised it.
    this.log({ ...args, chat }, mode, { ...resolution, reason: resolution.reason ? `${req.reason}; ${resolution.reason}` : req.reason })
    await this.opts.onResolved?.(req, resolution)
    return resolution
  }

  // A typed answer carries no id, so it lands on the newest open card in the
  // same thread. One implementation for every surface: Telegram text, a
  // transcribed voice note, and the desktop composer all end up here, which is
  // why the parsing does not live in any one bridge.
  //
  // A surface that shows cards can name the one the person was reading. Then
  // the answer is for that card or for none: a newer card they have not seen
  // yet must not take a "yes" meant for another.
  answerByText(
    text: string,
    filter: { bot?: string; chat?: string | null; card?: string } = {},
    by?: string,
  ): { id: string; tool: string; decision: 'allow' | 'deny'; amendment?: string } | undefined {
    const open = this.open(filter)
    const target = filter.card === undefined ? open[0] : open.find((r) => r.id === filter.card)
    if (!target) return undefined
    const answer = parseApprovalReply(text)
    if (!answer) return undefined
    const r: Resolution =
      answer.kind === 'allow'
        ? { decision: 'allow', source: 'human-text', reason: 'approved in chat', by }
        : answer.kind === 'deny'
          ? { decision: 'deny', source: 'human-text', reason: 'denied in chat', by }
          : { decision: 'deny', source: 'human-text', reason: amendmentReason(answer.instruction), by, amendment: answer.instruction }
    if (!this.settle(target.id, r)) return undefined
    return { id: target.id, tool: target.tool, decision: r.decision, amendment: r.amendment }
  }

  // Called by the bridge when a human taps or types an answer.
  settle(id: string, r: Resolution): boolean {
    const entry = this.waiting.get(id)
    if (!entry) return false // already resolved, or from a previous process
    clearTimeout(entry.timer)
    this.waiting.delete(id)
    this.db.prepare('DELETE FROM pending_approvals WHERE id = ?').run(id)
    entry.resolve(r)
    return true
  }

  pendingCount(): number {
    return this.waiting.size
  }

  // Open requests, newest first. A typed "yes" names no id, so whoever handles
  // it needs to know which card the human is most plausibly answering.
  open(filter: { bot?: string; chat?: string | null } = {}): ApprovalRequest[] {
    return [...this.waiting.values()]
      .map((w) => w.req)
      .filter((r) => (filter.bot === undefined || r.bot === filter.bot) && (filter.chat === undefined || r.chat === filter.chat))
      .reverse()
  }

  // Deny everything still open — used on shutdown so no provider turn is left
  // blocked forever waiting on a daemon that is going away.
  denyAll(reason = 'daemon shutting down'): void {
    for (const id of [...this.waiting.keys()]) {
      this.settle(id, { decision: 'deny', source: 'timeout', reason })
    }
  }
}
