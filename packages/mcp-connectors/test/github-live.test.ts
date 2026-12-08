import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, loadPersona, withPacks } from '@agentda/core'
import { afterAll, describe, expect, it } from 'vitest'
import { type CallResult, connector, connectorPack, ConnectorRuntime } from '../src/index'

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

  it('repos_list returns repositories, or is refused by a repo-bound proxy', async (ctx) => {
    const r = await call('repos_list', { per_page: 5 })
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
  it('issues_search counts issues and PRs, and needs is:issue or is:pr', async () => {
    const i = await call('issues_search', { query: `repo:${owner}/${repo} is:issue`, per_page: 1 }, (x) => `total ${JSON.parse(x.text).total}`)
    const p = await call('issues_search', { query: `repo:${owner}/${repo} is:pr`, per_page: 1 }, (x) => `total ${JSON.parse(x.text).total}`)
    expect(i.ok, i.text).toBe(true)
    expect(p.ok, p.text).toBe(true)
    issueCount = JSON.parse(i.text).total
    prCount = JSON.parse(p.text).total
    expect(issueCount).toBeGreaterThanOrEqual(0)
    // The constraint the tool description now states, observed live.
    const bare = await call('issues_search', { query: `repo:${owner}/${repo} is:closed` })
    expect(bare.ok).toBe(false)
    expect(bare.status).toBe(422)
    expect(bare.text).toMatch(/is:issue|is:pull-request/)
    // Search across GitHub, so the item shape is checked on real items even
    // when this repository has none.
    const any = await call('issues_search', { query: `is:pr author:${owner}`, per_page: 2 }, (x) => {
      const d = JSON.parse(x.text)
      return `total ${d.total}; ${d.items.length} items shaped as PRs`
    })
    expect(any.ok, any.text).toBe(true)
    for (const item of JSON.parse(any.text).items) {
      expect(item).toMatchObject({ number: expect.any(Number), title: expect.any(String), html_url: expect.stringMatching(/\/pull\/\d+$/), pull_request: true })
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
      expect(JSON.parse(g.text)).toMatchObject({ number: n, title: list[0].title })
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

// Runs with or without the live flag: it needs no network, which is the point.
// Nothing that changes GitHub is called above; this is why that is safe to say.
describe('GitHub tools that change things never run unattended', () => {
  const launch = { command: 'node', args: ['server.ts'] }
  const pack = connectorPack(spec, launch, { GITHUB_TOKEN: 't' })
  const server = pack.servers[0]
  const bot = (mode: 'ask' | 'auto') => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-live-'))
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
