import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ApprovalQueue,
  type ApprovalRequest,
  Bridge,
  type BridgeTransport,
  cardBody,
  cutMessage,
  defaultPolicy,
  LiveChecklist,
  OUTSIDE,
  openDb,
  Owners,
  type Persona,
  type Sender,
  splitMessage,
} from '../src/index'

// The rules every platform has to enforce identically (FR-18). They are tested
// once, here, against a transport that is only a recorder — Telegram, Slack and
// Discord all run this same code, so a parity bug would have to be a bug in
// their SDK wiring rather than in who is allowed to approve.
const persona = (id: string): Persona =>
  ({ id, name: id, dir: '/tmp', prompt: '', provider: 'claude', providers: [], policy: defaultPolicy() }) as unknown as Persona

function fakeTransport() {
  const sent: { chat: string; text: string }[] = []
  const edits: { id: string; text: string }[] = []
  const cards: { chat: string; id: string }[] = []
  const closed: string[] = []
  let n = 0
  const transport: BridgeTransport = {
    platform: 'testchat',
    send: async (chat, text) => {
      sent.push({ chat, text })
      return { chat, messageId: `m${n++}` }
    },
    edit: async (ref, text) => void edits.push({ id: ref.messageId, text }),
    askApproval: async (chat, req) => {
      cards.push({ chat, id: req.id })
      return { chat, messageId: `card-${req.id}` }
    },
    closeCard: async (ref) => void closed.push(ref.messageId),
  }
  return { transport, sent, edits, cards, closed }
}

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

