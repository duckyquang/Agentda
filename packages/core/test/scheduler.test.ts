import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Db, openDb } from '../src/db'
import type { Persona } from '../src/persona'
import { LATE, type RoutineOutcome, type RoutineRun, routineName, RUN_NOW, Scheduler, SKIPPED } from '../src/scheduler'

// SYNTHETIC: the bot, its routines and the clock are made up: each tick is
// handed the time it runs at. The scheduler and the SQLite file it writes are
// real.

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-sched-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0

const persona = (routines: Persona['routines']): Persona => ({
  id: 'b',
  dir: '/tmp/nope',
  name: 'b',
  prompt: '',
  provider: 'claude',
  providers: [{ provider: 'claude' }],
  allowMeteredFailover: false,
  policy: { mode: 'ask', grants: [], autoApprove: [], alwaysAsk: [] },
  packs: [],
  coordinator: false,
  triggers: [],
  skills: [],
  code: false,
  tools: [],
  agentdaTools: false,
  browser: false,
  desktop: false,
  email: false,
  browserSurface: 'shadow' as const,
  scope: [],
  routines,
})

// 1 January 2026 on this machine's clock; day 0 is the day before.
const at = (h: number, m = 0, s = 0, day = 1) => new Date(2026, 0, day, h, m, s)
const daily = (more: Partial<Persona['routines'][number]> = {}): Persona['routines'] => [
  { id: 'brief', cron: '0 8 * * *', prompt: 'go', enabled: true, ...more },
]
const ledger = (db: Db) => db.prepare('SELECT occurrence, status, detail FROM routine_runs ORDER BY occurrence').all()

// A scheduler that keeps what it ran and what it said was missed. Handed a
// database, it is the next start of Agentda on that file.
function scheduled(routines: Persona['routines'], o: { db?: Db; outcome?: () => Promise<RoutineOutcome | void> } = {}) {
  const db = o.db ?? openDb(join(dir, `s${n++}.db`))
  const ran: [string, RoutineRun][] = []
  const missed: string[][] = []
  const s = new Scheduler(
    db,
    () => [persona(routines)],
    async (_p, id, _prompt, run) => {
      ran.push([id, run])
      return o.outcome?.()
    },
    { missed: (p, id, occurrence, reason) => void missed.push([p.id, id, occurrence, reason]) },
  )
  return { db, s, ran, missed }
}

