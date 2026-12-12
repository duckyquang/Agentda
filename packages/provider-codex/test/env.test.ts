import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../src/index'

// SYNTHETIC: the CLI is a stand-in script that writes down the names in its
// environment and where it ran, and every value below is made up. Nothing
// here shows that a real codex still logs in this way: that takes
// `pnpm canary`.

let dir: string
let bin: string
// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-codex-env-'))
  mkdirSync(join(dir, 'work'))
  const script = join(dir, 'codex.mjs')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(dir, 'seen.json'))}, JSON.stringify({ names: Object.keys(process.env), cwd: process.cwd() }))
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'stand-in' }))
console.log(JSON.stringify({ type: 'turn.completed' }))
`,
  )
  bin = join(dir, 'codex')
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 })
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('what the codex CLI is handed', () => {
  it('its own login and the machine’s settings, and none of the daemon’s other secrets, in the turn’s folder', async () => {
    const kept = ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_HOME', 'SSL_CERT_FILE', 'HTTPS_PROXY']
    const gone = [
      'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_TOKEN', 'AGENTDA_SMTP_PASS', 'GOOGLE_CLIENT_ID',
      'TWILIO_ACCOUNT_SID', 'AWS_BEARER_TOKEN_BEDROCK',
    ]
    for (const k of [...kept, ...gone]) vi.stubEnv(k, `made-up-${k}`)
    const work = join(dir, 'work')
    try {
      const events: any[] = []
      for await (const e of new CodexAdapter(bin).startTurn('hi', { cwd: work })) events.push(e)
      const seen: { names: string[]; cwd: string } = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'))
      // Only names are compared, so a failure prints no value.
      expect(kept.filter((k) => !seen.names.includes(k))).toEqual([])
      expect(gone.filter((k) => seen.names.includes(k))).toEqual([])
      // macOS reports the temp folder under /private.
      expect(seen.cwd).toBe(realpathSync(work))
      expect(events.some((e) => e.type === 'warning' && e.message.startsWith('CODEX_API_KEY is set'))).toBe(true)
      expect(events.find((e) => e.type === 'result')?.sessionId).toBe('stand-in')
    } finally {
      vi.unstubAllEnvs()
    }
  }, 20_000)
})
