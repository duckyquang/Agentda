import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Msg, ToolSpec } from '../src/index'
import { OllamaClient } from '../src/ollama'
import { MockApi } from './mock'

// OllamaClient against a local mock (./mock.ts): what is checked is the request
// it builds and how it reads a reply. No model answers here.
//
// The fixtures/ollama-native-* files are recordings, byte for byte, of what a
// local Ollama 0.33.2 sent back on 2026-12-09 to
//   curl -sN http://127.0.0.1:11434/api/chat -H 'content-type: application/json' -d <body>
// Every body had "options":{"num_ctx":32768}, and otherwise:
//   ollama-native-text.json      {"model":"llama3.1:8b","messages":[{"role":"user","content":"Reply with exactly the word: pineapple"}],"stream":false}
//   ollama-native-text.ndjson    the same with "stream":true
//   ollama-native-tools.json     "What is the weather in Paris and in Rome? Use the get_weather tool for each city."
//                                with one get_weather(city) tool, "stream":false
//   ollama-native-tools.ndjson   the same with "stream":true
//   ollama-native-length.ndjson  "Count from 1 to 50, separated by commas.", "num_predict":8, streamed
//   ollama-native-accents.ndjson "Reply with exactly the words: crème brûlée", streamed
//   ollama-native-thinking.ndjson  gemma4:latest, "Is 91 a prime number? Answer yes or no.", "think":true,
//                                streamed. The client never asks for thinking: this stands in for a
//                                model that thinks unasked.
//   ollama-native-missing-model.json  the 404 for "model":"no-such-model:1b", the same streamed or not
// ollama-native-tags.json is GET /api/tags, for registry.test.ts.
//
// Every other reply is hand-written (synthetic, not a recording) to the shapes
// in Ollama's API docs, as read on 2026-12-09:
//   https://raw.githubusercontent.com/ollama/ollama/main/docs/api.md
//   https://docs.ollama.com/api/chat.md, /api/streaming.md, /api/errors.md and
//   /capabilities/tool-calling.md
// That is a call with no id (the documented shape has none, 0.33.2 sends one),
// the load and unload reasons, which only a request with no messages gets, and
// an error after the stream began, which this server could not be made to send.

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
const lines = (name: string) => fixture(name).split(/(?<=\n)/)

const api = new MockApi()
let base = ''
beforeAll(async () => {
  base = await api.listen()
})
afterAll(() => api.close())

