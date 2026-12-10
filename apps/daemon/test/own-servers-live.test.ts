import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultPolicy, type Persona } from '@agentda/core'
import { ApiAdapter, type ModelClient, type Msg } from '@agentda/provider-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ownServers, type ServerEntry } from '../src/servers'

// Agentda's own servers, started the way a turn on the API loop starts them:
// by ApiAdapter, which hands each one the machine's settings and its entry,
// and nothing else of this process's environment. The servers, and what they
// start (git, docker, Chromium), are real. The model is a stand-in that makes
// the calls a test lists, so as to the model this is SYNTHETIC. Nothing here
// leaves the machine: the git remote is answered by a script, and docker is
// pointed at an engine that does not exist.
//
//   AGENTDA_LIVE=1 pnpm test:live apps/daemon/test/own-servers-live.test.ts
const live = process.env.AGENTDA_LIVE === '1'
const docker = spawnSync('docker', ['--version']).status === 0
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentda-own-servers-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const bot = (over: Partial<Persona>): Persona => {
  const dir = join(root, 'bot')
  mkdirSync(join(dir, 'memory'), { recursive: true })
  return {
    id: 'chief',
    dir,
    name: 'Chief',
    prompt: '',
    provider: 'ollama',
    providers: [{ provider: 'ollama' }],
    allowMeteredFailover: false,
    policy: defaultPolicy(),
    tools: [],
    agentdaTools: false,
    browser: false,
    desktop: false,
    email: false,
    code: false,
    browserSurface: 'shadow',
    scope: [],
    routines: [],
    packs: [],
    coordinator: false,
    triggers: [],
    skills: [],
    ...over,
  }
}

// One turn with only this server, in which the model makes these calls, one
// a step. What each returned, as the model read it, and the tools it was shown.
async function turn(server: string, entry: ServerEntry, calls: { tool: string; input?: Record<string, unknown> }[]) {
  const mcpConfig = join(root, `${server}.json`)
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [server]: entry } }))
  let tools: string[] = []
  const results: Extract<Msg, { role: 'tool' }>[] = []
  const model: ModelClient = {
    name: 'stand-in',
    chat: async (messages, specs) => {
      tools = specs.map((s) => s.name)
      const last = messages.at(-1)!
      if (last.role === 'tool') results.push(last)
      const next = calls[results.length]
      return next
        ? { text: '', toolCalls: [{ id: `c${results.length}`, name: `mcp__${server}__${next.tool}`, input: next.input ?? {} }], stop: 'tools' }
        : { text: 'done', toolCalls: [], stop: 'end' }
    },
  }
  for await (const _ of new ApiAdapter(model).startTurn('go', { mcpConfig, gate: async () => ({ decision: 'allow' }) })) {
    // the results are what the model was told
  }
  return { tools, results }
}

