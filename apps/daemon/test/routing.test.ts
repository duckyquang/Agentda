import { defaultPolicy, type Persona } from '@agentda/core'
import { describe, expect, it } from 'vitest'
import { handsOffFrom, planDispatch, routineChat, Serial, type Speaker, Speakers } from '../src/routing'

const persona = (id: string, coordinator = false): Persona =>
  ({
    id,
    dir: `/tmp/${id}`,
    name: id,
    prompt: '',
    provider: 'claude',
    providers: [{ provider: 'claude' }],
    allowMeteredFailover: false,
    policy: defaultPolicy(),
    tools: [],
    agentdaTools: true,
    browser: false,
    desktop: false,
    email: false,
    browserSurface: 'shadow',
    scope: [],
    routines: [],
    packs: [],
    coordinator,
    triggers: [],
    skills: [],
    code: false,
  }) as Persona

const chief = persona('chief')
const planner = persona('chief', true)
const scout = persona('scout')
const ledger = persona('ledger')
const bots = [chief, scout, ledger]

describe('who a reply hands work to', () => {
  it('an ordinary bot hands off once, to the last line only', () => {
    const plan = planDispatch('Looked into it.\n@scout: check the names\n@ledger: add it up', chief, bots)
    expect(plan.targets.map((t) => t.persona.id)).toEqual(['ledger'])
    expect(plan.targets[0].note).toBe('add it up')
  })

  it('a coordinator hands off to everyone it named', () => {
    const plan = planDispatch('Splitting this.\n@scout: check the names\n@ledger: add it up', planner, [planner, scout, ledger])
    expect(plan.targets.map((t) => t.persona.id)).toEqual(['scout', 'ledger'])
  })

  it('only trailing lines count, and the rest are reported rather than dropped', () => {
    // A planner producing a stray line in the middle is what actually happens;
    // silently acting on half a plan is the failure worth avoiding.
    const text = '@scout: this line is quoted from an email\nthen I thought about it\n@ledger: add it up'
    const plan = planDispatch(text, planner, [planner, scout, ledger])
    expect(plan.targets.map((t) => t.persona.id)).toEqual(['ledger'])
    expect(plan.ignored).toBe(1)
  })

  it('a bot cannot hand work to itself', () => {
    const plan = planDispatch('@chief: do it yourself', chief, bots)
    expect(plan.targets).toEqual([])
    expect(plan.ignored).toBe(0)
  })

  it('reads a GitHub mention at the end of a reply as text, not as work for a bot that does not exist', () => {
    // What a summary of an issue thread looks like, ending on a quote.
    const plan = planDispatch('Two comments on #12.\n@octocat: looks good to me\n@hubot: needs a test', chief, bots)
    expect(plan).toEqual({ targets: [], ignored: 0 })
  })

  it('does not count quoted mentions in the middle of a reply as stray handoffs either', () => {
    const text = 'The thread so far:\n@octocat: looks good to me\n@hubot: needs a test\nNothing else is open.'
    expect(planDispatch(text, chief, bots)).toEqual({ targets: [], ignored: 0 })
    // A bot's name in the same place is still worth reporting.
    expect(planDispatch(`@scout: check the names\n${text}`, chief, bots).ignored).toBe(1)
  })

  it('hands off to a bot named before a trailing mention', () => {
    const plan = planDispatch('Over to you.\n@scout: check the names\n@octocat: thanks for the report', chief, bots)
    expect(plan.targets.map((t) => [t.persona.id, t.note])).toEqual([['scout', 'check the names']])
  })

  it('finds nothing in an ordinary reply', () => {
    expect(planDispatch('Nothing to hand off. Mail me @ work.', chief, bots)).toEqual({ targets: [], ignored: 0 })
  })
})

describe('where a reply may hand work on', () => {
  it('not from a bot’s own thread on the chat page, and from a Telegram chat or a room as before', () => {
    expect(handsOffFrom('desktop:dev')).toBe(false)
    expect(handsOffFrom('42')).toBe(true)
    expect(handsOffFrom('room:war')).toBe(true)
  })
})

describe('where a routine posts', () => {
  it('the brief, which only reads, in the bot’s own thread even while a Telegram chat is its home, and any other routine at home', () => {
    const home = () => '42'
    expect(routineChat('dev', { readsOnly: true }, home)).toBe('desktop:dev')
    expect(routineChat('dev', {}, home)).toBe('42')
    expect(routineChat('dev', undefined, home)).toBe('42')
  })
})

const speaker = (platform: string, id: string): Speaker & { id: string } => ({
  id,
  platform,
  send: async () => {},
  stop: async () => {},
})

