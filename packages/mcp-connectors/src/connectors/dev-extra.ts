import { listedTitle, pick, pickAll } from '../engine'
import type { ConnectorSpec, HttpRequest } from '../types'

// More developer tools, in the shape of the GitHub reference spec (dev.ts):
// GitLab, Linear, Jira, Confluence, Sentry, Vercel, Figma.

const arr = (x: unknown): any[] => (Array.isArray(x) ? x : [])

// ---------------------------------------------------------------- GitLab

const glUser = (u: any) => u?.username
const slimGlIssue = (i: any) => ({
  ...pick(i ?? {}, ['iid', 'title', 'state', 'web_url', 'labels', 'created_at', 'updated_at', 'description', 'user_notes_count', 'due_date']),
  author: glUser(i?.author),
  assignees: arr(i?.assignees).map(glUser),
})
const slimGlMr = (m: any) => ({
  ...pick(m ?? {}, [
    'iid',
    'title',
    'state',
    'web_url',
    'source_branch',
    'target_branch',
    'draft',
    'merge_status',
    'detailed_merge_status',
    'has_conflicts',
    'created_at',
    'updated_at',
    'description',
  ]),
  author: glUser(m?.author),
})
const glProject = { type: 'string' as const, description: 'Project ID or full path (e.g. "group/project")', required: true, in: 'path' as const }

