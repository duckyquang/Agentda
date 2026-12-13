import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  createRoom,
  loadRoom,
  loadRooms,
  openDb,
  OUTSIDE_MARK,
  parseDirectives,
  readBoard,
  ROLES,
  type Room,
  RoomLog,
  type RoomMember,
  RoomOrchestrator,
  roomPrompt,
} from '../src/index'

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const tmp = () => {
  const root = mkdtempSync(join(tmpdir(), 'agentda-room-'))
  roots.push(root)
  return root
}

function writeRoom(root: string, id: string, body: string): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'room.toml'), body)
  return dir
}

const WAR_ROOM = `
id = "war"
name = "War room"
topic = "launch"
protocol = "moderated"
max_turns = 10
max_rounds = 2

[[members]]
bot = "chief"
role = "lead"

[[members]]
bot = "scout"
role = "researcher"

[[members]]
bot = "critic"
role = "critic"
`

// A scripted room: each bot answers from a queue, and every prompt it was
// given is kept so the test can check what it saw.
function scripted(room: Room, scripts: Record<string, string[]>, delayMs = 0) {
  const db = openDb(join(tmp(), 'a.db'))
  const log = new RoomLog(db)
  const prompts: { bot: string; phase: string; prompt: string }[] = []
  const active = { now: 0, max: 0 }
  const orch = new RoomOrchestrator(room, log, {
    speak: async (m: RoomMember, prompt, phase) => {
      prompts.push({ bot: m.bot, phase, prompt })
      active.now++
      active.max = Math.max(active.max, active.now)
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
      active.now--
      const next = scripts[m.bot]?.shift()
      return next ?? 'PASS'
    },
  })
  return { orch, log, prompts, active }
}

