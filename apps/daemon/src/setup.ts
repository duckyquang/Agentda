import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { type Persona, type ProviderAdapter, type SecretStore, updatePersona } from '@agentda/core'
import { checkGithub, checkGoogle, type Consent, PROVIDERS as OAUTH, parseGoogleClient, startConsent } from '@agentda/mcp-connectors'
import { apiAdapter, ollamaModels, ollamaToolModels, PROVIDERS, type ProviderSpec, providerSpec } from '@agentda/provider-api'

// Connecting things from the page while the daemon runs: an API key, GitHub,
// Google. Every credential is checked with its service before it is kept, is
// kept in the secret store and nowhere else, and never comes back out: what
// leaves here is whether something is connected, from where, and as whom.

const GOOGLE = ['gmail', 'gcalendar', 'gdrive']

// The local model to suggest pulling. On the assistant's 20 requests gemma4
// passed 17 to 20 in each of 23 real runs, and llama3.1:8b 4 to 8 in each of
// 17: assistant-live.test.ts says where and how.
const PULL = '`ollama pull gemma4`'

// A refusal the person can act on. The route answers with the status, 400
// unless said otherwise, and the kind and the field when there are any.
const refuse = (message: string, extra: { status?: number; kind?: string; field?: string } = {}) => Object.assign(new Error(message), extra)

// Vendors quote what they were sent back in an error now and then. None of it
// goes further than this.
const hide = (text: string, secret: string) => (secret ? text.split(secret).join('[hidden]') : text)

// What the vendor said, out of the "<who> <status>: <body>" a refused request
// becomes. They put it at error.message, or at error when it is a string.
function said(message: string): string {
  const body = message.replace(/^\S+ \d+: /, '')
  try {
    const { error } = JSON.parse(body)
    return String(typeof error === 'string' ? error : (error?.message ?? body)).replace(/\.$/, '')
  } catch {
    return body.replace(/\.$/, '')
  }
}

export class Setup {
  // What the last live check found, per credential. A credential that changes
  // loses its result, so nothing here describes a key it was not run on.
  private found: {
    at?: number
    providers: Record<string, { models?: string[]; error?: string; kind?: string }>
    github?: { account?: string; error?: string }
    google?: { email?: string; services?: Record<string, { ok: boolean; error?: string }>; error?: string }
  } = { providers: {} }
  private consent?: Consent

  constructor(
    private deps: {
      secrets: SecretStore
      // The runner's own map, so a key saved here is used from the next turn.
      adapters: Map<string, ProviderAdapter>
      personas: () => Persona[]
      // Re-reads the bots, so a pack whose credential just arrived is attached
      // on the next turn.
      reload: () => void
      emit: (event: string, data: unknown) => void
      env?: NodeJS.ProcessEnv
      fetchImpl?: typeof fetch
      timeoutMs?: number
    },
  ) {
    for (const spec of PROVIDERS) this.syncAdapter(spec)
  }

  private get base(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env
  }

  private get ms(): number {
    return this.deps.timeoutMs ?? 15_000
  }

  private env(): NodeJS.ProcessEnv {
    return this.deps.secrets.env(this.base)
  }

  private source(name: string): 'stored' | 'env' | null {
    return this.deps.secrets.get(name) ? 'stored' : this.base[name] ? 'env' : null
  }

  // The default bot: the one a new tab opens on, and the one a request that
  // names no bot is about.
  private assistant(): Persona | undefined {
    const all = this.deps.personas()
    return all.find((p) => p.id === 'assistant') ?? all[0]
  }

  // The bot a request is about: the one the page has in view, named by ?bot=.
  // A read about one that is gone gets the default bot, which is how the page
  // finds out. A change to one is refused before anything is sent anywhere.
  private bot(id: string | undefined, strict = false): Persona | undefined {
    const p = id ? this.deps.personas().find((x) => x.id === id) : undefined
    if (id && !p && strict) throw refuse(`there is no bot called ${id} any more: reload the page`)
    return p ?? this.assistant()
  }

  // How a refusal names a bot: "the assistant" for the default one, as it
  // always has, and any other by its name.
  private who(p: Persona): string {
    return p.id === this.assistant()?.id ? 'the assistant' : p.name
  }