describe('scheduler at-most-once semantics', () => {
  it('fires a due routine exactly once, even if ticked repeatedly', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const fired: string[] = []
    const s = new Scheduler(db, () => [persona([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }])], async (_p, id) => {
      fired.push(id)
    })
    const now = new Date(2026, 0, 1, 9, 30, 5) // 5s past a minute boundary
    await s.tick(now)
    await s.tick(now)
    await s.tick(new Date(now.getTime() + 1000))
    await s.drain()
    expect(fired).toEqual(['r1']) // one occurrence, one run
  })

  it('skips a missed occurrence after sleep instead of replaying it, and says so once', async () => {
    const { db, s, ran, missed } = scheduled([{ id: 'r1', cron: '0 9 * * *', prompt: 'go', enabled: true }])
    await s.tick(at(8, 59, 30))
    // Machine woke at 14:00; the 09:00 slot is long gone.
    await s.tick(at(14))
    await s.tick(at(14, 0, 30))
    expect(ran).toEqual([])
    expect(ledger(db)).toEqual([{ occurrence: at(9).toISOString(), status: 'skipped', detail: SKIPPED.asleep }])
    expect(missed).toEqual([['b', 'r1', at(9).toISOString(), SKIPPED.asleep]])
  })

  it('does not run disabled routines', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const fired: string[] = []
    const s = new Scheduler(db, () => [persona([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: false }])], async (_p, id) => {
      fired.push(id)
    })
    await s.tick(new Date(2026, 0, 1, 9, 30, 5))
    expect(fired).toEqual([])
  })

  it('records an error without losing the claim (no retry storm)', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    let calls = 0
    const s = new Scheduler(db, () => [persona([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }])], async () => {
      calls++
      throw new Error('provider exploded')
    })
    const now = new Date(2026, 0, 1, 9, 30, 5)
    await s.tick(now)
    await s.tick(now)
    await s.drain()
    expect(calls).toBe(1)
    expect(db.prepare('SELECT status, detail FROM routine_runs').get()).toMatchObject({ status: 'error', detail: 'provider exploded' })
  })

  it('a malformed cron is skipped, not guessed at', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const fired: string[] = []
    const s = new Scheduler(db, () => [persona([{ id: 'r1', cron: 'not a cron', prompt: 'go', enabled: true }])], async (_p, id) => {
      fired.push(id)
    })
    await expect(s.tick(new Date())).resolves.toBeUndefined()
    expect(fired).toEqual([])
  })

  it('says a routine did not run rather than recording it as done', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const s = new Scheduler(db, () => [persona([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }])], async () => ({
      status: 'error' as const,
      detail: 'no chat to post to yet',
    }))
    await s.tick(new Date(2026, 0, 1, 9, 30, 5))
    await s.drain()
    // A green row for a routine that never ran would make the ledger useless,
    // and the ledger is the only reason to believe at-most-once means anything.
    expect(db.prepare('SELECT status, detail FROM routine_runs').get()).toMatchObject({
      status: 'error',
      detail: 'no chat to post to yet',
    })
  })

  it('never runs two copies of one routine at once, however long a run takes', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    let running = 0
    let peak = 0
    let release: () => void = () => {}
    const s = new Scheduler(db, () => [persona([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }])], async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise<void>((r) => (release = r))
      running--
    })
    // A run that outlives its own cron interval — a routine parked on an
    // approval is exactly this — must not have a second copy started under it.
    await s.tick(new Date(2026, 0, 1, 9, 30, 5))
    await s.tick(new Date(2026, 0, 1, 9, 31, 5))
    await s.tick(new Date(2026, 0, 1, 9, 32, 5))
    expect(peak).toBe(1)
    release()
    await s.drain()
  })

  it('skips a slot that comes due while the run before it is still going, at once, and says so', async () => {
    let release = () => {}
    const { db, s, missed } = scheduled([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }], {
      outcome: () => new Promise<void>((r) => (release = r)),
    })
    await s.tick(at(9, 30, 5))
    await s.tick(at(9, 31, 5))
    expect(ledger(db)).toEqual([
      { occurrence: at(9, 30).toISOString(), status: 'running', detail: null },
      { occurrence: at(9, 31).toISOString(), status: 'skipped', detail: SKIPPED.busy },
    ])
    expect(missed).toEqual([['b', 'r1', at(9, 31).toISOString(), SKIPPED.busy]])
    release()
    await s.drain()
  })

  it('does not let one routine hold up the ones after it in the same tick', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const started: string[] = []
    let release: () => void = () => {}
    const bots = [
      persona([{ id: 'slow', cron: '* * * * *', prompt: 'go', enabled: true }]),
      { ...persona([{ id: 'quick', cron: '* * * * *', prompt: 'go', enabled: true }]), id: 'other' },
    ]
    const s = new Scheduler(db, () => bots, async (_p, id) => {
      started.push(id)
      if (id === 'slow') await new Promise<void>((r) => (release = r))
    })
    await s.tick(new Date(2026, 0, 1, 9, 30, 5))
    // The slow one is still parked, and the other bot's routine has run anyway.
    expect(started).toEqual(['slow', 'quick'])
    release()
    await s.drain()
  })
})

