import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Msg } from '../src/clients'
import { gemini, GeminiClient } from '../src/gemini'
import { ApiAdapter } from '../src/loop'

// LIVE against Google's Gemini API, billed to the key it runs with, so every
// call here is short and changes nothing: one model list, two small chats, one
// tool round trip against the local fixture server, and two requests with a
// made-up key. Run it with GEMINI_API_KEY in .env.local or the environment:
//
//   AGENTDA_LIVE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm test:live packages/provider-api/test/gemini-live.test.ts
//
// It has never run. The machine it was written on (2026-12-09) has no Gemini
// key, so nothing here has been checked against the real service, and what
// gemini.test.ts proves is only that the client matches the docs.
const key = process.env.GEMINI_API_KEY ?? ''
const live = process.env.AGENTDA_LIVE === '1' && !!key

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const client = () => new GeminiClient({ apiKey: key, model: gemini.defaultModel })
const ask = (content: string): Msg[] => [{ role: 'user', content }]

describe.runIf(live)('Gemini, live', () => {
  it('lists the models this key can chat with, the default first', async () => {
    const ids = await gemini.verify({ apiKey: key })
    expect(ids[0]).toBe(gemini.defaultModel)
    expect(ids.every((id) => id.startsWith('gemini-'))).toBe(true)
  }, 30_000)

  it('answers a short chat whole when nobody is listening for text', async () => {
    const r = await client().chat(ask('Reply with exactly the word: pineapple'), [])
    expect(r.text.toLowerCase()).toContain('pineapple')
    expect(r.toolCalls).toEqual([])
    expect(r.stop).toBe('end')
    expect(r.raw).toMatchObject({ role: 'model', parts: expect.any(Array) })
  }, 60_000)

  it('streams a reply in pieces as the model writes it', async () => {
    const deltas: string[] = []
    const r = await client().chat(ask('Count from 1 to 100, separated by commas, with nothing else.'), [], { onText: (d) => deltas.push(d) })
    // More than one piece is what makes this a stream: a reply handed over
    // whole at the end would pass every other check here.
    expect(deltas.length).toBeGreaterThan(1)
    expect(deltas.join('')).toBe(r.text)
    expect(r.text).toMatch(/1\D+2\D+3[^]*100/)
    expect(r.stop).toBe('end')
  }, 60_000)

  // Retried because whether the model reaches for both tools on a given
  // sample is not what is under test. What is: Gemini takes back the turn it
  // wrote, signatures and ids included, and the results that answer it, one
  // of them an error, without refusing the next request.
  it('runs a tool round trip through the loop, with a call that works and one that fails', { retry: 2, timeout: 180_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentda-gemini-live-'))
    const mcpConfig = join(dir, 'mcp.json')
    const fixture = { command: process.execPath, args: [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'packages/provider-api/test/tool-server.ts')] }
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { fixture } }))
    try {
      const events: any[] = []
      for await (const ev of new ApiAdapter(client(), 'gemini-api').startTurn(
        'Call the mcp__fixture__works tool and the mcp__fixture__fails tool, both with no arguments. Then quote, word for word, what each one returned.',
        { mcpConfig, gate: async () => ({ decision: 'allow' as const }) },
      )) {
        events.push(ev)
      }
      expect(events).toContainEqual({ type: 'tool_result', name: 'mcp__fixture__works', ok: true })
      expect(events).toContainEqual({ type: 'tool_result', name: 'mcp__fixture__fails', ok: false })
      // Only the results say these, so the model read them.
      const answer = events.find((e) => e.type === 'result')?.resultText ?? ''
      expect(answer).toMatch(/done/i)
      expect(answer).toMatch(/no such file/i)
      expect(events.some((e) => e.type === 'warning')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads a made-up key as refused, in a chat and in a key check, and never repeats it', async () => {
    const fake = 'AIzaSy-made-up-for-a-test-0000000000000'
    const chat = await new GeminiClient({ apiKey: fake, model: gemini.defaultModel }).chat(ask('hello'), []).catch((e) => e)
    expect(chat).toMatchObject({ status: 400, kind: 'auth' })
    expect(inspect(chat, { depth: 9 })).not.toContain(fake)

    const check = await gemini.verify({ apiKey: fake }).catch((e) => e)
    expect(check).toMatchObject({ status: 400, kind: 'auth' })
    expect(inspect(check, { depth: 9 })).not.toContain(fake)
  }, 30_000)
})