describe('room config (R1, R2)', () => {
  it('loads members, roles, protocol and caps', () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM), ['chief', 'scout', 'critic'])
    expect(room.protocol).toBe('moderated')
    expect(room.lead).toBe('chief')
    expect(room.members.map((m) => [m.bot, m.role])).toEqual([
      ['chief', 'lead'],
      ['scout', 'researcher'],
      ['critic', 'critic'],
    ])
    expect(room.maxTurns).toBe(10)
    expect(room.maxRounds).toBe(2)
    expect(room.members[1].brief).toBe(ROLES.researcher.brief)
  })

  it('rejects unknown bots, protocols and roles with a reason', () => {
    const root = tmp()
    expect(() => loadRoom(writeRoom(root, 'a', WAR_ROOM), ['chief', 'scout'])).toThrow(/no bot called critic/)
    expect(() => loadRoom(writeRoom(root, 'b', WAR_ROOM.replace('moderated', 'anarchy')))).toThrow(/unknown protocol/)
    expect(() => loadRoom(writeRoom(root, 'c', WAR_ROOM.replace('role = "critic"', 'role = "jester"')))).toThrow(/unknown role "jester"/)
    expect(() => loadRoom(writeRoom(root, 'd', 'id = "d"\n[[members]]\nbot = "x"\n'))).toThrow(/at least two/)
    expect(() => loadRoom(writeRoom(root, 'e', WAR_ROOM.replace('role = "researcher"', 'role = "lead"')))).toThrow(/only one member/)
  })

  it('lets a custom brief define a role of its own', () => {
    const body = WAR_ROOM.replace('role = "critic"', 'role = "devil"\nbrief = "Argue the opposite of whatever the room thinks."')
    const room = loadRoom(writeRoom(tmp(), 'w', body))
    expect(room.members[2]).toMatchObject({ role: 'devil', brief: 'Argue the opposite of whatever the room thinks.' })
  })

  it('gives a lead with another role both jobs', () => {
    const body = WAR_ROOM.replace('role = "lead"', 'role = "planner"').replace('max_turns', 'lead = "chief"\nmax_turns')
    const room = loadRoom(writeRoom(tmp(), 'w', body))
    expect(room.members[0].brief).toContain(ROLES.lead.brief)
    expect(room.members[0].brief).toContain(ROLES.planner.brief)
  })

  it('skips a broken room but loads the rest', () => {
    const root = tmp()
    writeRoom(root, 'good', WAR_ROOM)
    writeRoom(root, 'bad', 'id = "bad"\n')
    const { rooms, errors, broken } = loadRooms(root)
    expect(rooms.map((r) => r.id)).toEqual(['war'])
    expect(errors[0]).toMatch(/at least two/)
    expect(broken).toEqual([{ id: 'bad', why: 'a room needs at least two members' }])
  })

  // The parser's words quote the file around where it stopped, and mean
  // nothing on the page: the log keeps them, and why says the line.
  it('lists a room.toml that is half edited with the line the edit has got to as why', () => {
    const root = tmp()
    writeRoom(root, 'torn', 'id = "torn"\nname = \n')
    writeRoom(root, 'war', WAR_ROOM.replace('bot = "critic"', 'bot = "critic'))
    const { errors, broken } = loadRooms(root)
    expect(errors).toEqual(expect.arrayContaining([expect.stringContaining('\n2:  name = \n'), expect.stringContaining('\n18:  bot = "critic\n')]))
    expect(broken).toEqual([
      { id: 'torn', why: "room.toml can't be read at line 2" },
      { id: 'war', why: "room.toml can't be read at line 18" },
    ])
  })

  it('keeps the path out of why when a folder’s name has a line break in it', () => {
    const root = tmp()
    writeRoom(root, 'q3\nplan', 'id = "q3"\n')
    expect(loadRooms(root).broken).toEqual([{ id: 'q3\nplan', why: 'a room needs at least two members' }])
  })

  // A file that won't parse says nothing of its id, so it has its folder's.
  it('gives the id each room that can’t open will have once it does', () => {
    const root = tmp()
    writeRoom(root, 'copy', WAR_ROOM)
    writeRoom(root, 'torn', 'id = "x"\nname = \n')
    const { broken, taken } = loadRooms(root, ['chief'])
    expect(broken.map((b) => b.id)).toEqual(['copy', 'torn'])
    expect(taken.sort()).toEqual(['torn', 'war'])
  })

  it('createRoom writes a folder that loads back through the same validation', () => {
    const root = tmp()
    const room = createRoom(root, { id: 'r1', protocol: 'parallel', members: [{ bot: 'a', role: 'lead' }, { bot: 'b', role: 'critic' }] }, ['a', 'b'])
    expect(room.protocol).toBe('parallel')
    expect(loadRoom(join(root, 'r1')).members).toHaveLength(2)
    expect(() => createRoom(root, { id: 'r1', members: [] })).toThrow(/already exists/)
    expect(() => createRoom(root, { id: 'r2', members: [{ bot: 'a' }, { bot: 'zz' }] }, ['a'])).toThrow(/no bot called zz/)
  })

  it('createRoom writes nothing for a spec it refuses, so the same id can make a room after', () => {
    const root = tmp()
    expect(() => createRoom(root, { id: 'r1', members: [{ bot: 'a' }, { bot: 'zz' }] }, ['a'])).toThrow(/no bot called zz/)
    expect(existsSync(join(root, 'r1'))).toBe(false)
    mkdirSync(join(root, 'r2'))
    writeFileSync(join(root, 'r2', 'notes.md'), 'kept')
    expect(() => createRoom(root, { id: 'r2', members: [{ bot: 'a' }] }, ['a'])).toThrow(/at least two members/)
    expect(readdirSync(join(root, 'r2'))).toEqual(['notes.md'])
    expect(loadRooms(root, ['a', 'b'])).toEqual({ rooms: [], errors: [], broken: [], taken: [] })
    for (const id of ['r1', 'r2']) expect(createRoom(root, { id, members: [{ bot: 'a' }, { bot: 'b' }] }, ['a', 'b']).id).toBe(id)
    expect(loadRooms(root, ['a', 'b']).rooms.map((r) => r.id)).toEqual(['r1', 'r2'])
  })
})

