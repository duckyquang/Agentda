import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, OUTSIDE, openDb, Owners } from '@agentda/core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createSlackBridge } from '../src/slack'

// SYNTHETIC: a made-up owner, message events shaped like the ones Slack sends,
// and a stand-in for Bolt's App. The real one calls Slack's auth.test as soon
// as it is made; this one keeps what the bridge posts and updates, and the
// message handler the bridge gives it.
const slack = vi.hoisted(() => ({
  posted: [] as string[],
  updated: [] as string[],
  onMessage: undefined as undefined | ((args: { message: object }) => Promise<void>),
}))
vi.mock('@slack/bolt', () => ({
  App: class {
    client = {
      chat: {
        postMessage: async (m: { text: string }) => {
          slack.posted.push(m.text)
          return { ts: String(slack.posted.length) }
        },
        update: async (m: { text: string }) => void slack.updated.push(m.text),
      },
    }
    message(handler: typeof slack.onMessage) {
      slack.onMessage = handler
    }
    action() {}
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
  slack.updated.length = 0
  const db = openDb(join(dir, `s${n++}.db`))
  const owners = new Owners(db)
  owners.claim('slack', owners.mintCode('slack'), 'U1')
  const outside: (string | undefined)[] = []
  const s = createSlackBridge({
    botToken: 'xoxb-fake',
    appToken: 'xapp-fake',
    owners,
    queue: new ApprovalQueue(db, {}),
    personas: () => [{ id: 'chief' } as any],
    onMessage: async (_p, _chat, _text, _reply, from) => void outside.push(from.outside),
    onCommand: async () => {},
    logDropped: () => {},
  })
  return { s, outside }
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
})