describe('a slot missed while asleep or stopped', () => {
  it('says once that a slot was missed while Agentda was stopped, however often it starts again', async () => {
    const first = scheduled(daily())
    await first.s.tick(at(12, 0, 0, 0)) // turned on yesterday, then Agentda was quit
    const { db, s, ran, missed } = scheduled(daily(), { db: first.db })
    await s.tick(at(14))
    expect(ran).toEqual([])
    expect(ledger(db)).toEqual([{ occurrence: at(8).toISOString(), status: 'skipped', detail: SKIPPED.stopped }])
    expect(missed).toEqual([['b', 'brief', at(8).toISOString(), SKIPPED.stopped]])

    const again = scheduled(daily(), { db })
    await again.s.tick(at(14, 5))
    expect(again.missed).toEqual([])
  })

  it('says nothing of a slot from before the routine was turned on, and catches nothing up', async () => {
    const { db, s, ran, missed } = scheduled(daily({ catchUpMinutes: 180 }))
    await s.tick(at(9))
    await s.tick(at(9, 0, 30))
    await s.tick(at(9, 1))
    await s.drain()
    expect([ran, missed, ledger(db)]).toEqual([[], [], []])
  })

  it('catches a slot missed while asleep up once, a minute after the computer wakes', async () => {
    const { db, s, ran, missed } = scheduled(daily({ catchUpMinutes: 180 }))
    await s.tick(at(7, 59, 30))
    await s.tick(at(9, 10)) // woke
    await s.tick(at(9, 10, 30))
    // The network may not be back yet.
    expect(ran).toEqual([])
    await s.tick(at(9, 11))
    await s.tick(at(9, 11, 30))
    await s.drain()
    expect(ran).toEqual([['brief', { occurrence: at(8).toISOString(), late: 'asleep' }]])
    expect(ledger(db)).toEqual([{ occurrence: at(8).toISOString(), status: 'done', detail: LATE.asleep }])
    expect(missed).toEqual([])
  })

  it('catches a slot missed while Agentda was stopped up once, a minute after it starts', async () => {
    const first = scheduled(daily({ catchUpMinutes: 180 }))
    await first.s.tick(at(12, 0, 0, 0))
    const { db, s, ran } = scheduled(daily({ catchUpMinutes: 180 }), { db: first.db })
    await s.tick(at(8, 30))
    await s.tick(at(8, 30, 30))
    expect(ran).toEqual([])
    await s.tick(at(8, 31))
    await s.drain()
    expect(ran).toEqual([['brief', { occurrence: at(8).toISOString(), late: 'stopped' }]])
    expect(ledger(db)).toEqual([{ occurrence: at(8).toISOString(), status: 'done', detail: LATE.stopped }])
  })

  it('skips a slot missed for longer than its catch-up, and says so only on the day', async () => {
    const { db, s, ran, missed } = scheduled(daily({ catchUpMinutes: 180 }))
    await s.tick(at(7, 59, 30))
    await s.tick(at(11, 0, 30)) // woke three hours and half a minute after its time
    await s.tick(at(11, 1, 30))
    await s.drain()
    expect(ran).toEqual([])
    expect(ledger(db)).toEqual([{ occurrence: at(8).toISOString(), status: 'skipped', detail: SKIPPED.asleep }])
    expect(missed).toEqual([['b', 'brief', at(8).toISOString(), SKIPPED.asleep]])

    // On two days ago, and Agentda started again this morning before its
    // time: yesterday's slot goes in the ledger, and isn't news.
    const before = scheduled(daily({ catchUpMinutes: 180 }))
    await before.s.tick(at(12, 0, 0, -1))
    const next = scheduled(daily({ catchUpMinutes: 180 }), { db: before.db })
    await next.s.tick(at(7))
    expect(ledger(before.db)).toEqual([{ occurrence: at(8, 0, 0, 0).toISOString(), status: 'skipped', detail: SKIPPED.stopped }])
    expect(next.missed).toEqual([])
  })

  it('catches a slot that came due just before the computer woke up late too, once the network is back', async () => {
    const { db, s, ran, missed } = scheduled(daily({ catchUpMinutes: 180 }))
    await s.tick(at(7, 50))
    await s.tick(at(8, 1)) // woke a minute after its time
    await s.tick(at(8, 1, 30))
    expect(ran).toEqual([])
    await s.tick(at(8, 2))
    await s.drain()
    expect(ran).toEqual([['brief', { occurrence: at(8).toISOString(), late: 'asleep' }]])
    expect(ledger(db)).toEqual([{ occurrence: at(8).toISOString(), status: 'done', detail: LATE.asleep }])
    expect(missed).toEqual([])
  })

  // Turned on at 7:50:10, between two looks: the daemon arms it then, and the
  // lid closes, or Agentda quits, before the next look.
  it('catches a slot up after a sleep or a stop that began right after the routine was turned on', async () => {
    for (const late of ['asleep', 'stopped'] as const) {
      const routines = daily({ catchUpMinutes: 180, enabled: false })
      const on = scheduled(routines)
      await on.s.tick(at(7, 50))
      routines[0].enabled = true
      on.s.arm(at(7, 50, 10))
      const { db, s, ran } = late === 'asleep' ? on : scheduled(routines, { db: on.db })
      for (const t of [at(9, 10), at(9, 10, 30), at(9, 11)]) await s.tick(t)
      await s.drain()
      expect(ran, late).toEqual([['brief', { occurrence: at(8).toISOString(), late }]])
      expect(ledger(db), late).toEqual([{ occurrence: at(8).toISOString(), status: 'done', detail: LATE[late] }])
    }
  })

  it('catches up only the newest of the slots it missed', async () => {
    const { db, s, ran } = scheduled([{ id: 'hourly', cron: '0 * * * *', prompt: 'go', enabled: true, catchUpMinutes: 180 }])
    await s.tick(at(8, 59, 30))
    await s.tick(at(12, 10)) // asleep through 9:00, 10:00, 11:00 and 12:00
    await s.tick(at(12, 10, 30))
    await s.tick(at(12, 11))
    await s.drain()
    expect(ran).toEqual([['hourly', { occurrence: at(12).toISOString(), late: 'asleep' }]])
    expect(ledger(db)).toEqual([{ occurrence: at(12).toISOString(), status: 'done', detail: LATE.asleep }])
  })

  it('arms a routine afresh when it is paused and resumed after its time, and catches nothing up', async () => {
    const routines = daily({ catchUpMinutes: 180 })
    const { db, s, ran, missed } = scheduled(routines)
    await s.tick(at(7, 59, 30))
    routines[0].enabled = false
    for (let t = at(7, 59, 45).getTime(); t < at(8, 30).getTime(); t += 30_000) await s.tick(new Date(t))
    routines[0].enabled = true
    await s.tick(at(8, 30))
    await s.tick(at(8, 30, 30))
    await s.tick(at(8, 31))
    await s.drain()
    expect([ran, missed, ledger(db)]).toEqual([[], [], []])
  })

  it('arms a routine afresh when its time or its zone is changed, and catches nothing up', async () => {
    // Each change puts its slot half an hour back: 8:00 in Berlin is 7:00 UTC in winter.
    const changes = [
      { from: { cron: '0 9 * * *', tz: 'UTC' }, to: { cron: '0 8 * * *', tz: 'UTC' }, at: Date.parse('2026-01-01T08:30:00Z') },
      { from: { cron: '0 8 * * *', tz: 'UTC' }, to: { cron: '0 8 * * *', tz: 'Europe/Berlin' }, at: Date.parse('2026-01-01T07:30:00Z') },
    ]
    for (const change of changes) {
      const routines = daily({ catchUpMinutes: 180, ...change.from })
      const { db, s, ran } = scheduled(routines)
      await s.tick(new Date('2026-01-01T06:00:00Z'))
      Object.assign(routines[0], change.to)
      for (const t of [0, 30_000, 60_000]) await s.tick(new Date(change.at + t))
      await s.drain()
      expect([ran, ledger(db)], JSON.stringify(change.to)).toEqual([[], []])
    }
  })

  it('keeps when each routine was turned on in routine_armed, for the next start to read back', async () => {
    const routines = [
      { id: 'brief', cron: '0 8 * * 1-5', tz: 'America/New_York', prompt: 'go', enabled: true },
      { id: 'digest', cron: '0 18 * * *', prompt: 'go', enabled: true },
      { id: 'off', cron: '0 9 * * *', prompt: 'go', enabled: false },
    ]
    const { db, s } = scheduled(routines)
    const armed = () => db.prepare('SELECT bot, routine, schedule, since FROM routine_armed ORDER BY routine').all()
    const brief = { bot: 'b', routine: 'brief', schedule: '0 8 * * 1-5|America/New_York', since: at(7).getTime() }
    await s.tick(at(7))
    await s.tick(at(7, 0, 30))
    expect(armed()).toEqual([brief, { bot: 'b', routine: 'digest', schedule: '0 18 * * *|', since: at(7).getTime() }])

    routines[1].enabled = false
    await s.tick(at(7, 1))
    expect(armed()).toEqual([brief])

    const next = scheduled(routines, { db })
    await next.s.tick(at(9))
    expect(armed()).toEqual([brief])
  })

  it('goes on to the routines after one whose skip its listener choked on', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const routines = [
      { id: 'first', cron: '0 9 * * *', prompt: 'go', enabled: true },
      { id: 'second', cron: '0 9 * * *', prompt: 'go', enabled: true },
    ]
    const s = new Scheduler(db, () => [persona(routines)], async () => {}, {
      missed: () => {
        throw new Error('the listener broke')
      },
    })
    await s.tick(at(8, 59, 30))
    await expect(s.tick(at(14))).resolves.toBeUndefined()
    expect(db.prepare('SELECT routine, status FROM routine_runs ORDER BY routine').all()).toEqual([
      { routine: 'first', status: 'skipped' },
      { routine: 'second', status: 'skipped' },
    ])
  })
})