export const gitlab: ConnectorSpec = {
  id: 'gitlab',
  name: 'GitLab',
  category: 'dev',
  description:
    'Projects, issues, merge requests, pipelines and file contents on gitlab.com. For self-hosted GitLab set AGENTDA_CONNECTOR_GITLAB_URL to https://your-host/api/v4.',
  docs: 'https://docs.gitlab.com/ee/api/rest/',
  baseUrl: 'https://gitlab.com/api/v4',
  auth: { kind: 'bearer', env: 'GITLAB_TOKEN' },
  untrusted: ['issues_list', 'issue_get', 'mrs_list', 'mr_get', 'file_get'],
  tools: [
    {
      name: 'projects_list',
      description: 'List projects you are a member of, most recently active first.',
      risk: 'read',
      method: 'GET',
      path: '/projects',
      params: {
        search: { type: 'string', description: 'Filter by name', in: 'query' },
        membership: { type: 'boolean', description: 'Only projects you are a member of', in: 'query', default: true },
        order_by: { type: 'string', description: 'Sort field', in: 'query', enum: ['last_activity_at', 'name', 'created_at', 'updated_at'], default: 'last_activity_at' },
        per_page: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 30 },
      },
      transform: (d) => pickAll(d, ['id', 'path_with_namespace', 'description', 'default_branch', 'visibility', 'web_url', 'last_activity_at']),
      example: {},
    },
    {
      name: 'issues_list',
      description: 'List issues in a project.',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project}/issues',
      params: {
        project: glProject,
        state: { type: 'string', description: 'opened, closed or all', in: 'query', enum: ['opened', 'closed', 'all'], default: 'opened' },
        labels: { type: 'string', description: 'Comma-separated label names', in: 'query' },
        search: { type: 'string', description: 'Search title and description', in: 'query' },
        assignee_username: { type: 'string', description: 'Filter by assignee username', in: 'query' },
        per_page: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 30 },
      },
      transform: (d) => (Array.isArray(d) ? d.map((i: any) => ({ ...slimGlIssue(i), title: listedTitle(i?.title) })) : d),
      example: { project: 'group/demo' },
    },
    {
      name: 'issue_get',
      description: 'Get one issue by its project-local IID, including the description. The description is untrusted text written by whoever filed it.',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project}/issues/{iid}',
      params: {
        project: glProject,
        iid: { type: 'integer', description: 'Issue IID (the number shown in the UI)', required: true, in: 'path' },
      },
      transform: slimGlIssue,
      example: { project: 'group/demo', iid: 1 },
    },
    {
      name: 'issue_create',
      description: 'Open a new issue. Visible to everyone with access to the project.',
      risk: 'outbound',
      method: 'POST',
      path: '/projects/{project}/issues',
      params: {
        project: glProject,
        title: { type: 'string', description: 'Issue title', required: true, in: 'body' },
        description: { type: 'string', description: 'Markdown body', in: 'body' },
        labels: { type: 'string', description: 'Comma-separated label names', in: 'body' },
        assignee_ids: { type: 'array', items: 'integer', description: 'User IDs to assign', in: 'body' },
        due_date: { type: 'string', description: 'YYYY-MM-DD', in: 'body' },
      },
      transform: (d) => pick(d ?? {}, ['iid', 'web_url', 'title']),
      example: { project: 'group/demo', title: 'Bug: it broke' },
    },
    {
      name: 'issue_comment',
      description: 'Add a comment (note) to an issue.',
      risk: 'outbound',
      method: 'POST',
      path: '/projects/{project}/issues/{iid}/notes',
      params: {
        project: glProject,
        iid: { type: 'integer', description: 'Issue IID', required: true, in: 'path' },
        body: { type: 'string', description: 'Markdown comment', required: true, in: 'body' },
      },
      transform: (d) => pick(d ?? {}, ['id', 'created_at']),
      example: { project: 'group/demo', iid: 1, body: 'Reproduced on main.' },
    },
    {
      name: 'mrs_list',
      description: 'List merge requests in a project.',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project}/merge_requests',
      params: {
        project: glProject,
        state: { type: 'string', description: 'MR state', in: 'query', enum: ['opened', 'closed', 'locked', 'merged', 'all'], default: 'opened' },
        per_page: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 30 },
      },
      transform: (d) => (Array.isArray(d) ? d.map((m: any) => ({ ...slimGlMr(m), title: listedTitle(m?.title), description: undefined })) : d),
      example: { project: 'group/demo' },
    },
    {
      name: 'mr_get',
      description: 'Get one merge request by IID, with merge status and description.',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project}/merge_requests/{iid}',
      params: {
        project: glProject,
        iid: { type: 'integer', description: 'Merge request IID', required: true, in: 'path' },
      },
      transform: (m) => ({ ...slimGlMr(m), changes_count: m?.changes_count, pipeline: m?.head_pipeline?.status ?? m?.pipeline?.status }),
      example: { project: 'group/demo', iid: 2 },
    },
    {
      name: 'mr_create',
      description: 'Open a merge request from source_branch into target_branch.',
      risk: 'outbound',
      method: 'POST',
      path: '/projects/{project}/merge_requests',
      params: {
        project: glProject,
        title: { type: 'string', description: 'MR title (prefix "Draft:" for a draft)', required: true, in: 'body' },
        source_branch: { type: 'string', description: 'Branch with the changes', required: true, in: 'body' },
        target_branch: { type: 'string', description: 'Branch to merge into', required: true, in: 'body' },
        description: { type: 'string', description: 'Markdown description', in: 'body' },
        remove_source_branch: { type: 'boolean', description: 'Delete the source branch after merge', in: 'body' },
      },
      transform: (d) => pick(d ?? {}, ['iid', 'web_url', 'title']),
      example: { project: 'group/demo', title: 'Fix', source_branch: 'fix-1', target_branch: 'main' },
    },
    {
      name: 'mr_merge',
      description: 'Merge a merge request. Irreversible in practice: it lands on the target branch.',
      risk: 'destructive',
      method: 'PUT',
      path: '/projects/{project}/merge_requests/{iid}/merge',
      params: {
        project: glProject,
        iid: { type: 'integer', description: 'Merge request IID', required: true, in: 'path' },
        squash: { type: 'boolean', description: 'Squash commits', in: 'body' },
        should_remove_source_branch: { type: 'boolean', description: 'Delete the source branch', in: 'body' },
        merge_commit_message: { type: 'string', description: 'Custom merge commit message', in: 'body' },
      },
      transform: (m) => pick(m ?? {}, ['iid', 'state', 'web_url', 'merge_commit_sha', 'squash_commit_sha']),
      example: { project: 'group/demo', iid: 2, squash: true },
    },
    {
      name: 'pipelines_list',
      description: 'List recent CI/CD pipelines and their status.',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project}/pipelines',
      params: {
        project: glProject,
        ref: { type: 'string', description: 'Filter by branch or tag', in: 'query' },
        status: { type: 'string', description: 'Filter by status', in: 'query', enum: ['created', 'pending', 'running', 'success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled'] },
        per_page: { type: 'integer', description: 'Max results', in: 'query', default: 10 },
      },
      transform: (d) => pickAll(d, ['id', 'ref', 'sha', 'status', 'source', 'web_url', 'created_at']),
      example: { project: 'group/demo' },
    },
    {
      name: 'file_get',
      description: 'Read a file from a repository at a ref (decoded to text).',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project}/repository/files/{file_path}',
      params: {
        project: glProject,
        file_path: { type: 'string', description: 'File path in the repo, e.g. src/index.ts', required: true, in: 'path' },
        ref: { type: 'string', description: 'Branch, tag or SHA', in: 'query', default: 'HEAD' },
      },
      transform: (d) =>
        d && typeof d === 'object' && d.encoding === 'base64'
          ? { file_path: d.file_path, ref: d.ref, blob_id: d.blob_id, content: Buffer.from(String(d.content ?? ''), 'base64').toString('utf8') }
          : d,
      example: { project: 'group/demo', file_path: 'src/index.ts', ref: 'main' },
    },
  ],
}

// ---------------------------------------------------------------- Linear

const linearIssueFields = 'id identifier title url priority priorityLabel dueDate updatedAt state { name type } assignee { name } team { key } project { name } labels { nodes { name } }'
const slimLinear = (i: any) =>
  i && typeof i === 'object'
    ? {
        ...pick(i, ['id', 'identifier', 'title', 'url', 'priorityLabel', 'dueDate', 'updatedAt', 'description']),
        state: i.state?.name,
        assignee: i.assignee?.name,
        team: i.team?.key,
        project: i.project?.name,
        labels: arr(i.labels?.nodes).map((l: any) => l?.name),
        comments: i.comments ? arr(i.comments.nodes).map((c: any) => ({ user: c?.user?.name, createdAt: c?.createdAt, body: c?.body })) : undefined,
      }
    : i
const listedLinear = (i: any) => (i && typeof i === 'object' ? { ...slimLinear(i), title: listedTitle(i.title) } : i)
const gql = (query: string, variables: Record<string, unknown>): HttpRequest => ({ method: 'POST', path: '/graphql', body: { query, variables } })

