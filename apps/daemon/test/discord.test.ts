import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, OUTSIDE, openDb, Owners } from '@agentda/core'
import { ChannelType, Events, MessageReferenceType } from 'discord.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDiscordBridge } from '../src/discord'

// SYNTHETIC: a made-up owner, messages and channel, handed straight to the
// bridge's listener and transport. Nothing logs in, so nothing reaches Discord.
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
  const outside: (string | undefined)[] = []
  const d = createDiscordBridge({
    token: 'fake-token-for-tests',
    owners,
    queue: new ApprovalQueue(db, {}),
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
  return { d, outside, sent, edited }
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
})
