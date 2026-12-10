import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ApprovalQueue, type ApprovalRequest, type Resolution } from '../src/approvals'
import { openDb } from '../src/db'
import { defaultPolicy, type Mode } from '../src/gate'

// SYNTHETIC: the bots, chats, runs and calls are made up. The queue and the
// database it writes are real.

// Grant everything: these tests are about approval, not availability.
const grantAll = (mode: Mode = 'ask') => ({ ...defaultPolicy(mode), grants: ['*'] })

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-approvals-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let n = 0
const fresh = (opts: ConstructorParameters<typeof ApprovalQueue>[1] = {}) => {
  const db = openDb(join(dir, `q${n++}.db`))
  return { db, q: new ApprovalQueue(db, opts) }
}
const rows = (db: ReturnType<typeof openDb>) => db.prepare('SELECT * FROM audit_log ORDER BY id').all() as any[]

describe('the gate blocks, logs, and cannot be bypassed', () => {
  it('a gated tool blocks until a human answers — and the answer is what runs', async () => {
    let asked: ApprovalRequest | undefined
    const { db, q } = fresh({ ask: (r) => void (asked = r) })

    const pending = q.request({ bot: 'b', chat: 'c', tool: 'mcp__mail__send', input: { to: 'x@y.z' } }, grantAll())
    await new Promise((r) => setImmediate(r))

    expect(asked).toBeDefined() // it really asked
    expect(q.pendingCount()).toBe(1) // and it is really blocked
    expect(rows(db)).toHaveLength(0) // nothing logged yet: no decision has been made

    q.settle(asked!.id, { decision: 'allow', source: 'human-tap' })
    await expect(pending).resolves.toMatchObject({ decision: 'allow', source: 'human-tap' })

    expect(rows(db)).toMatchObject([{ tool: 'mcp__mail__send', decision: 'allow', source: 'human-tap', mode: 'ask' }])
  })

  it('deny is honored and logged', async () => {
    let asked: ApprovalRequest | undefined
    const { db, q } = fresh({ ask: (r) => void (asked = r) })
    const pending = q.request({ bot: 'b', tool: 'Write', input: {} }, grantAll())
    await new Promise((r) => setImmediate(r))
    q.settle(asked!.id, { decision: 'deny', source: 'human-tap', reason: 'nope' })
    await expect(pending).resolves.toMatchObject({ decision: 'deny' })
    expect(rows(db)[0]).toMatchObject({ decision: 'deny', source: 'human-tap' })
  })

  it('times out to DENY, never to allow (FR-22)', async () => {
    const { db, q } = fresh({ timeoutMs: 40 })
    const res = await q.request({ bot: 'b', tool: 'mcp__mail__send', input: {} }, grantAll())
    expect(res).toMatchObject({ decision: 'deny', source: 'timeout' })
    expect(rows(db)[0]).toMatchObject({ decision: 'deny', source: 'timeout', mode: 'ask' })
    expect(q.pendingCount()).toBe(0)
  })

  it('auto mode runs gated tools unattended but ALWAYS-ASK still blocks and times out to deny', async () => {
    const { db, q } = fresh({ timeoutMs: 40 })
    const auto = grantAll('auto')

    await expect(q.request({ bot: 'b', tool: 'mcp__mail__send', input: {} }, auto)).resolves.toMatchObject({
      decision: 'allow',
      source: 'auto-mode',
    })
    // Bash is on the always-ask list: in Auto it must still block, and with
    // nobody answering it must expire as denied — not sail through.
    await expect(q.request({ bot: 'b', tool: 'Bash', input: { command: 'rm -rf /' } }, auto)).resolves.toMatchObject({
      decision: 'deny',
      source: 'timeout',
    })

    expect(rows(db).map((r) => [r.tool, r.decision, r.source, r.mode])).toEqual([
      ['mcp__mail__send', 'allow', 'auto-mode', 'auto'],
      ['Bash', 'deny', 'timeout', 'auto'],
    ])
  })

  it('every decision lands in the audit log — auto-approved reads included (NFR-3)', async () => {
    const { db, q } = fresh()
    await q.request({ bot: 'b', tool: 'mcp__fs__read_file', input: {} }, { ...grantAll(), autoApprove: ['mcp__fs__read_*'] })
    expect(rows(db)).toMatchObject([{ decision: 'allow', source: 'auto-class' }])
  })

  it('pending approvals are cleared on restart so no turn waits on a dead process', async () => {
    const path = join(dir, 'restart.db')
    const db1 = openDb(path)
    const q1 = new ApprovalQueue(db1, { timeoutMs: 60_000 })
    void q1.request({ bot: 'b', tool: 'Write', input: {} }, grantAll())
    await new Promise((r) => setImmediate(r))
    expect(db1.prepare('SELECT count(*) c FROM pending_approvals').get()).toMatchObject({ c: 1 })
    db1.close()

    const db2 = openDb(path) // fresh daemon
    new ApprovalQueue(db2, {})
    expect(db2.prepare('SELECT count(*) c FROM pending_approvals').get()).toMatchObject({ c: 0 })
    db2.close()
  })

  it('shutdown denies everything still open instead of hanging', async () => {
    const { q } = fresh({ timeoutMs: 60_000 })
    const pending = q.request({ bot: 'b', tool: 'Write', input: {} }, grantAll())
    await new Promise((r) => setImmediate(r))
    q.denyAll()
    await expect(pending).resolves.toMatchObject({ decision: 'deny' })
  })

  it('a stale settle() cannot resurrect or double-resolve a decision', async () => {
    let asked: ApprovalRequest | undefined
    const { q } = fresh({ ask: (r) => void (asked = r) })
    const pending = q.request({ bot: 'b', tool: 'Write', input: {} }, grantAll())
    await new Promise((r) => setImmediate(r))
    expect(q.settle(asked!.id, { decision: 'deny', source: 'human-tap' })).toBe(true)
    expect(q.settle(asked!.id, { decision: 'allow', source: 'human-tap' })).toBe(false) // too late
    await expect(pending).resolves.toMatchObject({ decision: 'deny' })
  })

  it('records which human decided, so an audit log means something with a team', async () => {
    const db = openDb(join(dir, `by${n++}.db`))
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    const pending = q.request({ bot: 'b', chat: 'c', tool: 'Write', input: {} }, { ...defaultPolicy(), grants: ['*'] })
    await new Promise((r) => setImmediate(r))
    q.settle(q.open()[0].id, { decision: 'allow', source: 'human-tap', by: 'telegram:222' })
    await pending

    const row = db.prepare('SELECT decision, source, decided_by FROM audit_log ORDER BY id DESC LIMIT 1').get() as any
    expect(row).toMatchObject({ decision: 'allow', source: 'human-tap', decided_by: 'telegram:222' })
  })

  it('leaves it empty for the decisions no human made', async () => {
    const db = openDb(join(dir, `by${n++}.db`))
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    await q.request({ bot: 'b', chat: 'c', tool: 'Nope', input: {} }, { ...defaultPolicy(), grants: [] })
    const row = db.prepare('SELECT decision, decided_by FROM audit_log ORDER BY id DESC LIMIT 1').get() as any
    expect(row).toMatchObject({ decision: 'deny', decided_by: null })
  })
})

