import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { ModelClient, ModelReply } from '../src/clients'
import { ApiAdapter } from '../src/loop'
import { openai, OpenAIResponsesClient } from '../src/openai'

// LIVE, and billed to the key it runs with: OpenAI's Responses API itself,
// where openai.test.ts has only a mock built from the docs. This shows that a
// real reply has the shapes that test assumes, that OpenAI takes the system
// prompt as the first developer message and an earlier reply with its phase,
// and that a tool turn can go back as it came: with nothing stored, its
// reasoning items carry their encrypted content unasked, and OpenAI takes them
// back with the results. It lists models and asks for replies; nothing in the
// account is created or changed.
//
// Opt-in: AGENTDA_LIVE=1 with OPENAI_API_KEY (test:live loads .env.local):
//   AGENTDA_LIVE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm test:live packages/provider-api/test/openai-live.test.ts
// It has never run: the machine it was written on has no OpenAI key. It lists
// models twice, once with a made-up key, and sends four or five short
// requests to the default model. What that costs is a guess, not measured:
// a few cents.
const live = process.env.AGENTDA_LIVE === '1' && !!process.env.OPENAI_API_KEY
const apiKey = process.env.OPENAI_API_KEY ?? ''
const model = openai.defaultModel

// Keeps every reply the loop gets, so a test can see what went back to OpenAI
// on each step and not only what the turn ended with.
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

// Nothing is stored, so a reasoning item without its encrypted content is one
// OpenAI cannot find when it goes back, and the next step is refused.
const sealed = (raw: unknown) =>
  (raw as { type: string; encrypted_content?: string }[]).filter((i) => i.type === 'reasoning').every((i) => !!i.encrypted_content)

describe.runIf(live)('the OpenAI Responses API, live', () => {
  it('checks a key: the default model is listed first, and a made-up key is refused as auth', async () => {
    const ids = await openai.verify({ apiKey })
    expect(ids[0]).toBe(model)

    // The error carries OpenAI's own words, so this checks that they do not
    // carry the key.
    const fake = 'sk-proj-not-a-real-key-0000000000000000'
    const err = await openai.verify({ apiKey: fake }).catch((e) => e)
    expect(err).toMatchObject({ status: 401, kind: 'auth' })
    expect(inspect(err, { depth: 9 })).not.toContain(fake)
  }, 30_000)

  it('answers a short chat whole, taking the system prompt and an earlier reply in the shapes the client sends', async () => {
    // Only the system prompt names the word, so an answer with it shows the
    // first developer message reached the model.
    const reply = await new OpenAIResponsesClient({ apiKey, model }).chat(
      [
        { role: 'system', content: 'The code word is pineapple.' },
        { role: 'user', content: 'Hello.' },
        { role: 'assistant', content: 'Hello! How can I help?' },
        { role: 'user', content: 'Reply with exactly the code word.' },
      ],
      [],
    )
    expect(reply.text.toLowerCase()).toContain('pineapple')
    expect(reply.toolCalls).toEqual([])
    expect(reply.stop).toBe('end')
  }, 120_000)

  it('streams a reply in pieces that add up to the whole', async () => {
    const pieces: string[] = []
    const reply = await new OpenAIResponsesClient({ apiKey, model }).chat([{ role: 'user', content: 'Count from 1 to 30, separated by commas.' }], [], {
      onText: (d) => pieces.push(d),
    })
    // More than one piece is what makes this a stream: a reply handed over
    // whole at the end would pass every other check here.
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.join('')).toBe(reply.text)
    expect(reply.text).toMatch(/1\D+2\D+3[^]*30/)
    expect(reply.stop).toBe('end')
  }, 120_000)

  it('takes a tool turn back as it came, reasoning and all, through the agent loop and real MCP tools', async () => {
    const repo = fileURLToPath(new URL('../../..', import.meta.url))
    // Made here and not at the top: a file whose tests are all skipped runs
    // no afterAll, and would leave the folder behind on every run.
    const dir = mkdtempSync(join(tmpdir(), 'agentda-openai-live-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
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
    const { replies, client } = recording(new OpenAIResponsesClient({ apiKey, model }))
    const events: any[] = []
    for await (const e of new ApiAdapter(client, 'openai-api').startTurn(
      'Call the tools mcp__fixture__works and mcp__fixture__fails once each. Then quote, word for word, what each of them returned.',
      { mcpConfig, gate: async () => ({ decision: 'allow' }) },
    )) {
      events.push(e)
    }

    const results = Object.fromEntries(events.filter((e) => e.type === 'tool_result').map((e) => [e.name, e.ok]))
    expect(results).toEqual({ mcp__fixture__works: true, mcp__fixture__fails: false })
    // The loop streams, so these are the items the stream carried. Without a
    // reasoning item among them, nothing here would show that encrypted
    // content comes back unasked; and had OpenAI refused the items sent back,
    // the loop would have thrown with its words.
    expect(replies[0].stop).toBe('tools')
    expect(replies[0].raw).toContainEqual(expect.objectContaining({ type: 'reasoning' }))
    expect(replies.every((r) => sealed(r.raw))).toBe(true)
    expect(replies.at(-1)!.stop).toBe('end')
    // Only the failed result says this, so the model read it.
    expect(events.at(-1)).toMatchObject({ type: 'result', resultText: expect.stringMatching(/no such file/i) })
    expect(events.filter((e) => e.type === 'warning')).toEqual([])
  }, 300_000)
})
