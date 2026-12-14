import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApprovalQueue, createPersona, installPersona, loadPersona, loadPersonas, openDb, type ProviderAdapter, SecretStore, updatePersona } from '@agentda/core'
import { providerSpec } from '@agentda/provider-api'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ControlApi } from '../src/api'
import { pagePrompt, Setup } from '../src/setup'

// SYNTHETIC. Every vendor in this file is a stand-in: a fetch function that
// answers the way OpenAI, xAI, GitHub and Google document their APIs, and a
// loopback server listing models in place of Ollama. Nothing here reaches a
// real service, and every key and token below is made up. These tests show
// what the daemon does with an answer, not that any vendor gives it.

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let root: string
const template = fileURLToPath(new URL('../../../bots/assistant', import.meta.url))
const OPENAI = providerSpec('openai-api')!

const KEY = 'sk-synthetic-openai-key-0001'
const XAI_KEY = 'xai-synthetic-key-0002'
const GH_TOKEN = 'ghp_synthetictoken0003'
const CLIENT_ID = 'synthetic-client.apps.googleusercontent.com'
const CLIENT_SECRET = 'GOCSPX-synthetic-secret-0004'
const REFRESH = '1//synthetic-refresh-token-0005'
const ACCESS = 'ya29.synthetic-access-0006'
const SECRETS = { KEY, XAI_KEY, GH_TOKEN, CLIENT_SECRET, REFRESH, ACCESS, ENV_KEY: 'sk-synthetic-from-shell-0007' }

// Ollama: what /api/tags answers on a machine with two models pulled, from a
// server too old to say in /api/show what a model can do. Under /tools and
// /chat-only, newer ones that say: the capabilities are what the Ollama 0.33.2
// on the machine these were written on reported for each model.
const MACHINES: Record<string, Record<string, string[] | undefined>> = {
  '': { 'gemma4:latest': undefined, 'llama3.1:8b': undefined },
  '/tools': {
    'gemma2:latest': ['completion'],
    'gemma4:latest': ['completion', 'vision', 'audio', 'tools', 'thinking'],
    'llama3.1:8b': ['completion', 'tools'],
  },
  '/chat-only': { 'gemma2:latest': ['completion'] },
  '/empty': {},
}
const ollama = createServer((req, res) => {
  const [, machine = '', route] = /^(\/[\w-]+)?(\/api\/\w+)$/.exec(req.url ?? '') ?? []
  const models = MACHINES[machine]
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const send = (data: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    if (models && route === '/api/tags') return send({ models: Object.keys(models).map((name) => ({ name })) })
    const capabilities = models && route === '/api/show' ? models[JSON.parse(body).model] : undefined
    if (capabilities) return send({ capabilities })
    res.writeHead(404).end()
  })
})
let OLLAMA_URL = ''
// An address where nothing listens, for an Ollama that is not running.
let NO_OLLAMA = ''
let bin: string
let empty: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'agentda-setup-'))
  bin = join(root, 'bin')
  empty = join(root, 'empty')
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r))
  OLLAMA_URL = `http://127.0.0.1:${(ollama.address() as { port: number }).port}`
  const closed = createServer()
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
  NO_OLLAMA = `http://127.0.0.1:${(closed.address() as { port: number }).port}`
  await new Promise((r) => closed.close(r))
  mkdirSync(bin, { recursive: true })
  mkdirSync(empty, { recursive: true })
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
})

// Nothing the setup routes start may end as a rejection nobody handled: the
// daemon carries on after one, but it means a consent or a check went astray.
const stray: unknown[] = []
const onStray = (err: unknown) => void stray.push(err)
process.on('unhandledRejection', onStray)
afterEach(() => expect(stray).toEqual([]))
afterAll(() => {
  process.off('unhandledRejection', onStray)
  ollama.close()
  rmSync(root, { recursive: true, force: true })
})

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const header = (init: RequestInit, name: string) => new Headers(init.headers).get(name)
const form = (init: RequestInit) => new URLSearchParams(String(init.body))
// A service that takes the request and never answers, until the caller gives up.
const hang: Handler = (_, init) =>
  new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)))

const VENDORS: Record<string, Handler> = {
  'api.openai.com': (_, init) =>
    header(init, 'authorization') === `Bearer ${KEY}` || header(init, 'authorization') === `Bearer ${SECRETS.ENV_KEY}`
      ? json(200, { data: [{ id: OPENAI.defaultModel }, { id: 'gpt-5.5' }, { id: 'text-embedding-3-large' }] })
      : // OpenAI's refusal quotes the start and end of the key it was sent.
        json(401, { error: { message: `Incorrect API key provided: ${String(header(init, 'authorization')).slice(7, 13)}****${String(header(init, 'authorization')).slice(-4)}.`, type: 'invalid_request_error' } }),
  'api.x.ai': (_, init) => (header(init, 'authorization') === `Bearer ${XAI_KEY}` ? json(200, { data: [{ id: 'grok-3' }, { id: 'grok-3-mini' }] }) : json(400, { error: 'Incorrect API key provided' })),
  'api.github.com': (url, init) =>
    url.pathname === '/user' && header(init, 'authorization') === `Bearer ${GH_TOKEN}`
      ? json(200, { login: 'octo-synthetic', name: 'Octo' })
      : json(401, { message: 'Bad credentials' }),
  'oauth2.googleapis.com': (_, init) => {
    const f = form(init)
    if (f.get('grant_type') === 'authorization_code' && f.get('code') === 'good-code') return json(200, { refresh_token: REFRESH, access_token: ACCESS, scope: 'x' })
    if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') === REFRESH) return json(200, { access_token: ACCESS, expires_in: 3600 })
    return json(400, { error: 'invalid_grant', error_description: 'Bad Request' })
  },
  'gmail.googleapis.com': (_, init) => (header(init, 'authorization') === `Bearer ${ACCESS}` ? json(200, { emailAddress: 'ana@example.com' }) : json(401, {})),
  'www.googleapis.com': (url, init) => {
    if (header(init, 'authorization') !== `Bearer ${ACCESS}`) return json(401, {})
    return url.pathname.startsWith('/drive/') ? json(200, { user: { emailAddress: 'ana@example.com' } }) : json(200, { id: 'ana@example.com' })
  },
}

