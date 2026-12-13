import { existsSync } from 'node:fs'
import { basename, delimiter, join } from 'node:path'
import { loadPersona, type Persona, type PersonaPatch, type ProviderAdapter, type SecretStore, updatePersona, VALID_ID } from '@agentda/core'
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

// What a key or a token looks like, for one pasted that this daemon has never
// been given, or keeps where env() doesn't read: OpenAI's, GitHub's, xAI's,
// Google's, Slack's (an app-level one too), a Telegram bot's (telegram.json),
// and the 48 hex digits of Agentda's own control token.
const KEY_SHAPED = /(^|[^\w-])(sk-[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xai-\w{20,}|AIza[\w-]{30,}|ya29\.[\w.-]{20,}|GOCSPX-[\w-]{20,}|xox[abeoprs]-[\w-]{10,}|xapp-[\w-]{10,}|\d{6,}:[\w-]{30,}|[0-9a-f]{48})(?![\w-])/

// A bot made on the page is the shipped assistant with another name and, if
// the person gave any, their words as the second paragraph: after who it is,
// before the rules. With no words it is the shipped prompt renamed.
export function pagePrompt(shipped: string, name: string, words: string): string {
  const lead = 'You are Assistant. '
  // A checkout made with CRLF line ends would leave no blank line to split on.
  const [first, ...rest] = shipped.replace(/\r\n/g, '\n').split('\n\n')
  if (!first.startsWith(lead)) throw new Error(`bots/assistant/prompt.md no longer starts with "${lead.trim()}"`)
  return [`You are ${name}. ${first.slice(lead.length)}`, ...(words ? [`When they made you, they asked for this: ${words}`] : []), ...rest].join('\n\n')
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
      // Makes a bot the way the panel's form does.
      create: (spec: { id: string; name?: string } & PersonaPatch) => Persona
      // Whether an id is taken, by a folder or by rows the database holds.
      used: (id: string) => boolean
      // The repo's bots/assistant, which a bot made on the page is copied from.
      shipped: string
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
      // Looked up again: the bot may have been archived while its key was
      // being checked.
      if (p) updatePersona(this.bot(p.id, true)!, { providers: [spec.id], model })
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
    // Looked up again, as in saveKey: the checks above wait on Ollama or a
    // vendor.
    updatePersona(this.bot(p.id, true)!, { providers: [provider], model: model ?? null })
    this.changed(p.id)
    return { ok: true }
  }

  // Everything but the name and the words comes from the repo's bots/assistant,
  // which is the bot that was measured: its packs, its gate lists, Ask mode.
  // The model is the bot in view's, and so is its chain of providers, up to
  // the first metered one it would fail over to: failing over onto a metered
  // provider is the bot in view's opt-in, not this one's, and the chain is
  // copied by name, which loses a mark made by hand. Everything is checked
  // before anything is written, and nothing here waits, so a second submit
  // meets the first's name.
  newBot(from: string | undefined, body: unknown): { ok: true; id: string; name: string } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw refuse('send a name, and what the bot should do', { kind: 'invalid' })
    const extra = Object.keys(body).find((k) => k !== 'name' && k !== 'instructions')
    if (extra) throw refuse(`${extra} cannot be set here: a bot made on this page gets the rules the assistant has, in Ask mode`, { kind: 'invalid' })
    const base = this.bot(from, true)
    if (!base) throw refuse('there is no bot to copy a model from: the bots folder is empty')
    const { name: rawName, instructions } = body as { name?: unknown; instructions?: unknown }
    const name = this.checkName(rawName)
    const words = this.checkWords(instructions)
    const shipped = loadPersona(this.deps.shipped)
    const metered = base.providers.findIndex((x, i) => i > 0 && x.metered)
    const p = this.deps.create({
      id: this.freeId(name),
      name,
      providers: base.providers.slice(0, metered < 0 ? undefined : metered).map((x) => x.provider),
      ...(base.model && { model: base.model }),
      packs: shipped.packs,
      autoApprove: shipped.policy.autoApprove,
      alwaysAsk: shipped.policy.alwaysAsk,
      prompt: pagePrompt(shipped.prompt, name, words),
    })
    return { ok: true, id: p.id, name: p.name }
  }

  // The name goes into bot.toml, the page's heading and the prompt's first
  // line, as typed but for its white space. The panel's form and its rename
  // name a bot by these rules too. self is the bot a rename is for: one
  // keeping its name, in other capitals say, is no duplicate of itself.
  checkName(raw: unknown, self?: string): string {
    const bad = (message: string) => refuse(message, { kind: 'invalid', field: 'name' })
    if (raw !== undefined && typeof raw !== 'string') throw bad('send the name as text')
    const name = (raw ?? '').trim().replace(/\s+/g, ' ')
    if (!name) throw bad('name the bot first')
    if ([...name].length > 40) throw bad('keep the name to 40 characters')
    // A lone surrogate is a \uD8xx escape that TOML cannot read, and a
    // direction mark makes the name read one way and be another. No other
    // format character can be seen at all, and only the joiners some scripts
    // and emoji need are let through.
    if (/\p{Cs}|\p{Cc}|(?![\u{200C}\u{200D}])\p{Cf}/u.test(name)) {
      throw bad('the name has a character it cannot keep, such as a direction mark: type it again')
    }
    // Read as the page shows it: without what shows nothing (a zero-width
    // space, a variation selector, a Hangul filler, which counts as a letter),
    // with full-width letters and an accent typed apart as the plain ones, and
    // with one space for any run of white space, so "My  Bot" made in the
    // panel is My Bot. Marks that show stay: scripts are written in them.
    const plain = (s: string) =>
      s.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
    if (!/[\p{L}\p{N}]/u.test(plain(name))) throw bad('give the name at least one letter or digit')
    const same = this.deps.personas().find((p) => p.id !== self && plain(p.name) === plain(name))
    if (same) throw bad(`you already have a bot called ${same.name}: pick another name`)
    this.noSecret(name, 'name')
    return name
  }

  private checkWords(raw: unknown): string {
    const bad = (message: string) => refuse(message, { kind: 'invalid', field: 'instructions' })
    if (raw !== undefined && typeof raw !== 'string') throw bad('say what the bot should do in words')
    // One paragraph, so all of it sits under "When they made you, they asked
    // for this:" and none of it reads as the prompt's own rules. And with no
    // format characters but the joiners some scripts and emoji need: nobody
    // sees the others, and they can spell out a whole sentence the model
    // still reads.
    const words = (raw ?? '')
      .replace(/\r\n?|\p{Zl}|\p{Zp}/gu, '\n')
      .replace(/(?![\u{200C}\u{200D}])\p{Cf}/gu, '')
      .trim()
      .replace(/\n\s*\n/g, '\n')
    if ([...words].length > 2000) throw bad('keep what it should do to 2,000 characters')
    if (/\p{Cs}|(?![\n\t])\p{Cc}/u.test(words)) throw bad('what it should do has a character it cannot keep: type it again')
    this.noSecret(words, 'instructions')
    return words
  }

  // A bot's folder is plain files that the model reads on every turn, and
  // secrets never go there. The message names the variable, never the value.
  private noSecret(text: string, field: string): void {
    // The rule index.ts uses to hide values in what it logs.
    const hit = Object.entries(this.env()).find(([k, v]) => v && v.length >= 8 && /KEY|TOKEN|SECRET|PASS/.test(k) && text.includes(v))
    if (hit) throw refuse(`that holds the value of ${hit[0]}: the bot keeps this as a plain file, so leave keys and passwords out`, { kind: 'invalid', field })
    if (KEY_SHAPED.test(text)) throw refuse('that looks like an API key or a token: the bot keeps this as a plain file, so leave keys and passwords out', { kind: 'invalid', field })
  }

  // The folder and thread name: the name in plain ASCII, cut to 29 so "-99"
  // still fits the 32 an id may have (persona.ts VALID_ID). An id the database
  // still holds rows under is passed over, since archiving a bot clears none,
  // and so is a loaded bot's, which a hand-written bot.toml can give a folder
  // named anything.
  private freeId(name: string): string {
    const loaded = new Set(this.deps.personas().map((p) => p.id))
    const stem =
      name
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 29)
        .replace(/-+$/, '') || 'bot'
    for (let n = 1; n < 100; n++) {
      const id = n === 1 ? stem : `${stem}-${n}`
      if (!loaded.has(id) && !this.deps.used(id)) return id
    }
    throw refuse(`there are too many bots called ${name} already: pick another name`, { kind: 'invalid', field: 'name' })
  }

  // The id typed in the panel's form, held to what freeId passes over: a
  // loaded bot's, or the name of its folder, which a hand-written bot.toml
  // can make another, and one used finds a folder or an archived bot's rows
  // under.
  checkId(raw: unknown): string {
    const bad = (message: string) => refuse(message, { kind: 'invalid', field: 'id' })
    if (raw !== undefined && typeof raw !== 'string') throw bad('send the id as text')
    if (!raw) throw bad('give the bot an id first')
    if (!VALID_ID.test(raw)) throw bad('bot id must be lowercase letters, digits or dashes (max 32)')
    if (this.deps.personas().some((p) => p.id === raw || basename(p.dir) === raw)) throw bad(`a bot called ${raw} already exists`)
    if (this.deps.used(raw)) throw bad(`an archived bot's history is still kept under ${raw}: pick another id`)
    return raw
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