const client = (numCtx?: number, numPredict?: number) => new OllamaClient({ baseUrl: base, model: 'built-with', numCtx, numPredict })
const hello: Msg[] = [{ role: 'user', content: 'hello' }]
const tools: ToolSpec[] = [
  {
    name: 'get_weather',
    description: 'Get the current weather for a city',
    schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
]

describe('the request OllamaClient builds', () => {
  it('sends a plain chat to Ollama’s own route with room for the assistant’s prompt, a cap on the reply, and says not to stream', async () => {
    api.reply(200, fixture('ollama-native-text.json'))
    await client().chat(hello, [])
    expect(api.last.method).toBe('POST')
    expect(api.last.path).toBe('/api/chat')
    expect(api.last.headers['content-type']).toBe('application/json')
    expect(api.last.headers.authorization).toBeUndefined()
    // Ollama streams unless told otherwise, so false has to be said.
    expect(api.last.body).toEqual({
      model: 'built-with',
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
      options: { num_ctx: 32768, num_predict: 4096 },
    })
  })

  it('sends the tools in Ollama’s shape, and asks for a stream only when someone is listening for text', async () => {
    api.stream([fixture('ollama-native-tools.ndjson')])
    await client().chat(hello, tools, { onText: () => {} })
    expect(api.last.body).toEqual({
      model: 'built-with',
      messages: [{ role: 'user', content: 'hello' }],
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
      stream: true,
      options: { num_ctx: 32768, num_predict: 4096 },
    })
  })

  it('sends a step’s results back as Ollama documents them: each with its tool’s name, its call as Ollama wrote it', async () => {
    const recorded = JSON.parse(fixture('ollama-native-tools.json')).message
    const messages: Msg[] = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'What is the weather in Paris and in Rome?' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_g1y6samj', name: 'get_weather', input: { city: 'Paris' } },
          { id: 'call_nkxu9fdo', name: 'get_weather', input: { city: 'Rome' } },
        ],
        raw: recorded,
      },
      { role: 'tool', id: 'call_g1y6samj', name: 'get_weather', content: '18C, clear', isError: false },
      { role: 'tool', id: 'call_nkxu9fdo', name: 'get_weather', content: 'weather service returned 503', isError: true },
      // A call with nothing of Ollama's own to send back is rebuilt.
      { role: 'assistant', content: 'Trying Rome again.', toolCalls: [{ id: 'call_0', name: 'get_weather', input: { city: 'Rome' } }] },
      { role: 'tool', id: 'call_0', name: 'get_weather', content: '21C, cloudy', isError: false },
      { role: 'assistant', content: 'Paris is 18C and clear, Rome 21C and cloudy.' },
      { role: 'user', content: 'And in Oslo?' },
    ]
    api.reply(200, fixture('ollama-native-text.json'))
    await client().chat(messages, tools)
    expect(api.last.body.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'What is the weather in Paris and in Rome?' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_g1y6samj', function: { index: 0, name: 'get_weather', arguments: { city: 'Paris' } } },
          { id: 'call_nkxu9fdo', function: { index: 1, name: 'get_weather', arguments: { city: 'Rome' } } },
        ],
      },
      { role: 'tool', content: '18C, clear', tool_name: 'get_weather' },
      // Ollama has no field for a failure, so the text has to say it.
      { role: 'tool', content: 'Error: weather service returned 503', tool_name: 'get_weather' },
      { role: 'assistant', content: 'Trying Rome again.', tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Rome' } } }] },
      { role: 'tool', content: '21C, cloudy', tool_name: 'get_weather' },
      { role: 'assistant', content: 'Paris is 18C and clear, Rome 21C and cloudy.' },
      { role: 'user', content: 'And in Oslo?' },
    ])
  })

  it('asks for the context and reply cap it was built with, and for the model named for this one call', async () => {
    api.reply(200, fixture('ollama-native-text.json'))
    await client(8192, 1024).chat(hello, [], { model: 'just-this-once' })
    expect(api.last.body).toMatchObject({ model: 'just-this-once', options: { num_ctx: 8192, num_predict: 1024 } })
  })
})

