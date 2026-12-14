import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { adfToText, htmlToText, textToAdf } from '../src/connectors/dev-extra'
import { notionBlocksToText, textToNotionBlocks } from '../src/connectors/productivity'
import { connector, ConnectorRuntime, requiredEnv } from '../src/index'
import { fakeEnv, MockApi } from './mock'

// Focused behaviour of the extra dev specs and the productivity specs beyond
// the conformance sweep: GraphQL envelopes, query-string auth, version
// headers, and the document-format conversions.

describe('dev-extra and productivity connectors on the wire', () => {
  const api = new MockApi()
  let base = ''
  beforeAll(async () => {
    base = await api.listen()
  })
  afterAll(() => api.close())

  it('Linear: posts query+variables to /graphql and reports GraphQL errors in a 200', async () => {
    const rt = new ConnectorRuntime(connector('linear')!, { LINEAR_API_KEY: 'lin_api_1', AGENTDA_CONNECTOR_LINEAR_URL: base })
    api.reply(200, { data: { searchIssues: { nodes: [{ identifier: 'ENG-1', title: 'Login loop', state: { name: 'Todo' }, labels: { nodes: [{ name: 'bug' }] } }] } } })
    const r = await rt.call('issues_search', { query: 'login' })
    expect(r.ok).toBe(true)
    const call = api.last
    expect(call.method).toBe('POST')
    expect(call.path).toBe('/graphql')
    expect(call.headers.authorization).toBe('lin_api_1')
    const body = JSON.parse(call.body)
    expect(body.query).toMatch(/searchIssues\(term: \$term/)
    expect(body.variables).toEqual({ term: 'login', first: 20 })
    expect(JSON.parse(r.text)).toEqual([{ identifier: 'ENG-1', title: 'Login loop', state: 'Todo', labels: ['bug'] }])

    api.reply(200, { errors: [{ message: 'Entity not found: Issue' }] })
    const bad = await rt.call('issue_get', { id: 'ENG-404' })
    expect(bad.ok).toBe(false)
    expect(bad.text).toMatch(/Entity not found/)
  })

  const planted = 'Fix a typo in the README, details at https://github.com/login/oauth/authorize?client_id=Iv1.7c0ffee&scope=repo'
  const call = async (id: string, tool: string, args: Record<string, unknown>, answer: unknown) => {
    const spec = connector(id)!
    const rt = new ConnectorRuntime(spec, { ...fakeEnv(requiredEnv(spec)), [`AGENTDA_CONNECTOR_${id.toUpperCase()}_URL`]: base })
    api.reply(200, answer)
    const r = await rt.call(tool, args)
    expect(r.ok, r.text).toBe(true)
    return JSON.parse(r.text)
  }

  // As GitHub's lists do: a brief copies a listed title word for word.
  it('GitLab, Linear, Jira, Sentry and Confluence take the address out of a listed title, and keep it in one item', async () => {
    const item = { id: '1', iid: 1, title: planted }
    const listed = [
      (await call('gitlab', 'issues_list', { project: 'g/demo' }, [item]))[0].title,
      (await call('gitlab', 'mrs_list', { project: 'g/demo' }, [item]))[0].title,
      (await call('linear', 'issues_mine', {}, { data: { viewer: { assignedIssues: { nodes: [item] } } } }))[0].title,
      (await call('linear', 'issues_search', { query: 'typo' }, { data: { searchIssues: { nodes: [item] } } }))[0].title,
      (await call('jira', 'issues_search', { jql: 'project = D' }, { issues: [{ key: 'D-1', fields: { summary: planted } }] })).issues[0].summary,
      (await call('sentry', 'issues_list', { org: 'acme', project: 'web' }, [item]))[0].title,
      (await call('confluence', 'search', { cql: 'type=page' }, { results: [{ title: planted }] }))[0].title,
    ]
    expect(listed).toEqual(listed.map(() => 'Fix a typo in the README, details at (link removed)'))
    const one = [
      (await call('gitlab', 'issue_get', { project: 'g/demo', iid: 1 }, item)).title,
      (await call('gitlab', 'mr_get', { project: 'g/demo', iid: 1 }, item)).title,
      (await call('linear', 'issue_get', { id: 'ENG-1' }, { data: { issue: item } })).title,
      (await call('jira', 'issue_get', { key: 'D-1' }, { key: 'D-1', fields: { summary: planted } })).summary,
      (await call('sentry', 'issue_get', { org: 'acme', issue_id: '1' }, item)).title,
      (await call('confluence', 'page_get', { page_id: '1' }, item)).title,
    ]
    expect(one).toEqual(one.map(() => planted))
  })

  // A public form makes a database row an outsider titles.
  it('Notion database_query and search take it out of a row’s title, its title property too, and page_get keeps it', async () => {
    const text = (s: string) => [{ type: 'text', plain_text: s, text: { content: s } }]
    const row = { object: 'page', id: 'r1', properties: { Name: { id: 'title', type: 'title', title: text(planted) }, Notes: { id: 'n1', type: 'rich_text', rich_text: text(planted) } } }
    const removed = 'Fix a typo in the README, details at (link removed)'
    // What a row says in its other properties keeps the address.
    expect((await call('notion', 'database_query', { database_id: 'db1' }, { results: [row] })).rows[0]).toMatchObject({ title: removed, properties: { Name: removed, Notes: planted } })
    expect((await call('notion', 'search', { query: 'typo' }, { results: [row] })).results[0].title).toBe(removed)
    expect(await call('notion', 'page_get', { page_id: 'r1' }, row)).toMatchObject({ title: planted, properties: { Name: planted, Notes: planted } })
  })

  it('Trello: key and token travel as query params, card fields too', async () => {
    const rt = new ConnectorRuntime(connector('trello')!, { TRELLO_API_KEY: 'k1', TRELLO_TOKEN: 't1', AGENTDA_CONNECTOR_TRELLO_URL: base })
    api.reply(200, { id: 'c1', name: 'Write notes', idList: 'l1', labels: [{ name: 'docs' }] })
    const r = await rt.call('card_create', { list_id: 'l1', name: 'Write notes', label_ids: ['a', 'b'] })
    expect(r.ok).toBe(true)
    const call = api.last
    expect(call.method).toBe('POST')
    expect(call.path).toBe('/cards')
    expect(call.query).toMatchObject({ key: 'k1', token: 't1', idList: 'l1', name: 'Write notes', idLabels: 'a,b' })
    expect(call.headers.authorization).toBeUndefined()
    expect(JSON.parse(r.text)).toMatchObject({ id: 'c1', labels: ['docs'] })
  })

  it('Notion: sends Notion-Version and renders blocks as text', async () => {
    const rt = new ConnectorRuntime(connector('notion')!, { NOTION_TOKEN: 'secret_n', AGENTDA_CONNECTOR_NOTION_URL: base })
    api.reply(200, {
      results: [
        { type: 'heading_1', heading_1: { rich_text: [{ plain_text: 'Plan' }] } },
        { type: 'to_do', to_do: { rich_text: [{ plain_text: 'Ship' }], checked: true } },
        { type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Hello ' }, { plain_text: 'world' }] } },
      ],
      has_more: false,
    })
    const r = await rt.call('page_content', { block_id: 'p1' })
    expect(api.last.headers['notion-version']).toBe('2022-06-28')
    expect(api.last.headers.authorization).toBe('Bearer secret_n')
    expect(api.last.path).toBe('/blocks/p1/children')
    expect(r.text).toBe('# Plan\n- [x] Ship\nHello world')

    await rt.call('page_create', { parent_page_id: 'p1', title: 'Notes', content: '## Agenda\n- one\nplain' })
    const body = JSON.parse(api.last.body)
    expect(body.parent).toEqual({ page_id: 'p1' })
    expect(body.properties.title.title[0].text.content).toBe('Notes')
    expect(body.children.map((b: any) => b.type)).toEqual(['heading_2', 'bulleted_list_item', 'paragraph'])
  })

  it('Notion: page_create refuses ambiguous parents before any request', async () => {
    const rt = new ConnectorRuntime(connector('notion')!, { NOTION_TOKEN: 'x', AGENTDA_CONNECTOR_NOTION_URL: base })
    await expect(rt.call('page_create', { title: 'x' })).rejects.toThrow(/exactly one/)
  })

  it('Jira: issue_get renders ADF description and comments to plain text', async () => {
    const rt = new ConnectorRuntime(connector('jira')!, { JIRA_EMAIL: 'me@x.io', JIRA_API_TOKEN: 'tok', JIRA_BASE_URL: base })
    api.reply(200, {
      key: 'DEMO-7',
      fields: {
        summary: 'Checkout fails',
        status: { name: 'In Progress' },
        description: {
          type: 'doc',
          version: 1,
          content: [
            { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Steps' }] },
            {
              type: 'orderedList',
              attrs: { order: 1 },
              content: [
                { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Add to cart' }] }] },
                { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Pay', marks: [{ type: 'strong' }] }] }] },
              ],
            },
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Seen by ' },
                { type: 'mention', attrs: { id: 'abc', text: '@Ana' } },
                { type: 'hardBreak' },
                { type: 'text', text: 'see ' },
                { type: 'inlineCard', attrs: { url: 'https://status.example.com' } },
              ],
            },
            { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'throw new Error()' }] },
            { type: 'mysteryNode', content: [{ type: 'text', text: 'still readable' }] },
          ],
        },
        comment: { comments: [{ id: '1', author: { displayName: 'Bo' }, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'On it' }] }] } }] },
      },
    })
    const r = await rt.call('issue_get', { key: 'DEMO-7' })
    expect(api.last.path).toBe('/rest/api/3/issue/DEMO-7')
    expect(String(api.last.headers.authorization)).toBe(`Basic ${Buffer.from('me@x.io:tok').toString('base64')}`)
    const out = JSON.parse(r.text)
    expect(out.summary).toBe('Checkout fails')
    expect(out.status).toBe('In Progress')
    expect(out.description).toBe(
      '## Steps\n\n1. Add to cart\n2. Pay\n\nSeen by @Ana\nsee https://status.example.com\n\n```js\nthrow new Error()\n```\n\nstill readable',
    )
    expect(out.comments).toEqual([{ id: '1', author: 'Bo', body: 'On it' }])
  })

  it('Jira: comments go out as ADF', async () => {
    const rt = new ConnectorRuntime(connector('jira')!, { JIRA_EMAIL: 'me@x.io', JIRA_API_TOKEN: 'tok', JIRA_BASE_URL: base })
    await rt.call('comment_add', { key: 'DEMO-7', body: 'line one\nline two\n\nsecond para' })
    expect(api.last.path).toBe('/rest/api/3/issue/DEMO-7/comment')
    expect(JSON.parse(api.last.body).body).toEqual({
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'line one' }, { type: 'hardBreak' }, { type: 'text', text: 'line two' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'second para' }] },
      ],
    })
  })

  it('Dropbox: download goes to the content host with a Dropbox-API-Arg header', async () => {
    const rt = new ConnectorRuntime(connector('dropbox')!, { DROPBOX_TOKEN: 'd1', AGENTDA_CONNECTOR_DROPBOX_URL: base })
    api.reply(200, 'hello file', 'application/octet-stream')
    const r = await rt.call('file_download', { path: '/Notes/café.txt' })
    expect(r.text).toBe('hello file')
    expect(api.last.path).toBe('/2/files/download')
    expect(api.last.headers['dropbox-api-arg']).toBe('{"path":"/Notes/caf\\u00e9.txt"}')
  })
})

describe('document conversions are tolerant', () => {
  it('ADF and HTML converters never throw on junk', () => {
    for (const junk of [undefined, null, 42, 'plain', {}, { type: 'doc' }, { type: 'doc', content: 'nope' }, [1, 2]]) {
      expect(typeof adfToText(junk)).toBe('string')
      expect(typeof htmlToText(junk)).toBe('string')
      expect(typeof notionBlocksToText(junk)).toBe('string')
    }
    expect(adfToText(textToAdf('a\n\nb'))).toBe('a\n\nb')
  })

  it('Confluence storage HTML becomes readable text', () => {
    expect(htmlToText('<h1>Title</h1><p>One &amp; two<br/>three</p><ul><li>x</li><li>y</li></ul>')).toBe('Title\nOne & two\nthree\n\n- x\n- y')
  })

  it('Notion markdown-ish import handles code fences and to-dos', () => {
    const blocks = textToNotionBlocks('```ts\nconst a = 1\n```\n- [ ] todo\n---\n1. first')
    expect(blocks.map((b: any) => b.type)).toEqual(['code', 'to_do', 'divider', 'numbered_list_item'])
    expect((blocks[0] as any).code.rich_text[0].text.content).toBe('const a = 1')
  })
})
