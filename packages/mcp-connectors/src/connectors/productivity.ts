import { listedTitle, pick, pickAll, ToolInputError } from '../engine'
import type { ConnectorSpec } from '../types'

// Productivity tools: docs, boards, task managers, tables, files, scheduling.
// Shaped like the GitHub reference spec (dev.ts).

const arr = (x: unknown): any[] => (Array.isArray(x) ? x : [])

// ---------------------------------------------------------------- Notion

const richText = (rt: unknown): string => arr(rt).map((t: any) => t?.plain_text ?? t?.text?.content ?? '').join('')

// One Notion property value → something a model can read at a glance.
export function notionProp(p: any): unknown {
  if (!p || typeof p !== 'object') return p
  const v = p[p.type]
  switch (p.type) {
    case 'title':
    case 'rich_text':
      return richText(v)
    case 'select':
    case 'status':
      return v?.name ?? null
    case 'multi_select':
      return arr(v).map((x: any) => x?.name)
    case 'date':
      return v ? (v.end ? `${v.start} → ${v.end}` : v.start) : null
    case 'people':
      return arr(v).map((x: any) => x?.name ?? x?.id)
    case 'relation':
      return arr(v).map((x: any) => x?.id)
    case 'files':
      return arr(v).map((x: any) => x?.name)
    case 'formula':
      return v ? v[v.type] : null
    case 'rollup':
      return v ? (v.type === 'array' ? arr(v.array).map(notionProp) : v[v.type]) : null
    case 'unique_id':
      return v ? `${v.prefix ? `${v.prefix}-` : ''}${v.number}` : null
    case 'created_by':
    case 'last_edited_by':
      return v?.name ?? v?.id
    default:
      return v
  }
}

const notionTitle = (o: any): string | undefined => {
  if (Array.isArray(o?.title)) return richText(o.title) // databases
  const t = Object.values(o?.properties ?? {}).find((p: any) => p?.type === 'title')
  return t ? (notionProp(t) as string) : undefined
}

const slimNotionPage = (o: any) =>
  o && typeof o === 'object'
    ? {
        ...pick(o, ['object', 'id', 'url', 'created_time', 'last_edited_time', 'archived', 'in_trash']),
        title: notionTitle(o),
        properties: o.properties ? Object.fromEntries(Object.entries(o.properties).map(([k, p]) => [k, notionProp(p)])) : undefined,
      }
    : o
// A public form makes a database row an outsider titles, and a row carries its
// title twice: as title and in its title property.
const listedNotionPage = (o: any) => {
  const page: any = slimNotionPage(o)
  if (!page || typeof page !== 'object') return page
  const key = Object.keys(o.properties ?? {}).find((k) => o.properties[k]?.type === 'title')
  return { ...page, title: listedTitle(page.title), properties: key ? { ...page.properties, [key]: listedTitle(page.properties[key]) } : page.properties }
}

// Block list → readable text. Child blocks are not fetched recursively;
// has_children is flagged so the model can call page_content on that id.
export function notionBlocksToText(list: unknown): string {
  return arr(list)
    .map((b: any) => {
      const v = b?.[b?.type] ?? {}
      const t = richText(v.rich_text)
      const kids = b?.has_children && !['child_page', 'child_database'].includes(b?.type) ? `  [+children: ${b.id}]` : ''
      switch (b?.type) {
        case 'heading_1':
          return `# ${t}${kids}`
        case 'heading_2':
          return `## ${t}${kids}`
        case 'heading_3':
          return `### ${t}${kids}`
        case 'bulleted_list_item':
          return `- ${t}${kids}`
        case 'numbered_list_item':
          return `1. ${t}${kids}`
        case 'to_do':
          return `- [${v.checked ? 'x' : ' '}] ${t}${kids}`
        case 'quote':
          return `> ${t}${kids}`
        case 'callout':
          return `> ${v.icon?.emoji ? `${v.icon.emoji} ` : ''}${t}${kids}`
        case 'toggle':
          return `▸ ${t}${kids}`
        case 'code':
          return `\`\`\`${v.language ?? ''}\n${t}\n\`\`\``
        case 'divider':
          return '---'
        case 'child_page':
          return `[page: ${v.title ?? ''} (${b.id})]`
        case 'child_database':
          return `[database: ${v.title ?? ''} (${b.id})]`
        case 'bookmark':
        case 'embed':
        case 'link_preview':
          return v.url ?? ''
        case 'image':
        case 'file':
        case 'pdf':
        case 'video':
          return `[${b.type}: ${richText(v.caption) || v.external?.url || v.file?.url || ''}]`
        case 'table_row':
          return `| ${arr(v.cells).map(richText).join(' | ')} |`
        default:
          return `${t}${kids}`
      }
    })
    .join('\n')
}

const chunks = (s: string) => {
  const out: string[] = []
  for (let i = 0; i < s.length; i += 2000) out.push(s.slice(i, i + 2000))
  return out.length ? out : ['']
}
const rt = (s: string) => chunks(s).map((c) => ({ type: 'text', text: { content: c } }))

