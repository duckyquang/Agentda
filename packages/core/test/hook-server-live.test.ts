import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ApprovalQueue, defaultPolicy, HookServer, openDb } from '../src/index'

// SYNTHETIC: the bot and the call are made up. The gate server, the shims it
// writes and the wait are real.
//
// Opt-in via AGENTDA_LIVE=1, because it takes five minutes and more: that is
// what it costs to show a shim still listening past the point where fetch
// gave up on a reply.
const live = process.env.AGENTDA_LIVE === '1'

describe.skipIf(!live)('the gate shim', () => {
  it('passes on an allow that comes after five minutes, since a card stays open for thirty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentda-hook-'))
    const db = openDb(join(root, 'd.db'))
    const queue: ApprovalQueue = new ApprovalQueue(db, {
      ask: (r) => void setTimeout(() => queue.settle(r.id, { decision: 'allow', source: 'human-tap' }), 305_000),
    })
    const hook = new HookServer(queue, () => ({ bot: 'chief', chat: 'c', policy: { ...defaultPolicy('ask'), grants: ['Write'] }, paused: false }), 'secret')
    await hook.listen()
    try {
      // Both dialects at once, so one wait covers the two.
      const [claude, codex] = await Promise.all(
        (['claude', 'codex'] as const).map((provider) => {
          hook.writeSettings(root, provider, 'chief')
          return new Promise<string>((resolve, reject) => {
            const child = execFile(join(root, `gate-${provider}.sh`), [], { timeout: 330_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
            child.stdin!.end(JSON.stringify({ session_id: 's', tool_name: 'Write', tool_input: {} }))
          })
        }),
      )
      expect(JSON.parse(claude).hookSpecificOutput.permissionDecision).toBe('allow')
      expect(codex).toBe('') // approval is silence on codex
    } finally {
      await hook.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 340_000)
})