  defaultId(): string | undefined {
    return this.assistant()?.id
  }

  private changed(what: string): void {
    this.deps.reload()
    this.deps.emit('setup', { changed: what })
  }

  // One provider's adapter, to match the key it has now. A key from the
  // environment keeps honouring AGENTDA_API_MODEL; a key saved here goes with
  // the model chosen here, which the bot names.
  private syncAdapter(spec: ProviderSpec): void {
    const key = this.env()[spec.keyEnv]
    if (!key) return void this.deps.adapters.delete(spec.id)
    const model = this.source(spec.keyEnv) === 'env' ? this.base.AGENTDA_API_MODEL || undefined : undefined
    this.deps.adapters.set(spec.id, apiAdapter(spec, { apiKey: key, model }))
  }

  // One deadline for a whole check, however many requests it makes: a service
  // that takes the connection and never answers costs the person 15 s, not a
  // spinner that never stops.
  private deadline() {
    const signal = AbortSignal.timeout(this.ms)
    const fetchImpl = this.deps.fetchImpl ?? fetch
    const timed: typeof fetch = (input, init) =>
      fetchImpl(input, { ...init, signal }).catch((err) => {
        throw signal.aborted ? new Error(`no answer within ${this.ms / 1000} s`) : err
      })
    return { fetch: timed, late: () => signal.aborted }
  }

  private ollama(): Promise<string[] | undefined> {
    return ollamaModels(this.base.OLLAMA_URL || undefined)
  }

  private toolModels(pulled: string[]): Promise<string[] | undefined> {
    return ollamaToolModels(pulled, this.base.OLLAMA_URL || undefined)
  }

  // The claude adapter is always registered. The command it runs may not be.
  private claudeInstalled(): boolean {
    const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
    return (this.base.PATH ?? '').split(delimiter).some((d) => d && names.some((n) => existsSync(join(d, n))))
  }

  // The model ids a key may use, or a refusal in words for the person.
  private async verify(spec: ProviderSpec, apiKey: string): Promise<string[]> {
    const d = this.deadline()
    try {
      return await spec.verify({ apiKey, fetchImpl: d.fetch })
    } catch (err) {
      const e = err as Error & { kind?: string }
      const kind = e.kind ?? 'other'
      if (d.late()) throw refuse(`${spec.label} did not answer within ${this.ms / 1000} s: try again in a moment`, { kind })
      // In our own words: OpenAI and xAI quote the start and end of a refused
      // key back, and that is part of the key.
      if (kind === 'auth') throw refuse(`${spec.label} refused that key: check you copied all of it, or create a new one at ${spec.keyUrl}`, { kind })
      if (/could not be reached$/.test(e.message)) throw refuse(`${spec.label} could not be reached: check this computer is online, then try again`, { kind })
      const words = hide(said(e.message), apiKey)
      throw refuse(
        kind === 'limit'
          ? `${spec.label} knows the key but will not serve it now (${words}): check its usage and billing with ${spec.label}`
          : `${spec.label} could not check the key: ${words}`,
        { kind },
      )
    }
  }

  private async github(token: string): Promise<string> {
    const d = this.deadline()
    try {
      return (await checkGithub(token, { env: this.env(), fetchImpl: d.fetch })).login
    } catch (err) {
      throw refuse(d.late() ? `GitHub did not answer within ${this.ms / 1000} s: try again in a moment` : hide((err as Error).message, token.trim()))
    }
  }

  private async checkGoogle(): Promise<void> {
    const env = this.env()
    const { id, secret, refresh } = OAUTH.google.env
    if (!env[id] || !env[secret] || !env[refresh]) return void (this.found.google = undefined)
    const d = this.deadline()
    const found = await checkGoogle({ clientId: env[id], clientSecret: env[secret], refreshToken: env[refresh] }, GOOGLE, { env, fetchImpl: d.fetch }).then(
      (r) => ({ email: r.email, services: r.services }),
      (err: Error) => ({ error: err.message }),
    )
    if (this.still(refresh, env[refresh])) this.found.google = found
  }

