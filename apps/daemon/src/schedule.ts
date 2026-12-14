import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  appendRoutine,
  BRIEF_READS,
  type Db,
  decide,
  inQuietHours,
  LATE,
  loadPersona,
  type Persona,
  refuseReplayOnCodex,
  removeRoutine,
  routineName,
  type RoutineOutcome,
  type RoutineRun,
  type Scheduler,
  setRoutine,
} from '@agentda/core'
import { CronExpressionParser } from 'cron-parser'
import type { RoutineMeta } from './api'
import { routineChat } from './routing'

// Why a brief was skipped without a model turn: a turn spent saying that
// nothing is connected would only use up the person's window.
export const NOTHING_TO_READ = "GitHub isn't connected"

// Whether a brief for this bot could make any of its reads. The gate lets one
// through only when decide() allows it as read-only (readsOnly in gate.ts), so
// a read that Auto would run unasked doesn't count: the brief is refused it.
export function canRead(p: Persona): boolean {
  return Object.keys(BRIEF_READS).some((tool) => {
    const outcome = decide(tool, p.policy)
    return outcome.kind === 'allow' && outcome.source === 'auto-class'
  })
}

// The scheduler's run of a routine, come due or asked for: a turn in the chat
// routineChat() picks, or a note there saying why there was none. Out here
// rather than in index.ts, which can't be imported, so that where it posts is
// tested with a bridge as the bot's home.
export function routineRunner(d: {
  home: (p: Persona) => string
  note: (p: Persona, chat: string, text: string, meta: Record<string, unknown>) => void
  turn: (
    p: Persona,
    chat: string,
    prompt: string,
    task: string,
    opts: { scheduled: boolean; routine: RoutineMeta; readsOnly?: boolean; outcome: (o: RoutineOutcome) => void; replay?: unknown },
  ) => Promise<unknown>
  replay: (p: Persona, steps: string) => unknown
}) {
  return async (persona: Persona, routineId: string, prompt: string, run: RoutineRun): Promise<RoutineOutcome> => {
    const routine = persona.routines.find((r) => r.id === routineId)
    const chat = routineChat(persona.id, routine, () => d.home(persona))
    const meta: RoutineMeta = {
      id: routineId,
      occurrence: run.occurrence,
      ...(routine?.tz && { tz: routine.tz }),
      ...(run.late && { late: run.late }),
      ...(run.manual && { manual: true }),
      ...(routine?.readsOnly && { readsOnly: true }),
    }
    const refusal = routine?.steps ? refuseReplayOnCodex(persona) : undefined
    if (refusal) return { status: 'error', detail: refusal }
    // With none of its reads let through, a turn would only say so.
    if (routine?.readsOnly && !canRead(persona)) {
      d.note(persona, chat, `(skipped: ${NOTHING_TO_READ})`, { kind: 'skipped', routine: meta })
      return { status: 'skipped', detail: NOTHING_TO_READ }
    }
    // Kept only when a daemon on its way out starts nothing.
    let outcome: RoutineOutcome = { status: 'skipped', detail: 'Agentda stopped before it ran' }
    // Awaited, unlike a chat message's turn: the ledger row is how this run
    // came out.
    await d.turn(persona, chat, prompt, `${routineId}:${randomUUID()}`, {
      // Run now isn't held to quiet hours: the person who asked is right there.
      scheduled: !run.manual,
      routine: meta,
      readsOnly: routine?.readsOnly,
      outcome: (o) => (outcome = o),
      // A routine with a recorded script replays it; one without is a prompt,
      // as routines have always been.
      ...(routine?.steps ? { replay: d.replay(persona, routine.steps) } : {}),
    })
    return outcome
  }
}

// The chat page's Scheduled view, behind /api/setup/schedule: every routine of
// the bot in view, with when it runs next and how it last ran, and the one
// routine the page may change, the morning brief. Any other routine is the
// person's own, and stays theirs to set in bot.toml.

const BRIEF = 'morning-brief'

// How the shipped brief ends. One added to a bot goes at the end of its
// bot.toml too, where a setting written below it would be read as the brief's.
const END_NOTE = ["A setting of the bot's own goes above [[routines]]: added below here, it", 'would be read as part of the brief, and ignored.']

type Routine = Persona['routines'][number]

// A refusal the page shows, as setup.ts makes them: the route answers 400,
// with the kind and the field when there are any.
const refuse = (message: string, extra: { kind?: string; field?: string } = {}) => Object.assign(new Error(message), extra)

// The brief taken out of bot.toml since the page read it, or, as 'already',
// put in: the page says which in its own words, as it reads what is scheduled
// again itself.
const gone = (p: Persona) => refuse(`There's no morning brief for ${p.name} any more: reload the page.`, { kind: 'gone' })

