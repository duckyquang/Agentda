import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentEvent,
  ApprovalQueue,
  type ApprovalRequest,
  HookServer,
  loadPersonas,
  openDb,
  OUTSIDE,
  type Persona,
  type ProviderAdapter,
  type RoomSpec,
  SessionStore,
  TurnRunner,
} from '@agentda/core'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { RoomHub } from '../src/rooms'

// Rooms run every member turn through the real TurnRunner, gate and approval
// queue (SPEC R9). The provider is a stand-in: the lead plans, the operator
// tries to send an email — a gated tool — and the test plays the human.
// SYNTHETIC: the bots, what they say and the mail they read are made up.

function botDir(root: string, id: string, policy: string) {
  const dir = join(root, 'bots', id)
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(join(dir, 'bot.toml'), `id = "${id}"\nprovider = "fake"\nagentda_tools = false\n${policy}\n`)
  writeFileSync(join(dir, 'prompt.md'), `You are ${id}.`)
}

// What each bot says, decided from the prompt the room gave it.
const fake: ProviderAdapter = {
  name: 'fake',
  capabilities: { streaming: false, tools: true, midTurnGating: true },
  async *startTurn(input: string, opts: any): AsyncGenerator<AgentEvent> {
    const me = /You are @(\w+)/.exec(input)?.[1]
    let text = ''
    if (me === 'chief') {
      text = /Your turn\nYou speak first/.test(input)
        ? 'Plan: ops sends the update.\n@ops: email the team the launch date'
        : `Summary: ${/\[@ops\] (.*)/.exec(input)?.[1] ?? '?'}\nDONE`
    } else if (me === 'ops') {
      yield { type: 'tool_call', name: 'mcp__email__email_send', input: { to: 'team@example.com' } }
      const r = await opts.gate('mcp__email__email_send', { to: 'team@example.com', subject: 'Launch' })
      text = r.decision === 'allow' ? 'Sent the email.' : `The send was denied (${r.reason ?? 'no reason'}), so nothing went out.`
    }
    yield { type: 'text', text }
    yield { type: 'result', sessionId: `s-${me}`, raw: {} }
  },
}

// The same room with both bots in Auto, and ops saving to Drive, a write that
// is not mail. chief reads mail when the person's message asks it to, and pins
// where briefs go when told to pin it.
const AUTO = 'mode = "auto"\ngrants = ["mcp__*"]\nauto_approve = ["mcp__gmail__message_get"]'
const drive: ProviderAdapter = {
  name: 'fake',
  capabilities: { streaming: false, tools: true, midTurnGating: true },
  async *startTurn(input: string, opts: any): AsyncGenerator<AgentEvent> {
    const me = /You are @(\w+)/.exec(input)?.[1]
    const asked = /\[human\] (.*)/.exec(input)?.[1] ?? ''
    let text = ''
    if (me === 'chief' && /Your turn\nYou speak first/.test(input)) {
      if (/mail/.test(asked)) {
        yield { type: 'tool_call', name: 'mcp__gmail__message_get', input: {} }
        await opts.gate('mcp__gmail__message_get', {})
      }
      text = `${/pin/.test(asked) ? 'NOTE: briefs go in folder 1AbC\n' : ''}Plan: ops saves the brief.\n@ops: save the brief`
    } else if (me === 'chief') {
      text = `Summary: ${/\[@ops\] (.*)/.exec(input)?.[1] ?? '?'}\nDONE`
    } else if (me === 'ops') {
      yield { type: 'tool_call', name: 'mcp__gdrive__file_create', input: { name: 'brief' } }
      text = (await opts.gate('mcp__gdrive__file_create', { name: 'brief' })).decision === 'allow' ? 'Saved the brief.' : 'The save was denied.'
    }
    yield { type: 'text', text }
    yield { type: 'result', sessionId: `s-${me}`, raw: {} }
  },
}

// A parallel room: scout reads mail and pins nothing, ops has little to say,
// and chief's conclusion saves to Drive.
const brainstorm: ProviderAdapter = {
  name: 'fake',
  capabilities: { streaming: false, tools: true, midTurnGating: true },
  async *startTurn(input: string, opts: any): AsyncGenerator<AgentEvent> {
    const me = /You are @(\w+)/.exec(input)?.[1]
    let text = 'Nothing to add.'
    if (me === 'scout') {
      yield { type: 'tool_call', name: 'mcp__gmail__message_get', input: {} }
      await opts.gate('mcp__gmail__message_get', {})
      text = 'The mail says the launch moved to the 14th.'
    } else if (me === 'chief') {
      yield { type: 'tool_call', name: 'mcp__gdrive__file_create', input: { name: 'summary' } }
      text = (await opts.gate('mcp__gdrive__file_create', { name: 'summary' })).decision === 'allow' ? 'Saved the summary.' : 'The save was denied.'
    }
    yield { type: 'text', text }
    yield { type: 'result', sessionId: `s-${me}`, raw: {} }
  },
}

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

