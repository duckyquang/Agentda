import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, installPersona, LATE, loadPersona, loadPersonas, openDb, type Persona, RUN_NOW, Scheduler, withPacks } from '@agentda/core'
import { connectorPacks } from '@agentda/mcp-connectors'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { canRead, NOTHING_TO_READ, routineRunner, Schedule } from '../src/schedule'

// SYNTHETIC: the GitHub token, the ledger's rows and every bot are made up,
// but for the shipped assistant and the chief example, which are copied in.
// The scheduler is a stand-in that runs nothing. Nothing here starts a server
// or reaches GitHub: whether a brief could read is for the gate to say, from
// the bot's policy alone.

const shipped = fileURLToPath(new URL('../../../bots/assistant', import.meta.url))
const chief = fileURLToPath(new URL('../../../examples/bots/chief', import.meta.url))
const assistant = loadPersona(shipped)
// An empty environment, so nothing set in the shell running this gets read.
const packs = connectorPacks({ command: 'node', args: ['server.ts'] }, undefined, {})

describe('whether a brief has anything to read', () => {
  it('has, for the assistant, once GitHub is connected, and not before', () => {
    expect(canRead(withPacks(assistant, packs, { GITHUB_TOKEN: 'x' }))).toBe(true)
    expect(canRead(withPacks(assistant, packs, {}))).toBe(false)
  })

  // A bot in Auto with a GitHub server of its own: in a chat its search runs
  // unasked. A scheduled run is refused whatever isn't auto-approved, so a
  // brief there would have every read refused.
  it('hasn’t when its search would run only because the bot is in Auto', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentda-schedule-'))
    const briefer = (toml = '') => {
      writeFileSync(join(dir, 'bot.toml'), `id = "briefer"\nmode = "auto"\nmcp_config = "mcp.json"\n${toml}`)
      return loadPersona(dir)
    }
    try {
      writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { github: { command: 'node', args: ['github.mjs'] } } }))
      expect(decide('mcp__github__issues_search', briefer().policy)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
      expect(canRead(briefer())).toBe(false)
      expect(canRead(briefer('auto_approve = ["mcp__github__issues_search"]\n'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// As the daemon runs one, with a Telegram chat as the bot's home: a bridge
// that speaks for the bot there is running. The daemon's live tests run no
// bridge, so this is the one place a routine's home is anything but the
// bot's own thread.
describe('where a routine’s run posts', () => {
  it('in the bot’s own thread for the brief, which only reads, while a bridge is the bot’s home, and at home for any other routine', async () => {
    const said: string[] = []
    // The routine each run says it was, in what it leaves in the thread.
    const runs: unknown[] = []
    const run = routineRunner({
      home: () => '42',
      note: (_p, chat, text, meta) => void (said.push(`${chat}: ${text}`), runs.push(meta.routine)),
      turn: async (_p, chat, prompt, _task, opts) => {
        said.push(`${chat}: ${prompt}${opts.readsOnly ? ' (reads only)' : ''}`)
        runs.push(opts.routine)
        opts.outcome({ status: 'done' })
      },
      replay: () => undefined,
    })
    const bot = { ...assistant, routines: [...assistant.routines, { id: 'digest', cron: '0 9 * * *', prompt: 'Write the digest.', enabled: true }] }
    // A routine of its bot.toml's own under the brief's id, as a person may write one.
    const own = { ...assistant, routines: [{ id: 'morning-brief', cron: '0 9 * * *', prompt: 'Say good morning.', enabled: true }] }
    const slot = { occurrence: '2026-12-14T08:00:00.000Z' }
    expect(await run(withPacks(bot, packs, { GITHUB_TOKEN: 'x' }), 'morning-brief', 'Write my morning brief.', slot)).toEqual({ status: 'done' })
    expect(await run(withPacks(bot, packs, { GITHUB_TOKEN: 'x' }), 'digest', 'Write the digest.', slot)).toEqual({ status: 'done' })
    expect(await run(withPacks(own, packs, { GITHUB_TOKEN: 'x' }), 'morning-brief', 'Say good morning.', slot)).toEqual({ status: 'done' })
    // A brief with nothing to read is skipped where it would have posted.
    expect(await run(withPacks(bot, packs, {}), 'morning-brief', 'Write my morning brief.', slot)).toEqual({ status: 'skipped', detail: NOTHING_TO_READ })
    expect(said).toEqual([
      'desktop:assistant: Write my morning brief. (reads only)',
      '42: Write the digest.',
      '42: Say good morning.',
      `desktop:assistant: (skipped: ${NOTHING_TO_READ})`,
    ])
    // Only the brief says it only reads, which is how the page tells the brief
    // it runs from a routine of the bot.toml's under its id.
    const briefRun = { id: 'morning-brief', occurrence: slot.occurrence, readsOnly: true }
    expect(runs).toEqual([briefRun, { id: 'digest', occurrence: slot.occurrence }, { id: 'morning-brief', occurrence: slot.occurrence }, briefRun])
  })
})

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentda-schedule-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

// A Monday, at 06:00 UTC.
const MONDAY = new Date('2026-12-14T06:00:00Z')

// A bots folder and a database of their own, read as the daemon reads them,
// with GitHub connected, and a scheduler that only keeps what it was asked to
// run: one run of a routine at a time, as the real one does. It arms routines
// as the real one does too, and looks for one that is due only when a test
// ticks it.
function harness(from = shipped) {
  const home = mkdtempSync(join(root, 'home-'))
  const botsDir = join(home, 'bots')
  mkdirSync(botsDir)
  const db = openDb(join(home, 'agentda.db'))
  const read = () => loadPersonas(botsDir).map((p) => withPacks(p, packs, { GITHUB_TOKEN: 'x' }))
  let personas: Persona[] = []
  const reloads: string[] = []
  // Each start of bridges and watches, and what the next throws, if anything.
  const restarts = { n: 0, fail: undefined as Error | undefined }
  const running = new Set<string>()
  const scheduler = new Scheduler(db, () => personas, async () => {})
  const schedule = new Schedule({
    personas: () => personas,
    reload: (bot) => {
      reloads.push(bot)
      personas = read()
    },
    patch: (bot, routines) => {
      personas = personas.map((p) => (p.id === bot ? { ...p, routines } : p))
    },
    restart: () => {
      restarts.n++
      if (restarts.fail) throw restarts.fail
    },
    shipped: from,
    db,
    scheduler: {
      runNow: (p, id) => {
        if (running.has(`${p.id}/${id}`)) return false
        running.add(`${p.id}/${id}`)
        return true
      },
      isRunning: (bot, id) => running.has(`${bot}/${id}`),
      arm: (now) => scheduler.arm(now),
    },
    now: () => MONDAY,
  })
  const bot = (id: string, toml: string) => {
    mkdirSync(join(botsDir, id))
    writeFileSync(join(botsDir, id, 'bot.toml'), `id = "${id}"\n${toml}`)
    personas = read()
  }
  const install = (template: string) => {
    installPersona(template, botsDir)
    personas = read()
  }
  const toml = (id: string) => readFileSync(join(botsDir, id, 'bot.toml'), 'utf8')
  return { schedule, db, bot, install, toml, reloads, restarts, running, botsDir, scheduler }
}

// The brief as the page leaves it in a bot.toml.
const brief = (lines: string) => `\n[[routines]]\nid = "morning-brief"\n${lines}reads_only = true\nprompt = "brief me"\n`

// A refusal as the route answers it.
function refusal(f: () => unknown) {
  try {
    f()
  } catch (err) {
    const { message, kind, field } = err as Error & { kind?: string; field?: string }
    return { error: message, ...(kind && { kind }), ...(field && { field }) }
  }
  throw new Error('it was not refused')
}

describe('what the Scheduled view shows', () => {
  it('offers the brief to a bot with GitHub’s tools until it is set up, shows it on or paused after, and offers it to no other bot', () => {
    const h = harness()
    h.install(shipped)
    h.install(chief)
    h.bot('scout', 'packs = ["github"]\n')
    h.bot('on', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "Europe/London"\n')}`)
    h.bot('paused', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "Europe/London"\nenabled = false\n')}`)
    h.bot('coder', 'provider = "codex"\npacks = ["github"]\n')
    h.bot('shipped-coder', `provider = "codex"\npacks = ["github"]\n${brief('cron = "0 8 * * 1-5"\nenabled = false\n')}`)
    h.bot('plain', 'packs = ["gmail"]\n')
    const view = (bot: string) => {
      const { brief, routines } = h.schedule.list(bot)
      return [brief.state, brief.canRead, routines.map((r) => [r.id, r.editable])]
    }
    // As shipped it is offered, and not listed as a routine.
    expect(view('assistant')).toEqual(['offer', true, []])
    expect(view('scout')).toEqual(['offer', true, []])
    expect(view('on')).toEqual(['on', true, [['morning-brief', true]]])
    expect(view('paused')).toEqual(['paused', true, [['morning-brief', true]]])
    // Codex runs no GitHub tools, so as shipped it is nothing at all there.
    expect(view('coder')).toEqual(['none', false, []])
    expect(view('shipped-coder')).toEqual(['none', false, []])
    expect(view('plain')).toEqual(['none', false, []])
    // A routine of its own that only shares the brief's id.
    expect(view('chief')).toEqual(['none', false, [['morning-brief', false]]])
    expect(h.schedule.list('chief').quietHours).toEqual({ start: 23, end: 7 })
    expect(h.schedule.list('scout').quietHours).toBeNull()
    expect(h.schedule.list('scout').zone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })

  // With TZ empty, or a zone Intl doesn't know, Node keeps the clock in UTC
  // and names it Etc/Unknown, or nothing.
  it('says a routine with no zone of its own runs in UTC when this computer’s zone has no name', () => {
    const h = harness()
    h.bot('scout', 'packs = ["github"]\n')
    const was = process.env.TZ
    try {
      for (const tz of ['', 'Nowhere/Land']) {
        process.env.TZ = tz
        expect(h.schedule.list('scout').zone, tz).toBe('UTC')
      }
    } finally {
      if (was === undefined) delete process.env.TZ
      else process.env.TZ = was
    }
  })

  it('says a routine’s time and days when the form can, and leaves a cron it can’t to be shown as it is', () => {
    const h = harness()
    const crons = [
      ...['0 8 * * 1-5', '30 7 * * *', '5 18 * * 0,6', '0 9 * * 5-7', '0 9 * * 7,1', '0 9 * * 0-7'],
      ...['*/15 9 * * *', '0 9-17 * * 1-5', '0 9 1 * *', '0 9 * 1 *', '0 5 * * * *', '0 9 * * MON', '0 9 * * 5-2', '60 9 * * *', '0 24 * * *'],
    ]
    h.bot('chief', crons.map((cron, i) => `\n[[routines]]\nid = "r${i}"\ncron = "${cron}"\nprompt = "p"\n`).join(''))
    const { routines } = h.schedule.list('chief')
    expect(routines.map((r) => [r.cron, r.time, r.days])).toEqual([
      ['0 8 * * 1-5', '08:00', [1, 2, 3, 4, 5]],
      ['30 7 * * *', '07:30', [0, 1, 2, 3, 4, 5, 6]],
      ['5 18 * * 0,6', '18:05', [0, 6]],
      ['0 9 * * 5-7', '09:00', [0, 5, 6]],
      ['0 9 * * 7,1', '09:00', [0, 1]],
      ['0 9 * * 0-7', '09:00', [0, 1, 2, 3, 4, 5, 6]],
      ['*/15 9 * * *', null, null],
      ['0 9-17 * * 1-5', null, null],
      ['0 9 1 * *', null, null],
      ['0 9 * 1 *', null, null],
      // Every hour at five past, to the second.
      ['0 5 * * * *', null, null],
      ['0 9 * * MON', null, null],
      ['0 9 * * 5-2', null, null],
      ['60 9 * * *', null, null],
      ['0 24 * * *', null, null],
    ])
    // None has a zone of its own, nor is any the brief, or recorded.
    expect(routines.map((r) => [r.tz, r.editable, r.recorded])).toEqual(crons.map(() => [null, false, false]))
  })

  it('lets the page change only the brief, and says which routines were recorded', () => {
    const h = harness()
    h.bot(
      'scout',
      'packs = ["github"]\n\n[[routines]]\nid = "digest"\ncron = "0 9 * * 1"\nreads_only = true\nprompt = "p"\n\n[[routines]]\nid = "pay"\ncron = "0 9 * * 1"\nprompt = "p"\nsteps = "pay.toml"\n',
    )
    expect(h.schedule.list('scout').routines.map((r) => [r.id, r.editable, r.recorded])).toEqual([
      ['digest', false, false],
      ['pay', false, true],
    ])
  })

  it('says when each routine runs next, in its own zone, and nothing for one that is off or can’t be read', () => {
    const h = harness()
    const routine = (id: string, cron: string, tz: string, enabled = true) => `\n[[routines]]\nid = "${id}"\ncron = "${cron}"\ntz = "${tz}"\nprompt = "p"\nenabled = ${enabled}\n`
    h.bot(
      'chief',
      routine('london', '0 8 * * 1-5', 'Europe/London') +
        routine('york', '0 8 * * 1-5', 'America/New_York') +
        routine('off', '0 8 * * 1-5', 'UTC', false) +
        routine('garbled', 'every morning', 'UTC') +
        routine('nowhere', '0 8 * * *', 'Mars/Base'),
    )
    expect(h.schedule.list('chief').routines.map((r) => r.next)).toEqual(['2026-12-14T08:00:00.000Z', '2026-12-14T13:00:00.000Z', null, null, null])
  })

  it('tells how a routine last ran, whether late or asked for, from the newest row the ledger has for it', () => {
    const h = harness()
    h.bot('scout', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\n')}`)
    const last = () => h.schedule.list('scout').routines[0].last
    expect(last()).toBeNull()
    const row = h.db.prepare('INSERT INTO routine_runs (bot, routine, occurrence, ran_at, status, detail) VALUES (?, ?, ?, ?, ?, ?)')
    row.run('scout', 'morning-brief', '2026-12-11T08:00:00.000Z', '2026-12-11 09:12:00', 'done', LATE.asleep)
    expect(last()).toEqual({ occurrence: '2026-12-11T08:00:00.000Z', status: 'done', detail: LATE.asleep, ranAt: '2026-12-11T09:12:00.000Z', late: 'asleep' })
    // Written later, but it ran earlier; and other routines' and bots' rows.
    row.run('scout', 'morning-brief', '2026-12-10T08:00:00.000Z', '2026-12-10 08:00:00', 'done', null)
    row.run('scout', 'digest', '2026-12-12T08:00:00.000Z', '2026-12-12 08:00:00', 'done', RUN_NOW)
    row.run('other', 'morning-brief', 'run-now:2026-12-12T08:00:00.000Z', '2026-12-12 08:00:00', 'done', RUN_NOW)
    expect(last()?.occurrence).toBe('2026-12-11T08:00:00.000Z')
    row.run('scout', 'morning-brief', '2026-12-12T08:00:00.000Z', '2026-12-12 08:31:00', 'done', LATE.stopped)
    expect(last()).toMatchObject({ status: 'done', late: 'stopped' })
    row.run('scout', 'morning-brief', 'run-now:2026-12-12T10:15:00.000Z', '2026-12-12 10:15:00', 'done', RUN_NOW)
    expect(last()).toEqual({ occurrence: 'run-now:2026-12-12T10:15:00.000Z', status: 'done', detail: RUN_NOW, ranAt: '2026-12-12T10:15:00.000Z', manual: true })
    // Two in the same second: the one written last. Asked for, whatever came
    // of it.
    row.run('scout', 'morning-brief', 'run-now:2026-12-12T10:15:30.000Z', '2026-12-12 10:15:00', 'skipped', 'soft budget reached: 50 turns per day (estimate)')
    expect(last()).toMatchObject({ status: 'skipped', manual: true })
    expect(last()).not.toHaveProperty('late')
  })
})

describe('turning the brief on, moving it and pausing it', () => {
  it('gives a bot without the brief the shipped one, on, at the time and in the zone the page sent', () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    const before = h.toml('scout')
    const view = h.schedule.set('scout', 'morning-brief', { time: '07:30', days: [5, 1, 3], tz: 'Asia/Tokyo', enabled: true, shown: 'offer' })
    expect(h.reloads).toEqual(['scout'])
    const ship = assistant.routines.find((r) => r.id === 'morning-brief')!
    expect(view.brief.state).toBe('on')
    expect(view.routines).toEqual([
      {
        id: 'morning-brief',
        name: 'Morning brief',
        cron: '30 7 * * 1,3,5',
        tz: 'Asia/Tokyo',
        time: '07:30',
        days: [1, 3, 5],
        enabled: true,
        editable: true,
        recorded: false,
        prompt: ship.prompt,
        running: false,
        // Wednesday at 07:30 in Tokyo.
        next: '2026-12-15T22:30:00.000Z',
        last: null,
      },
    ])
    expect(loadPersona(join(h.botsDir, 'scout')).routines).toEqual([{ ...ship, cron: '30 7 * * 1,3,5', tz: 'Asia/Tokyo', enabled: true }])
    expect(h.toml('scout').startsWith(before)).toBe(true)
  })

  // Added last in the file, as the shipped one is, where a setting written
  // below it by hand is read as the brief's.
  it('ends a brief it gives a bot as the shipped one ends, saying where a setting of the bot’s own goes, and takes that out with it', () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    const before = h.toml('scout')
    h.schedule.set('scout', 'morning-brief', { enabled: true, shown: 'offer' })
    const end = (src: string) => src.trimEnd().split('\n').slice(-2)
    expect(end(h.toml('scout'))).toEqual(end(readFileSync(join(shipped, 'bot.toml'), 'utf8')))
    h.schedule.remove('scout', 'morning-brief')
    expect(h.toml('scout')).toBe(before)
  })

  it('turns the brief on with no time or days sent at the shipped one’s, on unless told otherwise, and with no zone sent in this computer’s', () => {
    const h = harness()
    h.install(shipped)
    h.bot('scout', 'packs = ["github"]\n')
    h.bot('later', 'packs = ["github"]\n')
    const set = (bot: string, body: object) => h.schedule.set(bot, 'morning-brief', body).routines.map((r) => [r.cron, r.tz, r.enabled])
    // Off, as it shipped, it goes on as a missing one does.
    expect(set('assistant', { tz: 'Europe/London', shown: 'offer' })).toEqual([['0 8 * * 1-5', 'Europe/London', true]])
    expect(set('scout', { shown: 'offer' })).toEqual([['0 8 * * 1-5', Intl.DateTimeFormat().resolvedOptions().timeZone, true]])
    expect(h.schedule.set('later', 'morning-brief', { time: '09:00', days: [1], tz: 'UTC', enabled: false, shown: 'offer' }).brief.state).toBe('paused')
  })

  // Turned on by hand in bot.toml, where it runs in this computer's zone.
  it('pauses a brief with no zone of its own in this computer’s, so that it isn’t taken for the shipped one, never set up', () => {
    const h = harness()
    h.bot('scout', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\nenabled = true\n')}`)
    expect(h.schedule.list('scout').brief.state).toBe('on')
    const { brief: after, routines } = h.schedule.set('scout', 'morning-brief', { enabled: false })
    expect([after.state, routines.map((r) => r.tz)]).toEqual(['paused', [Intl.DateTimeFormat().resolvedOptions().timeZone]])
  })

  it('turns the shipped brief on where it stands in bot.toml, and changes nothing else in the file', () => {
    const h = harness()
    h.install(shipped)
    const before = h.toml('assistant')
    // No bot named: the default one.
    const view = h.schedule.set(undefined, 'morning-brief', { time: '08:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London', enabled: true, shown: 'offer' })
    expect(h.toml('assistant')).toBe(before.replace('id = "morning-brief"\n', 'id = "morning-brief"\ntz = "Europe/London"\n').replace('enabled = false', 'enabled = true'))
    expect(view.brief).toEqual({ state: 'on', canRead: true })
    expect(h.reloads).toEqual(['assistant'])
  })

  it('pauses and resumes the brief with its zone kept, and moves its time or its days alone', () => {
    const h = harness()
    h.bot('scout', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "Europe/London"\n')}`)
    const set = (body: object) => {
      const { brief, routines } = h.schedule.set('scout', 'morning-brief', body)
      return [brief.state, routines[0].cron, routines[0].tz, routines[0].next]
    }
    expect(set({ enabled: false })).toEqual(['paused', '0 8 * * 1-5', 'Europe/London', null])
    expect(set({ enabled: true })).toEqual(['on', '0 8 * * 1-5', 'Europe/London', '2026-12-14T08:00:00.000Z'])
    expect(set({ time: '06:45' })).toEqual(['on', '45 6 * * 1-5', 'Europe/London', '2026-12-14T06:45:00.000Z'])
    expect(set({ days: [6, 0] })).toEqual(['on', '45 6 * * 0,6', 'Europe/London', '2026-12-19T06:45:00.000Z'])
    expect(set({ days: [0, 1, 2, 3, 4, 5, 6], tz: 'America/New_York' })).toEqual(['on', '45 6 * * *', 'America/New_York', '2026-12-14T11:45:00.000Z'])
    expect(h.reloads).toEqual(['scout', 'scout', 'scout', 'scout', 'scout'])
  })

  // The scheduler's next look may come after the lid has closed.
  it('arms the brief as it turns it on or moves it, and forgets it as it pauses or removes it, without waiting for the scheduler to look', () => {
    const h = harness()
    h.bot('scout', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\nenabled = false\n')}`)
    const armed = () => h.db.prepare('SELECT bot, routine, schedule, since FROM routine_armed').all()
    const row = { bot: 'scout', routine: 'morning-brief', since: MONDAY.getTime() }
    h.schedule.set('scout', 'morning-brief', { enabled: true })
    expect(armed()).toEqual([{ ...row, schedule: '0 8 * * 1-5|UTC' }])
    h.schedule.set('scout', 'morning-brief', { time: '07:00' })
    expect(armed()).toEqual([{ ...row, schedule: '0 7 * * 1-5|UTC' }])
    h.schedule.set('scout', 'morning-brief', { enabled: false })
    expect(armed()).toEqual([])
    // Turned on again and taken out before the next look: on again with the
    // same time after that, a slot in between would read as missed.
    h.schedule.set('scout', 'morning-brief', { enabled: true })
    h.schedule.remove('scout', 'morning-brief')
    expect(armed()).toEqual([])
  })

  // The scheduler never runs a cron or a zone it can't read, so no run of one
  // falls in quiet hours. The page shows the cron as it was written.
  it('turns on a brief whose cron or zone was written by hand past reading, on a bot with quiet hours', () => {
    const h = harness()
    h.bot('garbled', `packs = ["github"]\nquiet_hours = { start = 23, end = 7 }\n${brief('cron = "every morning"\ntz = "UTC"\nenabled = false\n')}`)
    h.bot('nowhere', `packs = ["github"]\nquiet_hours = { start = 23, end = 7 }\n${brief('cron = "0 8 * * *"\ntz = "Mars/Base"\nenabled = false\n')}`)
    for (const bot of ['garbled', 'nowhere']) {
      expect(h.schedule.set(bot, 'morning-brief', { enabled: true }).routines.map((r) => [r.enabled, r.next])).toEqual([[true, null]])
    }
  })

  it('removes the brief, offers it again, and says it has gone when asked again', () => {
    const h = harness()
    h.install(shipped)
    h.schedule.set('assistant', 'morning-brief', { tz: 'Europe/London', enabled: true, shown: 'offer' })
    const view = h.schedule.remove('assistant', 'morning-brief')
    expect([view.brief.state, view.routines]).toEqual(['offer', []])
    expect(loadPersona(join(h.botsDir, 'assistant')).routines).toEqual([])
    expect(h.reloads).toEqual(['assistant', 'assistant'])
    expect(refusal(() => h.schedule.remove('assistant', 'morning-brief'))).toEqual({ error: "There's no morning brief for Assistant any more: reload the page.", kind: 'gone' })
  })

  // Without a reload, the bots as last read are not the file.
  it('shows and changes the brief as bot.toml has it now, when it was added or taken out by hand since the bots were read', () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    const cfg = join(h.botsDir, 'scout', 'bot.toml')
    appendFileSync(cfg, `${brief("cron = \"0 8 * * 1-5\"\ntz = \"UTC\"\nenabled = false\n")}`.replace('id = "morning-brief"', "id = 'morning-brief'"))
    expect(h.schedule.list('scout').brief.state).toBe('paused')
    h.schedule.set('scout', 'morning-brief', { enabled: true })
    expect(loadPersona(join(h.botsDir, 'scout')).routines.map((r) => [r.id, r.enabled, r.prompt])).toEqual([['morning-brief', true, 'brief me']])
    writeFileSync(cfg, 'id = "scout"\nname = "Scout"\npacks = ["github"]\n')
    expect(refusal(() => h.schedule.remove('scout', 'morning-brief'))).toEqual({ error: "There's no morning brief for Scout any more: reload the page.", kind: 'gone' })
    // The page reloaded, as it was told to.
    expect(h.schedule.list('scout')).toMatchObject({ brief: { state: 'offer' }, routines: [] })
  })

  // A page still open from before shows it on: pausing it there would write
  // it back, and running it would run what the file no longer has.
  it('takes a brief out of bot.toml by hand out of the scheduler too, and refuses to pause or run it from a page that still shows it', () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    const cfg = join(h.botsDir, 'scout', 'bot.toml')
    const before = h.toml('scout')
    h.schedule.set('scout', 'morning-brief', { tz: 'UTC', enabled: true, shown: 'offer' })
    const armed = () => h.db.prepare('SELECT bot, routine FROM routine_armed').all()
    expect(armed()).toEqual([{ bot: 'scout', routine: 'morning-brief' }])
    writeFileSync(cfg, before)
    const gone = { error: "There's no morning brief for Scout any more: reload the page.", kind: 'gone' }
    expect(refusal(() => h.schedule.set('scout', 'morning-brief', { enabled: false, shown: 'on' }))).toEqual(gone)
    expect(refusal(() => h.schedule.run('scout', 'morning-brief'))).toEqual(gone)
    expect([h.toml('scout'), h.running.size, armed(), h.reloads]).toEqual([before, 0, [], ['scout', 'scout']])
    expect(h.schedule.list('scout')).toMatchObject({ brief: { state: 'offer' }, routines: [] })
  })

  // Once another tab, or a reload, had read the bots again, they no longer
  // had the brief either: a page still showing it wrote it back, and moved
  // without a word on whether it was on, it went back on.
  it('refuses a change from a page that still shows a brief taken out by hand, whatever read the bots since, and adds one only from the offer', () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    const cfg = join(h.botsDir, 'scout', 'bot.toml')
    const before = h.toml('scout')
    const armed = () => h.db.prepare('SELECT bot, routine FROM routine_armed').all()
    const gone = { error: "There's no morning brief for Scout any more: reload the page.", kind: 'gone' }
    h.schedule.set('scout', 'morning-brief', { time: '12:00', days: [6], tz: 'UTC', enabled: true, shown: 'offer' })
    writeFileSync(cfg, before)
    // Another tab opens Scheduled.
    expect(h.schedule.list('scout').brief.state).toBe('offer')
    expect(refusal(() => h.schedule.set('scout', 'morning-brief', { enabled: false, shown: 'on' }))).toEqual(gone)
    expect(refusal(() => h.schedule.set('scout', 'morning-brief', { time: '07:30', days: [1, 2, 3, 4, 5], tz: 'UTC', shown: 'paused' }))).toEqual(gone)
    // Nor from anything that doesn't say it showed the offer.
    expect(refusal(() => h.schedule.set('scout', 'morning-brief', { time: '07:30' }))).toEqual(gone)
    expect([h.toml('scout'), armed()]).toEqual([before, []])
    expect(h.schedule.set('scout', 'morning-brief', { time: '07:30', days: [1, 2, 3, 4, 5], tz: 'UTC', enabled: true, shown: 'offer' }).brief.state).toBe('on')
    expect(armed()).toEqual([{ bot: 'scout', routine: 'morning-brief' }])
  })

  // Turned on from a tab that still offered it, a brief another tab had set
  // up meanwhile took the offer's time and days instead of its own.
  it('refuses to turn on from the offer a brief set up since the page offered it, and writes nothing', () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    h.schedule.set('scout', 'morning-brief', { time: '06:30', days: [1, 3], tz: 'UTC', enabled: true, shown: 'offer' })
    const before = h.toml('scout')
    const offered = { time: '08:00', days: [1, 2, 3, 4, 5], tz: 'UTC', enabled: true, shown: 'offer' }
    expect(refusal(() => h.schedule.set('scout', 'morning-brief', offered))).toEqual({ error: 'Scout has a morning brief already: reload the page.', kind: 'already' })
    expect(h.toml('scout')).toBe(before)
    expect(h.schedule.list('scout').routines.map((r) => [r.time, r.days])).toEqual([['06:30', [1, 3]]])
  })

  it('shows the brief as last read while its bot.toml is half edited, and as the file has it while another bot’s is', () => {
    const h = harness()
    h.bot('scout', `name = "Scout"\npacks = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\nenabled = false\n')}`)
    h.bot('other', 'name = "Other"\n')
    const cfg = (bot: string) => join(h.botsDir, bot, 'bot.toml')
    writeFileSync(cfg('scout'), `id = "scout"\nname = "Scout\n`)
    expect(h.schedule.list('scout').brief.state).toBe('paused')
    writeFileSync(cfg('scout'), 'id = "scout"\nname = "Scout"\npacks = ["github"]\n')
    writeFileSync(cfg('other'), 'id = "other"\nname = \n')
    expect(h.schedule.list('scout').brief.state).toBe('offer')
    expect(refusal(() => h.schedule.run('scout', 'morning-brief'))).toEqual({ error: "There's no morning brief for Scout any more: reload the page.", kind: 'gone' })
    expect(h.running.size).toBe(0)
    writeFileSync(cfg('other'), 'id = "other"\nname = "Other"\n')
    expect(h.schedule.list('scout').brief.state).toBe('offer')
  })

  // A change is written into the file, which has to read first. The parser's
  // own words quote the file, and mean nothing on the page; the loader's say
  // what is missing.
  it('changes nothing in a bot.toml that is half edited, and says so in words, with the line the edit has got to', () => {
    const h = harness()
    h.bot('scout', `name = "Scout"\npacks = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\nenabled = false\n')}`)
    const cfg = join(h.botsDir, 'scout', 'bot.toml')
    for (const [half, error] of [
      ['id = "scout"\nname = "Scout\n', "Scout's bot.toml can't be read at line 2: finish editing it, then try again."],
      ['id = "scout"\nname = "Scout"\n[[triggers]]\nid = "watch"\nkind = "watch"\n', `Scout's bot.toml can't be read: ${join(h.botsDir, 'scout')}: trigger watch needs a prompt`],
    ]) {
      writeFileSync(cfg, half)
      expect(refusal(() => h.schedule.set('scout', 'morning-brief', { enabled: true, shown: 'paused' }))).toEqual({ error })
      expect(refusal(() => h.schedule.remove('scout', 'morning-brief'))).toEqual({ error })
      expect(h.toml('scout')).toBe(half)
      // Shown and run as last read meanwhile, as the scheduler runs it.
      expect(h.schedule.list('scout').brief.state).toBe('paused')
    }
    expect(h.schedule.run('scout', 'morning-brief')).toEqual({ ok: true })
  })

  // No bot can be read again then. Kept as last read, the brief would still
  // run at its time while the page offers it as one the bot doesn't have.
  it('takes a brief out of bot.toml by hand out of the scheduler while another bot’s is half edited, and keeps it while its own is', async () => {
    const h = harness()
    h.bot('scout', `name = "Scout"\npacks = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\nenabled = true\n')}`)
    h.bot('other', 'name = "Other"\n')
    const cfg = (bot: string) => join(h.botsDir, bot, 'bot.toml')
    const armed = () => h.db.prepare('SELECT bot, routine FROM routine_armed').all()
    h.schedule.list('scout')
    h.schedule.set('scout', 'morning-brief', { enabled: true })
    expect(armed()).toEqual([{ bot: 'scout', routine: 'morning-brief' }])
    writeFileSync(cfg('scout'), `id = "scout"\nname = "Scout\n`)
    expect(h.schedule.list('scout').brief.state).toBe('on')
    expect(armed()).toEqual([{ bot: 'scout', routine: 'morning-brief' }])
    writeFileSync(cfg('other'), 'id = "other"\nname = \n')
    writeFileSync(cfg('scout'), 'id = "scout"\nname = "Scout"\npacks = ["github"]\n')
    expect(h.schedule.list('scout').brief.state).toBe('offer')
    expect(armed()).toEqual([])
    await h.scheduler.tick(new Date('2026-12-14T08:00:30Z'))
    expect(h.db.prepare('SELECT bot, routine FROM routine_runs').all()).toEqual([])
  })

  it('turns the brief on and removes it while another bot’s bot.toml is half edited, in the scheduler too', async () => {
    const h = harness()
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    h.bot('other', 'name = "Other"\n')
    const armed = () => h.db.prepare('SELECT bot, routine FROM routine_armed').all()
    writeFileSync(join(h.botsDir, 'other', 'bot.toml'), 'id = "other"\nname = \n')
    expect(h.schedule.set('scout', 'morning-brief', { time: '08:00', days: [1, 2, 3, 4, 5], tz: 'UTC', enabled: true, shown: 'offer' }).brief.state).toBe('on')
    expect(armed()).toEqual([{ bot: 'scout', routine: 'morning-brief' }])
    expect(h.schedule.remove('scout', 'morning-brief').brief.state).toBe('offer')
    expect(armed()).toEqual([])
    await h.scheduler.tick(new Date('2026-12-14T08:00:30Z'))
    expect(h.db.prepare('SELECT bot, routine FROM routine_runs').all()).toEqual([])
  })

  // A change by hand may add a watch, or a bridge, as well. One that fails to
  // start was taken for a bot.toml that doesn't read: nothing said so, and
  // what came after it in the restart never started.
  it('starts bridges and watches again after a change by hand that reads, and says so when they fail to', () => {
    const h = harness()
    h.bot('scout', `name = "Scout"\npacks = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\nenabled = false\n')}`)
    h.bot('other', 'name = "Other"\n')
    const cfg = (bot: string) => join(h.botsDir, bot, 'bot.toml')
    const move = (cron: string) => writeFileSync(cfg('scout'), h.toml('scout').replace(/^cron = .*$/m, `cron = "${cron}"`))
    // The page's own change restarts nothing.
    h.schedule.set('scout', 'morning-brief', { enabled: true })
    expect(h.restarts.n).toBe(0)
    // One by hand restarts them once, when the bot is next read.
    move('15 8 * * 1-5')
    h.schedule.list('scout')
    h.schedule.list('scout')
    expect(h.restarts.n).toBe(1)
    // While another bot's doesn't read, the bots are as last read, with
    // nothing new to start.
    writeFileSync(cfg('other'), 'id = "other"\nname = \n')
    move('30 8 * * 1-5')
    expect(h.schedule.list('scout').routines[0].cron).toBe('30 8 * * 1-5')
    expect(h.restarts.n).toBe(1)
    writeFileSync(cfg('other'), 'id = "other"\nname = "Other"\n')
    h.restarts.fail = new Error('pairing code insert refused')
    move('45 8 * * 1-5')
    expect(refusal(() => h.schedule.list('scout'))).toEqual({ error: 'pairing code insert refused' })
    h.restarts.fail = undefined
    // Read again and armed all the same.
    expect(h.schedule.list('scout').routines[0].cron).toBe('45 8 * * 1-5')
    expect(h.db.prepare('SELECT schedule FROM routine_armed').all()).toEqual([{ schedule: '45 8 * * 1-5|UTC' }])
    expect(h.restarts.n).toBe(2)
  })

  it('runs the brief now, paused or on, one run at a time', () => {
    const h = harness()
    h.bot('scout', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\nenabled = false\n')}`)
    expect(h.schedule.run('scout', 'morning-brief')).toEqual({ ok: true })
    expect([...h.running]).toEqual(['scout/morning-brief'])
    expect(h.schedule.list('scout').routines[0].running).toBe(true)
    expect(refusal(() => h.schedule.run('scout', 'morning-brief'))).toEqual({ error: "It's running now.", kind: 'running' })
    expect(h.reloads).toEqual([])
  })
})

describe('what the Scheduled view refuses', () => {
  it('refuses a bot that has gone, any routine but the brief, and anything but its time, days, zone and whether it is on, and writes nothing', () => {
    const h = harness()
    h.install(shipped)
    h.install(chief)
    h.bot('scout', 'name = "Scout"\npacks = ["github"]\n')
    h.bot('coder', 'name = "Coder"\nprovider = "codex"\npacks = ["github"]\n')
    h.bot('shipped-coder', `name = "Shipped Coder"\nprovider = "codex"\npacks = ["github"]\n${brief('cron = "0 8 * * 1-5"\nenabled = false\n')}`)
    h.bot('plain', 'name = "Plain"\n')
    // A key in quotes, which a line edit can't find; and routines written
    // inline, which a table can't follow.
    h.bot('quoted', `packs = ["github"]\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\n"enabled" = false\n')}`)
    h.bot('inline', 'packs = ["github"]\nroutines = []\n')
    const bots = ['assistant', 'chief', 'scout', 'coder', 'shipped-coder', 'plain', 'quoted', 'inline']
    const before = bots.map(h.toml)
    const ok = { time: '08:00', days: [1, 2, 3, 4, 5], tz: 'Europe/London', enabled: true, shown: 'offer' }
    const set = (bot: string, body: unknown, id = 'morning-brief') => refusal(() => h.schedule.set(bot, id, body))

    const ghost = { error: 'there is no bot called ghost any more: reload the page' }
    expect(refusal(() => h.schedule.list('ghost'))).toEqual(ghost)
    expect(set('ghost', ok)).toEqual(ghost)
    expect(refusal(() => h.schedule.remove('ghost', 'morning-brief'))).toEqual(ghost)
    expect(refusal(() => h.schedule.run('ghost', 'morning-brief'))).toEqual(ghost)

    const own = (name: string) => ({ error: `Only the morning brief is set here. ${name}'s other routines are set in its bot.toml.`, kind: 'custom' })
    expect(set('chief', ok)).toEqual(own('Chief of Staff'))
    expect(refusal(() => h.schedule.remove('chief', 'morning-brief'))).toEqual(own('Chief of Staff'))
    expect(refusal(() => h.schedule.run('chief', 'morning-brief'))).toEqual(own('Chief of Staff'))
    expect(set('assistant', ok, 'digest')).toEqual(own('Assistant'))
    expect(refusal(() => h.schedule.run('assistant', 'digest'))).toEqual(own('Assistant'))

    expect(set('assistant', { ...ok, prompt: 'Write my evening brief.' })).toEqual({
      error: "prompt can't be set here: the page sets the brief's time, days, zone and whether it's on",
      kind: 'invalid',
    })
    expect(set('assistant', { enabled: 'yes' })).toEqual({ error: 'enabled must be true or false', kind: 'invalid' })
    for (const time of ['8:00', '24:00', '08:60', '0800', 800, null]) {
      expect(set('assistant', { ...ok, time }), String(time)).toEqual({ error: 'Give a time like 08:00.', field: 'time' })
    }
    for (const days of [[], [7], [-1], [1, 1], [1.5], '1-5', null]) {
      expect(set('assistant', { ...ok, days }), String(days)).toEqual({ error: 'Pick at least one day.', field: 'days' })
    }
    for (const tz of ['UTC+5', 'Mars/Base', '', null, ['UTC']]) {
      expect(set('assistant', { ...ok, tz })).toEqual({ error: `That time zone isn't one this computer knows: ${tz}.` })
    }

    expect(set('coder', ok)).toEqual({ error: "The morning brief needs GitHub's tools, and Coder doesn't have them." })
    expect(set('plain', { ...ok, enabled: false })).toEqual({ error: "The morning brief needs GitHub's tools, and Plain doesn't have them." })
    // As shipped, never set up, it isn't one the bot has, even to pause.
    expect(set('shipped-coder', { ...ok, enabled: false })).toEqual({ error: "The morning brief needs GitHub's tools, and Shipped Coder doesn't have them." })

    // Missing, or as shipped, never set up.
    for (const [bot, name] of [
      ['scout', 'Scout'],
      ['assistant', 'Assistant'],
    ]) {
      const gone = { error: `There's no morning brief for ${name} any more: reload the page.`, kind: 'gone' }
      expect(refusal(() => h.schedule.remove(bot, 'morning-brief'))).toEqual(gone)
      expect(refusal(() => h.schedule.run(bot, 'morning-brief'))).toEqual(gone)
    }

    // The one shown paused, the other offered.
    for (const [bot, shown] of [
      ['quoted', 'paused'],
      ['inline', 'offer'],
    ]) {
      expect(set(bot, { ...ok, shown })).toEqual({
        error: `${join(h.botsDir, bot, 'bot.toml')} would change more than this routine, so nothing was written: make the change in that file by hand`,
      })
    }

    expect(bots.map(h.toml)).toEqual(before)
    expect(h.reloads).toEqual([])
    expect(h.running.size).toBe(0)
  })

  it('lets a bot that has lost GitHub’s tools pause and remove its brief, and nothing that leaves it on', () => {
    const h = harness()
    h.bot('lost', `name = "Lost"\n${brief('cron = "0 8 * * 1-5"\ntz = "UTC"\n')}`)
    const refused = { error: "The morning brief needs GitHub's tools, and Lost doesn't have them." }
    expect(refusal(() => h.schedule.set('lost', 'morning-brief', { time: '09:00' }))).toEqual(refused)
    expect(h.schedule.set('lost', 'morning-brief', { enabled: false }).brief.state).toBe('paused')
    expect(h.schedule.set('lost', 'morning-brief', { time: '09:00' }).routines[0].cron).toBe('0 9 * * 1-5')
    expect(refusal(() => h.schedule.set('lost', 'morning-brief', { enabled: true }))).toEqual(refused)
    expect(h.schedule.remove('lost', 'morning-brief').routines).toEqual([])
  })

  it('says so when the assistant it copies the brief from has lost it, and writes nothing', () => {
    const from = mkdtempSync(join(root, 'shipped-'))
    writeFileSync(join(from, 'bot.toml'), 'id = "assistant"\n')
    const h = harness(from)
    h.bot('scout', 'packs = ["github"]\n')
    const before = h.toml('scout')
    expect(refusal(() => h.schedule.set('scout', 'morning-brief', { tz: 'UTC', shown: 'offer' }))).toEqual({ error: `${join(from, 'bot.toml')} no longer has a morning-brief routine to copy` })
    expect([h.toml('scout'), h.reloads]).toEqual([before, []])
  })

  it('is about the assistant when the page names no bot, or else the first, and refuses when there is none', () => {
    const h = harness()
    expect(refusal(() => h.schedule.list())).toEqual({ error: 'there is no bot to schedule anything for: the bots folder is empty' })
    h.bot('aide', 'quiet_hours = { start = 22, end = 6 }\n')
    expect(h.schedule.list().quietHours).toEqual({ start: 22, end: 6 })
    h.install(shipped)
    expect(h.schedule.list().quietHours).toBeNull()
  })

  // The runner skips a scheduled run in quiet hours by this computer's hour,
  // whatever zone the brief's time is in. 08:00 in Tokyo is 23:00 UTC, and in
  // New York 13:00 UTC: on this computer one of them isn't 8 o'clock, and the
  // refusal says what it is there.
  const [tz, at] = (
    [
      ['Asia/Tokyo', '2026-12-14T23:00:00Z'],
      ['America/New_York', '2026-12-14T13:00:00Z'],
    ] as const
  ).find(([, iso]) => new Date(iso).getHours() !== 8)!
  const hour = new Date(at).getHours()
  const quiet = `quiet_hours = { start = ${hour}, end = ${(hour + 1) % 24} }\n`
  const refused = {
    error: `08:00 is ${new Date(at).toTimeString().slice(0, 5)} on this computer, inside its quiet hours (${hour}:00–${(hour + 1) % 24}:00), when Night runs nothing on a schedule. Pick another time.`,
    field: 'time',
  }

  it('refuses a time that a run in the next week would make at an hour quiet on this computer, whatever the brief’s zone says', () => {
    const h = harness()
    h.bot('night', `name = "Night"\npacks = ["github"]\n${quiet}`)
    h.bot('eight', 'name = "Eight"\npacks = ["github"]\nquiet_hours = { start = 8, end = 9 }\n')
    const daily = { time: '08:00', days: [0, 1, 2, 3, 4, 5, 6], tz, enabled: true, shown: 'offer' }
    expect(refusal(() => h.schedule.set('night', 'morning-brief', daily))).toEqual(refused)
    // In this computer's zone, one clock says it.
    expect(refusal(() => h.schedule.set('eight', 'morning-brief', { ...daily, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }))).toEqual({
      error: '08:00 falls inside quiet hours on this computer (8:00–9:00), when Eight runs nothing on a schedule. Pick another time.',
      field: 'time',
    })
    expect(h.schedule.set('eight', 'morning-brief', daily).brief.state).toBe('on')
    // Off, it runs at no hour at all; turned back on as it is, it would.
    expect(h.schedule.set('night', 'morning-brief', { ...daily, enabled: false }).brief.state).toBe('paused')
    expect(refusal(() => h.schedule.set('night', 'morning-brief', { enabled: true }))).toEqual(refused)
    // An hour on, it is out of them.
    expect(h.schedule.set('night', 'morning-brief', { time: '09:00', enabled: true }).routines.map((r) => [r.cron, r.enabled])).toEqual([['0 9 * * *', true]])
  })

  it('refuses turning on a brief written by hand at an hour quiet on this computer, as bot.toml has it now, and while another bot’s is half edited', () => {
    const paused = brief(`cron = "0 8 * * *"\ntz = "${tz}"\nenabled = false\n`)
    // The quiet hours and the brief both by hand since the bots were read.
    const h = harness()
    h.bot('night', 'name = "Night"\npacks = ["github"]\n')
    writeFileSync(join(h.botsDir, 'night', 'bot.toml'), `id = "night"\nname = "Night"\npacks = ["github"]\n${quiet}${paused}`)
    const before = h.toml('night')
    expect(refusal(() => h.schedule.set('night', 'morning-brief', { enabled: true, shown: 'paused' }))).toEqual(refused)
    // Read again, bridges and watches with it, and nothing written.
    expect([h.reloads, h.restarts.n, h.toml('night')]).toEqual([['night'], 1, before])

    // The brief alone, while no bot can be read again: night takes its
    // routines from its own file.
    const g = harness()
    g.bot('night', `name = "Night"\npacks = ["github"]\n${quiet}`)
    g.bot('other', 'name = "Other"\n')
    writeFileSync(join(g.botsDir, 'other', 'bot.toml'), 'id = "other"\nname = \n')
    appendFileSync(join(g.botsDir, 'night', 'bot.toml'), paused)
    const was = g.toml('night')
    expect(refusal(() => g.schedule.set('night', 'morning-brief', { enabled: true, shown: 'paused' }))).toEqual(refused)
    expect([g.reloads, g.restarts.n, g.toml('night')]).toEqual([['night'], 0, was])
  })
})