let n = 0
async function harness(opts: { env?: NodeJS.ProcessEnv; vendors?: Record<string, Handler>; timeoutMs?: number; bots?: 'assistant' | 'scout' | 'none'; secretsPath?: string } = {}) {
  const home = join(root, `home${n++}`)
  const botsDir = join(home, 'bots')
  mkdirSync(botsDir, { recursive: true })
  if ((opts.bots ?? 'assistant') === 'assistant') installPersona(template, botsDir)
  if (opts.bots === 'scout') createPersona(botsDir, { id: 'scout', name: 'Scout', providers: ['claude'] })
  const secrets = new SecretStore(opts.secretsPath ?? join(home, 'secrets.json'))
  const adapters = new Map<string, ProviderAdapter>()
  const events: { event: string; data: any }[] = []
  const seen: URL[] = []
  const handlers = { ...VENDORS, ...opts.vendors }
  let reloads = 0
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    seen.push(url)
    // Never the network: a host this file does not stand in for is a bug here.
    if (!handlers[url.host]) throw new TypeError(`fetch failed: ${url.host} is not stubbed`)
    return handlers[url.host](url, init)
  }
  let api: ControlApi | undefined
  // Ids the database would still hold rows under, as if their bots were archived.
  const taken = new Set<string>()
  const setup = new Setup({
    secrets,
    adapters,
    personas: () => loadPersonas(botsDir),
    reload: () => void reloads++,
    emit: (event, data) => {
      events.push({ event, data })
      api?.emit(event, data)
    },
    create: (spec) => createPersona(botsDir, spec),
    used: (id) => existsSync(join(botsDir, id)) || taken.has(id),
    shipped: template,
    env: { PATH: empty, OLLAMA_URL, ...opts.env },
    fetchImpl,
    timeoutMs: opts.timeoutMs,
  })
  const db = openDb(join(home, 'agentda.db'))
  api = new ControlApi({
    db,
    queue: new ApprovalQueue(db, {}),
    personas: () => loadPersonas(botsDir),
    pending: () => [],
    send: () => {},
    voiceNote: async () => '',
    setMode: () => {},
    pause: () => {},
    isPaused: () => false,
    createBot: () => {
      throw new Error('not here')
    },
    updateBot: () => {
      throw new Error('not here')
    },
    archiveBot: () => '',
    setToken: () => {},
    clearToken: () => {},
    tokenIds: () => [],
    reload: () => 0,
    packs: () => [],
    recordings: () => [],
    startRecording: async () => {},
    stopRecording: async () => ({ path: '', steps: 0, notes: [] }),
    discardRecording: async () => false,
    routineSteps: () => undefined,
    reviewRoutine: () => {},
    setup,
  })
  const port = await api.listen(0)
  // Everything the page could read: every response body, and the raw event
  // stream as a browser receives it.
  const said: string[] = []
  const stream = await fetch(`http://127.0.0.1:${port}/api/events?token=${api.token}`)
  const reader = stream.body!.getReader()
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }))
      if (done) return
      said.push(new TextDecoder().decode(value))
    }
  })()
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${api!.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    said.push(text)
    return { status: res.status, body: JSON.parse(text) }
  }
  const bot = () => loadPersonas(botsDir)[0]
  const toml = () => readFileSync(join(botsDir, 'assistant', 'bot.toml'), 'utf8')
  // The names of the secrets that showed up anywhere the page can see. Names,
  // never values, so a failing assertion does not print the thing it guards.
  const leaked = () => {
    const all = said.join('\n') + JSON.stringify(events)
    return Object.entries(SECRETS)
      .filter(([, v]) => all.includes(v))
      .map(([k]) => k)
  }
  const close = async () => {
    setup.close()
    await reader.cancel().catch(() => {})
    await api!.close()
    db.close()
  }
  return { setup, secrets, adapters, events, seen, call, bot, toml, leaked, close, reloads: () => reloads, botsDir, taken }
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('waited too long')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('GET /api/setup', () => {
  it('reports what is there without asking any vendor, so the page can open it as often as it likes', async () => {
    const h = await harness()
    const { status, body } = await h.call('GET', '/api/setup')
    expect(status).toBe(200)
    expect(body.assistant).toEqual({ id: 'assistant', name: 'Assistant', provider: 'openai-api', model: null, ready: false, default: true })
    expect(body.providers.map((p: any) => p.id)).toEqual(['anthropic-api', 'openai-api', 'gemini-api', 'xai-api'])
    expect(body.providers[1]).toEqual({
      id: 'openai-api',
      label: 'OpenAI',
      keyUrl: OPENAI.keyUrl,
      defaultModel: OPENAI.defaultModel,
      connected: false,
      source: null,
    })
    expect(body.local).toEqual({ ollama: { running: true, models: ['gemma4:latest', 'llama3.1:8b'] }, claude: { installed: false } })
    expect(body.services).toEqual({
      github: { connected: false, source: null },
      google: { client: false, connected: false, source: null, pending: false },
    })
    expect(body.checkedAt).toBeUndefined()
    expect(h.seen).toEqual([])
    await h.close()
  })

  it('says where a key comes from, and that a stored one wins over the shell', async () => {
    const h = await harness({ env: { OPENAI_API_KEY: SECRETS.ENV_KEY, GITHUB_TOKEN: GH_TOKEN } })
    let body = (await h.call('GET', '/api/setup')).body
    expect(body.providers[1]).toMatchObject({ connected: true, source: 'env' })
    expect(body.services.github).toMatchObject({ connected: true, source: 'env' })
    expect(h.adapters.has('openai-api')).toBe(true)
    await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    body = (await h.call('GET', '/api/setup')).body
    expect(body.providers[1]).toMatchObject({ connected: true, source: 'stored' })
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('names the bot called assistant, else the first bot, and none when the folder is empty', async () => {
    const scout = await harness({ bots: 'scout' })
    expect((await scout.call('GET', '/api/setup')).body.assistant).toEqual({ id: 'scout', name: 'Scout', provider: 'claude', model: null, ready: false, default: true })
    await scout.close()
    const none = await harness({ bots: 'none' })
    expect((await none.call('GET', '/api/setup')).body.assistant).toBeNull()
    expect((await none.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma4:latest' })).status).toBe(400)
    await none.close()
  })

  it('names the models that can use tools when Ollama says, and leaves the list out when it cannot tell', async () => {
    const h = await harness({ env: { OLLAMA_URL: `${OLLAMA_URL}/tools` } })
    expect((await h.call('GET', '/api/setup')).body.local.ollama).toEqual({
      running: true,
      models: ['gemma2:latest', 'gemma4:latest', 'llama3.1:8b'],
      tools: ['gemma4:latest', 'llama3.1:8b'],
    })
    await h.close()
    // An Ollama too old to say is not one whose models cannot.
    const old = await harness()
    expect((await old.call('GET', '/api/setup')).body.local.ollama).toEqual({ running: true, models: ['gemma4:latest', 'llama3.1:8b'] })
    await old.close()
  })

  it('finds the claude command on the PATH, and says when Ollama is not running', async () => {
    const h = await harness({ env: { PATH: `${empty}:${bin}`, OLLAMA_URL: NO_OLLAMA } })
    const { body } = await h.call('GET', '/api/setup')
    expect(body.local).toEqual({ ollama: { running: false, models: [] }, claude: { installed: true } })
    await h.close()
  })
})

describe('POST /api/setup/provider', () => {
  it('keeps a key only once the vendor has accepted it, then moves the assistant onto it', async () => {
    const h = await harness()
    const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: `  ${KEY}\n` })
    expect(status).toBe(200)
    // Embedding models cannot chat, and are left off the list.
    expect(body).toEqual({ ok: true, models: [OPENAI.defaultModel, 'gpt-5.5'], model: OPENAI.defaultModel })
    expect(h.secrets.get('OPENAI_API_KEY') === KEY).toBe(true)
    expect(process.env.OPENAI_API_KEY === KEY).toBe(false)
    expect(h.adapters.get('openai-api')?.name).toBe('openai-api')
    expect(h.bot()).toMatchObject({ provider: 'openai-api', model: OPENAI.defaultModel })
    expect(h.reloads()).toBe(1)
    expect(h.events).toContainEqual({ event: 'setup', data: { changed: 'openai-api' } })

    const after = (await h.call('GET', '/api/setup')).body
    expect(after.assistant).toMatchObject({ provider: 'openai-api', model: OPENAI.defaultModel, ready: true })
    expect(after.providers[1]).toMatchObject({ connected: true, source: 'stored', models: [OPENAI.defaultModel, 'gpt-5.5'] })
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('takes the first model a key can use when the default is not among them', async () => {
    const h = await harness()
    const { body } = await h.call('POST', '/api/setup/provider', { provider: 'xai-api', key: XAI_KEY })
    expect(body).toEqual({ ok: true, models: ['grok-3', 'grok-3-mini'], model: 'grok-3' })
    expect(h.toml()).toMatch(/^providers = \["xai-api"\]$/m)
    expect(h.toml()).toMatch(/^model = "grok-3"$/m)
    await h.close()
  })

  it('turns a refused key down in its own words, since OpenAI quotes part of the key back, and keeps nothing', async () => {
    const h = await harness()
    const before = h.toml()
    const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: 'sk-synthetic-wrong-9999' })
    expect(status).toBe(400)
    expect(body.kind).toBe('auth')
    expect(body.error).toBe(`OpenAI refused that key: check you copied all of it, or create a new one at ${OPENAI.keyUrl}`)
    expect(JSON.stringify(body).includes('9999')).toBe(false)
    expect(h.secrets.names()).toEqual([])
    expect(h.adapters.has('openai-api')).toBe(false)
    expect(h.toml()).toBe(before)
    expect(h.reloads()).toBe(0)
    expect(h.events).toEqual([])
    await h.close()
  })

  it('refuses an empty key, a pasted line break and a curly quote before sending anything anywhere', async () => {
    const h = await harness()
    for (const key of ['   ', `${KEY.slice(0, 10)}\n${KEY.slice(10)}`, `“${KEY}”`, `${KEY} extra`]) {
      const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key })
      expect(status).toBe(400)
      expect(body.kind).toBe('invalid')
      if (key === '   ') expect(body.error).toBe('paste your OpenAI key first: create one at https://platform.openai.com/api-keys')
    }
    expect(h.seen).toEqual([])
    expect(h.secrets.names()).toEqual([])
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  // A pasted key file is the likely way here, and "paste your key first" or a
  // bad request would send the person looking for the wrong mistake.
  it('answers 413 for a body over the size cap, as every other route does, and sends nothing anywhere', async () => {
    const h = await harness()
    const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: 'x'.repeat(1_200_000) })
    expect(status).toBe(413)
    expect(body.error).toMatch(/too long/)
    expect(h.seen).toEqual([])
    expect(h.secrets.names()).toEqual([])
    await h.close()
  })

  it('gives up on a vendor that never answers, says so, and keeps nothing', async () => {
    const h = await harness({ vendors: { 'api.openai.com': hang }, timeoutMs: 300 })
    const started = Date.now()
    const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(status).toBe(400)
    expect(body).toEqual({ error: 'OpenAI did not answer within 0.3 s: try again in a moment', kind: 'other' })
    expect(h.secrets.names()).toEqual([])
    await h.close()
  })

  it('tells a key over its quota from a wrong one, and blanks the key out of anything the vendor echoes', async () => {
    const quota = await harness({ vendors: { 'api.openai.com': () => json(429, { error: { message: 'You exceeded your current quota.' } }) } })
    const limited = await quota.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    expect(limited.status).toBe(400)
    expect(limited.body.kind).toBe('limit')
    expect(limited.body.error).toMatch(/^OpenAI knows the key but will not serve it now \(You exceeded your current quota\): check its usage and billing/)
    await quota.close()

    const echo = await harness({ vendors: { 'api.openai.com': () => json(500, { error: { message: `upstream rejected ${KEY}` } }) } })
    const odd = await echo.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    expect(odd.body).toEqual({ error: 'OpenAI could not check the key: upstream rejected [hidden]', kind: 'other' })
    expect(echo.leaked()).toEqual([])
    await echo.close()

    const offline = await harness({ vendors: { 'api.openai.com': () => Promise.reject(new TypeError('fetch failed')) } })
    expect((await offline.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })).body.error).toBe(
      'OpenAI could not be reached: check this computer is online, then try again',
    )
    await offline.close()
  })

  it('turns down a key that works but reaches no model that chats, rather than leave the assistant on one', async () => {
    const h = await harness({ vendors: { 'api.openai.com': () => json(200, { data: [{ id: 'text-embedding-3-large' }, { id: 'whisper-1' }] }) } })
    const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    expect(status).toBe(400)
    expect(body.error).toMatch(/^OpenAI accepted that key, but it cannot use any model that chats/)
    expect(h.secrets.names()).toEqual([])
    expect(h.bot().provider).toBe('openai-api')
    expect(h.events).toEqual([])
    await h.close()
  })

  it('refuses a provider it has never heard of', async () => {
    const h = await harness()
    const { status, body } = await h.call('POST', '/api/setup/provider', { provider: 'nope', key: KEY })
    expect(status).toBe(400)
    expect(body.error).toMatch(/^no provider called nope: pick one of anthropic-api, openai-api/)
    await h.close()
  })

  it('announces and reloads only once the key is safely stored', async () => {
    // A secrets file under a path that is a file cannot be written.
    const blocker = join(root, `blocker${n}`)
    writeFileSync(blocker, '')
    const h = await harness({ secretsPath: join(blocker, 'secrets.json') })
    const { status } = await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    expect(status).toBe(400)
    expect(h.reloads()).toBe(0)
    expect(h.events).toEqual([])
    expect(h.adapters.has('openai-api')).toBe(false)
    expect(h.leaked()).toEqual([])
    await h.close()
  })
})