describe('reading a whole reply', () => {
  it('reads the text out of a recorded reply, and keeps Ollama’s own form of it', async () => {
    api.reply(200, fixture('ollama-native-text.json'))
    expect(await client().chat(hello, [])).toEqual({
      text: 'Pineapple',
      toolCalls: [],
      stop: 'end',
      raw: { role: 'assistant', content: 'Pineapple' },
    })
  })

  it('reads the tool calls out of a recorded reply, under the ids Ollama gave them', async () => {
    api.reply(200, fixture('ollama-native-tools.json'))
    const reply = await client().chat(hello, tools)
    expect(reply).toMatchObject({
      text: '',
      toolCalls: [
        { id: 'call_g1y6samj', name: 'get_weather', input: { city: 'Paris' } },
        { id: 'call_nkxu9fdo', name: 'get_weather', input: { city: 'Rome' } },
      ],
      // Ollama's own reason here is stop.
      stop: 'tools',
    })
    expect(reply.raw).toEqual(JSON.parse(fixture('ollama-native-tools.json')).message)
  })

  it('gives calls that come without an id one of their own, the same each time, so each result pairs with its call', async () => {
    // The documented shape, which has no id.
    const documented = {
      model: 'llama3.2',
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { name: 'get_weather', arguments: { city: 'Paris' } } },
          { function: { name: 'get_weather', arguments: { city: 'Rome' } } },
        ],
      },
      done: true,
      done_reason: 'stop',
    }
    for (let i = 0; i < 2; i++) {
      api.reply(200, documented)
      expect((await client().chat(hello, tools)).toolCalls).toEqual([
        { id: 'call_0', name: 'get_weather', input: { city: 'Paris' } },
        { id: 'call_1', name: 'get_weather', input: { city: 'Rome' } },
      ])
    }
  })

  it('says why the model stopped, in our words rather than Ollama’s', async () => {
    // load and unload answer a request with no messages, which the loop never sends.
    const stops = { stop: 'end', length: 'length', load: 'other', unload: 'other', something_new: 'other' }
    for (const [done_reason, stop] of Object.entries(stops)) {
      api.reply(200, { model: 'm', message: { role: 'assistant', content: 'so far' }, done: true, done_reason })
      expect((await client().chat(hello, [])).stop, done_reason).toBe(stop)
    }
    // The docs show a reply that ends with no reason, which is not the same as one we do not know.
    api.reply(200, { model: 'm', message: { role: 'assistant', content: 'so far' }, done: true })
    expect((await client().chat(hello, [])).stop).toBeUndefined()
  })

  it('rejects with the status and Ollama’s own words when the model is not there', async () => {
    api.reply(404, fixture('ollama-native-missing-model.json'))
    await expect(client().chat(hello, [])).rejects.toMatchObject({
      status: 404,
      message: 'ollama 404: {"error":"model \'no-such-model:1b\' not found"}',
    })
  })

  it('says the server could not be reached, where fetch itself says only "fetch failed"', async () => {
    const gone = new MockApi()
    const baseUrl = await gone.listen()
    await gone.close()
    const err = await new OllamaClient({ baseUrl, model: 'm' }).chat(hello, []).catch((e) => e)
    expect(err.message).toBe('ollama could not be reached')
    expect(err).not.toHaveProperty('status')
  })
})

