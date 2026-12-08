import { createHmac } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '@agentda/core'
import { afterAll, describe, expect, it } from 'vitest'

// A webhook and a directory watch, each starting a real turn on a real model.
// The webhook is signed the way GitHub signs, sent with a Host header a tunnel
// would use, and must be refused unsigned.
const live = process.env.AGENTDA_LIVE === '1' && spawnSync('claude', ['--version']).status === 0
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const MODEL = process.env.AGENTDA_LIVE_MODEL ?? 'haiku'

describe.runIf(live)('event triggers on a real model', () => {
  it('a signed webhook and a dropped file each start a turn; an unsigned webhook does not', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentda-trig-live-'))
    roots.push(root)
    const inbox = join(root, 'inbox')
    mkdirSync(inbox)
    mkdirSync(join(root, 'bots', 'ops', 'memory'), { recursive: true })
    writeFileSync(
      join(root, 'bots', 'ops', 'bot.toml'),
      [
        'id = "ops"',
        'provider = "claude"',
        `model = "${MODEL}"`,
        'agentda_tools = false',
        `scope = [${JSON.stringify(root)}]`,
        '[[triggers]]',
        'id = "github"',
        'prompt = "A GitHub event arrived. In one sentence, say what happened."',
        'min_interval_sec = 0',
        '[[triggers]]',
        'id = "drop"',
        'kind = "watch"',
        `path = ${JSON.stringify(inbox)}`,
        'prompt = "New files were dropped in your inbox. Name them in one sentence."',
        'debounce_ms = 300',
        'min_interval_sec = 0',
      ].join('\n'),
    )
    writeFileSync(join(root, 'bots', 'ops', 'prompt.md'), 'You are Ops. One sentence answers.')

    const child = spawn(process.execPath, [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, 'apps/daemon/src/index.ts')], {
      cwd: repoRoot,
      env: { ...process.env, AGENTDA_HOME: root, AGENTDA_BOTS: join(root, 'bots'), AGENTDA_API_PORT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (out += c))
    const db = () => openDb(join(root, 'agentda.db'))
    const turns = () => {
      const d = db()
      const n = (d.prepare("SELECT count(*) c FROM turn_ledger WHERE bot = 'ops'").get() as { c: number }).c
      d.close()
      return n
    }
    const waitTurns = async (n: number) => {
      const t = Date.now()
      while (turns() < n) {
        if (Date.now() - t > 180_000) throw new Error(`expected ${n} turns:\n${out}`)
        await new Promise((r) => setTimeout(r, 500))
      }
    }
    try {
      const t0 = Date.now()
      while (!/desktop UI at (\S+)/.test(out)) {
        if (Date.now() - t0 > 60_000) throw new Error(`daemon did not start:\n${out}`)
        await new Promise((r) => setTimeout(r, 200))
      }
      const url = /desktop UI at (\S+)/.exec(out)![1]
      const base = url.split('/?')[0]
      const auth = { authorization: `Bearer ${url.split('token=')[1]}` }
      const triggers = (await (await fetch(`${base}/api/triggers`, { headers: auth })).json()).triggers
      const gh = triggers.find((t: { id: string }) => t.id === 'github')
      expect(gh.url).toBe(`${base}/hooks/ops/github`)
      expect(triggers.find((t: { id: string }) => t.id === 'drop').watching).toBe(true)

      const body = JSON.stringify({ action: 'opened', issue: { number: 42, title: 'Checkout page crashes on Safari' } })
      expect((await fetch(gh.url, { method: 'POST', body })).status).toBe(401)
      const ok = await fetch(gh.url, {
        method: 'POST',
        body,
        headers: {
          'x-github-event': 'issues',
          'x-hub-signature-256': `sha256=${createHmac('sha256', gh.secret).update(body).digest('hex')}`,
          host: 'agentda.example.ngrok.app',
        },
      })
      expect(ok.status).toBe(202)
      await waitTurns(1)

      writeFileSync(join(inbox, 'invoice-0042.pdf'), 'fake')
      await waitTurns(2)
      // Let the replies land before shutting down.
      await new Promise((r) => setTimeout(r, 15_000))
      writeFileSync(join(repoRoot, 'docs', 'evidence', 'triggers-live.md'), `# Live triggers run (${new Date().toISOString()}, model: ${MODEL})\n\nTwo turns ran: one from a GitHub-signed webhook, one from a dropped file. The unsigned webhook got a 401.\n`)
    } finally {
      child.kill('SIGTERM')
    }
  }, 400_000)
})