// Markdown-ish text → Notion blocks: #/##/### headings, - or * bullets,
// "1." numbered items, [ ]/[x] to-dos, > quotes, --- dividers, ``` code
// fences, everything else one paragraph per line. Notion takes at most 100
// blocks per request.
export function textToNotionBlocks(text: string): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = []
  const lines = String(text ?? '').split('\n')
  const block = (type: string, content: string, extra: Record<string, unknown> = {}) => blocks.push({ object: 'block', type, [type]: { rich_text: rt(content), ...extra } })
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let m: RegExpMatchArray | null
    if (!line.trim()) continue
    if ((m = line.match(/^```(\w*)/))) {
      const code: string[] = []
      while (++i < lines.length && !lines[i].startsWith('```')) code.push(lines[i])
      block('code', code.join('\n'), { language: m[1] || 'plain text' })
    } else if ((m = line.match(/^(#{1,3})\s+(.*)/))) block(`heading_${m[1].length}`, m[2])
    else if ((m = line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.*)/))) block('to_do', m[2], { checked: m[1] !== ' ' })
    else if ((m = line.match(/^\s*[-*]\s+(.*)/))) block('bulleted_list_item', m[1])
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) block('numbered_list_item', m[1])
    else if ((m = line.match(/^>\s?(.*)/))) block('quote', m[1])
    else if (/^-{3,}\s*$/.test(line)) blocks.push({ object: 'block', type: 'divider', divider: {} })
    else block('paragraph', line)
  }
  return blocks.slice(0, 100)
}

export const notion: ConnectorSpec = {
  id: 'notion',
  name: 'Notion',
  category: 'productivity',
  description: 'Search, read and write Notion pages and databases shared with your integration.',
  docs: 'https://developers.notion.com/reference/intro',
  baseUrl: 'https://api.notion.com/v1',
  auth: { kind: 'bearer', env: 'NOTION_TOKEN' },
  headers: { 'Notion-Version': '2022-06-28' },
  untrusted: ['page_content', 'database_query'],
  tools: [
    {
      name: 'search',
      description: 'Search page and database titles the integration can access.',
      risk: 'read',
      build: (a) => ({
        method: 'POST',
        path: '/search',
        body: {
          ...(a.query ? { query: a.query } : {}),
          ...(a.type ? { filter: { property: 'object', value: a.type } } : {}),
          sort: { direction: 'descending', timestamp: 'last_edited_time' },
          page_size: a.page_size,
          ...(a.start_cursor ? { start_cursor: a.start_cursor } : {}),
        },
      }),
      params: {
        query: { type: 'string', description: 'Text to match in titles (omit to list recent)' },
        type: { type: 'string', description: 'Only pages or only databases', enum: ['page', 'database'] },
        page_size: { type: 'integer', description: 'Max results (1-100)', default: 20 },
        start_cursor: { type: 'string', description: 'next_cursor from a previous page' },
      },
      transform: (d) => ({
        results: arr(d?.results).map((o: any) => ({ ...pick(o ?? {}, ['object', 'id', 'url', 'last_edited_time']), title: listedTitle(notionTitle(o)) })),
        next_cursor: d?.next_cursor ?? undefined,
      }),
      example: { query: 'roadmap' },
    },
    {
      name: 'page_get',
      description: 'Get a page\'s title and properties (not its content; see page_content).',
      risk: 'read',
      method: 'GET',
      path: '/pages/{page_id}',
      params: { page_id: { type: 'string', description: 'Page id (UUID, dashes optional)', required: true, in: 'path' } },
      transform: slimNotionPage,
      example: { page_id: '1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6' },
    },
    {
      name: 'page_content',
      description: 'Read the blocks of a page (or any block with children) as plain text.',
      risk: 'read',
      method: 'GET',
      path: '/blocks/{block_id}/children',
      params: {
        block_id: { type: 'string', description: 'Page or block id', required: true, in: 'path' },
        page_size: { type: 'integer', description: 'Max blocks (1-100)', in: 'query', default: 100 },
        start_cursor: { type: 'string', description: 'next_cursor from a previous call', in: 'query' },
      },
      transform: (d) => {
        const text = notionBlocksToText(d?.results)
        return d?.has_more ? `${text}\n… [more blocks: call again with start_cursor=${d.next_cursor}]` : text
      },
      example: { block_id: '1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6' },
    },
    {
      name: 'database_query',
      description: 'Query a database\'s rows with an optional Notion filter and sorts (see Notion filter syntax).',
      risk: 'read',
      build: (a) => ({
        method: 'POST',
        path: `/databases/${encodeURIComponent(a.database_id)}/query`,
        body: {
          ...(a.filter ? { filter: a.filter } : {}),
          ...(a.sorts ? { sorts: a.sorts } : {}),
          page_size: a.page_size,
          ...(a.start_cursor ? { start_cursor: a.start_cursor } : {}),
        },
      }),
      params: {
        database_id: { type: 'string', description: 'Database id', required: true },
        filter: { type: 'object', description: 'Notion filter object, e.g. {"property":"Status","status":{"equals":"Done"}}' },
        sorts: { type: 'array', items: 'object', description: 'Sorts, e.g. [{"property":"Due","direction":"ascending"}]' },
        page_size: { type: 'integer', description: 'Max rows (1-100)', default: 50 },
        start_cursor: { type: 'string', description: 'next_cursor from a previous page' },
      },
      transform: (d) => ({ rows: arr(d?.results).map(listedNotionPage), next_cursor: d?.next_cursor ?? undefined }),
      example: { database_id: 'db1a2b3c4d5e6f47a8b9c0d1e2f3a4b5', filter: { property: 'Status', status: { equals: 'In progress' } } },
    },
    {
      name: 'page_create',
      description:
        'Create a page under a parent page or as a row in a database. content is markdown-ish text (headings, bullets, to-dos, paragraphs).',
      risk: 'write',
      build: (a) => {
        if (!!a.parent_page_id === !!a.parent_database_id) throw new ToolInputError('page_create: give exactly one of parent_page_id or parent_database_id')
        const titleProp = a.parent_page_id ? 'title' : (a.title_property ?? 'Name')
        return {
          method: 'POST',
          path: '/pages',
          body: {
            parent: a.parent_page_id ? { page_id: a.parent_page_id } : { database_id: a.parent_database_id },
            properties: { ...(a.properties ?? {}), [titleProp]: { title: rt(a.title) } },
            ...(a.content ? { children: textToNotionBlocks(a.content) } : {}),
          },
        }
      },
      params: {
        title: { type: 'string', description: 'Page title', required: true },
        parent_page_id: { type: 'string', description: 'Parent page id (this or parent_database_id)' },
        parent_database_id: { type: 'string', description: 'Parent database id (this or parent_page_id)' },
        title_property: { type: 'string', description: 'Name of the database\'s title property (default "Name")' },
        properties: { type: 'object', description: 'Extra database properties in Notion property-value format' },
        content: { type: 'string', description: 'Body text, markdown-ish' },
      },
      transform: (o) => pick(o ?? {}, ['id', 'url']),
      example: { parent_page_id: '1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6', title: 'Meeting notes', content: '# Agenda\n- Roadmap\n- [ ] Follow up with design' },
    },
    {
      name: 'blocks_append',
      description: 'Append markdown-ish text to the end of a page (or block) as new blocks.',
      risk: 'outbound',
      build: (a) => ({ method: 'PATCH', path: `/blocks/${encodeURIComponent(a.block_id)}/children`, body: { children: textToNotionBlocks(a.content) } }),
      params: {
        block_id: { type: 'string', description: 'Page or block id', required: true },
        content: { type: 'string', description: 'Text to append, markdown-ish', required: true },
      },
      transform: (d) => ({ appended: arr(d?.results).length }),
      example: { block_id: '1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6', content: 'Decision: ship Friday.' },
    },
    {
      name: 'page_update',
      description: 'Update page properties (Notion property-value format), e.g. {"Status":{"status":{"name":"Done"}}}.',
      risk: 'outbound',
      method: 'PATCH',
      path: '/pages/{page_id}',
      params: {
        page_id: { type: 'string', description: 'Page id', required: true, in: 'path' },
        properties: { type: 'object', description: 'Properties to set', required: true, in: 'body' },
      },
      transform: slimNotionPage,
      example: { page_id: '1a2b3c4d5e6f47a8b9c0d1e2f3a4b5c6', properties: { Status: { status: { name: 'Done' } } } },
    },
  ],
}

// ---------------------------------------------------------------- Trello

const slimCard = (c: any) => ({
  ...pick(c ?? {}, ['id', 'name', 'desc', 'idList', 'due', 'dueComplete', 'closed', 'shortUrl', 'dateLastActivity']),
  labels: arr(c?.labels).map((l: any) => l?.name || l?.color),
})

export const trello: ConnectorSpec = {
  id: 'trello',
  name: 'Trello',
  category: 'productivity',
  description: 'Trello boards, lists and cards: read, create, move and comment.',
  docs: 'https://developer.atlassian.com/cloud/trello/rest/',
  baseUrl: 'https://api.trello.com/1',
  auth: {
    kind: 'multi',
    parts: [
      { kind: 'query', param: 'key', env: 'TRELLO_API_KEY' },
      { kind: 'query', param: 'token', env: 'TRELLO_TOKEN' },
    ],
  },
  untrusted: ['cards_list'],
  tools: [
    {
      name: 'boards_list',
      description: 'List your open boards.',
      risk: 'read',
      method: 'GET',
      path: '/members/me/boards',
      params: {
        filter: { type: 'string', description: 'Which boards', in: 'query', enum: ['open', 'closed', 'all', 'starred'], default: 'open' },
        fields: { type: 'string', description: 'Fields to return', in: 'query', default: 'name,url,closed,dateLastActivity' },
      },
      transform: (d) => pickAll(d, ['id', 'name', 'url', 'closed', 'dateLastActivity']),
      example: {},
    },
    {
      name: 'lists_list',
      description: 'List the lists (columns) on a board.',
      risk: 'read',
      method: 'GET',
      path: '/boards/{board_id}/lists',
      params: {
        board_id: { type: 'string', description: 'Board id', required: true, in: 'path' },
        filter: { type: 'string', description: 'Which lists', in: 'query', enum: ['open', 'closed', 'all'], default: 'open' },
      },
      transform: (d) => pickAll(d, ['id', 'name', 'closed', 'pos']),
      example: { board_id: 'b1' },
    },
    {
      name: 'cards_list',
      description: 'List the cards in a list.',
      risk: 'read',
      method: 'GET',
      path: '/lists/{list_id}/cards',
      params: { list_id: { type: 'string', description: 'List id', required: true, in: 'path' } },
      transform: (d) => arr(d).map(slimCard),
      example: { list_id: 'l1' },
    },
    {
      name: 'card_create',
      description: 'Create a card in a list.',
      risk: 'outbound',
      method: 'POST',
      path: '/cards',
      params: {
        list_id: { type: 'string', description: 'List id', required: true, in: 'query', wire: 'idList' },
        name: { type: 'string', description: 'Card title', required: true, in: 'query' },
        desc: { type: 'string', description: 'Description (markdown)', in: 'query' },
        due: { type: 'string', description: 'Due date (ISO 8601)', in: 'query' },
        pos: { type: 'string', description: 'top, bottom or a number', in: 'query' },
        label_ids: { type: 'array', items: 'string', description: 'Label ids', in: 'query', wire: 'idLabels' },
        member_ids: { type: 'array', items: 'string', description: 'Member ids', in: 'query', wire: 'idMembers' },
      },
      transform: slimCard,
      example: { list_id: 'l1', name: 'Write release notes' },
    },
    {
      name: 'card_update',
      description: 'Update a card: rename, edit description, set due, move to another list (list_id), or archive (closed=true).',
      risk: 'outbound',
      method: 'PUT',
      path: '/cards/{card_id}',
      params: {
        card_id: { type: 'string', description: 'Card id', required: true, in: 'path' },
        name: { type: 'string', description: 'New title', in: 'query' },
        desc: { type: 'string', description: 'New description', in: 'query' },
        list_id: { type: 'string', description: 'Move to this list', in: 'query', wire: 'idList' },
        due: { type: 'string', description: 'Due date (ISO 8601)', in: 'query' },
        due_complete: { type: 'boolean', description: 'Mark due date complete', in: 'query', wire: 'dueComplete' },
        closed: { type: 'boolean', description: 'Archive (true) or unarchive (false)', in: 'query' },
        pos: { type: 'string', description: 'top, bottom or a number', in: 'query' },
      },
      transform: slimCard,
      example: { card_id: 'c1', list_id: 'l2' },
    },
    {
      name: 'card_comment',
      description: 'Comment on a card. Board members are notified.',
      risk: 'outbound',
      method: 'POST',
      path: '/cards/{card_id}/actions/comments',
      params: {
        card_id: { type: 'string', description: 'Card id', required: true, in: 'path' },
        text: { type: 'string', description: 'Comment text', required: true, in: 'query' },
      },
      transform: (d) => pick(d ?? {}, ['id', 'date']),
      example: { card_id: 'c1', text: 'Done, see PR #12.' },
    },
  ],
}

// ---------------------------------------------------------------- Asana

const asanaTaskFields = 'name,completed,due_on,assignee.name,permalink_url,projects.name,modified_at'
const slimAsanaTask = (t: any) => ({
  ...pick(t ?? {}, ['gid', 'name', 'completed', 'due_on', 'permalink_url', 'modified_at', 'notes']),
  assignee: t?.assignee?.name,
  projects: t?.projects ? arr(t.projects).map((p: any) => p?.name) : undefined,
})

export const asana: ConnectorSpec = {
  id: 'asana',
  name: 'Asana',
  category: 'productivity',
  description: 'Asana workspaces, projects and tasks: list, create, complete and comment.',
  docs: 'https://developers.asana.com/reference/rest-api-reference',
  baseUrl: 'https://app.asana.com/api/1.0',
  auth: { kind: 'bearer', env: 'ASANA_TOKEN' },
  untrusted: ['project_tasks', 'my_tasks'],
  tools: [
    {
      name: 'workspaces_list',
      description: 'List workspaces you belong to.',
      risk: 'read',
      method: 'GET',
      path: '/workspaces',
      params: {},
      transform: (d) => pickAll(d?.data, ['gid', 'name']),
      example: {},
    },
    {
      name: 'projects_list',
      description: 'List projects in a workspace.',
      risk: 'read',
      method: 'GET',
      path: '/projects',
      params: {
        workspace: { type: 'string', description: 'Workspace gid', required: true, in: 'query' },
        archived: { type: 'boolean', description: 'Include archived projects', in: 'query', default: false },
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 50 },
      },
      transform: (d) => pickAll(d?.data, ['gid', 'name']),
      example: { workspace: '1200000000000001' },
    },
    {
      name: 'project_tasks',
      description: 'List tasks in a project (incomplete only by default).',
      risk: 'read',
      method: 'GET',
      path: '/projects/{project_gid}/tasks',
      params: {
        project_gid: { type: 'string', description: 'Project gid', required: true, in: 'path' },
        completed_since: { type: 'string', description: '"now" for incomplete tasks only, or an ISO date', in: 'query', default: 'now' },
        opt_fields: { type: 'string', description: 'Fields to return', in: 'query', default: asanaTaskFields },
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 50 },
      },
      transform: (d) => arr(d?.data).map(slimAsanaTask),
      example: { project_gid: '1200000000000002' },
    },
    {
      name: 'my_tasks',
      description: 'Tasks assigned to you in a workspace (incomplete only by default).',
      risk: 'read',
      method: 'GET',
      path: '/tasks',
      params: {
        workspace: { type: 'string', description: 'Workspace gid', required: true, in: 'query' },
        assignee: { type: 'string', description: 'Assignee ("me" or a user gid)', in: 'query', default: 'me' },
        completed_since: { type: 'string', description: '"now" for incomplete tasks only, or an ISO date', in: 'query', default: 'now' },
        opt_fields: { type: 'string', description: 'Fields to return', in: 'query', default: asanaTaskFields },
        limit: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 50 },
      },
      transform: (d) => arr(d?.data).map(slimAsanaTask),
      example: { workspace: '1200000000000001' },
    },
    {
      name: 'task_create',
      description: 'Create a task in a project (or a workspace), optionally assigned and with a due date.',
      risk: 'outbound',
      build: (a) => {
        if (!a.project && !a.workspace) throw new ToolInputError('task_create: give project or workspace')
        return {
          method: 'POST',
          path: '/tasks',
          body: {
            data: {
              name: a.name,
              notes: a.notes,
              assignee: a.assignee,
              due_on: a.due_on,
              ...(a.project ? { projects: [a.project] } : { workspace: a.workspace }),
            },
          },
        }
      },
      params: {
        name: { type: 'string', description: 'Task name', required: true },
        project: { type: 'string', description: 'Project gid' },
        workspace: { type: 'string', description: 'Workspace gid (when not in a project)' },
        notes: { type: 'string', description: 'Description' },
        assignee: { type: 'string', description: '"me" or a user gid' },
        due_on: { type: 'string', description: 'YYYY-MM-DD' },
      },
      transform: (d) => slimAsanaTask(d?.data),
      example: { name: 'Draft Q3 plan', project: '1200000000000002', assignee: 'me' },
    },
    {
      name: 'task_complete',
      description: 'Mark a task complete (or incomplete with completed=false).',
      risk: 'outbound',
      build: (a) => ({ method: 'PUT', path: `/tasks/${encodeURIComponent(a.task_gid)}`, body: { data: { completed: a.completed } } }),
      params: {
        task_gid: { type: 'string', description: 'Task gid', required: true },
        completed: { type: 'boolean', description: 'Completed state', default: true },
      },
      transform: (d) => slimAsanaTask(d?.data),
      example: { task_gid: '1200000000000003' },
    },
    {
      name: 'task_comment',
      description: 'Comment on a task. Followers are notified.',
      risk: 'outbound',
      build: (a) => ({ method: 'POST', path: `/tasks/${encodeURIComponent(a.task_gid)}/stories`, body: { data: { text: a.text } } }),
      params: {
        task_gid: { type: 'string', description: 'Task gid', required: true },
        text: { type: 'string', description: 'Comment text', required: true },
      },
      transform: (d) => pick(d?.data ?? {}, ['gid', 'created_at']),
      example: { task_gid: '1200000000000003', text: 'Blocked on legal review.' },
    },
  ],
}

