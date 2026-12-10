import type { AdapterErrorKind } from '@agentda/core'
import {
  type ChatOptions,
  getJson,
  jsonOrThrow,
  type ModelClient,
  type ModelReply,
  type Msg,
  type ProviderSpec,
  reach,
  readText,
  sse,
  type StopReason,
  type ToolSpec,
} from './clients'

const BASE = 'https://generativelanguage.googleapis.com/v1beta'

// Why a reply ended, in our words. Everything that means the content was
// flagged or blocked reads as filtered. A reason not named here, such as a
// malformed call, is other and ends the turn without a warning.
const STOPS: Record<string, StopReason> = {
  STOP: 'end',
  MAX_TOKENS: 'length',
  // Cut short at the per-request cap with more to come, which only happens
  // when more output was asked for than this client ever asks for.
  CONTINUATION: 'length',
  SAFETY: 'filtered',
  RECITATION: 'filtered',
  LANGUAGE: 'filtered',
  BLOCKLIST: 'filtered',
  PROHIBITED_CONTENT: 'filtered',
  SPII: 'filtered',
  IMAGE_SAFETY: 'filtered',
  IMAGE_PROHIBITED_CONTENT: 'filtered',
  IMAGE_RECITATION: 'filtered',
  ESCALATION: 'filtered',
  PUP_LIMITED_DISABLED: 'filtered',
}

export class GeminiClient implements ModelClient {
  name = 'gemini'
  constructor(private opts: { apiKey: string; model: string; baseUrl?: string }) {}