// waitFor holds a member's turn back before it starts, as the daemon queues a
// turn behind that bot's other work.
function setup(adapter = fake, policy = 'email = true', waitFor?: (p: Persona) => Promise<void> | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'agentda-rooms-'))
  roots.push(root)
  for (const id of ['chief', 'ops', 'scout']) botDir(root, id, policy)
  mkdirSync(join(root, 'rooms', 'launch'), { recursive: true })
  writeFileSync(
    join(root, 'rooms', 'launch', 'room.toml'),
    `id = "launch"\nname = "Launch"\n[[members]]\nbot = "chief"\nrole = "lead"\n[[members]]\nbot = "ops"\nrole = "ops"\n`,
  )
  const personas: Persona[] = loadPersonas(join(root, 'bots'))
  const dbPath = join(root, 'a.db')
  const db = openDb(dbPath)
  const asked: ApprovalRequest[] = []
  const queue = new ApprovalQueue(db, { ask: (req) => void asked.push(req) })
  const runner = new TurnRunner({
    db,
    sessions: new SessionStore(dbPath),
    queue,
    hook: new HookServer(queue, () => ({ bot: 'x', chat: null, policy: personas[0].policy, paused: false }), 's'),
    adapters: new Map([['fake', adapter]]),
  })
  const said: { bot: string; chat: string; text: string }[] = []
  const events: { event: string; data: any }[] = []
  const hub = new RoomHub({
    db,
    roomsDir: join(root, 'rooms'),
    personas: () => personas,
    runTurn: async (p, chat, prompt, task, outside, taskMarked) => {
      await waitFor?.(p)
      const res = await runner.run(p, chat, prompt, { task, outside, taskMarked })
      said.push({ bot: p.id, chat, text: res.text })
      return res.text
    },
    tainted: (task) => runner.taskTainted(task),
    notice: async (lead, chat, text) => void said.push({ bot: lead?.id ?? '?', chat, text }),
    emit: (event, data) => void events.push({ event, data }),
  })
  return { hub, queue, asked, said, events, db, root, board: join(root, 'rooms', 'launch', 'board.md') }
}