function harness(opts: { paired?: string; bound?: string; role?: 'owner' | 'approver' | 'member'; throwOn?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentda-bridge-'))
  roots.push(root)
  const db = openDb(join(root, 'd.db'))
  const owners = new Owners(db)
  if (opts.paired) owners.claim('testchat', owners.mintCode('testchat', opts.role ?? 'owner'), opts.paired)
  const queue = new ApprovalQueue(db, { timeoutMs: 5000 })
  const t = fakeTransport()
  const turns: { bot: string; text: string }[] = []
  const senders: Sender[] = []
  const commands: string[] = []
  const calls: { cmd: string; args: string; from: Sender }[] = []
  const dropped: string[] = []
  const replies: string[] = []
  // Chats bound to a room.
  const rooms = new Set<string>()
  const bots = [persona('chief'), persona('scout')]
  const bridge = new Bridge(t.transport, {
    owners,
    queue,
    personas: () => bots,
    bound: opts.bound ? () => bots.find((p) => p.id === opts.bound) : undefined,
    inRoom: (chat) => rooms.has(chat),
    onMessage: async (p, _chat, text, _reply, from) => {
      turns.push({ bot: p.id, text })
      senders.push(from)
    },
    onCommand: async (cmd, args, _chat, _reply, from) => {
      commands.push(cmd)
      calls.push({ cmd, args, from })
      if (cmd === opts.throwOn) throw new Error('bot.toml would no longer load')
    },
    logDropped: (id, why) => dropped.push(`${id}:${why}`),
  })
  const reply = async (s: string) => void replies.push(s)
  return { bridge, queue, owners, turns, senders, commands, calls, dropped, replies, reply, rooms, ...t }
}

// Someone else on the same platform, once the first person has paired.
const pair = (h: ReturnType<typeof harness>, id: string, role: 'owner' | 'approver' | 'member') =>
  h.owners.claim('testchat', h.owners.invite('testchat', role), id)

describe('bridge rules, shared by every platform', () => {
  it('answers the paired owner and drops a stranger', async () => {
    const h = harness({ paired: 'U1' })
    expect(await h.bridge.authenticate('U1', 'hello', h.reply)).toBe(true)
    expect(await h.bridge.authenticate('U999', 'hello', h.reply)).toBe(false)
    expect(h.dropped[0]).toContain('U999')
  })

  it('first contact with no owner can only pair', async () => {
    const h = harness()
    const code = h.owners.mintCode('testchat')
    expect(await h.bridge.authenticate('U1', 'let me in', h.reply)).toBe(false)
    expect(h.owners.count('testchat')).toBe(0)
    expect(await h.bridge.authenticate('U1', code, h.reply)).toBe(false) // pairing is not a turn
    expect(h.owners.isOwner('testchat', 'U1')).toBe(true)
    expect(await h.bridge.authenticate('U1', 'now hello', h.reply)).toBe(true)
  })

  it('a button press from a non-owner never settles anything', async () => {
    const h = harness({ paired: 'U1' })
    const pending = h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    const id = h.queue.open()[0].id

    // Refused, so the card is still open and keeps its buttons.
    expect(h.bridge.decide('U999', `ok:${id}`)).toEqual({ ok: false, refused: true, text: 'Not your bot.' })
    expect(h.queue.pendingCount()).toBe(1)

    expect(h.bridge.decide('U1', `ok:${id}`)).toMatchObject({ ok: true, text: 'Approved' })
    await expect(pending).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })
    // Answered already, which is not a refusal: this card closes.
    expect(h.bridge.decide('U1', `ok:${id}`)).toEqual({ ok: false, text: 'Already resolved' })
  })

  it('routes commands, card answers, and addressed messages', async () => {
    const h = harness({ paired: 'U1' })
    await h.bridge.inbound('/audit', 'C1', true, h.reply, 'U1')
    expect(h.commands).toEqual(['audit'])

    await h.bridge.inbound('scout: look this up', 'C1', false, h.reply, 'U1')
    expect(h.turns).toEqual([{ bot: 'scout', text: 'scout: look this up' }])

    // In a group nobody is addressed by default: acting anyway is how two bots
    // start answering each other.
    await h.bridge.inbound('what do you think', 'C1', false, h.reply, 'U1')
    expect(h.turns).toHaveLength(1)
    expect(h.replies.at(-1)).toContain('Name a bot')
  })

  it('a bound bridge speaks for its one persona without being named', async () => {
    const h = harness({ paired: 'U1', bound: 'scout' })
    await h.bridge.inbound('anything at all', 'C1', true, h.reply, 'U1')
    expect(h.turns).toEqual([{ bot: 'scout', text: 'anything at all' }])
  })

  it('a typed answer settles the open card rather than starting a turn', async () => {
    const h = harness({ paired: 'U1' })
    const pending = h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    await h.bridge.inbound('yes', 'C1', true, h.reply, 'U1')
    await expect(pending).resolves.toMatchObject({ decision: 'allow', source: 'human-text' })
    expect(h.turns).toEqual([])
  })

  it('closes only the card it posted', async () => {
    const h = harness({ paired: 'U1' })
    void h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    const req = h.queue.open()[0]
    await h.bridge.ask(req, 'C1')
    expect(h.cards).toEqual([{ chat: 'C1', id: req.id }])

    await h.bridge.closeCard('some-other-id', 'deny (timeout)')
    expect(h.closed).toEqual([])
    await h.bridge.closeCard(req.id, 'deny (timeout)')
    expect(h.closed).toEqual([`card-${req.id}`])
    h.queue.denyAll()
  })
})

// SYNTHETIC: made-up accounts and codes.
describe('pairing once someone is paired', () => {
  it('pairs someone who sends an invite code, as what it was made for, and tells them what that lets them do', async () => {
    const h = harness({ paired: 'U1' })
    const code = h.owners.invite('testchat', 'approver')
    expect(await h.bridge.authenticate('U2', `here it is: ${code}`, h.reply)).toBe(false) // pairing is not a turn
    expect(h.owners.role('testchat', 'U2')).toBe('approver')
    expect(h.replies).toEqual(['Paired as an approver: you can talk to these bots and answer their approvals. Every decision is recorded under your name.'])
    expect(await h.bridge.authenticate('U2', 'hello', h.reply)).toBe(true)
  })

  it('tells a member who can answer the cards their words raise, since their own taps do not count', async () => {
    const h = harness({ paired: 'U1' })
    expect(await h.bridge.authenticate('U3', h.owners.invite('testchat', 'member'), h.reply)).toBe(false)
    expect(h.owners.role('testchat', 'U3')).toBe('member')
    expect(h.replies).toEqual([
      'Paired as a member: you can talk to these bots, but your taps do not count as approvals. What you write counts as outside content, so their writes after it ask, even in Auto. In a group an owner or an approver there can answer the card; from your private chat with a bot only the desktop app can, and a card nobody answers is refused when it times out.',
    ])
  })

  it('answers a stranger with nothing, whatever they send: a wrong code, a used one, one that ran out, or the code the daemon printed', async () => {
    const h = harness({ paired: 'U1' })
    const used = h.owners.invite('testchat', 'member')
    h.owners.claim('testchat', used, 'U2')
    for (const text of ['hello', 'deadbeef', used, h.owners.invite('testchat', 'owner', -1), h.owners.mintCode('testchat')]) {
      expect(await h.bridge.authenticate('U9', text, h.reply)).toBe(false)
    }
    expect(h.owners.isOwner('testchat', 'U9')).toBe(false)
    expect(h.replies).toEqual([])
    expect(h.dropped).toEqual(Array(5).fill('U9:not a paired owner on testchat'))
  })
})

