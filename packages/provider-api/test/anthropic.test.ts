import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { anthropic, AnthropicClient } from '../src/anthropic'
import type { Msg, ToolSpec } from '../src/clients'
import { ApiAdapter } from '../src/loop'
import { MockApi } from './mock'

// AnthropicClient against a local mock (./mock.ts): what is checked is the
// request it builds and how it reads a reply. No request reaches Anthropic,
// as there is no key on this machine to send one with. Every reply below is
// hand-written (synthetic, not a recording) to the shapes these pages give,
// read on 2026-12-09:
//   https://platform.claude.com/docs/en/api/messages/create
//   https://platform.claude.com/docs/en/build-with-claude/streaming
//   https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons
//   https://platform.claude.com/docs/en/build-with-claude/thinking
//   https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use
//   https://platform.claude.com/docs/en/build-with-claude/prompt-caching
//   https://platform.claude.com/docs/en/api/errors
//   https://platform.claude.com/docs/en/api/rate-limits
//   https://platform.claude.com/docs/en/api/models/list
// Whether Anthropic really answers in these shapes is for
// anthropic-live.test.ts to show, and it has not been run.

// A thinking block's signature, cut short as the streaming page prints it.
const SIG = 'EqQBCgIYAhIM1gbcDa9GJwZA2b3hGgxBdjrkzLoky3dl1pkiMOYds'

// Hand-written events: one block's start, deltas and stop, and a whole
// stream around blocks, with an event name on each as Anthropic sends it.
type Event = { type: string; [key: string]: unknown }
const block = (index: number, content_block: object, ...deltas: object[]): Event[] => [
  { type: 'content_block_start', index, content_block },
  ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
  { type: 'content_block_stop', index },
]
const json = (partial_json: string) => ({ type: 'input_json_delta', partial_json })
const sse = (...events: Event[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
const start = {
  type: 'message_start',
  message: { id: 'msg_01', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 25, output_tokens: 1 } },
}
const streamOf = (stop_reason: string, ...blocks: Event[][]) =>
  sse(start, ...blocks.flat(), { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 15 } }, { type: 'message_stop' })

// One step of a tool-use turn, whole and streamed: thinking, a sentence, a
// call whose input comes in pieces and a call that takes none.
const blocks = [
  { type: 'thinking', thinking: 'Weather first, then the calendar.', signature: SIG },
  { type: 'text', text: 'Checking both for the café.' },
  { type: 'tool_use', id: 'toolu_01A', name: 'get_weather', input: { city: 'Paris' } },
  { type: 'tool_use', id: 'toolu_01B', name: 'list_events', input: {} },
]
const whole = { id: 'msg_01', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: blocks, stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 472, output_tokens: 89 } }
const pieces = streamOf(
  'tool_use',
  block(
    0,
    { type: 'thinking', thinking: '', signature: '' },
    { type: 'thinking_delta', thinking: 'Weather first, ' },
    { type: 'thinking_delta', thinking: 'then the calendar.' },
    { type: 'signature_delta', signature: SIG },
  ),
  block(1, { type: 'text', text: '' }, { type: 'text_delta', text: 'Checking both ' }, { type: 'text_delta', text: 'for the café.' }),
  [{ type: 'ping' }],
  block(2, { type: 'tool_use', id: 'toolu_01A', name: 'get_weather', input: {} }, json(''), json('{"ci'), json('ty": "Paris"}')),
  block(3, { type: 'tool_use', id: 'toolu_01B', name: 'list_events', input: {} }, json('')),
)
const assembled = {
  text: 'Checking both for the café.',
  toolCalls: [
    { id: 'toolu_01A', name: 'get_weather', input: { city: 'Paris' } },
    { id: 'toolu_01B', name: 'list_events', input: {} },
  ],
  stop: 'tools',
  raw: blocks,
}