export const linear: ConnectorSpec = {
  id: 'linear',
  name: 'Linear',
  category: 'dev',
  description: 'Issues, teams, projects and comments in your Linear workspace (GraphQL API).',
  docs: 'https://developers.linear.app/docs/graphql/working-with-the-graphql-api',
  baseUrl: 'https://api.linear.app',
  auth: { kind: 'header', header: 'Authorization', env: 'LINEAR_API_KEY' },
  untrusted: ['issues_mine', 'issues_search', 'issue_get'],
  tools: [
    {
      name: 'issues_mine',
      description: 'Issues assigned to you, most recently updated first. Open ones only unless include_done.',
      risk: 'read',
      build: (a) =>
        gql(
          `query MyIssues($first: Int!, $filter: IssueFilter) { viewer { assignedIssues(first: $first, filter: $filter, orderBy: updatedAt) { nodes { ${linearIssueFields} } } } }`,
          { first: a.first, filter: a.include_done ? undefined : { state: { type: { nin: ['completed', 'canceled'] } } } },
        ),
      params: {
        first: { type: 'integer', description: 'Max results', default: 25 },
        include_done: { type: 'boolean', description: 'Include completed and canceled issues', default: false },
      },
      transform: (d) => arr(d?.data?.viewer?.assignedIssues?.nodes).map(listedLinear),
      example: {},
    },
    {
      name: 'issues_search',
      description: 'Full-text search over issues in the workspace.',
      risk: 'read',
      build: (a) =>
        gql(`query Search($term: String!, $first: Int!) { searchIssues(term: $term, first: $first) { nodes { ${linearIssueFields} } } }`, {
          term: a.query,
          first: a.first,
        }),
      params: {
        query: { type: 'string', description: 'Search text', required: true },
        first: { type: 'integer', description: 'Max results', default: 20 },
      },
      transform: (d) => arr(d?.data?.searchIssues?.nodes).map(listedLinear),
      example: { query: 'login bug' },
    },
    {
      name: 'issue_get',
      description: 'Get one issue by identifier (e.g. ENG-123) or id, with description and recent comments.',
      risk: 'read',
      build: (a) =>
        gql(
          `query Issue($id: String!) { issue(id: $id) { ${linearIssueFields} description comments(first: 20) { nodes { body createdAt user { name } } } } }`,
          { id: a.id },
        ),
      params: { id: { type: 'string', description: 'Issue identifier (ENG-123) or UUID', required: true } },
      transform: (d) => slimLinear(d?.data?.issue ?? null),
      example: { id: 'ENG-123' },
    },
    {
      name: 'issue_create',
      description: 'Create an issue in a team (get team ids from teams_list).',
      risk: 'outbound',
      build: (a) =>
        gql(
          'mutation Create($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url title } } }',
          { input: pick(a, ['teamId', 'title', 'description', 'priority', 'assigneeId', 'stateId', 'projectId', 'labelIds', 'dueDate']) },
        ),
      params: {
        teamId: { type: 'string', description: 'Team id (UUID)', required: true },
        title: { type: 'string', description: 'Issue title', required: true },
        description: { type: 'string', description: 'Markdown description' },
        priority: { type: 'integer', description: '0 none, 1 urgent, 2 high, 3 medium, 4 low' },
        assigneeId: { type: 'string', description: 'User id to assign' },
        stateId: { type: 'string', description: 'Workflow state id' },
        projectId: { type: 'string', description: 'Project id' },
        labelIds: { type: 'array', items: 'string', description: 'Label ids' },
        dueDate: { type: 'string', description: 'YYYY-MM-DD' },
      },
      transform: (d) => d?.data?.issueCreate ?? d,
      example: { teamId: 'team-uuid', title: 'Fix login redirect' },
    },
    {
      name: 'issue_update',
      description: 'Update an issue: title, description, state, assignee, priority, due date.',
      risk: 'outbound',
      build: (a) =>
        gql(
          'mutation Update($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { id identifier url title state { name } } } }',
          { id: a.id, input: pick(a, ['title', 'description', 'priority', 'assigneeId', 'stateId', 'projectId', 'labelIds', 'dueDate']) },
        ),
      params: {
        id: { type: 'string', description: 'Issue identifier (ENG-123) or UUID', required: true },
        title: { type: 'string', description: 'New title' },
        description: { type: 'string', description: 'New markdown description' },
        priority: { type: 'integer', description: '0 none, 1 urgent, 2 high, 3 medium, 4 low' },
        assigneeId: { type: 'string', description: 'User id to assign' },
        stateId: { type: 'string', description: 'Workflow state id' },
        projectId: { type: 'string', description: 'Project id' },
        labelIds: { type: 'array', items: 'string', description: 'Replace label ids' },
        dueDate: { type: 'string', description: 'YYYY-MM-DD' },
      },
      transform: (d) => d?.data?.issueUpdate ?? d,
      example: { id: 'ENG-123', priority: 2 },
    },
    {
      name: 'comment_create',
      description: 'Comment on an issue. Teammates are notified.',
      risk: 'outbound',
      build: (a) =>
        gql('mutation Comment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }', {
          input: { issueId: a.issue_id, body: a.body },
        }),
      params: {
        issue_id: { type: 'string', description: 'Issue identifier (ENG-123) or UUID', required: true },
        body: { type: 'string', description: 'Markdown comment', required: true },
      },
      transform: (d) => d?.data?.commentCreate ?? d,
      example: { issue_id: 'ENG-123', body: 'Fixed in #42.' },
    },
    {
      name: 'teams_list',
      description: 'List teams (id, key, name) — issue_create needs a team id.',
      risk: 'read',
      build: () => gql('query { teams(first: 100) { nodes { id key name } } }', {}),
      params: {},
      transform: (d) => arr(d?.data?.teams?.nodes),
      example: {},
    },
    {
      name: 'projects_list',
      description: 'List projects with their state and progress.',
      risk: 'read',
      build: (a) => gql('query Projects($first: Int!) { projects(first: $first) { nodes { id name state progress targetDate url } } }', { first: a.first }),
      params: { first: { type: 'integer', description: 'Max results', default: 50 } },
      transform: (d) => arr(d?.data?.projects?.nodes),
      example: {},
    },
  ],
}

