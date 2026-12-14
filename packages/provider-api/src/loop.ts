import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js'
import { readFileSync } from 'node:fs'
import { AdapterError, type AdapterErrorKind, type AgentEvent, type ProviderAdapter } from '@agentda/core'
import { classifyError, type ModelClient, type ModelReply, type Msg, type StopReason, type ToolCall, type ToolSpec } from './clients'

// The agent loop for API-key and local providers. Unlike the vendor CLIs, these
// come with no harness — so the loop is ours, which means the approval gate is
// simply a function call before executing a tool. No hooks, no shims, no races
// (compare ADR 0001 and ADR 0003): a tool cannot run unless `gate` says so.
//
// This is also the policy hedge. If a vendor ever closes the subscription path,
// bots keep working through here on metered billing.

export interface ApiTurnOptions {
  resume?: string
  mcpConfig?: string
  systemPromptFile?: string
  // The bot's own model, which outranks the one the adapter was built with.
  model?: string
  // What was said before this turn, oldest first. These providers keep no
  // session, so without it every message starts a new conversation.
  history?: { role: 'user' | 'assistant'; content: string }[]
  // Supplied per turn by the runner, which knows the bot's policy. Returning
  // 'deny' means the tool never executes; the model is told it was refused, and
  // why — an approval answered with "but cc anna" is a denial whose reason IS
  // the instruction, and dropping it loses the amendment (FR-21).
  gate?: (
    tool: string,
    input: unknown,
    opts?: { forceAsk?: boolean },
  ) => Promise<{ decision: 'allow' | 'deny'; reason?: string }>
  maxSteps?: number
}

// A failed turn's hint shows on every surface: the chat page, the old panel,
// a chat bridge, the terminal. So it names no page.
const HINTS: Partial<Record<AdapterErrorKind, string>> = {
  auth: 'The provider refused this API key. Check it with the provider, or replace it with a new one.',
  limit:
    'This API key is over its rate limit or out of quota. Wait a minute and try again, or check its usage and billing with the provider. API use is billed apart from a chat subscription.',
}

// Why a reply stopped when it did not simply finish, in words for the person
// waiting on it. Without these the turn closes on an unexplained "(no reply)".
const STOPPED: Partial<Record<StopReason, string>> = {
  // Both limits end up here: what the model may write in one reply, and what
  // it can read and write together, which a long conversation fills.
  length: 'the reply was cut off because it hit the model\'s length limit',
  refusal: 'the model declined to answer this',
  filtered: 'the provider\'s content filter blocked the reply',
}

// The rest of a reply's calls after a denial were part of the plan the person
// just turned down, so none of them runs or asks. Each still needs a result,
// or the next request is refused.
const DROPPED = 'Not run: an earlier call in this step was denied.'

export class ApiAdapter implements ProviderAdapter {
  name: string
  // Text arrives as deltas whenever the client can stream. Gating is
  // in-process here, so it is genuinely mid-turn and cannot race.
  capabilities = { streaming: true, tools: true, midTurnGating: true }

  constructor(
    private client: ModelClient,
    name?: string,
  ) {
    this.name = name ?? client.name
  }

