import type { AdapterErrorKind } from '@agentda/core'
import {
  type ChatOptions,
  compatModels,
  jsonOrThrow,
  type ModelClient,
  type ModelReply,
  type Msg,
  type ProviderSpec,
  reach,
  safeArgs,
  sse,
  type StopReason,
  type ToolSpec,
} from './clients'

const BASE = 'https://api.openai.com/v1'
const MODEL = 'gpt-6.2-sol'

// What a refusal means for the person reading it. OpenAI sends a 403 to a
// country it does not serve, or for something the key's project has no access
// to. Neither is a key typed wrong, so OpenAI's own words go out without the
// hint to check the key. A 429 is a rate limit, or credit or a spend limit run
// out, all of which the hint for a limit covers.
const KINDS: Record<number, AdapterErrorKind> = { 401: 'auth', 403: 'other', 429: 'limit' }

const refused = (e: Error & { status?: number; kind?: AdapterErrorKind }): never => {
  throw Object.assign(e, { kind: KINDS[e.status ?? 0] ?? e.kind })
}

// After a 200 a failure has a code where a refused request has a status, and
// rate_limit_exceeded says as plainly as a 429 that waiting will fix it.
const failed = (who: string, err?: { code?: string | null; message?: string } | null) =>
  Object.assign(new Error(`${who}: ${err?.message ?? 'the reply failed'}`), {
    kind: err?.code === 'rate_limit_exceeded' ? ('limit' as const) : undefined,
  })

// OpenAI does not say what max_messages means, and steered only happens over
// a WebSocket.
const INCOMPLETE: Record<string, StopReason> = { max_output_tokens: 'length', content_filter: 'filtered' }

// The events that close a stream, each with the response as it ended.
const CLOSING = new Set(['response.completed', 'response.incomplete', 'response.failed'])

// OpenAI on its Responses API, the only one through which GPT-6.2 calls tools.
export class OpenAIResponsesClient implements ModelClient {
  name = 'openai-api'
  constructor(private opts: { apiKey: string; model: string; baseUrl?: string }) {}

