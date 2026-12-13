import { CronDate, CronExpressionParser } from 'cron-parser'
import type { Db } from './db'
import type { Persona } from './persona'

// Cron routines with at-most-once semantics across sleep and crash (NFR-4 /
// FR-34). We claim an occurrence in SQLite BEFORE running it, so a restart
// cannot re-fire the same slot, and a backlog is never replayed. A slot missed
// while the computer slept or Agentda was stopped is recorded skipped, saying
// which, unless the routine sets catch_up_minutes: then its newest missed slot
// runs once, late, if it is no more than that many minutes old. routine_armed
// keeps when each routine was turned on with its current schedule, across
// restarts, so a slot from before that is never called missed.
export interface RoutineOutcome {
  status: 'done' | 'error' | 'skipped'
  detail?: string
}

// The slot a run is for, and whether it is late or a person asked for it.
export interface RoutineRun {
  occurrence: string
  late?: 'asleep' | 'stopped'
  manual?: boolean
}

// The ledger's details for a slot that didn't run at its time, or that a
// person asked for.
export const SKIPPED = {
  asleep: 'missed while this computer was asleep',
  stopped: "Agentda wasn't running",
  busy: 'the run before it was still going',
}
export const LATE = {
  asleep: 'ran late: this computer was asleep at its time',
  stopped: "ran late: Agentda wasn't running at its time",
}
export const RUN_NOW = 'run now'

// A routine's id as a label says it: "morning-brief" is "Morning brief".
export const routineName = (id: string) => {
  const s = id.replace(/[-_]+/g, ' ').trim()
  return s.charAt(0).toUpperCase() + s.slice(1)
}

type Routine = Persona['routines'][number]
interface Armed {
  bot: string
  routine: string
  schedule: string
  since: number
}

export class Scheduler {
  private timer?: NodeJS.Timeout
  // One run of a given routine at a time. Ticks overlap by design — a run that
  // waits on a human takes as long as the human does — and without this a
  // routine that runs longer than its own cron interval starts a fresh copy
  // every interval and spends the user's plan window several times over.
  private inflight = new Map<string, Promise<unknown>>()
  // bot/routine → routine_armed's row, read once and then written only when
  // something changes.
  private armed?: Map<string, Armed>
  // In ms: the first tick, which stands for when Agentda started, the last
  // one, and the last before a sleep and the first after it.
  private startedAt?: number
  private lastTick?: number
  private sleptAt?: number
  private wokeAt?: number

  constructor(
    private db: Db,
    private personas: () => Persona[],
    private runRoutine: (p: Persona, routineId: string, prompt: string, run: RoutineRun) => Promise<RoutineOutcome | void>,
    private opts: { intervalMs?: number; missed?: (p: Persona, routineId: string, occurrence: string, reason: string) => void } = {},
  ) {}

  private get intervalMs(): number {
    return this.opts.intervalMs ?? 30_000
  }

  start(): void {
    // A run cut off by a quit or a crash would otherwise read as running for
    // ever. It is not run again: each slot still runs at most once.
    this.db.prepare(`UPDATE routine_runs SET status = 'error', detail = 'Agentda stopped during the run' WHERE status = 'running'`).run()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  // Claims the occurrence; returns false if it was already claimed.
  private claim(bot: string, routine: string, occurrence: string, status: string, detail?: string): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO routine_runs (bot, routine, occurrence, status, detail) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(bot, routine, occurrence, status, detail ?? null)
    return r.changes > 0
  }

  get running(): number {
    return this.inflight.size
  }

  isRunning(bot: string, id: string): boolean {
    return this.inflight.has(`${bot}/${id}`)
  }