  async *startTurn(input: string, opts: ApiTurnOptions = {}): AsyncGenerator<AgentEvent> {
    const tools = await MpcTools.open(opts.mcpConfig)
    const messages: Msg[] = []
    const system = [opts.systemPromptFile ? safeRead(opts.systemPromptFile) : '', unstarted(tools.failed.map((f) => f.server))]
      .filter(Boolean)
      .join('\n\n')
    if (system) messages.push({ role: 'system', content: system })
    // A turn that failed leaves the person's message with no reply after it,
    // so the next one would send two in a row. Not every API takes that, so
    // two in a row from one side go as one.
    for (const m of [...(opts.history ?? []), { role: 'user' as const, content: input }]) {
      const last = messages.at(-1)
      if (last?.role === m.role) last.content += `\n\n${m.content}`
      else messages.push({ ...m })
    }

    const specs = tools.specs()
    // A hard step cap: without one, a model that keeps calling tools burns the
    // user's money in a loop nobody asked for. Twelve, because reading a
    // handful of emails is a list call plus one call each.
    const maxSteps = opts.maxSteps ?? 12
    // The runner joins text events with nothing between them, so text from a
    // later step needs a break or "Let me check." runs into the answer.
    let spoke = false

    try {
      // Before the first request, so it is said even when the model call
      // fails, and inside the try, so the servers that did start are closed
      // when the caller stops listening here.
      for (const f of tools.failed) {
        yield { type: 'warning', message: `Could not start ${f.server}, so its tools were left out of this turn: ${f.why}.` }
      }
      for (let step = 0; step < maxSteps; step++) {
        // chat() reports text through a callback, and a generator can only
        // yield from its own body. So text waits in a queue, and the loop
        // below passes it on while the request is still in flight.
        const texts: string[] = []
        let wake = () => {}
        let said = false
        const say = (text: string) => {
          if (!text) return
          if (!said && spoke) texts.push('\n\n')
          said = true
          texts.push(text)
          wake()
        }
        let pending = true
        // An empty model is no model: bot.toml can say model = "", and the
        // Claude adapter reads that the same way.
        const chat = this.client.chat(messages, specs, { model: opts.model || undefined, onText: say })
        // A failure is reported by the await below. Until then this keeps it
        // from counting as an unhandled rejection, and ends the wait either way.
        void chat
          .catch(() => {})
          .then(() => {
            pending = false
            wake()
          })
        while (pending || texts.length) {
          if (!texts.length) await new Promise<void>((r) => (wake = r))
          while (texts.length) yield { type: 'text', text: texts.shift()! }
        }

        let reply: ModelReply
        try {
          reply = await chat
        } catch (err) {
          const e = err as { message: string; status?: number; kind?: AdapterErrorKind }
          const kind = e.kind ?? classifyError(e.message, e.status)
          throw new AdapterError(kind, e.message, HINTS[kind])
        }
        // A client that cannot stream never called onText, so its text goes
        // out whole. One that did has already delivered all of it.
        if (!said) say(reply.text)
        while (texts.length) yield { type: 'text', text: texts.shift()! }
        spoke ||= said

        // A reply that was cut off, refused or blocked ends the turn even when
        // it carries tool calls: half a call is nothing to act on. One that
        // stopped for a reason the provider gives no name for, with nothing in
        // it, would otherwise close the turn without a word: Gemini does that
        // for a malformed call.
        const why =
          (reply.stop && STOPPED[reply.stop]) ||
          (reply.stop === 'other' && !reply.text && !reply.toolCalls.length ? 'the model stopped without answering' : undefined)
        if (why || !reply.toolCalls.length) {
          if (why) yield { type: 'warning', message: why }
          yield { type: 'result', sessionId: 'api', resultText: reply.text || undefined, raw: {} }
          return
        }

        messages.push({ role: 'assistant', content: reply.text, toolCalls: reply.toolCalls, raw: reply.raw })

        let denied = false
        for (const call of reply.toolCalls) {
          // Nothing ran, so there is nothing to show for it either.
          if (denied) {
            messages.push({ role: 'tool', id: call.id, name: call.name, content: DROPPED, isError: true })
            continue
          }
          yield { type: 'tool_call', name: call.name, input: call.input }
          let res: { ok: boolean; text: string }
          if (!tools.has(call.name)) {
            // A name the model made up. Put to the gate, it would become an
            // approval card for a tool that does not exist.
            res = { ok: false, text: `No such tool: ${call.name}` }
          } else {
            const verdict = opts.gate
              ? await opts.gate(call.name, call.input)
              : { decision: 'deny' as const, reason: 'no gate is wired, so nothing may run' }
            // The model hears the refusal AND the reason, exactly like the
            // permissionDecisionReason the CLI providers get, and nothing more.
            // With "so it was not run and nothing was done or saved" before the
            // reason, gemma4 told the person a denied note was kept in 20 of 32
            // replies, against 6 of 41 without it.
            denied = verdict.decision === 'deny'
            res = denied
              ? { ok: false, text: `Denied: ${verdict.reason ?? 'the human refused this action.'}` }
              : await tools.call(call)
          }
          messages.push({ role: 'tool', id: call.id, name: call.name, content: res.text, isError: !res.ok })
          yield { type: 'tool_result', name: call.name, ok: res.ok }
        }
      }

      // Out of steps: say so rather than pretending the turn finished cleanly.
      yield {
        type: 'warning',
        message: `stopped after ${maxSteps} tool steps — the task may be unfinished`,
      }
      yield { type: 'result', sessionId: 'api', raw: {} }
    } finally {
      await tools.close()
    }
  }
}