// ---------------------------------------------------------------- Jira

// Atlassian Document Format → plain text. Tolerant: unknown nodes contribute
// their children's text, anything malformed contributes nothing.
export function adfToText(node: unknown): string {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  const n = node as any
  const kids = (sep = '') => arr(n.content).map(adfToText).join(sep)
  switch (n.type) {
    case 'text':
      return typeof n.text === 'string' ? n.text : ''
    case 'hardBreak':
      return '\n'
    case 'mention':
      return n.attrs?.text ?? `@${n.attrs?.id ?? ''}`
    case 'emoji':
      return n.attrs?.text ?? n.attrs?.shortName ?? ''
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return n.attrs?.url ?? ''
    case 'status':
      return `[${n.attrs?.text ?? ''}]`
    case 'date':
      return n.attrs?.timestamp ? new Date(Number(n.attrs.timestamp)).toISOString().slice(0, 10) : ''
    case 'rule':
      return '---\n\n'
    case 'paragraph':
      return `${kids()}\n\n`
    case 'heading':
      return `${'#'.repeat(Math.min(6, Number(n.attrs?.level) || 1))} ${kids()}\n\n`
    case 'codeBlock':
      return `\`\`\`${n.attrs?.language ?? ''}\n${kids()}\n\`\`\`\n\n`
    case 'blockquote':
      return `${kids()
        .trimEnd()
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n')}\n\n`
    case 'bulletList':
    case 'orderedList': {
      const items = arr(n.content).map((li: any, i: number) => {
        const body = adfToText(li).trim().replace(/\n\n+/g, '\n').replace(/\n/g, '\n  ')
        return `${n.type === 'orderedList' ? `${(Number(n.attrs?.order) || 1) + i}.` : '-'} ${body}`
      })
      return `${items.join('\n')}\n\n`
    }
    case 'taskList':
      return `${arr(n.content).map((t: any) => `- [${t?.attrs?.state === 'DONE' ? 'x' : ' '}] ${adfToText({ content: t?.content }).trim()}`).join('\n')}\n\n`
    case 'table':
      return `${arr(n.content)
        .map((row: any) => `| ${arr(row?.content).map((c: any) => adfToText(c).trim().replace(/\n+/g, ' ')).join(' | ')} |`)
        .join('\n')}\n\n`
    case 'doc':
      return kids().replace(/\n{3,}/g, '\n\n').trim()
    default:
      return kids()
  }
}

// Plain text → a minimal ADF doc: blank lines split paragraphs, single
// newlines become hard breaks.
export function textToAdf(text: string): Record<string, unknown> {
  const paras = String(text ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+$/, ''))
    .filter((p) => p.length)
  return {
    type: 'doc',
    version: 1,
    content: paras.map((p) => ({
      type: 'paragraph',
      content: p.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]),
    })),
  }
}

const slimJira = (i: any) => {
  const f = i?.fields ?? {}
  return {
    key: i?.key,
    summary: f.summary,
    status: f.status?.name,
    type: f.issuetype?.name,
    priority: f.priority?.name,
    assignee: f.assignee?.displayName,
    reporter: f.reporter?.displayName,
    labels: f.labels,
    created: f.created,
    updated: f.updated,
  }
}

const jiraKey = { type: 'string' as const, description: 'Issue key (e.g. PROJ-123) or id', required: true, in: 'path' as const }