describe('Run now', () => {
  it('runs a routine that is off, under a claim of its own, and says so in the ledger', async () => {
    const routines = daily({ enabled: false })
    const { db, s, ran } = scheduled(routines)
    expect(s.runNow(persona(routines), 'brief', at(10, 15))).toBe(true)
    await s.drain()
    const occurrence = `run-now:${at(10, 15).toISOString()}`
    expect(ran).toEqual([['brief', { occurrence, manual: true }]])
    expect(ledger(db)).toEqual([{ occurrence, status: 'done', detail: RUN_NOW }])
  })

  it('refuses while a run of it is going, or when there is no such routine', async () => {
    const routines = [{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }]
    let release = () => {}
    const { db, s, ran, missed } = scheduled(routines, { outcome: () => new Promise<void>((r) => (release = r)) })
    expect(s.runNow(persona(routines), 'nope', at(9, 30))).toBe(false)
    expect(s.runNow(persona(routines), 'r1', at(9, 30, 5))).toBe(true)
    expect(s.isRunning('b', 'r1')).toBe(true)
    expect(s.runNow(persona(routines), 'r1', at(9, 30, 10))).toBe(false)
    // A slot that comes due meanwhile finds the run before it still going.
    await s.tick(at(9, 31, 5))
    expect(missed).toEqual([['b', 'r1', at(9, 31).toISOString(), SKIPPED.busy]])
    release()
    await s.drain()
    expect(s.isRunning('b', 'r1')).toBe(false)
    expect(ran).toHaveLength(1)
    expect(ledger(db)).toEqual([
      { occurrence: at(9, 31).toISOString(), status: 'skipped', detail: SKIPPED.busy },
      { occurrence: `run-now:${at(9, 30, 5).toISOString()}`, status: 'done', detail: RUN_NOW },
    ])
  })
})

