import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Msg, OpenAICompatClient, type ToolSpec } from '../src/index'
import { MockApi } from './mock'

// OpenAICompatClient against a local mock (./mock.ts): what is checked is the
// request it builds and how it reads a reply. No vendor is called and no model
// answers here.
//
// The fixtures/ollama-* files are recordings, byte for byte, of what a local
// Ollama 0.33.2 running llama3.1:8b sent back on 2026-12-08 to
//   curl -sN http://127.0.0.1:11434/v1/chat/completions -H 'content-type: application/json' -d <body>
// with these bodies:
//   ollama-text.json   {"model":"llama3.1:8b","messages":[{"role":"user","content":"Reply with exactly the word: pineapple"}]}
//   ollama-text.sse    the same with "stream":true
//   ollama-tools.json  "What is the weather in Paris and in Rome? Use the get_weather tool for each city."
//                      with one get_weather(city) tool
//   ollama-tools.sse   the same with "stream":true
//   ollama-missing-model.json  the 404 for "model":"no-such-model:1b"
// Every other reply below is hand-written (synthetic, not a recording) to the
// chunk format OpenAI documents. Ollama sends a tool call's arguments in one
// piece, so arguments in pieces cannot be recorded from it, and none of these
// recordings stops for length.

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')

// One hand-written stream chunk, and a whole stream of them.
const chunk = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] })
const sse = (...chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'

const api = new MockApi()
let base = ''
beforeAll(async () => {
  base = await api.listen()
})
afterAll(() => api.close())

const client = (apiKey?: string) => new OpenAICompatClient('compat', { baseUrl: base, model: 'built-with', apiKey })
const hello: Msg[] = [{ role: 'user', content: 'hello' }]

describe('the request OpenAICompatClient builds', () => {
  it('sends the conversation and the tools in chat-completions shape, and nothing of ours besides', async () => {
    const messages: Msg[] = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'What is the weather in Paris?' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'get_weather', input: { city: 'Paris' }, meta: { ours: true } }],
        raw: { ours: true },
      },
      { role: 'tool', id: 'call_1', name: 'get_weather', content: '18C, clear', isError: false },
      { role: 'assistant', content: 'It is 18C and clear.' },
      { role: 'user', content: 'And in Rome?' },
    ]
    const tools: ToolSpec[] = [
      {
        name: 'get_weather',
        description: 'Get the current weather for a city',
        schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ]
    await client('sk-test').chat(messages, tools)

    expect(api.last.method).toBe('POST')
    expect(api.last.path).toBe('/chat/completions')
    expect(api.last.headers.authorization).toBe('Bearer sk-test')
    expect(api.last.headers['content-type']).toBe('application/json')
    expect(api.last.body).toEqual({
      model: 'built-with',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'What is the weather in Paris?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '18C, clear' },
        { role: 'assistant', content: 'It is 18C and clear.' },
        { role: 'user', content: 'And in Rome?' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get the current weather for a city',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        },
      ],
    })
  })

  it('sends no authorization header and no tools key when it has neither, as for a bare Ollama chat', async () => {
    await client().chat(hello, [])
    expect(api.last.headers.authorization).toBeUndefined()
    expect(api.last.body).toEqual({ model: 'built-with', messages: [{ role: 'user', content: 'hello' }] })
  })

  it('asks for the model named for this one call instead of the one it was built with', async () => {
    await client().chat(hello, [], { model: 'just-this-once' })
    expect(api.last.body.model).toBe('just-this-once')
  })

  it('asks for a stream only when someone is listening for text', async () => {
    api.stream([sse(chunk({ content: 'hi' }, 'stop'))])
    await client().chat(hello, [], { onText: () => {} })
    expect(api.last.body).toEqual({ model: 'built-with', messages: [{ role: 'user', content: 'hello' }], stream: true })
  })
})

describe('reading a whole reply', () => {
  it('reads the tool calls out of a recorded reply', async () => {
    api.reply(200, fixture('ollama-tools.json'))
    expect(await client().chat(hello, [])).toEqual({
      text: '',
      toolCalls: [
        { id: 'call_ghe2h642', name: 'get_weather', input: { city: 'Paris' } },
        { id: 'call_va24gqg1', name: 'get_weather', input: { city: 'Rome' } },
      ],
      stop: 'tools',
    })
  })

  it('reads the text out of a recorded reply', async () => {
    api.reply(200, fixture('ollama-text.json'))
    expect(await client().chat(hello, [])).toEqual({ text: 'Pineapple', toolCalls: [], stop: 'end' })
  })

  it('says why the model stopped, in our words rather than the vendor’s', async () => {
    const stops = { stop: 'end', tool_calls: 'tools', length: 'length', content_filter: 'filtered', something_new: 'other' }
    for (const [finish_reason, stop] of Object.entries(stops)) {
      api.reply(200, { choices: [{ message: { role: 'assistant', content: 'so far' }, finish_reason }] })
      expect((await client().chat(hello, [])).stop, finish_reason).toBe(stop)
    }
    // Nothing reported is not the same as a reason we do not know.
    api.reply(200, { choices: [{ message: { role: 'assistant', content: 'so far' } }] })
    expect((await client().chat(hello, [])).stop).toBeUndefined()
  })

  it('passes arguments that are not JSON on for the model to hear about, rather than crashing', async () => {
    const tool_calls = [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Par' } }]
    api.reply(200, { choices: [{ message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }] })
    expect((await client().chat(hello, [])).toolCalls).toEqual([
      { id: 'call_1', name: 'get_weather', input: { __unparsed: '{"city":"Par' } },
    ])
  })

  it('rejects with the status and the vendor’s own words when the request is refused', async () => {
    api.reply(404, fixture('ollama-missing-model.json'))
    await expect(client().chat(hello, [])).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining("compat 404: {\"error\":{\"message\":\"model 'no-such-model:1b' not found\""),
    })
  })
})