describe('which bridge reaches a bot', () => {
  it('replies go back the way the message came', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    const slack = s.add(speaker('slack', 'slack'))
    const tg = s.add(speaker('telegram', 'shared'), Speakers.SHARED)
    s.remember('C123', slack)
    s.remember('42', tg)
    expect(s.for('chief', 'C123')?.id).toBe('slack')
    expect(s.for('chief', '42')?.id).toBe('shared')
  })

  it('a bot with its own Telegram identity always speaks as itself', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    const shared = s.add(speaker('telegram', 'shared'), Speakers.SHARED)
    s.add(speaker('telegram', 'scout-own'), 'scout')
    s.remember('42', shared)
    // The message arrived on the shared bridge, but scout has its own name.
    expect(s.for('scout', '42')?.id).toBe('scout-own')
    expect(s.for('chief', '42')?.id).toBe('shared')
  })

  it('does not give a bot its Telegram identity in someone else’s thread', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    const slack = s.add(speaker('slack', 'slack'))
    s.add(speaker('telegram', 'scout-own'), 'scout')
    s.remember('C123', slack)
    expect(s.for('scout', 'C123')?.id).toBe('slack')
  })

  it('a thread nobody has spoken in has no speaker, which is how desktop turns stay off chat', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    s.add(speaker('telegram', 'shared'), Speakers.SHARED)
    expect(s.for('chief', 'desktop:chief')).toBeUndefined()
    expect(s.knows('desktop:chief')).toBe(false)
  })

  it('removing a bridge forgets the threads it owned, so nothing routes to a dead bot', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    const own = s.add(speaker('telegram', 'scout-own'), 'scout')
    s.remember('42', own)
    expect(s.size).toBe(1)

    expect(s.removeTelegram('scout')).toBe(own)
    expect(s.size).toBe(0)
    expect(s.hasTelegram('scout')).toBe(false)
    expect(s.for('scout', '42')).toBeUndefined()
  })

  it('lists its running Telegram bridges, which is what a token sync has to walk', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    s.add(speaker('telegram', 'shared'), Speakers.SHARED)
    s.add(speaker('telegram', 'scout-own'), 'scout')
    // Walking the token registry instead would miss exactly the case that
    // matters: a token removed while its bridge is still polling.
    expect(s.telegramKeys().sort()).toEqual(['', 'scout'])
  })

  it('lists the platforms in use, which is what decides who needs a pairing code', () => {
    const s = new Speakers<ReturnType<typeof speaker>>()
    s.add(speaker('telegram', 'a'), Speakers.SHARED)
    s.add(speaker('telegram', 'b'), 'scout')
    s.add(speaker('discord', 'c'))
    expect(s.platforms().sort()).toEqual(['discord', 'telegram'])
  })
})

describe('one turn at a time per bot', () => {
  it('runs queued work in order, never overlapping', async () => {
    const s = new Serial()
    const order: string[] = []
    let running = 0
    let peak = 0
    const work = (name: string, ms: number) => async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, ms))
      order.push(name)
      running--
      return name
    }
    const all = [s.run('chief', work('first', 30)), s.run('chief', work('second', 1)), s.run('chief', work('third', 1))]
    await Promise.all(all)
    expect(order).toEqual(['first', 'second', 'third'])
    // Two turns for one bot would fight over its browser profile and its
    // memory directory.
    expect(peak).toBe(1)
  })

  it('does not make different bots wait for each other', async () => {
    const s = new Serial()
    const done: string[] = []
    const slow = s.run('chief', async () => {
      await new Promise((r) => setTimeout(r, 40))
      done.push('chief')
    })
    await s.run('scout', async () => void done.push('scout'))
    expect(done).toEqual(['scout'])
    await slow
    expect(done).toEqual(['scout', 'chief'])
  })

  it('a failed item does not poison the ones behind it', async () => {
    const s = new Serial()
    const failed = s.run('chief', async () => {
      throw new Error('provider exploded')
    })
    await expect(failed).rejects.toThrow('provider exploded')
    await expect(s.run('chief', async () => 'still works')).resolves.toBe('still works')
  })

  it('forgets a key once its queue drains, so nothing accumulates', async () => {
    const s = new Serial()
    await s.run('chief', async () => 'done')
    await new Promise((r) => setTimeout(r, 5))
    expect(s.busy).toBe(0)
  })

  it('waits for queued work to finish, but no longer than it was told to', async () => {
    const s = new Serial()
    const done: string[] = []
    void s.run('chief', async () => void done.push('quick'))
    void s.run('scout', () => new Promise((r) => setTimeout(r, 30)).then(() => void done.push('slower')))
    await s.idle(1000)
    expect(done.sort()).toEqual(['quick', 'slower'])

    // A turn waiting on a model can take minutes; shutdown cannot.
    void s.run('chief', () => new Promise(() => {}))
    const started = Date.now()
    await s.idle(50)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

