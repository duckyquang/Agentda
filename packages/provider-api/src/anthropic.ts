import type { AdapterErrorKind } from '@agentda/core'
import {
  type ChatOptions,
  classifyError,
  jsonOrThrow,
  type ModelClient,
  type ModelReply,
  type Msg,
  type ProviderSpec,
  reach,
  readText,
  safeArgs,
  sse,
  type StopReason,
  type ToolSpec,
} from './clients'

const BASE = 'https://api.anthropic.com/v1'
// The latest, as the versioning page advises. What it took away is nothing
// sent here: temperature, top_p and top_k, a document in an assistant turn,
// citations in a user turn.
const VERSION = '2026-10-21'
const MODEL = 'claude-opus-5-5'

// Every stop_reason the Messages reference lists. Running out of room, in the
// output or in the context window, cuts the reply off either way, and a tool
// call in it may be missing part of its input. pause_turn comes only from
// server tools, which are never sent from here.
const STOPS: Record<string, StopReason> = {
  end_turn: 'end',
  stop_sequence: 'end',
  tool_use: 'tools',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  refusal: 'refusal',
  pause_turn: 'other',
}

// What a refusal means for the person reading it, by the error type the docs
// give it rather than by status. A billing problem or a spent budget is not a
// bad key, and neither is a 403 permission_error: a key that may not use this
// model, which the hint for a refused key would send them off to replace.
const KINDS: Record<string, AdapterErrorKind> = {
  authentication_error: 'auth',
  billing_error: 'limit',
  rate_limit_error: 'limit',
}

// A spend limit the owner set comes back as a 400 invalid_request_error, like
// a malformed request, and only its wording tells the two apart.
const SPENT = /^You have reached your specified (workspace )?API usage limits/

const kindOf = (error: { type?: string; message?: string }): AdapterErrorKind =>
  SPENT.test(error.message ?? '') ? 'limit' : (KINDS[error.type ?? ''] ?? 'other')

const CACHE = { type: 'ephemeral' }

const headers = (apiKey: string) => ({ 'x-api-key': apiKey, 'anthropic-version': VERSION })

export class AnthropicClient implements ModelClient {
  name = 'anthropic'
  constructor(private opts: { apiKey: string; model: string; baseUrl?: string; maxTokens?: number }) {}