  // Waits for runs already in flight, bounded. Shutdown uses it: the database
  // is closed at the end of it, and a routine still writing its ledger row when
  // that happens throws on a closed database. Bounded, because a run parked on
  // a human could otherwise hold the process open — the approval queue is
  // denied first, which is what lets these finish at all.
  async drain(timeoutMs = 5000): Promise<void> {
    if (!this.inflight.size) return
    await Promise.race([
      Promise.allSettled([...this.inflight.values()]),
      new Promise((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
    ])
  }

  async tick(now = new Date()): Promise<void> {
    const t = now.getTime()
    const grace = this.intervalMs * 4
    const started = (this.startedAt ??= t)
    // Timers don't fire while the computer sleeps, so a long gap since the
    // last tick is a wake.
    if (this.lastTick !== undefined && t - this.lastTick > grace) {
      this.sleptAt = this.lastTick
      this.wokeAt = t
    }
    this.lastTick = t
    this.arm(now)
    for (const p of this.personas()) {
      for (const r of p.routines) {
        if (!r.enabled) continue
        const key = `${p.id}/${r.id}`
        let due: Date
        try {
          // The most recent scheduled slot at or before now, in the routine's zone.
          due = CronExpressionParser.parse(r.cron, { currentDate: now, tz: r.tz }).prev().toDate()
        } catch {
          continue // a malformed cron or zone is the user's to fix; never guess
        }
        // The night Chatham's clocks change, cron-parser gives a slot still to
        // come for an hourly cron: run then, it would run early.
        if (due.getTime() > t || this.ranFirst(p, r, due)) continue
        const age = t - due.getTime()
        // Asleep at its time, however lately: caught up as an older slot is,
        // once the network is back, and said to be late.
        const slept = !!r.catchUpMinutes && due.getTime() > (this.sleptAt ?? t) && due.getTime() < (this.wokeAt ?? 0)
        let late: RoutineRun['late']
        if (age > grace || slept) {
          // From before it was on with this schedule: nothing was missed.
          if (due.getTime() < (this.armed?.get(key)?.since ?? t)) continue
          const why = due.getTime() >= started ? 'asleep' : 'stopped'
          if (!r.catchUpMinutes || age > r.catchUpMinutes * 60_000) {
            this.skip(p, r, due, now, SKIPPED[why])
            continue
          }
          // A Mac fires its timers on waking before the network is back, so a
          // late run waits until Agentda has been up and awake for two ticks.
          if (t - Math.max(started, this.wokeAt ?? 0) < this.intervalMs * 2) continue
          late = why
        }
        if (this.inflight.has(key)) {
          this.skip(p, r, due, now, SKIPPED.busy)
          continue
        }
        this.launch(p, r, { occurrence: due.toISOString(), ...(late && { late }) })
      }
    }
  }

  // Notes when each routine on now was turned on with its schedule. One
  // paused, removed or moved is forgotten, to be armed afresh when next seen,
  // so a slot it had while off is never caught up. Each tick does this, and
  // the daemon as soon as it reads a change: armed only at the next tick, a
  // routine turned on just before the lid closed would be armed on waking, and
  // the slot it slept through would read as one from before it was on.
  arm(now = new Date()): void {
    const armed = (this.armed ??= new Map(
      (this.db.prepare('SELECT bot, routine, schedule, since FROM routine_armed').all() as Armed[]).map((a) => [`${a.bot}/${a.routine}`, a]),
    ))
    const seen = new Set<string>()
    for (const p of this.personas()) {
      for (const r of p.routines) {
        if (!r.enabled) continue
        const key = `${p.id}/${r.id}`
        const schedule = `${r.cron}|${r.tz ?? ''}`
        seen.add(key)
        if (armed.get(key)?.schedule === schedule) continue
        const a = { bot: p.id, routine: r.id, schedule, since: now.getTime() }
        this.db.prepare('INSERT OR REPLACE INTO routine_armed (bot, routine, schedule, since) VALUES (@bot, @routine, @schedule, @since)').run(a)
        armed.set(key, a)
      }
    }
    for (const [key, a] of armed) {
      if (seen.has(key)) continue
      armed.delete(key)
      this.db.prepare('DELETE FROM routine_armed WHERE bot = ? AND routine = ?').run(a.bot, a.routine)
    }
  }

  // A person asked for it: it runs whether the routine is on or not, under a
  // claim of its own, so it never takes a slot's.
  runNow(p: Persona, id: string, now = new Date()): boolean {
    const r = p.routines.find((x) => x.id === id)
    if (!r || this.inflight.has(`${p.id}/${id}`)) return false
    return this.launch(p, r, { occurrence: `run-now:${now.toISOString()}`, manual: true })
  }

  // The night the clocks go back, an hour comes twice, and so does each slot
  // in it. The second is the first's time of day again: passed over if the
  // first ran, and a slot of its own if the scheduler never started it, so one
  // slept or stopped through, or turned on in between, still runs once.
  // Clocks go back an hour, half of one on Lord Howe Island, two at Troll.
  private ranFirst(p: Persona, r: Routine, due: Date): boolean {
    const wall = (d: Date) => {
      const c = new CronDate(d, r.tz)
      return `${c.getFullYear()}-${c.getMonth()}-${c.getDate()} ${c.getHours()}:${c.getMinutes()}:${c.getSeconds()}`
    }
    const at = wall(due)
    const first = [30, 60, 120].map((m) => new Date(due.getTime() - m * 60_000)).find((d) => wall(d) === at)
    if (!first) return false
    const row = this.db
      .prepare('SELECT status, detail FROM routine_runs WHERE bot = ? AND routine = ? AND occurrence = ?')
      .get(p.id, r.id, first.toISOString()) as { status: string; detail: string | null } | undefined
    return !!row && !(row.status === 'skipped' && Object.values(SKIPPED).includes(row.detail ?? ''))
  }

  // Said only by the call whose claim wrote the row, so once per slot, even
  // across restarts; and only for today's slot, since yesterday's isn't news.
  private skip(p: Persona, r: Routine, due: Date, now: Date, reason: string): void {
    const occurrence = due.toISOString()
    if (!this.claim(p.id, r.id, occurrence, 'skipped', reason) || !this.opts.missed) return
    // The day in the routine's zone as its cron reads it. Intl would throw on
    // spellings cron-parser takes, such as UTC+5, and end the tick.
    const day = (d: Date) => {
      const c = new CronDate(d, r.tz)
      return `${c.getFullYear()}-${c.getMonth()}-${c.getDate()}`
    }
    if (day(due) !== day(now)) return
    try {
      this.opts.missed(p, r.id, occurrence, reason)
    } catch {
      // A listener's bug must not end the tick for the routines after this one.
    }
  }

  private launch(p: Persona, r: Routine, run: RoutineRun): boolean {
    // The ledger says a run was late or asked for, unless its outcome says
    // something of its own.
    const detail = run.manual ? RUN_NOW : run.late && LATE[run.late]
    if (!this.claim(p.id, r.id, run.occurrence, 'running', detail)) return false // already claimed
    // Claimed synchronously above, so at-most-once holds; the run itself is
    // not awaited, because a routine parked on an approval must not hold up
    // every routine after it in this tick.
    const key = `${p.id}/${r.id}`
    const done = this.runRoutine(p, r.id, r.prompt, run)
      .then((outcome) => this.finish(p.id, r.id, run.occurrence, outcome?.status ?? 'done', outcome?.detail ?? detail))
      .catch((err: Error) => this.finish(p.id, r.id, run.occurrence, 'error', err.message))
      .finally(() => this.inflight.delete(key))
    this.inflight.set(key, done)
    return true
  }

  private finish(bot: string, routine: string, occurrence: string, status: string, detail?: string): void {
    this.db
      .prepare(`UPDATE routine_runs SET status = ?, detail = ?, ran_at = datetime('now') WHERE bot = ? AND routine = ? AND occurrence = ?`)
      .run(status, detail ?? null, bot, routine, occurrence)
  }
}