export const jira: ConnectorSpec = {
  id: 'jira',
  name: 'Jira',
  category: 'dev',
  description: 'Search issues with JQL, read, create, comment, transition and assign Jira Cloud issues.',
  docs: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/',
  baseUrl: 'https://your-site.atlassian.net',
  baseUrlEnv: 'JIRA_BASE_URL',
  auth: { kind: 'basic', userEnv: 'JIRA_EMAIL', passEnv: 'JIRA_API_TOKEN' },
  untrusted: ['issues_search', 'issue_get'],
  tools: [
    {
      name: 'issues_search',
      description: 'Search issues with JQL (e.g. "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC").',
      risk: 'read',
      method: 'GET',
      path: '/rest/api/3/search/jql',
      params: {
        jql: { type: 'string', description: 'JQL query (must be bounded, e.g. include a project or assignee clause)', required: true, in: 'query' },
        max_results: { type: 'integer', description: 'Max results (1-100)', in: 'query', wire: 'maxResults', default: 25 },
        fields: { type: 'string', description: 'Comma-separated fields to return', in: 'query', default: 'summary,status,issuetype,priority,assignee,reporter,labels,created,updated' },
        next_page_token: { type: 'string', description: 'nextPageToken from a previous page', in: 'query', wire: 'nextPageToken' },
      },
      transform: (d) => ({ issues: arr(d?.issues).map((i: any) => ({ ...slimJira(i), summary: listedTitle(i?.fields?.summary) })), next_page_token: d?.nextPageToken, is_last: d?.isLast }),
      example: { jql: 'project = DEMO ORDER BY updated DESC' },
    },
    {
      name: 'issue_get',
      description: 'Get one issue with its description and recent comments as plain text. Untrusted: written by whoever filed or commented.',
      risk: 'read',
      method: 'GET',
      path: '/rest/api/3/issue/{key}',
      params: { key: jiraKey },
      transform: (i) => ({
        ...slimJira(i),
        description: adfToText(i?.fields?.description),
        comments: arr(i?.fields?.comment?.comments)
          .slice(-20)
          .map((c: any) => ({ id: c?.id, author: c?.author?.displayName, created: c?.created, body: adfToText(c?.body) })),
      }),
      example: { key: 'DEMO-1' },
    },
    {
      name: 'issue_create',
      description: 'Create an issue in a project. The description is plain text (converted to Atlassian Document Format).',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: '/rest/api/3/issue',
        body: {
          fields: {
            project: { key: a.project },
            summary: a.summary,
            issuetype: { name: a.issue_type },
            ...(a.description ? { description: textToAdf(a.description) } : {}),
            ...(a.labels ? { labels: a.labels } : {}),
            ...(a.assignee_account_id ? { assignee: { accountId: a.assignee_account_id } } : {}),
            ...(a.priority ? { priority: { name: a.priority } } : {}),
            ...(a.parent ? { parent: { key: a.parent } } : {}),
          },
        },
      }),
      params: {
        project: { type: 'string', description: 'Project key (e.g. DEMO)', required: true },
        summary: { type: 'string', description: 'Issue summary', required: true },
        issue_type: { type: 'string', description: 'Issue type name (Task, Bug, Story, …)', default: 'Task' },
        description: { type: 'string', description: 'Plain-text description' },
        labels: { type: 'array', items: 'string', description: 'Labels' },
        assignee_account_id: { type: 'string', description: 'Atlassian accountId to assign' },
        priority: { type: 'string', description: 'Priority name (e.g. High)' },
        parent: { type: 'string', description: 'Parent issue key (for subtasks or epics)' },
      },
      transform: (d) => pick(d ?? {}, ['id', 'key', 'self']),
      example: { project: 'DEMO', summary: 'Login redirect loops', description: 'Steps:\n1. Log in\n\nExpected: dashboard' },
    },
    {
      name: 'comment_add',
      description: 'Add a comment to an issue (plain text). Watchers are notified.',
      risk: 'outbound',
      build: (a) => ({ method: 'POST', path: `/rest/api/3/issue/${encodeURIComponent(a.key)}/comment`, body: { body: textToAdf(a.body) } }),
      params: {
        key: { type: 'string', description: 'Issue key (e.g. PROJ-123)', required: true },
        body: { type: 'string', description: 'Comment text', required: true },
      },
      transform: (d) => pick(d ?? {}, ['id', 'created']),
      example: { key: 'DEMO-1', body: 'Fixed in the latest deploy.' },
    },
    {
      name: 'transitions_list',
      description: 'List the workflow transitions available on an issue (ids for issue_transition).',
      risk: 'read',
      method: 'GET',
      path: '/rest/api/3/issue/{key}/transitions',
      params: { key: jiraKey },
      transform: (d) => arr(d?.transitions).map((t: any) => ({ id: t?.id, name: t?.name, to: t?.to?.name })),
      example: { key: 'DEMO-1' },
    },
    {
      name: 'issue_transition',
      description: 'Move an issue through its workflow (e.g. to Done) using a transition id from transitions_list.',
      risk: 'outbound',
      build: (a) => ({ method: 'POST', path: `/rest/api/3/issue/${encodeURIComponent(a.key)}/transitions`, body: { transition: { id: String(a.transition_id) } } }),
      params: {
        key: { type: 'string', description: 'Issue key', required: true },
        transition_id: { type: 'string', description: 'Transition id', required: true },
      },
      transform: (d) => (d && typeof d === 'object' && Object.keys(d).length ? d : 'transitioned'),
      example: { key: 'DEMO-1', transition_id: '31' },
    },
    {
      name: 'issue_assign',
      description: 'Assign an issue to a user by Atlassian accountId ("-1" assigns the project default).',
      risk: 'outbound',
      method: 'PUT',
      path: '/rest/api/3/issue/{key}/assignee',
      params: {
        key: jiraKey,
        account_id: { type: 'string', description: 'Atlassian accountId of the assignee', required: true, in: 'body', wire: 'accountId' },
      },
      transform: (d) => (d && typeof d === 'object' && Object.keys(d).length ? d : 'assigned'),
      example: { key: 'DEMO-1', account_id: '5b10a2844c20165700ede21g' },
    },
  ],
}

// ---------------------------------------------------------------- Confluence

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export function htmlToText(html: unknown): string {
  if (typeof html !== 'string') return ''
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|tr|ul|ol|table|blockquote|pre)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
        return Number.isFinite(code) ? String.fromCodePoint(code) : m
      }
      return ENTITIES[e.toLowerCase()] ?? m
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const toStorage = (content: string, format: string) =>
  format === 'storage'
    ? content
    : String(content)
        .split(/\n\s*\n/)
        .filter((p) => p.trim())
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
        .join('')

