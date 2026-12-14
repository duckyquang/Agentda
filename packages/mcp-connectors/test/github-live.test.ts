import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, loadPersona, withPacks } from '@agentda/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type CallResult, checkGithub, connector, connectorPack, connectorPacks, CONNECTORS, ConnectorRuntime, listedTitle } from '../src/index'

// The GitHub connector against the real GitHub API, not a mock of it. The
// conformance suite (specs.test.ts) proves each tool sends a sane request; only
// this proves the paths, params and response shapes match what GitHub really
// returns. Every read tool is called; no write, outbound or destructive tool
// is — those are checked to be gated instead, with no network at all.
//
// Opt-in: AGENTDA_LIVE=1 and GITHUB_TOKEN. Behind an HTTPS proxy, Node's fetch
// needs NODE_USE_ENV_PROXY=1 (Node >= 22.21) or it goes around the proxy.
// AGENTDA_LIVE_GITHUB_REPO picks the repository (owner/name); it must be one
// the token can read and that this checkout tracks as `origin`.
const live = process.env.AGENTDA_LIVE === '1' && !!process.env.GITHUB_TOKEN
const [owner, repo] = (process.env.AGENTDA_LIVE_GITHUB_REPO ?? 'duckyquang/Agentda').split('/')
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()

const spec = connector('github')!
const readTools = spec.tools.filter((t) => t.risk === 'read').map((t) => t.name)
const R = { owner, repo }

// What each call returned, for the evidence table. Excerpts only: tokens never
// appear in responses, but bodies can be long.
const results: { tool: string; args: string; status: string; excerpt: string }[] = []
const called = new Set<string>()

