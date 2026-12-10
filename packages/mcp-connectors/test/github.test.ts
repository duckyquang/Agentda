import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connector, ConnectorRuntime, MAX_OUTPUT, untrustedTools } from '../src/index'
import { MockApi } from './mock'

// GitHub beyond the conformance sweep: what the tools behind "list my open
// PRs", "summarise this issue" and "whose account is this" send, and how they
// shape the answer. GitHub here is MockApi, a local stand-in whose bodies are
// written after GitHub's documented responses. The same tools against the real
// API are in github-live.test.ts.

const issue = (n: number, body: string | null) => ({
  number: n,
  title: `Save fails on a large file (${n})`,
  state: 'open',
  html_url: `https://github.com/octo/demo/issues/${n}`,
  user: { login: 'ana' },
  labels: [{ name: 'bug' }],
  assignees: [{ login: 'bo' }],
  comments: 3,
  created_at: '2025-03-01T09:00:00Z',
  updated_at: '2025-03-02T09:00:00Z',
  body,
})
// An issue filed from a template: headings and a long list of steps, some ten
// thousand characters before anyone has said anything.
const long = `## What happened\n\nThe editor froze.\n\n## Steps\n\n${'1. Open the file and press save.\n'.repeat(300)}`

describe('GitHub connector on the wire', () => {
  const api = new MockApi()
  const github = connector('github')!
  let rt: ConnectorRuntime
  beforeAll(async () => {
    rt = new ConnectorRuntime(github, { GITHUB_TOKEN: 'ghp_test', AGENTDA_CONNECTOR_GITHUB_URL: await api.listen() })
  })
  afterAll(() => api.close())

  it('user_get asks whose token this is and keeps the login, name and profile URL', async () => {
    api.reply(200, { login: 'octocat', id: 1, name: 'The Octocat', html_url: 'https://github.com/octocat', email: 'octocat@github.com', public_repos: 8 })
    const r = await rt.call('user_get', {})
    expect(api.last).toMatchObject({ method: 'GET', path: '/user' })
    expect(api.last.headers.authorization).toBe('Bearer ghp_test')
    expect(JSON.parse(r.text)).toEqual({ login: 'octocat', name: 'The Octocat', html_url: 'https://github.com/octocat' })
  })

  it('issues_search returns an excerpt of each body, so a page of long issues fits in one answer', async () => {
    api.reply(200, { total_count: 57, items: Array.from({ length: 20 }, (_, n) => ({ ...issue(n + 1, long), pull_request: n % 2 ? {} : undefined })) })
    const r = await rt.call('issues_search', { query: 'is:open author:@me is:issue' })
    expect(api.last).toMatchObject({ method: 'GET', path: '/search/issues', query: { q: 'is:open author:@me is:issue', per_page: '20' } })
    // Whole bodies would be twenty times this one, far past the cap.
    expect(long.length * 20).toBeGreaterThan(MAX_OUTPUT)
    expect(r.text).not.toMatch(/truncated/)
    const d = JSON.parse(r.text)
    expect(d.total).toBe(57)
    expect(d.items).toHaveLength(20)
    expect(d.items[0]).toEqual({
      number: 1,
      title: 'Save fails on a large file (1)',
      state: 'open',
      html_url: 'https://github.com/octo/demo/issues/1',
      user: 'ana',
      labels: ['bug'],
      assignees: ['bo'],
      comments: 3,
      created_at: '2025-03-01T09:00:00Z',
      updated_at: '2025-03-02T09:00:00Z',
      excerpt: expect.stringMatching(/^## What happened The editor froze\. ## Steps 1\. Open the file.*…$/),
    })
    expect(d.items[0].excerpt.length).toBe(201)
    expect(d.items[1].pull_request).toBe(true)
  })

  it('issues_list shows the same excerpt, whole when the body is short and absent when there is none', async () => {
    api.reply(200, [issue(1, long), issue(2, 'Typo in the\nREADME.'), issue(3, null)])
    const r = await rt.call('issues_list', { owner: 'octo', repo: 'demo' })
    expect(api.last).toMatchObject({ method: 'GET', path: '/repos/octo/demo/issues', query: { state: 'open', per_page: '30' } })
    const list = JSON.parse(r.text)
    expect(list.map((i: any) => i.excerpt)).toEqual([expect.stringMatching(/…$/), 'Typo in the README.', undefined])
    for (const i of list) expect(i).not.toHaveProperty('body')
  })

  it('never ends an excerpt on half an emoji', async () => {
    // The cut falls between the two halves of the emoji. A lone half is not
    // valid text, and a model API can refuse the whole request over one.
    api.reply(200, [issue(1, `${'a'.repeat(199)}😀 and more, well past the cut`)])
    const [listed] = JSON.parse((await rt.call('issues_list', { owner: 'octo', repo: 'demo' })).text)
    expect(listed.excerpt).toBe(`${'a'.repeat(199)}…`)
  })

  it('issue_get still returns the whole body: it is where an excerpt sends the model', async () => {
    api.reply(200, issue(1, long))
    expect(JSON.parse((await rt.call('issue_get', { owner: 'octo', repo: 'demo', number: 1 })).text).body).toBe(long)
  })

  it('issue_comments sends a page size, so a long thread is not held to the first thirty', async () => {
    api.reply(200, [{ id: 9, user: { login: 'ana' }, created_at: '2025-03-01T10:00:00Z', body: 'Same on Linux.' }])
    const r = await rt.call('issue_comments', { owner: 'octo', repo: 'demo', number: 7, per_page: 100 })
    expect(api.last).toMatchObject({ method: 'GET', path: '/repos/octo/demo/issues/7/comments', query: { per_page: '100' } })
    expect(JSON.parse(r.text)).toEqual([{ user: 'ana', created_at: '2025-03-01T10:00:00Z', body: 'Same on Linux.' }])
    await rt.call('issue_comments', { owner: 'octo', repo: 'demo', number: 7 })
    expect(api.last.query).toEqual({ per_page: '30' })
  })

  // Owner and repo are the model's words, and an issue it read can put them
  // there. Pasted into the path raw, "../.." and a "?" reach any endpoint
  // the token can, under a tool the gate takes for a diff read.
  it('keeps pr_diff and branch_create inside the repository named, whatever the name holds', async () => {
    const owner = 'octo'
    const repo = '../../user/emails?x='
    api.reply(200, 'diff --git a/x b/x', 'text/plain')
    await rt.call('pr_diff', { owner, repo, number: 1 })
    expect(api.last).toMatchObject({ method: 'GET', path: '/repos/octo/..%2F..%2Fuser%2Femails%3Fx%3D/pulls/1', query: {} })
    await rt.call('branch_create', { owner, repo, branch: 'b', sha: 'abc' })
    expect(api.last).toMatchObject({ method: 'POST', path: '/repos/octo/..%2F..%2Fuser%2Femails%3Fx%3D/git/refs', query: {} })
  })

  it('marks every read tool that carries text a stranger wrote, and not the account’s own profile', () => {
    for (const t of ['issues_search', 'issues_list', 'prs_list', 'pr_diff']) expect(untrustedTools(), t).toContain(`mcp__github__${t}`)
    expect(untrustedTools()).not.toContain('mcp__github__user_get')
    // A name on the list that is not a tool would taint nothing and say nothing.
    for (const t of github.untrusted!) expect(github.tools.map((x) => x.name), t).toContain(t)
  })

  it('tells the model how to ask for the user’s own items, wherever it might look for them', () => {
    const says = (tool: string) => github.tools.find((t) => t.name === tool)!.description
    expect(says('issues_search')).toMatch(/author:@me/)
    expect(says('issues_search')).toMatch(/assignee:@me/)
    expect(says('issues_search')).toMatch(/review-requested:@me/)
    for (const tool of ['issues_list', 'prs_list']) expect(says(tool), tool).toMatch(/issues_search with .*author:@me/)
  })
})