// ---------------------------------------------------------------- Todoist

const slimTodo = (t: any) => ({
  ...pick(t ?? {}, ['id', 'content', 'description', 'project_id', 'priority', 'labels', 'url', 'is_completed']),
  due: t?.due?.datetime ?? t?.due?.date ?? (t?.due?.string || undefined),
})

export const todoist: ConnectorSpec = {
  id: 'todoist',
  name: 'Todoist',
  category: 'productivity',
  description: 'Todoist projects and tasks: list with filters, add, close and delete.',
  docs: 'https://developer.todoist.com/rest/v2/',
  baseUrl: 'https://api.todoist.com/rest/v2',
  auth: { kind: 'bearer', env: 'TODOIST_TOKEN' },
  tools: [
    {
      name: 'projects_list',
      description: 'List your projects.',
      risk: 'read',
      method: 'GET',
      path: '/projects',
      params: {},
      transform: (d) => pickAll(d, ['id', 'name', 'parent_id', 'is_inbox_project', 'url']),
      example: {},
    },
    {
      name: 'tasks_list',
      description: 'List active tasks, optionally by project or with a Todoist filter ("today | overdue", "#Work & p1").',
      risk: 'read',
      method: 'GET',
      path: '/tasks',
      params: {
        filter: { type: 'string', description: 'Todoist filter query', in: 'query' },
        project_id: { type: 'string', description: 'Only tasks in this project', in: 'query' },
        label: { type: 'string', description: 'Only tasks with this label', in: 'query' },
      },
      transform: (d) => arr(d).map(slimTodo),
      example: { filter: 'today | overdue' },
    },
    {
      name: 'task_create',
      description: 'Add a task. due_string takes natural language ("tomorrow 9am", "every friday").',
      risk: 'write',
      method: 'POST',
      path: '/tasks',
      params: {
        content: { type: 'string', description: 'Task text', required: true, in: 'body' },
        description: { type: 'string', description: 'Notes', in: 'body' },
        project_id: { type: 'string', description: 'Project id (default Inbox)', in: 'body' },
        due_string: { type: 'string', description: 'Natural-language due date', in: 'body' },
        priority: { type: 'integer', description: '1 (normal) to 4 (urgent)', in: 'body' },
        labels: { type: 'array', items: 'string', description: 'Label names', in: 'body' },
      },
      transform: slimTodo,
      example: { content: 'Renew passport', due_string: 'next monday' },
    },
    {
      name: 'task_close',
      description: 'Complete a task (recurring tasks move to their next date).',
      risk: 'outbound',
      method: 'POST',
      path: '/tasks/{task_id}/close',
      params: { task_id: { type: 'string', description: 'Task id', required: true, in: 'path' } },
      transform: (d) => (d && typeof d === 'object' && Object.keys(d).length ? d : 'closed'),
      example: { task_id: '2995104339' },
    },
    {
      name: 'task_delete',
      description: 'Delete a task permanently.',
      risk: 'destructive',
      method: 'DELETE',
      path: '/tasks/{task_id}',
      params: { task_id: { type: 'string', description: 'Task id', required: true, in: 'path' } },
      transform: (d) => (d && typeof d === 'object' && Object.keys(d).length ? d : 'deleted'),
      example: { task_id: '2995104339' },
    },
  ],
}

