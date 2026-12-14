import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ApprovalQueue, defaultPolicy, openDb, parseApprovalReply } from '../src/index'

// SYNTHETIC: the cards, and what is typed at them, are made up.

describe('parseApprovalReply', () => {
  it('reads the ways people actually say yes', () => {
    for (const s of ['yes', 'Y', 'yup', 'ok', 'sure', 'go ahead', 'do it', 'approve', 'Allowed', 'send it', '👍', 'Yes.']) {
      expect(parseApprovalReply(s), s).toEqual({ kind: 'allow' })
    }
  })

  it('reads the ways people say no', () => {
    for (const s of ['no', 'nope', 'stop', "don't", 'deny', 'cancel', '👎', 'no, thanks']) {
      expect(parseApprovalReply(s), s).toEqual({ kind: 'deny' })
    }
  })

  it('pulls the instruction out of an amendment', () => {
    expect(parseApprovalReply('approve but cc anna@example.com')).toEqual({
      kind: 'amend',
      instruction: 'cc anna@example.com',
    })
    expect(parseApprovalReply('yes, and use the shorter subject')).toEqual({
      kind: 'amend',
      instruction: 'use the shorter subject',
    })
  })

  // A transcriber starts a sentence with a capital and ends it with a full stop.
  it('reads an amendment however it is capitalised', () => {
    expect(parseApprovalReply('Approve but cc anna@example.com')).toEqual({ kind: 'amend', instruction: 'cc anna@example.com' })
    expect(parseApprovalReply(' Yes, but call the file contacts.md.\n')).toEqual({ kind: 'amend', instruction: 'call the file contacts.md.' })
    expect(parseApprovalReply('OK - send it to Bob')).toEqual({ kind: 'amend', instruction: 'send it to Bob' })
  })

  it('reads a yes with thanks after it as a yes, not a change', () => {
    for (const s of [
      'OK with me', 'ok with me.', 'Okay with me', 'Approved, with thanks', 'yes and thanks!', 'Yes, and thank you.', 'YES AND THANKS',
      'yes, thanks', 'Yes, thank you', 'ok thanks', 'ok, thanks!', 'Approved, thanks', 'ok thx', 'yep, cheers',
      'yes and thanks a lot', 'Yes, and thank you so much.', 'ok and thank you very much!', 'yes, thanks a lot', 'Yes, thank you so much!',
    ]) {
      expect(parseApprovalReply(s), s).toEqual({ kind: 'allow' })
    }
    expect(parseApprovalReply('yes and thanks, but cc Anna')).toEqual({ kind: 'amend', instruction: 'thanks, but cc Anna' })
    // Words after the thanks are never part of the yes: they may ask for a change.
    for (const s of ['yes, thanks but cc Anna', 'go ahead, thanks and send it to bob too']) expect(parseApprovalReply(s), s).not.toEqual({ kind: 'allow' })
    // A dash brings in a change, as in "OK - send it to Bob".
    expect(parseApprovalReply('yes - thanks')).toEqual({ kind: 'amend', instruction: 'thanks' })
    // Leaving someone out is a change, whoever it is.
    expect(parseApprovalReply('OK except me')).toEqual({ kind: 'amend', instruction: 'me' })
    expect(parseApprovalReply('yes, only me')).toEqual({ kind: 'amend', instruction: 'me' })
  })

  // "Go ahead, thanks" and "go ahead and thanks" went to the bot as words, and
  // the card waited. "OK with me, thanks" went back as a change: "me, thanks".
  it('reads thanks after every yes it knows as a yes', () => {
    const yeses = ['y', 'yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'go', 'go ahead', 'do it', 'approve', 'approved', 'allow', 'allowed', 'send it', 'ship it', 'ok with me', 'okay with me', '👍', '✅']
    for (const yes of yeses) {
      for (const s of [`${yes}, thanks`, `${yes} thank you very much!`, `${yes} and thanks`, `${yes}, and thank you so much.`]) {
        expect(parseApprovalReply(s), s).toEqual({ kind: 'allow' })
      }
    }
  })

  // On a mail card, "Yes, and Ty." copies Ty in, and "yes, with me" adds me.
  // Read as thanks, either would send the mail as it stands.
  it('reads a name or a person after a yes as a change, though it looks like thanks', () => {
    const changes = {
      'yes and Ty': 'Ty',
      'Yes, and Ty.': 'Ty.',
      'approve, and Ty': 'Ty',
      'ok and ty': 'ty',
      'yes, with me': 'me',
      'Yes with me.': 'me.',
      'Approve with me': 'me',
      'sure with me': 'me',
      'Allowed, with me': 'me',
    }
    for (const [s, instruction] of Object.entries(changes)) {
      expect(parseApprovalReply(s), s).toEqual({ kind: 'amend', instruction })
    }
  })

  it('reads a change that ends in thanks as a change', () => {
    expect(parseApprovalReply("Yes, but don't send it, and thank you")).toEqual({ kind: 'amend', instruction: "don't send it, and thank you" })
    expect(parseApprovalReply('ok except the email, with thanks')).toEqual({ kind: 'amend', instruction: 'the email, with thanks' })
  })

  it('reads a change after every one-word yes', () => {
    expect(parseApprovalReply('Allowed, but cc Anna')).toEqual({ kind: 'amend', instruction: 'cc Anna' })
    expect(parseApprovalReply('yup, and cc anna')).toEqual({ kind: 'amend', instruction: 'cc anna' })
  })

  // The model is blocked on the card, so words sent past it would wait for the
  // card to close. As a change, the model answers and then asks again.
  it('sends a question after a yes back as a change', () => {
    expect(parseApprovalReply('Okay and what does that do?')).toEqual({ kind: 'amend', instruction: 'what does that do?' })
  })

  it('reads nothing longer than 4096 characters as an answer', () => {
    const change = 'x'.repeat(4096 - 'yes, but '.length)
    expect(parseApprovalReply(`yes, but ${change}`)).toEqual({ kind: 'amend', instruction: change })
    expect(parseApprovalReply(`yes, but ${change}x`)).toBeUndefined()
    expect(parseApprovalReply('yes, but ' + '['.repeat(80_000))).toBeUndefined()
    expect(parseApprovalReply(' '.repeat(5000) + 'yes')).toEqual({ kind: 'allow' })
  })

  // [inaudible] is words nobody made out, so the change asked for wasn't heard.
  it('reads no amendment in a change made only of tags and asides', () => {
    for (const s of ['yes, and [inaudible]', 'Yes, but [inaudible].', 'Yes but (laughs)', 'ok - [Music] (applause)', 'yes, and ...']) {
      expect(parseApprovalReply(s), s).toBeUndefined()
    }
    expect(parseApprovalReply('Yes, but [inaudible] cc Anna')).toEqual({ kind: 'amend', instruction: '[inaudible] cc Anna' })
  })

  it('treats a qualified no as a plain no, never an amendment', () => {
    // "don't send it but cc anna" approves nothing; reading it as an amendment
    // would turn a refusal into a modified go-ahead.
    for (const s of ['no, but cc anna', "don't send that", 'stop — wrong address', 'cancel it']) {
      expect(parseApprovalReply(s), s).toEqual({ kind: 'deny' })
    }
  })

  it('leaves ordinary messages alone', () => {
    // "no idea" starts with a no and still is not an answer, which is why a
    // bare no needs a punctuation break to count.
    for (const s of ['what does that command do?', 'yesterday I asked you to stop', '', 'ok so what happened', 'no idea what that does', 'okthanks', 'go ahead and send it']) {
      expect(parseApprovalReply(s), s).toBeUndefined()
    }
  })
})

describe('answering a card by text', () => {
  const roots: string[] = []
  afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'agentda-reply-'))
    roots.push(root)
    const db = openDb(join(root, 'd.db'))
    const policy = { ...defaultPolicy('ask'), grants: ['Write'] }
    return { db, policy }
  }

  it('approves the newest open card in the same thread and audits the source', async () => {
    const { db, policy } = setup()
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    const pending = q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: { path: 'x' } }, policy)
    await new Promise((r) => setTimeout(r, 10))
    expect(q.answerByText('yes', { chat: 'c1' })?.decision).toBe('allow')
    expect((await pending).source).toBe('human-text')
    const row = db.prepare('SELECT source, decision FROM audit_log ORDER BY id DESC LIMIT 1').get() as any
    expect(row).toMatchObject({ source: 'human-text', decision: 'allow' })
  })

  it('turns an amendment into a denial the model is told to act on', async () => {
    const { db, policy } = setup()
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    const pending = q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: {} }, policy)
    await new Promise((r) => setTimeout(r, 10))
    expect(q.answerByText('approve but write it to notes.md', { chat: 'c1' })?.amendment).toBe('write it to notes.md')
    const res = await pending
    expect(res.decision).toBe('deny')
    expect(res.reason).toContain('write it to notes.md')
  })

  it('ignores text that is not an answer, and cards in other threads', async () => {
    const { db, policy } = setup()
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    void q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: {} }, policy)
    await new Promise((r) => setTimeout(r, 10))
    expect(q.answerByText('what would that do?', { chat: 'c1' })).toBeUndefined()
    expect(q.answerByText('yes', { chat: 'other' })).toBeUndefined()
    expect(q.pendingCount()).toBe(1)
    q.denyAll()
  })

  it('keeps the words of a change on the resolution, for whoever shows how the card ended', async () => {
    const { db, policy } = setup()
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    const pending = q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: {} }, policy)
    await new Promise((r) => setTimeout(r, 10))
    q.answerByText('yes but call it notes.md', { chat: 'c1' }, 'desktop')
    expect(await pending).toMatchObject({ decision: 'deny', source: 'human-text', by: 'desktop', amendment: 'call it notes.md' })
  })

  it('answers the card the person was reading, not a newer one they have not seen', async () => {
    const { db, policy } = setup()
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    const older = q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: { path: 'a' } }, policy)
    await new Promise((r) => setTimeout(r, 10))
    void q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: { path: 'b' } }, policy)
    await new Promise((r) => setTimeout(r, 10))
    const [newest, read] = q.open({ chat: 'c1' })
    expect(q.answerByText('yes', { chat: 'c1', card: read.id })).toMatchObject({ id: read.id, decision: 'allow' })
    expect(await older).toMatchObject({ decision: 'allow' })
    expect(q.open().map((r) => r.id)).toEqual([newest.id])
    q.denyAll()
  })

  it('answers nothing when the card the person was reading has closed, rather than the next one', async () => {
    const { db, policy } = setup()
    const q = new ApprovalQueue(db, { timeoutMs: 2000 })
    void q.request({ bot: 'b', chat: 'c1', tool: 'Write', input: {} }, policy)
    void q.request({ bot: 'b', chat: 'other', tool: 'Write', input: {} }, policy)
    await new Promise((r) => setTimeout(r, 10))
    const [here] = q.open({ chat: 'c1' })
    const [there] = q.open({ chat: 'other' })
    expect(q.answerByText('yes', { chat: 'c1', card: 'gone-by-now' })).toBeUndefined()
    // A card from another thread is not this thread's to answer, even by id.
    expect(q.answerByText('yes', { chat: 'c1', card: there.id })).toBeUndefined()
    expect(q.open().map((r) => r.id).sort()).toEqual([here.id, there.id].sort())
    q.denyAll()
  })
})