// What the errors page says Anthropic answers a refused request with.
const refusal = (type: string, message: string) => ({ type: 'error', error: { type, message }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' })

const api = new MockApi()
let base = ''
beforeAll(async () => {
  base = await api.listen()
})
afterAll(() => api.close())

const client = (opts: { apiKey?: string; maxTokens?: number } = {}) =>
  new AnthropicClient({ apiKey: 'sk-ant-test', model: 'built-with', baseUrl: base, ...opts })
const hello: Msg[] = [{ role: 'user', content: 'hello' }]
const tools: ToolSpec[] = [
  { name: 'get_weather', description: 'Weather for a city', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  { name: 'list_events', description: 'Today’s calendar', schema: { type: 'object', properties: {} } },
]

describe('the request AnthropicClient builds', () => {
  it('sends a plain chat with the key, the current API version and nothing else of ours', async () => {
    api.reply(200, whole)
    await client().chat(hello, [])
    expect(api.last).toMatchObject({ method: 'POST', path: '/messages' })
    expect(api.last.headers).toMatchObject({ 'x-api-key': 'sk-ant-test', 'anthropic-version': '2026-10-21', 'content-type': 'application/json' })
    // No temperature, top_p or top_k: under 2026-10-21 any of them is a 400.
    expect(api.last.body).toEqual({ model: 'built-with', max_tokens: 16000, messages: [{ role: 'user', content: 'hello' }] })
  })

  it('sends the tools and the system prompt each ending in a cache mark, so later steps read them from the cache', async () => {
    api.reply(200, whole)
    await client().chat([{ role: 'system', content: 'Be brief.' }, ...hello], tools)
    expect(api.last.body).toEqual({
      model: 'built-with',
      max_tokens: 16000,
      system: [{ type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'hello' }],
      tools: [
        { name: 'get_weather', description: 'Weather for a city', input_schema: tools[0].schema },
        { name: 'list_events', description: 'Today’s calendar', input_schema: tools[1].schema, cache_control: { type: 'ephemeral' } },
      ],
    })
  })

  it('sends a step’s turn back exactly as it came, thinking and signature included, and all its results in one user message', async () => {
    const messages: Msg[] = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'What is on today, and will it rain?' },
      { role: 'assistant', content: 'Checking both for the café.', toolCalls: assembled.toolCalls, raw: blocks },
      { role: 'tool', id: 'toolu_01A', name: 'get_weather', content: '18C, clear', isError: false },
      { role: 'tool', id: 'toolu_01B', name: 'list_events', content: 'calendar not connected', isError: true },
    ]
    api.reply(200, whole)
    await client().chat(messages, tools)
    expect(api.last.body.messages).toEqual([
      { role: 'user', content: 'What is on today, and will it rain?' },
      { role: 'assistant', content: blocks },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01A', content: '18C, clear' },
          { type: 'tool_result', tool_use_id: 'toolu_01B', content: 'calendar not connected', is_error: true },
        ],
      },
    ])
  })

  it('rebuilds a turn that came without its own form from its text and calls, and keeps earlier turns as text', async () => {
    const messages: Msg[] = [
      { role: 'user', content: 'Will it rain?' },
      { role: 'assistant', content: 'Not today.' },
      { role: 'user', content: 'And in Rome?' },
      { role: 'assistant', content: 'Checking.', toolCalls: [{ id: 'toolu_01C', name: 'get_weather', input: { city: 'Rome' } }] },
      { role: 'tool', id: 'toolu_01C', name: 'get_weather', content: '21C, clear' },
    ]
    api.reply(200, whole)
    await client().chat(messages, tools)
    expect(api.last.body.messages).toEqual([
      { role: 'user', content: 'Will it rain?' },
      { role: 'assistant', content: 'Not today.' },
      { role: 'user', content: 'And in Rome?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'toolu_01C', name: 'get_weather', input: { city: 'Rome' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01C', content: '21C, clear' }] },
    ])
  })

  it('asks for a stream only when someone is listening for text, and leaves a stream room to think', async () => {
    api.stream([pieces])
    await client().chat(hello, [], { onText: () => {} })
    expect(api.last.body).toEqual({ model: 'built-with', max_tokens: 64000, messages: [{ role: 'user', content: 'hello' }], stream: true })
  })

  it('caps the reply at the size it was built with, streamed or not', async () => {
    api.reply(200, whole)
    await client({ maxTokens: 2048 }).chat(hello, [])
    expect(api.last.body.max_tokens).toBe(2048)
    api.stream([pieces])
    await client({ maxTokens: 2048 }).chat(hello, [], { onText: () => {} })
    expect(api.last.body.max_tokens).toBe(2048)
  })

  it('asks for the model named for this one call instead of the one it was built with', async () => {
    api.reply(200, whole)
    await client().chat(hello, [], { model: 'just-this-once' })
    expect(api.last.body.model).toBe('just-this-once')
  })
})

