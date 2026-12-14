import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { amendmentReason } from '@agentda/core'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ApiAdapter, classifyError, type ModelClient, type ModelReply, type Msg, toolTimeout } from '../src/index'
import { inWords } from '../src/loop'

// SYNTHETIC: every model reply here is scripted by hand. The tools are real:
// ./tool-server.ts, started over stdio the way the runner starts any MCP
// server, a real child process speaking the real protocol.

// A scripted model: each entry is what the model "replies" on that step. Lets
// the loop's own behavior be tested exactly, with no network and no vendor.
// An entry's deltas go to onText first, the way a streaming client reports
// text before its reply is whole.
function scripted(
  replies: Array<Partial<ModelReply> & { deltas?: string[] }>,
): ModelClient & { seen: Msg[][]; models: (string | undefined)[] } {
  let i = 0
  const seen: Msg[][] = []
  const models: (string | undefined)[] = []
  return {
    name: 'scripted',
    seen,
    models,
    async chat(messages, _tools, opts) {
      seen.push(structuredClone(messages))
      models.push(opts?.model)
      const { deltas = [], ...r } = replies[Math.min(i++, replies.length - 1)]
      for (const d of deltas) opts?.onText?.(d)
      return { text: deltas.join(''), toolCalls: [], ...r }
    },
  }
}

const collect = async (gen: AsyncIterable<any>) => {
  const out: any[] = []
  for await (const e of gen) out.push(e)
  return out
}

const texts = (events: any[]) => events.filter((e) => e.type === 'text').map((e) => e.text)
// The tool results the model was sent with its second request.
const results = (model: { seen: Msg[][] }) => model.seen[1].filter((m) => m.role === 'tool')

// Made in beforeAll: a run that filters out every test here never runs afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-loop-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

// The mcp.json entry that starts ./tool-server.ts with this env, and an
// mcp.json that starts it as the server `fixture`.
const repo = fileURLToPath(new URL('../../..', import.meta.url))
const server = (env?: Record<string, string>) => ({
  command: process.execPath,
  args: [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'packages/provider-api/test/tool-server.ts')],
  env,
})
let configs = 0
const fixture = (env?: Record<string, string>) => {
  const path = join(dir, `mcp-${++configs}.json`)
  writeFileSync(path, JSON.stringify({ mcpServers: { fixture: server(env) } }))
  return path
}