export const confluence: ConnectorSpec = {
  id: 'confluence',
  name: 'Confluence',
  category: 'dev',
  description: 'Search Confluence Cloud with CQL, read pages as text, create and update pages.',
  docs: 'https://developer.atlassian.com/cloud/confluence/rest/v2/intro/',
  baseUrl: 'https://your-site.atlassian.net',
  baseUrlEnv: 'CONFLUENCE_BASE_URL',
  auth: { kind: 'basic', userEnv: 'CONFLUENCE_EMAIL', passEnv: 'CONFLUENCE_API_TOKEN' },
  untrusted: ['search', 'page_get'],
  tools: [
    {
      name: 'search',
      description: 'Search content with CQL (e.g. \'type=page AND text ~ "onboarding"\' or \'space=ENG AND title ~ "runbook"\').',
      risk: 'read',
      method: 'GET',
      path: '/wiki/rest/api/search',
      params: {
        cql: { type: 'string', description: 'CQL query', required: true, in: 'query' },
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
      },
      transform: (d) =>
        arr(d?.results).map((r: any) => ({
          id: r?.content?.id,
          type: r?.content?.type,
          title: listedTitle(r?.title ?? r?.content?.title),
          space: r?.resultGlobalContainer?.title,
          url: r?.url,
          last_modified: r?.lastModified,
          excerpt: typeof r?.excerpt === 'string' ? htmlToText(r.excerpt.replace(/@@@(end)?hl@@@/g, '')) : undefined,
        })),
      example: { cql: 'type=page AND text ~ "onboarding"' },
    },
    {
      name: 'page_get',
      description: 'Read a page as plain text, with its current version number (needed by page_update).',
      risk: 'read',
      method: 'GET',
      path: '/wiki/api/v2/pages/{page_id}',
      params: {
        page_id: { type: 'string', description: 'Page id', required: true, in: 'path' },
        body_format: { type: 'string', description: 'Body representation', in: 'query', wire: 'body-format', enum: ['storage'], default: 'storage' },
      },
      transform: (p) => ({
        ...pick(p ?? {}, ['id', 'title', 'status', 'spaceId', 'parentId', 'createdAt']),
        version: p?.version?.number,
        url: p?._links?.webui,
        text: htmlToText(p?.body?.storage?.value),
      }),
      example: { page_id: '123456' },
    },
    {
      name: 'page_create',
      description: 'Create a page in a space (visible to everyone with access to it). Content is plain text unless format=storage.',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: '/wiki/api/v2/pages',
        body: {
          spaceId: String(a.space_id),
          status: 'current',
          title: a.title,
          ...(a.parent_id ? { parentId: String(a.parent_id) } : {}),
          body: { representation: 'storage', value: toStorage(a.content ?? '', a.format) },
        },
      }),
      params: {
        space_id: { type: 'string', description: 'Numeric space id (from search results or the spaces API)', required: true },
        title: { type: 'string', description: 'Page title', required: true },
        content: { type: 'string', description: 'Page body', required: true },
        format: { type: 'string', description: 'text (paragraphs) or storage (Confluence XHTML)', enum: ['text', 'storage'], default: 'text' },
        parent_id: { type: 'string', description: 'Parent page id' },
      },
      transform: (p) => ({ ...pick(p ?? {}, ['id', 'title', 'status']), url: p?._links?.webui }),
      example: { space_id: '98765', title: 'Release notes', content: 'Shipped the thing.\n\nNext: the other thing.' },
    },
    {
      name: 'page_update',
      description: 'Replace a page\'s title and body. version must be the current version + 1 (see page_get).',
      risk: 'outbound',
      build: (a) => ({
        method: 'PUT',
        path: `/wiki/api/v2/pages/${encodeURIComponent(a.page_id)}`,
        body: {
          id: String(a.page_id),
          status: 'current',
          title: a.title,
          body: { representation: 'storage', value: toStorage(a.content ?? '', a.format) },
          version: { number: a.version, ...(a.version_message ? { message: a.version_message } : {}) },
        },
      }),
      params: {
        page_id: { type: 'string', description: 'Page id', required: true },
        title: { type: 'string', description: 'Page title (required by the API even if unchanged)', required: true },
        content: { type: 'string', description: 'New page body', required: true },
        version: { type: 'integer', description: 'New version number: current version + 1', required: true },
        format: { type: 'string', description: 'text (paragraphs) or storage (Confluence XHTML)', enum: ['text', 'storage'], default: 'text' },
        version_message: { type: 'string', description: 'Change note' },
      },
      transform: (p) => ({ ...pick(p ?? {}, ['id', 'title']), version: p?.version?.number }),
      example: { page_id: '123456', title: 'Release notes', content: 'Updated.', version: 3 },
    },
  ],
}

// ---------------------------------------------------------------- Sentry

const slimSentryIssue = (i: any) => ({
  ...pick(i ?? {}, ['id', 'shortId', 'title', 'culprit', 'level', 'status', 'count', 'userCount', 'firstSeen', 'lastSeen', 'permalink']),
  project: i?.project?.slug,
})
const sentryOrg = { type: 'string' as const, description: 'Organization slug', required: true, in: 'path' as const }