// ---------------------------------------------------------------- Airtable

const airtablePath = (a: Record<string, any>, record?: string) =>
  `/${encodeURIComponent(a.base_id)}/${encodeURIComponent(a.table)}${record ? `/${encodeURIComponent(record)}` : ''}`
const slimRecords = (d: any) => ({ records: pickAll(d?.records, ['id', 'createdTime', 'fields']), offset: d?.offset })

export const airtable: ConnectorSpec = {
  id: 'airtable',
  name: 'Airtable',
  category: 'productivity',
  description: 'Airtable bases and records: list with formulas, read, create, update, delete.',
  docs: 'https://airtable.com/developers/web/api/introduction',
  baseUrl: 'https://api.airtable.com/v0',
  auth: { kind: 'bearer', env: 'AIRTABLE_TOKEN' },
  untrusted: ['records_list', 'record_get'],
  tools: [
    {
      name: 'bases_list',
      description: 'List bases the token can access.',
      risk: 'read',
      method: 'GET',
      path: '/meta/bases',
      params: { offset: { type: 'string', description: 'offset from a previous page', in: 'query' } },
      transform: (d) => ({ bases: pickAll(d?.bases, ['id', 'name', 'permissionLevel']), offset: d?.offset }),
      example: {},
    },
    {
      name: 'records_list',
      description: 'List records in a table, optionally filtered by an Airtable formula (e.g. "{Status} = \'Open\'").',
      risk: 'read',
      method: 'GET',
      path: '/{base_id}/{table}',
      params: {
        base_id: { type: 'string', description: 'Base id (app…)', required: true, in: 'path' },
        table: { type: 'string', description: 'Table name or id (tbl…)', required: true, in: 'path' },
        filter_by_formula: { type: 'string', description: 'Airtable formula', in: 'query', wire: 'filterByFormula' },
        max_records: { type: 'integer', description: 'Max records', in: 'query', wire: 'maxRecords', default: 50 },
        view: { type: 'string', description: 'View name or id', in: 'query' },
        offset: { type: 'string', description: 'offset from a previous page', in: 'query' },
      },
      transform: slimRecords,
      example: { base_id: 'appXXXXXXXXXXXXXX', table: 'Tasks', filter_by_formula: "{Status} = 'Open'" },
    },
    {
      name: 'record_get',
      description: 'Get one record.',
      risk: 'read',
      method: 'GET',
      path: '/{base_id}/{table}/{record_id}',
      params: {
        base_id: { type: 'string', description: 'Base id', required: true, in: 'path' },
        table: { type: 'string', description: 'Table name or id', required: true, in: 'path' },
        record_id: { type: 'string', description: 'Record id (rec…)', required: true, in: 'path' },
      },
      transform: (r) => pick(r ?? {}, ['id', 'createdTime', 'fields']),
      example: { base_id: 'appXXXXXXXXXXXXXX', table: 'Tasks', record_id: 'recXXXXXXXXXXXXXX' },
    },
    {
      name: 'records_create',
      description: 'Create up to 10 records. Each item is a fields object, e.g. [{"Name":"A","Status":"Open"}].',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: airtablePath(a),
        body: { records: arr(a.records).slice(0, 10).map((fields: any) => ({ fields })), typecast: a.typecast },
      }),
      params: {
        base_id: { type: 'string', description: 'Base id', required: true },
        table: { type: 'string', description: 'Table name or id', required: true },
        records: { type: 'array', items: 'object', description: 'Field objects, one per record (max 10)', required: true },
        typecast: { type: 'boolean', description: 'Let Airtable convert strings to select options etc.', default: false },
      },
      transform: slimRecords,
      example: { base_id: 'appXXXXXXXXXXXXXX', table: 'Tasks', records: [{ Name: 'Call vendor', Status: 'Open' }] },
    },
    {
      name: 'records_update',
      description: 'Update up to 10 records (only the given fields change). Items: [{"id":"rec…","fields":{…}}].',
      risk: 'outbound',
      build: (a) => ({
        method: 'PATCH',
        path: airtablePath(a),
        body: { records: arr(a.records).slice(0, 10).map((r: any) => ({ id: r?.id, fields: r?.fields ?? {} })), typecast: a.typecast },
      }),
      params: {
        base_id: { type: 'string', description: 'Base id', required: true },
        table: { type: 'string', description: 'Table name or id', required: true },
        records: { type: 'array', items: 'object', description: '{id, fields} objects (max 10)', required: true },
        typecast: { type: 'boolean', description: 'Let Airtable convert strings to select options etc.', default: false },
      },
      transform: slimRecords,
      example: { base_id: 'appXXXXXXXXXXXXXX', table: 'Tasks', records: [{ id: 'recXXXXXXXXXXXXXX', fields: { Status: 'Done' } }] },
    },
    {
      name: 'record_delete',
      description: 'Delete one record permanently.',
      risk: 'destructive',
      method: 'DELETE',
      path: '/{base_id}/{table}/{record_id}',
      params: {
        base_id: { type: 'string', description: 'Base id', required: true, in: 'path' },
        table: { type: 'string', description: 'Table name or id', required: true, in: 'path' },
        record_id: { type: 'string', description: 'Record id', required: true, in: 'path' },
      },
      transform: (d) => pick(d ?? {}, ['id', 'deleted']),
      example: { base_id: 'appXXXXXXXXXXXXXX', table: 'Tasks', record_id: 'recXXXXXXXXXXXXXX' },
    },
  ],
}

