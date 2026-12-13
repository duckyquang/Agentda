import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { ApprovalQueue, type BotPolicy, BRIEF_READS, defaultPolicy, HookServer, openDb, READS_ONLY } from '../src/index'

// SYNTHETIC: the bots, sessions and calls are made up. The gate server and the
// shim it writes run for real on loopback.

// The gate has to know WHICH bot is asking. It cannot learn that from the
// session id: a session id is only known to us once a turn produces a result,
// which is the end of the turn, so on a session's first tool call there is
// nothing to look up.
const bots: Record<string, { policy: BotPolicy; chat: string }> = {
  // Permissive: in Auto, and allowed to write.
  chief: { policy: { ...defaultPolicy('auto'), grants: ['Write', 'WebFetch'] }, chat: 'chief-chat' },
  // Restrictive: in Ask, and granted nothing at all.
  scout: { policy: { ...defaultPolicy('ask'), grants: [] }, chat: 'scout-chat' },
}

let open: HookServer | undefined
afterEach(async () => {
  await open?.close()
  open = undefined
})

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const tmp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function gate() {
  const db = openDb(join(tmp('agentda-hook-'), 'd.db'))
  const asked: string[] = []
  const queue = new ApprovalQueue(db, { timeoutMs: 500, ask: (r) => void asked.push(`${r.bot}/${r.chat}`) })
  const seen = new Map<string, string>() // what the daemon knows: nothing, on a first call
  const hook = new HookServer(
    queue,
    (sessionId, fromUrl) => {
      const id = fromUrl ?? seen.get(sessionId)
      const bot = id ? bots[id] : undefined
      if (!bot || !id) throw new Error(`gate could not tell which bot is asking (session ${sessionId})`)
      return { bot: id, chat: bot.chat, policy: bot.policy, paused: false }
    },
    'secret',
  )
  open = hook
  const port = await hook.listen()
  const call = (path: string, tool = 'Write') =>
    fetch(`http://127.0.0.1:${port}/hook/secret/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'a-brand-new-session', tool_name: tool, tool_input: { path: '/tmp/x' } }),
    })
  const audit = () => db.prepare('SELECT bot, chat, decision, source, mode FROM audit_log ORDER BY id DESC LIMIT 1').get() as any
  return { hook, call, asked, audit, db, port, queue }
}

describe('the gate knows which bot is asking', () => {
  it('judges a bot by its own policy on the very first call of a session', async () => {
    const g = await gate()
    // scout is granted nothing, so this is refused outright — not escalated,
    // and above all not auto-allowed under the other bot's Auto mode.
    const verdict = await (await g.call('claude/scout')).json()
    expect(verdict.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(g.audit()).toMatchObject({ bot: 'scout', chat: 'scout-chat', decision: 'deny', mode: 'ask' })
  })

  it('the same call under the permissive bot is allowed, so the difference is really the policy', async () => {
    const g = await gate()
    const verdict = await (await g.call('claude/chief')).json()
    expect(verdict.hookSpecificOutput.permissionDecision).toBe('allow')
    expect(g.audit()).toMatchObject({ bot: 'chief', decision: 'allow', source: 'auto-mode' })
  })

  it('fails closed when the bot cannot be identified at all', async () => {
    const g = await gate()
    // No bot in the path and no session mapping: the old code fell back to the
    // first bot loaded, which is how one bot's action got another's policy.
    const verdict = await (await g.call('claude')).json()
    expect(verdict.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(verdict.hookSpecificOutput.permissionDecisionReason).toMatch(/gate error/i)
    expect(g.asked).toEqual([])
  })

  it('bakes the bot into the settings file each turn hands its CLI', async () => {
    const g = await gate()
    const dir = tmp('agentda-settings-')
    const settings = g.hook.writeSettings(dir, 'claude', 'scout')
    expect(readFileSync(join(dir, 'gate-claude.mjs'), 'utf8')).toContain(`/hook/secret/claude/scout`)
    expect(readFileSync(settings, 'utf8')).toContain('gate-claude.sh')
  })

  it('keeps the two providers’ settings apart, even in one directory', async () => {
    const g = await gate()
    // Every turn writes both into its own run directory. They used to share a
    // filename, so the codex call replaced the file `claude --settings` was
    // given — and Claude then ran the codex shim, whose way of saying
    // "approved" is to print nothing, which is also what a broken shim does.
    const dir = tmp('agentda-settings-')
    const claude = g.hook.writeSettings(dir, 'claude', 'scout')
    g.hook.shimPath(dir, 'codex', 'scout')
    expect(readFileSync(claude, 'utf8')).toContain('gate-claude.sh')
    expect(readFileSync(claude, 'utf8')).not.toContain('gate-codex.sh')
  })

  it('survives a bot id that is not URL-safe, since bot.toml is hand-written', async () => {
    const g = await gate()
    const dir = tmp('agentda-settings-')
    g.hook.writeSettings(dir, 'codex', 'odd/name')
    expect(readFileSync(join(dir, 'gate-codex.mjs'), 'utf8')).toContain('odd%2Fname')
  })

  it('denies a call whose bot is not valid percent-encoding, rather than throwing where nothing catches it', async () => {
    const g = await gate()
    const verdict = await (await g.call('claude/%E0%A4%A')).json()
    expect(verdict.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(g.asked).toEqual([])
  })

  it('still answers codex in its own dialect', async () => {
    const g = await gate()
    // On Codex an approval is silence, expressed as an explicit marker the shim
    // turns into silence — a dead server has to stay a deny.
    const res = await g.call('codex/chief')
    expect(await res.text()).toBe('AGENTDA_ALLOW')
  })

  // A daemon that stops leaves a vendor CLI's run folder behind on purpose, so
  // the CLI meets a dead gate. It waits for the hook to exit, and the hook's
  // own deadline is as long as the CLI's: 31 s here, 30.5 min by default.
  it('says deny and exits at once when the daemon is gone, since the CLI waits for its hook to finish', async () => {
    const g = await gate()
    const dir = tmp('agentda-settings-')
    g.hook.writeSettings(dir, 'claude', 'chief')
    g.hook.shimPath(dir, 'codex', 'chief')
    await g.hook.close()
    open = undefined
    for (const provider of ['claude', 'codex']) {
      const started = Date.now()
      const r = spawnSync(join(dir, `gate-${provider}.sh`), [], { input: JSON.stringify({ session_id: 's', tool_name: 'Write' }), encoding: 'utf8', timeout: 10_000 })
      expect(r.status, provider).toBe(0)
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, provider).toBe('deny')
      expect(Date.now() - started, provider).toBeLessThan(5000)
    }
  }, 30_000)

  it('still waits as long as the person takes to answer, since the request under way holds it open', async () => {
    const db = openDb(join(tmp('agentda-hook-'), 'd.db'))
    const queue: ApprovalQueue = new ApprovalQueue(db, {
      timeoutMs: 5000,
      ask: (r) => void setTimeout(() => queue.settle(r.id, { decision: 'allow', source: 'human-tap' }), 1500),
    })
    const hook = new HookServer(queue, () => ({ bot: 'chief', chat: 'c', policy: { ...defaultPolicy('ask'), grants: ['Write'] }, paused: false }), 'secret')
    open = hook
    await hook.listen()
    const dir = tmp('agentda-settings-')
    const started = Date.now()
    const [claude, codex] = await Promise.all(
      (['claude', 'codex'] as const).map((provider) => {
        hook.writeSettings(dir, provider, 'chief')
        return new Promise<string>((resolve, reject) => {
          const child = execFile(join(dir, `gate-${provider}.sh`), [], { timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
          child.stdin!.end(JSON.stringify({ session_id: 's', tool_name: 'Write', tool_input: {} }))
        })
      }),
    )
    expect(JSON.parse(claude).hookSpecificOutput.permissionDecision).toBe('allow')
    expect(codex).toBe('') // approval is silence on codex
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500)
  }, 30_000)

  // A CLI killed with a card open leaves its hook behind, still waiting. The
  // run in the URL is how the gate knows which cards nothing is left to run.
  it('names the run in the hook URL, and when the run ends its open cards are withdrawn and each shim told deny', async () => {
    const db = openDb(join(tmp('agentda-hook-'), 'd.db'))
    const queue = new ApprovalQueue(db, { timeoutMs: 60_000 })
    const hook = new HookServer(queue, () => ({ bot: 'chief', chat: 'c', policy: { ...defaultPolicy('ask'), grants: ['Write'] }, paused: false }), 'secret')
    open = hook
    await hook.listen()
    const dir = tmp('agentda-settings-')
    queue.startRun('turn-1')
    const said = (['claude', 'codex'] as const).map((provider) => {
      hook.writeSettings(dir, provider, 'chief', 'turn-1')
      return new Promise<string>((resolve, reject) => {
        const child = execFile(join(dir, `gate-${provider}.sh`), [], { timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
        child.stdin!.end(JSON.stringify({ session_id: 's', tool_name: 'Write', tool_input: {} }))
      })
    })
    expect(readFileSync(join(dir, 'gate-claude.mjs'), 'utf8')).toContain('/hook/secret/claude/chief/turn-1')
    await vi.waitFor(() => expect(queue.open().map((r) => r.run)).toEqual(['turn-1', 'turn-1']), { timeout: 5000 })
    queue.endRun('turn-1')
    for (const out of await Promise.all(said)) {
      expect(JSON.parse(out).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: 'the CLI that asked had stopped' })
    }
    expect(db.prepare('SELECT source FROM audit_log').all()).toEqual([{ source: 'withdrawn' }, { source: 'withdrawn' }])
  }, 30_000)

  // On the CLIs the URL names the run, and the queue knows what that run has read.
  it('judges a CLI call by what its own run has read', async () => {
    const g = await gate()
    const decision = async (path: string, tool: string) => (await (await g.call(path, tool)).json()).hookSpecificOutput.permissionDecision
    g.queue.startRun('read-a-page', {}, (t) => t === 'WebFetch')
    g.queue.startRun('read-nothing', {}, (t) => t === 'WebFetch')
    expect(await decision('claude/chief/read-a-page', 'WebFetch')).toBe('allow')
    // chief is in Auto, but this run read a page: the write asks, and nobody
    // answers here.
    expect(await decision('claude/chief/read-a-page', 'Write')).toBe('deny')
    expect(g.asked).toEqual(['chief/chief-chat'])
    expect(await decision('claude/chief/read-nothing', 'Write')).toBe('allow')
    expect(await (await g.call('codex/chief/read-nothing', 'Write')).text()).toBe('AGENTDA_ALLOW')
  })

  // A scheduled brief on a CLI: nobody may be there to answer a card.
  it('refuses a write from a run held to a read list without raising a card, in both dialects, even for a bot in Auto', async () => {
    const g = await gate()
    g.queue.startRun('brief', {}, () => false, BRIEF_READS)
    for (const provider of ['claude', 'codex']) {
      const verdict = await (await g.call(`${provider}/chief/brief`)).json()
      expect(verdict.hookSpecificOutput, provider).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: READS_ONLY })
    }
    expect(g.asked).toEqual([])
    expect(g.audit()).toMatchObject({ bot: 'chief', decision: 'deny', source: 'auto-class', mode: 'auto' })
  })

  it('refuses a call whose run has already ended without raising a card, even for a bot in Auto', async () => {
    const g = await gate()
    const verdict = await (await g.call('claude/chief/a-run-that-ended')).json()
    expect(verdict.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(g.asked).toEqual([])
    expect(g.audit()).toMatchObject({ bot: 'chief', decision: 'deny', source: 'withdrawn' })
  })

  // A payload arrives in as many reads as the pipe or the socket cuts it into,
  // and a cut can fall inside a character. The card and the audit log have to
  // show the call that runs, not U+FFFD where the cut fell.
  const payload = Buffer.from(JSON.stringify({ session_id: 's', tool_name: 'Write', tool_input: { content: 'Tiếng Việt' } }))
  const cut = payload.findIndex((b) => b > 0x7f) + 1
  const written = (db: ReturnType<typeof openDb>) =>
    JSON.parse((db.prepare('SELECT input_json FROM audit_log ORDER BY id DESC LIMIT 1').get() as { input_json: string }).input_json)

  it('keeps a character the pipe cut in two whole, so the card shows the call that runs', async () => {
    const g = await gate()
    const dir = tmp('agentda-settings-')
    g.hook.writeSettings(dir, 'claude', 'chief')
    await new Promise<string>((resolve, reject) => {
      const child = execFile(join(dir, 'gate-claude.sh'), [], { timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
      child.stdin!.write(payload.subarray(0, cut))
      setTimeout(() => child.stdin!.end(payload.subarray(cut)), 1000) // after the shim's first read
    })
    expect(written(g.db)).toEqual({ content: 'Tiếng Việt' })
  }, 30_000)

  it('keeps a character the socket cut in two whole, so the card shows the call that runs', async () => {
    const g = await gate()
    await new Promise<void>((resolve, reject) => {
      const req = request(`http://127.0.0.1:${g.port}/hook/secret/claude/chief`, { method: 'POST' }, (res) => res.resume().on('end', resolve))
      req.on('error', reject)
      req.write(payload.subarray(0, cut))
      setTimeout(() => req.end(payload.subarray(cut)), 200)
    })
    expect(written(g.db)).toEqual({ content: 'Tiếng Việt' })
  })
})
