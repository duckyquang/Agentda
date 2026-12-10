import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Msg, ToolSpec } from '../src/clients'
import { gemini, GeminiClient } from '../src/gemini'
import { ApiAdapter } from '../src/loop'
import { MockApi } from './mock'

// GeminiClient and the gemini spec against a local mock (./mock.ts), so no
// request reaches Google. Every reply below is synthetic: written by hand, not
// recorded, to the shapes in Google's Gemini API docs, read as raw markdown on
// 2026-12-09:
//   https://aistudio.google.com/api-reference/generate-content/generate-content.md
//   https://aistudio.google.com/api-reference/generate-content/stream-generate-content.md
//   https://aistudio.google.com/api-reference/models/list-models.md
//   https://aistudio.google.com/docs/function-calling.md?generate-content=true
//   https://aistudio.google.com/docs/thought-signatures.md?generate-content=true
//   https://aistudio.google.com/docs/api-errors.md?generate-content=true
//   https://aistudio.google.com/docs/structured-output.md
//   https://aistudio.google.com/docs/structured-output.md?generate-content=true
//   https://aistudio.google.com/docs/models.md
//   https://aistudio.google.com/docs/choosing-a-model.md
// There was no Gemini key to check them against, so what a real key gets back
// is still unproven. The tools are real, started as child processes: the loop
// test calls the fixture server (./tool-server.ts), and the last test lists
// the schemas the GitHub, Gmail, Calendar and Drive connector servers report.

const api = new MockApi()
let base = ''
// Made in beforeAll: a run that filters out every test here never runs afterAll.
let dir: string
beforeAll(async () => {
  base = await api.listen()
  dir = mkdtempSync(join(tmpdir(), 'agentda-gemini-'))
})
afterAll(async () => {
  await api.close()
  rmSync(dir, { recursive: true, force: true })
})

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const tsx = join(repo, 'node_modules/tsx/dist/cli.mjs')
// An mcp.json that starts each of these TypeScript files as an MCP server.
const mcpConfig = (servers: Record<string, string[]>) => {
  const path = join(dir, `mcp-${Object.keys(servers).join('-')}.json`)
  const entries = Object.entries(servers).map(([name, args]) => [name, { command: process.execPath, args: [tsx, ...args] }])
  writeFileSync(path, JSON.stringify({ mcpServers: Object.fromEntries(entries) }))
  return path
}

const KEY = 'AIza-test-key-0123456789'
const client = () => new GeminiClient({ apiKey: KEY, model: 'built-with', baseUrl: base })
const hello: Msg[] = [{ role: 'user', content: 'hello' }]

// A GenerateContentResponse, which is also what each event of a stream holds.
const response = (parts: object[], finishReason?: string) => ({
  candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}), index: 0 }],
})
const event = (j: object) => `data: ${JSON.stringify(j)}\n\n`

