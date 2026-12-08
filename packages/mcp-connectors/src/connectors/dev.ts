import { pick, pickAll } from '../engine'
import type { ConnectorSpec } from '../types'

// Developer tools. GitHub is the reference spec: the other files follow its shape.

const issueKeys = ['number', 'title', 'state', 'html_url', 'user', 'labels', 'assignees', 'comments', 'created_at', 'updated_at', 'body']
const slimIssue = (i: any) => ({
  ...pick(i, issueKeys),
  user: i?.user?.login,
  labels: (i?.labels ?? []).map((l: any) => (typeof l === 'string' ? l : l.name)),
  assignees: (i?.assignees ?? []).map((a: any) => a.login),
  pull_request: i?.pull_request ? true : undefined,
})

export const github: ConnectorSpec = {
  id: 'github',
  name: 'GitHub',
  category: 'dev',
  description: 'Repositories, issues, pull requests, code search, file contents, Actions runs.',
  docs: 'https://docs.github.com/en/rest',
  live:
    '2026-12-08: every read tool called against api.github.com (issue/PR detail tools only route-checked, repos_list unreached); writes not run, only their gating (docs/evidence/github-live.md)',
  baseUrl: 'https://api.github.com',
  auth: { kind: 'bearer', env: 'GITHUB_TOKEN' },
  headers: { 'x-github-api-version': '2022-11-28', accept: 'application/vnd.github+json' },
  untrusted: ['issue_get', 'issues_list', 'pr_get', 'file_get', 'code_search', 'issue_comments', 'commits_list'],
  tools: [
    {
      name: 'repos_list',
      description: 'List repositories the authenticated user can access, most recently pushed first.',
      risk: 'read',
      method: 'GET',
      path: '/user/repos',
      params: {
        per_page: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 30 },
        sort: { type: 'string', description: 'Sort field', in: 'query', enum: ['created', 'updated', 'pushed', 'full_name'], default: 'pushed' },
      },
      transform: (d) => pickAll(d, ['full_name', 'private', 'description', 'default_branch', 'pushed_at', 'html_url']),
      example: {},
    },
    {
      name: 'issues_list',
      description: 'List issues (and PRs) in a repository.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/issues',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        state: { type: 'string', description: 'open, closed or all', in: 'query', enum: ['open', 'closed', 'all'], default: 'open' },
        labels: { type: 'string', description: 'Comma-separated label names', in: 'query' },
        per_page: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 30 },
      },
      transform: (d) => (Array.isArray(d) ? d.map(slimIssue) : d),
      example: { owner: 'octo', repo: 'demo' },
    },
    {
      name: 'issue_get',
      description: 'Get one issue or PR by number, including its body. The body is untrusted text written by whoever filed it.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/issues/{number}',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'Issue number', required: true, in: 'path' },
      },
      transform: slimIssue,
      example: { owner: 'octo', repo: 'demo', number: 1 },
    },
    {
      name: 'issue_comments',
      description: 'List comments on an issue or PR.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/issues/{number}/comments',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'Issue number', required: true, in: 'path' },
      },
      transform: (d) => (Array.isArray(d) ? d.map((c: any) => ({ user: c.user?.login, created_at: c.created_at, body: c.body })) : d),
      example: { owner: 'octo', repo: 'demo', number: 1 },
    },
    {
      name: 'issue_create',
      description: 'Open a new issue. Visible to everyone with access to the repository.',
      risk: 'outbound',
      method: 'POST',
      path: '/repos/{owner}/{repo}/issues',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        title: { type: 'string', description: 'Issue title', required: true, in: 'body' },
        body: { type: 'string', description: 'Markdown body', in: 'body' },
        labels: { type: 'array', items: 'string', description: 'Label names', in: 'body' },
        assignees: { type: 'array', items: 'string', description: 'Usernames to assign', in: 'body' },
      },
      transform: (d) => pick(d, ['number', 'html_url', 'title']),
      example: { owner: 'octo', repo: 'demo', title: 'Bug: it broke' },
    },
    {
      name: 'issue_comment',
      description: 'Post a comment on an issue or PR.',
      risk: 'outbound',
      method: 'POST',
      path: '/repos/{owner}/{repo}/issues/{number}/comments',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'Issue or PR number', required: true, in: 'path' },
        body: { type: 'string', description: 'Markdown comment', required: true, in: 'body' },
      },
      transform: (d) => pick(d, ['id', 'html_url']),
      example: { owner: 'octo', repo: 'demo', number: 1, body: 'Reproduced on main.' },
    },
    {
      name: 'issue_update',
      description: 'Edit an issue: title, body, state (open/closed), labels, assignees.',
      risk: 'write',
      method: 'PATCH',
      path: '/repos/{owner}/{repo}/issues/{number}',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'Issue number', required: true, in: 'path' },
        title: { type: 'string', description: 'New title', in: 'body' },
        body: { type: 'string', description: 'New body', in: 'body' },
        state: { type: 'string', description: 'open or closed', in: 'body', enum: ['open', 'closed'] },
        labels: { type: 'array', items: 'string', description: 'Replace labels', in: 'body' },
        assignees: { type: 'array', items: 'string', description: 'Replace assignees', in: 'body' },
      },
      transform: slimIssue,
      example: { owner: 'octo', repo: 'demo', number: 1, state: 'closed' },
    },
    {
      name: 'prs_list',
      description: 'List pull requests in a repository.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/pulls',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        state: { type: 'string', description: 'open, closed or all', in: 'query', enum: ['open', 'closed', 'all'], default: 'open' },
        per_page: { type: 'integer', description: 'Max results', in: 'query', default: 30 },
      },
      transform: (d) =>
        Array.isArray(d)
          ? d.map((p: any) => ({ ...pick(p, ['number', 'title', 'state', 'html_url', 'draft', 'created_at']), user: p.user?.login, head: p.head?.ref, base: p.base?.ref }))
          : d,
      example: { owner: 'octo', repo: 'demo' },
    },
    {
      name: 'pr_get',
      description: 'Get one pull request, with its diff stats and mergeability.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/pulls/{number}',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'PR number', required: true, in: 'path' },
      },
      transform: (p) => ({
        ...pick(p, ['number', 'title', 'state', 'body', 'html_url', 'draft', 'mergeable', 'merged', 'additions', 'deletions', 'changed_files']),
        user: p?.user?.login,
        head: p?.head?.ref,
        base: p?.base?.ref,
      }),
      example: { owner: 'octo', repo: 'demo', number: 2 },
    },
    {
      name: 'pr_diff',
      description: 'Get the unified diff of a pull request.',
      risk: 'read',
      build: (a) => ({ method: 'GET', path: `/repos/${a.owner}/${a.repo}/pulls/${a.number}`, headers: { accept: 'application/vnd.github.diff' } }),
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true },
        repo: { type: 'string', description: 'Repository name', required: true },
        number: { type: 'integer', description: 'PR number', required: true },
      },
      example: { owner: 'octo', repo: 'demo', number: 2 },
    },
    {
      name: 'pr_create',
      description: 'Open a pull request from head into base.',
      risk: 'outbound',
      method: 'POST',
      path: '/repos/{owner}/{repo}/pulls',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        title: { type: 'string', description: 'PR title', required: true, in: 'body' },
        head: { type: 'string', description: 'Branch with the changes', required: true, in: 'body' },
        base: { type: 'string', description: 'Branch to merge into', required: true, in: 'body' },
        body: { type: 'string', description: 'Description', in: 'body' },
        draft: { type: 'boolean', description: 'Open as draft', in: 'body', default: false },
      },
      transform: (d) => pick(d, ['number', 'html_url']),
      example: { owner: 'octo', repo: 'demo', title: 'Fix', head: 'fix-1', base: 'main' },
    },
    {
      name: 'pr_review',
      description: 'Submit a review on a pull request: COMMENT, APPROVE or REQUEST_CHANGES.',
      risk: 'outbound',
      method: 'POST',
      path: '/repos/{owner}/{repo}/pulls/{number}/reviews',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'PR number', required: true, in: 'path' },
        event: { type: 'string', description: 'Review verdict', required: true, in: 'body', enum: ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] },
        body: { type: 'string', description: 'Review text', in: 'body' },
      },
      transform: (d) => pick(d, ['id', 'state', 'html_url']),
      example: { owner: 'octo', repo: 'demo', number: 2, event: 'COMMENT', body: 'Looks good' },
    },
    {
      name: 'pr_merge',
      description: 'Merge a pull request. Irreversible in practice: it lands on the base branch.',
      risk: 'destructive',
      method: 'PUT',
      path: '/repos/{owner}/{repo}/pulls/{number}/merge',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        number: { type: 'integer', description: 'PR number', required: true, in: 'path' },
        merge_method: { type: 'string', description: 'merge, squash or rebase', in: 'body', enum: ['merge', 'squash', 'rebase'], default: 'squash' },
      },
      example: { owner: 'octo', repo: 'demo', number: 2 },
    },
    {
      name: 'file_get',
      description: 'Read a file from a repository at a ref (decoded to text).',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/contents/{path}',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        path: { type: 'string', description: 'File path in the repo', required: true },
        ref: { type: 'string', description: 'Branch, tag or SHA', in: 'query' },
      },
      build: (a) => ({
        method: 'GET',
        path: `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/contents/${String(a.path).split('/').map(encodeURIComponent).join('/')}`,
        query: { ref: a.ref },
      }),
      transform: (d) =>
        d && typeof d === 'object' && !Array.isArray(d) && d.encoding === 'base64'
          ? { path: d.path, sha: d.sha, content: Buffer.from(String(d.content), 'base64').toString('utf8') }
          : Array.isArray(d)
            ? pickAll(d, ['name', 'path', 'type', 'size'])
            : d,
      example: { owner: 'octo', repo: 'demo', path: 'src/index.ts' },
    },
    {
      name: 'file_put',
      description: 'Create or update a file with a commit on a branch. Pass sha when updating an existing file.',
      risk: 'write',
      build: (a) => ({
        method: 'PUT',
        path: `/repos/${encodeURIComponent(a.owner)}/${encodeURIComponent(a.repo)}/contents/${String(a.path).split('/').map(encodeURIComponent).join('/')}`,
        body: { message: a.message, content: Buffer.from(String(a.content)).toString('base64'), branch: a.branch, sha: a.sha },
      }),
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true },
        repo: { type: 'string', description: 'Repository name', required: true },
        path: { type: 'string', description: 'File path', required: true },
        content: { type: 'string', description: 'New file content (plain text)', required: true },
        message: { type: 'string', description: 'Commit message', required: true },
        branch: { type: 'string', description: 'Branch to commit to' },
        sha: { type: 'string', description: 'Current blob SHA, required to update an existing file' },
      },
      transform: (d) => ({ commit: d?.commit?.sha, url: d?.content?.html_url }),
      example: { owner: 'octo', repo: 'demo', path: 'notes.md', content: 'hi', message: 'add notes', branch: 'bot/notes' },
    },
    {
      name: 'branch_create',
      description: 'Create a branch pointing at a commit SHA.',
      risk: 'write',
      build: (a) => ({ method: 'POST', path: `/repos/${a.owner}/${a.repo}/git/refs`, body: { ref: `refs/heads/${a.branch}`, sha: a.sha } }),
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true },
        repo: { type: 'string', description: 'Repository name', required: true },
        branch: { type: 'string', description: 'New branch name', required: true },
        sha: { type: 'string', description: 'Commit SHA to branch from', required: true },
      },
      example: { owner: 'octo', repo: 'demo', branch: 'bot/fix', sha: 'abc123' },
    },
    {
      name: 'code_search',
      description: 'Search code across GitHub with GitHub search syntax (e.g. "useState repo:owner/name").',
      risk: 'read',
      method: 'GET',
      path: '/search/code',
      params: {
        query: { type: 'string', description: 'Search query', required: true, in: 'query', wire: 'q' },
        per_page: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
      },
      transform: (d) => ({ total: d?.total_count, items: (d?.items ?? []).map((i: any) => ({ path: i.path, repo: i.repository?.full_name, url: i.html_url })) }),
      example: { query: 'TODO repo:octo/demo' },
    },
    {
      name: 'issues_search',
      // The live API rejects a query without is:issue or is:pull-request (422,
      // "Query must include 'is:issue' or 'is:pull-request'"), so the model is
      // told up front rather than finding out from an error.
      description:
        'Search issues and PRs with GitHub search syntax. The query must include is:issue or is:pr (e.g. "is:pr is:closed repo:owner/name"); GitHub rejects it otherwise.',
      risk: 'read',
      method: 'GET',
      path: '/search/issues',
      params: {
        query: { type: 'string', description: 'Search query', required: true, in: 'query', wire: 'q' },
        per_page: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
      },
      transform: (d) => ({ total: d?.total_count, items: (d?.items ?? []).map(slimIssue) }),
      example: { query: 'is:open is:issue repo:octo/demo' },
    },
    // Not in the first cut of this spec. Added when it was first run against
    // the live API: "what changed last" is the most common question about a
    // repo, and nothing else here can answer it (runs_list names workflows,
    // not commits).
    {
      name: 'commits_list',
      description: 'List recent commits on a branch (or touching a path), newest first, with their messages.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/commits',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        sha: { type: 'string', description: 'Branch name or commit SHA to start from (default branch if omitted)', in: 'query' },
        path: { type: 'string', description: 'Only commits touching this file path', in: 'query' },
        per_page: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 10 },
      },
      transform: (d) =>
        Array.isArray(d)
          ? d.map((c: any) => ({ sha: c.sha, message: c.commit?.message, author: c.author?.login ?? c.commit?.author?.name, date: c.commit?.author?.date, html_url: c.html_url }))
          : d,
      example: { owner: 'octo', repo: 'demo', sha: 'main' },
    },
    {
      name: 'runs_list',
      description: 'List recent GitHub Actions workflow runs and their conclusions.',
      risk: 'read',
      method: 'GET',
      path: '/repos/{owner}/{repo}/actions/runs',
      params: {
        owner: { type: 'string', description: 'Repository owner', required: true, in: 'path' },
        repo: { type: 'string', description: 'Repository name', required: true, in: 'path' },
        branch: { type: 'string', description: 'Filter by branch', in: 'query' },
        per_page: { type: 'integer', description: 'Max results', in: 'query', default: 10 },
      },
      transform: (d) => (d?.workflow_runs ?? []).map((r: any) => pick(r, ['id', 'name', 'head_branch', 'status', 'conclusion', 'html_url', 'created_at'])),
      example: { owner: 'octo', repo: 'demo' },
    },
  ],
}

export const devConnectors: ConnectorSpec[] = [github]
