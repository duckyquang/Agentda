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
})

describe('which cloud’s credentials claude keeps', () => {
  // A name or more under each prefix a switch keeps, so dropping any one fails
  // here, and some of the daemon's own. Its Google connector's
  // GOOGLE_OAUTH_CREDENTIALS fails a Google switch that keeps all of GOOGLE_*.
  const clouds = {
    aws: ['AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'],
    google: ['GOOGLE_APPLICATION_CREDENTIALS'],
    azure: ['AZURE_CLIENT_SECRET', 'MSI_SECRET'],
  }
  const daemon = ['OPENAI_API_KEY', 'NOTION_TOKEN', 'GITHUB_TOKEN', 'AGENTDA_IMAP_PASS', 'JIRA_EMAIL', 'GOOGLE_OAUTH_CREDENTIALS']
  const secrets = Object.fromEntries([...Object.values(clouds).flat(), ...daemon].map((k) => [k, `made-up-${k}`]))
  // Only names are compared, so a failure prints no value.
  const kept = (name: string, value: string) => Object.keys(claudeEnv({ ...secrets, [name]: value, PATH: '/usr/bin' })).sort()
  const only = (name: string, cloud: string[] = []) => [name, 'MCP_TOOL_TIMEOUT', 'PATH', ...cloud].sort()

  const switches: [string, string[]][] = [
    ['CLAUDE_CODE_USE_BEDROCK', clouds.aws],
    ['CLAUDE_CODE_USE_MANTLE', clouds.aws],
    ['CLAUDE_CODE_USE_ANTHROPIC_AWS', clouds.aws],
    ['CLAUDE_CODE_USE_VERTEX', clouds.google],
    ['CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', clouds.google],
    ['CLAUDE_CODE_USE_FOUNDRY', clouds.azure],
  ]
  for (const [name, cloud] of switches) {
    it(`${name}=1 keeps its own cloud’s and no other’s`, () => {
      expect(kept(name, '1')).toEqual(only(name, cloud))
    })
  }

  // Claude reads a switch as on for 1, true, yes or on, in any case, and as off
  // for anything else (code.claude.com/docs/en/env-vars, and 2.1.337's parse).
  for (const value of ['true', ' Yes ', 'ON']) {
    it(`a switch set to ${JSON.stringify(value)} is on`, () => {
      expect(kept('CLAUDE_CODE_USE_BEDROCK', value)).toEqual(only('CLAUDE_CODE_USE_BEDROCK', clouds.aws))
    })
  }
  for (const value of ['0', 'false', ' OFF ', '', 'enabled']) {
    it(`a switch set to ${JSON.stringify(value)} keeps no cloud’s`, () => {
      expect(kept('CLAUDE_CODE_USE_BEDROCK', value)).toEqual(only('CLAUDE_CODE_USE_BEDROCK'))
    })
  }
  it('CLAUDE_CODE_USE_POWERSHELL_TOOL=1 keeps no cloud’s: it picks a shell, not a cloud', () => {
    expect(kept('CLAUDE_CODE_USE_POWERSHELL_TOOL', '1')).toEqual(only('CLAUDE_CODE_USE_POWERSHELL_TOOL'))
  })
})
