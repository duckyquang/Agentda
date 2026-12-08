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