  // Whether a credential is the one a check started on. One saved or removed
  // while the check waited on its service has a result of its own, or none.
  private still(name: string, value: string): boolean {
    return this.env()[name] === value
  }

  // Removes what this page stored. A value from the daemon's environment is
  // not the page's to remove, and saying it was would leave it connected.
  private forget(...names: string[]): void {
    const fromEnv = names.find((n) => !this.deps.secrets.get(n) && this.base[n])
    if (fromEnv) {
      throw refuse(
        `${fromEnv} comes from the environment the daemon was started with (your shell or .env.local), not from this page: remove it there and restart the daemon`,
        { status: 409 },
      )
    }
    for (const n of names) this.deps.secrets.remove(n)
  }

  private cancelConsent(): void {
    const c = this.consent
    // Forgotten first, so its rejection is not taken for the person refusing.
    this.consent = undefined
    c?.cancel()
  }

  // What the last check or connect saw of the service a pack reaches, for the
  // briefing: the account, or that it failed. Nothing for a pack this does
  // not connect, and nothing known until a check or a connect since the start.
  seen(pack: string): { account?: string; failed: boolean } | undefined {
    if (pack === 'github') return { account: this.found.github?.account, failed: !!this.found.github?.error }
    if (!GOOGLE.includes(pack)) return undefined
    const g = this.found.google
    return { account: g?.email, failed: !!g?.error || g?.services?.[pack]?.ok === false }
  }

  // What is connected now and what the last check found. No vendor is asked:
  // only the local Ollama server and the PATH.
  async status(bot?: string) {
    const env = this.env()
    const { id, secret, refresh } = OAUTH.google.env
    const pulled = await this.ollama()
    // Absent when Ollama does not say, which is not the same as none.
    const tools = pulled && (await this.toolModels(pulled))
    const installed = this.claudeInstalled()
    const p = this.bot(bot)
    const ready = !p ? false : p.provider === 'ollama' ? !!pulled : p.provider === 'claude' ? installed : this.deps.adapters.has(p.provider)
    return {
      assistant: p ? { id: p.id, name: p.name, provider: p.provider, model: p.model || null, ready, default: p.id === this.assistant()?.id } : null,
      providers: PROVIDERS.map((s) => ({
        id: s.id,
        label: s.label,
        keyUrl: s.keyUrl,
        defaultModel: s.defaultModel,
        connected: !!env[s.keyEnv],
        source: this.source(s.keyEnv),
        ...this.found.providers[s.id],
      })),
      local: { ollama: { running: !!pulled, models: pulled ?? [], ...(tools && { tools }) }, claude: { installed } },
      services: {
        github: { connected: !!env.GITHUB_TOKEN, source: this.source('GITHUB_TOKEN'), ...this.found.github },
        google: {
          client: !!(env[id] && env[secret]),
          connected: !!(env[id] && env[secret] && env[refresh]),
          source: this.source(refresh),
          account: this.found.google?.email,
          services: this.found.google?.services,
          pending: !!this.consent,
          error: this.found.google?.error,
        },
      },
      checkedAt: this.found.at,
    }
  }

  // Every credential against its service at once, each on its own deadline,
  // so one that hangs or fails says so without hiding the rest.
  async check(bot?: string) {
    const env = this.env()
    await Promise.all([
      ...PROVIDERS.map(async (spec) => {
        const key = env[spec.keyEnv]
        if (!key) return void delete this.found.providers[spec.id]
        const found = await this.verify(spec, key).then(
          (models) => ({ models }),
          (e: Error & { kind?: string }) => ({ error: e.message, kind: e.kind }),
        )
        if (this.still(spec.keyEnv, key)) this.found.providers[spec.id] = found
      }),
      (async () => {
        const token = env.GITHUB_TOKEN
        if (!token) return void (this.found.github = undefined)
        const found = await this.github(token).then(
          (account) => ({ account }),
          (e: Error) => ({ error: e.message }),
        )
        if (this.still('GITHUB_TOKEN', token)) this.found.github = found
      })(),
      this.checkGoogle(),
    ])
    this.found.at = Date.now()
    this.deps.emit('setup', { changed: 'check' })
    return this.status(bot)
  }