describe('what the ledger says of a run', () => {
  it('keeps a skipped or failed outcome in its own words, over a late run’s', async () => {
    const outcomes: RoutineOutcome[] = [
      { status: 'skipped', detail: 'quiet hours (23:00–7:00)' },
      { status: 'error', detail: 'provider exploded' },
    ]
    for (const outcome of outcomes) {
      const { db, s } = scheduled(daily({ catchUpMinutes: 180 }), { outcome: async () => outcome })
      await s.tick(at(7, 59, 30))
      await s.tick(at(9, 10))
      await s.tick(at(9, 11))
      await s.drain()
      expect(ledger(db), outcome.status).toEqual([{ occurrence: at(8).toISOString(), ...outcome }])
    }
  })

  it('records a run on time that returns nothing as done, with nothing to add', async () => {
    const { db, s } = scheduled([{ id: 'r1', cron: '* * * * *', prompt: 'go', enabled: true }])
    await s.tick(at(9, 30, 5))
    await s.drain()
    expect(ledger(db)).toEqual([{ occurrence: at(9, 30).toISOString(), status: 'done', detail: null }])
  })

  it('records a run Agentda stopped in the middle of as an error when it starts again, and does not run it again', async () => {
    const db = openDb(join(dir, `s${n++}.db`))
    const claim = db.prepare(`INSERT INTO routine_runs (bot, routine, occurrence, status) VALUES ('b', 'brief', ?, ?)`)
    claim.run(at(8, 0, 0, 0).toISOString(), 'done')
    claim.run(at(8).toISOString(), 'running')
    const { s, ran } = scheduled(daily(), { db })
    s.start()
    s.stop()
    expect(ledger(db)).toEqual([
      { occurrence: at(8, 0, 0, 0).toISOString(), status: 'done', detail: null },
      { occurrence: at(8).toISOString(), status: 'error', detail: 'Agentda stopped during the run' },
    ])
    await s.tick(at(8, 1))
    await s.drain()
    expect(ran).toEqual([])
  })
})