export const sentry: ConnectorSpec = {
  id: 'sentry',
  name: 'Sentry',
  category: 'dev',
  description: 'Error tracking: projects, unresolved issues, latest events with stack traces, resolve issues.',
  docs: 'https://docs.sentry.io/api/',
  baseUrl: 'https://sentry.io/api/0',
  auth: { kind: 'bearer', env: 'SENTRY_AUTH_TOKEN' },
  untrusted: ['issues_list', 'issue_get', 'event_latest'],
  tools: [
    {
      name: 'projects_list',
      description: 'List projects in an organization.',
      risk: 'read',
      method: 'GET',
      path: '/organizations/{org}/projects/',
      params: { org: sentryOrg },
      transform: (d) => pickAll(d, ['id', 'slug', 'name', 'platform', 'dateCreated']),
      example: { org: 'acme' },
    },
    {
      name: 'issues_list',
      description: 'List issues in a project (default: unresolved, last 14 days).',
      risk: 'read',
      method: 'GET',
      path: '/projects/{org}/{project}/issues/',
      params: {
        org: sentryOrg,
        project: { type: 'string', description: 'Project slug', required: true, in: 'path' },
        query: { type: 'string', description: 'Sentry search query', in: 'query', default: 'is:unresolved' },
        stats_period: { type: 'string', description: 'Stats window: 24h or 14d', in: 'query', wire: 'statsPeriod', enum: ['24h', '14d'], default: '14d' },
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 25 },
      },
      transform: (d) => arr(d).map((i: any) => ({ ...slimSentryIssue(i), title: listedTitle(i?.title) })),
      example: { org: 'acme', project: 'web' },
    },
    {
      name: 'issue_get',
      description: 'Get one issue with counts, first/last seen and status.',
      risk: 'read',
      method: 'GET',
      path: '/organizations/{org}/issues/{issue_id}/',
      params: { org: sentryOrg, issue_id: { type: 'string', description: 'Issue id (numeric)', required: true, in: 'path' } },
      transform: (i) => ({ ...slimSentryIssue(i), metadata: i?.metadata, assignedTo: i?.assignedTo?.name }),
      example: { org: 'acme', issue_id: '12345' },
    },
    {
      name: 'event_latest',
      description: 'Get the most recent event of an issue: message, tags and the in-app stack frames.',
      risk: 'read',
      method: 'GET',
      path: '/organizations/{org}/issues/{issue_id}/events/latest/',
      params: { org: sentryOrg, issue_id: { type: 'string', description: 'Issue id (numeric)', required: true, in: 'path' } },
      transform: (e) => ({
        ...pick(e ?? {}, ['eventID', 'title', 'message', 'dateCreated', 'platform']),
        tags: arr(e?.tags).map((t: any) => `${t?.key}=${t?.value}`),
        exceptions: arr(e?.entries)
          .filter((x: any) => x?.type === 'exception')
          .flatMap((x: any) => arr(x?.data?.values))
          .map((v: any) => ({
            type: v?.type,
            value: v?.value,
            frames: arr(v?.stacktrace?.frames)
              .filter((f: any) => f?.inApp !== false)
              .slice(-15)
              .map((f: any) => `${f?.filename ?? f?.module ?? '?'}:${f?.lineNo ?? '?'} in ${f?.function ?? '?'}`),
          })),
      }),
      example: { org: 'acme', issue_id: '12345' },
    },
    {
      name: 'issue_resolve',
      description: 'Mark an issue resolved (or set another status).',
      risk: 'outbound',
      method: 'PUT',
      path: '/organizations/{org}/issues/{issue_id}/',
      params: {
        org: sentryOrg,
        issue_id: { type: 'string', description: 'Issue id (numeric)', required: true, in: 'path' },
        status: { type: 'string', description: 'New status', in: 'body', enum: ['resolved', 'unresolved', 'ignored'], default: 'resolved' },
      },
      transform: slimSentryIssue,
      example: { org: 'acme', issue_id: '12345' },
    },
  ],
}

// ---------------------------------------------------------------- Vercel

const vercelTeam = { type: 'string' as const, description: 'Team id or slug (omit for personal account)', in: 'query' as const, wire: 'teamId' }
const slimDeployment = (d: any) => ({
  ...pick(d ?? {}, ['uid', 'id', 'name', 'url', 'state', 'readyState', 'target', 'created', 'createdAt', 'buildingAt', 'ready', 'errorMessage', 'inspectorUrl']),
  creator: d?.creator?.username,
  branch: d?.meta?.githubCommitRef ?? d?.meta?.gitlabCommitRef,
  commit: d?.meta?.githubCommitMessage ?? d?.meta?.gitlabCommitMessage,
})