describe('reading a streamed reply', () => {
  const streamed = async (pieces: (string | Buffer)[], drop = false) => {
    const deltas: string[] = []
    api.stream(pieces, drop)
    const reply = await client().chat(hello, tools, { onText: (d) => deltas.push(d) })
    return { deltas, reply }
  }

  it('hands on each piece of a recorded text stream and still returns the whole reply', async () => {
    const { deltas, reply } = await streamed([fixture('ollama-native-text.ndjson')])
    expect(deltas).toEqual(['P', 'ine', 'apple'])
    expect(reply).toEqual({ text: 'Pineapple', toolCalls: [], stop: 'end', raw: { role: 'assistant', content: 'Pineapple' } })
  })

  it('hands a piece on as soon as it arrives, not once the reply is whole', async () => {
    // The server holds the rest of the reply back until the first piece has
    // been handed on, so a client that waited for the end would wait forever.
    const [first, ...rest] = lines('ollama-native-text.ndjson')
    let handed = () => {}
    const seen = new Promise<void>((r) => (handed = r))
    const server = createServer(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(first)
      await seen
      res.end(rest.join(''))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const deltas: string[] = []
      const reply = await new OllamaClient({ baseUrl, model: 'm' }).chat(hello, [], {
        onText: (d) => {
          deltas.push(d)
          handed()
        },
      })
      expect(deltas).toEqual(['P', 'ine', 'apple'])
      expect(reply.text).toBe('Pineapple')
    } finally {
      server.close()
    }
  })

  it('reads the tool calls out of a recorded stream, where each call comes whole in a line of its own', async () => {
    const { deltas, reply } = await streamed([fixture('ollama-native-tools.ndjson')])
    expect(deltas).toEqual([])
    const calls = lines('ollama-native-tools.ndjson').flatMap((l) => JSON.parse(l).message.tool_calls ?? [])
    expect(reply).toEqual({
      text: '',
      toolCalls: [
        { id: 'call_3c959i9n', name: 'get_weather', input: { city: 'Paris' } },
        { id: 'call_0yiosesy', name: 'get_weather', input: { city: 'Rome' } },
      ],
      stop: 'tools',
      // What a whole reply would have said, so the next step can send it back.
      raw: { role: 'assistant', content: '', tool_calls: calls },
    })
  })

  it('reads a recorded stream that ran into its output limit as cut off', async () => {
    const { deltas, reply } = await streamed([fixture('ollama-native-length.ndjson')])
    expect(deltas.join('')).toBe('Here is the count from 1 to')
    expect(reply).toMatchObject({ text: 'Here is the count from 1 to', stop: 'length' })
  })

  it('keeps a thinking model’s reasoning out of the text a person sees, but in the turn it gets back', async () => {
    const { deltas, reply } = await streamed([fixture('ollama-native-thinking.ndjson')])
    expect(deltas).toEqual(['No'])
    expect(reply.text).toBe('No')
    const thinking = lines('ollama-native-thinking.ndjson').map((l) => JSON.parse(l).message.thinking ?? '').join('')
    expect(thinking).toMatch(/^Thinking Process:[^]*the answer is no\.$/)
    expect(reply.raw).toEqual({ role: 'assistant', content: 'No', thinking })
  })

  it('reads the same reply when the network cuts it mid-line and mid-character', async () => {
    const bytes = Buffer.from(fixture('ollama-native-accents.ndjson'))
    const mid = bytes.indexOf(0xc3) + 1 // between the two bytes of the è
    const cuts = [bytes.subarray(0, 40), bytes.subarray(40, mid), bytes.subarray(mid, mid + 300), bytes.subarray(mid + 300)]
    // A vacuous pass would be worthless: read the reply raw first and require
    // that it really did arrive with lines cut in half.
    api.stream(cuts)
    const raw: string[] = []
    for await (const c of (await fetch(`${base}/api/chat`, { method: 'POST' })).body!) raw.push(Buffer.from(c).toString('latin1'))
    expect(raw.filter((c) => !c.endsWith('\n')).length).toBeGreaterThanOrEqual(2)

    const { deltas, reply } = await streamed(cuts)
    expect(deltas).toEqual(['Cr', 'ème', ' br', 'û', 'l', 'ée'])
    expect(reply.text).toBe('Crème brûlée')
  })

  it('rejects when the stream ends before the line that says done, rather than passing half a reply off as whole', async () => {
    // Both calls arrived, but nothing said there were no more.
    const cutOff = lines('ollama-native-tools.ndjson').slice(0, -1).join('')
    api.stream([cutOff])
    await expect(client().chat(hello, tools, { onText: () => {} })).rejects.toThrow('ollama closed the stream before the reply was complete')
  })

  it('says the same when the connection drops part-way, after handing on what did arrive', async () => {
    const [first, second] = lines('ollama-native-text.ndjson')
    const deltas: string[] = []
    api.stream([first + second.slice(0, 40)], true)
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow('ollama closed the stream before the reply was complete')
    expect(deltas).toEqual(['P'])
  })

  it('reads an unknown model as the 404 it is, even though a stream was asked for', async () => {
    // The loop always streams, so this is the path a person's turn takes.
    api.reply(404, fixture('ollama-native-missing-model.json'))
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toMatchObject({
      status: 404,
      message: 'ollama 404: {"error":"model \'no-such-model:1b\' not found"}',
    })
  })

  it('rejects with Ollama’s own words when it fails after the stream began', async () => {
    // Hand-written to the example in Ollama's errors page: the status is
    // already 200, so the failure comes as a line with only an error in it.
    const [first, second] = lines('ollama-native-text.ndjson')
    const deltas: string[] = []
    api.stream([first, second, '{"error":"an error was encountered while running the model"}\n'])
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow(
      'ollama: an error was encountered while running the model',
    )
    expect(deltas).toEqual(['P', 'ine'])
  })
})
