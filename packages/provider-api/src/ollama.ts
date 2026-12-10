import {
  type ChatOptions,
  decoded,
  jsonOrThrow,
  type ModelClient,
  type ModelReply,
  type Msg,
  reach,
  safeArgs,
  type StopReason,
  type ToolSpec,
} from './clients'

// Ollama's own chat API, not its OpenAI-compatible /v1, because only this one
// takes a context window. Left to itself Ollama gives a model 4,096 tokens on
// a machine with less than 24 GiB of VRAM, and cuts a prompt that does not fit
// down to its last 2,050 tokens. The assistant's prompt and tools alone are
// about 8,000, so through /v1 the model never saw most of them, and nothing
// said so.

// In tokens: the assistant's prompt and tools take about 8k, a replayed
// history up to 3k, and one connector result can be 6k or more. On a 24 GB Mac
// llama3.1:8b then takes 8.5 GiB, against 6.4 at 16k and 4.9 at Ollama's own
// 4k. Ollama holds a model trained on less to its own limit.
const NUM_CTX = 32_768

// In tokens, the most one reply may run to. Ollama sets no cap of its own, and
// one llama reply that would not stop held the shared server for 302 s, until
// fetch gave up on it. The longest real reply in the assistant's live runs was
// 2,040 tokens, gemma4 listing 21 GitHub issues, and the longest tool call 95.
// This leaves twice that, and llama3.1:8b on an M4 Pro ran into it after 107 s,
// loading included: well inside the 300 s fetch waits for a reply.
const NUM_PREDICT = 4096

const STOPS: Record<string, StopReason> = { stop: 'end', length: 'length' }

export class OllamaClient implements ModelClient {
  name = 'ollama'
  constructor(private opts: { baseUrl: string; model: string; numCtx?: number; numPredict?: number }) {}

  async chat(messages: Msg[], tools: ToolSpec[], opts: ChatOptions = {}): Promise<ModelReply> {
    const res = await reach(this.name, `${this.opts.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: opts.model ?? this.opts.model,
        messages: messages.map(toOllama),
        ...(tools.length
          ? {
              tools: tools.map((t) => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.schema },
              })),
            }
          : {}),
        // Ollama streams unless told not to.
        stream: !!opts.onText,
        // A reply that reaches the cap ends with done_reason length, which the
        // loop reports as cut off.
        options: { num_ctx: this.opts.numCtx ?? NUM_CTX, num_predict: this.opts.numPredict ?? NUM_PREDICT },
      }),
    })
    // An unknown model is a 404 in plain JSON even when a stream was asked
    // for, so only a 2xx is read as one.
    const j = opts.onText && res.ok ? await this.stream(res, opts.onText) : await jsonOrThrow(res, this.name)
    const m = j.message ?? {}
    const toolCalls = (m.tool_calls ?? []).map((c: any, i: number) => ({
      // The loop pairs each result with its call by id. Ollama 0.33.2 sends
      // one, the documented shape has none, and a call's place in the reply
      // is as good as any.
      id: c.id ?? `call_${i}`,
      name: c.function?.name ?? '',
      input: safeArgs(c.function?.arguments),
    }))
    let stop: StopReason | undefined = j.done_reason ? (STOPS[j.done_reason] ?? 'other') : undefined
    // Ollama says stop for a reply that ends in tool calls, too.
    if (stop === 'end' && toolCalls.length) stop = 'tools'
    return { text: m.content ?? '', toolCalls, stop, raw: j.message }
  }

  // Folds a streamed reply into the object a whole one would have been, so
  // both are read by the same code above. The body is one JSON object a line,
  // not server-sent events, and only the last says done.
  private async stream(res: Response, onText: (delta: string) => void): Promise<any> {
    const message: Record<string, any> = { role: 'assistant', content: '' }
    let buf = ''
    for await (const chunk of decoded(res, this.name)) {
      const lines = (buf + chunk).split('\n')
      buf = lines.pop()!
      for (const line of lines) {
        const j = JSON.parse(line)
        // Once the stream has begun the status can no longer change, so a
        // failure from then on arrives as a line of its own.
        if (j.error) throw new Error(`${this.name}: ${j.error}`)
        const { content, thinking, tool_calls } = j.message ?? {}
        if (content) {
          message.content += content
          onText(content)
        }
        // A thinking model's reasoning is not the reply, but it is part of
        // the turn the model expects to be given back.
        if (thinking) message.thinking = (message.thinking ?? '') + thinking
        // Each call arrives whole, in a line of its own.
        if (tool_calls) (message.tool_calls ??= []).push(...tool_calls)
        if (j.done) return { ...j, message }
      }
    }
    // Half a reply must not pass for a whole one: a tool call could be missing.
    throw new Error(`${this.name} closed the stream before the reply was complete`)
  }
}

function toOllama(m: Msg): unknown {
  if ('raw' in m && m.raw) return m.raw
  // Ollama has no field for a call that failed, so the text says it.
  if (m.role === 'tool') return { role: 'tool', content: m.isError ? `Error: ${m.content}` : m.content, tool_name: m.name }
  if ('toolCalls' in m && m.toolCalls?.length) {
    return {
      role: 'assistant',
      content: m.content,
      tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.input } })),
    }
  }
  return { role: m.role, content: m.content }
}
