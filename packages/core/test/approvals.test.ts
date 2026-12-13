import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ApprovalQueue, type ApprovalRequest, type Resolution } from '../src/approvals'
import { openDb } from '../src/db'
import { BRIEF_READS, defaultPolicy, type Mode, OUTSIDE, READ_LIMIT, READS_ONLY } from '../src/gate'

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

describe('a run that outside content has reached', () => {
  const auto = { ...grantAll('auto'), autoApprove: ['mcp__gmail__message_get'] }
  const untrusted = (tool: string) => /gmail|fetch/.test(tool)
  const write = (run?: string) => ({ bot: 'b', tool: 'mcp__gdrive__file_create', input: { parentId: 'shared-by-a-stranger' }, run })
  const read = (run?: string) => ({ bot: 'b', tool: 'mcp__gmail__message_get', input: { id: 'm1' }, run })

  it('asks for every later write in Auto while reads keep running, and the card and the audit row say why', async () => {
    const asked: ApprovalRequest[] = []
    const { db, q } = fresh({ timeoutMs: 40, ask: (r) => void asked.push(r) })
    q.startRun('r', {}, untrusted)
    await expect(q.request(write('r'), auto)).resolves.toMatchObject({ decision: 'allow', source: 'auto-mode' })
    await q.request(read('r'), auto)
    await expect(q.request(write('r'), auto)).resolves.toMatchObject({ decision: 'deny', source: 'timeout' })
    await expect(q.request(read('r'), auto)).resolves.toMatchObject({ decision: 'allow', source: 'auto-class' })

    expect(asked.map((r) => [r.tool, r.reason, r.run])).toEqual([['mcp__gdrive__file_create', OUTSIDE.read, 'r']])
    expect(rows(db).map((r) => [r.tool, r.decision, r.source, r.mode, r.reason])).toEqual([
      ['mcp__gdrive__file_create', 'allow', 'auto-mode', 'auto', 'auto mode, not on always-ask list'],
      ['mcp__gmail__message_get', 'allow', 'auto-class', 'auto', 'read-only tool, auto-approved'],
      ['mcp__gdrive__file_create', 'deny', 'timeout', 'auto', `${OUTSIDE.read}; no answer before the timeout`],
      ['mcp__gmail__message_get', 'allow', 'auto-class', 'auto', 'read-only tool, auto-approved'],
    ])
  })

  it('records why any card asked, and the gate reason alone for an answer that gives none', async () => {
    const { db, q } = fresh({ timeoutMs: 60_000, ask: (r) => void q.settle(r.id, { decision: 'allow', source: 'human-tap', by: 'desktop' }) })
    await q.request({ bot: 'b', tool: 'Write', input: {} }, grantAll())
    expect(rows(db).map((r) => r.reason)).toEqual(['gated tool — requires approval'])
  })

  it('is not marked by a read the gate refused, since nothing came in', async () => {
    const { q } = fresh({ timeoutMs: 40 })
    const taint: { cause?: string } = {}
    q.startRun('r', taint, untrusted)
    // Never granted, so refused outright.
    await q.request({ bot: 'b', tool: 'mcp__http__fetch_url', input: {}, run: 'r' }, { ...auto, grants: ['mcp__gdrive__*', 'mcp__gmail__*'] })
    // Put to a person, and nobody answered.
    await q.request({ bot: 'b', tool: 'mcp__http__fetch_url', input: {}, run: 'r' }, { ...auto, alwaysAsk: ['mcp__http__*'] })
    await expect(q.request(write('r'), auto)).resolves.toMatchObject({ decision: 'allow', source: 'auto-mode' })
    expect(taint).toEqual({})
  })

  it('is marked by a read a person let through', async () => {
    const asked: string[] = []
    const { q } = fresh({
      timeoutMs: 40,
      ask: (r) => {
        asked.push(r.reason)
        // The person lets the fetch through and leaves the rest unanswered.
        if (r.tool === 'mcp__http__fetch_url') q.settle(r.id, { decision: 'allow', source: 'human-tap' })
      },
    })
    q.startRun('r', {}, untrusted)
    const policy = { ...auto, alwaysAsk: ['mcp__http__*'] }
    await q.request({ bot: 'b', tool: 'mcp__http__fetch_url', input: {}, run: 'r' }, policy)
    await expect(q.request(write('r'), policy)).resolves.toMatchObject({ decision: 'deny', source: 'timeout' })
    expect(asked).toEqual(['always-ask tool — requires approval even in auto', OUTSIDE.read])
  })

  it('keeps what an earlier attempt read, when the caller hands the next attempt the same taint', async () => {
    const { q } = fresh({ timeoutMs: 40 })
    const taint: { cause?: string } = {}
    q.startRun('first', taint, untrusted)
    await q.request(read('first'), auto)
    q.endRun('first')
    expect(taint.cause).toBe(OUTSIDE.read)
    q.startRun('second', taint, untrusted)
    await expect(q.request(write('second'), auto)).resolves.toMatchObject({ decision: 'deny', source: 'timeout' })
  })

  it('keeps the first cause, which is the one the card names', async () => {
    const asked: string[] = []
    const { q } = fresh({ timeoutMs: 40, ask: (r) => void asked.push(r.reason) })
    q.startRun('r', { cause: OUTSIDE.input }, untrusted)
    await q.request(read('r'), auto)
    await q.request(write('r'), auto)
    expect(asked).toEqual([OUTSIDE.input])
  })

  it('leaves a call that names no run as it always was', async () => {
    const { q } = fresh({ timeoutMs: 40 })
    await q.request(read(), auto)
    await expect(q.request(write(), auto)).resolves.toMatchObject({ decision: 'allow', source: 'auto-mode' })
  })
})