describe('time zones', () => {
  it('reads a routine’s cron in its own zone', async () => {
    // Monday 14 December 2026, when New York is five hours behind UTC and
    // Tokyo nine ahead: 8:00 there is 13:00 UTC, and 23:00 UTC the day before.
    for (const [tz, slot] of [
      ['America/New_York', '2026-12-14T13:00:00.000Z'],
      ['Asia/Tokyo', '2026-12-13T23:00:00.000Z'],
    ]) {
      const { db, s } = scheduled([{ id: 'brief', cron: '0 8 * * 1-5', tz, prompt: 'go', enabled: true }])
      await s.tick(new Date(Date.parse(slot) + 30_000))
      await s.drain()
      expect(ledger(db), tz).toEqual([{ occurrence: slot, status: 'done', detail: null }])
    }
  })

  it('says a skip is today’s by the routine’s own zone, however the zone is spelled', async () => {
    // Each slot is at 0:30 in its zone and missed until 23:30 there: the same
    // day there, and on any one machine's clock two days for one of them.
    // cron-parser reads these spellings of a zone, and Intl throws on them.
    const cases = [
      { tz: 'UTC+5', on: '2026-01-01T19:29:30Z', woke: '2026-01-02T18:30:00Z', slot: '2026-01-01T19:30:00.000Z' },
      { tz: 'UTC-7', on: '2026-01-01T07:29:30Z', woke: '2026-01-02T06:30:00Z', slot: '2026-01-01T07:30:00.000Z' },
    ]
    for (const { tz, on, woke, slot } of cases) {
      const { s, missed } = scheduled([{ id: 'brief', cron: '30 0 * * *', tz, prompt: 'go', enabled: true }])
      await s.tick(new Date(on))
      await expect(s.tick(new Date(woke)), tz).resolves.toBeUndefined()
      expect(missed, tz).toEqual([['b', 'brief', slot, SKIPPED.asleep]])
    }
  })

  // New York goes back from 2:00 to 1:00 on 1 November 2026, so 1:30 there
  // comes at 5:30 UTC and again at 6:30. Lord Howe Island goes back from 2:00
  // to 1:30 on 5 April 2026, and Troll from 3:00 to 1:00 on 25 October 2026.
  it('runs each slot in the hour that comes twice, the night the clocks go back, at the first of them only', async () => {
    for (const [cron, tz, from, to, slots] of [
      ['0,30 1 * * *', 'America/New_York', '2026-11-01T04:59:10Z', '2026-11-01T06:32:10Z', ['2026-11-01T05:00:00.000Z', '2026-11-01T05:30:00.000Z']],
      ['45 1 * * *', 'Australia/Lord_Howe', '2026-04-04T14:44:10Z', '2026-04-04T15:17:10Z', ['2026-04-04T14:45:00.000Z']],
      ['30 1 * * *', 'Antarctica/Troll', '2026-10-24T23:29:10Z', '2026-10-25T01:32:10Z', ['2026-10-24T23:30:00.000Z']],
    ] as const) {
      const { db, s, ran } = scheduled([{ id: 'late', cron, tz, prompt: 'go', enabled: true }])
      for (let t = Date.parse(from); t <= Date.parse(to); t += 30_000) await s.tick(new Date(t))
      await s.drain()
      expect(ran, tz).toEqual(slots.map((occurrence) => ['late', { occurrence }]))
      expect(ledger(db), tz).toEqual(slots.map((occurrence) => ({ occurrence, status: 'done', detail: null })))
    }
  })

  it('passes over the second of them too when its bot skipped the first, as in quiet hours', async () => {
    const { db, s, ran } = scheduled([{ id: 'late', cron: '30 1 * * *', tz: 'America/New_York', prompt: 'go', enabled: true }], {
      outcome: async () => ({ status: 'skipped', detail: 'quiet hours' }),
    })
    for (let t = Date.parse('2026-11-01T05:30:10Z'); t <= Date.parse('2026-11-01T06:32:10Z'); t += 30_000) await s.tick(new Date(t))
    await s.drain()
    expect(ran).toEqual([['late', { occurrence: '2026-11-01T05:30:00.000Z' }]])
    expect(ledger(db)).toEqual([{ occurrence: '2026-11-01T05:30:00.000Z', status: 'skipped', detail: 'quiet hours' }])
  })

  it('runs a slot in the hour that comes twice once, late, or says it was missed, when this computer slept through the first of them', async () => {
    const occurrence = '2026-11-01T06:30:00.000Z'
    for (const catchUpMinutes of [180, 0]) {
      const { db, s, ran } = scheduled([{ id: 'late', cron: '30 1 * * *', tz: 'America/New_York', prompt: 'go', enabled: true, catchUpMinutes }])
      for (const t of ['2026-11-01T05:20:00Z', '2026-11-01T06:40:00Z', '2026-11-01T06:40:30Z', '2026-11-01T06:41:00Z']) await s.tick(new Date(t))
      await s.drain()
      expect(ran).toEqual(catchUpMinutes ? [['late', { occurrence, late: 'asleep' }]] : [])
      expect(ledger(db)).toEqual([catchUpMinutes ? { occurrence, status: 'done', detail: LATE.asleep } : { occurrence, status: 'skipped', detail: SKIPPED.asleep }])
    }
  })

  // At the second 1:10, the clock still has 1:30 to come.
  it('runs a slot in the hour that comes twice at the second of them, when it was turned on or Agentda started in between', async () => {
    const slot = '2026-11-01T06:30:00.000Z'
    const routines: Persona['routines'] = [{ id: 'late', cron: '30 1 * * *', tz: 'America/New_York', prompt: 'go', enabled: false }]
    const on = scheduled(routines)
    for (let t = Date.parse('2026-11-01T05:20:00Z'); t <= Date.parse('2026-11-01T06:31:00Z'); t += 30_000) {
      routines[0].enabled = t >= Date.parse('2026-11-01T06:10:00Z')
      await on.s.tick(new Date(t))
    }
    await on.s.drain()
    expect(on.ran).toEqual([['late', { occurrence: slot }]])
    expect(ledger(on.db)).toEqual([{ occurrence: slot, status: 'done', detail: null }])

    const before = scheduled([{ ...routines[0], enabled: true }])
    await before.s.tick(new Date('2026-10-31T12:00:00Z'))
    const { db, s, ran } = scheduled([{ ...routines[0], enabled: true }], { db: before.db })
    for (let t = Date.parse('2026-11-01T06:10:00Z'); t <= Date.parse('2026-11-01T06:31:00Z'); t += 30_000) await s.tick(new Date(t))
    await s.drain()
    expect(ran).toEqual([['late', { occurrence: slot }]])
    expect(ledger(db)).toEqual([
      { occurrence: '2026-11-01T05:30:00.000Z', status: 'skipped', detail: SKIPPED.stopped },
      { occurrence: slot, status: 'done', detail: null },
    ])
  })

  // Chatham's clocks go from 2:45 to 3:45 on 27 September 2026, which is
  // 14:00 UTC the day before.
  it('runs nothing early when the slot it is given is still to come', async () => {
    const { db, s, ran } = scheduled([{ id: 'hourly', cron: '0 * * * *', tz: 'Pacific/Chatham', prompt: 'go', enabled: true }])
    await s.tick(new Date('2026-09-26T14:00:00Z'))
    await s.drain()
    expect([ran, ledger(db)]).toEqual([[], []])
  })

  it('passes over a zone it does not know, as it does a malformed cron', async () => {
    const { db, s, ran } = scheduled([{ id: 'brief', cron: '* * * * *', tz: 'Mars/Olympus', prompt: 'go', enabled: true }])
    await expect(s.tick(at(9, 30, 5))).resolves.toBeUndefined()
    expect([ran, ledger(db)]).toEqual([[], []])
  })
})

describe('routineName', () => {
  it('says a routine’s id in words', () => {
    expect(routineName('morning-brief')).toBe('Morning brief')
    expect(routineName('weekly_report')).toBe('Weekly report')
    expect(routineName('--end-of--day_')).toBe('End of day')
  })
})