  async saveKey(provider: string, input: string, bot?: string): Promise<{ ok: true; models: string[]; model: string }> {
    const p = this.bot(bot, true)
    const spec = providerSpec(provider)
    if (!spec) throw refuse(`no provider called ${provider}: pick one of ${PROVIDERS.map((s) => s.id).join(', ')}`, { kind: 'invalid' })
    const key = input.trim()
    if (!key) throw refuse(`paste your ${spec.label} key first: create one at ${spec.keyUrl}`, { kind: 'invalid' })
    // Refused before anything is sent: fetch cannot put such a value in a
    // header, and its error for one quotes the whole key back.
    if (/[\r\n]/.test(key)) throw refuse('that key has a line break in it: copy it again, as one line', { kind: 'invalid' })
    if (/[^\x21-\x7e]/.test(key)) {
      throw refuse(`that key has a character no API key has, such as a space or a curly quote: copy it again from ${spec.keyUrl}`, { kind: 'invalid' })
    }
    const models = await this.verify(spec, key)
    // A key that works but reaches no model the bot can talk to would leave
    // the bot switched onto something that fails every turn.
    if (!models.length) {
      throw refuse(`${spec.label} accepted that key, but it cannot use any model that chats: check which models its project may use at ${spec.keyUrl}`, {
        kind: 'other',
      })
    }
    this.deps.secrets.set(spec.keyEnv, key)
    this.found.providers[spec.id] = { models }
    this.syncAdapter(spec)
    const model = models.includes(spec.defaultModel) ? spec.defaultModel : models[0]
    try {
      if (p) updatePersona(p, { providers: [spec.id], model })
    } finally {
      // The key is stored either way, and the page has to hear about it.
      this.changed(spec.id)
    }
    return { ok: true, models, model }
  }

  async use(provider: string, model?: string, bot?: string): Promise<{ ok: true }> {
    const p = this.bot(bot, true)
    if (!p) throw refuse('there is no bot to switch: the bots folder is empty')
    const spec = providerSpec(provider)
    if (spec) {
      const key = this.env()[spec.keyEnv]
      if (!key) throw refuse(`there is no ${spec.label} key yet: add one first`)
      if (model) {
        const models = this.found.providers[spec.id]?.models ?? (await this.verify(spec, key))
        this.found.providers[spec.id] = { models }
        if (!models.includes(model)) throw refuse(`${spec.label} has no model called ${model} for this key`)
      }
    } else if (provider === 'ollama') {
      const pulled = await this.ollama()
      if (!pulled) throw refuse('Ollama is not answering on this machine: start it, then try again')
      // Named every time: the adapter's fallback model may be one this
      // machine never pulled, and the person would meet that as a failed turn.
      if (!model || !pulled.includes(model)) {
        throw refuse(
          pulled.length
            ? `${model ? `Ollama has not pulled ${model}` : 'name the Ollama model to use'}: pick one of ${pulled.join(', ')}`
            : `Ollama has no models yet: pull one with ${PULL}, then try again`,
        )
      }
      // A bot hands its tools over on every turn, and Ollama turns the whole
      // request down for a model that cannot take them.
      const tools = await this.toolModels(pulled)
      if (tools && !tools.includes(model)) {
        throw refuse(
          `${model} cannot use tools, and ${this.who(p)} needs them to answer anything: ${
            tools.length ? `pick one that can, such as ${tools[0]}` : `pull one that can with ${PULL}, then try again`
          }`,
        )
      }
    } else if (provider === 'claude') {
      if (!this.claudeInstalled()) throw refuse('the claude command is not installed here: install Claude Code and log in to it once, or pick another provider')
      if (model) throw refuse('the claude command picks its own model: leave the model out')
    } else {
      const ids = [...PROVIDERS.map((s) => s.id), 'ollama', 'claude'].join(', ')
      throw refuse(`${provider ? `${this.who(p)} cannot run on ${provider} from here` : 'name a provider'}: pick one of ${ids}`)
    }
    updatePersona(p, { providers: [provider], model: model ?? null })
    this.changed(p.id)
    return { ok: true }
  }