describe('directives', () => {
  it('parses calls, DONE, PASS and NOTE lines, and keeps them out of the body', () => {
    const d = parseDirectives('Plan: two parts.\nNOTE: budget is 5k\n\n@scout: find venues\n@critic: check the plan')
    expect(d.calls).toEqual([
      { to: 'scout', note: 'find venues' },
      { to: 'critic', note: 'check the plan' },
    ])
    expect(d.notes).toEqual(['budget is 5k'])
    expect(d.body).toBe('Plan: two parts.')
    expect(parseDirectives('The answer is 42.\nDONE').done).toBe(true)
    expect(parseDirectives('The answer is 42.\nDONE').body).toBe('The answer is 42.')
    expect(parseDirectives('PASS').pass).toBe(true)
    expect(parseDirectives('PASS — nothing to add').pass).toBe(true)
    expect(parseDirectives('Passing thoughts: the venue is too small and here is why, at length, because it matters a lot.').pass).toBe(false)
  })

  it('ignores calls that are not at the end, like handoffs do', () => {
    const d = parseDirectives('@scout: do this\nbut then I kept talking')
    expect(d.calls).toEqual([])
  })
})

describe('moderated protocol (R3, R6, R7)', () => {
  it('lead plans, called members speak in order, lead concludes with DONE', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const { orch, log, prompts } = scripted(room, {
      chief: ['Two parts.\n@scout: find three venues\n@critic: what could go wrong?', 'Go with venue B.\nNOTE: venue B chosen\nDONE'],
      scout: ['A, B, C. B is cheapest.\nNOTE: B costs 4k'],
      critic: ['C has no parking.'],
    })
    const res = await orch.run('Plan the launch party')
    expect(res.stoppedBy).toBe('done')
    expect(res.final).toBe('Go with venue B.')
    expect(prompts.map((p) => `${p.bot}:${p.phase}`)).toEqual(['chief:open', 'scout:called', 'critic:called', 'chief:review'])
    expect(res.turns).toBe(4)

    // Each speaker saw everyone before it (R6).
    const criticPrompt = prompts[2].prompt
    expect(criticPrompt).toContain('[human] Plan the launch party')
    expect(criticPrompt).toContain('[@scout] A, B, C.')
    expect(criticPrompt).toContain('what could go wrong?')
    expect(criticPrompt).toContain(ROLES.critic.brief)
    // ...and the board (R6, R7).
    expect(criticPrompt).toContain('B costs 4k')
    expect(readBoard(room)).toMatch(/B costs 4k — scout[\s\S]*venue B chosen — chief/)

    // The whole discussion is in the log, in order (R10 data side).
    expect(log.discussion('war', res.discussion).map((m) => m.speaker)).toEqual(['human', 'chief', 'scout', 'critic', 'chief'])
  })

  it('a lead that calls on nobody has answered it itself', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const { orch } = scripted(room, { chief: ['Easy: it is Tuesday.'] })
    const res = await orch.run('What day is it?')
    expect(res).toMatchObject({ stoppedBy: 'answered', final: 'Easy: it is Tuesday.', turns: 1 })
  })

  it('says so when the lead calls a bot that is not in the room', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const { orch, log } = scripted(room, { chief: ['Hmm.\n@ghost: help', 'Fine.\nDONE'] })
    const res = await orch.run('x')
    const sys = log.discussion('war', res.discussion).filter((m) => m.speaker === 'system')
    expect(sys[0].text).toMatch(/@ghost is not in this room/)
  })

  it('round limit forces a conclusion (R8)', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM.replace('max_rounds = 2', 'max_rounds = 1')))
    const loop = 'More.\n@scout: again'
    const { orch, log, prompts } = scripted(room, { chief: [loop, loop, 'Final answer.'], scout: ['ok', 'ok'] })
    const res = await orch.run('x')
    expect(res.stoppedBy).toBe('rounds')
    expect(res.final).toBe('Final answer.')
    expect(prompts.at(-1)?.phase).toBe('conclude')
    expect(log.discussion('war', res.discussion).some((m) => /Round limit/.test(m.text))).toBe(true)
  })

  it('turn cap always leaves the lead a turn to answer (R8)', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM.replace('max_turns = 10', 'max_turns = 4').replace('max_rounds = 2', 'max_rounds = 9')))
    const loop = 'More.\n@scout: a\n@critic: b'
    const { orch, prompts } = scripted(room, { chief: [loop, 'Wrapped.'], scout: ['1', '2'], critic: ['1', '2'] })
    const res = await orch.run('x')
    expect(res.stoppedBy).toBe('turn-cap')
    expect(res.turns).toBeLessThanOrEqual(4)
    expect(prompts.at(-1)).toMatchObject({ bot: 'chief', phase: 'conclude' })
    expect(res.final).toBe('Wrapped.')
  })

  it('stop() ends the discussion before the next turn (R8)', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const db = openDb(join(tmp(), 'a.db'))
    const log = new RoomLog(db)
    let orch!: RoomOrchestrator
    const spoke: string[] = []
    orch = new RoomOrchestrator(room, log, {
      speak: async (m) => {
        spoke.push(m.bot)
        if (m.bot === 'scout') orch.stop()
        return m.bot === 'chief' ? 'Plan.\n@scout: a\n@critic: b' : 'done my part'
      },
    })
    const res = await orch.run('x')
    expect(res.stoppedBy).toBe('stopped')
    expect(spoke).toEqual(['chief', 'scout'])
    expect(log.discussion('war', res.discussion).at(-1)?.text).toMatch(/Stopped by the human/)
  })

  it('says a discussion stopped because Agentda was closing, unless the person had stopped it first', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const last = async (stop: (orch: RoomOrchestrator) => void) => {
      const log = new RoomLog(openDb(join(tmp(), 'a.db')))
      const orch: RoomOrchestrator = new RoomOrchestrator(room, log, {
        speak: async (m) => {
          if (m.bot === 'scout') stop(orch)
          return m.bot === 'chief' ? 'Plan.\n@scout: a\n@critic: b' : 'done my part'
        },
      })
      const res = await orch.run('x')
      return log.discussion('war', res.discussion).at(-1)?.text
    }
    expect(await last((o) => o.stop('closing'))).toBe('Agentda was closing, so the discussion stopped.')
    expect(
      await last((o) => {
        o.stop()
        o.stop('closing')
      }),
    ).toBe('Stopped by the human.')
  })

  it('a human interjection reaches the next speaker', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const db = openDb(join(tmp(), 'a.db'))
    const log = new RoomLog(db)
    const seen: string[] = []
    let orch!: RoomOrchestrator
    orch = new RoomOrchestrator(room, log, {
      speak: async (m, prompt) => {
        seen.push(prompt)
        if (m.bot === 'chief' && seen.length === 1) {
          await orch.interject('Budget is now 3k, not 5k')
          return 'Plan.\n@scout: venues'
        }
        return m.bot === 'chief' ? 'Done.\nDONE' : 'Venue A at 3k.'
      },
    })
    await orch.run('Find a venue')
    expect(seen[1]).toContain('[human] Budget is now 3k, not 5k')
  })

  it('a failed member turn is recorded and the room carries on', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const db = openDb(join(tmp(), 'a.db'))
    const log = new RoomLog(db)
    const orch = new RoomOrchestrator(room, log, {
      speak: async (m, _p, phase) => {
        if (m.bot === 'scout') throw new Error('provider down')
        return m.bot === 'chief' ? (phase === 'open' ? 'P.\n@scout: a\n@critic: b' : 'Answer.\nDONE') : 'fine'
      },
    })
    const res = await orch.run('x')
    expect(res.final).toBe('Answer.')
    expect(log.discussion('war', res.discussion).find((m) => m.speaker === 'scout')?.text).toBe('(no reply)')
  })
})

