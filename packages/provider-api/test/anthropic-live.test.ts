import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { anthropic, AnthropicClient } from '../src/anthropic'
import type { ModelClient, ModelReply } from '../src/clients'
import { ApiAdapter } from '../src/loop'

// LIVE, and billed to the key it runs with: Anthropic's Messages API itself,
// where anthropic.test.ts has only a mock built from the docs. This shows that
// a real reply has the shapes that test assumes, and that the API takes back
// what the client sends on the next step of a tool turn: the turn as it came,
// thinking blocks and signatures included, and every result in one user
// message, under a system prompt and tools that carry cache marks. It lists
// models and asks for replies; nothing in the account is created or changed.
//
// Opt-in: AGENTDA_LIVE=1 with ANTHROPIC_API_KEY (test:live loads .env.local):
//   AGENTDA_LIVE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm test:live packages/provider-api/test/anthropic-live.test.ts
// It has never run: the machine it was written on has no Anthropic key. It
// lists models twice, once with a made-up key, and sends four to six short
// requests to the default model. What that costs is a guess, not measured:
// a few cents.
const live = process.env.AGENTDA_LIVE === '1' && !!process.env.ANTHROPIC_API_KEY
const apiKey = process.env.ANTHROPIC_API_KEY ?? ''
const model = anthropic.defaultModel

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-anthropic-live-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// Keeps every reply the loop gets, so a test can tell what the model did on
// each step and not only what the turn ended with.
const recording = (client: ModelClient) => {
  const replies: ModelReply[] = []
  const wrapped: ModelClient = {
    name: client.name,
    chat: async (...args) => {
      const reply = await client.chat(...args)
      replies.push(reply)
      return reply
    },
  }
  return { replies, client: wrapped }
}

// Every thinking block has to go back with its signature, so one without
// would break the next step of a tool turn.
const signed = (raw: unknown) =>
  (raw as { type: string; signature?: string }[]).filter((b) => b.type === 'thinking').every((b) => !!b.signature)

describe.runIf(live)('the Anthropic Messages API, live', () => {
  it('checks a key: the default model is listed first, and a made-up key is refused as auth', async () => {
    const ids = await anthropic.verify({ apiKey })
    expect(ids[0]).toBe(model)
    expect(ids.every((id) => id.startsWith('claude-'))).toBe(true)

    await expect(anthropic.verify({ apiKey: 'sk-ant-api03-not-a-real-key' })).rejects.toMatchObject({ status: 401, kind: 'auth' })
  }, 30_000)

  it('answers a short chat whole, and says it finished', async () => {
    const reply = await new AnthropicClient({ apiKey, model }).chat([{ role: 'user', content: 'Reply with exactly the word: pineapple' }], [])
    expect(reply.text.toLowerCase()).toContain('pineapple')
    expect(reply.toolCalls).toEqual([])
    expect(reply.stop).toBe('end')
    expect(signed(reply.raw)).toBe(true)
  }, 120_000)

  it('streams a reply in pieces that add up to the whole', async () => {
    const pieces: string[] = []
    const reply = await new AnthropicClient({ apiKey, model }).chat([{ role: 'user', content: 'Count from 1 to 30, separated by commas.' }], [], {
      onText: (d) => pieces.push(d),
    })
    // More than one piece is what makes this a stream: a reply handed over
    // whole at the end would pass every other check here.
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.join('')).toBe(reply.text)
    expect(reply.text).toMatch(/1\D+2\D+3[^]*30/)
    expect(reply.stop).toBe('end')
    expect(signed(reply.raw)).toBe(true)
  }, 120_000)

  it('takes a tool turn back with its thinking and every result, through the agent loop and real MCP tools', async () => {
    const repo = fileURLToPath(new URL('../../..', import.meta.url))
    const mcpConfig = join(dir, 'mcp.json')
    writeFileSync(
      mcpConfig,
      JSON.stringify({
        mcpServers: {
          fixture: {
            command: process.execPath,
            args: [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'packages/provider-api/test/tool-server.ts')],
          },
        },
      }),
    )
    // So that the system block, with its cache mark, meets the real API too.
    const systemPromptFile = join(dir, 'system.md')
    writeFileSync(systemPromptFile, 'You are checking that some tools work. Keep every reply short.')
    const { replies, client } = recording(new AnthropicClient({ apiKey, model }))
    const events: any[] = []
    for await (const e of new ApiAdapter(client, 'anthropic-api').startTurn(
      'Call each of the tools mcp__fixture__works, mcp__fixture__fails and mcp__fixture__throws once. Then say in one short sentence which of them succeeded.',
      { mcpConfig, systemPromptFile, gate: async () => ({ decision: 'allow' }) },
    )) {
      events.push(e)
    }

    const results = Object.fromEntries(events.filter((e) => e.type === 'tool_result').map((e) => [e.name, e.ok]))
    expect(results).toEqual({ mcp__fixture__works: true, mcp__fixture__fails: false, mcp__fixture__throws: false })
    // A step that called tools, and a last one that the API accepted after
    // them and that simply finished: had it refused the turn sent back, the
    // loop would have thrown with Anthropic's words.
    expect(replies[0].stop).toBe('tools')
    expect(replies.at(-1)!.stop).toBe('end')
    expect(replies.every((r) => signed(r.raw))).toBe(true)
    expect(events.filter((e) => e.type === 'warning')).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'result' })
  }, 300_000)
})