describe('agent loop gating', () => {
  it('a plain answer ends the turn with a result', async () => {
    const events = await collect(new ApiAdapter(scripted([{ text: 'hello' }])).startTurn('hi'))
    expect(events.map((e) => e.type)).toEqual(['text', 'result'])
    expect(events[0].text).toBe('hello')
  })

  it('refuses every tool when no gate is supplied — fail closed', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__fixture__works', input: {} }] }, { text: 'understood' }])
    const events = await collect(new ApiAdapter(model).startTurn('do it', { mcpConfig: fixture() }))
    expect(events.some((e) => e.type === 'tool_call')).toBe(true)
    // The model is told, in the transcript, that it was refused. Had the
    // tool run, it would have said "done".
    expect(results(model)[0].content).toBe('Denied: no gate is wired, so nothing may run')
  }, 20_000)

  it('a denied tool never executes, and the model hears the denial and why, an amendment kept whole', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__fixture__works', input: { to: 'a@b.c' } }] }, { text: 'ok, stopping' }])
    // An approval answered with a change comes back as a denial whose reason
    // is the person's instruction (FR-21).
    const amendment = amendmentReason('send it to the other address instead')
    let asked = ''
    await collect(
      new ApiAdapter(model).startTurn('send it', {
        mcpConfig: fixture(),
        gate: async (tool) => {
          asked = tool
          return { decision: 'deny', reason: amendment }
        },
      }),
    )
    expect(asked).toBe('mcp__fixture__works')
    // Unchanged and with nothing after it, so it still reads as what the
    // person asked for.
    expect(results(model)[0].content).toBe(`Denied: ${amendment}`)
  }, 20_000)

  it('keeps a tapped deny, which comes with no reason, to a bare refusal, since saying more made gemma4 claim the work', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__fixture__works', input: {} }] }, { text: 'ok' }])
    await collect(new ApiAdapter(model).startTurn('go', { mcpConfig: fixture(), gate: async () => ({ decision: 'deny' }) }))
    expect(results(model)[0].content).toBe('Denied: the human refused this action.')
  }, 20_000)

  it('offers every tool call to the gate one at a time, each run before the next is asked about', async () => {
    const model = scripted([
      {
        toolCalls: [
          { id: '1', name: 'mcp__fixture__works', input: {} },
          { id: '2', name: 'mcp__fixture__fails', input: {} },
        ],
      },
      { text: 'done' },
    ])
    const log: string[] = []
    const turn = new ApiAdapter(model).startTurn('go', {
      mcpConfig: fixture(),
      gate: async (t) => {
        log.push(`gate ${t}`)
        return { decision: 'allow' }
      },
    })
    for await (const e of turn) if (e.type === 'tool_call' || e.type === 'tool_result') log.push(`${e.type} ${e.name}`)
    expect(log).toEqual([
      'tool_call mcp__fixture__works',
      'gate mcp__fixture__works',
      'tool_result mcp__fixture__works',
      'tool_call mcp__fixture__fails',
      'gate mcp__fixture__fails',
      'tool_result mcp__fixture__fails',
    ])
  }, 20_000)

  it('drops the rest of a reply’s calls once one is denied, since they belong to the plan the person turned down', async () => {
    const model = scripted([
      {
        toolCalls: [
          { id: '1', name: 'mcp__fixture__works', input: { n: 1 } },
          { id: '2', name: 'mcp__fixture__works', input: { n: 2 } },
          { id: '3', name: 'mcp__fixture__fails', input: { n: 3 } },
          { id: '4', name: 'mcp__fixture__works', input: { n: 4 } },
        ],
      },
      { text: 'Understood, I left it there.' },
    ])
    const asked: unknown[] = []
    const events = await collect(
      new ApiAdapter(model).startTurn('go', {
        mcpConfig: fixture(),
        gate: async (_tool, input: any) => {
          asked.push(input)
          return input.n === 2 ? { decision: 'deny', reason: 'not that one' } : { decision: 'allow' }
        },
      }),
    )
    // No card for the last two, and no step to show: neither ran.
    expect(asked).toEqual([{ n: 1 }, { n: 2 }])
    expect(events).toEqual([
      { type: 'tool_call', name: 'mcp__fixture__works', input: { n: 1 } },
      { type: 'tool_result', name: 'mcp__fixture__works', ok: true },
      { type: 'tool_call', name: 'mcp__fixture__works', input: { n: 2 } },
      { type: 'tool_result', name: 'mcp__fixture__works', ok: false },
      { type: 'text', text: 'Understood, I left it there.' },
      { type: 'result', sessionId: 'api', resultText: 'Understood, I left it there.', raw: {} },
    ])
    // Every call still has its result, or the next request would be refused,
    // and the model is asked again so it can answer the person.
    const dropped = 'Not run: an earlier call in this step was denied.'
    expect(results(model)).toEqual([
      { role: 'tool', id: '1', name: 'mcp__fixture__works', content: 'done', isError: false },
      { role: 'tool', id: '2', name: 'mcp__fixture__works', content: 'Denied: not that one', isError: true },
      { role: 'tool', id: '3', name: 'mcp__fixture__fails', content: dropped, isError: true },
      { role: 'tool', id: '4', name: 'mcp__fixture__works', content: dropped, isError: true },
    ])
    expect(model.seen).toHaveLength(2)
  }, 20_000)

  it('never puts a tool name the model made up to the gate, where it would become a card for a tool that does not exist', async () => {
    const model = scripted([
      {
        toolCalls: [
          { id: '1', name: 'mcp__github__repo_delete', input: { repo: 'agentda' } },
          { id: '2', name: 'mcp__fixture__works', input: {} },
        ],
      },
      { text: 'done' },
    ])
    const asked: string[] = []
    const events = await collect(
      new ApiAdapter(model).startTurn('go', {
        mcpConfig: fixture(),
        gate: async (t) => {
          asked.push(t)
          return { decision: 'allow' }
        },
      }),
    )
    expect(asked).toEqual(['mcp__fixture__works'])
    // It is still a step the person sees fail, and it is no denial: the
    // call after it runs.
    expect(events.slice(0, 4)).toEqual([
      { type: 'tool_call', name: 'mcp__github__repo_delete', input: { repo: 'agentda' } },
      { type: 'tool_result', name: 'mcp__github__repo_delete', ok: false },
      { type: 'tool_call', name: 'mcp__fixture__works', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__works', ok: true },
    ])
    expect(results(model)).toEqual([
      { role: 'tool', id: '1', name: 'mcp__github__repo_delete', content: 'No such tool: mcp__github__repo_delete', isError: true },
      { role: 'tool', id: '2', name: 'mcp__fixture__works', content: 'done', isError: false },
    ])
  }, 20_000)

  it('stops at the step cap and says so, instead of looping on the user’s money', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__x__loop', input: {} }] }]) // always calls a tool
    const events = await collect(new ApiAdapter(model).startTurn('go', { maxSteps: 3 }))
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(3)
    expect(events.some((e) => e.type === 'warning' && /stopped after 3/.test(e.message))).toBe(true)
    expect(events.at(-1).type).toBe('result')
  })

  it('allows twelve steps when no cap is given: a list call, then a read of each thing listed', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__x__loop', input: {} }] }])
    const events = await collect(new ApiAdapter(model).startTurn('go'))
    expect(events.filter((e) => e.type === 'tool_call')).toHaveLength(12)
    expect(events.some((e) => e.type === 'warning' && /stopped after 12/.test(e.message))).toBe(true)
  })

  it('surfaces provider failures with the right kind', async () => {
    const boom: ModelClient = {
      name: 'boom',
      async chat() {
        throw Object.assign(new Error('nope'), { status: 429 })
      },
    }
    await expect(collect(new ApiAdapter(boom).startTurn('hi'))).rejects.toMatchObject({ kind: 'limit' })
  })

  it('trusts the kind a client already worked out over its own reading of the status', async () => {
    // Gemini refuses a bad key with a 400, which the status alone would file
    // under "other". Only the client can tell, so its word wins.
    const boom: ModelClient = {
      name: 'boom',
      async chat() {
        throw Object.assign(new Error('gemini 400: the key was not accepted'), { status: 400, kind: 'auth' })
      },
    }
    await expect(collect(new ApiAdapter(boom).startTurn('hi'))).rejects.toMatchObject({
      name: 'AdapterError',
      kind: 'auth',
      message: 'gemini 400: the key was not accepted',
      hint: expect.stringContaining('refused this API key'),
    })
  })

  it('hints at what to do about a refused key without naming a page, since the chat page, bridges and terminal all show it', async () => {
    const refused: ModelClient = {
      name: 'refused',
      async chat() {
        throw Object.assign(new Error('refused 401: invalid api key'), { status: 401 })
      },
    }
    const err = await collect(new ApiAdapter(refused).startTurn('hi')).catch((e) => e)
    expect(err.kind).toBe('auth')
    expect(err.hint).toMatch(/refused this API key/)
    expect(err.hint).not.toMatch(/page|panel|settings|screen/i)
  })
})

