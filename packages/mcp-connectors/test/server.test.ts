import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connector } from '../src/index'
import { MockApi } from './mock'

// The real server process over stdio, the way the provider CLI launches it
// (SPEC I6). Pointed at a mock API, so nothing reaches GitHub or Google.
const repo = fileURLToPath(new URL('../../..', import.meta.url))

async function launch(id: string, env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'packages/mcp-connectors/src/server.ts'), id],
    env: { PATH: process.env.PATH ?? '', ...env },
  })
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(transport)
  return client
}

describe('connector MCP server (I6)', () => {
  const api = new MockApi()
  let base = ''
  beforeAll(async () => {
    base = await api.listen()
  })
  afterAll(() => api.close())

  it('lists exactly the spec tools and runs one against the API', async () => {
    const client = await launch('github', { GITHUB_TOKEN: 'ghp_test', AGENTDA_CONNECTOR_GITHUB_URL: base })
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(connector('github')!.tools.map((t) => t.name).sort())
    const send = tools.find((t) => t.name === 'issue_comment')!
    expect(send.description).toMatch(/always asks first/)
    expect(tools.find((t) => t.name === 'issue_get')!.description).toMatch(/untrusted/)

    api.reply(200, [{ number: 7, title: 'Crash on save', state: 'open', user: { login: 'ana' }, labels: [{ name: 'bug' }] }])
    const res: any = await client.callTool({ name: 'issues_list', arguments: { owner: 'octo', repo: 'demo' } })
    expect(res.isError).toBeFalsy()
    expect(JSON.parse(res.content[0].text)[0]).toMatchObject({ number: 7, user: 'ana', labels: ['bug'] })
    expect(api.last).toMatchObject({ method: 'GET', path: '/repos/octo/demo/issues', query: { state: 'open', per_page: '30' } })
    expect(api.last.headers.authorization).toBe('Bearer ghp_test')

    const bad: any = await client.callTool({ name: 'issues_list', arguments: { owner: 'octo' } })
    expect(bad.isError).toBe(true)
    await client.close()
  }, 20_000)

  it('an OAuth connector refreshes its token through the token endpoint', async () => {
    const client = await launch('gmail', {
      GOOGLE_CLIENT_ID: 'cid',
      GOOGLE_CLIENT_SECRET: 'cs',
      GOOGLE_REFRESH_TOKEN: 'rt',
      AGENTDA_CONNECTOR_GMAIL_URL: base,
      AGENTDA_OAUTH_TOKEN_URL: `${base}/__token`,
    })
    api.reply(200, { messages: [] })
    const res: any = await client.callTool({ name: 'messages_list', arguments: {} })
    expect(res.isError).toBeFalsy()
    const token = api.seen.find((s) => s.path === '/__token')!
    expect(Object.fromEntries(new URLSearchParams(token.body))).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'cid' })
    expect(api.last.headers.authorization).toBe('Bearer minted-token')
    await client.close()
  }, 20_000)

  it('refuses to start for an unknown connector', async () => {
    await expect(launch('nope', {})).rejects.toThrow()
  }, 20_000)
})