describe('reading a streamed reply', () => {
  const streamed = async (pieces: (string | Buffer)[]) => {
    const deltas: string[] = []
    api.stream(pieces)
    const reply = await client().chat(hello, [], { onText: (d) => deltas.push(d) })
    return { deltas, reply }
  }

  it('hands on each piece of a recorded text stream and still returns the whole reply', async () => {
    const { deltas, reply } = await streamed([fixture('ollama-text.sse')])
    expect(deltas).toEqual(['P', 'ine', 'apple'])
    expect(reply).toEqual({ text: 'Pineapple', toolCalls: [], stop: 'end' })
  })

  it('reads the tool calls out of a recorded stream, where the text pieces are all empty', async () => {
    const { deltas, reply } = await streamed([fixture('ollama-tools.sse')])
    expect(deltas).toEqual([])
    expect(reply).toEqual({
      text: '',
      toolCalls: [
        { id: 'call_ixf8magx', name: 'get_weather', input: { city: 'Paris' } },
        { id: 'call_spfa72dk', name: 'get_weather', input: { city: 'Rome' } },
      ],
      stop: 'tools',
    })
  })

  // Hand-written: OpenAI names a call once, then sends its arguments a few
  // characters at a time, and two calls can take turns.
  const pieces = sse(
    chunk({ role: 'assistant', content: 'Checking ' }),
    chunk({ content: 'both cafés.' }),
    chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] }),
    chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'get_time', arguments: '{"zone":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'ty":"Paris"}' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '"CET"}' } }] }),
    chunk({}, 'tool_calls'),
  )
  const assembled = {
    text: 'Checking both cafés.',
    toolCalls: [
      { id: 'call_a', name: 'get_weather', input: { city: 'Paris' } },
      { id: 'call_b', name: 'get_time', input: { zone: 'CET' } },
    ],
    stop: 'tools',
  }

  it('puts a tool call back together when its arguments arrive in pieces', async () => {
    const { deltas, reply } = await streamed([pieces])
    expect(deltas).toEqual(['Checking ', 'both cafés.'])
    expect(reply).toEqual(assembled)
  })

  it('reads the same reply when the network cuts it mid-line and mid-character', async () => {
    const bytes = Buffer.from(pieces)
    const mid = bytes.indexOf(0xc3) + 1 // between the two bytes of the é
    const cuts = [bytes.subarray(0, 30), bytes.subarray(30, mid), bytes.subarray(mid, mid + 200), bytes.subarray(mid + 200)]

    // A vacuous pass would be worthless: read the reply raw first and require
    // that it really did arrive with lines cut in half.
    api.stream(cuts)
    const raw: string[] = []
    for await (const c of (await fetch(`${base}/chat/completions`, { method: 'POST' })).body!) raw.push(Buffer.from(c).toString('latin1'))
    expect(raw.filter((c) => !c.endsWith('\n')).length).toBeGreaterThanOrEqual(2)

    const { deltas, reply } = await streamed(cuts)
    expect(deltas).toEqual(['Checking ', 'both cafés.'])
    expect(reply).toEqual(assembled)
  })

  it('reads the same reply through CRLF line ends and the comment lines a proxy sends to keep a connection open', async () => {
    const { deltas, reply } = await streamed([pieces.replaceAll('\n\n', '\n\n: keep-alive\n\n').replaceAll('\n', '\r\n')])
    expect(deltas).toEqual(['Checking ', 'both cafés.'])
    expect(reply).toEqual(assembled)
  })

  it('rejects when the stream closes before it is done, rather than passing half a reply off as whole', async () => {
    // What is left when a server dies mid-reply: no [DONE], and a tool call
    // with part of its arguments.
    const cutOff = pieces.split('data: ').slice(0, 5).join('data: ')
    api.stream([cutOff])
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toThrow('compat closed the stream before the reply was complete')
  })

  it('says the same when the connection drops part-way, where fetch itself says only "terminated"', async () => {
    const deltas: string[] = []
    api.stream([sse(chunk({ content: 'Checking ' })).split('data: [DONE]')[0]], true)
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow('compat closed the stream before the reply was complete')
    expect(deltas).toEqual(['Checking '])
  })

  it('reads a refusal as a refusal even though a stream was asked for', async () => {
    api.reply(404, fixture('ollama-missing-model.json'))
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toMatchObject({ status: 404 })
  })

  it('rejects with the vendor’s own words when it fails after the stream began', async () => {
    // Hand-written to the event OpenAI's own SDKs read an error from. Nothing
    // here could be made to fail mid-reply, so no server has been seen sending it.
    const failed = { error: { message: 'Rate limit reached for requests', type: 'rate_limit_error' } }
    const deltas: string[] = []
    api.stream([sse(chunk({ content: 'Checking ' }), failed)])
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow('compat: Rate limit reached for requests')
    expect(deltas).toEqual(['Checking '])
  })
})