  async chat(messages: Msg[], tools: ToolSpec[], opts: ChatOptions = {}): Promise<ModelReply> {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
    const res = await send(`${this.opts.baseUrl ?? BASE}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers(this.opts.apiKey) },
      body: JSON.stringify({
        model: opts.model ?? this.opts.model,
        // Thinking is always on for Claude Opus 5.5 and counts toward
        // max_tokens, so a cap sized for the answer alone cuts replies off.
        // The cap costs nothing until used and is not counted against the
        // output rate limit. A stream gets 64000, where the effort page says
        // to start a model that thinks hard across tool calls. A whole reply
        // gets 16000, as in the docs' thinking examples: they warn against a
        // large cap without a stream, as a network may drop a connection left
        // idle that long.
        max_tokens: this.opts.maxTokens ?? (opts.onText ? 64_000 : 16_000),
        // Tools, then the system prompt, open every request of a turn
        // unchanged, so each ends in a cache mark and later steps read them
        // for a fraction of the price. Two marks, because the system prompt
        // carries the bot's memory and can change between turns while the
        // tools seldom do. Below the model's minimum, 512 tokens on Opus 5.5,
        // a mark is ignored rather than refused.
        ...(system ? { system: [{ type: 'text', text: system, cache_control: CACHE }] } : {}),
        messages: toAnthropic(messages),
        ...(tools.length
          ? {
              tools: tools.map((t, i) => ({
                name: t.name,
                description: t.description,
                input_schema: t.schema,
                ...(i === tools.length - 1 ? { cache_control: CACHE } : {}),
              })),
            }
          : {}),
        ...(opts.onText ? { stream: true } : {}),
      }),
    })
    const j = opts.onText ? await this.stream(res, opts.onText) : await jsonOrThrow(res, this.name)
    const blocks: any[] = j.content ?? []
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
      toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input })),
      stop: j.stop_reason ? (STOPS[j.stop_reason] ?? 'other') : undefined,
      raw: blocks,
    }
  }

  // Builds the message a whole reply would have been, block by block, so both
  // are read by the code above and raw is the same either way. A thinking
  // block's text and its signature come in deltas of their own, and a tool
  // call's input as pieces of one JSON string.
  private async stream(res: Response, onText: (delta: string) => void): Promise<any> {
    const content: any[] = []
    const json: string[] = []
    let stop_reason: string | undefined
    for await (const { data } of sse(res, this.name)) {
      const e = JSON.parse(data)
      switch (e.type) {
        case 'content_block_start':
          content[e.index] = e.content_block
          break
        case 'content_block_delta': {
          const b = content[e.index]
          const d = e.delta
          if (d.type === 'text_delta') {
            b.text += d.text
            onText(d.text)
          }
          if (d.type === 'input_json_delta') json[e.index] = (json[e.index] ?? '') + d.partial_json
          if (d.type === 'thinking_delta') b.thinking += d.thinking
          if (d.type === 'signature_delta') b.signature = d.signature
          break
        }
        case 'content_block_stop':
          // A call that takes no input sends no pieces, and keeps the {} it
          // started with.
          if (json[e.index]) content[e.index].input = safeArgs(json[e.index])
          break
        case 'message_delta':
          stop_reason = e.delta.stop_reason
          break
        case 'message_stop':
          return { content, stop_reason }
        // Once the stream has begun the status can no longer change, so a
        // failure from then on arrives as an event of its own.
        case 'error':
          throw Object.assign(new Error(`anthropic: ${e.error.message}`), { kind: kindOf(e.error) })
      }
    }
    // Half a reply must not pass for a whole one: a tool call could be missing
    // most of its input, or a thinking block the signature the next step needs.
    throw new Error('anthropic closed the stream before the reply was complete')
  }
}

// Every request goes through here. A refusal leaves with its status and the
// kind its error type gives it, and a request that never arrived as other.
async function send(url: string, init: RequestInit, fetchImpl?: typeof fetch): Promise<Response> {
  const res = await reach('anthropic', url, init, fetchImpl).catch((e: Error) => {
    throw Object.assign(e, { kind: 'other' })
  })
  if (res.ok) return res
  const body = await readText(res, 'anthropic')
  let error: { type?: string; message?: string } | undefined
  try {
    error = JSON.parse(body).error
  } catch {
    // not JSON, such as a proxy's error page: quoted as it came
  }
  throw Object.assign(new Error(`anthropic ${res.status}: ${body.slice(0, 500)}`), {
    status: res.status,
    // A body that is not Anthropic's says nothing but its status.
    kind: error?.type ? kindOf(error) : classifyError(body, res.status),
  })
}

// The conversation as Anthropic messages. A turn that came from this client
// goes back as it came, thinking blocks and their signatures included: within
// a tool-use turn the API requires them and refuses one that was changed. The
// results of one step go back together in one user message, a tool_result per
// call in the calls' order, as the docs ask for parallel calls.
function toAnthropic(messages: Msg[]): { role: string; content: unknown }[] {
  const out: { role: string; content: unknown }[] = []
  let results: unknown[] | undefined
  for (const m of messages) {
    if (m.role === 'tool') {
      const r = { type: 'tool_result', tool_use_id: m.id, content: m.content, ...(m.isError ? { is_error: true } : {}) }
      if (results) results.push(r)
      else out.push({ role: 'user', content: (results = [r]) })
      continue
    }
    results = undefined
    if (m.role === 'system') continue
    if ('raw' in m && m.raw) {
      out.push({ role: 'assistant', content: m.raw })
    } else if ('toolCalls' in m && m.toolCalls.length) {
      out.push({
        role: 'assistant',
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
        ],
      })
    } else {
      out.push({ role: m.role, content: m.content })
    }
  }
  return out
}

export const anthropic: ProviderSpec = {
  id: 'anthropic-api',
  label: 'Anthropic',
  keyEnv: 'ANTHROPIC_API_KEY',
  keyUrl: 'https://platform.claude.com/keys/api-keys',
  // The docs' pick for most work.
  defaultModel: MODEL,
  client: (opts) => new AnthropicClient(opts),
  verify: async ({ apiKey, baseUrl = BASE, fetchImpl }) => {
    // The list is paged, 20 to a page unless asked for more. Every model on it
    // calls tools, and a retired one is left off unless asked for.
    const res = await send(`${baseUrl}/models?limit=1000`, { headers: headers(apiKey) }, fetchImpl)
    const ids: string[] = ((await jsonOrThrow(res, 'anthropic')).data ?? []).map((m: { id: string }) => m.id)
    return ids.includes(MODEL) ? [MODEL, ...ids.filter((id) => id !== MODEL)] : ids
  },
}