export const vercel: ConnectorSpec = {
  id: 'vercel',
  name: 'Vercel',
  category: 'dev',
  description: 'Projects, deployments, deployment status and build logs on Vercel.',
  docs: 'https://vercel.com/docs/rest-api',
  baseUrl: 'https://api.vercel.com',
  auth: { kind: 'bearer', env: 'VERCEL_TOKEN' },
  tools: [
    {
      name: 'projects_list',
      description: 'List projects.',
      risk: 'read',
      method: 'GET',
      path: '/v10/projects',
      params: {
        team: vercelTeam,
        search: { type: 'string', description: 'Filter by name', in: 'query' },
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
      },
      transform: (d) => pickAll(d?.projects, ['id', 'name', 'framework', 'updatedAt']),
      example: {},
    },
    {
      name: 'deployments_list',
      description: 'List deployments, newest first, optionally for one project or target.',
      risk: 'read',
      method: 'GET',
      path: '/v6/deployments',
      params: {
        team: vercelTeam,
        project_id: { type: 'string', description: 'Project id or name', in: 'query', wire: 'projectId' },
        target: { type: 'string', description: 'production or preview', in: 'query', enum: ['production', 'preview'] },
        state: { type: 'string', description: 'Comma-separated states (BUILDING, ERROR, READY, …)', in: 'query' },
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
      },
      transform: (d) => arr(d?.deployments).map(slimDeployment),
      example: { project_id: 'my-app' },
    },
    {
      name: 'deployment_get',
      description: 'Get one deployment by id or URL: state, target, commit, error.',
      risk: 'read',
      method: 'GET',
      path: '/v13/deployments/{id}',
      params: { id: { type: 'string', description: 'Deployment id (dpl_…) or hostname', required: true, in: 'path' }, team: vercelTeam },
      transform: slimDeployment,
      example: { id: 'dpl_abc123' },
    },
    {
      name: 'deployment_events',
      description: 'Build and runtime log lines of a deployment (useful when a build fails).',
      risk: 'read',
      method: 'GET',
      path: '/v3/deployments/{id}/events',
      params: {
        id: { type: 'string', description: 'Deployment id or hostname', required: true, in: 'path' },
        team: vercelTeam,
        limit: { type: 'integer', description: 'Max events (-1 for all)', in: 'query', default: 200 },
        direction: { type: 'string', description: 'forward or backward', in: 'query', enum: ['forward', 'backward'], default: 'forward' },
      },
      transform: (d) =>
        Array.isArray(d)
          ? d
              .map((e: any) => {
                const text = e?.text ?? e?.payload?.text
                return text === undefined ? undefined : `${e?.type ?? ''} ${text}`.trim()
              })
              .filter((x) => x !== undefined)
              .join('\n')
          : d,
      example: { id: 'dpl_abc123' },
    },
  ],
}

// ---------------------------------------------------------------- Figma

export const figma: ConnectorSpec = {
  id: 'figma',
  name: 'Figma',
  category: 'dev',
  description: 'Figma files: page and frame outline, comments, image exports.',
  docs: 'https://www.figma.com/developers/api',
  baseUrl: 'https://api.figma.com/v1',
  auth: { kind: 'header', header: 'X-Figma-Token', env: 'FIGMA_TOKEN' },
  untrusted: ['comments_list'],
  tools: [
    {
      name: 'file_get',
      description: 'Outline of a file: its pages and the top-level frames on each (ids usable with images_export).',
      risk: 'read',
      method: 'GET',
      path: '/files/{file_key}',
      params: {
        file_key: { type: 'string', description: 'File key (from figma.com/file/<key>/… or /design/<key>/…)', required: true, in: 'path' },
        depth: { type: 'integer', description: 'Tree depth to fetch (2 = pages + top frames)', in: 'query', default: 2 },
      },
      transform: (d) => ({
        ...pick(d ?? {}, ['name', 'lastModified', 'version', 'editorType']),
        pages: arr(d?.document?.children).map((p: any) => ({
          id: p?.id,
          name: p?.name,
          frames: arr(p?.children).map((f: any) => ({ id: f?.id, name: f?.name, type: f?.type })),
        })),
      }),
      example: { file_key: 'AbCdEf123' },
    },
    {
      name: 'comments_list',
      description: 'List comments on a file.',
      risk: 'read',
      method: 'GET',
      path: '/files/{file_key}/comments',
      params: { file_key: { type: 'string', description: 'File key', required: true, in: 'path' } },
      transform: (d) =>
        arr(d?.comments).map((c: any) => ({ id: c?.id, user: c?.user?.handle, message: c?.message, created_at: c?.created_at, resolved: !!c?.resolved_at, parent_id: c?.parent_id || undefined })),
      example: { file_key: 'AbCdEf123' },
    },
    {
      name: 'comment_post',
      description: 'Post a comment on a file (or reply with comment_id). Collaborators are notified.',
      risk: 'outbound',
      method: 'POST',
      path: '/files/{file_key}/comments',
      params: {
        file_key: { type: 'string', description: 'File key', required: true, in: 'path' },
        message: { type: 'string', description: 'Comment text', required: true, in: 'body' },
        comment_id: { type: 'string', description: 'Reply to this root comment id', in: 'body' },
      },
      transform: (c) => pick(c ?? {}, ['id', 'message', 'created_at']),
      example: { file_key: 'AbCdEf123', message: 'Spacing looks off on the header.' },
    },
    {
      name: 'images_export',
      description: 'Render nodes (frames, components) to images; returns temporary download URLs per node id.',
      risk: 'read',
      method: 'GET',
      path: '/images/{file_key}',
      params: {
        file_key: { type: 'string', description: 'File key', required: true, in: 'path' },
        ids: { type: 'array', items: 'string', description: 'Node ids to render (e.g. ["1:2","3:4"])', required: true, in: 'query' },
        format: { type: 'string', description: 'Image format', in: 'query', enum: ['png', 'jpg', 'svg', 'pdf'], default: 'png' },
        scale: { type: 'number', description: 'Scale 0.01-4', in: 'query' },
      },
      transform: (d) => (d && typeof d === 'object' && 'images' in d ? { images: d.images, err: d.err ?? undefined } : d),
      example: { file_key: 'AbCdEf123', ids: ['1:2'] },
    },
  ],
}

export const devExtraConnectors: ConnectorSpec[] = [gitlab, linear, jira, confluence, sentry, vercel, figma]
