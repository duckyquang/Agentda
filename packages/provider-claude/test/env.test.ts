import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter, claudeEnv } from '../src/index'

// SYNTHETIC: the CLI is a stand-in script that writes down the names in its
// environment, and every value below is made up. Nothing here shows that a
// real claude still logs in this way: that takes `pnpm canary`.

let dir: string
let bin: string
// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-claude-env-'))
  const script = join(dir, 'claude.mjs')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(dir, 'seen.json'))}, JSON.stringify({ names: Object.keys(process.env), timeout: process.env.MCP_TOOL_TIMEOUT }))
process.stdin.resume()
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', session_id: 'stand-in', result: 'ok', is_error: false })))
`,
  )
  bin = join(dir, 'claude')
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function turn() {
  // So a turn whose stand-in never ran can't pass on what the last one saw.
  rmSync(join(dir, 'seen.json'), { force: true })
  const events: any[] = []
  for await (const e of new ClaudeAdapter(bin).startTurn('hi')) events.push(e)
  const seen: { names: string[]; timeout?: string } = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'))
  return { events, seen }
}

const stub = (names: string[]) => names.forEach((k) => vi.stubEnv(k, `made-up-${k}`))

describe('what the claude CLI is handed', () => {
  it('its own login, the machine’s settings and the hook’s timeout, and none of the daemon’s other secrets', async () => {
    const kept = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'SSL_CERT_FILE']
    const gone = [
      'OPENAI_API_KEY', 'CODEX_API_KEY', 'GITHUB_TOKEN', 'NOTION_TOKEN', 'AGENTDA_IMAP_PASS', 'JIRA_EMAIL',
      'AWS_SECRET_ACCESS_KEY', 'AWS_BEARER_TOKEN_BEDROCK',
    ]
    stub([...kept, ...gone])
    // No cloud switch from the machine running the tests, and no timeout of its own.
    for (const k of Object.keys(process.env)) if (k.startsWith('CLAUDE_CODE_USE_')) vi.stubEnv(k, undefined)
    vi.stubEnv('MCP_TOOL_TIMEOUT', undefined)
    try {
      const { events, seen } = await turn()
      // Only names are compared, so a failure prints no value.
      expect(kept.filter((k) => !seen.names.includes(k))).toEqual([])
      expect(gone.filter((k) => seen.names.includes(k))).toEqual([])
      expect(seen.timeout).toBe('3600000')
      // The key it warns about is a key the CLI was handed.
      expect(events.some((e) => e.type === 'warning' && e.message.startsWith('ANTHROPIC_API_KEY is set'))).toBe(true)
      expect(events.some((e) => e.type === 'result')).toBe(true)
    } finally {
      vi.unstubAllEnvs()
    }
  }, 20_000)

  it('a cloud’s credentials once a CLAUDE_CODE_USE_ switch is on', async () => {
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1')
    stub(['AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'])
    try {
      const { seen } = await turn()
      expect(['AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'].filter((k) => !seen.names.includes(k))).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  }, 20_000)

  // Claude reads an empty switch as unset (code.claude.com/docs/en/env-vars).
  it('no cloud’s credentials while the switch is empty', () => {
    const env = { CLAUDE_CODE_USE_BEDROCK: '', AWS_SECRET_ACCESS_KEY: 'made-up', PATH: '/usr/bin' }
    expect(Object.keys(claudeEnv(env)).sort()).toEqual(['CLAUDE_CODE_USE_BEDROCK', 'MCP_TOOL_TIMEOUT', 'PATH'])
  })
})
