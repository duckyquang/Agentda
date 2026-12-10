import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { anthropic, apiAdapter, gemini, type ModelClient, type Msg, ollamaAdapter, ollamaModels, ollamaToolModels, openai, PROVIDERS, providerSpec, xai } from '../src/index'
import { OllamaClient } from '../src/ollama'
import { MockApi } from './mock'

// The registry against a local mock (./mock.ts). No vendor is called: there is
// no API key on this machine to call one with. Every vendor body below is
// hand-written (synthetic, not a recording) to the shape that vendor's docs
// give for its models list and for a refused key, so what a real key gets back
// is still unproven. The recordings are fixtures/ollama-native-*, described
// in ollama.test.ts.

const api = new MockApi()
let base = ''
beforeAll(async () => {
  base = await api.listen()
})
afterAll(() => api.close())

// An address nothing answers on.
const nowhere = async () => {
  const gone = new MockApi()
  const url = await gone.listen()
  await gone.close()
  return url
}

describe('provider registry', () => {
  it('lists the keyed providers under the names bot.toml already uses', () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(['anthropic-api', 'openai-api', 'gemini-api', 'xai-api'])
    expect(PROVIDERS.map((p) => p.keyEnv)).toEqual(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY'])
    expect(providerSpec('gemini-api')).toBe(gemini)
    // Ollama takes no key, so there is nothing to bring one for.
    expect(providerSpec('ollama')).toBeUndefined()
  })

  it('builds an adapter under the provider’s name, on its default model until told otherwise', () => {
    const built: unknown[] = []
    const client: ModelClient = { name: 'stub', chat: async () => ({ text: '', toolCalls: [] }) }
    const spec = { ...openai, client: (o: unknown) => (built.push(o), client) }

    // The runner looks adapters up by the name in bot.toml, not the client's.
    expect(apiAdapter(spec, { apiKey: 'sk-test' }).name).toBe('openai-api')
    apiAdapter(spec, { apiKey: 'sk-test', model: 'another', baseUrl: base })
    expect(built).toEqual([
      { apiKey: 'sk-test', model: openai.defaultModel, baseUrl: undefined },
      { apiKey: 'sk-test', model: 'another', baseUrl: base },
    ])
  })

  it('every provider’s client talks to the address it is given and takes a model for one call', async () => {
    const said = (j: any) => j.model
    const cases = [
      { spec: anthropic, reply: { content: [{ type: 'text', text: 'hi' }] }, model: said },
      { spec: openai, reply: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] }] }, model: said },
      { spec: xai, reply: { choices: [{ message: { role: 'assistant', content: 'hi' } }] }, model: said },
      // Gemini names the model in the path, not the body.
      { spec: gemini, reply: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] }, model: () => api.last.path.match(/models\/([^:]+):/)?.[1] },
    ]
    for (const { spec, reply, model } of cases) {
      const client = spec.client({ apiKey: 'test-key', model: spec.defaultModel, baseUrl: base })
      api.reply(200, reply)
      expect((await client.chat([{ role: 'user', content: 'hello' }], [])).text, spec.id).toBe('hi')
      expect(model(api.last.body), spec.id).toBe(spec.defaultModel)

      api.reply(200, reply)
      await client.chat([{ role: 'user', content: 'hello' }], [], { model: 'just-this-once' })
      expect(model(api.last.body), spec.id).toBe('just-this-once')
    }
  })
})