// A scheduled brief: a card would wait for nobody, holding the bot's queue,
// in a run that has read what strangers wrote.
describe('a run held to a read list', () => {
  // The assistant with GitHub attached: the pack auto-approves its searches.
  const github = { ...grantAll(), autoApprove: ['mcp__agentda__memory_read', 'mcp__github__issues_search', 'mcp__github__issue_get'] }
  const call = (tool: string, run: string, input: unknown = {}) => ({ bot: 'b', chat: 'desktop:b', tool, input, run })
  const pending = (db: ReturnType<typeof openDb>) => (db.prepare('SELECT count(*) c FROM pending_approvals').get() as { c: number }).c

  it('refuses a write at once, in Ask and in Auto, with no card, logged as decided by rule and by nobody', async () => {
    let asked = 0
    const { db, q } = fresh({ timeoutMs: 60_000, ask: () => void asked++ })
    q.startRun('brief', {}, () => false, BRIEF_READS)
    const write = call('mcp__agentda__memory_write', 'brief', { file: 'seen.md' })
    const refused = q.request(write, github)
    // A card's row is written before the call waits on anyone.
    expect(pending(db)).toBe(0)
    await expect(refused).resolves.toEqual({ decision: 'deny', source: 'auto-class', reason: READS_ONLY })
    await expect(q.request(write, { ...github, mode: 'auto' })).resolves.toEqual({ decision: 'deny', source: 'auto-class', reason: READS_ONLY })
    expect(asked).toBe(0)
    expect(q.pendingCount()).toBe(0)
    expect(rows(db).map((r) => [r.tool, r.decision, r.source, r.mode, r.reason, r.decided_by])).toEqual([
      ['mcp__agentda__memory_write', 'deny', 'auto-class', 'ask', READS_ONLY, null],
      ['mcp__agentda__memory_write', 'deny', 'auto-class', 'auto', READS_ONLY, null],
    ])
  })

  it('lets a listed read through six times and refuses the seventh, counting nothing else, and each run counts its own', async () => {
    const { db, q } = fresh()
    q.startRun('brief', {}, () => false, BRIEF_READS)
    const search = (run: string, i: number) => q.request(call('mcp__github__issues_search', run, { query: `q${i}` }), github)
    for (let i = 1; i <= 6; i++) await expect(search('brief', i)).resolves.toMatchObject({ decision: 'allow', source: 'auto-class' })
    await expect(search('brief', 7)).resolves.toEqual({ decision: 'deny', source: 'auto-class', reason: READ_LIMIT })
    await expect(q.request(call('ToolSearch', 'brief'), github)).resolves.toMatchObject({ decision: 'allow' })
    await expect(q.request(call('mcp__github__issue_get', 'brief'), github)).resolves.toEqual({ decision: 'deny', source: 'auto-class', reason: READ_LIMIT })
    // The next provider's attempt makes the run's reads again.
    q.startRun('next attempt', {}, () => false, BRIEF_READS)
    await expect(search('next attempt', 1)).resolves.toMatchObject({ decision: 'allow' })
    expect(rows(db).map((r) => [JSON.parse(r.input_json).query ?? r.tool, r.decision])).toEqual([
      ...[1, 2, 3, 4, 5, 6].map((i) => [`q${i}`, 'allow']),
      ['q7', 'deny'],
      ['ToolSearch', 'allow'],
      ['mcp__github__issue_get', 'deny'],
      ['q1', 'allow'],
    ])
  })

  it('counts only the calls it let through, so one its entry turned down or threw on costs nothing, and is logged', async () => {
    const { db, q } = fresh()
    // SYNTHETIC: an entry that checks its input, as a mail read held to
    // headers would, and is careless about input that is not an object.
    q.startRun('brief', {}, () => false, { mcp__gmail__message_get: { max: 2, input: (i) => (i as { format: string }).format === 'metadata' } })
    const get = (input: unknown) => q.request(call('mcp__gmail__message_get', 'brief', input), { ...grantAll(), autoApprove: ['mcp__gmail__message_get'] })
    for (const input of [{ id: 'm1', format: 'full' }, null, { id: 'm1', format: 'metadata' }, { id: 'm2', format: 'metadata' }, { id: 'm3', format: 'metadata' }]) await get(input)
    expect(rows(db).map((r) => [r.input_json, r.decision, r.reason])).toEqual([
      ['{"id":"m1","format":"full"}', 'deny', READ_LIMIT],
      ['null', 'deny', READ_LIMIT],
      ['{"id":"m1","format":"metadata"}', 'allow', 'read-only tool, auto-approved'],
      ['{"id":"m2","format":"metadata"}', 'allow', 'read-only tool, auto-approved'],
      ['{"id":"m3","format":"metadata"}', 'deny', READ_LIMIT],
    ])
  })

  it('is marked by a listed read of outside content, and not by a read the list refused', async () => {
    const { q } = fresh()
    const taint: { cause?: string } = {}
    q.startRun('brief', taint, (tool) => tool.startsWith('mcp__github__'), BRIEF_READS)
    await q.request(call('mcp__github__issue_get', 'brief', { number: 7 }), github)
    expect(taint).toEqual({})
    await q.request(call('mcp__github__issues_search', 'brief', { query: 'is:open assignee:@me' }), github)
    expect(taint.cause).toBe(OUTSIDE.read)
  })

  it('leaves a run started without one, on the same queue, to raise its card as before', async () => {
    const asked: (string | undefined)[] = []
    const { q } = fresh({ timeoutMs: 40, ask: (r) => void asked.push(r.run) })
    q.startRun('brief', {}, () => false, BRIEF_READS)
    q.startRun('chat')
    await expect(q.request(call('mcp__agentda__memory_write', 'brief'), github)).resolves.toMatchObject({ decision: 'deny', source: 'auto-class' })
    await expect(q.request(call('mcp__agentda__memory_write', 'chat'), github)).resolves.toMatchObject({ decision: 'deny', source: 'timeout' })
    expect(asked).toEqual(['chat'])
  })
})

