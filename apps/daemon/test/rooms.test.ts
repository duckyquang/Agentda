import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentEvent,
  ApprovalQueue,
  type ApprovalRequest,
  HookServer,
  loadPersonas,
  openDb,
  type Persona,
  type ProviderAdapter,
  SessionStore,
  TurnRunner,
} from '@agentda/core'
import { afterAll, describe, expect, it } from 'vitest'
import { RoomHub } from '../src/rooms'

// Rooms run every member turn through the real TurnRunner, gate and approval
// queue (SPEC R9). The provider is a stand-in: the lead plans, the operator
// tries to send an email — a gated tool — and the test plays the human.

function botDir(root: string, id: string) {
  const dir = join(root, 'bots', id)
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(join(dir, 'bot.toml'), `id = "${id}"\nprovider = "fake"\nagentda_tools = false\nemail = true\n`)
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

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'agentda-rooms-'))
  roots.push(root)
  for (const id of ['chief', 'ops']) botDir(root, id)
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
    adapters: new Map([['fake', fake]]),
  })
  const said: { bot: string; chat: string; text: string }[] = []
  const events: { event: string; data: any }[] = []
  const hub = new RoomHub({
    db,
    roomsDir: join(root, 'rooms'),
    personas: () => personas,
    runTurn: async (p, chat, prompt) => {
      const res = await runner.run(p, chat, prompt)
      said.push({ bot: p.id, chat, text: res.text })
      return res.text
    },
    notice: async (lead, chat, text) => void said.push({ bot: lead?.id ?? '?', chat, text }),
    emit: (event, data) => void events.push({ event, data }),
  })
  return { hub, queue, asked, said, events, db }
}

async function until(cond: () => boolean, ms = 3000) {
  const t = Date.now()
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timed out')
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
})