describe('what a tool process is handed', () => {
  it('gets the machine’s settings and its own env, which wins, and none of the daemon’s secrets', async () => {
    // Made-up names and values, set in this process the way the daemon holds
    // its keys and tokens.
    vi.stubEnv('AGENTDA_CANARY_SECRET', 'from-the-daemon')
    vi.stubEnv('SSL_CERT_DIR', '/from/the/daemon')
    vi.stubEnv('SSL_CERT_FILE', '/from/the/daemon')
    // Without it, Node's fetch in the server goes around the proxy it was handed.
    vi.stubEnv('NODE_USE_ENV_PROXY', '1')
    try {
      const own = { SSL_CERT_FILE: '/from/the/entry', AGENTDA_CANARY_OWN: 'from-the-entry' }
      const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__fixture__env', input: {} }] }, { text: 'ok' }])
      await collect(new ApiAdapter(model).startTurn('go', { mcpConfig: fixture(own), gate: async () => ({ decision: 'allow' }) }))
      const env = JSON.parse(results(model)[0].content)
      expect(env.AGENTDA_CANARY_SECRET).toBeUndefined()
      expect(env.SSL_CERT_DIR).toBe('/from/the/daemon')
      expect(env.SSL_CERT_FILE).toBe('/from/the/entry')
      expect(env.AGENTDA_CANARY_OWN).toBe('from-the-entry')
      expect(env.NODE_USE_ENV_PROXY).toBe('1')
      // Nor anything else outside the list. Only names are compared, so a
      // failure prints no value. macOS adds __CF_USER_TEXT_ENCODING to every
      // process it starts.
      // The contract's list, written out again so a change to the code's own
      // copy shows up here.
      const machine = [
        ...Object.keys(getDefaultEnvironment()),
        'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
        'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
        'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
      ]
      const allowed = new Set([...machine, ...Object.keys(own), '__CF_USER_TEXT_ENCODING'])
      expect(Object.keys(env).filter((k) => !allowed.has(k))).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  }, 20_000)
})

describe('a tool server that will not start', () => {
  it('is named to the person and the model before the first request, with no secret, and the servers that did start still serve', async () => {
    // One command that does not exist and one that exits at once, around the
    // fixture. Each carries made-up secrets in its command line and env.
    const env = { AGENTDA_CANARY_SECRET: 'canary-in-the-env' }
    const mcpConfig = join(dir, 'mcp-unstarted.json')
    writeFileSync(
      mcpConfig,
      JSON.stringify({
        mcpServers: {
          gone: { command: join(dir, 'canary-in-the-command'), args: ['--token', 'canary-in-the-args'], env },
          fixture: server(),
          quits: { command: process.execPath, args: ['-e', 'process.exit(3)', '--', '--token', 'canary-in-the-args'], env },
        },
      }),
    )
    const systemPromptFile = join(dir, 'system-unstarted.md')
    writeFileSync(systemPromptFile, '# Your services\n- GitHub: connected')

    const log: string[] = []
    const asked: { system: string; tools: string[] }[] = []
    const model: ModelClient = {
      name: 'scripted',
      async chat(messages, tools) {
        log.push('request')
        asked.push({ system: messages[0].role === 'system' ? messages[0].content : '', tools: tools.map((t) => t.name) })
        return asked.length === 1 ? { text: '', toolCalls: [{ id: '1', name: 'mcp__fixture__works', input: {} }] } : { text: 'done', toolCalls: [] }
      },
    }
    const turn = new ApiAdapter(model).startTurn('go', { mcpConfig, systemPromptFile, gate: async () => ({ decision: 'allow' }) })
    for await (const e of turn) log.push(e.type === 'warning' ? e.message : e.type === 'tool_result' ? `${e.type} ${e.ok}` : e.type)

    expect(log).toEqual([
      'Could not start gone, so its tools were left out of this turn: its command was not found.',
      'Could not start quits, so its tools were left out of this turn: it stopped before it was ready.',
      'request',
      'tool_call',
      'tool_result true',
      'request',
      'text',
      'result',
    ])
    expect(log.join('\n')).not.toMatch(/canary/)
    // Told after the briefing that calls a service connected, and on every
    // step of the turn.
    for (const { system } of asked) {
      expect(system).toBe(
        [
          '# Your services\n- GitHub: connected\n',
          '# Tools that did not start',
          'gone and quits could not be started, so this turn has no tools from them. Whatever the lists above say, you cannot read from or act on gone or quits now.',
          'If the person asks for something that needs them, say that it cannot be reached right now. Do not guess or make up what it would have said.',
        ].join('\n'),
      )
    }
    expect(asked[0].tools).toEqual(['mcp__fixture__works', 'mcp__fixture__fails', 'mcp__fixture__throws', 'mcp__fixture__env'])
  }, 20_000)

  it('says it of one server and them of several, so the sentence reads as one a person would write', async () => {
    const mcpConfig = join(dir, 'mcp-one-unstarted.json')
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { github: { command: process.execPath, args: ['-e', 'process.exit(3)'] } } }))
    const model = scripted([{ text: 'GitHub cannot be reached right now.' }])
    const events = await collect(new ApiAdapter(model).startTurn('list my PRs', { mcpConfig }))
    expect(events[0]).toEqual({ type: 'warning', message: 'Could not start github, so its tools were left out of this turn: it stopped before it was ready.' })
    expect(model.seen[0][0]).toEqual({
      role: 'system',
      content: [
        '# Tools that did not start',
        'github could not be started, so this turn has no tools from it. Whatever the lists above say, you cannot read from or act on github now.',
        'If the person asks for something that needs it, say that it cannot be reached right now. Do not guess or make up what it would have said.',
      ].join('\n'),
    })
  }, 20_000)

  it('starts the servers together, so one slow to start holds up none of the others, and offers their tools in the order they are listed', async () => {
    // `waits` answers only once `makes` has started, and quits after 5 s.
    // Started one after another in this order, it would have quit.
    const made = join(dir, 'made')
    const mcpConfig = join(dir, 'mcp-together.json')
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { waits: server({ FIXTURE_AWAITS: made }), makes: server({ FIXTURE_MAKES: made }) } }))
    let offered: string[] = []
    const model: ModelClient = {
      name: 'scripted',
      async chat(_messages, tools) {
        offered = tools.map((t) => t.name)
        return { text: 'hi', toolCalls: [] }
      },
    }
    const events = await collect(new ApiAdapter(model).startTurn('hello', { mcpConfig }))
    expect(events.map((e) => e.type)).toEqual(['text', 'result'])
    expect(offered).toEqual(['waits', 'makes'].flatMap((s) => ['works', 'fails', 'throws', 'env'].map((t) => `mcp__${s}__${t}`)))
  }, 20_000)

  it('adds nothing to what the model is told when every server started', async () => {
    const model = scripted([{ text: 'hi' }])
    const systemPromptFile = join(dir, 'system-started.md')
    writeFileSync(systemPromptFile, 'You are terse.')
    const events = await collect(new ApiAdapter(model).startTurn('hello', { mcpConfig: fixture(), systemPromptFile }))
    expect(events.map((e) => e.type)).toEqual(['text', 'result'])
    expect(model.seen[0][0]).toEqual({ role: 'system', content: 'You are terse.' })
  }, 20_000)
})

