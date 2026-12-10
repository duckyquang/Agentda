import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// SYNTHETIC: the notes are made up. The server is the real one, started over
// stdio on a bot folder in a temp directory.

const repo = fileURLToPath(new URL('../../..', import.meta.url))
let dir: string
let client: Client

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-memory-'))
  client = new Client({ name: 'memory-test', version: '0' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'packages/mcp-agentda/src/index.ts')],
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: tmpdir(), AGENTDA_BOT_DIR: dir },
      stderr: 'ignore',
    }),
  )
}, 60_000)
afterAll(async () => {
  await client?.close()
  rmSync(dir, { recursive: true, force: true })
})

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args })
  return (r.content as { text: string }[])[0].text
}

describe('the memory tools', () => {
  it('tell the model a write replaces the whole file and to read that file first, because a second write does drop the first', async () => {
    const { tools } = await client.listTools()
    const write = tools.find((t) => t.name === 'memory_write')?.description
    expect(write).toMatch(/replacing all of it/)
    expect(write).toMatch(/read it first with memory_read and its name/)
    await call('memory_write', { file: 'people.md', content: 'Manager: Lena Park' })
    await call('memory_write', { file: 'people.md', content: 'Dentist: Dr. Okafor' })
    expect(readFileSync(join(dir, 'memory', 'people.md'), 'utf8')).toBe('Dentist: Dr. Okafor')
  })

  it('read one file back exactly as it is, so writing it back with a line added copies no heading into it', async () => {
    writeFileSync(join(dir, 'memory', 'contacts.md'), 'Manager: Lena Park\n')
    expect(await call('memory_read', { file: 'contacts.md' })).toBe('Manager: Lena Park\n')
    expect(await call('memory_read', { file: 'contacts' })).toBe('Manager: Lena Park\n')
    expect(await call('memory_read', { file: 'dentist.md' })).toBe('dentist.md does not exist yet')
    // Read whole, each file still comes under its name.
    expect(await call('memory_read', {})).toContain('## contacts.md\nManager: Lena Park\n')
  })

  it('refuse a file name that reaches out of the memory folder, for a read as for a write', async () => {
    writeFileSync(join(dir, 'outside.md'), 'not a note')
    expect(await call('memory_read', { file: '../outside.md' })).toBe('invalid memory file name: ../outside.md')
    expect(await call('memory_write', { file: '../outside.md', content: 'overwritten' })).toBe('invalid memory file name: ../outside.md')
    expect(readFileSync(join(dir, 'outside.md'), 'utf8')).toBe('not a note')
  })
})