// ---------------------------------------------------------------- ClickUp

const slimClickTask = (t: any) => ({
  ...pick(t ?? {}, ['id', 'name', 'url', 'due_date', 'date_updated', 'text_content']),
  status: t?.status?.status,
  priority: t?.priority?.priority,
  assignees: arr(t?.assignees).map((u: any) => u?.username ?? u?.email),
  list: t?.list?.name,
})

export const clickup: ConnectorSpec = {
  id: 'clickup',
  name: 'ClickUp',
  category: 'productivity',
  description: 'ClickUp workspaces, spaces, lists and tasks: browse, create and update.',
  docs: 'https://clickup.com/api/',
  baseUrl: 'https://api.clickup.com/api/v2',
  auth: { kind: 'header', header: 'Authorization', env: 'CLICKUP_TOKEN' },
  untrusted: ['tasks_list'],
  tools: [
    {
      name: 'teams_list',
      description: 'List workspaces ("teams" in the API) you belong to.',
      risk: 'read',
      method: 'GET',
      path: '/team',
      params: {},
      transform: (d) => pickAll(d?.teams, ['id', 'name']),
      example: {},
    },
    {
      name: 'spaces_list',
      description: 'List spaces in a workspace.',
      risk: 'read',
      method: 'GET',
      path: '/team/{team_id}/space',
      params: {
        team_id: { type: 'string', description: 'Workspace (team) id', required: true, in: 'path' },
        archived: { type: 'boolean', description: 'Include archived', in: 'query', default: false },
      },
      transform: (d) => pickAll(d?.spaces, ['id', 'name']),
      example: { team_id: '9000001' },
    },
    {
      name: 'lists_list',
      description: 'List the lists in a space: folderless lists plus the lists inside each folder.',
      risk: 'read',
      method: 'GET',
      path: '/space/{space_id}/folder',
      params: {
        space_id: { type: 'string', description: 'Space id', required: true, in: 'path' },
        archived: { type: 'boolean', description: 'Include archived', in: 'query', default: false },
      },
      transform: (d) => arr(d?.folders).flatMap((f: any) => arr(f?.lists).map((l: any) => ({ id: l?.id, name: l?.name, folder: f?.name, task_count: l?.task_count }))),
      example: { space_id: '90000002' },
    },
    {
      name: 'folderless_lists',
      description: 'List the lists in a space that are not inside a folder.',
      risk: 'read',
      method: 'GET',
      path: '/space/{space_id}/list',
      params: {
        space_id: { type: 'string', description: 'Space id', required: true, in: 'path' },
        archived: { type: 'boolean', description: 'Include archived', in: 'query', default: false },
      },
      transform: (d) => pickAll(d?.lists, ['id', 'name', 'task_count']),
      example: { space_id: '90000002' },
    },
    {
      name: 'tasks_list',
      description: 'List tasks in a list.',
      risk: 'read',
      method: 'GET',
      path: '/list/{list_id}/task',
      params: {
        list_id: { type: 'string', description: 'List id', required: true, in: 'path' },
        include_closed: { type: 'boolean', description: 'Include closed tasks', in: 'query', default: false },
        page: { type: 'integer', description: 'Page (100 tasks per page)', in: 'query', default: 0 },
      },
      transform: (d) => arr(d?.tasks).map(slimClickTask),
      example: { list_id: '900000003' },
    },
    {
      name: 'task_create',
      description: 'Create a task in a list.',
      risk: 'outbound',
      method: 'POST',
      path: '/list/{list_id}/task',
      params: {
        list_id: { type: 'string', description: 'List id', required: true, in: 'path' },
        name: { type: 'string', description: 'Task name', required: true, in: 'body' },
        markdown_description: { type: 'string', description: 'Description (markdown)', in: 'body' },
        status: { type: 'string', description: 'Status name', in: 'body' },
        priority: { type: 'integer', description: '1 urgent, 2 high, 3 normal, 4 low', in: 'body' },
        due_date: { type: 'integer', description: 'Due date, Unix ms', in: 'body' },
        assignees: { type: 'array', items: 'integer', description: 'User ids', in: 'body' },
      },
      transform: slimClickTask,
      example: { list_id: '900000003', name: 'Prepare demo' },
    },
    {
      name: 'task_update',
      description: 'Update a task: name, description, status, priority, due date.',
      risk: 'outbound',
      method: 'PUT',
      path: '/task/{task_id}',
      params: {
        task_id: { type: 'string', description: 'Task id', required: true, in: 'path' },
        name: { type: 'string', description: 'New name', in: 'body' },
        markdown_description: { type: 'string', description: 'New description (markdown)', in: 'body' },
        status: { type: 'string', description: 'Status name', in: 'body' },
        priority: { type: 'integer', description: '1 urgent, 2 high, 3 normal, 4 low', in: 'body' },
        due_date: { type: 'integer', description: 'Due date, Unix ms', in: 'body' },
      },
      transform: slimClickTask,
      example: { task_id: 'abc123', status: 'complete' },
    },
  ],
}