  async chat(messages: Msg[], tools: ToolSpec[], opts: ChatOptions = {}): Promise<ModelReply> {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
    const method = opts.onText ? 'streamGenerateContent?alt=sse' : 'generateContent'
    // The key rides in a header, never in the address, which proxies and
    // access logs keep.
    const res = await reach('gemini', `${this.opts.baseUrl ?? BASE}/models/${opts.model ?? this.opts.model}:${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.opts.apiKey },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: toContents(messages),
        ...(tools.length
          ? {
              tools: [
                {
                  // MCP servers describe arguments in JSON Schema, which is what
                  // parametersJsonSchema takes. parameters takes Google's own
                  // OpenAPI subset and refuses fields it does not know.
                  functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.schema })),
                },
              ],
            }
          : {}),
      }),
    })
    // A refused request is answered in plain JSON even when a stream was
    // asked for, so only a 2xx is read as one.
    if (!res.ok) throw await refusal(res)
    const j = opts.onText ? await stream(res, opts.onText) : await jsonOrThrow(res, 'gemini')
    const c = j.candidates?.[0]
    const parts: any[] = c?.content?.parts ?? []
    const toolCalls = parts
      .filter((p) => p.functionCall)
      // Gemini 2.5 can send a call with no id, and then its result goes back
      // with none: an id made up here would match nothing on their side.
      .map((p) => ({ id: p.functionCall.id ?? '', name: p.functionCall.name, input: p.functionCall.args ?? {} }))
    const finish: string | undefined = c?.finishReason
    return {
      text: parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join(''),
      toolCalls,
      stop: finish
        ? finish === 'STOP' && toolCalls.length
          ? 'tools'
          : (STOPS[finish] ?? 'other')
        : j.promptFeedback?.blockReason
          ? 'filtered'
          : undefined,
      // The turn as Gemini wrote it, thought signatures included. Gemini 3 and
      // 4 refuse the next step of a tool turn that comes back without them.
      raw: parts.length ? c.content : undefined,
    }
  }
}

// A streamed reply, gathered into the response a whole one would have been,
// so both are read by the same code. Every part is kept as it came: a thought
// signature can arrive on a part whose text is empty, and a part that carries
// one must never be merged with another.
async function stream(res: Response, onText: (delta: string) => void) {
  const parts: any[] = []
  let finishReason: string | undefined
  let blockReason: string | undefined
  for await (const { data } of sse(res, 'gemini')) {
    const j = JSON.parse(data)
    // Once the stream has begun the status can no longer change, so a
    // failure from then on arrives as an event of its own.
    if (j.error) throw Object.assign(new Error(`gemini: ${j.error.message ?? data}`), kindOf(j.error))
    const c = j.candidates?.[0]
    for (const p of c?.content?.parts ?? []) {
      parts.push(p)
      if (p.text) onText(p.text)
    }
    finishReason ??= c?.finishReason
    blockReason ??= j.promptFeedback?.blockReason
  }
  // Gemini sends no end-of-stream event. A reply is whole once a chunk says
  // why it finished, or that the prompt was blocked and nothing will follow.
  // Half a reply must not pass for a whole one: a later call, or the signature
  // the next request needs, could be in the part that never came.
  if (!finishReason && !blockReason) throw new Error('gemini closed the stream before the reply was complete')
  return { candidates: [{ content: { role: 'model', parts }, finishReason }], promptFeedback: { blockReason } }
}

// A refused request, in Gemini's own words when the body has them.
async function refusal(res: Response) {
  const body = await readText(res, 'gemini')
  let error: any
  try {
    error = JSON.parse(body).error
  } catch {
    // not JSON, such as a proxy's error page: quoted as it came
  }
  return Object.assign(new Error(`gemini ${res.status}: ${error?.message ?? body.slice(0, 500)}`), { status: res.status }, kindOf(error))
}

// The kind of a failure when Gemini's error says it plainly. A refused key is
// a 400, the status of any malformed request, so only the reason tells them
// apart. Anything else is left to the status and the wording.
function kindOf(error: any): { kind?: AdapterErrorKind } {
  if (error?.details?.some((d: { reason?: string }) => d.reason === 'API_KEY_INVALID')) return { kind: 'auth' }
  // A rate limit or an empty prepaid balance, or a country where the free
  // tier needs billing turned on first.
  if (error?.status === 'RESOURCE_EXHAUSTED' || error?.status === 'FAILED_PRECONDITION') return { kind: 'limit' }
  return {}
}

// The conversation as Gemini contents. A model turn that came with its own
// form goes back exactly as it came. The results of one step's calls go back
// together in one user content, one functionResponse part each, as the docs
// show for parallel calls.
function toContents(messages: Msg[]): unknown[] {
  const out: { role: string; parts: any[] }[] = []
  for (const m of messages) {
    if (m.role === 'system') continue
    if (m.role === 'tool') {
      // A call that failed reports under error, which is the key the docs
      // name for a function that could not run.
      const part = { functionResponse: { id: m.id || undefined, name: m.name, response: m.isError ? { error: m.content } : { result: m.content } } }
      const last = out.at(-1)
      if (last?.parts[0]?.functionResponse) last.parts.push(part)
      else out.push({ role: 'user', parts: [part] })
    } else if ('toolCalls' in m && m.raw) {
      out.push(m.raw as { role: string; parts: any[] })
    } else if ('toolCalls' in m && m.toolCalls.length) {
      out.push({
        role: 'model',
        parts: [
          ...(m.content ? [{ text: m.content }] : []),
          ...m.toolCalls.map((c) => ({ functionCall: { id: c.id || undefined, name: c.name, args: c.input } })),
        ],
      })
    } else {
      out.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })
    }
  }
  return out
}

// generateContent also serves Gemini's speech, picture, video and Live audio
// models, and two made for one narrow job, so the method alone does not make
// a model one to chat with. Families named other than gemini-* are not listed
// for function calling at all.
const NOT_CHAT = /tts|image|nano-banana|omni|live|native-audio|transcribe|robotics|decision/

export const gemini: ProviderSpec = {
  id: 'gemini-api',
  label: 'Gemini',
  keyEnv: 'GEMINI_API_KEY',
  keyUrl: 'https://aistudio.google.com/apikey',
  // The docs' pick for everyday agentic work, with function calling, and on
  // the free tier as well as the paid one.
  defaultModel: 'gemini-4-hydrogen',
  client: (opts) => new GeminiClient(opts),
  verify: async ({ apiKey, baseUrl = BASE, fetchImpl }) => {
    // The list is paged, 50 at a time unless asked otherwise, and names come
    // back as models/<id> while every other call takes the bare id.
    const j = await getJson('gemini', `${baseUrl}/models?pageSize=1000`, { 'x-goog-api-key': apiKey }, fetchImpl)
    // An empty list comes back as {}, with no models field at all.
    const ids: string[] = (j.models ?? [])
      .filter((m: { supportedGenerationMethods?: string[] }) => m.supportedGenerationMethods?.includes('generateContent'))
      .map((m: { name: string }) => m.name.replace(/^models\//, ''))
      .filter((id: string) => id.startsWith('gemini-') && !NOT_CHAT.test(id))
    return [...ids.filter((id) => id === gemini.defaultModel), ...ids.filter((id) => id !== gemini.defaultModel)]
  },
}