describe('a team, where being paired is not the same as being allowed to approve', () => {
  it('a member may talk but their tap does not count', async () => {
    const h = harness({ paired: 'U1', role: 'member' })
    const pending = h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    const id = h.queue.open()[0].id

    // They can use the bots.
    expect(await h.bridge.authenticate('U1', 'hello', h.reply)).toBe(true)
    // They cannot answer for them.
    const verdict = h.bridge.decide('U1', `ok:${id}`)
    expect(verdict).toMatchObject({ ok: false, refused: true })
    expect(verdict.text).toMatch(/cannot approve/)
    expect(h.queue.pendingCount()).toBe(1)
    h.queue.denyAll()
    await pending
  })

  it('and typing yes is not a way around the button', async () => {
    const h = harness({ paired: 'U1', role: 'member' })
    void h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))

    await h.bridge.inbound('yes', 'C1', true, h.reply, 'U1')
    expect(h.queue.pendingCount()).toBe(1)
    h.queue.denyAll()
  })

  it('an approver’s decision is recorded under their name', async () => {
    const h = harness({ paired: 'U2', role: 'approver' })
    const pending = h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    expect(h.bridge.decide('U2', `ok:${h.queue.open()[0].id}`).ok).toBe(true)
    await expect(pending).resolves.toMatchObject({ decision: 'allow', by: 'testchat:U2' })
  })
})

// SYNTHETIC: made-up people, messages and forwards, and a host that only records.
describe('words nobody who may approve stands behind count as outside content', () => {
  it('a member’s message reaches the bot as outside content, and an owner’s or an approver’s does not', async () => {
    const h = harness({ paired: 'U1' })
    pair(h, 'U2', 'approver')
    pair(h, 'U3', 'member')
    for (const id of ['U1', 'U2', 'U3']) await h.bridge.inbound('chief: tidy the notes', 'C1', false, h.reply, id)
    expect(h.senders.map((s) => [s.id, s.role, s.outside])).toEqual([
      ['U1', 'owner', undefined],
      ['U2', 'approver', undefined],
      ['U3', 'member', OUTSIDE.member],
    ])
    // The reason is what the card shows, and what the chat page looks for.
    expect(OUTSIDE.member).toMatch(/outside content.*until a new conversation starts/)
  })

  it('a forwarded message is outside content whoever forwards it, and never a command or an answer to a card', async () => {
    const h = harness({ paired: 'U1' })
    pair(h, 'U3', 'member')
    void h.queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))

    await h.bridge.inbound('yes', 'C1', true, h.reply, 'U1', true)
    await h.bridge.inbound('/invite owner', 'C1', true, h.reply, 'U1', true)
    await h.bridge.inbound('chief: read this', 'C1', false, h.reply, 'U3', true)
    expect(h.queue.pendingCount()).toBe(1)
    expect(h.calls).toEqual([])
    expect(h.turns.map((t) => t.text)).toEqual(['yes', '/invite owner', 'chief: read this'])
    expect(h.senders.map((s) => s.outside)).toEqual(Array(3).fill(OUTSIDE.forwarded))
    expect(OUTSIDE.forwarded).toMatch(/outside content.*until a new conversation starts/)
    h.queue.denyAll()
  })
})