describe('what the model is sent', () => {
  it('sends the system prompt, then the earlier turns, then the new message, so a follow-up is read in context', async () => {
    const systemPromptFile = join(dir, 'system.md')
    writeFileSync(systemPromptFile, 'You are terse.')
    const model = scripted([{ text: 'Rome.' }])
    await collect(
      new ApiAdapter(model).startTurn('And of Italy?', {
        systemPromptFile,
        history: [
          { role: 'user', content: 'What is the capital of France?' },
          { role: 'assistant', content: 'Paris.' },
        ],
      }),
    )
    expect(model.seen[0]).toEqual([
      { role: 'system', content: 'You are terse.' },
      { role: 'user', content: 'What is the capital of France?' },
      { role: 'assistant', content: 'Paris.' },
      { role: 'user', content: 'And of Italy?' },
    ])
  })

  it('sends two messages in a row from one side as one, since a turn that failed leaves the person’s message unanswered', async () => {
    const model = scripted([{ text: 'Here they are.' }])
    const history = [
      { role: 'user' as const, content: 'List my open issues.' },
      { role: 'assistant' as const, content: 'Which repository?' },
      { role: 'user' as const, content: 'agentda' },
    ]
    await collect(new ApiAdapter(model).startTurn('try again', { history }))
    expect(model.seen[0]).toEqual([
      { role: 'user', content: 'List my open issues.' },
      { role: 'assistant', content: 'Which repository?' },
      { role: 'user', content: 'agentda\n\ntry again' },
    ])
    // The caller's history is read, not written.
    expect(history[2].content).toBe('agentda')
  })

  it('asks for the bot’s own model on every step, not the one the adapter was built with', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__x__read', input: {} }] }, { text: 'done' }])
    await collect(new ApiAdapter(model).startTurn('go', { model: 'small-and-cheap' }))
    expect(model.models).toEqual(['small-and-cheap', 'small-and-cheap'])

    const plain = scripted([{ text: 'hi' }])
    await collect(new ApiAdapter(plain).startTurn('hello'))
    expect(plain.models).toEqual([undefined]) // the client falls back to its own

    // bot.toml can say model = "", which names nothing to ask for.
    const blank = scripted([{ text: 'hi' }])
    await collect(new ApiAdapter(blank).startTurn('hello', { model: '' }))
    expect(blank.models).toEqual([undefined])
  })

  it('hands a provider’s own form of its turn back untouched on the next step', async () => {
    // Thinking blocks and reasoning items mean nothing to the loop, but the
    // vendor wants them back exactly as it sent them.
    const raw = { content: [{ type: 'thinking', thinking: 'the user wants the file', signature: 'abc' }] }
    const calls = [{ id: '1', name: 'mcp__x__read', input: {}, meta: { thoughtSignature: 'xyz' } }]
    const model = scripted([{ text: 'Looking.', toolCalls: calls, raw }, { text: 'done' }])
    await collect(new ApiAdapter(model).startTurn('go'))
    expect(model.seen[1].at(-2)).toEqual({ role: 'assistant', content: 'Looking.', toolCalls: calls, raw })
  })
})