describe('reading a whole reply', () => {
  it('reads the text and the calls, and keeps every block as it came for the next step', async () => {
    api.reply(200, whole)
    expect(await client().chat(hello, tools)).toEqual(assembled)
  })

  it('says why the model stopped, for every reason the docs list, in our words', async () => {
    const stops = {
      end_turn: 'end',
      stop_sequence: 'end',
      tool_use: 'tools',
      max_tokens: 'length',
      // The context window filled up: as cut off as running out of output.
      model_context_window_exceeded: 'length',
      refusal: 'refusal',
      pause_turn: 'other',
      something_new: 'other',
    }
    for (const [stop_reason, stop] of Object.entries(stops)) {
      api.reply(200, { ...whole, content: [{ type: 'text', text: 'so far' }], stop_reason })
      expect((await client().chat(hello, [])).stop, stop_reason).toBe(stop)
    }
    // Nothing reported is not the same as a reason we do not know.
    api.reply(200, { content: [{ type: 'text', text: 'so far' }] })
    expect((await client().chat(hello, [])).stop).toBeUndefined()
  })
})

describe('reading a streamed reply', () => {
  const streamed = async (body: (string | Buffer)[]) => {
    const deltas: string[] = []
    api.stream(body)
    const reply = await client().chat(hello, tools, { onText: (d) => deltas.push(d) })
    return { deltas, reply }
  }

  it('hands on each piece of text and returns the same reply a whole one would, blocks and signature included', async () => {
    const { deltas, reply } = await streamed([pieces])
    expect(deltas).toEqual(['Checking both ', 'for the café.'])
    expect(reply).toEqual(assembled)
  })

  it('reads the same reply when the network cuts it mid-line and mid-character', async () => {
    const bytes = Buffer.from(pieces)
    const mid = bytes.indexOf(0xc3) + 1 // between the two bytes of the é
    const { reply } = await streamed([bytes.subarray(0, 40), bytes.subarray(40, mid), bytes.subarray(mid, mid + 300), bytes.subarray(mid + 300)])
    expect(reply).toEqual(assembled)
  })

  it('rejects when the stream ends without message_stop, rather than passing half a reply off as whole', async () => {
    const cut = pieces.split('event: content_block_stop')[0]
    api.stream([cut])
    await expect(client().chat(hello, tools, { onText: () => {} })).rejects.toThrow('anthropic closed the stream before the reply was complete')
    // Even with every block closed and a reason given, the end is message_stop.
    api.stream([pieces.split('event: message_stop')[0]])
    await expect(client().chat(hello, tools, { onText: () => {} })).rejects.toThrow('anthropic closed the stream before the reply was complete')
  })

  it('says the same when the connection drops part-way, having already handed on what arrived', async () => {
    const upToText = pieces.slice(0, pieces.indexOf('event: content_block_stop', pieces.indexOf('text_delta')))
    const deltas: string[] = []
    api.stream([upToText], true)
    await expect(client().chat(hello, tools, { onText: (d) => deltas.push(d) })).rejects.toThrow(
      'anthropic closed the stream before the reply was complete',
    )
    expect(deltas).toEqual(['Checking both ', 'for the café.'])
  })

  it('rejects with Anthropic’s own words when it fails after the stream began', async () => {
    // The streaming page's own example of an error event.
    const failed = sse(start, ...block(0, { type: 'text', text: '' }, { type: 'text_delta', text: 'Checking ' }).slice(0, 2), {
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded' },
    })
    const deltas: string[] = []
    api.stream([failed])
    const err = await client().chat(hello, tools, { onText: (d) => deltas.push(d) }).catch((e) => e)
    expect(err).toMatchObject({ message: 'anthropic: Overloaded', kind: 'other' })
    expect(err).not.toHaveProperty('status')
    expect(deltas).toEqual(['Checking '])
  })

  it('reads a refusal as a refusal even though a stream was asked for', async () => {
    api.reply(429, refusal('rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit'))
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toMatchObject({ status: 429, kind: 'limit' })
  })
})

