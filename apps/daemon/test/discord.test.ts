import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, OUTSIDE, openDb, Owners } from '@agentda/core'
import { ChannelType, Events, MessageReferenceType } from 'discord.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDiscordBridge } from '../src/discord'

// SYNTHETIC: made-up people, messages, button presses and channel, handed
// straight to the bridge's listeners and transport. Nothing logs in, so
// nothing reaches Discord.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-dc-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let n = 0
function harness() {
  const db = openDb(join(dir, `dc${n++}.db`))
  const owners = new Owners(db)
  owners.claim('discord', owners.mintCode('discord'), 'U1')
  const queue = new ApprovalQueue(db, {})
  const outside: (string | undefined)[] = []
  const d = createDiscordBridge({
    token: 'fake-token-for-tests',
    owners,
    queue,
    personas: () => [{ id: 'chief' } as any],
    onMessage: async (_p, _chat, _text, _reply, from) => void outside.push(from.outside),
    onCommand: async () => {},
    logDropped: () => {},
  })
  // A channel that keeps what is posted and edited in it.
  const sent: string[] = []
  const edited: string[] = []
  const channel = {
    isTextBased: () => true,
    send: async (body: { content: string }) => {
      sent.push(body.content)
      return { id: `m${sent.length}` }
    },
    messages: { fetch: async () => ({ edit: async (body: { content: string }) => void edited.push(body.content) }) },
  }
  d.client.channels.fetch = (async () => channel) as any
  return { d, owners, queue, outside, sent, edited }
}

describe('discord bridge', () => {
  it('takes a forward for someone else’s words, even from the owner, and a reply for the owner’s own', async () => {
    const { d, outside } = harness()
    const [listener] = d.client.listeners(Events.MessageCreate)
    for (const reference of [{ type: MessageReferenceType.Forward }, { type: MessageReferenceType.Default }, undefined]) {
      await listener({ author: { id: 'U1', bot: false }, content: 'look at this', channelId: 'D1', channel: { type: ChannelType.DM }, reference })
    }
    expect(outside).toEqual([OUTSIDE.forwarded, undefined, undefined])
    await d.client.destroy()
  })

  it('sends a reply over the limit as several messages, broken at lines, and cuts an edit with a mark', async () => {
    const { d, sent, edited } = harness()
    const report = Array.from({ length: 120 }, (_, i) => `Line ${i + 1} of the weekly report.`).join('\n')
    expect(await d.send('C1', report)).toEqual({ chat: 'C1', messageId: 'm1' })
    expect(sent.length).toBe(2)
    expect(sent.join('')).toBe(report)
    expect(sent[0].length).toBeLessThanOrEqual(1900)
    expect(sent[0].endsWith('\n')).toBe(true)

    const list = d.checklist('C1', 'chief is working on it…')
    list.add('mcp__files__read')
    await new Promise((r) => setImmediate(r))
    for (let i = 0; i < 120; i++) list.add(`mcp__files__read_${i}`)
    await list.finish()
    expect(sent.length).toBe(3)
    expect(edited.at(-1)!.length).toBeLessThanOrEqual(1900)
    expect(edited.at(-1)).toMatch(/^chief is working on it…\n· mcp__files__read\n[^]*\n… \(cut short\)$/)
    await d.client.destroy()
  })

  it('leaves a card as it was when someone who may not approve presses it, and tells only them why', async () => {
    const { d, owners, queue } = harness()
    owners.claim('discord', owners.invite('discord', 'member'), 'U3')
    void queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: {} }, { mode: 'ask', grants: ['*'], autoApprove: [], alwaysAsk: [] })
    await new Promise((r) => setImmediate(r))
    const [listener] = d.client.listeners(Events.InteractionCreate)
    const notes: string[] = []
    const cards: string[] = []
    const press = (user: string) =>
      listener({
        isButton: () => true,
        deferUpdate: async () => {},
        user: { id: user },
        customId: `ok:${queue.open()[0].id}`,
        followUp: async (m: { content: string; ephemeral: boolean }) => void notes.push(`${m.ephemeral ? 'to them alone' : 'to everyone'}: ${m.content}`),
        message: { content: 'approval card', edit: async (m: { content: string }) => void cards.push(m.content) },
      })
    await press('U9')
    await press('U3')
    expect(cards).toEqual([])
    expect(notes).toEqual(['to them alone: Not your bot.', 'to them alone: You can talk to these bots, but you cannot approve their actions.'])
    expect(queue.pendingCount()).toBe(1)
    await press('U1')
    expect(cards).toEqual(['approval card\n\n✓ approved'])
    await d.client.destroy()
  })

  it('cuts a long card where its note says, inside the 2,000 characters a message takes', async () => {
    const { d, queue, sent } = harness()
    void queue.request({ bot: 'chief', chat: 'C1', tool: 'Write', input: { content: 'x'.repeat(2000) } }, { mode: 'ask', grants: ['*'], autoApprove: [], alwaysAsk: [] })
    await new Promise((r) => setImmediate(r))
    await d.ask(queue.open()[0], 'C1')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatch(/\n\n… cut short here: \d+ more characters\. Open the desktop app to read the whole thing before approving\.$/)
    expect(sent[0].length).toBeLessThanOrEqual(2000)
    queue.denyAll()
    await d.client.destroy()
  })
})