  async chat(messages: Msg[], tools: ToolSpec[], opts: ChatOptions = {}): Promise<ModelReply> {
    const res = await reach(this.name, `${this.opts.baseUrl ?? BASE}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model ?? this.opts.model,
        input: messages.flatMap(toInput),
        ...(tools.length
          ? {
              // Left to itself OpenAI rewrites a schema into its strict form
              // where it can. An MCP server's schema goes as its author wrote it.
              tools: tools.map((t) => ({
                type: 'function',
                name: t.name,
                description: t.description,
                parameters: t.schema,
                strict: false,
              })),
            }
          : {}),
        // A person's mail and files are not OpenAI's to keep. Unstored, each
        // reasoning item comes back encrypted, with no need to ask in include,
        // and goes in again with the results of the calls it led to, so the
        // thinking still carries over.
        store: false,
        // OpenAI's pick for chat with tools; medium, the default, slows every step.
        reasoning: { effort: 'low' },
        // OpenAI's advised room for thinking and answer; a runaway stops early.
        max_output_tokens: 25_000,
        ...(opts.onText ? { stream: true } : {}),
      }),
    })
    // A refused request is answered in plain JSON even when a stream was
    // asked for, so only a 2xx is read as one.
    const r = opts.onText && res.ok ? await this.stream(res, opts.onText) : await jsonOrThrow(res, this.name).catch(refused)
    if (r.status === 'failed') throw failed(this.name, r.error)

    const output: any[] = r.output ?? []
    const parts: any[] = output.filter((i) => i.type === 'message').flatMap((i) => i.content ?? [])
    const toolCalls = output
      .filter((i) => i.type === 'function_call')
      .map((c) => ({ id: c.call_id, name: c.name, input: safeArgs(c.arguments) }))
    let stop: StopReason = toolCalls.length ? 'tools' : 'end'
    if (parts.some((p) => p.type === 'refusal')) stop = 'refusal'
    if (r.status === 'incomplete') stop = INCOMPLETE[r.incomplete_details?.reason] ?? 'other'
    else if (r.status !== 'completed') stop = 'other'
    return {
      // A refusal is what the person gets instead of an answer, so its words
      // are the text.
      text: parts.map((p) => (p.type === 'refusal' ? p.refusal : p.text)).join(''),
      toolCalls,
      stop,
      raw: output,
    }
  }

  // Hands text on as it comes and returns the response the closing event
  // carries, which chat() reads like one that was not streamed.
  private async stream(res: Response, onText: (delta: string) => void): Promise<any> {
    const done: unknown[] = []
    for await (const { data } of sse(res, this.name)) {
      const e = JSON.parse(data)
      if (e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta') onText(e.delta)
      if (e.type === 'response.output_item.done') done[e.output_index] = e.item
      // The closing event can come without its output, which OpenAI's own SDK
      // then rebuilds from the items finished on the way. Those are the ones
      // the docs say to send back, encrypted reasoning and all.
      if (CLOSING.has(e.type)) return { ...e.response, output: e.response.output ?? done.filter(Boolean) }
      // Once the stream has begun the status can no longer change, so a
      // failure from then on arrives as an event of its own. OpenAI's servers
      // nest it under error, where the reference shows it flat.
      if (e.type === 'error') throw failed(this.name, e.error ?? e)
    }
    // Half a reply must not pass for a whole one: a tool call could be missing
    // most of its arguments.
    throw new Error(`${this.name} closed the stream before the reply was complete`)
  }
}

// A turn that called tools goes back exactly as OpenAI sent it, since its
// reasoning items do not survive our shape. Only a turn without that is rebuilt.
//
// OpenAI wants every assistant message back with its phase: text ahead of a
// call is commentary, a reply is the final answer. Without it the model can
// take its own preamble for an answer and stop there.
function toInput(m: Msg): unknown[] {
  if (m.role === 'tool') {
    // Responses has no field for a call that failed, so the output says it.
    return [{ type: 'function_call_output', call_id: m.id, output: m.isError ? `Error: ${m.content}` : m.content }]
  }
  if ('toolCalls' in m && m.toolCalls?.length) {
    if (m.raw) return m.raw as unknown[]
    return [
      ...(m.content ? [{ role: 'assistant', phase: 'commentary', content: m.content }] : []),
      ...m.toolCalls.map((c) => ({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.input) })),
    ]
  }
  if (m.role === 'assistant') return [{ role: 'assistant', phase: 'final_answer', content: m.content }]
  // The system prompt leads the input rather than going in instructions. From
  // GPT-6.2 on, instructions follow the input and are billed uncached on every
  // request, where a first developer message can be served from the cache.
  return [{ role: m.role === 'system' ? 'developer' : m.role, content: m.content }]
}

// The models list gives ids and nothing about what each model can do, so this
// goes by name. GPT-5 and later reason, call functions through Responses and
// take the low effort asked for above, except the pro models, which refuse it
// and can take minutes to answer. Everything else is for images, audio,
// embeddings or moderation, or is older: GPT-4 does not reason, and the
// o-series is deprecated.
const chats = (id: string) => /^gpt-[5-9]/.test(id) && !/-pro\b/.test(id)

export const openai: ProviderSpec = {
  id: 'openai-api',
  label: 'OpenAI',
  keyEnv: 'OPENAI_API_KEY',
  keyUrl: 'https://platform.openai.com/api-keys',
  // OpenAI's go-to model for everyday work and for agents.
  defaultModel: MODEL,
  client: (opts) => new OpenAIResponsesClient(opts),
  verify: async ({ apiKey, baseUrl = BASE, fetchImpl }) => {
    const ids = (await compatModels('openai-api', baseUrl, apiKey, fetchImpl).catch(refused)).filter(chats)
    return ids.includes(MODEL) ? [MODEL, ...ids.filter((id) => id !== MODEL)] : ids
  },
}