// SYNTHETIC: made-up people and chats, and a host that only records.
describe('a bot’s home chat, where its routines and triggers post', () => {
  it('is the private chat an owner or an approver last talked to it in, never a group, a member’s chat or a chat bound to a room', async () => {
    const h = harness({ paired: 'U1' })
    pair(h, 'U2', 'approver')
    pair(h, 'U3', 'member')
    expect(h.owners.home('chief')).toBeUndefined()

    await h.bridge.inbound('hello', 'D1', true, h.reply, 'U1')
    expect(h.owners.home('chief')).toEqual({ platform: 'testchat', chat: 'D1' })
    await h.bridge.inbound('chief: hello all', 'G1', false, h.reply, 'U1')
    await h.bridge.inbound('hello', 'D3', true, h.reply, 'U3')
    h.rooms.add('D4')
    await h.bridge.inbound('hello room', 'D4', true, h.reply, 'U1')
    expect(h.turns).toHaveLength(4)
    expect(h.owners.home('chief')).toEqual({ platform: 'testchat', chat: 'D1' })

    await h.bridge.inbound('hello', 'D2', true, h.reply, 'U2')
    expect(h.owners.home('chief')).toEqual({ platform: 'testchat', chat: 'D2' })
    // Each bot has its own: scout has not been talked to.
    expect(h.owners.home('scout')).toBeUndefined()
    await h.bridge.inbound('scout: hello', 'D1', true, h.reply, 'U1')
    expect(h.owners.home('scout')).toEqual({ platform: 'testchat', chat: 'D1' })
    expect(h.owners.home('chief')).toEqual({ platform: 'testchat', chat: 'D2' })
  })
})

describe('who may run which command, the same on every platform', () => {
  // SYNTHETIC: made-up people and commands, and a host that only records.
  const ANYONE = ['/bots', '/new', '/help', '/room', '/rooms join standup', '/start']
  const APPROVER = ['/mode chief ask', '/pause', '/audit', '/routines', '/triggers']
  const OWNER = ['/mode chief auto', '/resume', '/invite owner', '/members', '/reload', '/record chief https://example.com', '/stop-recording chief brief']

  async function team() {
    const h = harness({ paired: 'U1' })
    pair(h, 'U2', 'approver')
    pair(h, 'U3', 'member')
    // What reached the host, and what the person was told, per command.
    const run = async (from: string, text: string) => {
      const before = { calls: h.calls.length, replies: h.replies.length }
      await h.bridge.inbound(text, 'C1', true, h.reply, from)
      return { ran: h.calls.length > before.calls, said: h.replies.slice(before.replies) }
    }
    return { h, run }
  }

  it('lets a member talk to the bots, and turns away everything that changes what they may do or who may reach them', async () => {
    const { h, run } = await team()
    for (const text of ANYONE) expect((await run('U3', text)).ran).toBe(true)
    // A command nobody knows is the help, which anyone may read.
    expect(h.commands).toEqual(['bots', 'new', 'help', 'room', 'rooms', 'help'])
    for (const text of APPROVER) {
      const r = await run('U3', text)
      expect(r).toEqual({ ran: false, said: [`Only an owner or an approver can use ${text.split(' ')[0]}.`] })
    }
    for (const text of OWNER) expect((await run('U3', text)).ran).toBe(false)
    expect((await run('U3', '/mode chief auto')).said).toEqual(['Only an owner can put a bot in Auto.'])
    expect((await run('U3', '/invite owner')).said).toEqual(['Only an owner can use /invite.'])
    expect(h.dropped).toContain('U3:/invite refused: member on testchat')
    expect(h.turns).toEqual([])
  })

  it('lets an approver look and stop, but not let people in or turn Auto back on', async () => {
    const { h, run } = await team()
    for (const text of [...ANYONE, ...APPROVER]) expect((await run('U2', text)).ran).toBe(true)
    for (const text of OWNER) expect((await run('U2', text)).ran).toBe(false)
    expect((await run('U2', '/resume')).said).toEqual(['Only an owner can use /resume.'])
    expect((await run('U2', '/mode chief auto')).said).toEqual(['Only an owner can put a bot in Auto.'])
    expect(h.calls.filter((c) => c.from.id === 'U2').map((c) => c.from.role)).toEqual(Array(ANYONE.length + APPROVER.length).fill('approver'))
  })

  it('lets an owner run every one, and tells the command who asked and on which platform', async () => {
    const { h, run } = await team()
    for (const text of [...ANYONE, ...APPROVER, ...OWNER]) expect((await run('U1', text)).ran).toBe(true)
    await run('U1', '/invite@agentda_bot approver')
    expect(h.calls.at(-1)).toEqual({ cmd: 'invite', args: 'approver', from: { platform: 'testchat', id: 'U1', role: 'owner' } })
  })

  it('answers /invite and /members only in a private chat, since everyone in a group would read the code or the list', async () => {
    const { h } = await team()
    for (const text of ['/invite owner', '/members']) await h.bridge.inbound(text, 'G1', false, h.reply, 'U1')
    expect(h.calls).toEqual([])
    expect(h.replies).toEqual([
      'Ask for an invite in a private chat with the bot: anyone who can read this chat could use the code.',
      'Ask for /members in a private chat with the bot: it names everyone paired and what they may do.',
    ])
    // The rest of an owner's commands still run in a group.
    await h.bridge.inbound('/bots', 'G1', false, h.reply, 'U1')
    expect(h.commands).toEqual(['bots'])
  })

  it('tells the asker a command failed, rather than throwing out of the update', async () => {
    const h = harness({ paired: 'U1', throwOn: 'mode' })
    await expect(h.bridge.inbound('/mode chief auto', 'C1', true, h.reply, 'U1')).resolves.toBeUndefined()
    expect(h.replies).toEqual(['/mode failed: bot.toml would no longer load'])
  })

  it('runs nothing for someone who is not paired on this platform', async () => {
    const { h, run } = await team()
    expect(await run('U999', '/bots')).toEqual({ ran: false, said: [] })
    expect(h.dropped).toContain('U999:not a paired owner on testchat')
  })
})