describe.runIf(live)(`GitHub connector against the live API (${owner}/${repo})`, () => {
  const rt = new ConnectorRuntime(spec, process.env)
  const call = async (tool: string, args: Record<string, unknown>, excerpt?: (r: CallResult) => string): Promise<CallResult> => {
    called.add(tool)
    const r = await rt.call(tool, args)
    const line = (excerpt ? excerpt(r) : r.text).replace(/\s+/g, ' ').slice(0, 120)
    results.push({ tool, args: JSON.stringify(args), status: `${r.ok ? 'ok' : 'error'} ${r.status}`, excerpt: line })
    return r
  }
  // GitHub's 404 names the endpoint it matched in documentation_url. A wrong
  // path gets a bare "Not Found" pointing at the REST root, so this tells "no
  // such issue" apart from "no such route".
  const expectRouted404 = (r: CallResult, docAnchor: string) => {
    expect(r.ok, r.text).toBe(false)
    expect(r.status).toBe(404)
    expect(r.text).toContain(docAnchor)
  }

  afterAll(() => {
    console.log(`\n| tool | args | status | excerpt |\n|---|---|---|---|\n${results
      .map((r) => `| ${r.tool} | \`${r.args}\` | ${r.status} | ${r.excerpt.replace(/\|/g, '\\|')} |`)
      .join('\n')}\n`)
  })

  // The login is not written in this file: user_get, the setup check and
  // GitHub's own search have to agree on it.
  let login = ''
  it('user_get and checkGithub name the same account, or are refused by a repo-bound proxy', async (ctx) => {
    const r = await call('user_get', {}, (x) => (x.ok ? `login ${JSON.parse(x.text).login}` : x.text))
    if (!r.ok && /bound to their configured repositories/.test(r.text)) ctx.skip()
    expect(r.ok, r.text).toBe(true)
    const u = JSON.parse(r.text)
    expect(u.html_url).toBe(`https://github.com/${u.login}`)
    expect(await checkGithub(process.env.GITHUB_TOKEN!)).toMatchObject({ login: u.login })
    login = u.login
  })

  it('checkGithub says what GitHub said about a token it does not know', async () => {
    await expect(checkGithub('not-a-real-token')).rejects.toThrow(/GitHub refused that token \(Bad credentials\)/)
  })

  it('@me in a search is the account user_get names', async (ctx) => {
    if (!login) ctx.skip()
    const total = async (query: string) => {
      const r = await call('issues_search', { query, per_page: 1 }, (x) => (x.ok ? `total ${JSON.parse(x.text).total}` : x.text))
      expect(r.ok, r.text).toBe(true)
      return JSON.parse(r.text).total as number
    }
    expect(await total('is:pr author:@me')).toBe(await total(`is:pr author:${login}`))
    // The other two forms the tool description offers.
    expect(await total('is:issue assignee:@me')).toBe(await total(`is:issue assignee:${login}`))
    expect(await total('is:pr review-requested:@me')).toBe(await total(`is:pr review-requested:${login}`))
  }, 30_000)

  it('repos_list returns repositories, or is refused by a repo-bound proxy', async (ctx) => {
    // The table goes into docs/evidence, and the account's first repository
    // may be a private one: count them, name none.
    const r = await call('repos_list', { per_page: 5 }, (x) => {
      if (!x.ok) return x.text
      const list = JSON.parse(x.text) as { private?: boolean }[]
      return `${list.length} repositories, ${list.filter((p) => p.private).length} of them private`
    })
    // Some sandboxes bind the token to named repositories and refuse /user/*
    // outright. That says nothing about the spec, so it is a skip, not a pass.
    if (!r.ok && /bound to their configured repositories/.test(r.text)) ctx.skip()
    expect(r.ok, r.text).toBe(true)
    expect(JSON.parse(r.text)[0]).toHaveProperty('full_name')
  })

  it('commits_list returns the commit origin/main points at, with its message', async () => {
    const head = git('ls-remote', 'origin', 'refs/heads/main').split(/\s+/)[0]
    const r = await call('commits_list', { ...R, sha: 'main', per_page: 3 }, (x) => {
      const c = JSON.parse(x.text)[0]
      return `${c.sha.slice(0, 12)} "${c.message.split('\n')[0]}"`
    })
    expect(r.ok, r.text).toBe(true)
    const commits = JSON.parse(r.text)
    expect(commits[0].sha).toBe(head)
    // The message matches git's own record of that commit, when we have it.
    if (git('rev-parse', 'origin/main') === head) expect(commits[0].message.split('\n')[0]).toBe(git('log', '-1', '--format=%s', head))
    expect(commits[0].html_url).toContain(`${owner}/${repo}/commit/${head}`)
  })

  it('file_get decodes README.md to exactly the bytes git has', async () => {
    const sha = git('rev-parse', 'origin/main')
    const r = await call('file_get', { ...R, path: 'README.md', ref: sha }, (x) => {
      const d = JSON.parse(x.text)
      return `${d.path} blob ${d.sha.slice(0, 12)}: ${d.content.split('\n')[0]}`
    })
    expect(r.ok, r.text).toBe(true)
    const d = JSON.parse(r.text)
    expect(d.content).toBe(execFileSync('git', ['show', `${sha}:README.md`], { cwd: repoRoot, encoding: 'utf8' }))
    expect(d.sha).toBe(git('rev-parse', `${sha}:README.md`))
  })

  it('file_get on a directory lists the same entries git does', async () => {
    const sha = git('rev-parse', 'origin/main')
    const r = await call('file_get', { ...R, path: 'packages', ref: sha }, (x) =>
      JSON.parse(x.text)
        .map((e: any) => e.name)
        .join(', '),
    )
    expect(r.ok, r.text).toBe(true)
    const names = JSON.parse(r.text).map((e: any) => e.name)
    expect(names).toEqual(git('ls-tree', '--name-only', `${sha}:packages`).split('\n'))
  })

  it('runs_list returns this repository’s Actions runs', async () => {
    const r = await call('runs_list', { ...R, per_page: 3 }, (x) =>
      JSON.parse(x.text)
        .map((w: any) => `${w.name}@${w.head_branch}: ${w.conclusion ?? w.status}`)
        .join('; '),
    )
    expect(r.ok, r.text).toBe(true)
    const runs = JSON.parse(r.text)
    expect(runs.length).toBeGreaterThan(0)
    for (const w of runs) expect(w.html_url).toContain(`github.com/${owner}/${repo}/actions/runs/`)
  })

  // Issues and PRs: the list endpoints and the search endpoint are checked
  // against each other, so the counts are GitHub's, not numbers in this file.
  let issueCount = -1
  let prCount = -1
  it('issues_search counts issues and PRs, and a query with neither is:issue nor is:pr is refused or answered with both', async () => {
    const i = await call('issues_search', { query: `repo:${owner}/${repo} is:issue`, per_page: 1 }, (x) => `total ${JSON.parse(x.text).total}`)
    const p = await call('issues_search', { query: `repo:${owner}/${repo} is:pr`, per_page: 1 }, (x) => `total ${JSON.parse(x.text).total}`)
    expect(i.ok, i.text).toBe(true)
    expect(p.ok, p.text).toBe(true)
    issueCount = JSON.parse(i.text).total
    prCount = JSON.parse(p.text).total
    expect(issueCount).toBeGreaterThanOrEqual(0)
    // Why the tool description says to always include one. GitHub's docs keep
    // the 422 for a GitHub App's user token; a personal token is answered with
    // issues and PRs together. Which of the two this token got is in the table.
    const bare = await call('issues_search', { query: `repo:${owner}/${repo}`, per_page: 1 }, (x) => (x.ok ? `total ${JSON.parse(x.text).total}` : x.text))
    if (bare.ok) expect(JSON.parse(bare.text).total).toBe(issueCount + prCount)
    else {
      expect(bare.status).toBe(422)
      expect(bare.text).toMatch(/is:issue|is:pull-request/)
    }
    // Search across GitHub, so the item shape is checked on real items even
    // when this repository has none.
    const any = await call('issues_search', { query: `is:pr author:${owner}`, per_page: 2 }, (x) => {
      const d = JSON.parse(x.text)
      return `total ${d.total}; ${d.items.length} items shaped as PRs`
    })
    expect(any.ok, any.text).toBe(true)
    for (const item of JSON.parse(any.text).items) {
      expect(item).toMatchObject({ number: expect.any(Number), title: expect.any(String), html_url: expect.stringMatching(/\/pull\/\d+$/), pull_request: true })
      // A list carries an excerpt; the whole body is issue_get's to return.
      expect(item).not.toHaveProperty('body')
      if (item.excerpt !== undefined) expect(item.excerpt.length).toBeLessThanOrEqual(201)
    }
  })

  it('issues_list (state=all) agrees with search: issues + PRs', async () => {
    const r = await call('issues_list', { ...R, state: 'all', per_page: 100 }, (x) => `${JSON.parse(x.text).length} items`)
    expect(r.ok, r.text).toBe(true)
    const list = JSON.parse(r.text)
    expect(Array.isArray(list)).toBe(true)
    if (issueCount + prCount < 100) expect(list.length).toBe(issueCount + prCount)
  })

  let prNumber: number | undefined
  it('prs_list (state=all) agrees with search', async () => {
    const r = await call('prs_list', { ...R, state: 'all', per_page: 100 }, (x) => `${JSON.parse(x.text).length} items`)
    expect(r.ok, r.text).toBe(true)
    const list = JSON.parse(r.text)
    if (prCount < 100) expect(list.length).toBe(prCount)
    prNumber = list[0]?.number
  })

  it('issue_get and issue_comments reach the right endpoints', async () => {
    const list = JSON.parse((await rt.call('issues_list', { ...R, state: 'all', per_page: 1 })).text)
    const n = list[0]?.number
    if (n) {
      const g = await call('issue_get', { ...R, number: n })
      expect(g.ok, g.text).toBe(true)
      // A list takes any address out of a title, and issue_get doesn't.
      const got = JSON.parse(g.text)
      expect(got).toMatchObject({ number: n })
      expect(listedTitle(got.title)).toBe(list[0].title)
      const c = await call('issue_comments', { ...R, number: n })
      expect(c.ok, c.text).toBe(true)
      expect(Array.isArray(JSON.parse(c.text))).toBe(true)
    } else {
      // Nothing filed yet: the next number does not exist, and GitHub's 404
      // still names the endpoint the path matched.
      expectRouted404(await call('issue_get', { ...R, number: 1 }), 'issues#get-an-issue')
      expectRouted404(await call('issue_comments', { ...R, number: 1 }), 'issues/comments#list-issue-comments')
    }
  })

  it('pr_get and pr_diff reach the right endpoints', async () => {
    if (prNumber) {
      const g = await call('pr_get', { ...R, number: prNumber })
      expect(g.ok, g.text).toBe(true)
      expect(JSON.parse(g.text)).toMatchObject({ number: prNumber })
      const d = await call('pr_diff', { ...R, number: prNumber })
      expect(d.ok, d.text).toBe(true)
      expect(d.text).toMatch(/^diff --git /m)
    } else {
      expectRouted404(await call('pr_get', { ...R, number: 1 }), 'pulls/pulls#get-a-pull-request')
      expectRouted404(await call('pr_diff', { ...R, number: 1 }), 'pulls/pulls#get-a-pull-request')
    }
  })

  it('code_search returns real matches', async () => {
    // Code search needs the repository indexed; a young repo often is not, so
    // the shape is checked on a query known to match across GitHub, and the
    // repo-scoped count is recorded for what it is.
    await call('code_search', { query: `ConnectorRuntime repo:${owner}/${repo}`, per_page: 3 }, (x) => `total ${JSON.parse(x.text).total}`)
    const r = await call('code_search', { query: '"ConnectorRuntime" language:TypeScript', per_page: 3 }, (x) => {
      const d = JSON.parse(x.text)
      return `total ${d.total}; first: ${d.items[0]?.repo}/${d.items[0]?.path}`
    })
    expect(r.ok, r.text).toBe(true)
    const d = JSON.parse(r.text)
    expect(d.total).toBeGreaterThan(0)
    for (const i of d.items) expect(i).toMatchObject({ path: expect.any(String), repo: expect.stringMatching(/^[\w.-]+\/[\w.-]+$/), url: expect.stringMatching(/^https:\/\/github\.com\//) })
  })

  it('every read tool in the spec was called live', () => {
    expect(readTools.filter((t) => !called.has(t))).toEqual([])
  })
})

// The server process itself, launched as the daemon launches it and handed what
// the API loop hands a tool process: the machine's settings (machineEnv() in
// provider-api's loop.ts) and its pack entry's env. Nothing else from this
// shell reaches it, so a variable the pack forgot to name would show up here as
// a failure.
describe.runIf(live)('the GitHub server, handed only the machine settings and its pack entry', () => {
  const MACHINE = [
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    ...['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY'].flatMap((k) => [k, k.toLowerCase()]),
    'NODE_USE_ENV_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
  ]
  const client = new Client({ name: 'github-live', version: '0' })
  let dir = ''
  let entryEnv: string[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gh-live-'))
    writeFileSync(join(dir, 'bot.toml'), 'id = "b"\npacks = ["github"]\n')
    const launch = { command: process.execPath, args: [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, 'packages/mcp-connectors/src/server.ts')] }
    const entry = withPacks(loadPersona(dir), connectorPacks(launch, CONNECTORS, process.env), process.env).packServers!.github
    entryEnv = Object.keys(entry.env ?? {})
    const machine = Object.fromEntries(MACHINE.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k] as string]))
    // StdioClientTransport lays getDefaultEnvironment() (HOME, PATH, …) under this.
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...machine, ...entry.env } }))
    console.log(`github server handed, besides the defaults: ${[...Object.keys(machine), ...entryEnv].join(', ')}`)
  }, 20_000)
  afterAll(async () => {
    await client.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
    return { ok: !r.isError, text: r.content[0]?.text ?? '' }
  }

  it('carries only the token from its pack entry, and user_get answers with it', async (ctx) => {
    expect(entryEnv.filter((k) => k !== 'AGENTDA_CONNECTOR_GITHUB_URL')).toEqual(['GITHUB_TOKEN'])
    const r = await tool('user_get', {})
    if (!r.ok && /bound to their configured repositories/.test(r.text)) ctx.skip()
    expect(r.ok, r.text).toBe(true)
    const u = JSON.parse(r.text)
    expect(u.html_url).toBe(`https://github.com/${u.login}`)
  })

  it('takes per_page written as a string, as llama3.1:8b sends it, and returns that many commits', async () => {
    const head = git('ls-remote', 'origin', 'refs/heads/main').split(/\s+/)[0]
    const r = await tool('commits_list', { owner, repo, sha: 'main', per_page: '5' })
    expect(r.ok, r.text).toBe(true)
    const commits = JSON.parse(r.text)
    expect(commits).toHaveLength(5)
    expect(commits[0].sha).toBe(head)
  })
})