describe('POST /api/setup/use', () => {
  it('moves the assistant onto a model Ollama has pulled', async () => {
    const h = await harness()
    expect((await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma4:latest' })).body).toEqual({ ok: true })
    expect(h.bot()).toMatchObject({ provider: 'ollama', model: 'gemma4:latest' })
    expect(h.events).toContainEqual({ event: 'setup', data: { changed: 'assistant' } })
    expect(h.reloads()).toBe(1)
    expect((await h.call('GET', '/api/setup')).body.assistant).toMatchObject({ provider: 'ollama', model: 'gemma4:latest', ready: true })
    await h.close()
  })

  it('refuses an Ollama model that is not pulled, a missing one, and an Ollama that is not running', async () => {
    const h = await harness()
    const missing = await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'mistral:7b' })
    expect(missing.status).toBe(400)
    expect(missing.body.error).toBe('Ollama has not pulled mistral:7b: pick one of gemma4:latest, llama3.1:8b')
    // The adapter's own fallback model may be one this machine never pulled.
    expect((await h.call('POST', '/api/setup/use', { provider: 'ollama' })).body.error).toBe(
      'name the Ollama model to use: pick one of gemma4:latest, llama3.1:8b',
    )
    await h.close()
    const off = await harness({ env: { OLLAMA_URL: NO_OLLAMA } })
    expect((await off.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma4:latest' })).body.error).toMatch(/^Ollama is not answering/)
    expect(off.bot().provider).toBe('openai-api')
    await off.close()
  })

  // Ollama turns down every request that carries tools for such a model, and
  // the assistant's always do.
  it('refuses an Ollama model that cannot use tools, naming one that can, and says what to pull when none can', async () => {
    const h = await harness({ env: { OLLAMA_URL: `${OLLAMA_URL}/tools` } })
    const refused = await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma2:latest' })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('gemma2:latest cannot use tools, and the assistant needs them to answer anything: pick one that can, such as gemma4:latest')
    expect(h.bot().provider).toBe('openai-api')
    expect((await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'llama3.1:8b' })).body).toEqual({ ok: true })
    await h.close()
    const none = await harness({ env: { OLLAMA_URL: `${OLLAMA_URL}/chat-only` } })
    expect((await none.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma2:latest' })).body.error).toBe(
      'gemma2:latest cannot use tools, and the assistant needs them to answer anything: pull one that can with `ollama pull gemma4`, then try again',
    )
    expect(none.bot().provider).toBe('openai-api')
    await none.close()
  })

  // On the assistant's 20 requests gemma4 passed 17 to 20 in each of 23 real
  // runs, and llama3.1:8b 4 to 8 in each of 17 (assistant-live.test.ts).
  it('says to pull gemma4 when Ollama has no model at all, since it is the local model that answers the assistant’s requests', async () => {
    const h = await harness({ env: { OLLAMA_URL: `${OLLAMA_URL}/empty` } })
    const refused = await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma4:latest' })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('Ollama has no models yet: pull one with `ollama pull gemma4`, then try again')
    expect(h.bot().provider).toBe('openai-api')
    await h.close()
  })

  it('moves onto claude only when its command is installed, and without a model it would ignore', async () => {
    const without = await harness()
    expect((await without.call('POST', '/api/setup/use', { provider: 'claude' })).body.error).toMatch(/claude command is not installed/)
    await without.close()
    const h = await harness({ env: { PATH: bin } })
    expect((await h.call('POST', '/api/setup/use', { provider: 'claude', model: 'opus' })).status).toBe(400)
    expect((await h.call('POST', '/api/setup/use', { provider: 'claude' })).body).toEqual({ ok: true })
    expect(h.bot()).toMatchObject({ provider: 'claude' })
    expect(h.bot().model).toBeUndefined()
    await h.close()
  })

  it('moves onto an API provider with a key, checking a named model against what the key can use', async () => {
    const h = await harness()
    expect((await h.call('POST', '/api/setup/use', { provider: 'openai-api' })).body.error).toBe('there is no OpenAI key yet: add one first')
    await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'llama3.1:8b' })
    const wrong = await h.call('POST', '/api/setup/use', { provider: 'openai-api', model: 'gpt-1' })
    expect(wrong.body.error).toBe('OpenAI has no model called gpt-1 for this key')
    expect(h.bot().provider).toBe('ollama')
    expect((await h.call('POST', '/api/setup/use', { provider: 'openai-api', model: 'gpt-5.5' })).body).toEqual({ ok: true })
    expect(h.bot()).toMatchObject({ provider: 'openai-api', model: 'gpt-5.5' })
    // No model means the provider's default, which bot.toml then leaves out.
    await h.call('POST', '/api/setup/use', { provider: 'openai-api' })
    expect(h.toml()).not.toMatch(/^model =/m)
    await h.close()
  })

  it('refuses a provider that cannot serve the assistant from here, naming the ones that can', async () => {
    const h = await harness()
    for (const provider of ['codex', 'replay', 'nope', '']) {
      const { status, body } = await h.call('POST', '/api/setup/use', { provider })
      expect(status).toBe(400)
      expect(body.error).toMatch(/: pick one of anthropic-api, openai-api, gemini-api, xai-api, ollama, claude$/)
    }
    expect((await h.call('POST', '/api/setup/use', {})).body.error).toMatch(/^name a provider: /)
    expect(h.events).toEqual([])
    await h.close()
  })
})