describe('live checklist', () => {
  beforeEach(() => vi.useRealTimers())

  it('posts once and edits in place instead of spamming the thread', async () => {
    const t = fakeTransport()
    const list = new LiveChecklist(t.transport, 'C1', 'working…', 0)
    list.add('browser_navigate')
    list.mark('browser_navigate', 'ok')
    list.add('browser_click')
    list.mark('browser_click', 'wait')
    await list.finish()

    expect(t.sent).toHaveLength(1)
    expect(t.edits.length).toBeGreaterThan(0)
    const final = t.edits.at(-1)!.text
    expect(final).toContain('✓ browser_navigate')
    expect(final).toContain('◷ browser_click')
  })

  it('coalesces edits inside the throttle window, because these platforms rate-limit them', async () => {
    const t = fakeTransport()
    const list = new LiveChecklist(t.transport, 'C1', 'working…', 10_000)
    list.add('a')
    list.add('b')
    list.add('c')
    await new Promise((r) => setTimeout(r, 30))
    expect(t.sent).toHaveLength(1) // one post…
    expect(t.edits).toHaveLength(0) // …and no edit yet: still inside the window
    await list.finish() // the final paint is forced, so the last state always lands
    expect(t.edits.at(-1)!.text).toContain('· c')
  })

  it('says nothing at all when there were no steps', async () => {
    const t = fakeTransport()
    await new LiveChecklist(t.transport, 'C1', 'working…', 0).finish()
    expect(t.sent).toEqual([])
  })
})

// SYNTHETIC: made-up payloads.
describe('a card longer than the platform takes', () => {
  const card = (chars: number) => ({ input: { content: 'x'.repeat(chars) } }) as ApprovalRequest

  it('is cut only when it does not fit, and then within the limit, note and all, with the exact count of what is left out', () => {
    // Discord's limit, Slack's, and the default Telegram's.
    for (const [chars, limit] of [[2000, 1500], [5000, 2800], [5000, undefined]] as const) {
      const full = JSON.stringify(card(chars).input, null, 2)
      const body = cardBody(card(chars), limit)
      const [shown, note] = body.split('\n\n… cut short here: ')
      expect(body.length).toBeLessThanOrEqual(limit ?? 3000)
      expect(full.startsWith(shown)).toBe(true)
      expect(note).toBe(`${full.length - shown.length} more characters. Open the desktop app to read the whole thing before approving.`)
    }
    // One that fits exactly: its JSON is 1,500 characters.
    expect(cardBody(card(1481), 1500)).toBe(JSON.stringify(card(1481).input, null, 2))
  })

  it('shows the note alone, not nearly the whole payload, when the limit leaves no room for it', () => {
    const full = JSON.stringify(card(5000).input, null, 2)
    expect(cardBody(card(5000), 100)).toBe(`\n\n… cut short here: ${full.length} more characters. Open the desktop app to read the whole thing before approving.`)
  })
})

