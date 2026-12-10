import { createServer } from 'node:http'
import { inspect } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Msg, ToolSpec } from '../src/clients'
import { openai, OpenAIResponsesClient } from '../src/openai'
import { MockApi } from './mock'

// OpenAIResponsesClient and the openai spec against a local mock (./mock.ts).
// No request reaches OpenAI: there is no OpenAI key on this machine. Every body
// and event stream below is hand-written (synthetic, not a recording) to the
// shapes in these pages, read on 2026-12-09:
//   https://developers.openai.com/api/reference/resources/responses/methods/create.md
//   https://developers.openai.com/api/reference/resources/responses/streaming-events.md
//   https://developers.openai.com/api/reference/resources/models/methods/list.md
//   https://developers.openai.com/api/docs/guides/function-calling.md
//   https://developers.openai.com/api/docs/guides/reasoning.md
//   https://developers.openai.com/api/docs/guides/error-codes.md
// Where OpenAI's servers depart from those pages, the shapes come from its own
// SDK, openai-node, read on the same day:
//   https://raw.githubusercontent.com/openai/openai-node/master/src/lib/responses/ResponseStream.ts
//   https://raw.githubusercontent.com/openai/openai-node/master/tests/lib/ResponseStream.test.ts
// Each streamed event goes out as an event: line and a data: line, as in the
// create page's example. The client reads the type from the data, and one
// test drops the event: lines to show it.

const api = new MockApi()
let base = ''
beforeAll(async () => {
  base = await api.listen()
})
afterAll(() => api.close())

const client = () => new OpenAIResponsesClient({ apiKey: 'sk-test', model: 'built-with', baseUrl: base })
const hello: Msg[] = [{ role: 'user', content: 'hello' }]

// The items of a reply.
const said = (text: string) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
})
const refusal = { ...said(''), content: [{ type: 'refusal', refusal: 'I can’t help with that.' }] }
const thought = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'gAAAAB-opaque' }
const call = (id: string, name: string, args: string) => ({
  id: `fc_${id}`,
  type: 'function_call',
  status: 'completed',
  call_id: `call_${id}`,
  name,
  arguments: args,
})
const response = (output: object[], over: object = {}) => ({
  id: 'resp_1',
  object: 'response',
  status: 'completed',
  error: null,
  incomplete_details: null,
  model: 'gpt-6.2-sol',
  store: false,
  output,
  ...over,
})

