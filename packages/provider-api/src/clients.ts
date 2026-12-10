import type { AdapterErrorKind } from '@agentda/core'

// Thin model clients. Each turns our neutral message/tool shape into one
// vendor's wire format and back. The shapes they all share live here, next to
// the one client three providers use; every other vendor has its own file.

export interface ToolSpec {
  name: string
  description: string
  schema: Record<string, unknown> // JSON Schema for the arguments
}

export interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
  // Provider state that has to go back with the call and means nothing to
  // anyone else, such as a Gemini thought signature.
  meta?: Record<string, unknown>
}

export type Msg =
  | { role: 'user' | 'assistant' | 'system'; content: string }
  | { role: 'tool'; id: string; name: string; content: string; isError?: boolean }
  | { role: 'assistant'; content: string; toolCalls: ToolCall[]; raw?: unknown }

export type StopReason = 'end' | 'tools' | 'length' | 'refusal' | 'filtered' | 'other'

export interface ModelReply {
  text: string
  toolCalls: ToolCall[]
  stop?: StopReason
  // The provider's own form of this assistant turn. The loop copies it onto
  // the message it appends, and a client that finds it there sends it back
  // verbatim instead of rebuilding the turn: Anthropic's thinking blocks and
  // OpenAI's reasoning items do not survive a trip through our shape.
  raw?: unknown
}

export interface ChatOptions {
  model?: string // for this call, instead of the one the client was built with
  // Called with each piece of text as it arrives. The whole reply still comes
  // back at the end, and a client that cannot stream never calls this.
  onText?: (delta: string) => void
}

export interface ModelClient {
  name: string
  chat(messages: Msg[], tools: ToolSpec[], opts?: ChatOptions): Promise<ModelReply>
}

// One provider a person can bring a key for. Each vendor file exports its own.
export interface ProviderSpec {
  id: string // the name bot.toml uses, e.g. 'openai-api'
  label: string
  keyEnv: string
  keyUrl: string // where a person creates a key
  defaultModel: string
  client(opts: { apiKey: string; model: string; baseUrl?: string }): ModelClient
  // The model ids this key can use. Rejects with an Error carrying
  // { status?: number; kind: AdapterErrorKind } when the key is refused or the
  // service cannot be reached.
  verify(opts: { apiKey: string; baseUrl?: string; fetchImpl?: typeof fetch }): Promise<string[]>
}

// Status first, then wording. The wording is more than a fallback: Gemini
// and xAI both answer a bad key with a 400.
export function classifyError(text: string, status?: number): AdapterErrorKind {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'limit'
  if (/(invalid|incorrect).*api key|api key not valid|unauthorized|authentication/i.test(text)) return 'auth'
  if (/rate.?limit|quota|too many requests/i.test(text)) return 'limit'
  return 'other'
}

// Every body read whole, a refusal's too, so one that stalls is said the way
// the stream readers say it.
export const readText = (res: Response, who: string) =>
  res.text().catch((err) => {
    throw silent(err) ? gaveUp(who) : err
  })

export const jsonOrThrow = async (res: Response, who: string) => {
  const body = await readText(res, who)
  if (!res.ok) {
    // Status codes carry the meaning our error taxonomy needs; keep the body
    // because vendors put the useful part there.
    throw Object.assign(new Error(`${who} ${res.status}: ${body.slice(0, 500)}`), { status: res.status })
  }
  try {
    return JSON.parse(body)
  } catch {
    throw new Error(`${who} returned non-JSON: ${body.slice(0, 200)}`)
  }
}

// fetch gives up on a server that sends nothing for 300 s, before the reply
// starts or partway through it. That is a model busy or stuck on a long reply,
// not a server that is gone, so it is not said the way a refused connection is.
const silent = (err: any) => err?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT' || err?.cause?.code === 'UND_ERR_BODY_TIMEOUT'
const gaveUp = (who: string) => new Error(`${who} sent nothing for 5 minutes, so the request was given up`)

// fetch, for every request a client or a verify() makes. Its own error is not
// passed on, even as a cause. It says "fetch failed", which tells a person
// nothing, or it quotes the header or the address it would not send, and
// either can hold the key.
export const reach = (who: string, url: string, init: RequestInit, fetchImpl: typeof fetch = fetch) =>
  fetchImpl(url, init).catch((err) => {
    throw silent(err) ? gaveUp(who) : new Error(`${who} could not be reached`)
  })