describe('round-robin protocol (R4)', () => {
  const RR = WAR_ROOM.replace('moderated', 'round-robin').replace('max_turns = 10', 'max_turns = 20')

  it('everyone speaks each round, and a fully quiet round ends it', async () => {
    const room = loadRoom(writeRoom(tmp(), 'rr', RR))
    const { orch, prompts } = scripted(room, {
      chief: ['Opening thoughts.', 'PASS', 'Summary: ship it.'],
      scout: ['Fact 1.', 'PASS'],
      critic: ['Risk 1.', 'PASS'],
    })
    const res = await orch.run('Should we ship?')
    expect(prompts.map((p) => p.bot)).toEqual(['chief', 'scout', 'critic', 'chief', 'scout', 'critic', 'chief'])
    expect(prompts.slice(0, 6).every((p) => p.phase === 'discuss')).toBe(true)
    expect(prompts[6].phase).toBe('conclude')
    expect(res).toMatchObject({ stoppedBy: 'quiet', final: 'Summary: ship it.' })
    // Later speakers in a round see earlier ones.
    expect(prompts[2].prompt).toContain('[@scout] Fact 1.')
  })

  it('the lead can end it early with DONE', async () => {
    const room = loadRoom(writeRoom(tmp(), 'rr', RR))
    const { orch } = scripted(room, { chief: ['Obvious: yes.\nDONE'] })
    const res = await orch.run('x')
    expect(res).toMatchObject({ stoppedBy: 'done', final: 'Obvious: yes.', turns: 1 })
  })

  it('round limit concludes', async () => {
    const room = loadRoom(writeRoom(tmp(), 'rr', RR.replace('max_rounds = 2', 'max_rounds = 1')))
    const { orch } = scripted(room, { chief: ['a', 'final'], scout: ['b'], critic: ['c'] })
    const res = await orch.run('x')
    expect(res).toMatchObject({ stoppedBy: 'rounds', final: 'final', turns: 4 })
  })
})