describe('a refused request', () => {
  it('says the key was refused without saying the key, streamed or not', async () => {
    for (const onText of [undefined, () => {}]) {
      api.reply(401, refusal('authentication_error', 'invalid x-api-key'))
      const err = await client({ apiKey: 'sk-ant-api03-secret' })
        .chat(hello, [], { onText })
        .catch((e) => e)
      expect(err).toMatchObject({ status: 401, kind: 'auth', message: expect.stringContaining('invalid x-api-key') })
      expect(inspect(err, { depth: 9 })).not.toContain('sk-ant-api03-secret')
    }
  })

  it('tells the person what went wrong by the error type, which the status alone would get wrong', async () => {
    const cases: [number, object | string, string][] = [
      [402, refusal('billing_error', 'Your credit balance is too low to access the Claude API.'), 'limit'],
      [429, refusal('rate_limit_error', 'You have reached your API usage limits: your organization has crossed its monthly API usage threshold.'), 'limit'],
      // A spend limit the owner set is a 400, and only its words say so.
      [400, refusal('invalid_request_error', 'You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.'), 'limit'],
      [400, refusal('invalid_request_error', 'You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.'), 'limit'],
      [400, refusal('invalid_request_error', 'messages: roles must alternate between "user" and "assistant"'), 'other'],
      // A key this model is closed to: another key may not help, so no hint
      // to replace it.
      [403, refusal('permission_error', 'Your API key does not have permission to use the specified resource.'), 'other'],
      [404, refusal('not_found_error', 'model: claude-nonesuch'), 'other'],
      [500, refusal('api_error', 'Internal server error'), 'other'],
      [529, refusal('overloaded_error', 'Overloaded'), 'other'],
      // Not Anthropic's body, as from a proxy: the status is all there is.
      [401, '<html>401 Authorization Required</html>', 'auth'],
    ]
    for (const [status, body, kind] of cases) {
      api.reply(status, body)
      await expect(client().chat(hello, []), `${status} ${JSON.stringify(body).slice(0, 60)}`).rejects.toMatchObject({ status, kind })
    }
  })
})

