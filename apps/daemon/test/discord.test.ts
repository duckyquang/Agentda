import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalQueue, OUTSIDE, openDb, Owners } from '@agentda/core'
import { ChannelType, Events, MessageReferenceType } from 'discord.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDiscordBridge } from '../src/discord'

// SYNTHETIC: a made-up owner and messages, handed straight to the bridge's
// listener. Nothing logs in, so nothing reaches Discord.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-dc-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('discord bridge', () => {
  it('takes a forward for someone else’s words, even from the owner, and a reply for the owner’s own', async () => {
    const db = openDb(join(dir, 'dc.db'))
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
    const [listener] = d.client.listeners(Events.MessageCreate)
    for (const reference of [{ type: MessageReferenceType.Forward }, { type: MessageReferenceType.Default }, undefined]) {
      await listener({ author: { id: 'U1', bot: false }, content: 'look at this', channelId: 'D1', channel: { type: ChannelType.DM }, reference })
    }
    expect(outside).toEqual([OUTSIDE.forwarded, undefined, undefined])
    await d.client.destroy()
  })
})