// Runs with or without the live flag: it needs no network, which is the point.
// Nothing that changes GitHub is called above; this is why that is safe to say.
describe('GitHub tools that change things never run unattended', () => {
  const launch = { command: 'node', args: ['server.ts'] }
  const pack = connectorPack(spec, launch, { GITHUB_TOKEN: 't' })
  const server = pack.servers[0]
  const roots: string[] = []
  afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
  const bot = (mode: 'ask' | 'auto') => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-live-'))
    roots.push(dir)
    writeFileSync(join(dir, 'bot.toml'), `id = "b"\nmode = "${mode}"\npacks = ["github"]\n`)
    return withPacks(loadPersona(dir), [pack], { GITHUB_TOKEN: 't' })
  }
  const changing = spec.tools.filter((t) => t.risk !== 'read')

  it('there are such tools, and none is on the read-only list', () => {
    expect(changing.length).toBeGreaterThan(0)
    for (const t of changing) expect(server.readOnly, t.name).not.toContain(t.name)
  })

  it('outbound and destructive tools are always-ask; writes ask in Ask mode', () => {
    const ask = bot('ask')
    const auto = bot('auto')
    for (const t of changing) {
      expect(decide(`mcp__github__${t.name}`, ask.policy), t.name).toMatchObject({ kind: 'approve' })
      if (t.risk === 'outbound' || t.risk === 'destructive') {
        expect(server.outbound, t.name).toContain(t.name)
        expect(decide(`mcp__github__${t.name}`, auto.policy), t.name).toMatchObject({ kind: 'approve', reason: expect.stringMatching(/always-ask/) })
      }
    }
    for (const t of readTools) expect(decide(`mcp__github__${t}`, ask.policy), t).toMatchObject({ kind: 'allow', source: 'auto-class' })
  })
})