// SYNTHETIC: made-up replies and checklists.
describe('a reply longer than one message', () => {
  it('goes as several, each within the limit, ending after a paragraph if one fits and else after a line', () => {
    const text = 'One.\n\nTwo, line 1.\nTwo, line 2.\nTwo, line 3.'
    expect(splitMessage(text, 26)).toEqual(['One.\n\n', 'Two, line 1.\nTwo, line 2.\n', 'Two, line 3.'])
    expect(splitMessage('Fits.', 26)).toEqual(['Fits.'])
    // Not a last message of nothing but a line break, which no platform takes.
    expect(splitMessage('Done.\n\n', 6)).toEqual(['Done.\n'])
  })

  it('cuts a line longer than a whole message where the limit falls, and loses nothing and reorders nothing', () => {
    const text = `${'a'.repeat(23)}\nshort line\n${'b'.repeat(9)}`
    const parts = splitMessage(text, 10)
    expect(parts).toEqual(['a'.repeat(10), 'a'.repeat(10), 'aaa\n', 'short line', `\n${'b'.repeat(9)}`])
    expect(parts.join('')).toBe(text)
    // A longer one, from a model that likes lists.
    const reply = Array.from({ length: 400 }, (_, i) => `${i + 1}. ${'item '.repeat(i % 13)}`).join('\n')
    const many = splitMessage(reply, 500)
    expect(many.join('')).toBe(reply)
    expect(many.every((p) => p.length <= 500)).toBe(true)
  })

  it('never cuts between the two halves of an emoji', () => {
    expect(splitMessage(`a${'😀'.repeat(5)}`, 4)).toEqual(['a😀', '😀😀', '😀😀'])
  })

  // Telegram, Slack and Discord all refuse one, and the parts after it were never sent.
  it('leaves out a part that would be nothing but blank space', () => {
    // A blank line where one part ends, then a line longer than a whole message.
    expect(splitMessage(`${'a'.repeat(9)}\n  \n\n${'b'.repeat(20)}`, 10)).toEqual([`${'a'.repeat(9)}\n`, 'b'.repeat(10), 'b'.repeat(10)])
    expect(splitMessage(' '.repeat(30), 10)).toEqual([])
    expect(cutMessage(' '.repeat(30), 20)).toBe('\n… (cut short)')
  })

  it('is cut in an edit, which cannot become two messages, at a line, with a mark that says so', () => {
    const list = ['chief is working on it…', ...Array.from({ length: 10 }, (_, i) => `✓ step ${i + 1}`)].join('\n')
    expect(cutMessage(list, 60)).toBe('chief is working on it…\n✓ step 1\n✓ step 2\n… (cut short)')
    expect(cutMessage(list, list.length)).toBe(list)
  })

  // Each of these once spun until the list of parts ran out of room, or sent
  // the text whole. One per it, since each took seconds to fail.
  it('refuses a limit of 0', () => {
    expect(() => splitMessage('abc', 0)).toThrow(/at least 2/)
  })

  it('refuses a limit of 1, which half an emoji fills', () => {
    expect(() => splitMessage('😀😀', 1)).toThrow(/at least 2/)
  })

  it('refuses a limit that is not a number', () => {
    expect(() => splitMessage('abc', NaN)).toThrow(/at least 2/)
  })

  it('refuses an edit with no room left after the mark', () => {
    expect(() => cutMessage('x'.repeat(32), 14)).toThrow(/at least 2/)
  })

  it('still splits at a limit of 2', () => {
    expect(splitMessage('ab\nc d', 2)).toEqual(['ab', '\nc', ' d'])
  })
})