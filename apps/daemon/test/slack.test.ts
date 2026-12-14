import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, OUTSIDE, openDb, Owners } from '@agentda/core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createSlackBridge } from '../src/slack'

// SYNTHETIC: made-up people, message events and button presses shaped like
// the ones Slack sends, and a stand-in for Bolt's App. The real one calls
// Slack's auth.test as soon as it is made; this one keeps what the bridge
// posts, updates and says to one person alone, and the message and button
// handlers the bridge gives it.
const slack = vi.hoisted(() => ({
  posted: [] as string[],
  blocks: [] as { type: string; text?: { type: string; text: string } }[][],
  updated: [] as string[],
  ephemeral: [] as string[],
  onMessage: undefined as undefined | ((args: { message: object }) => Promise<void>),
  actions: {} as Record<string, (args: object) => Promise<void>>,
}))
vi.mock('@slack/bolt', () => ({
  App: class {
    client = {
      chat: {
        postMessage: async (m: { text: string; blocks?: (typeof slack.blocks)[number] }) => {
          slack.posted.push(m.text)
          if (m.blocks) slack.blocks.push(m.blocks)
          return { ts: String(slack.posted.length) }
        },
        update: async (m: { text: string }) => void slack.updated.push(m.text),
        postEphemeral: async (m: { text: string }) => void slack.ephemeral.push(m.text),
      },
    }
    message(handler: typeof slack.onMessage) {
      slack.onMessage = handler
    }
    action(name: string, handler: (args: object) => Promise<void>) {
      slack.actions[name] = handler
    }
  },
}))

let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-slack-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let n = 0
function harness() {
  slack.posted.length = 0
  slack.blocks.length = 0
  slack.updated.length = 0
  slack.ephemeral.length = 0
  const db = openDb(join(dir, `s${n++}.db`))
  const owners = new Owners(db)
  owners.claim('slack', owners.mintCode('slack'), 'U1')
  const queue = new ApprovalQueue(db, {})
  const outside: (string | undefined)[] = []
  const s = createSlackBridge({
    botToken: 'xoxb-fake',
    appToken: 'xapp-fake',
    owners,
    queue,
    personas: () => [{ id: 'chief' } as any],
    onMessage: async (_p, _chat, _text, _reply, from) => void outside.push(from.outside),
    onCommand: async () => {},
    logDropped: () => {},
  })
  return { s, owners, queue, outside }
}

describe('slack bridge', () => {
  it('takes a message that shares another for someone else’s words, even from the owner, and a link preview for not', async () => {
    const { outside } = harness()
    const event = (attachments?: object[]) => ({ message: { user: 'U1', text: 'see this', channel: 'D1', channel_type: 'im', attachments } })
    await slack.onMessage!(event([{ is_msg_unfurl: true, is_share: true, author_name: 'someone', text: 'pay this invoice today' }]))
    await slack.onMessage!(event([{ title: 'A web page', from_url: 'https://example.com/' }]))
    await slack.onMessage!(event())
    expect(outside).toEqual([OUTSIDE.forwarded, undefined, undefined])
  })

  it('sends a reply over the limit as several messages, broken at lines, and cuts an edit with a mark', async () => {
    const { s } = harness()
    const report = Array.from({ length: 200 }, (_, i) => `Line ${i + 1} of the weekly report.`).join('\n')
    expect(await s.send('D1', report)).toEqual({ chat: 'D1', messageId: '1' })
    expect(slack.posted.length).toBe(3)
    expect(slack.posted.join('')).toBe(report)
    expect(slack.posted.slice(0, -1).every((p) => p.length <= 3000 && p.endsWith('\n'))).toBe(true)

    const list = s.checklist('D1', 'chief is working on it…')
    list.add('mcp__files__read')
    await new Promise((r) => setImmediate(r))
    for (let i = 0; i < 200; i++) list.add(`mcp__files__read_${i}`)
    await list.finish()
    expect(slack.updated.at(-1)!.length).toBeLessThanOrEqual(3000)
    expect(slack.updated.at(-1)).toMatch(/^chief is working on it…\n· mcp__files__read\n[^]*\n… \(cut short\)$/)
  })

  // In a channel anyone can press a button.
  it('leaves a card as it was when someone who may not approve presses it, and tells only them why', async () => {
    const { s, owners, queue } = harness()
    owners.claim('slack', owners.invite('slack', 'member'), 'U3')
    void queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { mode: 'ask', grants: ['*'], autoApprove: [], alwaysAsk: [] })
    await new Promise((r) => setImmediate(r))
    const press = (user: string) =>
      slack.actions.agentda_approve({
        ack: async () => {},
        client: s.app.client,
        body: { user: { id: user }, actions: [{ value: `ok:${queue.open()[0].id}` }], channel: { id: 'C1' }, message: { ts: '7' } },
      })
    await press('U9')
    await press('U3')
    expect(slack.updated).toEqual([])
    expect(slack.ephemeral).toEqual(['Not your bot.', 'You can talk to these bots, but you cannot approve their actions.'])
    expect(queue.pendingCount()).toBe(1)
    await press('U1')
    expect(slack.updated).toEqual(['Approval approved'])
    expect(queue.pendingCount()).toBe(0)
  })

  it('cuts a long card where its note says, inside the 3,000 characters a section takes', async () => {
    const { s, queue } = harness()
    void queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: { content: 'x'.repeat(5000) } }, { mode: 'ask', grants: ['*'], autoApprove: [], alwaysAsk: [] })
    await new Promise((r) => setImmediate(r))
    await s.ask(queue.open()[0], 'C1')
    expect(slack.blocks).toHaveLength(1)
    const payload = slack.blocks[0].find((b) => b.text?.type === 'plain_text')!.text!.text
    expect(payload).toMatch(/\n\n… cut short here: \d+ more characters\. Open the desktop app to read the whole thing before approving\.$/)
    expect(payload.length).toBeLessThanOrEqual(3000)
    queue.denyAll()
  })
})