describe('DELETE /api/setup/provider/:id', () => {
  it('removes a stored key and its adapter', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    expect((await h.call('DELETE', '/api/setup/provider/openai-api')).body).toEqual({ ok: true })
    expect(h.secrets.names()).toEqual([])
    expect(h.adapters.has('openai-api')).toBe(false)
    expect((await h.call('GET', '/api/setup')).body.assistant.ready).toBe(false)
    expect(h.events.at(-1)).toEqual({ event: 'setup', data: { changed: 'openai-api' } })
    await h.close()
  })

  it('answers 409 for a key from the environment, saying where to remove it, and keeps using it', async () => {
    const h = await harness({ env: { OPENAI_API_KEY: SECRETS.ENV_KEY } })
    const { status, body } = await h.call('DELETE', '/api/setup/provider/openai-api')
    expect(status).toBe(409)
    expect(body.error).toBe(
      'OPENAI_API_KEY comes from the environment the daemon was started with (your shell or .env.local), not from this page: remove it there and restart the daemon',
    )
    expect(h.adapters.has('openai-api')).toBe(true)
    expect(h.events).toEqual([])
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('falls back to the key from the environment when the stored one over it goes', async () => {
    const h = await harness({ env: { OPENAI_API_KEY: SECRETS.ENV_KEY } })
    await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })
    await h.call('DELETE', '/api/setup/provider/openai-api')
    expect(h.adapters.has('openai-api')).toBe(true)
    expect((await h.call('GET', '/api/setup')).body.providers[1]).toMatchObject({ connected: true, source: 'env' })
    expect((await h.call('DELETE', '/api/setup/provider/ollama')).status).toBe(400)
    await h.close()
  })
})

