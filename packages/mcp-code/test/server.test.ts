import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CODE_OUTBOUND, CODE_READ_ONLY, CODE_TOOLS } from '../src/lib'

// C7: the real server, over real stdio, the way a provider's MCP client sees
// it. The classification is only worth something if it names tools that exist.
const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..')
let root: string
let client: Client

const text = (r: Awaited<ReturnType<Client['callTool']>>) =>
  (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('')

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agentda-code-server-')))
  client = new Client({ name: 'mcp-code-test', version: '0.0.0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'packages/mcp-code/src/index.ts')],
    env: { AGENTDA_CODE_ROOTS: root, PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? root },
    stderr: 'pipe',
  }))
}, 20_000)

afterAll(async () => {
  await client?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('C7: the MCP server over stdio', () => {
  it('lists exactly the expected tools, and the classification matches them', async () => {
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    expect(names).toEqual([...CODE_TOOLS].sort())
    expect(names).toHaveLength(21)
    for (const n of [...CODE_READ_ONLY, ...CODE_OUTBOUND]) expect(names).toContain(n)
    // Nothing is both read-only and outbound.
    expect(CODE_READ_ONLY.filter((n) => CODE_OUTBOUND.includes(n))).toEqual([])
  }, 20_000)

  it('does a read → edit → undo round trip, and reports misuse as an error result', async () => {
    writeFileSync(join(root, 'hello.txt'), 'hello world\n')

    const refused = await client.callTool({ name: 'edit', arguments: { path: 'hello.txt', old_string: 'world', new_string: 'there' } })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/read .* first/)

    const read = await client.callTool({ name: 'read', arguments: { path: 'hello.txt' } })
    expect(text(read)).toBe('     1\thello world')

    const edited = await client.callTool({ name: 'edit', arguments: { path: 'hello.txt', old_string: 'world', new_string: 'there' } })
    expect(edited.isError).toBeFalsy()
    expect(readFileSync(join(root, 'hello.txt'), 'utf8')).toBe('hello there\n')

    const cps = await client.callTool({ name: 'checkpoints', arguments: {} })
    expect(text(cps)).toMatch(/cp-0001 .* edit /)

    const undone = await client.callTool({ name: 'undo', arguments: {} })
    expect(text(undone)).toMatch(/restored/)
    expect(readFileSync(join(root, 'hello.txt'), 'utf8')).toBe('hello world\n')

    // Out of scope is an error result, and the server is still alive after it.
    const outside = await client.callTool({ name: 'read', arguments: { path: '/etc/passwd' } })
    expect(outside.isError).toBe(true)
    expect(text(await client.callTool({ name: 'ls', arguments: {} }))).toContain('hello.txt')
  }, 20_000)
})
