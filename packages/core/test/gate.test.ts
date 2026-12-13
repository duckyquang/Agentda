import { describe, expect, it } from 'vitest'
import { BRIEF_READS, decide, defaultPolicy, matches, OUTSIDE, READ_LIMIT, READS_ONLY, readsOnly, type ScheduledRead } from '../src/gate'

// SYNTHETIC: the tool names and policies are made up; decide() is the real one.

describe('matches', () => {
  it('exact and glob', () => {
    expect(matches('Bash', 'Bash')).toBe(true)
    expect(matches('Bash', 'BashOutput')).toBe(false)
    expect(matches('mcp__fs__*', 'mcp__fs__read_file')).toBe(true)
    expect(matches('mcp__*__shell*', 'mcp__box__shell_exec')).toBe(true)
    expect(matches('mcp__fs__*', 'mcp__mail__send')).toBe(false)
  })

  it('does not let regex metacharacters in a tool name widen a pattern', () => {
    expect(matches('mcp__fs__read', 'mcp__fs_read')).toBe(false) // '_' is literal, not a wildcard
    expect(matches('a.b', 'axb')).toBe(false) // '.' is literal
  })
})

describe('decide', () => {
  // Grants are what a bot may touch at all; most tests grant everything so they
  // can exercise the approval logic itself.
  const policy = (over: Partial<ReturnType<typeof defaultPolicy>> = {}) => ({ ...defaultPolicy(), grants: ['*'], ...over })

  it('gates unknown tools by default — fail closed', () => {
    expect(decide('SomeNewToolFromAFutureCLI', policy()).kind).toBe('approve')
  })

  it('denies outright anything the bot was never granted, without bothering the human', () => {
    const p = policy({ grants: ['mcp__agentda__*'] })
    expect(decide('Bash', p)).toMatchObject({ kind: 'deny' })
    expect(decide('mcp__mail__send', p)).toMatchObject({ kind: 'deny' })
    expect(decide('mcp__agentda__memory_write', p).kind).toBe('approve') // granted, still gated
  })

  it('a bot with no grants can do nothing at all', () => {
    expect(decide('Read', { mode: 'auto', grants: [], autoApprove: ['Read'], alwaysAsk: [] })).toMatchObject({ kind: 'deny' })
  })

  it('auto-approves only what the policy names read-only', () => {
    const p = policy({ autoApprove: ['mcp__fs__read_*'] })
    expect(decide('mcp__fs__read_file', p)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    expect(decide('mcp__fs__write_file', p).kind).toBe('approve')
  })

  it('auto mode allows gated tools but NOT always-ask ones', () => {
    const p = policy({ mode: 'auto' })
    expect(decide('mcp__mail__send', p)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
    expect(decide('Bash', p).kind).toBe('approve') // shell is wholesale always-ask
  })

  it('global pause forces ask even for an auto bot', () => {
    const p = policy({ mode: 'auto' })
    expect(decide('mcp__mail__send', p, true).kind).toBe('approve')
  })

  it('auto-approve wins over always-ask only when explicitly listed as read-only', () => {
    // A tool the user marked read-only is not second-guessed; that is their call
    // (FR-19), and the always-ask list exists for the gated classes.
    const p = policy({ mode: 'ask', autoApprove: ['Bash'] })
    expect(decide('Bash', p)).toMatchObject({ kind: 'allow' })
  })

  // A line in an email can aim a write at a folder someone else shared, so
  // once outside content has reached a run, Auto asks.
  it('asks in Auto once outside content has reached the run, for everything that is not auto-approved, and says why', () => {
    const p = policy({ mode: 'auto', autoApprove: ['mcp__gmail__message_get'] })
    expect(decide('mcp__gdrive__file_create', p)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
    expect(decide('mcp__gdrive__file_create', p, false, OUTSIDE.read)).toEqual({ kind: 'approve', reason: OUTSIDE.read })
    expect(decide('mcp__gdrive__file_create', p, false, OUTSIDE.input)).toEqual({ kind: 'approve', reason: OUTSIDE.input })
    // Reads keep running, and so does tool discovery.
    expect(decide('mcp__gmail__message_get', p, false, OUTSIDE.read)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    expect(decide('ToolSearch', p, false, OUTSIDE.read)).toMatchObject({ kind: 'allow' })
    // Whatever asked anyway still says why it did.
    expect(decide('Bash', p, false, OUTSIDE.read).reason).toMatch(/always-ask/)
    expect(decide('mcp__gdrive__file_create', policy({ mode: 'ask' }), false, OUTSIDE.read).reason).toBe('gated tool — requires approval')
    expect(decide('mcp__gdrive__file_create', p, true, OUTSIDE.read).reason).toBe('gated tool — requires approval')
    // And what was never granted is still refused, not put to a person.
    expect(decide('mcp__stripe__refund_create', policy({ mode: 'auto', grants: ['mcp__gdrive__*'] }), false, OUTSIDE.read).kind).toBe('deny')
  })

  // The chat page finds these by the words, to tell the person why an Auto bot asked.
  it('names outside content in every reason it gives for it', () => {
    for (const reason of Object.values(OUTSIDE)) expect(reason).toContain('outside content')
  })

  // And by these words, to say a new chat brings Auto back.
  it('says a new conversation clears a mark on the conversation, whether or not a read was recorded', () => {
    for (const reason of [OUTSIDE.chat, OUTSIDE.untracked]) expect(reason).toContain('until a new conversation starts')
  })
})

// A scheduled brief: nobody may be there to answer a card, and the run reads
// what strangers wrote.
describe('readsOnly', () => {
  // The assistant with GitHub attached: the pack grants the server and
  // auto-approves its reads by name.
  const assistant = {
    ...defaultPolicy(),
    grants: ['mcp__agentda__*', 'mcp__github__*'],
    autoApprove: ['mcp__agentda__memory_read', 'mcp__github__issues_search', 'mcp__github__issue_get'],
  }
  const brief = (tool: string, policy = assistant, used = 0, input: unknown = {}, reads = BRIEF_READS) => readsOnly(tool, input, decide(tool, policy), reads, used)

  it('lets tool discovery through, however often', () => {
    expect(brief('ToolSearch', assistant, 1000)).toEqual({ kind: 'allow', source: 'auto-class', reason: 'tool discovery, no side effects' })
  })

  it('lets a listed read the bot auto-approves through up to its count, and refuses the next', () => {
    const { max } = BRIEF_READS.mcp__github__issues_search
    expect(max).toBe(6)
    for (let used = 0; used < max; used++) expect(brief('mcp__github__issues_search', assistant, used)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    expect(brief('mcp__github__issues_search', assistant, max)).toEqual({ kind: 'deny', reason: READ_LIMIT })
  })

  it('refuses a listed read whose input its entry turns down, or throws on', () => {
    // SYNTHETIC: an entry that checks its input, as a mail read held to
    // headers would, and is careless about input that is not an object.
    const reads: Record<string, ScheduledRead> = { mcp__gmail__message_get: { max: 5, input: (i) => (i as { format: string }).format === 'metadata' } }
    const mail = { ...assistant, grants: ['mcp__gmail__*'], autoApprove: ['mcp__gmail__message_get'] }
    expect(brief('mcp__gmail__message_get', mail, 0, { id: 'm1', format: 'metadata' }, reads)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    for (const input of [{ id: 'm1', format: 'full' }, { id: 'm1' }, 'm1', null]) {
      expect(brief('mcp__gmail__message_get', mail, 0, input, reads), JSON.stringify(input)).toEqual({ kind: 'deny', reason: READ_LIMIT })
    }
  })

  it('refuses a read that is not on the list, though the bot auto-approves it', () => {
    for (const tool of ['mcp__agentda__memory_read', 'mcp__github__issue_get']) expect(brief(tool)).toEqual({ kind: 'deny', reason: READ_LIMIT })
  })

  // "mcp__gmail__*" in auto_approve is a mistake the bot's own comment warns
  // about, and the list does not inherit it.
  it('refuses a send that a wildcard auto-approves', () => {
    const wild = { ...assistant, grants: ['mcp__gmail__*'], autoApprove: ['mcp__gmail__*'] }
    expect(decide('mcp__gmail__message_send', wild)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    expect(brief('mcp__gmail__message_send', wild)).toEqual({ kind: 'deny', reason: READ_LIMIT })
  })

  it('refuses whatever would ask, and whatever Auto would run unasked, a listed read included', () => {
    const auto = { ...assistant, mode: 'auto' as const }
    const unapproved = { ...assistant, autoApprove: [] }
    expect(decide('mcp__github__issue_comment', auto)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
    for (const [tool, policy] of [
      ['mcp__agentda__memory_write', assistant],
      ['mcp__github__issue_comment', auto],
      ['mcp__github__issues_search', unapproved],
      ['mcp__github__issues_search', { ...unapproved, mode: 'auto' as const }],
    ] as const) {
      expect(brief(tool, policy), `${tool} in ${policy.mode}`).toEqual({ kind: 'deny', reason: READS_ONLY })
    }
  })

  it('keeps the reason of a tool the bot was never granted', () => {
    expect(brief('mcp__slack__message_send')).toEqual({ kind: 'deny', reason: 'mcp__slack__message_send is not granted to this bot' })
  })
})
