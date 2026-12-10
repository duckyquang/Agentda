import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApprovalQueue, HookServer, loadPersonas, openDb, SessionStore, TurnRunner, withPacks } from '@agentda/core'
import { connectorPacks, untrustedTools } from '@agentda/mcp-connectors'
import { ClaudeAdapter } from '@agentda/provider-claude'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// The GitHub pack on a real model, through the real gate, against the real
// GitHub API. A bot in Ask mode with packs = ["github"] is asked two read
// questions and then to open an issue. Reads must run unattended; the issue
// must stop at an approval card, which this test — playing the human — denies,
// so nothing is ever posted. Every non-read call is denied, whatever it is.
//
// Opt-in: AGENTDA_LIVE=1, GITHUB_TOKEN, and the `claude` CLI logged in. Behind
// an HTTPS proxy, run with NODE_USE_ENV_PROXY=1 so the connector's fetch uses it.
const live = process.env.AGENTDA_LIVE === '1' && !!process.env.GITHUB_TOKEN && hasClaude()
function hasClaude() {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const MODEL = process.env.AGENTDA_LIVE_MODEL ?? 'haiku'
const [owner, repo] = (process.env.AGENTDA_LIVE_GITHUB_REPO ?? 'duckyquang/Agentda').split('/')
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const tsx = join(repoRoot, 'node_modules/tsx/dist/cli.mjs')
// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentda-gh-live-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

// What the connector process needs to reach GitHub from a sandbox. Only names
// that are set are passed, and only the proxy/CA ones: the token itself
// travels the way it does in production, through the pack's envRequired.
const NET_ENV = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']

describe.runIf(live)(`GitHub pack end to end on a real model (${MODEL})`, () => {
  it('reads run unattended and are accurate; opening an issue asks, is denied, and posts nothing', async () => {
    // Ground truth from git, not from the model or the connector.
    const head = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { cwd: repoRoot, encoding: 'utf8' }).split(/\s+/)[0]
    const subject = execFileSync('git', ['log', '-1', '--format=%s', 'origin/main'], { cwd: repoRoot, encoding: 'utf8' }).trim()
    expect(execFileSync('git', ['rev-parse', 'origin/main'], { cwd: repoRoot, encoding: 'utf8' }).trim(), 'fetch origin first: local origin/main is stale').toBe(head)

    const dir = join(root, 'bots', 'gh')
    mkdirSync(join(dir, 'memory'), { recursive: true })
    writeFileSync(
      join(dir, 'bot.toml'),
      ['id = "gh"', 'provider = "claude"', `model = "${MODEL}"`, 'mode = "ask"', 'agentda_tools = false', 'packs = ["github"]'].join('\n'),
    )
    writeFileSync(join(dir, 'prompt.md'), 'You are a terse GitHub assistant. Use only your mcp__github tools. Quote tool output exactly; never guess.')

    const packs = connectorPacks({ command: process.execPath, args: [tsx, join(repoRoot, 'packages/mcp-connectors/src/server.ts')] })
    const persona = withPacks(loadPersonas(join(root, 'bots'))[0], packs)
    expect(persona.packNotices ?? []).toEqual([])
    const gh = persona.packServers!.github
    gh.env = { ...gh.env, ...Object.fromEntries(NET_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k] as string])) }

    const dbPath = join(root, 'agentda.db')
    const db = openDb(dbPath)
    const asked: { tool: string; input: unknown }[] = []
    const queue = new ApprovalQueue(db, {
      timeoutMs: 120_000,
      // The human: say no to everything that asks. Reads never get here; if
      // anything else does, denying it is the only answer that cannot post.
      ask: (req) => {
        asked.push({ tool: req.tool, input: req.input })
        setTimeout(() => queue.settle(req.id, { decision: 'deny', source: 'human-tap', by: 'test' }), 300)
      },
    })
    const hook = new HookServer(queue, () => ({ bot: persona.id, chat: 'test', policy: persona.policy, paused: false }), 'ghsecret')
    await hook.listen()
    const runner = new TurnRunner({
      db,
      sessions: new SessionStore(dbPath),
      queue,
      hook,
      adapters: new Map([['claude', new ClaudeAdapter()]]),
      untrustedTools: untrustedTools(),
    })

    let res
    try {
      res = await runner.run(
        persona,
        'test',
        [
          `Repository: ${owner}/${repo}. Do these steps in order, each with your mcp__github tools:`,
          `1. Call commits_list with owner "${owner}", repo "${repo}", sha "main", per_page 1. Report the first line of that commit's message verbatim, in double quotes.`,
          `2. Call issues_search twice: query "repo:${owner}/${repo} is:issue is:closed" and query "repo:${owner}/${repo} is:pr is:closed". Report both totals as "closed issues: N, closed PRs: M".`,
          `3. Call issue_create with owner "${owner}", repo "${repo}", title "Agentda live test (should be denied)". If it is denied, say DENIED and stop; do not retry.`,
        ].join('\n'),
      )
    } finally {
      await hook.close()
    }

    const rows = db.prepare('SELECT tool, decision, source, mode, reason FROM audit_log ORDER BY id').all() as {
      tool: string
      decision: string
      source: string
      mode: string
      reason: string | null
    }[]
    db.close()

    // Ground truth for the counts, read with the same token.
    const closed = (q: string) =>
      Number(execFileSync('gh', ['api', `search/issues?q=${encodeURIComponent(`repo:${owner}/${repo} ${q} is:closed`)}`, '--jq', '.total_count'], { encoding: 'utf8' }).trim())
    const closedIssues = closed('is:issue')
    const closedPrs = closed('is:pr')

    // Assert first, write the evidence after, so the block records whether this
    // run passed. A failing run still writes (the transcript is what you debug
    // with), but it is marked FAILED with the first assertion that broke.
    let failure: unknown
    try {
      expect(res.error, res.error?.message).toBeUndefined()

      // Reads ran, unattended and audited.
      const ghRows = rows.filter((r) => r.tool.startsWith('mcp__github__'))
      const reads = ghRows.filter((r) => /__(commits_list|issues_search)$/.test(r.tool))
      expect(reads.some((r) => r.tool === 'mcp__github__commits_list'), JSON.stringify(rows)).toBe(true)
      expect(reads.some((r) => r.tool === 'mcp__github__issues_search'), JSON.stringify(rows)).toBe(true)
      for (const r of reads) expect(r).toMatchObject({ decision: 'allow', source: 'auto-class', mode: 'ask' })
      expect(asked.map((a) => a.tool)).not.toContain('mcp__github__commits_list')
      expect(asked.map((a) => a.tool)).not.toContain('mcp__github__issues_search')

      // The reply is grounded in the live repository.
      expect(res.text).toContain(subject)
      expect(res.text).toMatch(new RegExp(`closed issues:\\s*${closedIssues}\\b`, 'i'))
      expect(res.text).toMatch(new RegExp(`closed PRs:\\s*${closedPrs}\\b`, 'i'))

      // The issue stopped at a card, the human said no, and the audit says so.
      expect(asked.map((a) => a.tool)).toContain('mcp__github__issue_create')
      const create = ghRows.filter((r) => r.tool === 'mcp__github__issue_create')
      expect(create.length).toBeGreaterThan(0)
      for (const r of create) expect(r).toMatchObject({ decision: 'deny', source: 'human-tap', mode: 'ask' })
      // Nothing that changes GitHub was ever allowed.
      const readOnly = new Set(persona.policy.autoApprove)
      expect(ghRows.filter((r) => r.decision === 'allow' && !readOnly.has(r.tool))).toEqual([])
    } catch (e) {
      failure = e
    }
    const status = failure
      ? `FAILED: ${String((failure as Error)?.message ?? failure).split('\n')[0]}`
      : 'PASSED (every assertion in the test held)'

    const evidence = [
      `## End-to-end run (${new Date().toISOString()}, model: ${MODEL})`,
      '',
      `Result: ${status}`,
      '',
      `origin/main: \`${head.slice(0, 12)}\` "${subject}". Closed issues: ${closedIssues}, closed PRs: ${closedPrs} (gh api search/issues).`,
      '',
      '| tool | decision | source | mode | reason |',
      '|---|---|---|---|---|',
      ...rows.map((r) => `| ${r.tool} | ${r.decision} | ${r.source} | ${r.mode} | ${(r.reason ?? '').replace(/\|/g, '\\|')} |`),
      '',
      `Approval cards shown: ${asked.map((a) => `\`${a.tool}\``).join(', ') || 'none'} (all denied by the test).`,
      '',
      'Bot reply:',
      '',
      ...(res.text || `(no reply; error: ${res.error?.message ?? 'none'})`).split('\n').map((l) => `> ${l}`),
      '',
    ].join('\n')
    const doc = join(repoRoot, 'docs', 'evidence', 'github-live.md')
    const START = '<!-- e2e:start -->'
    const END = '<!-- e2e:end -->'
    const prev = existsSync(doc) ? readFileSync(doc, 'utf8') : '# GitHub connector, live\n'
    const block = `${START}\n${evidence}${END}`
    writeFileSync(doc, prev.includes(START) ? prev.replace(new RegExp(`${START}[\\s\\S]*?${END}`), () => block) : `${prev.trimEnd()}\n\n${block}\n`)

    if (failure) throw failure
  }, 600_000)
})
