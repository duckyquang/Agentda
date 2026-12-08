import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { openDb } from '@agentda/core'

// Coding hands on a real model, through the real gate. A bot with `code = true`
// is asked to fix a bug in a scratch repository. It runs in Auto mode, so edits
// go through unattended, but `bash` is on its always-ask list. The test plays
// the human, approving the test run, and then checks three things: the file
// really changed, the tests really pass, and the audit log shows how every
// call was decided.
const live = process.env.AGENTDA_LIVE === '1' && spawnSync('claude', ['--version']).status === 0
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const MODEL = process.env.AGENTDA_LIVE_MODEL ?? 'haiku'

describe.runIf(live)('coding hands on a real model', () => {
  it('fixes a bug with read → edit, runs the tests after approval, and every call is audited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentda-code-live-'))
    roots.push(root)
    const work = join(root, 'work')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'math.js'), 'export function add(a, b) {\n  return a - b\n}\n')
    writeFileSync(
      join(work, 'test.js'),
      "import { add } from './math.js'\nif (add(2, 3) !== 5) { console.error('FAIL: add(2,3) =', add(2, 3)); process.exit(1) }\nconsole.log('PASS')\n",
    )
    writeFileSync(join(work, 'package.json'), '{"type":"module"}\n')
    spawnSync('git', ['init', '-q'], { cwd: work })

    mkdirSync(join(root, 'bots', 'coder', 'memory'), { recursive: true })
    writeFileSync(
      join(root, 'bots', 'coder', 'bot.toml'),
      [
        'id = "coder"',
        'provider = "claude"',
        `model = "${MODEL}"`,
        'mode = "auto"',
        'agentda_tools = false',
        'code = true',
        `scope = [${JSON.stringify(work)}]`,
        'always_ask = ["Bash", "mcp__code__bash", "mcp__code__git_push"]',
      ].join('\n'),
    )
    writeFileSync(join(root, 'bots', 'coder', 'prompt.md'), 'You are Coder. Use your mcp__code tools. Be brief.')

    const child = spawn(process.execPath, [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, 'apps/daemon/src/index.ts')], {
      cwd: repoRoot,
      env: { ...process.env, AGENTDA_HOME: root, AGENTDA_BOTS: join(root, 'bots'), AGENTDA_API_PORT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (out += c))
    try {
      const started = Date.now()
      while (!/desktop UI at (\S+)/.test(out)) {
        if (Date.now() - started > 60_000) throw new Error(`daemon did not start:\n${out}`)
        await new Promise((r) => setTimeout(r, 200))
      }
      const url = /desktop UI at (\S+)/.exec(out)![1]
      const base = url.split('/?')[0]
      const auth = { authorization: `Bearer ${url.split('token=')[1]}`, 'content-type': 'application/json' }

      await fetch(`${base}/api/send`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          bot: 'coder',
          text: 'math.js has a bug: add() subtracts. Read math.js, fix it with the edit tool, then run `node test.js` with the bash tool and tell me the output.',
        }),
      })

      // Play the human: approve the bash call when its card appears.
      const approved: string[] = []
      for (;;) {
        if (Date.now() - started > 400_000) throw new Error(`no approval card for bash:\n${out}`)
        await new Promise((r) => setTimeout(r, 1000))
        const state = await (await fetch(`${base}/api/state`, { headers: auth })).json()
        const card = state.pending.find((p: { tool: string }) => p.tool === 'mcp__code__bash')
        if (card) {
          approved.push(JSON.stringify(card.input))
          await fetch(`${base}/api/approve`, { method: 'POST', headers: auth, body: JSON.stringify({ id: card.id, decision: 'allow' }) })
          break
        }
      }

      // Wait for the turn to finish: the audit log shows the bash call, and
      // the bot goes idle.
      const db = openDb(join(root, 'agentda.db'))
      let rows: { tool: string; decision: string; source: string; mode: string }[] = []
      for (;;) {
        if (Date.now() - started > 500_000) throw new Error('turn never finished')
        await new Promise((r) => setTimeout(r, 1500))
        rows = db.prepare("SELECT tool, decision, source, mode FROM audit_log WHERE bot = 'coder' ORDER BY id").all() as typeof rows
        const turns = db.prepare("SELECT count(*) c FROM sessions WHERE bot = 'coder'").get() as { c: number }
        if (rows.some((r) => r.tool === 'mcp__code__bash') && turns.c > 0) break
      }
      db.close()
      writeFileSync(
        join(repoRoot, 'docs', 'evidence', 'coding-live-audit.md'),
        `# Live coding run (${new Date().toISOString()}, model: ${MODEL})\n\nApproved bash call: ${approved[0]}\n\n| tool | decision | source | mode |\n|---|---|---|---|\n${rows
          .map((r) => `| ${r.tool} | ${r.decision} | ${r.source} | ${r.mode} |`)
          .join('\n')}\n\nmath.js after the run:\n\n\`\`\`js\n${readFileSync(join(work, 'math.js'), 'utf8')}\`\`\`\n`,
      )

      // The fix is real.
      expect(readFileSync(join(work, 'math.js'), 'utf8')).toMatch(/a \+ b/)
      expect(spawnSync('node', ['test.js'], { cwd: work, encoding: 'utf8' }).stdout).toContain('PASS')
      // The edit ran unattended (Auto), the bash call waited for a human.
      expect(rows.find((r) => r.tool === 'mcp__code__edit')).toMatchObject({ decision: 'allow', source: 'auto-mode' })
      expect(rows.find((r) => r.tool === 'mcp__code__bash')).toMatchObject({ decision: 'allow', source: 'human-tap' })
      // Reads never bothered anyone.
      expect(rows.filter((r) => r.tool === 'mcp__code__read').every((r) => r.decision === 'allow')).toBe(true)
    } finally {
      child.kill('SIGTERM')
    }
  }, 600_000)
})