// The brief only searches GitHub, and codex runs no MCP tools at all (ADR 0003).
const hasGithub = (p: Persona) => p.packs.includes('github') && p.provider !== 'codex'

// A zone this computer's Intl knows. cron-parser takes spellings Intl
// doesn't, such as UTC+5, and the page could not say a time in one.
const known = (tz: unknown): tz is string => {
  if (typeof tz !== 'string') return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

// This computer's zone, where a routine with no zone of its own runs. With TZ
// empty or unknown, Node names none Intl takes, and keeps the clock in UTC.
function here(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return known(zone) ? zone : 'UTC'
}

// The shipped block, never set up: off, with no zone. Every change the page
// makes leaves the brief a zone, so one paused since keeps it.
const fresh = (r: Routine | undefined) => !!r?.readsOnly && !r.enabled && !r.tz

// What the page does with a bot's morning brief: offers it, shows it on or
// paused, or has none, for a bot that couldn't run one or has a routine of
// its own under its id.
export function briefState(p: Persona): 'none' | 'offer' | 'on' | 'paused' {
  const brief = p.routines.find((r) => r.id === BRIEF)
  return brief && !brief.readsOnly ? 'none' : !brief || fresh(brief) ? (hasGithub(p) ? 'offer' : 'none') : brief.enabled ? 'on' : 'paused'
}

const pad = (n: number) => String(n).padStart(2, '0')

// What the page's form can say of a cron: a time, on some days of the week,
// Sunday being 0 (or 7). Null for anything else, which the page shows as the
// cron itself.
function form(cron: string): { time: string; days: number[] } | null {
  const [minute, hour, dom, month, dow, ...more] = cron.trim().split(/\s+/)
  if (more.length || dom !== '*' || month !== '*' || !/^\d+$/.test(minute) || !/^\d+$/.test(hour) || +minute > 59 || +hour > 23) return null
  const range = /^([0-7])-([0-7])$/.exec(dow)
  const days =
    dow === '*'
      ? [0, 1, 2, 3, 4, 5, 6]
      : range && +range[1] <= +range[2]
        ? Array.from({ length: +range[2] - +range[1] + 1 }, (_, i) => +range[1] + i)
        : /^[0-7](,[0-7])*$/.test(dow)
          ? dow.split(',').map(Number)
          : null
  if (!days) return null
  return { time: `${pad(+hour)}:${pad(+minute)}`, days: [...new Set(days.map((d) => d % 7))].sort((a, b) => a - b) }
}

// The cron for a time on some days, written as a person would write it.
function cronOf(time: string, days: number[]): string {
  const [hour, minute] = time.split(':').map(Number)
  const list = [...days].sort((a, b) => a - b).join(',')
  return `${minute} ${hour} * * ${list === '0,1,2,3,4,5,6' ? '*' : list === '1,2,3,4,5' ? '1-5' : list}`
}

// A routine's next runs in its zone, or none for a cron or a zone that
// cron-parser can't read: the scheduler skips those as well.
function upcoming(cron: string, tz: string | undefined, now: Date, n: number) {
  try {
    return CronExpressionParser.parse(cron, { currentDate: now, tz }).take(n)
  } catch {
    return []
  }
}

export class Schedule {
  constructor(
    private deps: {
      personas: () => Persona[]
      // Re-reads the bots once a bot.toml has changed, so the scheduler runs
      // what the file has. Throws while any bot's bot.toml doesn't read.
      reload: (bot: string) => void
      // Gives a bot the routines its bot.toml has, in the bots the scheduler
      // runs, while another bot's doesn't read and none can be read again.
      patch: (bot: string, routines: Routine[]) => void
      // Starts and stops bridges and watches as the bots now read say, as
      // /reload does: a change by hand may have more in it than the routine.
      restart: () => void
      // The repo's bots/assistant, whose brief is the one a bot without one gets.
      shipped: string
      db: Db
      scheduler: Pick<Scheduler, 'runNow' | 'isRunning' | 'arm'>
      now?: () => Date
    },
  ) {}

  private get now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  // The bot the page has in view, named by ?bot=, or the default one, found
  // as setup.ts finds it. One that has gone since the page loaded is refused.
  private bot(id: string | undefined): Persona {
    const all = this.deps.personas()
    const p = id ? all.find((x) => x.id === id) : (all.find((x) => x.id === 'assistant') ?? all[0])
    if (!p) throw refuse(id ? `there is no bot called ${id} any more: reload the page` : 'there is no bot to schedule anything for: the bots folder is empty')
    return p
  }

  // The bot as bot.toml has it now. One whose routines were added, changed or
  // taken out by hand since the bots were last read is read again first, so
  // the page shows the file and changes what is in it, and the scheduler runs
  // that too. While its bot.toml is half edited and doesn't read, the bot is
  // as last read, as the scheduler still runs it; a change, which is written
  // into the file, waits for the edit to be finished. The parser's words
  // quote the file around where it stopped, so the line is said instead.
  private current(bot: string | undefined, writing = false): Persona {
    const p = this.bot(bot)
    let routines: Routine[]
    try {
      routines = loadPersona(p.dir).routines
    } catch (err) {
      if (!writing) return p
      const { line, message } = err as Error & { line?: unknown }
      throw refuse(
        typeof line === 'number'
          ? `${p.name}'s bot.toml can't be read at line ${line}: finish editing it, then try again.`
          : `${p.name}'s bot.toml can't be read: ${message.split('\n')[0]}`,
      )
    }
    if (isDeepStrictEqual(routines, p.routines)) return p
    this.reread(p, true)
    return this.bot(p.id)
  }

  // Reads the bots again once p's bot.toml has changed, and arms what it has
  // now, not at the scheduler's next look, which may come after the lid has
  // closed: a slot slept through is caught up only if it was on by then, and
  // a brief taken out and put back before that look would keep its old
  // arming, so a slot while it was gone would read as missed. While another
  // bot's bot.toml doesn't read, none can be read again, and p takes only its
  // routines from its file. A change by hand restarts bridges and watches once
  // the bots read, outside the catch: a bridge that fails to start is said, as
  // /reload says it, not taken for a file that doesn't read.
  private reread(p: Persona, byHand = false): void {
    let read = true
    try {
      this.deps.reload(p.id)
    } catch {
      read = false
      this.deps.patch(p.id, loadPersona(p.dir).routines)
    }
    this.deps.scheduler.arm(this.now)
    if (byHand && read) this.deps.restart()
  }

  // The routine a change names, which can only be the morning brief: the one
  // with reads_only, or none yet. A hand-written routine with its id is one
  // of the bot's own.
  private brief(p: Persona, id: string): Routine | undefined {
    const r = p.routines.find((x) => x.id === id)
    if (id !== BRIEF || (r && !r.readsOnly)) throw refuse(`Only the morning brief is set here. ${p.name}'s other routines are set in its bot.toml.`, { kind: 'custom' })
    return r
  }

  list(bot?: string) {
    const p = this.current(bot)
    const now = this.now
    const brief = p.routines.find((r) => r.id === BRIEF)
    return {
      zone: here(),
      quietHours: p.quietHours ?? null,
      brief: { state: briefState(p), canRead: canRead(p) },
      routines: p.routines
        .filter((r) => r !== brief || !fresh(r))
        .map((r) => {
          const said = form(r.cron)
          const [next] = r.enabled ? upcoming(r.cron, r.tz, now, 1) : []
          return {
            id: r.id,
            name: routineName(r.id),
            cron: r.cron,
            tz: r.tz ?? null,
            time: said?.time ?? null,
            days: said?.days ?? null,
            enabled: r.enabled,
            editable: r.id === BRIEF && !!r.readsOnly,
            recorded: !!r.steps,
            prompt: r.prompt,
            running: this.deps.scheduler.isRunning(p.id, r.id),
            next: next?.toDate().toISOString() ?? null,
            last: this.last(p.id, r.id),
          }
        }),
    }
  }

  // Turns the brief on or off, or moves it. A bot without one gets the
  // shipped one, with its prompt and its limits as they were measured.
  set(bot: string | undefined, id: string, body: unknown) {
    const p = this.current(bot, true)
    const brief = this.brief(p, id)
    const change = body as Record<string, unknown>
    const extra = Object.keys(change).find((k) => !['time', 'days', 'tz', 'enabled', 'shown'].includes(k))
    if (extra) throw refuse(`${extra} can't be set here: the page sets the brief's time, days, zone and whether it's on`, { kind: 'invalid' })
    const { time, days, tz, enabled, shown } = change
    // Written as it came, anything but false would read as on.
    if (enabled !== undefined && typeof enabled !== 'boolean') throw refuse('enabled must be true or false', { kind: 'invalid' })
    // The brief as the page has it: the shipped block, never set up, is
    // offered as a missing one is, and goes on unless told otherwise.
    const had = fresh(brief) ? undefined : brief
    // Added only from the offer, and only to a bot without one. A page that
    // showed the brief on or paused shows one taken out of bot.toml by hand
    // since: written back, even paused, it would undo that. One that offered
    // it shows none set up since, in another tab or by hand, which it would
    // write over. The page says which it showed, as the bots as last read are
    // only what any tab, or a reload, read last.
    if (!had && shown !== 'offer') throw gone(p)
    if (had && shown === 'offer') throw refuse(`${p.name} has a morning brief already: reload the page.`, { kind: 'already' })
    const on = enabled ?? had?.enabled ?? true
    // With nothing it could read, a brief would only ever skip. One a bot
    // has already can still be paused, and removed.
    if ((!had || on) && !hasGithub(p)) throw refuse(`The morning brief needs GitHub's tools, and ${p.name} doesn't have them.`)
    const base = brief ?? loadPersona(this.deps.shipped).routines.find((r) => r.id === BRIEF)
    if (!base) throw new Error(`${join(this.deps.shipped, 'bot.toml')} no longer has a ${BRIEF} routine to copy`)
    let cron: string | undefined
    if (time !== undefined || days !== undefined) {
      // Either one alone keeps what the routine has of the other.
      const own = form(base.cron)
      const at = time === undefined ? own?.time : time
      const weekdays = days === undefined ? own?.days : days
      if (typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw refuse('Give a time like 08:00.', { field: 'time' })
      if (!Array.isArray(weekdays) || !weekdays.length || new Set(weekdays).size < weekdays.length || !weekdays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        throw refuse('Pick at least one day.', { field: 'days' })
      }
      cron = cronOf(at, weekdays)
    }
    if (tz !== undefined && !known(tz)) throw refuse(`That time zone isn't one this computer knows: ${tz}.`)
    // A brief with no zone of its own runs in this computer's, and is given it
    // now: paused without one, it would read as never set up.
    const zone = tz ?? base.tz ?? here()
    // The runner holds a scheduled run to quiet hours by this computer's
    // clock, whatever zone its time is in. A time it would skip on any of the
    // next seven runs is refused now, rather than found skipped then.
    const quiet = p.quietHours
    if (on && quiet) {
      const hit = upcoming(cron ?? base.cron, zone, this.now, 7).find((d) => inQuietHours(d.toDate().getHours(), quiet))
      if (hit) {
        // Said by both clocks when this computer's reads another time.
        const said = `${pad(hit.getHours())}:${pad(hit.getMinutes())}`
        const local = `${pad(hit.toDate().getHours())}:${pad(hit.toDate().getMinutes())}`
        throw refuse(
          `${said === local ? `${said} falls inside quiet hours on this computer` : `${said} is ${local} on this computer, inside its quiet hours`} (${quiet.start}:00–${quiet.end}:00), when ${p.name} runs nothing on a schedule. Pick another time.`,
          { field: 'time' },
        )
      }
    }
    if (brief) setRoutine(p, BRIEF, { cron, tz: zone, enabled: on })
    else appendRoutine(p, { id: BRIEF, cron: cron ?? base.cron, tz: zone, enabled: on, prompt: base.prompt, catchUpMinutes: base.catchUpMinutes, readsOnly: base.readsOnly }, END_NOTE)
    this.reread(p)
    return this.list(p.id)
  }

  // Neither takes the shipped block, never set up: the page offers it as a
  // missing brief, with nothing to remove or run.
  remove(bot: string | undefined, id: string) {
    const p = this.current(bot, true)
    const brief = this.brief(p, id)
    if (!brief || fresh(brief)) throw gone(p)
    removeRoutine(p, BRIEF)
    this.reread(p)
    return this.list(p.id)
  }

  // Run now: the brief's own reads-only run, on or paused, under a claim of
  // its own. While one is going, or waits in the bot's queue, the scheduler
  // starts no other.
  run(bot: string | undefined, id: string): { ok: true } {
    const p = this.current(bot)
    const brief = this.brief(p, id)
    if (!brief || fresh(brief)) throw gone(p)
    if (!this.deps.scheduler.runNow(p, BRIEF)) throw refuse("It's running now.", { kind: 'running' })
    return { ok: true }
  }

  // The ledger's newest row for a routine. Its slot says whether a person
  // asked for it, whatever came of it, and its detail whether it ran late.
  private last(bot: string, id: string) {
    const row = this.deps.db
      .prepare('SELECT occurrence, status, detail, ran_at FROM routine_runs WHERE bot = ? AND routine = ? ORDER BY ran_at DESC, rowid DESC LIMIT 1')
      .get(bot, id) as { occurrence: string; status: string; detail: string | null; ran_at: string } | undefined
    if (!row) return null
    const late = row.detail === LATE.asleep ? 'asleep' : row.detail === LATE.stopped ? 'stopped' : undefined
    return {
      occurrence: row.occurrence,
      status: row.status,
      detail: row.detail,
      // SQLite's datetime('now'), which is in UTC.
      ranAt: new Date(`${row.ran_at.replace(' ', 'T')}Z`).toISOString(),
      ...(late && { late }),
      ...(row.occurrence.startsWith('run-now:') && { manual: true }),
    }
  }
}