describe('checking a key', () => {
  it('lists the models, the default first, asking for up to a thousand with the current version', async () => {
    api.reply(200, {
      data: [
        { type: 'model', id: 'claude-fable-5-2', display_name: 'Claude Fable 5.2', lifecycle: 'active' },
        { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', lifecycle: 'active' },
        { type: 'model', id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', lifecycle: 'deprecated' },
      ],
      first_id: 'claude-fable-5-2',
      has_more: false,
      last_id: 'claude-haiku-4-5',
    })
    expect(await anthropic.verify({ apiKey: 'sk-ant-test', baseUrl: base })).toEqual(['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-4-5'])
    expect(api.last).toMatchObject({ method: 'GET', path: '/models?limit=1000' })
    expect(api.last.headers).toMatchObject({ 'x-api-key': 'sk-ant-test', 'anthropic-version': '2026-10-21' })
    expect(anthropic.defaultModel).toBe('claude-opus-5-5')
  })

  it('keeps the list’s order when the default is not on it', async () => {
    api.reply(200, { data: [{ type: 'model', id: 'claude-sonnet-5-5' }, { type: 'model', id: 'claude-haiku-5-5' }], has_more: false })
    expect(await anthropic.verify({ apiKey: 'sk-ant-test', baseUrl: base })).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5'])
  })

  it('rejects a refused key as auth and a key that may not list models as other, never quoting the key', async () => {
    api.reply(401, refusal('authentication_error', 'invalid x-api-key'))
    const err = await anthropic.verify({ apiKey: 'sk-ant-api03-secret', baseUrl: base }).catch((e) => e)
    expect(err).toMatchObject({ status: 401, kind: 'auth' })
    expect(inspect(err, { depth: 9 })).not.toContain('sk-ant-api03-secret')

    api.reply(403, refusal('permission_error', 'Your API key does not have permission to use the specified resource.'))
    await expect(anthropic.verify({ apiKey: 'sk-ant-test', baseUrl: base })).rejects.toMatchObject({ status: 403, kind: 'other' })
  })

  it('rejects with no status when Anthropic cannot be reached', async () => {
    const gone = new MockApi()
    const url = await gone.listen()
    await gone.close()
    const offline = anthropic.verify({ apiKey: 'sk-ant-test', baseUrl: url })
    await expect(offline).rejects.toMatchObject({ kind: 'other', message: 'anthropic could not be reached' })
    await expect(offline).rejects.not.toHaveProperty('status')
  })
})

describe('a tool-use turn through the agent loop', () => {
  // ./tool-server.ts over stdio, as in loop.test.ts: real MCP tools, of which
  // one works, one fails and one throws.
  const repo = fileURLToPath(new URL('../../..', import.meta.url))
  // Made in beforeAll: a run that filters out every test here never runs afterAll.
  let dir: string
  let mcpConfig: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'agentda-anthropic-'))
    mcpConfig = join(dir, 'mcp.json')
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
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('sends each step back as it came and its results in a user message of their own, under the same tools', async () => {
    // Thinking as Claude Opus 5.5 sends it by default: no text, a signature.
    const thinking = { type: 'thinking', thinking: '', signature: SIG }
    const calls = ['works', 'fails', 'throws'].map((t, i) => ({ type: 'tool_use', id: `toolu_0${i + 1}`, name: `mcp__fixture__${t}`, input: {} }))
    // A step that only reads results may skip thinking, as this one does.
    const again = { type: 'tool_use', id: 'toolu_04', name: 'mcp__fixture__works', input: {} }
    api.stream([
      streamOf(
        'tool_use',
        block(0, { ...thinking, signature: '' }, { type: 'thinking_delta', thinking: '' }, { type: 'signature_delta', signature: SIG }),
        ...calls.map((c, i) => block(i + 1, c, json(''))),
      ),
    ])
    api.stream([streamOf('tool_use', block(0, again, json('')))])
    api.stream([streamOf('end_turn', block(0, { type: 'text', text: '' }, { type: 'text_delta', text: 'One of three worked.' }))])

    const events: any[] = []
    const adapter = new ApiAdapter(client(), 'anthropic-api')
    for await (const e of adapter.startTurn('Run all three.', { mcpConfig, gate: async () => ({ decision: 'allow' }) })) events.push(e)

    const [first, second, third] = api.seen.slice(-3)
    expect(first.body.messages).toEqual([{ role: 'user', content: 'Run all three.' }])
    const folded = [
      { role: 'user', content: 'Run all three.' },
      { role: 'assistant', content: [thinking, ...calls] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01', content: 'done' },
          { type: 'tool_result', tool_use_id: 'toolu_02', content: 'no such file', is_error: true },
          { type: 'tool_result', tool_use_id: 'toolu_03', content: expect.stringMatching(/^Tool failed: .*the server gave up/), is_error: true },
        ],
      },
    ]
    expect(second.body.messages).toEqual(folded)
    // The next step's result opens a user message of its own. In the first
    // step's, it would answer a call not yet made, which the API refuses.
    expect(third.body.messages).toEqual([
      ...folded,
      { role: 'assistant', content: [again] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_04', content: 'done' }] },
    ])
    // The API checks a thinking block sent back against the tools it was
    // written under, so they must not change from one step to the next.
    expect(second.body.tools).toEqual(first.body.tools)
    expect(third.body.tools).toEqual(first.body.tools)
    expect(events.at(-1)).toMatchObject({ type: 'result', resultText: 'One of three worked.' })
  }, 20_000)
})