// An error body in the format the errors page gives.
const failure = (code: number, status: string, message: string, reason?: string) => ({
  error: {
    code,
    message,
    status,
    ...(reason
      ? { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com', metadata: { service: 'generativelanguage.googleapis.com' } }] }
      : {}),
  },
})
const badKey = failure(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID')

describe('the request GeminiClient builds', () => {
  it('sends a plain chat with the key in a header, so no address or access log ever holds it', async () => {
    api.reply(200, response([{ text: 'Rome.' }], 'STOP'))
    await client().chat(
      [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'What is the capital of France?' },
        { role: 'assistant', content: 'Paris.' },
        { role: 'user', content: 'And of Italy?' },
      ],
      [],
    )
    expect(api.last.method).toBe('POST')
    expect(api.last.path).toBe('/models/built-with:generateContent')
    expect(api.last.headers['x-goog-api-key']).toBe(KEY)
    expect(api.last.headers['content-type']).toBe('application/json')
    expect(api.last.body).toEqual({
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'What is the capital of France?' }] },
        { role: 'model', parts: [{ text: 'Paris.' }] },
        { role: 'user', parts: [{ text: 'And of Italy?' }] },
      ],
    })
  })

  it('declares tools under parametersJsonSchema, which takes the JSON Schema an MCP server writes as it is', async () => {
    // The shape the MCP SDK lists a tool's arguments in, $schema and all.
    const schema = {
      type: 'object',
      properties: { city: { type: 'string', description: 'The city' }, days: { type: 'integer', minimum: 1, maximum: 7 } },
      required: ['city'],
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
    }
    const tools: ToolSpec[] = [{ name: 'mcp__weather__forecast', description: 'The forecast for a city', schema }]
    api.reply(200, response([{ text: 'Sunny.' }], 'STOP'))
    await client().chat(hello, tools)
    expect(api.last.headers['x-goog-api-key']).toBe(KEY)
    expect(api.last.body).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      tools: [{ functionDeclarations: [{ name: 'mcp__weather__forecast', description: 'The forecast for a city', parametersJsonSchema: schema }] }],
    })
  })

  it('sends each model turn of a tool turn back exactly as it came, and each step’s results together in one user content', async () => {
    // Two steps. The first called two tools at once, so only its first call
    // carries a signature, as the docs describe; the second called one.
    const first = {
      role: 'model',
      parts: [
        { text: 'Checking both.' },
        { functionCall: { id: 'c1', name: 'mcp__x__weather', args: { city: 'Paris' } }, thoughtSignature: 'sig-A' },
        { functionCall: { id: 'c2', name: 'mcp__x__weather', args: { city: 'Rome' } } },
      ],
    }
    const second = { role: 'model', parts: [{ functionCall: { id: 'c3', name: 'mcp__x__notify', args: { to: 'ana' } }, thoughtSignature: 'sig-B' }] }
    const messages: Msg[] = [
      { role: 'user', content: 'Weather in Paris and Rome, then tell Ana.' },
      {
        role: 'assistant',
        content: 'Checking both.',
        toolCalls: [
          { id: 'c1', name: 'mcp__x__weather', input: { city: 'Paris' } },
          { id: 'c2', name: 'mcp__x__weather', input: { city: 'Rome' } },
        ],
        raw: first,
      },
      { role: 'tool', id: 'c1', name: 'mcp__x__weather', content: '18C, clear', isError: false },
      { role: 'tool', id: 'c2', name: 'mcp__x__weather', content: 'Tool failed: timed out', isError: true },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'mcp__x__notify', input: { to: 'ana' } }], raw: second },
      { role: 'tool', id: 'c3', name: 'mcp__x__notify', content: 'Denied: not now', isError: true },
    ]
    api.reply(200, response([{ text: 'Paris is clear; Rome did not answer.' }], 'STOP'))
    await client().chat(messages, [])
    expect(api.last.headers['x-goog-api-key']).toBe(KEY)
    expect(api.last.body).toEqual({
      contents: [
        { role: 'user', parts: [{ text: 'Weather in Paris and Rome, then tell Ana.' }] },
        first,
        {
          role: 'user',
          parts: [
            { functionResponse: { id: 'c1', name: 'mcp__x__weather', response: { result: '18C, clear' } } },
            // A failure goes back under error, the key the docs name for it.
            { functionResponse: { id: 'c2', name: 'mcp__x__weather', response: { error: 'Tool failed: timed out' } } },
          ],
        },
        second,
        { role: 'user', parts: [{ functionResponse: { id: 'c3', name: 'mcp__x__notify', response: { error: 'Denied: not now' } } }] },
      ],
    })
  })

  it('rebuilds a model turn that has no form of its own, and makes up no id the call did not have', async () => {
    const messages: Msg[] = [
      { role: 'user', content: 'Who am I on GitHub?' },
      { role: 'assistant', content: '', toolCalls: [{ id: '', name: 'mcp__github__user_get', input: {} }] },
      { role: 'tool', id: '', name: 'mcp__github__user_get', content: '{"login":"ana"}', isError: false },
    ]
    api.reply(200, response([{ text: 'You are ana.' }], 'STOP'))
    await client().chat(messages, [])
    expect(api.last.body.contents.slice(1)).toEqual([
      { role: 'model', parts: [{ functionCall: { name: 'mcp__github__user_get', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'mcp__github__user_get', response: { result: '{"login":"ana"}' } } }] },
    ])
  })

  it('asks for the model named for this one call instead of the one it was built with', async () => {
    api.reply(200, response([{ text: 'hi' }], 'STOP'))
    await client().chat(hello, [], { model: 'just-this-once' })
    expect(api.last.path).toBe('/models/just-this-once:generateContent')
  })

  it('asks for a stream, from streamGenerateContent with alt=sse, only when someone is listening for text', async () => {
    api.stream([event(response([{ text: 'hi' }], 'STOP'))])
    await client().chat(hello, [], { onText: () => {} })
    expect(api.last.path).toBe('/models/built-with:streamGenerateContent?alt=sse')
    expect(api.last.headers['x-goog-api-key']).toBe(KEY)
    expect(api.last.body).toEqual({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] })
  })
})