// What a tool process gets from the daemon's environment: the machine's own
// settings, when set, and nothing else. The daemon holds provider keys, bridge
// tokens and connector secrets, and a server may be a third-party pack run with
// npx. Anything more a server needs goes in its own env in mcp.json.
// NODE_USE_ENV_PROXY because Node's fetch ignores the proxy variables without
// it. No npm_config_*: some of those hold registry tokens, and npx still finds
// ~/.npmrc through HOME.
const MACHINE = [
  'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]

export function machineEnv(): Record<string, string> {
  const env = getDefaultEnvironment()
  for (const k of MACHINE) {
    const v = process.env[k]
    if (v !== undefined) env[k] = v
  }
  return env
}

// How long a tool call may run before the model is told it failed. The SDK's
// own 60 s cut short the code server's bash, which may be given 600 s, and the
// model heard "failed" while the command ran on, so it could run it again. A
// shipped tool with a clock of its own stops what it started when that runs
// out, and says so; this waits a minute past the longest of those.
// MCP_TOOL_TIMEOUT, which the Claude provider hands its CLI, sets it here too
// when it is a whole number in digits, or with an exponent as in 1e6 or
// 1.8e6, which claude's docs say it reads the same way. Anything else gets 11
// minutes, or 1.9 and 1.0 would mean 1 ms, and 0x10 16 ms.
// Node fires a timer set past 2^31 - 1 ms at once, so that is the most it can be.
export function toolTimeout(raw = process.env.MCP_TOOL_TIMEOUT): number {
  const ms = /^\d+(?:(?:\.\d+)?e\+?\d+)?$/i.test(raw ?? '') ? Number(raw) : 0
  return ms > 0 && Math.floor(ms) === ms ? Math.min(ms, 2 ** 31 - 1) : 11 * 60_000
}

// A limit as the model reads it: "11 minutes", or "90 seconds" when it is not
// whole minutes.
export function inWords(ms: number): string {
  const [n, unit] = ms % 60_000 ? [ms / 1000, 'second'] : [ms / 60_000, 'minute']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

// MCP servers for the loop: connect, list tools, call them. Tool names are
// prefixed mcp__<server>__<tool> so one gate policy covers every provider.
class MpcTools {
  private constructor(
    private clients: Map<string, Client>,
    private tools: ToolSpec[],
    private route: Map<string, { server: string; tool: string }>,
    // Servers that would not start, and why, in words safe to show anyone.
    readonly failed: { server: string; why: string }[] = [],
  ) {}

  static async open(configPath?: string): Promise<MpcTools> {
    const clients = new Map<string, Client>()
    const tools: ToolSpec[] = []
    const route = new Map<string, { server: string; tool: string }>()
    if (!configPath) return new MpcTools(clients, tools, route)

    let servers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }> = {}
    try {
      servers = JSON.parse(readFileSync(configPath, 'utf8')).mcpServers ?? {}
    } catch {
      return new MpcTools(clients, tools, route)
    }

    const machine = machineEnv()
    // All at once, so one slow to start holds up none of the others. One after
    // another, the assistant's five took 1.2 s before every turn's first
    // request, against 0.3 s together.
    const started = await Promise.all(
      Object.entries(servers).map(async ([name, cfg]) => {
        try {
          const client = new Client({ name: 'agentda', version: '0.1.0' }, { capabilities: {} })
          await client.connect(
            new StdioClientTransport({
              command: cfg.command,
              args: cfg.args ?? [],
              env: { ...machine, ...cfg.env },
            }),
          )
          clients.set(name, client)
          return { name, listed: (await client.listTools()).tools }
        } catch (err) {
          // The turn goes on with the servers that did start. Left at that, it
          // went on in silence: with every tsx server dead on a TMPDIR too deep
          // for its socket, gemma4 made up a README summary.
          return { name, why: why(err) }
        }
      }),
    )
    const failed: { server: string; why: string }[] = []
    // In the order they are listed, however they finished starting, so every
    // turn offers the same tools the same way, which a prompt cache needs.
    for (const s of started) {
      if (!s.listed) {
        failed.push({ server: s.name, why: s.why })
        continue
      }
      for (const t of s.listed) {
        const prefixed = `mcp__${s.name}__${t.name}`
        tools.push({
          name: prefixed,
          description: t.description ?? '',
          schema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        })
        route.set(prefixed, { server: s.name, tool: t.name })
      }
    }
    return new MpcTools(clients, tools, route, failed)
  }

  specs(): ToolSpec[] {
    return this.tools
  }

  has(name: string): boolean {
    return this.route.has(name)
  }

  // For a tool has() knows. ok is false for anything the model should read as
  // a failure, including a result the server itself marked as an error.
  async call(call: ToolCall): Promise<{ ok: boolean; text: string }> {
    const target = this.route.get(call.name)!
    const timeout = toolTimeout()
    try {
      const res: any = await this.clients.get(target.server)!.callTool({ name: target.tool, arguments: call.input }, undefined, { timeout })
      const parts = (res.content ?? []).map((c: any) => (c.type === 'text' ? c.text : `[${c.type}]`))
      return { ok: !res.isError, text: parts.join('\n') || '(no output)' }
    } catch (err) {
      // Our own limit, which the SDK words as "Request timed out", reads as a
      // call that did nothing, and a model told that runs it again. The SDK's
      // timer puts the limit in the error. A server can send the same code back
      // itself, and then it did answer.
      const e = err as { code?: unknown; data?: { timeout?: unknown } }
      if (e.code === ErrorCode.RequestTimeout && e.data?.timeout === timeout) {
        return { ok: false, text: `Tool failed: no answer within ${inWords(timeout)}; what it started may still be running, so check before you run it again.` }
      }
      return { ok: false, text: `Tool failed: ${(err as Error).message}` }
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close().catch(() => {})))
  }
}