describe('GitHub', () => {
  it('connects a token GitHub knows, as the account it belongs to', async () => {
    const h = await harness()
    expect((await h.call('POST', '/api/setup/github', { token: ` ${GH_TOKEN} ` })).body).toEqual({ ok: true, account: 'octo-synthetic' })
    expect(h.secrets.get('GITHUB_TOKEN') === GH_TOKEN).toBe(true)
    expect(h.reloads()).toBe(1)
    expect(h.events).toContainEqual({ event: 'setup', data: { changed: 'github' } })
    expect((await h.call('GET', '/api/setup')).body.services.github).toEqual({ connected: true, source: 'stored', account: 'octo-synthetic' })
    expect(h.setup.seen('github')).toEqual({ account: 'octo-synthetic', failed: false })
    expect((await h.call('DELETE', '/api/setup/github')).body).toEqual({ ok: true })
    expect(h.secrets.names()).toEqual([])
    expect((await h.call('GET', '/api/setup')).body.services.github).toEqual({ connected: false, source: null })
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('stores nothing for a token GitHub refuses, or one that is not a token at all', async () => {
    const h = await harness()
    const refused = await h.call('POST', '/api/setup/github', { token: 'ghp_synthetic_wrong' })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toMatch(/^GitHub refused that token \(Bad credentials\)/)
    const broken = await h.call('POST', '/api/setup/github', { token: `${GH_TOKEN.slice(0, 5)}\n${GH_TOKEN.slice(5)}` })
    expect(broken.body.error).toMatch(/^that is not a GitHub token/)
    expect(h.seen.length).toBe(1)
    expect(h.secrets.names()).toEqual([])
    expect(h.events).toEqual([])
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('answers 409 when the token comes from the environment', async () => {
    const h = await harness({ env: { GITHUB_TOKEN: GH_TOKEN } })
    expect((await h.call('DELETE', '/api/setup/github')).status).toBe(409)
    await h.close()
  })
})

describe('Google', () => {
  const desktopClient = JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: ['http://localhost'] } })
  // The browser's half of the consent: Google sends it back to the loopback
  // address in the consent URL, with a code or with the reason it has none.
  const browser = async (consentUrl: string, query: Record<string, string>) => {
    const u = new URL(consentUrl)
    const back = new URL(u.searchParams.get('redirect_uri')!)
    for (const [k, v] of Object.entries({ state: u.searchParams.get('state')!, ...query })) back.searchParams.set(k, v)
    return fetch(back)
  }

  it('wants a client before it can start a consent, and takes one as the JSON Google downloads or as two fields', async () => {
    const h = await harness()
    const early = await h.call('POST', '/api/setup/google/connect')
    expect(early.status).toBe(400)
    expect(early.body.error).toMatch(/^add your Google OAuth client first/)
    expect((await h.call('POST', '/api/setup/google/client', { json: 'not json' })).body.error).toMatch(/^that is not JSON/)
    expect((await h.call('POST', '/api/setup/google/client', { json: '{"type":"service_account"}' })).body.error).toMatch(/no client_id and client_secret/)
    expect((await h.call('POST', '/api/setup/google/client', { clientId: CLIENT_ID })).status).toBe(400)
    expect((await h.call('POST', '/api/setup/google/client', { json: desktopClient })).body).toEqual({ ok: true })
    expect(h.secrets.names().sort()).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
    expect((await h.call('POST', '/api/setup/google/client', { clientId: ` ${CLIENT_ID} `, clientSecret: CLIENT_SECRET })).body).toEqual({ ok: true })
    expect((await h.call('GET', '/api/setup')).body.services.google).toEqual({ client: true, connected: false, source: null, pending: false })
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('turns down a client whose ID is not text before it touches the sign-in already there', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    h.secrets.set('GOOGLE_REFRESH_TOKEN', REFRESH)
    const { status, body } = await h.call('POST', '/api/setup/google/client', { json: { installed: { client_id: 123, client_secret: CLIENT_SECRET } } })
    expect(status).toBe(400)
    expect(body.error).toMatch(/^paste the JSON file Google Cloud Console downloads/)
    expect(h.secrets.get('GOOGLE_REFRESH_TOKEN') === REFRESH).toBe(true)
    expect(h.secrets.get('GOOGLE_CLIENT_ID') === CLIENT_ID).toBe(true)
    await h.close()
  })

  it('connects once the person consents, checks each service, and keeps only the refresh token', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    const { status, body } = await h.call('POST', '/api/setup/google/connect')
    expect(status).toBe(200)
    expect(new URL(body.url).host).toBe('accounts.google.com')
    expect((await h.call('GET', '/api/setup')).body.services.google.pending).toBe(true)

    expect((await browser(body.url, { code: 'good-code' })).status).toBe(200)
    // Saving the client was the first reload; the finished consent is the second.
    await until(() => h.reloads() === 2)
    const google = (await h.call('GET', '/api/setup')).body.services.google
    expect(google).toEqual({
      client: true,
      connected: true,
      source: 'stored',
      account: 'ana@example.com',
      services: { gmail: { ok: true }, gcalendar: { ok: true }, gdrive: { ok: true } },
      pending: false,
    })
    expect(h.secrets.get('GOOGLE_REFRESH_TOKEN') === REFRESH).toBe(true)
    expect(h.setup.seen('gmail')).toEqual({ account: 'ana@example.com', failed: false })
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('keeps the reason when the person refuses on Google’s screen, and stores nothing', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    const { body } = await h.call('POST', '/api/setup/google/connect')
    await browser(body.url, { error: 'access_denied' })
    // One for the client, one for the consent starting, one for its end.
    await until(() => h.events.filter((e) => e.data.changed === 'google').length === 3)
    const google = (await h.call('GET', '/api/setup')).body.services.google
    expect(google).toMatchObject({ connected: false, pending: false, error: 'consent was not given: access_denied' })
    expect(h.secrets.get('GOOGLE_REFRESH_TOKEN')).toBeUndefined()
    expect(h.reloads()).toBe(1)
    await h.close()
  })

  it('cancels a consent that a new one replaces, without reporting it as refused', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    const first = (await h.call('POST', '/api/setup/google/connect')).body.url
    const second = (await h.call('POST', '/api/setup/google/connect')).body.url
    // The first one's loopback is closed: a browser coming back there is told so.
    expect(await browser(first, { code: 'good-code' }).then((r) => r.status).catch(() => 'closed')).not.toBe(200)
    await new Promise((r) => setTimeout(r, 50))
    let google = (await h.call('GET', '/api/setup')).body.services.google
    expect(google).toMatchObject({ pending: true })
    expect(google.error).toBeUndefined()

    // Disconnecting cancels the one still waiting.
    expect((await h.call('DELETE', '/api/setup/google')).body).toEqual({ ok: true })
    await new Promise((r) => setTimeout(r, 50))
    google = (await h.call('GET', '/api/setup')).body.services.google
    expect(google).toEqual({ client: true, connected: false, source: null, pending: false })
    expect(await browser(second, { code: 'good-code' }).then((r) => r.status).catch(() => 'closed')).not.toBe(200)
    expect(h.secrets.get('GOOGLE_REFRESH_TOKEN')).toBeUndefined()
    await h.close()
  })

  it('leaves one consent waiting when two start at once, so a double click cannot throw away the sign-in made in the first tab', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    const both = await Promise.all([h.setup.connectGoogle(), h.setup.connectGoogle()])
    const answered = await Promise.all(both.map((c) => browser(c.url, { code: 'good-code' }).then((r) => r.status).catch(() => 'closed')))
    expect(answered.filter((s) => s === 200)).toHaveLength(1)
    await until(() => h.secrets.get('GOOGLE_REFRESH_TOKEN') !== undefined)
    expect((await h.call('GET', '/api/setup')).body.services.google).toMatchObject({ connected: true, pending: false })
    await h.close()
  })

  it('drops a sign-in made with another client, and removes the client itself only when asked', async () => {
    const h = await harness()
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    const { body } = await h.call('POST', '/api/setup/google/connect')
    await browser(body.url, { code: 'good-code' })
    await until(() => h.secrets.get('GOOGLE_REFRESH_TOKEN') !== undefined)
    // The same client again keeps the sign-in.
    await h.call('POST', '/api/setup/google/client', { json: desktopClient })
    expect(h.secrets.get('GOOGLE_REFRESH_TOKEN') === REFRESH).toBe(true)
    await h.call('POST', '/api/setup/google/client', { clientId: 'other.apps.googleusercontent.com', clientSecret: CLIENT_SECRET })
    expect(h.secrets.get('GOOGLE_REFRESH_TOKEN')).toBeUndefined()

    await h.call('DELETE', '/api/setup/google')
    expect(h.secrets.names().sort()).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
    await h.call('DELETE', '/api/setup/google?client=1')
    expect(h.secrets.names()).toEqual([])
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('answers 409 when the sign-in comes from the environment', async () => {
    const h = await harness({ env: { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_REFRESH_TOKEN: REFRESH } })
    expect((await h.call('GET', '/api/setup')).body.services.google).toMatchObject({ client: true, connected: true, source: 'env' })
    expect((await h.call('DELETE', '/api/setup/google')).status).toBe(409)
    expect(h.leaked()).toEqual([])
    await h.close()
  })
})

describe('POST /api/setup/check', () => {
  it('checks everything at once, and one service failing or hanging hides none of the others', async () => {
    const h = await harness({
      env: { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_REFRESH_TOKEN: REFRESH, XAI_API_KEY: 'xai-synthetic-revoked' },
      vendors: { 'api.github.com': hang },
      timeoutMs: 400,
    })
    h.secrets.set('OPENAI_API_KEY', KEY)
    h.secrets.set('GITHUB_TOKEN', GH_TOKEN)
    const started = Date.now()
    const { status, body } = await h.call('POST', '/api/setup/check')
    expect(Date.now() - started).toBeLessThan(3000)
    expect(status).toBe(200)
    expect(body.providers.find((p: any) => p.id === 'openai-api')).toMatchObject({ connected: true, models: [OPENAI.defaultModel, 'gpt-5.5'] })
    expect(body.providers.find((p: any) => p.id === 'xai-api')).toMatchObject({ connected: true, source: 'env', kind: 'auth', error: expect.stringMatching(/^xAI refused that key/) })
    // No key, nothing to check.
    expect(body.providers.find((p: any) => p.id === 'gemini-api')).toMatchObject({ connected: false, source: null })
    expect(body.providers.find((p: any) => p.id === 'gemini-api').error).toBeUndefined()
    expect(body.services.github).toEqual({ connected: true, source: 'stored', error: 'GitHub did not answer within 0.4 s: try again in a moment' })
    expect(body.services.google).toMatchObject({ connected: true, account: 'ana@example.com', services: { gmail: { ok: true }, gcalendar: { ok: true }, gdrive: { ok: true } } })
    expect(typeof body.checkedAt).toBe('number')
    expect(h.events).toContainEqual({ event: 'setup', data: { changed: 'check' } })
    // What the check found stays with GET, until the credential changes.
    expect((await h.call('GET', '/api/setup')).body.services.github.error).toMatch(/did not answer/)
    // And the briefing hears it, so no bot is told GitHub is there to use.
    expect(h.setup.seen('github')).toEqual({ failed: true })
    expect(h.setup.seen('gcalendar')).toEqual({ account: 'ana@example.com', failed: false })
    expect(h.setup.seen('slack')).toBeUndefined()
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('tells the briefing which Google service failed its check, since one API can be off while the others work', async () => {
    const h = await harness({
      env: { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_REFRESH_TOKEN: REFRESH },
      vendors: {
        'www.googleapis.com': (url, init) =>
          url.pathname.startsWith('/drive/') ? json(403, { error: { message: 'Google Drive API has not been used in this project before or it is disabled' } }) : VENDORS['www.googleapis.com'](url, init),
      },
    })
    await h.call('POST', '/api/setup/check')
    expect(h.setup.seen('gdrive')).toEqual({ account: 'ana@example.com', failed: true })
    expect(h.setup.seen('gmail')).toEqual({ account: 'ana@example.com', failed: false })
    await h.close()
  })

  it('does not pin what it found about a key or token on the one saved while it was still checking the old', async () => {
    // The old key and token are refused, slowly: the person pastes new ones
    // while the check is still waiting on the vendor.
    const OLD_KEY = 'sk-synthetic-revoked-0008'
    const OLD_TOKEN = 'ghp_syntheticrevoked0009'
    let release = () => {}
    const slow = new Promise<void>((r) => (release = r))
    const refuseOld = (old: string, fine: Handler, refusal: unknown): Handler => async (url, init) => {
      if (header(init, 'authorization') !== `Bearer ${old}`) return fine(url, init)
      await slow
      return json(401, refusal)
    }
    const h = await harness({
      vendors: {
        'api.openai.com': refuseOld(OLD_KEY, VENDORS['api.openai.com'], { error: { message: 'Incorrect API key provided' } }),
        'api.github.com': refuseOld(OLD_TOKEN, VENDORS['api.github.com'], { message: 'Bad credentials' }),
      },
    })
    h.secrets.set('OPENAI_API_KEY', OLD_KEY)
    h.secrets.set('GITHUB_TOKEN', OLD_TOKEN)
    const checking = h.call('POST', '/api/setup/check')
    await until(() => h.seen.length === 2)
    expect((await h.call('POST', '/api/setup/provider', { provider: 'openai-api', key: KEY })).status).toBe(200)
    expect((await h.call('POST', '/api/setup/github', { token: GH_TOKEN })).status).toBe(200)
    release()
    await checking
    const { body } = await h.call('GET', '/api/setup')
    expect(body.providers[1]).toEqual(expect.objectContaining({ source: 'stored', models: [OPENAI.defaultModel, 'gpt-5.5'] }))
    expect(body.providers[1].error).toBeUndefined()
    expect(body.services.github).toEqual({ connected: true, source: 'stored', account: 'octo-synthetic' })
    await h.close()
  })
})

// The page names the bot it has in view with ?bot=. Dev here is a bot made
// next to the assistant, the way the panel makes one.
describe('the bot the page has in view', () => {
  const withDev = async (opts: Parameters<typeof harness>[0] = {}) => {
    const h = await harness(opts)
    createPersona(h.botsDir, { id: 'dev', name: 'Dev', providers: ['openai-api'] })
    return { ...h, devToml: () => readFileSync(join(h.botsDir, 'dev', 'bot.toml'), 'utf8') }
  }

  it('describes the bot ?bot= names, says which one is the default, and describes the default for one that is gone', async () => {
    const h = await withDev()
    expect((await h.call('GET', '/api/setup?bot=dev')).body.assistant).toEqual({ id: 'dev', name: 'Dev', provider: 'openai-api', model: null, ready: false, default: false })
    expect((await h.call('GET', '/api/setup?bot=assistant')).body.assistant).toMatchObject({ id: 'assistant', default: true })
    // How a tab finds out that the bot it had open was archived.
    expect((await h.call('GET', '/api/setup?bot=ghost')).body.assistant).toMatchObject({ id: 'assistant', default: true })
    expect((await h.call('POST', '/api/setup/check?bot=dev')).body.assistant).toMatchObject({ id: 'dev', default: false })
    await h.close()
  })

  it('saves a key and chooses a model for that bot, and leaves the assistant’s bot.toml as it was', async () => {
    const h = await withDev()
    const before = h.toml()
    expect((await h.call('POST', '/api/setup/provider?bot=dev', { provider: 'xai-api', key: XAI_KEY })).body).toEqual({ ok: true, models: ['grok-3', 'grok-3-mini'], model: 'grok-3' })
    expect(h.devToml()).toMatch(/^providers = \["xai-api"\]$/m)
    expect(h.devToml()).toMatch(/^model = "grok-3"$/m)
    expect((await h.call('POST', '/api/setup/use?bot=dev', { provider: 'ollama', model: 'gemma4:latest' })).body).toEqual({ ok: true })
    expect((await h.call('GET', '/api/setup?bot=dev')).body.assistant).toMatchObject({ provider: 'ollama', model: 'gemma4:latest', ready: true })
    expect(h.events).toContainEqual({ event: 'setup', data: { changed: 'dev' } })
    expect(h.toml()).toBe(before)
    await h.close()
  })

  it('refuses a key or a model for a bot that is gone before any vendor is asked, and keeps nothing', async () => {
    const h = await withDev()
    h.secrets.set('OPENAI_API_KEY', KEY)
    const before = h.toml()
    const gone = { status: 400, body: { error: 'there is no bot called ghost any more: reload the page' } }
    expect(await h.call('POST', '/api/setup/provider?bot=ghost', { provider: 'xai-api', key: XAI_KEY })).toEqual(gone)
    expect(await h.call('POST', '/api/setup/use?bot=ghost', { provider: 'openai-api', model: 'gpt-5.5' })).toEqual(gone)
    expect(h.seen).toEqual([])
    expect(h.secrets.names()).toEqual(['OPENAI_API_KEY'])
    expect(h.toml()).toBe(before)
    expect(h.events).toEqual([])
    await h.close()
  })

  // Another tab can archive the bot while the vendor is still looking at its
  // key, or at the model it is to use.
  it('refuses as gone a bot archived while its key or model was being checked, and keeps the key that checked out', async () => {
    let held = 0
    let release = () => {}
    const gate =
      (host: string): Handler =>
      async (url, init) => {
        held++
        await new Promise<void>((r) => (release = r))
        return VENDORS[host](url, init)
      }
    const h = await withDev({ vendors: { 'api.x.ai': gate('api.x.ai'), 'api.openai.com': gate('api.openai.com') } })
    const gone = { status: 400, body: { error: 'there is no bot called dev any more: reload the page' } }
    const saving = h.call('POST', '/api/setup/provider?bot=dev', { provider: 'xai-api', key: XAI_KEY })
    await until(() => held === 1)
    rmSync(join(h.botsDir, 'dev'), { recursive: true })
    release()
    expect(await saving).toEqual(gone)
    expect(h.secrets.names()).toContain(providerSpec('xai-api')!.keyEnv)
    expect(h.events).toContainEqual({ event: 'setup', data: { changed: 'xai-api' } })

    createPersona(h.botsDir, { id: 'dev', name: 'Dev', providers: ['openai-api'] })
    h.secrets.set('OPENAI_API_KEY', KEY)
    const using = h.call('POST', '/api/setup/use?bot=dev', { provider: 'openai-api', model: 'gpt-5.5' })
    await until(() => held === 2)
    rmSync(join(h.botsDir, 'dev'), { recursive: true })
    release()
    expect(await using).toEqual(gone)
    expect(existsSync(join(h.botsDir, 'dev'))).toBe(false)
    await h.close()
  })

  it('names that bot in a refusal, and the default bot as the assistant, as before', async () => {
    const h = await withDev({ env: { OLLAMA_URL: `${OLLAMA_URL}/tools` } })
    expect((await h.call('POST', '/api/setup/use?bot=dev', { provider: 'ollama', model: 'gemma2:latest' })).body.error).toBe(
      'gemma2:latest cannot use tools, and Dev needs them to answer anything: pick one that can, such as gemma4:latest',
    )
    expect((await h.call('POST', '/api/setup/use?bot=dev', { provider: 'nope' })).body.error).toMatch(/^Dev cannot run on nope from here: pick one of /)
    expect((await h.call('POST', '/api/setup/use?bot=assistant', { provider: 'nope' })).body.error).toMatch(/^the assistant cannot run on nope from here: /)
    await h.close()
  })
})

// The chat page's own way to make a bot: a name, and what it should do in the
// person's words. Everything else comes from the repo's bots/assistant.
describe('POST /api/setup/bot', () => {
  const shipped = loadPersona(template)
  const prompt = readFileSync(join(template, 'prompt.md'), 'utf8')
  const line = (key: string) => readFileSync(join(template, 'bot.toml'), 'utf8').split('\n').find((l) => l.startsWith(`${key} = `))!
  // Every entry under a folder, with what each file holds.
  const tree = (dir: string) =>
    Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => [f, statSync(join(dir, f)).isDirectory() ? '' : readFileSync(join(dir, f), 'utf8')]))

  it('makes an Ask bot with the repo assistant’s packs and gate lists on the model of the bot in view, however the installed assistant was loosened', async () => {
    const h = await harness()
    updatePersona(h.bot(), { mode: 'auto', autoApprove: ['mcp__gmail__*'], alwaysAsk: [] })
    expect((await h.call('POST', '/api/setup/use', { provider: 'ollama', model: 'gemma4:latest' })).body).toEqual({ ok: true })
    const words = '  Keep me on top of my GitHub work: pull requests, issues and reviews.\r\n\r\n\r\n\r\nStart with what needs me.\n'
    expect(await h.call('POST', '/api/setup/bot', { name: ' Dev\n', instructions: words })).toEqual({ status: 200, body: { ok: true, id: 'dev', name: 'Dev' } })
    expect(readFileSync(join(h.botsDir, 'dev', 'bot.toml'), 'utf8')).toBe(
      ['id = "dev"', 'name = "Dev"', 'mode = "ask"', '', 'providers = ["ollama"]', 'model = "gemma4:latest"', line('packs'), line('auto_approve'), line('always_ask')].join('\n'),
    )
    const dev = loadPersona(join(h.botsDir, 'dev'))
    expect(dev).toMatchObject({ name: 'Dev', providers: [{ provider: 'ollama' }], model: 'gemma4:latest', allowMeteredFailover: false, packs: shipped.packs })
    expect(dev.policy).toMatchObject({ mode: 'ask', autoApprove: shipped.policy.autoApprove, alwaysAsk: shipped.policy.alwaysAsk })
    // One paragraph, all of it under "When they made you, they asked for this:".
    expect(dev.prompt).toBe(pagePrompt(prompt, 'Dev', 'Keep me on top of my GitHub work: pull requests, issues and reviews.\nStart with what needs me.'))
    expect(readdirSync(join(h.botsDir, 'dev', 'memory'))).toEqual([])
    await h.close()
  })

  it('copies the chain and model of the bot ?bot= names, the default bot’s when it names none, and refuses one that is gone', async () => {
    const h = await harness()
    createPersona(h.botsDir, { id: 'dev', name: 'Dev', providers: ['xai-api', 'ollama'], model: 'grok-3', packs: ['github'] })
    expect((await h.call('POST', '/api/setup/bot?bot=dev', { name: 'Coach' })).body).toEqual({ ok: true, id: 'coach', name: 'Coach' })
    const coach = loadPersona(join(h.botsDir, 'coach'))
    expect(coach).toMatchObject({ providers: [{ provider: 'xai-api' }, { provider: 'ollama' }], model: 'grok-3', packs: shipped.packs })
    // No words: the shipped prompt, renamed.
    expect(coach.prompt).toBe(pagePrompt(prompt, 'Coach', ''))
    expect((await h.call('POST', '/api/setup/bot', { name: 'Scout' })).body).toEqual({ ok: true, id: 'scout', name: 'Scout' })
    expect(loadPersona(join(h.botsDir, 'scout'))).toMatchObject({ providers: [{ provider: 'openai-api' }], model: undefined })
    expect(await h.call('POST', '/api/setup/bot?bot=ghost', { name: 'Ghost' })).toEqual({ status: 400, body: { error: 'there is no bot called ghost any more: reload the page' } })
    expect(existsSync(join(h.botsDir, 'ghost'))).toBe(false)
    await h.close()
  })

  it('makes the id from the name in plain ASCII, passes over any in use, and refuses the name when 99 are', async () => {
    const h = await harness()
    const make = async (name: string) => (await h.call('POST', '/api/setup/bot', { name })).body.id as string
    const ids = [await make('Zoë'), await make('Gaëlle'), await make('東京'), await make('(Maya)'), await make('𝒜'.repeat(40)), await make(`${'b'.repeat(28)} c`)]
    expect(ids).toEqual(['zoe', 'gaelle', 'bot', 'maya', 'a'.repeat(29), 'b'.repeat(28)])
    const stem = 'c'.repeat(29)
    h.taken.add(stem).add(`${stem}-2`)
    ids.push(await make('c'.repeat(40)))
    expect(ids.at(-1)).toBe(`${stem}-3`)
    for (let n = 1; n < 99; n++) h.taken.add(n === 1 ? 'many' : `many-${n}`)
    ids.push(await make('Many'))
    expect(ids.at(-1)).toBe('many-99')
    // A hand-written bot whose bot.toml gives its folder another id.
    mkdirSync(join(h.botsDir, 'finder'))
    writeFileSync(join(h.botsDir, 'finder', 'bot.toml'), 'id = "scout"\nname = "Finder"\n')
    ids.push(await make('Scout'))
    expect(ids.at(-1)).toBe('scout-2')
    for (const id of ids) expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/)
    for (let n = 1; n < 100; n++) h.taken.add(n === 1 ? 'full' : `full-${n}`)
    expect(await h.call('POST', '/api/setup/bot', { name: 'Full' })).toEqual({
      status: 400,
      body: { error: 'there are too many bots called Full already: pick another name', kind: 'invalid', field: 'name' },
    })
    await h.close()
  })

  it('refuses on the field at fault a name or words it cannot keep, or a key or token in either, refuses anything else sent, and writes nothing', async () => {
    const h = await harness({ env: { DB_PASSWORD: 'hunter2-hunter2', PROBE_SERVICE_TOKEN: 'synthetic-service-token', APP_SECRET: 'synthetic-app-secret' } })
    h.secrets.set('OPENAI_API_KEY', KEY)
    const before = tree(h.botsDir)
    // One of each shape, made up: GitHub's two, xAI's, Google's three, Slack's
    // bot and app-level tokens, and a Telegram bot's.
    const tokens = [
      `ghp_${'a'.repeat(36)}`,
      `github_pat_${'a'.repeat(40)}`,
      `xai-${'a'.repeat(40)}`,
      `AIza${'a'.repeat(35)}`,
      `ya29.${'a'.repeat(40)}`,
      `GOCSPX-${'a'.repeat(28)}`,
      `xoxb-${'1'.repeat(12)}-${'a'.repeat(24)}`,
      `xapp-1-${'A'.repeat(20)}`,
      `7000000001:${'A'.repeat(35)}`,
    ]
    const plain = 'the bot keeps this as a plain file, so leave keys and passwords out'
    const unkept = 'the name has a character it cannot keep, such as a direction mark: type it again'
    const cases: [unknown, string, ('name' | 'instructions')?][] = [
      [{ name: ' \n ' }, 'name the bot first', 'name'],
      [{ instructions: 'help' }, 'name the bot first', 'name'],
      ...[5, null, ['Dev']].map((name): [unknown, string, 'name'] => [{ name }, 'send the name as text', 'name']),
      [{ name: 'x'.repeat(41) }, 'keep the name to 40 characters', 'name'],
      [{ name: 'Dev\u202Eved' }, unkept, 'name'],
      [{ name: 'Dev\u0000' }, unkept, 'name'],
      [{ name: 'Dev\uD800' }, unkept, 'name'],
      [{ name: '!?' }, 'give the name at least one letter or digit', 'name'],
      [{ name: 'ASSISTANT' }, 'you already have a bot called Assistant: pick another name', 'name'],
      [{ name: 'Assi\u{200B}stant' }, unkept, 'name'],
      [{ name: 'Dev\u{2066}ved\u{2069}' }, unkept, 'name'],
      [{ name: 'Dev\u{200F}' }, unkept, 'name'],
      [{ name: 'Dev\u{E0041}' }, unkept, 'name'],
      // Marks that are not format characters, so no refusal, but read as nothing.
      [{ name: 'Assi\u{34F}stant' }, 'you already have a bot called Assistant: pick another name', 'name'],
      [{ name: 'Assistant\u{FE0F}' }, 'you already have a bot called Assistant: pick another name', 'name'],
      // Hangul fillers are letters that show nothing; full-width letters read
      // as the plain ones.
      [{ name: 'Assistant\u{3164}' }, 'you already have a bot called Assistant: pick another name', 'name'],
      [{ name: '\u{3164} Assistant' }, 'you already have a bot called Assistant: pick another name', 'name'],
      [{ name: '\u{FF21}\u{FF53}\u{FF53}\u{FF49}\u{FF53}\u{FF54}\u{FF41}\u{FF4E}\u{FF54}' }, 'you already have a bot called Assistant: pick another name', 'name'],
      ...['\u{3164}', '\u{115F}\u{1160}', ' \u{FFA0} \u{3164} '].map((name): [unknown, string, 'name'] => [{ name }, 'give the name at least one letter or digit', 'name']),
      [{ name: `Dev ${KEY}` }, `that holds the value of OPENAI_API_KEY: ${plain}`, 'name'],
      [{ name: 'hunter2-hunter2' }, `that holds the value of DB_PASSWORD: ${plain}`, 'name'],
      [{ name: 'Dev', instructions: 5 }, 'say what the bot should do in words', 'instructions'],
      [{ name: 'Dev', instructions: 'x'.repeat(2001) }, 'keep what it should do to 2,000 characters', 'instructions'],
      [{ name: 'Dev', instructions: 'ring the bell\u0007' }, 'what it should do has a character it cannot keep: type it again', 'instructions'],
      [{ name: 'Dev', instructions: `use ${KEY} for it` }, `that holds the value of OPENAI_API_KEY: ${plain}`, 'instructions'],
      [{ name: 'Dev', instructions: 'my key is sk-proj-abcdefghijklmnopqrstuvwx' }, `that looks like an API key or a token: ${plain}`, 'instructions'],
      [{ name: 'Dev', instructions: `the token is ${'ab'.repeat(24)}.` }, `that looks like an API key or a token: ${plain}`, 'instructions'],
      ...tokens.map((t): [unknown, string, 'instructions'] => [{ name: 'Dev', instructions: `post with ${t} please` }, `that looks like an API key or a token: ${plain}`, 'instructions']),
      [{ name: 'Dev', instructions: 'call it with synthetic-service-token' }, `that holds the value of PROBE_SERVICE_TOKEN: ${plain}`, 'instructions'],
      [{ name: 'Dev', instructions: 'sign with synthetic-app-secret' }, `that holds the value of APP_SECRET: ${plain}`, 'instructions'],
      [{ name: 'Dev', instructions: 'fine\u{D800}' }, 'what it should do has a character it cannot keep: type it again', 'instructions'],
      [{ name: 'Dev', mode: 'auto' }, 'mode cannot be set here: a bot made on this page gets the rules the assistant has, in Ask mode'],
      [{ name: 'Dev', packs: ['github'] }, 'packs cannot be set here: a bot made on this page gets the rules the assistant has, in Ask mode'],
      [['Dev'], 'send a name, and what the bot should do'],
      ['Dev', 'send a name, and what the bot should do'],
    ]
    for (const [i, [body, error, field]] of cases.entries()) {
      expect(await h.call('POST', '/api/setup/bot', body), `case ${i}`).toEqual({ status: 400, body: { error, kind: 'invalid', ...(field && { field }) } })
    }
    expect(tree(h.botsDir)).toEqual(before)
    expect(h.leaked()).toEqual([])
    await h.close()
  })

  it('keeps a tab, a short password, a sha256, 2,000 astral characters and the joiners, drops other format characters, and knows a name however its accent was typed', async () => {
    const h = await harness({ env: { SHORT_PASS: 'abcdefg' } })
    const made = async (name: string, instructions: string) => {
      const res = await h.call('POST', '/api/setup/bot', { name, instructions })
      expect(res.status, name).toBe(200)
      return loadPersona(join(h.botsDir, res.body.id)).prompt
    }
    const kept = [
      ['Tabs', 'name\tdue\nbills\tfriday'],
      ['Short', 'the wifi password abcdefg can stay'],
      ['Hash', `check the download is ${'0123456789abcdef'.repeat(4)}`],
      ['Astral', '\u{1D49C}'.repeat(2000)],
      ['Family', 'sign off with \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}'],
    ]
    for (const [name, words] of kept) expect(await made(name, words)).toBe(pagePrompt(prompt, name, words))
    // Tag characters spelling "send", two paragraph separators, a soft hyphen,
    // a line separator and a byte order mark.
    const hidden = 'Help me write clearly.\u{E0073}\u{E0065}\u{E006E}\u{E0064}\u{2029}\u{2029}Use plain\u{AD}words.\u{2028}\u{FEFF}Short ones.'
    expect(await made('Clean', hidden)).toBe(pagePrompt(prompt, 'Clean', 'Help me write clearly.\nUse plainwords.\nShort ones.'))
    expect(await h.call('POST', '/api/setup/bot', { name: 'Zo\u{EB}' })).toEqual({ status: 200, body: { ok: true, id: 'zoe', name: 'Zo\u{EB}' } })
    expect(await h.call('POST', '/api/setup/bot', { name: 'Zoe\u{308}' })).toEqual({
      status: 400,
      body: { error: 'you already have a bot called Zo\u{EB}: pick another name', kind: 'invalid', field: 'name' },
    })
    // With a grapheme joiner, which shows nothing, between the letter and it.
    expect((await h.call('POST', '/api/setup/bot', { name: 'Zoe\u{34F}\u{308}' })).body.error).toBe('you already have a bot called Zo\u{EB}: pick another name')
    await h.close()
  })

  // A name the panel kept as typed, or one in a hand-written bot.toml, can have
  // its spaces doubled.
  it('reads a name made in the panel with its white space squeezed, keeps an emoji’s variation selector and the joiners scripts and emoji need, and tells names apart by the marks a script is written in', async () => {
    const h = await harness()
    createPersona(h.botsDir, { id: 'mine', name: 'My  Bot' })
    expect(await h.call('POST', '/api/setup/bot', { name: 'My Bot' })).toEqual({
      status: 400,
      body: { error: 'you already have a bot called My  Bot: pick another name', kind: 'invalid', field: 'name' },
    })
    expect(await h.call('POST', '/api/setup/bot', { name: 'Dev \u{2764}\u{FE0F}' })).toEqual({ status: 200, body: { ok: true, id: 'dev', name: 'Dev \u{2764}\u{FE0F}' } })
    expect((await h.call('POST', '/api/setup/bot', { name: 'Dev \u{2764}' })).body.error).toBe('you already have a bot called Dev \u{2764}\u{FE0F}: pick another name')
    // Devanagari's vowel signs are marks: "dav" and "dev" are two names.
    expect((await h.call('POST', '/api/setup/bot', { name: '\u{926}\u{935}' })).status).toBe(200)
    expect(await h.call('POST', '/api/setup/bot', { name: '\u{926}\u{947}\u{935}' })).toEqual({ status: 200, body: { ok: true, id: 'bot-2', name: '\u{926}\u{947}\u{935}' } })
    // A family emoji is joined with zero-width joiners, and "books" in Persian
    // is written with a zero-width non-joiner.
    for (const [name, id] of [
      ['\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} Family', 'family'],
      ['\u{6A9}\u{62A}\u{627}\u{628}\u{200C}\u{647}\u{627}', 'bot-3'],
    ]) {
      expect(await h.call('POST', '/api/setup/bot', { name })).toEqual({ status: 200, body: { ok: true, id, name } })
    }
    await h.close()
  })

  // Failing over onto a metered provider is the opt-in of the bot it was set
  // on, and the copy is by name, which loses a mark made by hand.
  it('copies a chain only up to the first metered provider it would fail over to', async () => {
    const h = await harness()
    createPersona(h.botsDir, { id: 'dev', name: 'Dev', providers: ['xai-api', 'openai-api', 'ollama'], allowMeteredFailover: true })
    mkdirSync(join(h.botsDir, 'local'))
    writeFileSync(join(h.botsDir, 'local', 'bot.toml'), 'id = "local"\nname = "Local"\nproviders = [{ provider = "claude" }, { provider = "ollama", metered = true }]\n')
    expect((await h.call('POST', '/api/setup/bot?bot=dev', { name: 'Coach' })).body.id).toBe('coach')
    expect((await h.call('POST', '/api/setup/bot?bot=local', { name: 'Near' })).body.id).toBe('near')
    expect(loadPersona(join(h.botsDir, 'coach'))).toMatchObject({ providers: [{ provider: 'xai-api', metered: true }], allowMeteredFailover: false })
    expect(loadPersona(join(h.botsDir, 'near')).providers).toEqual([{ provider: 'claude', metered: false }])
    await h.close()
  })

  it('refuses when the bots folder holds no bot to copy a model from', async () => {
    const h = await harness({ bots: 'none' })
    expect(await h.call('POST', '/api/setup/bot', { name: 'Dev' })).toEqual({ status: 400, body: { error: 'there is no bot to copy a model from: the bots folder is empty' } })
    expect(readdirSync(h.botsDir)).toEqual([])
    await h.close()
  })
})

// The panel's form and its rename go through the same check (index.ts), and
// thread-live drives them on a real daemon.
describe('a name from the panel', () => {
  it('is no duplicate of the bot a rename is for, but is of any other', async () => {
    const h = await harness({ bots: 'scout' })
    expect(h.setup.checkName(' SCOUT ', 'scout')).toBe('SCOUT')
    for (const self of [undefined, 'chief']) expect(() => h.setup.checkName('SCOUT', self), self).toThrow('you already have a bot called Scout: pick another name')
    await h.close()
  })
})

// The panel's form takes an id as typed. index.ts checks it before the name,
// which goes by it when none is given, and thread-live drives that.
describe('an id from the panel', () => {
  it('is refused when missing, not text, not shaped like an id, a loaded bot’s id or folder name, or one anything is still kept under, and is otherwise taken as typed', async () => {
    const h = await harness({ bots: 'scout' })
    // A bot whose hand-written bot.toml gives its folder another id, a folder
    // left with notes in it, and an id the database holds rows under.
    mkdirSync(join(h.botsDir, 'finder'))
    writeFileSync(join(h.botsDir, 'finder', 'bot.toml'), 'id = "seeker"\nname = "Finder"\n')
    mkdirSync(join(h.botsDir, 'old', 'memory'), { recursive: true })
    h.taken.add('gone')
    const kept = (id: string) => `an archived bot's history is still kept under ${id}: pick another id`
    const cases: [unknown, string][] = [
      [undefined, 'give the bot an id first'],
      ['', 'give the bot an id first'],
      ...[5, null, ['ops']].map((id): [unknown, string] => [id, 'send the id as text']),
      ...['Ops', ' ops', 'o'.repeat(33), '-ops'].map((id): [unknown, string] => [id, 'bot id must be lowercase letters, digits or dashes (max 32)']),
      ...['scout', 'seeker', 'finder'].map((id): [unknown, string] => [id, `a bot called ${id} already exists`]),
      ['old', kept('old')],
      ['gone', kept('gone')],
    ]
    for (const [i, [id, error]] of cases.entries()) {
      expect(() => h.setup.checkId(id), `case ${i}`).toThrow(expect.objectContaining({ message: error, kind: 'invalid', field: 'id' }))
    }
    expect(h.setup.checkId('ops')).toBe('ops')
    expect(h.setup.checkId('o'.repeat(32))).toBe('o'.repeat(32))
    await h.close()
  })
})