describe.runIf(live)('the servers Agentda runs for a bot, on the API loop', () => {
  it('runs agentda, which keeps a memory note and reads it back, and offers no file tools without a folder in scope', async () => {
    const p = bot({ agentdaTools: true })
    const { tools, results } = await turn('agentda', ownServers(p, process.env, repoRoot, () => '').agentda, [
      { tool: 'memory_write', input: { file: 'people.md', content: 'Manager: Lena Park' } },
      { tool: 'memory_read' },
    ])
    expect(results.map((r) => r.isError)).toEqual([false, false])
    expect(results[0].content).toBe('wrote people.md (18 bytes)')
    expect(results[1].content).toContain('Manager: Lena Park')
    expect(readFileSync(join(p.dir, 'memory', 'people.md'), 'utf8')).toBe('Manager: Lena Park')
    expect(tools.filter((t) => t.startsWith('mcp__agentda__file_'))).toEqual([])
  }, 60_000)

  it('runs code, whose git reads the repository in scope and pushes with the ssh agent the daemon was given', async () => {
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: work })
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    // The remote's ssh is a script that writes down the agent it was handed
    // and connects to nothing.
    const saw = join(root, 'ssh-saw')
    const ssh = join(root, 'fake-ssh')
    writeFileSync(ssh, `#!/bin/sh\nprintf '%s' "$SSH_AUTH_SOCK" > '${saw}'\necho 'no network here' >&2\nexit 1\n`, { mode: 0o755 })
    git('remote', 'add', 'origin', 'ssh://agentda-test.invalid/repo.git')
    git('config', 'core.sshCommand', ssh)
    writeFileSync(join(work, 'notes.md'), 'draft\n')

    const agent = join(root, 'made-up-agent.sock')
    // A GIT_SSH_COMMAND in the shell running the tests would outrank the fake
    // ssh; an empty one is left out of the entry.
    const entry = ownServers(bot({ code: true, scope: [work] }), { ...process.env, SSH_AUTH_SOCK: agent, GIT_SSH_COMMAND: '' }, repoRoot, () => '').code
    const { results } = await turn('code', entry, [{ tool: 'git_status' }, { tool: 'git_push' }])
    expect(results[0].isError).toBe(false)
    expect(results[0].content).toMatch(/^## /)
    expect(results[0].content).toContain('?? notes.md')
    expect(results[1].content).toContain('no network here')
    expect(readFileSync(saw, 'utf8')).toBe(agent)
  }, 60_000)

  // A mailbox on this machine, on a port nobody listens on: the refusal names
  // the address the entry gave.
  it('runs email, which reaches for the mailbox its entry names', async () => {
    const closed = createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const port = (closed.address() as AddressInfo).port
    await new Promise((r) => closed.close(r))
    const mailbox = { AGENTDA_IMAP_HOST: '127.0.0.1', AGENTDA_IMAP_PORT: String(port), AGENTDA_IMAP_USER: 'ana', AGENTDA_IMAP_PASS: 'made-up-0001' }
    const entry = ownServers(bot({ email: true }), { ...process.env, ...mailbox }, repoRoot, () => '').email
    const { tools, results } = await turn('email', entry, [{ tool: 'email_list' }])
    expect(tools).toEqual(expect.arrayContaining(['mcp__email__email_list', 'mcp__email__email_read', 'mcp__email__email_send']))
    expect(results[0].isError).toBe(true)
    expect(results[0].content).toContain(`127.0.0.1:${port}`)
  }, 60_000)

  // The engine is never reached: the entry points docker at a socket nobody
  // listens on, and the error docker gives names it.
  it.runIf(docker)('runs desktop, whose docker talks to the engine the entry names', async () => {
    const engine = join(root, 'no-engine.sock')
    const entry = ownServers(bot({ desktop: true }), { ...process.env, DOCKER_HOST: `unix://${engine}` }, repoRoot, () => '').desktop
    const { tools, results } = await turn('desktop', entry, [{ tool: 'desktop_screenshot' }])
    expect(tools).toContain('mcp__desktop__desktop_screenshot')
    expect(results[0].isError).toBe(true)
    expect(results[0].content).toContain(engine)
  }, 60_000)

  it('runs browser, which opens a page in Playwright’s Chromium and reads it', async () => {
    const page = createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>check</title><p>Seen by the browser server</p>'))
    await new Promise<void>((r) => page.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`
    // Frames go nowhere: nothing listens on port 9, and the server carries on.
    const preview = () => 'http://127.0.0.1:9/api/preview/chief?token=t'
    try {
      const entry = ownServers(bot({ browser: true }), process.env, repoRoot, preview).browser
      const { results } = await turn('browser', entry, [{ tool: 'browser_navigate', input: { url } }, { tool: 'browser_read' }, { tool: 'browser_close' }])
      expect(results.map((r) => r.isError)).toEqual([false, false, false])
      expect(results[1].content).toContain('Seen by the browser server')
    } finally {
      page.close()
    }
  }, 120_000)
})