describe('checking a key', () => {
  // Anthropic, OpenAI and Gemini each pin how they list models in their own
  // test file. xAI has no file of its own.
  it('asks xAI for its models the way the OpenAI-compatible API does, and returns their ids', async () => {
    api.reply(200, { object: 'list', data: [{ id: 'model-a', object: 'model' }, { id: 'model-b', object: 'model' }] })
    expect(await xai.verify({ apiKey: 'test-key', baseUrl: base })).toEqual(['model-a', 'model-b'])
    expect(api.last).toMatchObject({ method: 'GET', path: '/models' })
    expect(api.last.headers.authorization).toBe('Bearer test-key')
  })

  it('rejects a refused key as auth, whichever status that vendor refuses with', async () => {
    api.reply(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    await expect(anthropic.verify({ apiKey: 'bad', baseUrl: base })).rejects.toMatchObject({ status: 401, kind: 'auth' })

    api.reply(401, { error: { message: 'Incorrect API key provided' } })
    await expect(openai.verify({ apiKey: 'bad', baseUrl: base })).rejects.toMatchObject({ status: 401, kind: 'auth' })

    // Gemini says 400 for a bad key, the status of any malformed request.
    api.reply(400, {
      error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
    })
    await expect(gemini.verify({ apiKey: 'bad', baseUrl: base })).rejects.toMatchObject({ status: 400, kind: 'auth' })
  })

  it('tells a key that is over its limit from one that is refused', async () => {
    api.reply(429, { error: { message: 'You exceeded your current quota' } })
    await expect(openai.verify({ apiKey: 'test-key', baseUrl: base })).rejects.toMatchObject({ status: 429, kind: 'limit' })
  })

  it('rejects with no status when the service cannot be reached, in words a person can read', async () => {
    const offline = openai.verify({ apiKey: 'test-key', baseUrl: await nowhere() })
    await expect(offline).rejects.toMatchObject({ kind: 'other', message: 'openai-api could not be reached' })
    await expect(offline).rejects.not.toHaveProperty('status')

    // The same through an injected fetch, which is how a caller adds a timeout.
    const fetchImpl = async () => Promise.reject(new TypeError('fetch failed'))
    await expect(gemini.verify({ apiKey: 'test-key', fetchImpl })).rejects.toMatchObject({ kind: 'other', message: 'gemini could not be reached' })
  })

  it('keeps a key it could not even send out of the error, where a log would pick it up', async () => {
    // fetch will not send a header with a line break in it, and the error it
    // throws instead quotes that header in full.
    for (const spec of PROVIDERS) {
      const err = await spec.verify({ apiKey: 'secret-first-line\nsecond-line', baseUrl: base }).catch((e) => e)
      expect(err.message, spec.id).toMatch(/ could not be reached$/)
      expect(inspect(err, { depth: 9 }), spec.id).not.toContain('secret-first-line')
    }
  })
})

describe('a request that fetch refuses or cannot deliver', () => {
  const hello: Msg[] = [{ role: 'user', content: 'hello' }]

  it('says the provider could not be reached, where fetch itself says only "fetch failed"', async () => {
    const baseUrl = await nowhere()
    for (const spec of PROVIDERS) {
      const client = spec.client({ apiKey: 'test-key', model: spec.defaultModel, baseUrl })
      await expect(client.chat(hello, []), spec.id).rejects.toThrow(/ could not be reached$/)
    }
  })

  it('says the provider sent nothing for 5 minutes when fetch gave up waiting, not that it could not be reached', async () => {
    // What fetch threw on this Mac (Node 22.22.0) when a local server sent
    // nothing for 300 s: once before the headers, once partway through a
    // reply. Either is a model busy or stuck on a long reply, not one gone.
    const timeout = (message: string, cause: string, code: string) => Object.assign(new TypeError(message), { cause: Object.assign(new Error(cause), { code }) })
    const noHeaders = async () => Promise.reject(timeout('fetch failed', 'Headers Timeout Error', 'UND_ERR_HEADERS_TIMEOUT'))
    const stalled = async () => new Response(new ReadableStream({ pull: (c) => c.error(timeout('terminated', 'Body Timeout Error', 'UND_ERR_BODY_TIMEOUT')) }))
    // A refusal whose body never comes, which each client reads whole.
    const refusedStalled = async () => new Response((await stalled()).body, { status: 503 })
    const clients = [...PROVIDERS.map((spec) => spec.client({ apiKey: 'test-key', model: spec.defaultModel, baseUrl: base })), new OllamaClient({ baseUrl: base, model: 'm' })]
    for (const reply of [noHeaders, stalled, refusedStalled]) {
      vi.stubGlobal('fetch', reply)
      try {
        for (const client of clients) {
          // Streamed, as every turn of the loop is.
          await expect(client.chat(hello, [], { onText: () => {} }), `${client.name}, ${reply.name}`).rejects.toThrow(
            `${client.name} sent nothing for 5 minutes, so the request was given up`,
          )
          // And read whole, as a reply is when nothing listens for its text.
          await expect(client.chat(hello, []), `${client.name}, ${reply.name}, whole`).rejects.toThrow(
            `${client.name} sent nothing for 5 minutes, so the request was given up`,
          )
        }
      } finally {
        vi.unstubAllGlobals()
      }
    }
    // A key check reads its list whole too, and a refusal of it.
    for (const spec of PROVIDERS) {
      for (const fetchImpl of [stalled, refusedStalled]) {
        await expect(spec.verify({ apiKey: 'test-key', baseUrl: base, fetchImpl }), `${spec.id}, ${fetchImpl.name}`).rejects.toThrow(
          / sent nothing for 5 minutes, so the request was given up$/,
        )
      }
    }
  })

  it('keeps the key out of what a failed turn says, because the chat shows it', async () => {
    // The header fetch quotes back, as in verify. Gemini's key rides in the
    // address, and there it is an address that does not parse that is quoted.
    for (const spec of PROVIDERS) {
      const baseUrl = spec === gemini ? 'not an address' : base
      const client = spec.client({ apiKey: 'secret-first-line\nsecond-line', model: spec.defaultModel, baseUrl })
      const err = await client.chat(hello, []).catch((e) => e)
      expect(err.message, spec.id).toMatch(/ could not be reached$/)
      expect(inspect(err, { depth: 9 }), spec.id).not.toContain('secret-first-line')
    }
  })
})

describe('ollama', () => {
  const tags = readFileSync(join(__dirname, 'fixtures', 'ollama-native-tags.json'), 'utf8')
  const stream = readFileSync(join(__dirname, 'fixtures', 'ollama-native-text.ndjson'), 'utf8')

  it('lists the models a local server has pulled, from Ollama’s own list', async () => {
    api.reply(200, tags)
    expect(await ollamaModels(base)).toEqual(['gemma4:latest', 'gemma2:latest', 'qwen2.5:72b', 'llama3.1:8b', 'qwen2.5-coder:14b', 'llama3.2:latest'])
    expect(api.last).toMatchObject({ method: 'GET', path: '/api/tags' })
  })

  it('answers undefined when nothing is listening, or when what is listening is not Ollama', async () => {
    expect(await ollamaModels(await nowhere())).toBeUndefined()
    api.reply(404, 'not found')
    expect(await ollamaModels(base)).toBeUndefined()
  })

  it('stops waiting after 2 s for a server that takes the connection and never answers', async () => {
    const hung = createServer(() => {})
    await new Promise<void>((r) => hung.listen(0, '127.0.0.1', r))
    try {
      expect(await ollamaModels(`http://127.0.0.1:${(hung.address() as AddressInfo).port}`)).toBeUndefined()
    } finally {
      hung.closeAllConnections()
      hung.close()
    }
  }, 3_000)

  it('finds the server whether or not its address ends in the /v1 that OLLAMA_URL used to carry', async () => {
    for (const url of [`${base}/v1`, `${base}/v1/`, `${base}/`]) {
      api.reply(200, tags)
      expect(await ollamaModels(url), url).toContain('llama3.1:8b')
      expect(api.last.path, url).toBe('/api/tags')

      api.stream([stream])
      for await (const ev of ollamaAdapter({ baseUrl: url }).startTurn('hello')) void ev
      expect(api.last.path, url).toBe('/api/chat')
    }
  })

  it('takes its address, model, context and reply cap from OLLAMA_URL, OLLAMA_MODEL, OLLAMA_NUM_CTX and OLLAMA_NUM_PREDICT when given none', async () => {
    // The address as the daemon has always been given it, /v1 and all.
    vi.stubEnv('OLLAMA_URL', `${base}/v1`)
    vi.stubEnv('OLLAMA_MODEL', 'from-the-env')
    vi.stubEnv('OLLAMA_NUM_CTX', '8192')
    vi.stubEnv('OLLAMA_NUM_PREDICT', '1024')
    try {
      api.stream([stream])
      const adapter = ollamaAdapter()
      expect(adapter.name).toBe('ollama')
      let text = ''
      for await (const ev of adapter.startTurn('hello')) if (ev.type === 'text') text += ev.text
      expect(text).toBe('Pineapple')
      expect(api.last).toMatchObject({ path: '/api/chat', body: { model: 'from-the-env', options: { num_ctx: 8192, num_predict: 1024 } } })
      expect(api.last.headers.authorization).toBeUndefined()

      api.reply(200, tags)
      expect(await ollamaModels()).toContain('llama3.1:8b')
      expect(api.last.path).toBe('/api/tags')

      // What the caller passes still wins over the environment.
      api.stream([stream])
      for await (const ev of ollamaAdapter({ model: 'asked-for', numCtx: 4096, numPredict: 512 }).startTurn('hello')) void ev
      expect(api.last.body).toMatchObject({ model: 'asked-for', options: { num_ctx: 4096, num_predict: 512 } })

      // A context nobody set is the client's own, and so is one below 1,
      // which Ollama would take as 4 tokens without a word. A reply cap below
      // 1 would be no cap at all.
      for (const v of ['', '-1']) {
        vi.stubEnv('OLLAMA_NUM_CTX', v)
        vi.stubEnv('OLLAMA_NUM_PREDICT', v)
        api.stream([stream])
        for await (const ev of ollamaAdapter().startTurn('hello')) void ev
        expect(api.last.body.options, v).toEqual({ num_ctx: 32768, num_predict: 4096 })
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('which local models can use tools', () => {
  // What /api/show said of each model pulled on this Mac (Ollama 0.33.2,
  // 2026-12-10), cut down to the one field read here: the rest of each reply
  // is the model file, its licence and its tensors, 50 to 160 KB.
  const shown: Record<string, string[]> = {
    'gemma4:latest': ['completion', 'vision', 'audio', 'tools', 'thinking'],
    'gemma2:latest': ['completion'],
    'qwen2.5:72b': ['completion', 'tools'],
    'llama3.1:8b': ['completion', 'tools'],
    'qwen2.5-coder:14b': ['completion', 'tools', 'insert'],
    'llama3.2:latest': ['completion', 'tools'],
  }
  const pulled = Object.keys(shown)

  // An /api/show that answers for each model by name, after a pause, so
  // replies to requests made at once can arrive in any order.
  const show = async (answer: (model: string) => [number, unknown], pause = 0) => {
    const asked: string[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const { model } = JSON.parse(body)
        asked.push(`${req.method} ${req.url} ${model}`)
        const [status, reply] = answer(model)
        setTimeout(() => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(reply))
        }, pause)
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const close = () => {
      server.closeAllConnections()
      server.close()
    }
    return { url, asked, close }
  }
  const real = (model: string): [number, unknown] =>
    shown[model] ? [200, { capabilities: shown[model] }] : [404, { error: `model '${model}' not found` }]

  it('names the pulled models that can call tools, by what the server says of each', async () => {
    const s = await show(real)
    try {
      expect(await ollamaToolModels(pulled, `${s.url}/v1`)).toEqual(['gemma4:latest', 'qwen2.5:72b', 'llama3.1:8b', 'qwen2.5-coder:14b', 'llama3.2:latest'])
      expect(s.asked.sort()).toEqual(pulled.map((m) => `POST /api/show ${m}`).sort())
      // Nothing to ask about, nothing that can.
      expect(await ollamaToolModels([], s.url)).toEqual([])
    } finally {
      s.close()
    }
  })

  it('asks about every model at once, so six that take 0.8 s each are told within the 2 s', async () => {
    // One at a time, these would take 4.8 s.
    const s = await show(real, 800)
    try {
      expect(await ollamaToolModels(pulled, s.url)).toHaveLength(5)
    } finally {
      s.close()
    }
  })

  it('answers undefined when it cannot tell, rather than call a model it knows nothing of one that lacks tools', async () => {
    expect(await ollamaToolModels(pulled, await nowhere())).toBeUndefined()

    // A server too old to say what its models can do.
    const old = await show(() => [200, { modelfile: '# Modelfile', parameters: '', template: '{{ .Prompt }}' }])
    // A model it does not know, such as one removed since the list was read.
    const gone = await show((m) => (m === 'gemma2:latest' ? [404, { error: `model '${m}' not found` }] : real(m)))
    // And one it says has no capabilities at all.
    const none = await show((m) => (m === 'gemma2:latest' ? [200, { capabilities: [] }] : real(m)))
    try {
      for (const s of [old, gone, none]) expect(await ollamaToolModels(pulled, s.url)).toBeUndefined()
    } finally {
      for (const s of [old, gone, none]) s.close()
    }
  })

  it('stops waiting after 2 s for a server that takes the connection and never answers', async () => {
    const hung = createServer(() => {})
    await new Promise<void>((r) => hung.listen(0, '127.0.0.1', r))
    try {
      expect(await ollamaToolModels(pulled, `http://127.0.0.1:${(hung.address() as AddressInfo).port}`)).toBeUndefined()
    } finally {
      hung.closeAllConnections()
      hung.close()
    }
  }, 3_000)
})