describe('reading a whole reply', () => {
  it('reads the text and the calls, each call with the id Gemini gave it, and keeps the turn as it came', async () => {
    const content = {
      role: 'model',
      parts: [
        { text: 'Checking both.' },
        { functionCall: { id: 'c1', name: 'mcp__x__weather', args: { city: 'Paris' } }, thoughtSignature: 'sig-A' },
        { functionCall: { id: 'c2', name: 'mcp__x__weather', args: { city: 'Rome' } } },
      ],
    }
    api.reply(200, {
      candidates: [{ content, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 52, candidatesTokenCount: 31, totalTokenCount: 83 },
      modelVersion: 'gemini-4-hydrogen',
    })
    expect(await client().chat(hello, [])).toEqual({
      text: 'Checking both.',
      toolCalls: [
        { id: 'c1', name: 'mcp__x__weather', input: { city: 'Paris' } },
        { id: 'c2', name: 'mcp__x__weather', input: { city: 'Rome' } },
      ],
      stop: 'tools',
      raw: content,
    })
  })

  it('takes a call that came without an id, as Gemini 2.5 can send one, with no id', async () => {
    api.reply(200, response([{ functionCall: { name: 'mcp__github__user_get', args: {} } }], 'STOP'))
    expect((await client().chat(hello, [])).toolCalls).toEqual([{ id: '', name: 'mcp__github__user_get', input: {} }])
  })

  it('says why the model stopped, in our words, for every finish reason the docs list', async () => {
    const stops: Record<string, string> = {
      FINISH_REASON_UNSPECIFIED: 'other',
      STOP: 'end',
      MAX_TOKENS: 'length',
      SAFETY: 'filtered',
      RECITATION: 'filtered',
      LANGUAGE: 'filtered',
      OTHER: 'other',
      BLOCKLIST: 'filtered',
      PROHIBITED_CONTENT: 'filtered',
      SPII: 'filtered',
      MALFORMED_FUNCTION_CALL: 'other',
      IMAGE_SAFETY: 'filtered',
      IMAGE_PROHIBITED_CONTENT: 'filtered',
      IMAGE_OTHER: 'other',
      NO_IMAGE: 'other',
      IMAGE_RECITATION: 'filtered',
      UNEXPECTED_TOOL_CALL: 'other',
      TOO_MANY_TOOL_CALLS: 'other',
      MISSING_THOUGHT_SIGNATURE: 'other',
      MALFORMED_RESPONSE: 'other',
      ESCALATION: 'filtered',
      PUP_LIMITED_DISABLED: 'filtered',
      CONTINUATION: 'length',
      SOMETHING_NEW: 'other',
    }
    for (const [finishReason, stop] of Object.entries(stops)) {
      api.reply(200, response([{ text: 'so far' }], finishReason))
      expect((await client().chat(hello, [])).stop, finishReason).toBe(stop)
    }
    // Nothing reported is not the same as a reason we do not know.
    api.reply(200, response([{ text: 'so far' }]))
    expect((await client().chat(hello, [])).stop).toBeUndefined()
  })

  it('reads a prompt blocked before any reply as filtered, whatever reason the docs give for it', async () => {
    for (const blockReason of ['BLOCK_REASON_UNSPECIFIED', 'SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY']) {
      api.reply(200, { promptFeedback: { blockReason } })
      expect(await client().chat(hello, []), blockReason).toEqual({ text: '', toolCalls: [], stop: 'filtered' })
    }
  })
})

describe('reading a streamed reply', () => {
  const streamed = async (pieces: (string | Buffer)[]) => {
    const deltas: string[] = []
    api.stream(pieces)
    const reply = await client().chat(hello, [], { onText: (d) => deltas.push(d) })
    return { deltas, reply }
  }

  // A text answer from a thinking model: its signature comes last, on a part
  // with no text, which is the case the thought-signatures page warns about.
  const answer = [
    event(response([{ text: 'Both cafés ' }])),
    event(response([{ text: 'are open.' }])),
    event({ ...response([{ text: '', thoughtSignature: 'sig-T' }], 'STOP'), usageMetadata: { totalTokenCount: 40 } }),
  ]
  const answered = {
    text: 'Both cafés are open.',
    toolCalls: [],
    stop: 'end',
    raw: { role: 'model', parts: [{ text: 'Both cafés ' }, { text: 'are open.' }, { text: '', thoughtSignature: 'sig-T' }] },
  }

  it('hands on each piece of text and returns what a whole reply would have, keeping the part with no text', async () => {
    const { deltas, reply } = await streamed(answer)
    expect(deltas).toEqual(['Both cafés ', 'are open.'])
    expect(reply).toEqual(answered)
  })

  it('reads the calls of a streamed tool step, with the signature on the first of them', async () => {
    const { deltas, reply } = await streamed([
      event(response([{ text: 'Checking both.' }])),
      event(
        response(
          [
            { functionCall: { id: 'c1', name: 'mcp__x__weather', args: { city: 'Paris' } }, thoughtSignature: 'sig-A' },
            { functionCall: { id: 'c2', name: 'mcp__x__weather', args: { city: 'Rome' } } },
          ],
          'STOP',
        ),
      ),
    ])
    expect(deltas).toEqual(['Checking both.'])
    expect(reply).toEqual({
      text: 'Checking both.',
      toolCalls: [
        { id: 'c1', name: 'mcp__x__weather', input: { city: 'Paris' } },
        { id: 'c2', name: 'mcp__x__weather', input: { city: 'Rome' } },
      ],
      stop: 'tools',
      raw: {
        role: 'model',
        parts: [
          { text: 'Checking both.' },
          { functionCall: { id: 'c1', name: 'mcp__x__weather', args: { city: 'Paris' } }, thoughtSignature: 'sig-A' },
          { functionCall: { id: 'c2', name: 'mcp__x__weather', args: { city: 'Rome' } } },
        ],
      },
    })
  })

  it('hands each piece of text on as it arrives, while the rest of the reply is still on its way', async () => {
    // Served from a body this test holds open rather than from the mock, so
    // the first piece is provably out before the second exists.
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    let reads = 0
    const body = new ReadableStream({
      async pull(c) {
        if (reads++ === 0) return c.enqueue(new TextEncoder().encode(event(response([{ text: 'Hel' }]))))
        await held
        c.enqueue(new TextEncoder().encode(event(response([{ text: 'lo' }], 'STOP'))))
        c.close()
      },
    })
    vi.stubGlobal('fetch', async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    try {
      const deltas: string[] = []
      let heard!: () => void
      const first = new Promise<void>((r) => (heard = r))
      const reply = client().chat(hello, [], {
        onText: (d) => {
          deltas.push(d)
          heard()
        },
      })
      await first
      expect(deltas).toEqual(['Hel'])
      release()
      expect((await reply).text).toBe('Hello')
      expect(deltas).toEqual(['Hel', 'lo'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reads the same reply through CRLF line ends and a network that cuts it mid-line and mid-character', async () => {
    const bytes = Buffer.from(answer.join('').replaceAll('\n', '\r\n'))
    const mid = bytes.indexOf(0xc3) + 1 // between the two bytes of the é
    const { deltas, reply } = await streamed([bytes.subarray(0, 20), bytes.subarray(20, mid), bytes.subarray(mid)])
    expect(deltas).toEqual(['Both cafés ', 'are open.'])
    expect(reply).toEqual(answered)
  })

  it('rejects a stream that ends before any chunk says why it finished, rather than pass half a reply off as whole', async () => {
    api.stream(answer.slice(0, 2))
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toThrow('gemini closed the stream before the reply was complete')
  })

  it('says the same when the connection drops part-way, where fetch itself says only "terminated"', async () => {
    const deltas: string[] = []
    api.stream(answer.slice(0, 1), true)
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow('gemini closed the stream before the reply was complete')
    expect(deltas).toEqual(['Both cafés '])
  })

  it('rejects with Gemini’s own words when it fails after the stream began', async () => {
    // The docs do not show a failure inside a stream. This is the shape
    // Google's own JavaScript SDK (@google/genai 3.8.0) looks for there: an
    // event holding the same error body a refused request gets.
    const deltas: string[] = []
    api.stream([answer[0], event(failure(503, 'UNAVAILABLE', 'The model is overloaded. Please try again later.'))])
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow('gemini: The model is overloaded. Please try again later.')
    expect(deltas).toEqual(['Both cafés '])
  })

  it('takes a prompt blocked in a stream as a whole answer, since nothing follows the block', async () => {
    const { deltas, reply } = await streamed([event({ promptFeedback: { blockReason: 'SAFETY' } })])
    expect(deltas).toEqual([])
    expect(reply).toEqual({ text: '', toolCalls: [], stop: 'filtered' })
  })

  it('reads a refusal as a refusal even though a stream was asked for', async () => {
    api.reply(400, badKey)
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toMatchObject({ status: 400, kind: 'auth' })
  })
})

describe('a refused request', () => {
  it('reads a refused key as auth although Gemini answers it with a 400, and keeps the key out of what the chat shows', async () => {
    api.reply(400, badKey)
    const err = await client()
      .chat(hello, [])
      .catch((e) => e)
    expect(err).toMatchObject({ status: 400, kind: 'auth', message: 'gemini 400: API key not valid. Please pass a valid API key.' })
    expect(inspect(err, { depth: 9 })).not.toContain(KEY)

    // The same turn through the loop, which is what a person sees.
    api.reply(400, badKey)
    const turn = new ApiAdapter(client(), 'gemini-api').startTurn('hello')
    const failed = await (async () => {
      for await (const ev of turn) void ev
    })().catch((e) => e)
    expect(failed).toMatchObject({ name: 'AdapterError', kind: 'auth', hint: expect.stringContaining('refused this API key') })
    expect(inspect(failed, { depth: 9 })).not.toContain(KEY)
  })

  it('reads a quota, an empty prepaid balance and billing that must be turned on as a limit', async () => {
    const limits = [
      failure(429, 'RESOURCE_EXHAUSTED', 'You exceeded your current quota, please check your plan and billing details.'),
      failure(402, 'RESOURCE_EXHAUSTED', 'Your prepay credit balance is depleted.'),
      failure(400, 'FAILED_PRECONDITION', 'Gemini API free tier is not available in your country. Please enable billing on your project in Google AI Studio.'),
    ]
    for (const body of limits) {
      api.reply(body.error.code, body)
      await expect(client().chat(hello, []), body.error.status).rejects.toMatchObject({ status: body.error.code, kind: 'limit', message: `gemini ${body.error.code}: ${body.error.message}` })
    }
  })

  it('leaves any other failure to be read from its status, quoting a body that is not JSON as it came', async () => {
    api.reply(500, failure(500, 'INTERNAL', 'An internal error has occurred.'))
    const err = await client()
      .chat(hello, [])
      .catch((e) => e)
    expect(err).toMatchObject({ status: 500, message: 'gemini 500: An internal error has occurred.' })
    expect(err).not.toHaveProperty('kind')

    api.reply(502, '<html><body>Bad Gateway</body></html>')
    await expect(client().chat(hello, [])).rejects.toMatchObject({ status: 502, message: 'gemini 502: <html><body>Bad Gateway</body></html>' })
  })
})

describe('a tool turn through the loop', () => {
  it('runs both calls of a step and sends back the turn Gemini wrote, with both results under the ids it gave', async () => {
    const step = {
      role: 'model',
      parts: [
        { functionCall: { id: 'k1', name: 'mcp__fixture__works', args: {} }, thoughtSignature: 'sig-1' },
        { functionCall: { id: 'k2', name: 'mcp__fixture__fails', args: {} } },
      ],
    }
    api.stream([event({ candidates: [{ content: step, finishReason: 'STOP', index: 0 }] })])
    api.stream([event(response([{ text: 'One said done, ' }])), event(response([{ text: 'the other no such file.' }], 'STOP'))])
    const events: unknown[] = []
    const turn = new ApiAdapter(client(), 'gemini-api').startTurn('Call both.', {
      mcpConfig: mcpConfig({ fixture: [join(repo, 'packages/provider-api/test/tool-server.ts')] }),
      gate: async () => ({ decision: 'allow' as const }),
    })
    for await (const ev of turn) events.push(ev)

    expect(events).toEqual([
      { type: 'tool_call', name: 'mcp__fixture__works', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__works', ok: true },
      { type: 'tool_call', name: 'mcp__fixture__fails', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__fails', ok: false },
      { type: 'text', text: 'One said done, ' },
      { type: 'text', text: 'the other no such file.' },
      { type: 'result', sessionId: 'api', resultText: 'One said done, the other no such file.', raw: {} },
    ])
    expect(api.last.path).toBe('/models/built-with:streamGenerateContent?alt=sse')
    expect(api.last.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Call both.' }] },
      step,
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'k1', name: 'mcp__fixture__works', response: { result: 'done' } } },
          { functionResponse: { id: 'k2', name: 'mcp__fixture__fails', response: { error: 'no such file' } } },
        ],
      },
    ])
  }, 30_000)
})

describe('the gemini spec', () => {
  const model = (id: string, supportedGenerationMethods: string[]) => ({ name: `models/${id}`, baseModelId: id, version: '001', displayName: id, supportedGenerationMethods })

  it('lists only the models this key can chat and call tools with, the default first', async () => {
    api.reply(200, {
      models: [
        model('gemini-3.5-flash-lite', ['generateContent', 'countTokens', 'createCachedContent', 'batchGenerateContent']),
        model('gemini-4-carbon', ['generateContent', 'countTokens']),
        model('gemini-4-hydrogen', ['generateContent', 'countTokens']),
        // Each of these answers generateContent too, with something other than chat.
        model('gemini-3.8-flash-tts', ['generateContent', 'countTokens']),
        model('gemini-3.1-flash-image', ['generateContent', 'countTokens']),
        model('gemini-nano-banana-3', ['generateContent']),
        model('gemini-omni-1.2-flash', ['generateContent']),
        model('gemini-3.5-transcribe', ['generateContent']),
        model('gemini-3.8-live', ['generateContent', 'bidiGenerateContent']),
        model('gemini-robotics-er-2-preview', ['generateContent']),
        model('gemini-decision-1', ['generateContent']),
        model('lyria-3.5', ['generateContent']),
        // And these do not answer it at all.
        model('gemini-4-live', ['bidiGenerateContent']),
        model('gemini-embedding-2', ['embedContent', 'countTokens']),
      ],
    })
    expect(await gemini.verify({ apiKey: KEY, baseUrl: base })).toEqual(['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-4-carbon'])
    expect(api.last).toMatchObject({ method: 'GET', path: '/models?pageSize=1000' })
    expect(api.last.headers['x-goog-api-key']).toBe(KEY)
  })

  it('rejects a refused key as auth, with the key nowhere in the error', async () => {
    api.reply(400, badKey)
    const err = await gemini.verify({ apiKey: KEY, baseUrl: base }).catch((e) => e)
    expect(err).toMatchObject({ status: 400, kind: 'auth' })
    expect(inspect(err, { depth: 9 })).not.toContain(KEY)
  })

  it('starts on Gemini 4 Hydrogen, which the docs pick for everyday agentic work on the free tier too', () => {
    expect(gemini.defaultModel).toBe('gemini-4-hydrogen')
    expect(gemini.client({ apiKey: KEY, model: gemini.defaultModel })).toBeInstanceOf(GeminiClient)
  })
})

describe('the connector schemas', () => {
  // The JSON Schema keywords the docs list (structured-output page, "JSON
  // schema support" and the limits after it), with $ref, $defs and anyOf,
  // which the same pages say how to use, and propertyOrdering from the
  // reference's own example. $schema is not listed: the docs say a keyword
  // outside the list is ignored, and Google's own JavaScript SDK sends an MCP
  // server's schema through unchanged, $schema included.
  const documented = new Set([
    'type',
    'title',
    'description',
    'properties',
    'required',
    'additionalProperties',
    'enum',
    'format',
    'minimum',
    'maximum',
    'items',
    'prefixItems',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minLength',
    'maxLength',
    'uniqueItems',
    'contains',
    'minContains',
    'maxContains',
    'anyOf',
    '$ref',
    '$defs',
    'propertyOrdering',
    '$schema',
  ])
  const types = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']

  // Every keyword and every type a schema uses, its subschemas included.
  const walk = (s: object, keys = new Set<string>(), used = new Set<string>()) => {
    for (const [k, v] of Object.entries(s)) {
      keys.add(k)
      if (k === 'type') [v].flat().forEach((t) => used.add(t))
      if (k === 'properties' || k === '$defs') Object.values<object>(v).forEach((x) => walk(x, keys, used))
      if ((k === 'items' || k === 'additionalProperties') && typeof v === 'object') walk(v, keys, used)
      if (k === 'anyOf' || k === 'prefixItems') v.forEach((x: object) => walk(x, keys, used))
    }
    return { keys, used }
  }

  it('declares every GitHub, Gmail, Calendar and Drive tool in a form the docs accept', async () => {
    const ids = ['github', 'gmail', 'gcalendar', 'gdrive']
    const server = join(repo, 'packages/mcp-connectors/src/server.ts')
    api.stream([event(response([{ text: 'Hello.' }], 'STOP'))])
    const turn = new ApiAdapter(client()).startTurn('hello', { mcpConfig: mcpConfig(Object.fromEntries(ids.map((id) => [id, [server, id]]))) })
    for await (const ev of turn) void ev

    const declared: any[] = api.last.body.tools[0].functionDeclarations
    for (const id of ids) expect(declared.some((d) => d.name.startsWith(`mcp__${id}__`)), id).toBe(true)
    for (const d of declared) {
      // What a call may be named is narrower than what a declaration may:
      // letters, digits, underscores and dashes, up to 128.
      expect(d.name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/)
      expect(d.description, d.name).toBeTruthy()
      expect(d, d.name).not.toHaveProperty('parameters')
      // "The schema must describe an object where the properties are the
      // parameters to the function."
      expect(d.parametersJsonSchema, d.name).toMatchObject({ type: 'object', properties: expect.any(Object) })
      const { keys, used } = walk(d.parametersJsonSchema)
      expect([...keys].filter((k) => !documented.has(k)), d.name).toEqual([])
      expect([...used].filter((t) => !types.includes(t)), d.name).toEqual([])
    }
  }, 60_000)
})