describe('text events', () => {
  it('puts a break between the text of two steps, so narration does not run into the answer', async () => {
    const model = scripted([
      { text: 'Let me check.', toolCalls: [{ id: '1', name: 'mcp__x__prs', input: {} }] },
      { text: 'You have 3 PRs.' },
    ])
    const events = await collect(new ApiAdapter(model).startTurn('how many PRs?'))
    // The runner joins every text event with '' and shows the result.
    expect(texts(events).join('')).toBe('Let me check.\n\nYou have 3 PRs.')
  })

  it('adds no break when the earlier steps said nothing', async () => {
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__x__prs', input: {} }] }, { text: 'You have 3 PRs.' }])
    const events = await collect(new ApiAdapter(model).startTurn('how many PRs?'))
    expect(texts(events)).toEqual(['You have 3 PRs.'])
  })

  it('passes text on while the request is still in flight', async () => {
    let finish!: () => void
    const held = new Promise<void>((r) => (finish = r))
    const slow: ModelClient = {
      name: 'slow',
      async chat(_messages, _tools, opts) {
        opts?.onText?.('Hel')
        await held
        opts?.onText?.('lo')
        return { text: 'Hello', toolCalls: [] }
      },
    }
    const turn = new ApiAdapter(slow).startTurn('hi')
    // The reply does not exist yet: chat() is parked until finish() is called.
    expect((await turn.next()).value).toEqual({ type: 'text', text: 'Hel' })
    const next = turn.next()
    finish()
    expect((await next).value).toEqual({ type: 'text', text: 'lo' })
    // The whole text came back with the reply too. It is not said twice.
    expect(await collect(turn)).toEqual([{ type: 'result', sessionId: 'api', resultText: 'Hello', raw: {} }])
  })

  it('breaks once before a later step’s first delta, not before each one', async () => {
    const model = scripted([
      { deltas: ['Let me ', 'check.'], toolCalls: [{ id: '1', name: 'mcp__x__prs', input: {} }] },
      { deltas: ['You have ', '3 PRs.'] },
    ])
    const events = await collect(new ApiAdapter(model).startTurn('how many PRs?'))
    expect(texts(events)).toEqual(['Let me ', 'check.', '\n\n', 'You have ', '3 PRs.'])
    // All of a step's text is out before the first of its tool calls.
    expect(events.map((e) => e.type)).toEqual(['text', 'text', 'tool_call', 'tool_result', 'text', 'text', 'text', 'result'])
  })

  it('still breaks when a step that said nothing came between the two that spoke', async () => {
    const call = (id: string) => [{ id, name: 'mcp__x__prs', input: {} }]
    const model = scripted([{ text: 'Let me check.', toolCalls: call('1') }, { toolCalls: call('2') }, { text: 'You have 3 PRs.' }])
    const events = await collect(new ApiAdapter(model).startTurn('how many PRs?'))
    expect(texts(events)).toEqual(['Let me check.', '\n\n', 'You have 3 PRs.'])
  })

  it('keeps what already streamed when the request then fails, and still fails', async () => {
    const dies: ModelClient = {
      name: 'dies',
      async chat(_messages, _tools, opts) {
        opts?.onText?.('The answer is')
        await new Promise((r) => setTimeout(r, 5))
        throw Object.assign(new Error('dies 503: upstream went away'), { status: 503 })
      },
    }
    const turn = new ApiAdapter(dies).startTurn('hi')
    expect((await turn.next()).value).toEqual({ type: 'text', text: 'The answer is' })
    await expect(turn.next()).rejects.toMatchObject({ name: 'AdapterError', kind: 'other', message: 'dies 503: upstream went away' })
  })
})