describe('a card whose turn has ended', () => {
  const tick = () => new Promise((r) => setImmediate(r))

  it('is withdrawn when its run ends, as a deny with its own source, and every other card stays open', async () => {
    const resolved: Resolution[] = []
    const { db, q } = fresh({ timeoutMs: 60_000, onResolved: (_req, r) => void resolved.push(r) })
    q.startRun('r1')
    q.startRun('r2')
    const gone = [1, 2].map((i) => q.request({ bot: 'b', chat: 'c', tool: 'Write', input: { i }, run: 'r1' }, grantAll()))
    void q.request({ bot: 'b', chat: 'c', tool: 'Write', input: {}, run: 'r2' }, grantAll())
    void q.request({ bot: 'b', chat: 'c', tool: 'Write', input: {} }, grantAll())
    await tick()
    q.endRun('r1')
    for (const p of gone) await expect(p).resolves.toEqual({ decision: 'deny', source: 'withdrawn', reason: 'the CLI that asked had stopped' })
    expect(q.open().map((r) => r.run)).toEqual([undefined, 'r2'])
    expect(rows(db).map((r) => [JSON.parse(r.input_json).i, r.decision, r.source, r.mode, r.decided_by])).toEqual([
      [1, 'deny', 'withdrawn', 'ask', null],
      [2, 'deny', 'withdrawn', 'ask', null],
    ])
    expect(resolved.map((r) => r.source)).toEqual(['withdrawn', 'withdrawn'])
    q.denyAll()
  })

  it('takes no answer after the withdrawal, so the audit log never holds an allow for it', async () => {
    const { db, q } = fresh({ timeoutMs: 60_000 })
    q.startRun('r')
    const pending = q.request({ bot: 'b', chat: 'c', tool: 'Write', input: {}, run: 'r' }, grantAll())
    await tick()
    const { id } = q.open()[0]
    q.endRun('r')
    await pending
    expect(q.settle(id, { decision: 'allow', source: 'human-tap' })).toBe(false)
    expect(q.answerByText('yes', { chat: 'c' })).toBeUndefined()
    expect(rows(db).map((r) => r.decision)).toEqual(['deny'])
  })

  it('refuses at once, and asks nobody, a call that reaches the gate after its run has ended or from a run never started', async () => {
    let asked = 0
    const { db, q } = fresh({ timeoutMs: 60_000, ask: () => void asked++ })
    q.startRun('r')
    q.endRun('r')
    await expect(q.request({ bot: 'b', tool: 'Write', input: {}, run: 'r' }, grantAll())).resolves.toMatchObject({ decision: 'deny', source: 'withdrawn' })
    // Even a call Auto would let through: nothing is left to run it.
    await expect(q.request({ bot: 'b', tool: 'Write', input: {}, run: 'r' }, grantAll('auto'))).resolves.toMatchObject({ decision: 'deny', source: 'withdrawn' })
    await expect(q.request({ bot: 'b', tool: 'Write', input: {}, run: 'never' }, grantAll('auto'))).resolves.toMatchObject({ decision: 'deny', source: 'withdrawn' })
    expect(asked).toBe(0)
    expect(q.pendingCount()).toBe(0)
    expect(rows(db).map((r) => [r.source, r.mode])).toEqual([
      ['withdrawn', 'ask'],
      ['withdrawn', 'auto'],
      ['withdrawn', 'auto'],
    ])
  })
})

