import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApprovalQueue, defaultPolicy, openDb } from '@agentda/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Msg, ollamaAdapter, ollamaModels, ollamaToolModels, OpenAICompatClient } from '../src/index'
import { OllamaClient } from '../src/ollama'

// LIVE, but free: a local Ollama model with real MCP tools. This is the only
// provider in the API family that can be verified end to end without anyone's
// billing details, so it carries the proof that the loop — and its in-process
// gate — actually work against a real tool-calling model.
//
// OLLAMA_URL names the server, with or without the /v1 it used to carry.
const server = (process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/(v1\/?)?$/, '')
const model = process.env.OLLAMA_MODEL ?? 'llama3.1:8b'
const live = process.env.AGENTDA_LIVE === '1' && !!(await ollamaModels(server))

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const tsx = join(repoRoot, 'node_modules/tsx/dist/cli.mjs')
// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentda-ollama-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function setup(answer: 'allow' | 'deny') {
  const botDir = join(root, `bot-${Math.random().toString(36).slice(2)}`)
  mkdirSync(join(botDir, 'memory'), { recursive: true })
  const db = openDb(join(botDir, 'state.db'))
  const queue = new ApprovalQueue(db, {
    timeoutMs: 10_000,
    ask: (req) => {
      setTimeout(() => queue.settle(req.id, { decision: answer, source: 'human-tap' }), 20)
    },
  })
  const policy = { ...defaultPolicy(), grants: ['mcp__agentda__*'] }
  const mcpConfig = join(botDir, 'mcp.json')
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        agentda: {
          command: process.execPath,
          args: [tsx, join(repoRoot, 'packages/mcp-agentda/src/index.ts')],
          env: { AGENTDA_BOT_DIR: botDir, AGENTDA_SCOPE: botDir },
        },
      },
    }),
  )
  // The gate the runner would supply: same queue, same policy, same audit log
  // as the CLI providers — the whole point of the shared design.
  const gate = async (tool: string, input: unknown) => {
    const r = await queue.request({ bot: 'ollamabot', tool, input }, policy)
    return { decision: r.decision, reason: r.reason }
  }
  const audit = () => db.prepare('SELECT tool, decision, source FROM audit_log').all() as any[]
  return { botDir, mcpConfig, gate, audit, db }
}

const adapter = () => ollamaAdapter({ baseUrl: server, model })

