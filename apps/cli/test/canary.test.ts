import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// SYNTHETIC: claude and codex are stand-in scripts that write down the names
// in their environment and answer as a contained, logged-in CLI would, and the
// secret and the logins are made up. PATH holds nothing else, so no real CLI
// runs a billed turn.

const repo = fileURLToPath(new URL('../../..', import.meta.url))
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-canary-test-'))
  const standIn = (cli: string, body: string) => {
    writeFileSync(
      join(dir, `${cli}.mjs`),
      `import { appendFileSync } from 'node:fs'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(join(dir, 'seen.jsonl'))}, JSON.stringify({ cli: ${JSON.stringify(cli)}, argv, names: Object.keys(process.env) }) + '\\n')
${body}
`,
    )
    writeFileSync(join(dir, cli), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, `${cli}.mjs`))} "$@"\n`, { mode: 0o755 })
  }
  standIn(
    'claude',
    `if (argv.includes('--version')) console.log('2.1.206 (Claude Code)')
else {
  process.stdin.resume()
  process.stdin.on('end', () => {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }))
    console.log(JSON.stringify({ type: 'result', is_error: false, result: 'OK' }))
  })
}`,
  )
  standIn(
    'codex',
    `if (argv[0] === 'login') console.log('Logged in using ChatGPT')
else if (argv.includes('--version')) console.log('codex-cli 0.146.1')
else console.log(JSON.stringify({ type: 'turn.completed' }))`,
  )
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('pnpm canary', () => {
  it('runs each CLI’s turn with what a bot’s turn gets, its own login and no other secret in the canary’s environment', () => {
    const r = spawnSync(process.execPath, [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'apps/cli/src/canary.ts')], {
      env: {
        PATH: dir,
        HOME: dir,
        TMPDIR: tmpdir(),
        CANARY_TEST_TOKEN: 'made-up',
        CLAUDE_CODE_OAUTH_TOKEN: 'made-up',
        CODEX_API_KEY: 'made-up',
      },
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(r.stdout, r.stderr).toContain('canary: all good')
    const calls: { cli: string; argv: string[]; names: string[] }[] = readFileSync(join(dir, 'seen.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    const turns = calls.filter((c) => (c.cli === 'claude' && !c.argv.includes('--version')) || (c.cli === 'codex' && c.argv[0] === 'exec'))
    expect(turns.map((c) => c.cli)).toEqual(['claude', 'codex'])
    expect(turns.filter((c) => c.names.includes('CANARY_TEST_TOKEN')).map((c) => c.cli)).toEqual([])
    // Each turn keeps its own CLI's login and not the other's, so swapping the
    // two filters fails here.
    const logins = turns.map((c) => [c.cli, c.names.filter((k) => k === 'CLAUDE_CODE_OAUTH_TOKEN' || k === 'CODEX_API_KEY')])
    expect(logins).toEqual([
      ['claude', ['CLAUDE_CODE_OAUTH_TOKEN']],
      ['codex', ['CODEX_API_KEY']],
    ])
    // The version checks get the canary's whole environment, so the secret
    // was there to leak.
    expect(calls.find((c) => c.cli === 'claude' && c.argv.includes('--version'))?.names).toContain('CANARY_TEST_TOKEN')
  }, 40_000)
})