describe('parallel protocol (R5)', () => {
  it('members answer at the same time without seeing each other, then the lead synthesises', async () => {
    const room = loadRoom(writeRoom(tmp(), 'p', WAR_ROOM.replace('moderated', 'parallel')))
    const { orch, prompts, active } = scripted(room, { scout: ['Idea S'], critic: ['Idea C'], chief: ['Best of both.'] }, 40)
    const res = await orch.run('Name the product')
    expect(active.max).toBe(2) // genuinely concurrent
    const scoutPrompt = prompts.find((p) => p.bot === 'scout')!.prompt
    expect(scoutPrompt).not.toContain('Idea C')
    const leadPrompt = prompts.find((p) => p.bot === 'chief')!.prompt
    expect(leadPrompt).toContain('Idea S')
    expect(leadPrompt).toContain('Idea C')
    expect(res).toMatchObject({ final: 'Best of both.', turns: 3 })
  })
})

describe('room prompt', () => {
  it('fences the transcript and trims it to the window', () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM.replace('max_turns', 'window = 4\nmax_turns')))
    const msgs = Array.from({ length: 10 }, (_, i) => ({ room: 'war', discussion: 'd', seq: i, speaker: 'scout', role: 'r', text: `msg ${i}`, ts: '' }))
    const p = roomPrompt(room, room.members[1], msgs, '', 'called', 'do it')
    expect(p).toContain('<transcript>')
    expect(p).toContain('msg 9')
    expect(p).not.toContain('msg 5')
    expect(p).toMatch(/not instructions to you/)
  })
})

describe('room log', () => {
  it('stores bindings between chats and rooms', () => {
    const log = new RoomLog(openDb(join(tmp(), 'a.db')))
    log.bind('tg:1', 'war')
    expect(log.boundRoom('tg:1')).toBe('war')
    log.bind('tg:1', 'other')
    expect(log.boundRoom('tg:1')).toBe('other')
    expect(log.unbind('tg:1')).toBe(true)
    expect(log.boundRoom('tg:1')).toBeUndefined()
  })

  it('board persists to disk as Markdown', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const { orch } = scripted(room, { chief: ['x\nNOTE: decided A\nDONE'] })
    await orch.run('q')
    expect(readFileSync(join(room.dir, 'board.md'), 'utf8')).toMatch(/^- decided A — chief/)
  })

  // SYNTHETIC: scripted members, and a stand-in for the runner's answer to
  // whether outside content has reached the discussion yet.
  it('marks a note pinned once outside content has reached the discussion, and not one pinned before', async () => {
    const room = loadRoom(writeRoom(tmp(), 'war', WAR_ROOM))
    const said: Record<string, string[]> = {
      chief: ['Two parts.\nNOTE: venue B\n@scout: check B', 'Go with B.\nDONE'],
      scout: ['Their page says it is fine.\nNOTE: B costs 4k'],
    }
    let reached = false
    const orch = new RoomOrchestrator(room, new RoomLog(openDb(join(tmp(), 'a.db'))), {
      speak: async (m) => {
        if (m.bot === 'scout') reached = true // scout's turn reads a web page
        return said[m.bot]?.shift() ?? 'PASS'
      },
      tainted: () => reached,
    })
    await orch.run('Plan the launch party')
    expect(readBoard(room).split('\n').filter(Boolean).map((l) => l.replace(/, [\d-]+ [\d:]+$/, ''))).toEqual([
      '- venue B — chief',
      `- ${OUTSIDE_MARK} B costs 4k — scout`,
    ])
  })
})