function safeRead(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

// What stopped a server, in words of our own. A failed spawn quotes its
// command, and an error the server sent back can say anything, a token
// included, so neither message is passed on. A system error's code and an
// MCP error's number carry nothing of the entry.
function why(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  if (code === 'ENOENT') return 'its command was not found'
  if (code === ErrorCode.ConnectionClosed) return 'it stopped before it was ready'
  if (code === ErrorCode.RequestTimeout) return 'it did not answer in time'
  return typeof code === 'number' || /^E[A-Z]+$/.test(String(code)) ? `it failed as it started (${code})` : 'it failed as it started'
}

// For the model, after everything else it is told. The daemon's briefing can
// still call the service connected, and a model that is not told otherwise
// answers with what it imagines the tools would have said. Listing the
// servers as mcp__github__* did worse than saying nothing: gemma4 read the
// list as the tools it had.
function unstarted(servers: string[]): string {
  if (!servers.length) return ''
  const one = servers.length === 1
  const names = one ? servers[0] : `${servers.slice(0, -1).join(', ')} and ${servers.at(-1)}`
  return [
    '# Tools that did not start',
    `${names} could not be started, so this turn has no tools from ${one ? 'it' : 'them'}. Whatever the lists above say, you cannot read from or act on ${servers.join(' or ')} now.`,
    `If the person asks for something that needs ${one ? 'it' : 'them'}, say that it cannot be reached right now. Do not guess or make up what it would have said.`,
  ].join('\n')
}