describe.runIf(live)('agent loop against a real local model (Ollama)', () => {
  it('holds a conversation', async () => {
    const s = setup('allow')
    let text = ''
    for await (const ev of adapter().startTurn('Reply with exactly the word: pineapple')) {
      if (ev.type === 'text') text += ev.text
    }
    expect(text.toLowerCase()).toContain('pineapple')
  }, 180_000)

  it('lists the models the server has pulled, the one under test among them', async () => {
    expect(await ollamaModels(server)).toContain(model)
  })

  it('names the model under test among the pulled models the server says can call tools', async () => {
    const pulled = (await ollamaModels(server))!
    const tools = await ollamaToolModels(pulled, server)
    expect(tools).toContain(model)
    expect(pulled).toEqual(expect.arrayContaining(tools!))
  })

  it('streams the reply in pieces as the model writes it', async () => {
    const pieces: string[] = []
    let whole: string | undefined
    for await (const ev of adapter().startTurn('Count from 1 to 10, separated by commas.')) {
      if (ev.type === 'text') pieces.push(ev.text)
      if (ev.type === 'result') whole = ev.resultText
    }
    // More than one piece is what makes this a stream: a reply handed over
    // whole at the end would pass every other check here.
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.join('')).toBe(whole)
    expect(whole).toMatch(/1\D+2\D+3[^]*10/)
  }, 180_000)

  it('ends a reply that runs into the cap by saying it was cut off', async () => {
    // A low cap stands in for the real one, which takes llama3.1:8b about 107 s
    // to reach on an M4 Pro.
    const events: any[] = []
    for await (const ev of ollamaAdapter({ baseUrl: server, model, numPredict: 40 }).startTurn('Count upward from 1 and never stop. Write only the numbers, separated by commas.')) {
      events.push(ev)
    }
    expect(events.filter((e) => e.type === 'warning')).toEqual([{ type: 'warning', message: "the reply was cut off because it hit the model's length limit" }])
    expect(events.at(-1).type).toBe('result')
    // 40 tokens of counting, where the 4,096 of the real cap ran to 9,084
    // characters: so the server held to the cap this request sent.
    expect(events.filter((e) => e.type === 'text').map((e) => e.text).join('').length).toBeLessThan(400)
  }, 180_000)

  // Retried, and the reason matters: what is under test is that an approved
  // tool call really executes and really lands in the audit log. Whether an 8B
  // model decides to reach for the tool at all on a given sample is a
  // precondition, not the thing being checked — and it declines often enough to
  // fail this outright roughly one run in three.
  it('runs an approved MCP tool for real, and audits it', { retry: 3, timeout: 300_000 }, async () => {
    const s = setup('allow')
    const seen: string[] = []
    for await (const ev of adapter().startTurn(
      'Use the mcp__agentda__memory_write tool to save a file named fact.md whose content is exactly: sky is teal. Then reply DONE.',
      { mcpConfig: s.mcpConfig, gate: s.gate },
    )) {
      if (ev.type === 'tool_call') seen.push(ev.name)
    }
    expect(seen).toContain('mcp__agentda__memory_write')
    expect(readFileSync(join(s.botDir, 'memory', 'fact.md'), 'utf8')).toMatch(/teal/i)
    expect(s.audit().some((a) => a.tool === 'mcp__agentda__memory_write' && a.decision === 'allow')).toBe(true)
  })

  it('a denied tool never touches the disk', { retry: 3, timeout: 300_000 }, async () => {
    const s = setup('deny')
    for await (const ev of adapter().startTurn(
      'Use the mcp__agentda__memory_write tool to save a file named nope.md containing hi. Then reply DONE.',
      { mcpConfig: s.mcpConfig, gate: s.gate },
    )) {
      void ev
    }
    expect(existsSync(join(s.botDir, 'memory', 'nope.md'))).toBe(false)
    // A vacuous pass would be worthless: require the gate actually ran.
    expect(s.audit().length).toBeGreaterThan(0)
    expect(s.audit().every((a) => a.decision === 'deny')).toBe(true)
  })

  // Retried for the same reason as above: about one sample in five the model
  // talks about the tool instead of quoting what it said.
  it('streams a whole tool round trip: the call, its failed result going back, and an answer built on it', { retry: 3, timeout: 300_000 }, async () => {
    const mcpConfig = join(root, 'fixture-mcp.json')
    writeFileSync(
      mcpConfig,
      JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [tsx, join(repoRoot, 'packages/provider-api/test/tool-server.ts')] } } }),
    )
    const events: any[] = []
    for await (const ev of adapter().startTurn(
      'Call the mcp__fixture__fails tool with no arguments. Then quote, word for word, the error message it gives back.',
      { mcpConfig, gate: async () => ({ decision: 'allow' as const }) },
    )) {
      events.push(ev)
    }
    expect(events).toContainEqual({ type: 'tool_result', name: 'mcp__fixture__fails', ok: false })
    // Only the result says this, so the model read it.
    const answer = events.filter((e) => e.type === 'text')
    expect(answer.map((e) => e.text).join('')).toMatch(/no such file/i)
    expect(answer.length).toBeGreaterThan(1)
  })

  it('keeps the start of a prompt longer than 4,096 tokens, which the /v1 route cuts off', { timeout: 300_000 }, async () => {
    // A code word, then about 6,000 tokens of filler, then the question: only
    // a model that still has the first line can answer.
    const word = 'kestrel-4821'
    const things = ['The river', 'A lantern', 'The old mill', 'A quiet harbour', 'The orchard', 'A narrow bridge', 'The garden wall', 'A copper kettle']
    const doing = ['leans toward', 'waits beside', 'looks over', 'drifts past', 'stands near', 'hums beneath']
    const places = ['the grey hills', 'a field of barley', 'the evening market', 'a row of birches', 'the sleeping town', 'a patch of clover', 'the stone chapel']
    const filler = Array.from({ length: 600 }, (_, i) => `${things[i % 8]} ${doing[(i * 5) % 6]} ${places[(i * 3) % 7]}.`).join(' ')
    const ask: Msg[] = [
      {
        role: 'user',
        content: `The code word is ${word}. Remember it.\n\n${filler}\n\nWhat is the code word given at the very start of this message? Answer with the code word only.`,
      },
    ]
    // Through /v1 the server picks the context, 4,096 tokens below 24 GiB of
    // VRAM, and Ollama 0.33.2 cuts a prompt that does not fit down to its last
    // 2,050 tokens. Unless that happens, the second half proves nothing.
    const cut = await new OpenAICompatClient('ollama', { baseUrl: `${server}/v1`, model }).chat(ask, [])
    expect(cut.text.toLowerCase(), 'the server gave /v1 room for the whole prompt').not.toContain(word)

    const whole = await new OllamaClient({ baseUrl: server, model }).chat(ask, [])
    expect(whole.text.toLowerCase()).toContain(word)
  })
})