// Events as they go over the wire: the type on an event: line and in the data.
const stream = (...events: { type: string; [k: string]: unknown }[]) =>
  events.map((e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`).join('')
const delta = (text: string) => ({
  type: 'response.output_text.delta',
  item_id: 'msg_1',
  output_index: 1,
  content_index: 0,
  delta: text,
  logprobs: [],
})

describe('the request OpenAIResponsesClient builds', () => {
  it('sends a chat to /responses with the system prompt as the first developer message, to be stored nowhere', async () => {
    api.reply(200, response([said('Hi.')]))
    await client().chat([{ role: 'system', content: 'Be brief.' }, ...hello], [])

    expect(api.last.method).toBe('POST')
    expect(api.last.path).toBe('/responses')
    expect(api.last.headers.authorization).toBe('Bearer sk-test')
    expect(api.last.headers['content-type']).toBe('application/json')
    expect(api.last.body).toEqual({
      model: 'built-with',
      input: [
        { role: 'developer', content: 'Be brief.' },
        { role: 'user', content: 'hello' },
      ],
      store: false,
      reasoning: { effort: 'low' },
      max_output_tokens: 25000,
    })
  })

  it('declares each tool as a function with strict off, so a schema reaches the model as its MCP server wrote it', async () => {
    // An optional field and no additionalProperties: what strict mode rewrites.
    const schema = {
      type: 'object',
      properties: { repo: { type: 'string' }, state: { type: 'string', enum: ['open', 'closed'] } },
      required: ['repo'],
    }
    const tools: ToolSpec[] = [{ name: 'mcp__github__list_issues', description: 'List issues in a repository', schema }]
    api.reply(200, response([said('Hi.')]))
    await client().chat(hello, tools)
    expect(api.last.body.tools).toEqual([
      { type: 'function', name: 'mcp__github__list_issues', description: 'List issues in a repository', parameters: schema, strict: false },
    ])
  })

  it('sends a follow-up step with the last reply exactly as OpenAI sent it, then each result under its call id', async () => {
    const raw = [thought, said('Checking both.'), call('a', 'get_weather', '{"city":"Paris"}'), call('b', 'read_file', '{"path":"notes.md"}')]
    const messages: Msg[] = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Is it warm in Rome?' },
      { role: 'assistant', content: 'Yes, 24C.' },
      { role: 'user', content: 'And Paris? Check my notes too.' },
      {
        role: 'assistant',
        content: 'Checking both.',
        toolCalls: [
          { id: 'call_a', name: 'get_weather', input: { city: 'Paris' } },
          { id: 'call_b', name: 'read_file', input: { path: 'notes.md' } },
        ],
        raw,
      },
      { role: 'tool', id: 'call_a', name: 'get_weather', content: '18C, clear', isError: false },
      { role: 'tool', id: 'call_b', name: 'read_file', content: 'no such file', isError: true },
    ]
    api.reply(200, response([said('18C in Paris, and no notes.')]))
    await client().chat(messages, [])
    expect(api.last.body.input).toEqual([
      { role: 'developer', content: 'Be brief.' },
      { role: 'user', content: 'Is it warm in Rome?' },
      // An earlier reply, marked as the answer it was.
      { role: 'assistant', phase: 'final_answer', content: 'Yes, 24C.' },
      { role: 'user', content: 'And Paris? Check my notes too.' },
      // The reasoning item among them, its encrypted content untouched.
      ...raw,
      { type: 'function_call_output', call_id: 'call_a', output: '18C, clear' },
      // An MCP server's error can read like any other text, and the item has
      // no field to say the call failed.
      { type: 'function_call_output', call_id: 'call_b', output: 'Error: no such file' },
    ])
  })

  it('rebuilds a turn that called tools and comes without raw as commentary and its calls', async () => {
    const messages: Msg[] = [
      ...hello,
      { role: 'assistant', content: 'Checking.', toolCalls: [{ id: 'call_a', name: 'get_weather', input: { city: 'Paris' } }] },
      { role: 'tool', id: 'call_a', name: 'get_weather', content: '18C', isError: false },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_b', name: 'get_time', input: {} }] },
      { role: 'tool', id: 'call_b', name: 'get_time', content: '09:00', isError: false },
    ]
    api.reply(200, response([said('Done.')]))
    await client().chat(messages, [])
    expect(api.last.body.input).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', phase: 'commentary', content: 'Checking.' },
      { type: 'function_call', call_id: 'call_a', name: 'get_weather', arguments: '{"city":"Paris"}' },
      { type: 'function_call_output', call_id: 'call_a', output: '18C' },
      { type: 'function_call', call_id: 'call_b', name: 'get_time', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_b', output: '09:00' },
    ])
  })

  it('asks for the model named for this one call instead of the one it was built with', async () => {
    api.reply(200, response([said('Hi.')]))
    await client().chat(hello, [], { model: 'just-this-once' })
    expect(api.last.body.model).toBe('just-this-once')
  })

  it('asks for a stream only when someone is listening for text', async () => {
    api.stream([stream(delta('Hi.'), { type: 'response.completed', response: response([said('Hi.')]) })])
    await client().chat(hello, [], { onText: () => {} })
    expect(api.last.body.stream).toBe(true)
  })
})

describe('reading a whole reply', () => {
  it('reads the text, and keeps every output item to send back as it came', async () => {
    // Text from two messages runs on, as their pieces would when streamed.
    const output = [thought, said('It is 18C '), { ...said('and clear.'), id: 'msg_2' }]
    api.reply(200, response(output))
    expect(await client().chat(hello, [])).toEqual({ text: 'It is 18C and clear.', toolCalls: [], stop: 'end', raw: output })
  })

  it('reads each call under its call_id, and passes arguments that are not JSON on rather than crashing', async () => {
    api.reply(200, response([thought, call('a', 'get_weather', '{"city":"Paris"}'), call('b', 'get_weather', '{"city":"Ro')]))
    const reply = await client().chat(hello, [])
    expect(reply.toolCalls).toEqual([
      { id: 'call_a', name: 'get_weather', input: { city: 'Paris' } },
      { id: 'call_b', name: 'get_weather', input: { __unparsed: '{"city":"Ro' } },
    ])
    expect(reply.stop).toBe('tools')
  })

  it('says why the reply ended, for every ending OpenAI documents', async () => {
    const incomplete = (reason: string) => ({ status: 'incomplete', incomplete_details: { reason } })
    const endings: [string, object, string][] = [
      ['an answer', response([said('Done.')]), 'end'],
      ['a call', response([thought, call('a', 'get_weather', '{}')]), 'tools'],
      ['a refusal', response([refusal]), 'refusal'],
      // Cut off in the middle of a call, which must not run on half its arguments.
      ['the output cap', response([call('a', 'get_weather', '{"ci')], incomplete('max_output_tokens')), 'length'],
      ['the content filter', response([], incomplete('content_filter')), 'filtered'],
      ['max_messages', response([], incomplete('max_messages')), 'other'],
      ['steered', response([], incomplete('steered')), 'other'],
      // Only a background request is ever answered in these states.
      ['queued', response([], { status: 'queued' }), 'other'],
      ['in progress', response([], { status: 'in_progress' }), 'other'],
      ['cancelled', response([], { status: 'cancelled' }), 'other'],
    ]
    for (const [what, body, stop] of endings) {
      api.reply(200, body)
      expect((await client().chat(hello, [])).stop, what).toBe(stop)
    }
  })

  it('makes a refusal the text of the reply, since it is all the person gets', async () => {
    api.reply(200, response([refusal]))
    expect(await client().chat(hello, [])).toMatchObject({ text: 'I can’t help with that.', stop: 'refusal' })
  })

  it('rejects with OpenAI’s own words when a reply comes back failed', async () => {
    api.reply(200, response([], { status: 'failed', error: { code: 'server_error', message: 'The model failed to generate a response.' } }))
    await expect(client().chat(hello, [])).rejects.toThrow('openai-api: The model failed to generate a response.')
  })
})

describe('reading a streamed reply', () => {
  const streamed = async (pieces: string[]) => {
    const deltas: string[] = []
    api.stream(pieces)
    const reply = await client().chat(hello, [], { onText: (d) => deltas.push(d) })
    return { deltas, reply }
  }

  // Reasoning, a sentence, then a call whose arguments arrive in pieces, in
  // the order the function-calling guide shows.
  const output = [thought, said('Checking the weather.'), call('a', 'get_weather', '{"city":"Paris"}')]
  const events = [
    { type: 'response.created', response: response([], { status: 'in_progress' }) },
    { type: 'response.in_progress', response: response([], { status: 'in_progress' }) },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
    { type: 'response.output_item.done', output_index: 0, item: thought },
    { type: 'response.output_item.added', output_index: 1, item: { ...said(''), status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: 'msg_1', output_index: 1, content_index: 0, part: said('').content[0] },
    delta('Checking '),
    delta('the weather.'),
    { type: 'response.output_text.done', item_id: 'msg_1', output_index: 1, content_index: 0, text: 'Checking the weather.', logprobs: [] },
    { type: 'response.content_part.done', item_id: 'msg_1', output_index: 1, content_index: 0, part: said('Checking the weather.').content[0] },
    { type: 'response.output_item.done', output_index: 1, item: said('Checking the weather.') },
    { type: 'response.output_item.added', output_index: 2, item: { ...call('a', 'get_weather', ''), status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_a', output_index: 2, delta: '{"ci' },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_a', output_index: 2, delta: 'ty":"Paris"}' },
    { type: 'response.function_call_arguments.done', item_id: 'fc_a', output_index: 2, arguments: '{"city":"Paris"}' },
    { type: 'response.output_item.done', output_index: 2, item: call('a', 'get_weather', '{"city":"Paris"}') },
  ]
  const full = stream(...events, { type: 'response.completed', response: response(output) })
  const whole = {
    text: 'Checking the weather.',
    toolCalls: [{ id: 'call_a', name: 'get_weather', input: { city: 'Paris' } }],
    stop: 'tools',
    raw: output,
  }

  it('hands on each piece of text, and reads text and calls from the closing event like a whole reply', async () => {
    const { deltas, reply } = await streamed([full])
    expect(deltas).toEqual(['Checking ', 'the weather.'])
    expect(reply).toEqual(whole)
  })

  it('reads the same reply with no event lines, since each event’s data names its type', async () => {
    const { deltas, reply } = await streamed([full.replace(/^event: .*\n/gm, '')])
    expect(deltas).toEqual(['Checking ', 'the weather.'])
    expect(reply).toEqual(whole)
  })

  it('hands each piece on while the rest of the reply is still on its way', async () => {
    // A server of its own, holding the rest back until the first piece has
    // reached onText, or for two seconds. A client that kept the text until
    // the reply was whole would put "rest sent" first.
    const order: string[] = []
    let heard = () => {}
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(stream(delta('Hello')))
      void new Promise<void>((r) => {
        heard = r
        setTimeout(r, 2000)
      }).then(() => {
        order.push('rest sent')
        res.end(stream(delta(' there'), { type: 'response.completed', response: response([said('Hello there')]) }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const onText = (d: string) => {
        order.push(d)
        heard()
      }
      const reply = await new OpenAIResponsesClient({ apiKey: 'sk-test', model: 'built-with', baseUrl }).chat(hello, [], { onText })
      expect(order).toEqual(['Hello', 'rest sent', ' there'])
      expect(reply.text).toBe('Hello there')
    } finally {
      server.close()
    }
  })

  it('streams a refusal as text, and says it was one', async () => {
    const piece = (d: string) => ({ type: 'response.refusal.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: d })
    const { deltas, reply } = await streamed([
      stream(piece('I can’t '), piece('help with that.'), { type: 'response.completed', response: response([refusal]) }),
    ])
    expect(deltas).toEqual(['I can’t ', 'help with that.'])
    expect(reply).toMatchObject({ text: 'I can’t help with that.', stop: 'refusal' })
  })

  it('takes response.incomplete as an ending too, and reads it as a cut-off', async () => {
    const cut = response([said('So far')], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })
    const { reply } = await streamed([stream(delta('So far'), { type: 'response.incomplete', response: cut })])
    expect(reply).toMatchObject({ text: 'So far', stop: 'length' })
  })

  it('rejects when the stream closes before its closing event, rather than passing half a reply off as whole', async () => {
    // What is left when a server dies mid-reply: a call with part of its arguments.
    api.stream([full.slice(0, full.indexOf('event: response.function_call_arguments.done'))])
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toThrow('openai-api closed the stream before the reply was complete')
  })

  it('says the same when the connection drops part-way, where fetch itself says only "terminated"', async () => {
    const deltas: string[] = []
    api.stream([stream(delta('Checking '))], true)
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow(
      'openai-api closed the stream before the reply was complete',
    )
    expect(deltas).toEqual(['Checking '])
  })

  it('rejects with OpenAI’s own words when an error event arrives after the stream began', async () => {
    const deltas: string[] = []
    api.stream([stream(delta('Checking '), { type: 'error', code: 'server_error', message: 'The server had an error while processing your request.', param: null })])
    await expect(client().chat(hello, [], { onText: (d) => deltas.push(d) })).rejects.toThrow(
      'openai-api: The server had an error while processing your request.',
    )
    expect(deltas).toEqual(['Checking '])
  })

  it('reads OpenAI’s words from an error event that nests them, as its own servers send it and its SDK reads it', async () => {
    // openai-node's tests call this nesting the real one; the reference page
    // shows the fields flat, as the test above sends them.
    const error = { type: 'server_error', code: 'server_error', message: 'The server had an error while processing your request.', param: null }
    api.stream([stream(delta('Checking '), { type: 'error', error })])
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toThrow(
      'openai-api: The server had an error while processing your request.',
    )
  })

  it('reads the reply from the items finished on the way when the closing event leaves its output out', async () => {
    // openai-node rebuilds a closing event whose output is null or missing
    // from the response.output_item.done events, in output_index order.
    const bare = { type: 'response.completed', response: response(output, { output: null }) }
    const { deltas, reply } = await streamed([stream(...events, bare)])
    expect(deltas).toEqual(['Checking ', 'the weather.'])
    expect(reply).toEqual(whole)
  })

  it('rejects with OpenAI’s own words when the stream ends in response.failed', async () => {
    const failed = response([], { status: 'failed', error: { code: 'server_error', message: 'The model failed to generate a response.' } })
    api.stream([stream({ type: 'response.failed', response: failed })])
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toThrow('openai-api: The model failed to generate a response.')
  })

  it('reads a refused request as one even though a stream was asked for', async () => {
    api.reply(401, { error: { message: 'Incorrect API key provided' } })
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toMatchObject({ status: 401, kind: 'auth' })
  })
})

describe('a request OpenAI refuses', () => {
  it('reads a refused key as auth, and the key is nowhere in what it says', async () => {
    api.reply(401, { error: { message: 'Incorrect API key provided' } })
    const err = await client().chat(hello, []).catch((e) => e)
    expect(err).toMatchObject({ status: 401, kind: 'auth' })
    expect(inspect(err, { depth: 9 })).not.toContain('sk-test')
  })

  it('reads a rate limit and an account out of credit both as a limit, which the hint for a limit covers', async () => {
    for (const error of [
      { message: 'Slow down', type: 'rate_limit_error', code: 'slow_down' },
      { message: 'Credit balance exhausted', type: 'insufficient_quota', code: 'credit_balance_exhausted' },
    ]) {
      api.reply(429, { error })
      await expect(client().chat(hello, []), error.code).rejects.toMatchObject({ status: 429, kind: 'limit' })
    }
  })

  it('reads a reply that failed on a rate limit after a 200 as a limit, whole or streamed, since its words need not say so', async () => {
    // The code and words of openai-node's own fixture for this failure.
    const error = { type: 'invalid_request_error', code: 'rate_limit_exceeded', message: 'The model is currently over capacity.', param: 'input' }
    api.reply(200, response([], { status: 'failed', error }))
    await expect(client().chat(hello, [])).rejects.toMatchObject({ kind: 'limit', message: 'openai-api: The model is currently over capacity.' })
    api.stream([stream({ type: 'error', error })])
    await expect(client().chat(hello, [], { onText: () => {} })).rejects.toMatchObject({ kind: 'limit' })
  })

  it('does not blame the key for a 403, which OpenAI sends to a country it does not serve', async () => {
    api.reply(403, { error: { message: 'Country, region, or territory not supported' } })
    await expect(client().chat(hello, [])).rejects.toMatchObject({
      status: 403,
      kind: 'other',
      message: expect.stringContaining('Country, region, or territory not supported'),
    })
  })

  it('leaves any other refusal for the loop to classify from its words', async () => {
    api.reply(400, { error: { message: "Invalid 'input[2].call_id'", type: 'invalid_request_error' } })
    const err = await client().chat(hello, []).catch((e) => e)
    expect(err.status).toBe(400)
    expect(err.kind).toBeUndefined()
  })
})

describe('the openai spec', () => {
  it('builds the Responses client under the name bot.toml uses, on gpt-6.2-sol until told otherwise', () => {
    const c = openai.client({ apiKey: 'sk-test', model: openai.defaultModel })
    expect(c).toBeInstanceOf(OpenAIResponsesClient)
    expect(c.name).toBe('openai-api')
    expect(openai).toMatchObject({ id: 'openai-api', keyEnv: 'OPENAI_API_KEY', defaultModel: 'gpt-6.2-sol' })
  })

  it('lists only the models this client can chat with tools on, the default first', async () => {
    const ids = [
      'gpt-4o',
      'gpt-4.1',
      'gpt-4o-transcribe',
      'gpt-4o-mini-tts',
      'o3',
      'chat-latest',
      'gpt-5.2',
      'gpt-5.2-2025-12-11',
      'gpt-5-pro',
      'gpt-5.2-pro',
      'gpt-6-luna',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-image-2.6-flare',
      'gpt-realtime-2.1',
      'gpt-audio-1.5',
      'gpt-live-1.1',
      'gpt-transcribe',
      'text-embedding-3-large',
      'omni-moderation-latest',
      'whisper-1',
      'tts-1',
    ]
    api.reply(200, { object: 'list', data: ids.map((id) => ({ id, object: 'model', created: 1686935002, owned_by: 'openai', shutdown_date: null })) })
    expect(await openai.verify({ apiKey: 'sk-test', baseUrl: base })).toEqual(['gpt-6.2-sol', 'gpt-5.2', 'gpt-5.2-2025-12-11', 'gpt-6-luna', 'gpt-6.2-astra'])
    expect(api.last).toMatchObject({ method: 'GET', path: '/models' })
    expect(api.last.headers.authorization).toBe('Bearer sk-test')

    // Without the default, the rest keep the order OpenAI gave them.
    api.reply(200, { object: 'list', data: ['gpt-6-luna', 'gpt-5.2'].map((id) => ({ id, object: 'model' })) })
    expect(await openai.verify({ apiKey: 'sk-test', baseUrl: base })).toEqual(['gpt-6-luna', 'gpt-5.2'])
  })

  it('rejects a refused key as auth, and a 403 as something no other key would fix', async () => {
    api.reply(401, { error: { message: 'Incorrect API key provided' } })
    const err = await openai.verify({ apiKey: 'sk-test-refused', baseUrl: base }).catch((e) => e)
    expect(err).toMatchObject({ status: 401, kind: 'auth' })
    expect(inspect(err, { depth: 9 })).not.toContain('sk-test-refused')

    api.reply(403, { error: { message: 'Country, region, or territory not supported' } })
    await expect(openai.verify({ apiKey: 'sk-test', baseUrl: base })).rejects.toMatchObject({ status: 403, kind: 'other' })
  })

  it('rejects as other when OpenAI cannot be reached, which no key would fix', async () => {
    const fetchImpl = async () => Promise.reject(new TypeError('fetch failed'))
    await expect(openai.verify({ apiKey: 'sk-test', baseUrl: base, fetchImpl })).rejects.toMatchObject({
      kind: 'other',
      message: 'openai-api could not be reached',
    })
  })
})