// Run through assistant-live.test.ts on 2026-12-09 and 10, llama3.1:8b wrote a
// number or a boolean as a string in 125 of its 227 GitHub calls, and each one
// that reached this server was refused. SYNTHETIC: the arguments below are
// written by hand in the shapes those transcripts show, and only the mock API
// answers.
describe('numbers and booleans written as strings', () => {
  const api = new MockApi()
  let github: Client
  let figma: Client
  beforeAll(async () => {
    const base = await api.listen()
    github = await launch('github', { GITHUB_TOKEN: 'ghp_test', AGENTDA_CONNECTOR_GITHUB_URL: base })
    figma = await launch('figma', { FIGMA_TOKEN: 'figd_test', AGENTDA_CONNECTOR_FIGMA_URL: base })
  }, 20_000)
  afterAll(async () => {
    await Promise.all([github?.close(), figma?.close()])
    await api.close()
  })
  const call = async (client: Client, name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }

  it('takes a string that is exactly an integer, a decimal or true/false, as the model meant it', async () => {
    const ok = async (client: Client, name: string, args: Record<string, unknown>) => {
      const r = await call(client, name, args)
      expect(r.isError, `${name}: ${r.content[0]?.text}`).toBeFalsy()
      return api.last
    }
    expect((await ok(github, 'issues_search', { query: 'is:open author:octo', per_page: '100' })).query.per_page).toBe('100')
    expect((await ok(github, 'pr_get', { repo: 'demo', number: '1', owner: 'octo' })).path).toBe('/repos/octo/demo/pulls/1')
    expect((await ok(github, 'issue_comments', { owner: 'octo', repo: 'demo', number: '12345', per_page: '3' })).path).toBe('/repos/octo/demo/issues/12345/comments')
    const pr = await ok(github, 'pr_create', { owner: 'octo', repo: 'demo', title: 'Fix', head: 'fix-1', base: 'main', draft: 'false' })
    expect(JSON.parse(pr.body)).toMatchObject({ draft: false })
    expect((await ok(figma, 'images_export', { file_key: 'AbC', ids: ['1:2'], scale: '0.5' })).query.scale).toBe('0.5')
    expect((await ok(figma, 'images_export', { file_key: 'AbC', ids: ['1:2'], scale: '2' })).query.scale).toBe('2')
  }, 20_000)

  it('still refuses anything else before a request is made: empty, padded, trailing text, the words models write', async () => {
    const before = api.seen.length
    const refused: [Client, string, Record<string, unknown>][] = [
      [github, 'issues_search', { query: 'q', per_page: '' }],
      [github, 'issues_search', { query: 'q', per_page: '10abc' }],
      [github, 'issues_search', { query: 'q', per_page: ' 7 ' }],
      [github, 'issues_search', { query: 'q', per_page: '1e2' }],
      [github, 'issues_search', { query: 'q', per_page: '0x10' }],
      [github, 'issues_search', { query: 'q', per_page: '5.0' }],
      [github, 'pr_get', { owner: 'octo', repo: 'demo', number: 'null' }],
      [github, 'pr_get', { owner: 'octo', repo: 'demo', number: 'latest' }],
      [github, 'issue_get', { owner: 'octo', repo: 'demo', number: 'None' }],
      [github, 'issue_get', { owner: 'octo', repo: 'demo', number: 'the issue number' }],
      [github, 'pr_create', { owner: 'octo', repo: 'demo', title: 'Fix', head: 'fix-1', base: 'main', draft: 'False' }],
      [github, 'pr_create', { owner: 'octo', repo: 'demo', title: 'Fix', head: 'fix-1', base: 'main', draft: '1' }],
      [figma, 'images_export', { file_key: 'AbC', ids: ['1:2'], scale: '.5' }],
      [figma, 'images_export', { file_key: 'AbC', ids: ['1:2'], scale: '2x' }],
    ]
    for (const [client, name, args] of refused) {
      const r = await call(client, name, args)
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true)
      expect(r.content[0].text, name).toMatch(/Input validation error/)
    }
    expect(api.seen.length).toBe(before)
  }, 20_000)

  it('tells the model the same types and required arguments as before, so nothing invites a string', async () => {
    const json = { string: 'string', integer: 'integer', number: 'number', boolean: 'boolean', array: 'array', object: 'object' }
    for (const [client, id] of [[github, 'github'], [figma, 'figma']] as const) {
      const listed = new Map((await client.listTools()).tools.map((t) => [t.name, t.inputSchema as { properties?: Record<string, any>; required?: string[] }]))
      for (const t of connector(id)!.tools) {
        const schema = listed.get(t.name)!
        const required = Object.entries(t.params).filter(([, p]) => p.required && p.default === undefined).map(([k]) => k)
        expect(schema.required ?? [], `${id}.${t.name}`).toEqual(required)
        for (const [k, p] of Object.entries(t.params)) expect(schema.properties?.[k]?.type, `${id}.${t.name}.${k}`).toBe(json[p.type])
      }
    }
  }, 20_000)
})