// ---------------------------------------------------------------- Dropbox

// Dropbox-API-Arg is an HTTP header, so non-ASCII must be \u-escaped.
const dropboxArg = (o: unknown) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
const dbxPath = (p: unknown) => {
  const s = String(p ?? '')
  return s === '/' ? '' : s
}
const slimEntry = (e: any) => pick(e ?? {}, ['.tag', 'name', 'path_display', 'id', 'size', 'server_modified'])

export const dropbox: ConnectorSpec = {
  id: 'dropbox',
  name: 'Dropbox',
  category: 'productivity',
  description: 'Dropbox files: list, search, read and write text files, share links, delete.',
  docs: 'https://www.dropbox.com/developers/documentation/http/documentation',
  baseUrl: 'https://api.dropboxapi.com/2',
  auth: { kind: 'bearer', env: 'DROPBOX_TOKEN' },
  untrusted: ['file_download'],
  tools: [
    {
      name: 'folder_list',
      description: 'List a folder ("" or "/" for the root).',
      risk: 'read',
      build: (a) => ({ method: 'POST', path: '/files/list_folder', body: { path: dbxPath(a.path), recursive: a.recursive, limit: a.limit } }),
      params: {
        path: { type: 'string', description: 'Folder path, e.g. /Documents', default: '' },
        recursive: { type: 'boolean', description: 'Include subfolders', default: false },
        limit: { type: 'integer', description: 'Max entries', default: 100 },
      },
      transform: (d) => ({ entries: arr(d?.entries).map(slimEntry), has_more: d?.has_more }),
      example: { path: '/Documents' },
    },
    {
      name: 'search',
      description: 'Search file and folder names (and content, on plans that index it).',
      risk: 'read',
      build: (a) => ({
        method: 'POST',
        path: '/files/search_v2',
        body: { query: a.query, options: { max_results: a.max_results, ...(a.path ? { path: dbxPath(a.path) } : {}) } },
      }),
      params: {
        query: { type: 'string', description: 'Search text', required: true },
        path: { type: 'string', description: 'Limit to this folder' },
        max_results: { type: 'integer', description: 'Max results', default: 20 },
      },
      transform: (d) => arr(d?.matches).map((m: any) => slimEntry(m?.metadata?.metadata)),
      example: { query: 'invoice' },
    },
    {
      name: 'metadata_get',
      description: 'Get metadata for a file or folder.',
      risk: 'read',
      build: (a) => ({ method: 'POST', path: '/files/get_metadata', body: { path: dbxPath(a.path) } }),
      params: { path: { type: 'string', description: 'Path or id:…', required: true } },
      transform: slimEntry,
      example: { path: '/Documents/notes.txt' },
    },
    {
      name: 'file_download',
      description: 'Read a text file\'s contents.',
      risk: 'read',
      build: (a) => ({
        method: 'POST',
        path: 'https://content.dropboxapi.com/2/files/download',
        headers: { 'Dropbox-API-Arg': dropboxArg({ path: dbxPath(a.path) }), accept: '*/*' },
      }),
      params: { path: { type: 'string', description: 'File path or id:…', required: true } },
      transform: (d) => (typeof d === 'string' ? d : JSON.stringify(d)),
      example: { path: '/Documents/notes.txt' },
    },
    {
      name: 'file_upload',
      description: 'Write a text file (mode add keeps existing files by renaming; overwrite replaces).',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: 'https://content.dropboxapi.com/2/files/upload',
        headers: { 'Dropbox-API-Arg': dropboxArg({ path: a.path, mode: a.mode, autorename: a.mode === 'add', mute: false }) },
        body: a.content,
        bodyType: 'raw',
        contentType: 'application/octet-stream',
      }),
      params: {
        path: { type: 'string', description: 'Destination path, e.g. /Notes/today.md', required: true },
        content: { type: 'string', description: 'File content (text)', required: true },
        mode: { type: 'string', description: 'add or overwrite', enum: ['add', 'overwrite'], default: 'add' },
      },
      transform: slimEntry,
      example: { path: '/Notes/today.md', content: '# Today\n- ship it' },
    },
    {
      name: 'shared_link_create',
      description: 'Create a shareable link to a file or folder. Anyone with the link can view it (by default).',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: '/sharing/create_shared_link_with_settings',
        body: { path: a.path, settings: { audience: a.audience, access: 'viewer' } },
      }),
      params: {
        path: { type: 'string', description: 'File or folder path', required: true },
        audience: { type: 'string', description: 'Who can open the link: public (anyone), team, or no_one (only existing members)', enum: ['public', 'team', 'no_one'], default: 'public' },
      },
      transform: (d) => pick(d ?? {}, ['url', 'name', 'path_lower', 'expires']),
      example: { path: '/Documents/report.pdf' },
    },
    {
      name: 'file_delete',
      description: 'Delete a file or folder (recoverable from Dropbox for a limited time).',
      risk: 'destructive',
      build: (a) => ({ method: 'POST', path: '/files/delete_v2', body: { path: a.path } }),
      params: { path: { type: 'string', description: 'File or folder path', required: true } },
      transform: (d) => slimEntry(d?.metadata),
      example: { path: '/Notes/old.md' },
    },
  ],
}