describe('tool results', () => {
  it('says how each call went, and marks every kind of failure for the model', async () => {
    const model = scripted([
      {
        toolCalls: [
          { id: '1', name: 'mcp__fixture__works', input: {} },
          { id: '2', name: 'mcp__fixture__fails', input: {} },
          { id: '3', name: 'mcp__fixture__throws', input: {} },
          { id: '4', name: 'mcp__fixture__missing', input: {} },
          { id: '5', name: 'mcp__fixture__works', input: { blocked: true } },
        ],
      },
      { text: 'done' },
    ])
    const events = await collect(
      new ApiAdapter(model).startTurn('go', {
        mcpConfig: fixture(),
        gate: async (_tool, input: any) => (input.blocked ? { decision: 'deny', reason: 'not that one' } : { decision: 'allow' }),
      }),
    )
    // Each result follows its own call, so a UI can tick steps off in order.
    expect(events.slice(0, -2)).toEqual([
      { type: 'tool_call', name: 'mcp__fixture__works', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__works', ok: true },
      { type: 'tool_call', name: 'mcp__fixture__fails', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__fails', ok: false },
      { type: 'tool_call', name: 'mcp__fixture__throws', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__throws', ok: false },
      { type: 'tool_call', name: 'mcp__fixture__missing', input: {} },
      { type: 'tool_result', name: 'mcp__fixture__missing', ok: false },
      { type: 'tool_call', name: 'mcp__fixture__works', input: { blocked: true } },
      { type: 'tool_result', name: 'mcp__fixture__works', ok: false },
    ])
    expect(results(model)).toEqual([
      { role: 'tool', id: '1', name: 'mcp__fixture__works', content: 'done', isError: false },
      { role: 'tool', id: '2', name: 'mcp__fixture__fails', content: 'no such file', isError: true },
      { role: 'tool', id: '3', name: 'mcp__fixture__throws', content: expect.stringMatching(/^Tool failed: .*the server gave up/), isError: true },
      { role: 'tool', id: '4', name: 'mcp__fixture__missing', content: 'No such tool: mcp__fixture__missing', isError: true },
      { role: 'tool', id: '5', name: 'mcp__fixture__works', content: 'Denied: not that one', isError: true },
    ])
  }, 20_000)
})

describe('how long a tool call may run', () => {
  it('outlasts the longest a shipped tool runs on its own clock, and takes MCP_TOOL_TIMEOUT when it is a whole number in digits or with an exponent', () => {
    try {
      // The code server's bash may be given up to 600 s, and kills what it
      // started then. This waits a minute longer, so bash says so itself.
      vi.stubEnv('MCP_TOOL_TIMEOUT', undefined)
      expect(toolTimeout()).toBe(660_000)
      vi.stubEnv('MCP_TOOL_TIMEOUT', '3600000')
      expect(toolTimeout()).toBe(3_600_000)
    } finally {
      vi.unstubAllEnvs()
    }
    // Number() would read the last six as 1, 1.5, 0.001, 1.9, 16 and Infinity.
    for (const raw of ['', '0', '-5', 'soon', '0.5', '30m', '64_000', '1.0', '1.5e0', '1e-3', '1.9', '0x10', 'Infinity']) {
      expect(toolTimeout(raw), raw).toBe(660_000)
    }
    // An exponent, which claude reads too.
    expect(toolTimeout('1e6')).toBe(1_000_000)
    expect(toolTimeout('2E6')).toBe(2_000_000)
    expect(toolTimeout('1.8e6')).toBe(1_800_000)
    expect(toolTimeout('1e+6')).toBe(1_000_000)
    // Node fires a timer set any longer at once.
    expect(toolTimeout('1000000000000')).toBe(2 ** 31 - 1)
    expect(toolTimeout('1e12')).toBe(2 ** 31 - 1)
    expect(toolTimeout('1e400')).toBe(2 ** 31 - 1)
  })

  it('tells the model a call that ran past it may still be running, so it checks before running it again', async () => {
    vi.stubEnv('MCP_TOOL_TIMEOUT', '300')
    try {
      const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__fixture__works', input: { ms: 3000 } }] }, { text: 'ok' }])
      const at: Record<string, number> = {}
      const turn = new ApiAdapter(model).startTurn('go', { mcpConfig: fixture(), gate: async () => ({ decision: 'allow' }) })
      for await (const e of turn) at[e.type] ??= Date.now()
      expect(results(model)).toEqual([
        {
          role: 'tool',
          id: '1',
          name: 'mcp__fixture__works',
          content: 'Tool failed: no answer within 0.3 seconds; what it started may still be running, so check before you run it again.',
          isError: true,
        },
      ])
      // Told at the limit, not when the call came back 3 s in.
      expect(at.tool_result - at.tool_call).toBeLessThan(2000)
    } finally {
      vi.unstubAllEnvs()
    }
  }, 20_000)

  it('passes on a timeout a server sends back itself, in its own words, since it did answer', async () => {
    // For something further along that ran out of time on the server's clock.
    const model = scripted([{ toolCalls: [{ id: '1', name: 'mcp__fixture__throws', input: { code: -32001 } }] }, { text: 'ok' }])
    await collect(new ApiAdapter(model).startTurn('go', { mcpConfig: fixture(), gate: async () => ({ decision: 'allow' }) }))
    expect(results(model)).toEqual([
      { role: 'tool', id: '1', name: 'mcp__fixture__throws', content: 'Tool failed: MCP error -32001: the server gave up', isError: true },
    ])
  }, 20_000)

  it('words the limit the way a person would say it', () => {
    expect(inWords(660_000)).toBe('11 minutes')
    expect(inWords(60_000)).toBe('1 minute')
    expect(inWords(90_000)).toBe('90 seconds')
    expect(inWords(1000)).toBe('1 second')
    expect(inWords(300)).toBe('0.3 seconds')
  })
})

describe('a reply that did not simply finish', () => {
  it('says why in plain words instead of ending on an unexplained empty reply', async () => {
    const said: Record<string, string> = {}
    for (const stop of ['length', 'refusal', 'filtered'] as const) {
      const events = await collect(new ApiAdapter(scripted([{ stop }])).startTurn('hi'))
      expect(events.map((e) => e.type), stop).toEqual(['warning', 'result'])
      said[stop] = events[0].message
    }
    expect(said.length).toMatch(/cut off/)
    expect(said.refusal).toMatch(/declined/)
    expect(said.filtered).toMatch(/filter/)
  })

  it('stays quiet about an ordinary ending', async () => {
    for (const stop of ['end', 'tools', 'other', undefined] as const) {
      const events = await collect(new ApiAdapter(scripted([{ text: 'hello', stop }])).startTurn('hi'))
      expect(events.map((e) => e.type), String(stop)).toEqual(['text', 'result'])
    }
  })

  it('says so when a reply stops for a reason it gives no name for and has nothing in it', async () => {
    // Gemini ends a malformed call this way: no text, no calls, and a reason
    // that maps to nothing more specific.
    const events = await collect(new ApiAdapter(scripted([{ stop: 'other' }])).startTurn('hi'))
    expect(events.map((e) => e.type)).toEqual(['warning', 'result'])
    expect(events[0].message).toMatch(/stopped without answering/)
  })

  it('does not act on the tool calls of a reply that was cut off', async () => {
    // A call that hit the output limit can be missing half its arguments.
    const model = scripted([{ text: 'Sending', toolCalls: [{ id: '1', name: 'mcp__fixture__works', input: {} }], stop: 'length' }])
    let asked = 0
    const events = await collect(
      new ApiAdapter(model).startTurn('send it', {
        mcpConfig: fixture(),
        gate: async () => {
          asked++
          return { decision: 'allow' }
        },
      }),
    )
    expect(asked).toBe(0)
    expect(events.map((e) => e.type)).toEqual(['text', 'warning', 'result'])
  }, 20_000)
})

describe('classifyError', () => {
  it('maps status codes first, then wording', () => {
    expect(classifyError('whatever', 401)).toBe('auth')
    expect(classifyError('whatever', 429)).toBe('limit')
    expect(classifyError('invalid api key')).toBe('auth')
    expect(classifyError('rate limit exceeded')).toBe('limit')
    expect(classifyError('segfault')).toBe('other')
  })

  it('reads a refused key out of the wording when the status is a plain 400, which is what Gemini sends', () => {
    expect(classifyError('gemini 400: {"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}', 400)).toBe('auth')
    expect(classifyError('Incorrect API key provided', 400)).toBe('auth')
    expect(classifyError('openai-api 400: unknown parameter', 400)).toBe('other')
  })
})