// Timed by performance.now(), which a test that fakes Date leaves alone.
async function until(cond: () => boolean, ms = 3000) {
  const t = performance.now()
  while (!cond()) {
    if (performance.now() - t > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('rooms in the daemon (R9, R10)', () => {
  it('a gated tool in a room turn asks the human in the room chat, and a denial is honoured', async () => {
    const s = setup()
    const r = s.hub.post('launch', 'tg:-100', 'Tell the team the launch is on the 12th')
    expect(r.started).toBe(true)
    await until(() => s.asked.length === 1)
    // The card is bound to the room's chat — so it posts in the group — and
    // to the bot that asked, under that bot's policy.
    expect(s.asked[0]).toMatchObject({ bot: 'ops', chat: 'tg:-100', tool: 'mcp__email__email_send' })
    expect(s.hub.isRunning('launch')).toBe(true)

    s.queue.settle(s.asked[0].id, { decision: 'deny', source: 'human-tap', reason: 'not yet', by: 'telegram:1' })
    const res = await r.done!
    expect(res.final).toMatch(/denied \(not yet\)/)
    expect(s.hub.isRunning('launch')).toBe(false)

    // Every decision lands in the audit log, room or not.
    const audit = s.db.prepare("SELECT bot, chat, tool, decision, decided_by FROM audit_log WHERE tool = 'mcp__email__email_send'").all()
    expect(audit).toEqual([{ bot: 'ops', chat: 'tg:-100', tool: 'mcp__email__email_send', decision: 'deny', decided_by: 'telegram:1' }])

    // The transcript is stored and listable (R10).
    expect(s.hub.messages('launch').map((m) => m.speaker)).toEqual(['human', 'chief', 'ops', 'chief'])
    expect(s.events.filter((e) => e.event === 'room')).toHaveLength(4)
  })

  it('an approval lets the member act', async () => {
    const s = setup()
    const r = s.hub.post('launch', 'desktop:room', 'Send it')
    await until(() => s.asked.length === 1)
    s.queue.settle(s.asked[0].id, { decision: 'allow', source: 'human-tap' })
    expect((await r.done!).final).toBe('Summary: Sent the email.')
  })

  it('a message while a discussion runs joins it, and stop ends it', async () => {
    const s = setup()
    const r = s.hub.post('launch', 'c', 'go')
    await until(() => s.asked.length === 1)
    const again = s.hub.post('launch', 'c', 'also cc marketing')
    expect(again).toMatchObject({ started: false, discussion: r.discussion })
    expect(s.hub.stop('launch')).toBe(true)
    s.queue.settle(s.asked[0].id, { decision: 'deny', source: 'human-tap' })
    const res = await r.done!
    expect(res.stoppedBy).toBe('stopped')
    expect(s.hub.messages('launch').some((m) => m.text === 'also cc marketing')).toBe(true)
    expect(s.said.some((x) => /Stopped by the human/.test(x.text))).toBe(true)
  })

  it('stopAll ends a discussion after the turn under way, and says Agentda was closing', async () => {
    const s = setup()
    const r = s.hub.post('launch', 'c', 'go')
    await until(() => s.asked.length === 1)
    s.hub.stopAll()
    s.queue.settle(s.asked[0].id, { decision: 'deny', source: 'human-tap' })
    expect((await r.done!).stoppedBy).toBe('stopped')
    expect(s.hub.messages('launch').at(-1)?.text).toBe('Agentda was closing, so the discussion stopped.')
  })

  // /new checks this before it starts a chat over: the turns still to come
  // would mark the chat again.
  it('a discussion talks in the chat it started from until it ends, between turns too, and in no other', async () => {
    let start!: () => void
    const queued = new Promise<void>((r) => (start = r))
    const s = setup(fake, 'email = true', (p) => (p.id === 'ops' ? queued : undefined))
    const r = s.hub.post('launch', 'tg:1', 'Tell the team the launch is on the 12th')
    // chief has spoken and ops waits its turn, so nothing runs in tg:1.
    await until(() => s.said.some((x) => x.bot === 'chief'))
    expect(s.asked).toEqual([])
    expect([s.hub.talkingIn('tg:1'), s.hub.talkingIn('tg:2'), s.hub.talkingIn('launch')]).toEqual([true, false, false])
    start()
    await until(() => s.asked.length === 1)
    s.queue.settle(s.asked[0].id, { decision: 'deny', source: 'human-tap' })
    await r.done
    expect(s.hub.talkingIn('tg:1')).toBe(false)
  })

  it('/room commands list, bind, post, and show the board', async () => {
    const s = setup()
    const out: string[] = []
    const reply = async (t: string) => void out.push(t)
    await s.hub.command('', 'tg:1', reply)
    expect(out[0]).toMatch(/launch — Launch \(moderated, lead chief\): chief\/lead, ops\/ops/)
    await s.hub.command('join launch', 'tg:1', reply)
    expect(s.hub.log.boundRoom('tg:1')).toBe('launch')
    await s.hub.command('nope hi', 'tg:1', reply)
    expect(out.at(-1)).toMatch(/no room called nope/)
    await s.hub.command('board', 'tg:1', reply)
    expect(out.at(-1)).toBe('(the board is empty)')
    await s.hub.command('leave', 'tg:1', reply)
    expect(s.hub.log.boundRoom('tg:1')).toBeUndefined()
    await s.hub.command('roles', 'tg:1', reply)
    expect(out.at(-1)).toMatch(/^lead — /)
  })

  it('creates rooms through the same validation as hand-written ones', () => {
    const s = setup()
    const room = s.hub.create({ id: 'pair', protocol: 'round-robin', members: [{ bot: 'chief', role: 'lead' }, { bot: 'ops', role: 'critic' }] })
    expect(room.protocol).toBe('round-robin')
    expect(s.hub.status().map((r) => r.id)).toEqual(['launch', 'pair'])
    expect(() => s.hub.create({ id: 'bad', members: [{ bot: 'chief' }, { bot: 'ghost' }] })).toThrow(/no bot called ghost/)
  })

  it('lists a room that names a bot that isn’t there by its folder, with why it can’t open', () => {
    const s = setup()
    mkdirSync(join(s.root, 'rooms', 'war-room'))
    writeFileSync(join(s.root, 'rooms', 'war-room', 'room.toml'), '[[members]]\nbot = "chief"\n[[members]]\nbot = "dev"\n')
    expect(s.hub.load().broken).toEqual([{ id: 'war-room', why: 'no bot called dev' }])
    expect(s.hub.status().map((r) => r.id)).toEqual(['launch'])
  })
})

// A member that never read anything still works on what one that did said:
// the transcript and the board carry it.
describe('outside content in a room', () => {
  it('asks for a member’s write once another member’s turn in the discussion has read mail', async () => {
    const s = setup(drive, AUTO)
    expect((await s.hub.post('launch', 'tg:1', 'have ops save the brief').done!).final).toBe('Summary: Saved the brief.')
    expect(s.asked).toEqual([])

    const r = s.hub.post('launch', 'tg:2', 'read my mail and have ops save the brief')
    await until(() => s.asked.length === 1)
    expect(s.asked[0]).toMatchObject({ bot: 'ops', chat: 'tg:2', tool: 'mcp__gdrive__file_create', reason: OUTSIDE.task })
    s.queue.settle(s.asked[0].id, { decision: 'deny', source: 'human-tap' })
    expect((await r.done!).final).toBe('Summary: The save was denied.')
  })

  it('marks a note pinned after the read, asks in every discussion while the mark is on the board, and stops once a person takes it off', async () => {
    const s = setup(drive, AUTO)
    const first = s.hub.post('launch', 'tg:1', 'read my mail, pin where briefs go, and have ops save the brief')
    await until(() => s.asked.length === 1)
    s.queue.settle(s.asked[0].id, { decision: 'deny', source: 'human-tap' })
    await first.done
    expect(readFileSync(s.board, 'utf8')).toMatch(/^- \(outside content\) briefs go in folder 1AbC — chief, /)

    // Another chat, another discussion, and nobody reads anything: the note is
    // in front of every member all the same.
    const second = s.hub.post('launch', 'tg:2', 'have ops save the brief')
    await until(() => s.asked.length === 2)
    expect(s.asked[1]).toMatchObject({ bot: 'ops', chat: 'tg:2', reason: OUTSIDE.board })
    s.queue.settle(s.asked[1].id, { decision: 'deny', source: 'human-tap' })
    await second.done

    // A person read the note and took the mark off.
    writeFileSync(s.board, readFileSync(s.board, 'utf8').replace('(outside content) ', ''))
    expect((await s.hub.post('launch', 'tg:3', 'have ops save the brief').done!).final).toBe('Summary: Saved the brief.')
    expect(s.asked).toHaveLength(2)
  })

  // The lead of a parallel room concludes only once its last member has
  // spoken, and that member can sit behind a card for longer than a task's
  // mark lasts.
  it('asks for the lead’s write in a parallel room after a member read mail, though a day went by before the lead concluded', async () => {
    let start!: () => void
    const queued = new Promise<void>((r) => (start = r))
    const s = setup(brainstorm, AUTO, (p) => (p.id === 'ops' ? queued : undefined))
    mkdirSync(join(s.root, 'rooms', 'think'))
    writeFileSync(
      join(s.root, 'rooms', 'think', 'room.toml'),
      'id = "think"\nprotocol = "parallel"\n[[members]]\nbot = "chief"\nrole = "lead"\n[[members]]\nbot = "scout"\n[[members]]\nbot = "ops"\n',
    )
    const r = s.hub.post('think', 'tg:1', 'what does my mail say about the launch?')
    await until(() => s.hub.messages('think').some((m) => m.speaker === 'scout'))
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + 25 * 60 * 60_000)
      start()
      await until(() => s.asked.length > 0 || !s.hub.isRunning('think'))
      for (const a of s.asked) s.queue.settle(a.id, { decision: 'deny', source: 'human-tap' })
      expect((await r.done!).final).toBe('The save was denied.')
      expect(s.asked).toMatchObject([{ bot: 'chief', chat: 'tg:1', tool: 'mcp__gdrive__file_create', reason: OUTSIDE.task }])
    } finally {
      vi.useRealTimers()
    }
  })
})

// The chat page sends a name and the members, the lead first in the lead role.
describe('a room made from its name', () => {
  const members = [{ bot: 'chief', role: 'lead' }, { bot: 'ops' }]

  it('is a moderated room in a folder named from its name, its lead in the lead role and the other a researcher', () => {
    const s = setup()
    const room = s.hub.create({ name: 'Launch plan', members })
    expect(room).toMatchObject({ id: 'launch-plan', name: 'Launch plan', protocol: 'moderated', lead: 'chief' })
    expect(room.members.map((m) => [m.bot, m.role])).toEqual([['chief', 'lead'], ['ops', 'researcher']])
    expect(s.hub.get('launch-plan')?.name).toBe('Launch plan')
    expect(s.events).toContainEqual({ event: 'rooms', data: { changed: 'launch-plan' } })
  })

  it('goes in a folder called room when none of its name is left in plain letters, and keeps the joiner a script needs', () => {
    const s = setup()
    expect(s.hub.create({ name: '計画', members })).toMatchObject({ id: 'room', name: '計画' })
    expect(s.hub.create({ name: '会議', members }).id).toBe('room-2')
    // "Books" in Persian, written with a zero-width non-joiner.
    const books = '\u{6A9}\u{62A}\u{627}\u{628}\u{200C}\u{647}\u{627}'
    expect(s.hub.create({ name: books, members })).toMatchObject({ id: 'room-3', name: books })
    expect(s.hub.get('room-3')?.name).toBe(books)
  })

  it('is refused in words for the page, the name’s refusals saying they are about the name, and writes nothing', () => {
    const s = setup()
    const rooms = join(s.root, 'rooms')
    for (let n = 1; n < 100; n++) mkdirSync(join(rooms, n === 1 ? 'busy' : `busy-${n}`))
    const before = readdirSync(rooms).sort()
    const refused = (spec: Omit<RoomSpec, 'id'>) => {
      try {
        s.hub.create(spec)
      } catch (err) {
        const { message, kind, field } = err as Error & { kind?: string; field?: string }
        return { message, kind, field }
      }
    }
    const name = { kind: 'invalid', field: 'name' }
    expect(refused({ name: '  ', members })).toEqual({ message: 'name the room first', ...name })
    expect(refused({ name: `ghp_${'a'.repeat(36)}`, members })).toEqual({
      message: 'that looks like an API key or a token: a room keeps its name in a plain file, so leave keys and passwords out',
      ...name,
    })
    expect(refused({ name: 'LAUNCH', members })).toEqual({ message: 'you already have a room called Launch: pick another name', ...name })
    expect(refused({ name: 'Busy', members })).toEqual({ message: 'there are too many rooms called Busy already: pick another name', ...name })
    expect(refused({ name: 'Plan', members: [{ bot: 'chief' }] })).toEqual({ message: 'pick at least two bots' })
    expect(refused({ name: 'Plan', members: [{ bot: 'chief' }, { bot: 'ghost' }] })).toEqual({ message: 'there is no bot called ghost any more: reload the page' })
    expect(readdirSync(rooms).sort()).toEqual(before)
  })

  it('passes over an id a folder, a loaded room, a room that can’t open, a transcript or a bound chat already has', () => {
    const s = setup()
    expect(s.hub.create({ name: 'launch!', members }).id).toBe('launch-2')
    s.hub.log.append({ room: 'notes', discussion: 'd', speaker: 'human', role: 'human', text: 'from a room long gone' })
    s.hub.log.bind('tg:9', 'notes-2')
    // A hand-written room.toml can give its room any id. One that can't open
    // while a bot it names is away has that id again once the bot is back.
    mkdirSync(join(s.root, 'rooms', 'old'))
    writeFileSync(join(s.root, 'rooms', 'old', 'room.toml'), 'id = "notes-3"\nname = "Old notes"\n[[members]]\nbot = "chief"\n[[members]]\nbot = "ops"\n')
    mkdirSync(join(s.root, 'rooms', 'older'))
    writeFileSync(join(s.root, 'rooms', 'older', 'room.toml'), 'id = "notes-4"\n[[members]]\nbot = "chief"\n[[members]]\nbot = "dev"\n')
    expect(s.hub.create({ name: 'Notes', members }).id).toBe('notes-5')
    expect(s.hub.messages('notes-5')).toEqual([])
    // The last one it tries before it says there are too many.
    for (let n = 1; n < 99; n++) mkdirSync(join(s.root, 'rooms', n === 1 ? 'busy' : `busy-${n}`))
    expect(s.hub.create({ name: 'Busy', members }).id).toBe('busy-99')
  })
})