// ---------------------------------------------------------------- Calendly

const lastSegment = (uri: unknown) => String(uri ?? '').replace(/\/+$/, '').split('/').pop() ?? ''

export const calendly: ConnectorSpec = {
  id: 'calendly',
  name: 'Calendly',
  category: 'productivity',
  description: 'Your Calendly profile, scheduled meetings and who booked them.',
  docs: 'https://developer.calendly.com/api-docs',
  baseUrl: 'https://api.calendly.com',
  auth: { kind: 'bearer', env: 'CALENDLY_TOKEN' },
  untrusted: ['event_invitees'],
  tools: [
    {
      name: 'me',
      description: 'Your user profile, including the user URI the other tools need.',
      risk: 'read',
      method: 'GET',
      path: '/users/me',
      params: {},
      transform: (d) => pick(d?.resource ?? {}, ['uri', 'name', 'email', 'scheduling_url', 'timezone', 'current_organization']),
      example: {},
    },
    {
      name: 'events_list',
      description: 'List scheduled events for a user (URI from me), e.g. upcoming meetings.',
      risk: 'read',
      method: 'GET',
      path: '/scheduled_events',
      params: {
        user: { type: 'string', description: 'User URI (https://api.calendly.com/users/…)', required: true, in: 'query' },
        min_start_time: { type: 'string', description: 'ISO 8601 lower bound', in: 'query' },
        max_start_time: { type: 'string', description: 'ISO 8601 upper bound', in: 'query' },
        status: { type: 'string', description: 'active or canceled', in: 'query', enum: ['active', 'canceled'], default: 'active' },
        sort: { type: 'string', description: 'Sort order', in: 'query', enum: ['start_time:asc', 'start_time:desc'], default: 'start_time:asc' },
        count: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 20 },
      },
      transform: (d) =>
        arr(d?.collection).map((e: any) => ({
          ...pick(e ?? {}, ['uri', 'name', 'status', 'start_time', 'end_time']),
          location: e?.location?.join_url ?? e?.location?.location ?? e?.location?.type,
          invitees: e?.invitees_counter?.active,
        })),
      example: { user: 'https://api.calendly.com/users/AAAA', min_start_time: '2026-01-01T00:00:00Z' },
    },
    {
      name: 'event_invitees',
      description: 'List who booked an event, with their answers to booking questions.',
      risk: 'read',
      build: (a) => ({ method: 'GET', path: `/scheduled_events/${encodeURIComponent(lastSegment(a.event))}/invitees`, query: { count: a.count } }),
      params: {
        event: { type: 'string', description: 'Event URI or uuid', required: true },
        count: { type: 'integer', description: 'Max results', default: 50 },
      },
      transform: (d) =>
        arr(d?.collection).map((i: any) => ({
          ...pick(i ?? {}, ['name', 'email', 'status', 'timezone', 'created_at']),
          answers: arr(i?.questions_and_answers).map((q: any) => `${q?.question}: ${q?.answer}`),
        })),
      example: { event: 'https://api.calendly.com/scheduled_events/BBBB' },
    },
  ],
}

export const productivityConnectors: ConnectorSpec[] = [notion, trello, asana, todoist, airtable, clickup, dropbox, calendly]