  removeKey(provider: string): { ok: true } {
    const spec = providerSpec(provider)
    if (!spec) throw refuse(`${provider} has no key to remove`)
    this.forget(spec.keyEnv)
    delete this.found.providers[spec.id]
    // Back to a key from the environment, if there is one under the stored one.
    this.syncAdapter(spec)
    this.changed(spec.id)
    return { ok: true }
  }

  async connectGithub(token: string): Promise<{ ok: true; account: string }> {
    const account = await this.github(token)
    this.deps.secrets.set('GITHUB_TOKEN', token.trim())
    this.found.github = { account }
    this.changed('github')
    return { ok: true, account }
  }

  disconnectGithub(): { ok: true } {
    this.forget('GITHUB_TOKEN')
    this.found.github = undefined
    this.changed('github')
    return { ok: true }
  }

  saveGoogleClient(body: { json?: unknown; clientId?: unknown; clientSecret?: unknown }): { ok: true } {
    const raw: { clientId?: unknown; clientSecret?: unknown } =
      body.json !== undefined ? parseGoogleClient(typeof body.json === 'string' ? body.json : JSON.stringify(body.json)) : body
    // Text or nothing: a number in a hand-edited file would pass the checks
    // below, and fail only once the sign-in already here was thrown away.
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
    const c = { clientId: text(raw.clientId), clientSecret: text(raw.clientSecret) }
    if (!c.clientId || !c.clientSecret) throw refuse('paste the JSON file Google Cloud Console downloads for the client, or its client ID and client secret')
    if (/[\r\n]/.test(c.clientId + c.clientSecret)) throw refuse('the client ID or secret has a line break in it: copy it again, as one line')
    const { id, secret, refresh } = OAUTH.google.env
    // A sign-in belongs to the client it was made with. A different client
    // starts over instead of keeping a refresh token that cannot work with it.
    if (this.env()[id] !== c.clientId) {
      this.cancelConsent()
      this.deps.secrets.remove(refresh)
      this.found.google = undefined
    }
    this.deps.secrets.set(id, c.clientId)
    this.deps.secrets.set(secret, c.clientSecret)
    this.changed('google')
    return { ok: true }
  }

  async connectGoogle(): Promise<{ url: string }> {
    const env = this.env()
    const { id, secret, refresh } = OAUTH.google.env
    if (!env[id] || !env[secret]) {
      throw refuse('add your Google OAuth client first: create a Desktop app client in Google Cloud Console and paste the JSON it downloads')
    }
    const consent = await startConsent('google', {
      clientId: env[id],
      clientSecret: env[secret],
      connectors: GOOGLE,
      env,
      // Only the code exchange at the end goes out, on its own deadline.
      fetchImpl: (input, init) => this.deadline().fetch(input, init),
    })
    // Cancelled after the wait, not before it: two starts at once would both
    // find nothing to cancel, and the first would go on listening with what
    // its browser brings back thrown away.
    this.cancelConsent()
    this.consent = consent
    this.found.google = { ...this.found.google, error: undefined }
    const failed = (err: Error) => {
      this.found.google = { ...this.found.google, error: err.message }
      this.deps.emit('setup', { changed: 'google' })
    }
    // A consent replaced or cancelled since is no longer this one, and what
    // it comes back with is ignored.
    consent.done
      .then(
        async ({ refreshToken }) => {
          if (this.consent !== consent) return
          this.consent = undefined
          this.deps.secrets.set(refresh, refreshToken)
          await this.checkGoogle()
          this.changed('google')
        },
        (err: Error) => {
          if (this.consent !== consent) return
          this.consent = undefined
          failed(err)
        },
      )
      .catch(failed)
    this.deps.emit('setup', { changed: 'google' })
    return { url: consent.url }
  }

  disconnectGoogle(client: boolean): { ok: true } {
    const { id, secret, refresh } = OAUTH.google.env
    this.forget(refresh, ...(client ? [id, secret] : []))
    this.cancelConsent()
    this.found.google = undefined
    this.changed('google')
    return { ok: true }
  }

  // Shutdown: a consent still waiting holds a listener open.
  close(): void {
    this.cancelConsent()
  }
}