// The request behind every verify(). Whatever goes wrong leaves with a kind,
// so a settings page can tell a refused key from a service it could not reach.
export async function getJson(
  who: string,
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<any> {
  try {
    const res = await reach(who, url, { headers }, fetchImpl)
    return await jsonOrThrow(res, who)
  } catch (err) {
    const e = err as Error & { status?: number }
    throw Object.assign(e, { kind: classifyError(e.message, e.status) })
  }
}

// GET /models in the dialect below: all that verify() takes for OpenAI and xAI.
export async function compatModels(who: string, baseUrl: string, apiKey: string, fetchImpl?: typeof fetch): Promise<string[]> {
  const j = await getJson(who, `${baseUrl}/models`, { authorization: `Bearer ${apiKey}` }, fetchImpl)
  return (j.data ?? []).map((m: { id: string }) => m.id)
}

const STOPS: Record<string, StopReason> = { stop: 'end', tool_calls: 'tools', length: 'length', content_filter: 'filtered' }

// OpenAI's chat-completions shape, which OpenAI, xAI, and Ollama all speak.
// One client, three providers — the reason this is the first one written.
export class OpenAICompatClient implements ModelClient {
  constructor(
    public name: string,
    private opts: { baseUrl: string; model: string; apiKey?: string },
  ) {}

  async chat(messages: Msg[], tools: ToolSpec[], opts: ChatOptions = {}): Promise<ModelReply> {
    const res = await reach(this.name, `${this.opts.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: opts.model ?? this.opts.model,
        messages: messages.map(toOpenAI),
        ...(tools.length
          ? {
              tools: tools.map((t) => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.schema },
              })),
            }
          : {}),
        ...(opts.onText ? { stream: true } : {}),
      }),
    })
    // A refused request is answered in plain JSON even when a stream was
    // asked for, so only a 2xx is read as one.
    const choice =
      opts.onText && res.ok ? await this.stream(res, opts.onText) : (await jsonOrThrow(res, this.name)).choices?.[0]
    const m = choice?.message ?? {}
    return {
      text: typeof m.content === 'string' ? m.content : '',
      toolCalls: (m.tool_calls ?? []).map((c: any) => ({
        id: c.id ?? c.function?.name ?? 'call',
        name: c.function?.name ?? '',
        input: safeArgs(c.function?.arguments),
      })),
      stop: choice?.finish_reason ? (STOPS[choice.finish_reason] ?? 'other') : undefined,
    }
  }

  // Folds a streamed reply into the choice a whole-message reply would have
  // carried, so both are parsed by the same code above.
  private async stream(res: Response, onText: (delta: string) => void): Promise<any> {
    const message = { content: '', tool_calls: [] as any[] }
    let finish_reason: string | undefined
    for await (const { data } of sse(res, this.name)) {
      if (data.trim() === '[DONE]') return { message, finish_reason }
      const j = JSON.parse(data)
      // Once the stream has begun the status can no longer change, so a
      // failure from then on arrives as an event of its own.
      if (j.error) throw new Error(`${this.name}: ${j.error.message ?? data}`)
      const { delta = {}, finish_reason: reason } = j.choices?.[0] ?? {}
      if (delta.content) {
        message.content += delta.content
        onText(delta.content)
      }
      for (const c of delta.tool_calls ?? []) {
        // The id and the name come once, with the first piece of a call.
        // The arguments are one JSON string cut wherever the model paused.
        const call = (message.tool_calls[c.index] ??= { id: c.id, function: { name: c.function?.name, arguments: '' } })
        call.function.arguments += c.function?.arguments ?? ''
      }
      if (reason) finish_reason = reason
    }
    // Half a reply must not pass for a whole one: a tool call could be missing
    // most of its arguments.
    throw new Error(`${this.name} closed the stream before the reply was complete`)
  }
}

// A streamed body as text. A connection that drops ends it the way one that
// closes does, because all fetch says of a drop is "terminated" and whoever
// reads the stream already has words for a reply that stopped short. A server
// that went quiet for 5 minutes is said as such.
export async function* decoded(res: Response, who: string): AsyncGenerator<string> {
  try {
    yield* res.body!.pipeThrough(new TextDecoderStream())
  } catch (err) {
    if (silent(err)) throw gaveUp(who)
    // the reader reports it, as a reply that was cut short
  }
}

// Server-sent events as every vendor here streams them: the event's name when
// it has one, and its data lines joined. A network chunk can end anywhere,
// even between the CR and the LF of one line break. Whether the stream ended
// where it should is for the caller to say: each vendor marks the end its own
// way.
//
// The format drops an event the stream ends in the middle of. After a dropped
// connection that is right, since it is half a line of JSON. But some servers
// close cleanly without the blank line after their last event, and OpenAI's
// own SDK reads that event, so it is read here too when every line of it
// ended. A line the stream stopped inside is never read.
export async function* sse(res: Response, who: string): AsyncGenerator<{ event?: string; data: string }> {
  const ready: { event?: string; data: string }[] = []
  let event: string | undefined
  let data: string[] = []
  const line = (l: string) => {
    if (!l) {
      if (data.length) ready.push({ event, data: data.join('\n') })
      event = undefined
      data = []
      return
    }
    if (l.startsWith(':')) return
    const i = l.indexOf(':')
    const field = i < 0 ? l : l.slice(0, i)
    const value = i < 0 ? '' : l.slice(i + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  let buf = ''
  let skipLF = false
  try {
    for await (let chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      if (!chunk) continue
      if (skipLF && chunk[0] === '\n') chunk = chunk.slice(1)
      skipLF = chunk.endsWith('\r')
      buf += chunk
      const lines = buf.split(/\r\n|\r|\n/)
      buf = lines.pop()!
      lines.forEach(line)
      yield* ready.splice(0)
    }
  } catch (err) {
    if (silent(err)) throw gaveUp(who)
    // Dropped: the caller reports it, as a reply that was cut short.
    return
  }
  if (!buf) line('')
  yield* ready.splice(0)
}

function toOpenAI(m: Msg): Record<string, unknown> {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id, content: m.content }
  if ('toolCalls' in m && m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content || null,
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.input) },
      })),
    }
  }
  return { role: m.role, content: m.content }
}

// Models return arguments as a JSON string, and sometimes as a malformed one.
// A bad payload is the model's mistake to hear about, not a crash.
export function safeArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw !== 'string') return {}
  try {
    return JSON.parse(raw)
  } catch {
    return { __unparsed: raw }
  }
}
