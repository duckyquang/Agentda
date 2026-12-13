import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { openDb } from '../src/db'
import { Owners } from '../src/owners'

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-owners-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
const fresh = () => new Owners(openDb(join(dir, `o${n++}.db`)))

describe('owner pairing', () => {
  it('nobody is an owner until they pair', () => {
    const o = fresh()
    expect(o.isOwner('telegram', 123)).toBe(false)
    expect(o.count('telegram')).toBe(0)
  })

  it('a valid code pairs exactly one account, once', () => {
    const o = fresh()
    const code = o.mintCode('telegram')
    expect(o.claim('telegram', code, 111, 'me')).toBe(true)
    expect(o.isOwner('telegram', 111)).toBe(true)
    // The same code must not enroll a second person — the obvious attack.
    expect(o.claim('telegram', code, 222)).toBe(false)
    expect(o.isOwner('telegram', 222)).toBe(false)
  })

  it('a wrong or unknown code enrolls nobody', () => {
    const o = fresh()
    o.mintCode('telegram')
    expect(o.claim('telegram', 'deadbeef', 999)).toBe(false)
    expect(o.count('telegram')).toBe(0)
  })

  it('codes are scoped per platform', () => {
    const o = fresh()
    const code = o.mintCode('telegram')
    expect(o.claim('discord', code, 111)).toBe(false)
    expect(o.isOwner('discord', 111)).toBe(false)
  })

  it('numeric and string ids are the same identity (Telegram sends numbers)', () => {
    const o = fresh()
    o.claim('telegram', o.mintCode('telegram'), 555)
    expect(o.isOwner('telegram', '555')).toBe(true)
  })

  it('knows when a code is already waiting, so a later bridge does not print another', () => {
    const o = fresh()
    expect(o.hasUnusedCode('telegram')).toBe(false)
    const code = o.mintCode('telegram')
    expect(o.hasUnusedCode('telegram')).toBe(true)
    // Per platform: a Discord bridge starting still needs its own.
    expect(o.hasUnusedCode('discord')).toBe(false)
    o.claim('telegram', code, 111)
    expect(o.hasUnusedCode('telegram')).toBe(false)
  })

  it('an invite decides what someone gets before they ever use it', () => {
    const o = fresh()
    const code = o.mintCode('telegram', 'member')
    expect(o.claim('telegram', code, 222, 'Anna')).toBe(true)
    expect(o.role('telegram', 222)).toBe('member')
    // Paired, and allowed to talk — but their tap is not an approval.
    expect(o.isOwner('telegram', 222)).toBe(true)
    expect(o.canApprove('telegram', 222)).toBe(false)
    expect(o.canAdmin('telegram', 222)).toBe(false)
  })

  it('an approver may answer cards but not run the place', () => {
    const o = fresh()
    o.claim('telegram', o.mintCode('telegram', 'approver'), 333)
    expect(o.canApprove('telegram', 333)).toBe(true)
    expect(o.canAdmin('telegram', 333)).toBe(false)
  })

  it('the first pairing is still an owner, so nothing changes for one person', () => {
    const o = fresh()
    o.claim('telegram', o.mintCode('telegram'), 111)
    expect(o.role('telegram', 111)).toBe('owner')
    expect(o.canApprove('telegram', 111)).toBe(true)
    expect(o.canAdmin('telegram', 111)).toBe(true)
  })

  it('a role can be changed after the fact', () => {
    const o = fresh()
    o.claim('telegram', o.mintCode('telegram', 'member'), 444)
    o.setRole('telegram', 444, 'approver')
    expect(o.canApprove('telegram', 444)).toBe(true)
  })

  it('a stranger is neither', () => {
    const o = fresh()
    expect(o.canApprove('telegram', 999)).toBe(false)
    expect(o.role('telegram', 999)).toBeUndefined()
  })
})

// SYNTHETIC: made-up accounts and codes, and a clock the tests move.
describe('invites', () => {
  afterEach(() => vi.useRealTimers())

  it('lets one more person in while someone is paired, once, as what the invite was for', () => {
    const o = fresh()
    o.claim('telegram', o.mintCode('telegram'), 111)
    const code = o.invite('telegram', 'approver')
    expect(o.claim('telegram', code, 222)).toBe(true)
    expect(o.role('telegram', 222)).toBe('approver')
    expect(o.claim('telegram', code, 333)).toBe(false)
  })

  it('takes a code the daemon printed only while nobody on that platform is paired', () => {
    const o = fresh()
    const printed = o.mintCode('telegram')
    const another = o.mintCode('telegram')
    expect(o.claim('telegram', printed, 111)).toBe(true)
    // A second printed code, say from a bridge that started later, lets nobody else in.
    expect(o.claim('telegram', another, 222)).toBe(false)
    expect(o.isOwner('telegram', 222)).toBe(false)
    // Nobody is paired on Discord yet.
    expect(o.claim('discord', o.mintCode('discord'), 222)).toBe(true)
  })

  it('lets an invite run out unused after a day', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T09:00:00Z'))
    const o = fresh()
    o.claim('telegram', o.mintCode('telegram'), 111)
    const early = o.invite('telegram', 'member')
    const late = o.invite('telegram', 'member')
    vi.setSystemTime(new Date('2026-12-14T08:59:59Z'))
    expect(o.claim('telegram', early, 222)).toBe(true)
    vi.setSystemTime(new Date('2026-12-14T09:00:01Z'))
    expect(o.claim('telegram', late, 333)).toBe(false)
    expect(o.isOwner('telegram', 333)).toBe(false)
  })

  // Say the owners were cleared by hand to pair again: an invite nobody used,
  // run out by now, would otherwise keep the daemon from printing a code.
  it('is not the code the daemon prints, so one left unused does not stop that code being printed', () => {
    const o = fresh()
    o.invite('telegram', 'member')
    expect(o.hasUnusedCode('telegram')).toBe(false)
  })

  it('keeps the codes of a database from before invites ran out as they were: good only while nobody is paired', () => {
    const path = join(dir, `before-expiry${n++}.db`)
    const old = openDb(path)
    // The two tables as the daemon kept them until now.
    old.exec(`
      CREATE TABLE owners (platform TEXT NOT NULL, user_id TEXT NOT NULL, label TEXT, paired_at TEXT NOT NULL DEFAULT (datetime('now')), role TEXT NOT NULL DEFAULT 'owner', PRIMARY KEY (platform, user_id));
      CREATE TABLE pairing_codes (code TEXT PRIMARY KEY, platform TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), used_at TEXT, role TEXT NOT NULL DEFAULT 'owner');
      INSERT INTO pairing_codes (code, platform) VALUES ('a1b2c3d4', 'telegram');
      INSERT INTO pairing_codes (code, platform, role) VALUES ('e5f6a7b8', 'telegram', 'member');
    `)
    old.close()
    const o = new Owners(openDb(path))
    expect(o.claim('telegram', 'a1b2c3d4', 111)).toBe(true)
    // An /invite from before could not be claimed once the owner had paired,
    // and still cannot.
    expect(o.claim('telegram', 'e5f6a7b8', 222)).toBe(false)
    expect(o.claim('telegram', o.invite('telegram', 'member'), 222)).toBe(true)
  })
})

// SYNTHETIC: made-up accounts, bots and chats.
describe('home chats', () => {
  it('keeps a bot’s home chat across a restart, and drops it once the person it is with may not approve', () => {
    const path = join(dir, `home${n++}.db`)
    const db = openDb(path)
    const o = new Owners(db)
    o.claim('telegram', o.mintCode('telegram'), 111)
    o.claim('telegram', o.invite('telegram', 'approver'), 222)
    o.setHome('chief', 'telegram', '222', 222)
    o.setHome('scout', 'telegram', '111', 111)
    db.close()

    const after = new Owners(openDb(path))
    expect(after.home('chief')).toEqual({ platform: 'telegram', chat: '222' })
    after.setRole('telegram', 222, 'member')
    expect(after.home('chief')).toBeUndefined()
    expect(after.home('scout')).toEqual({ platform: 'telegram', chat: '111' })
  })

  it('starts a database from before home chats with none', () => {
    const path = join(dir, `before-home${n++}.db`)
    const old = openDb(path)
    old.exec(`
      CREATE TABLE owners (platform TEXT NOT NULL, user_id TEXT NOT NULL, label TEXT, paired_at TEXT NOT NULL DEFAULT (datetime('now')), role TEXT NOT NULL DEFAULT 'owner', PRIMARY KEY (platform, user_id));
      CREATE TABLE pairing_codes (code TEXT PRIMARY KEY, platform TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), used_at TEXT, role TEXT NOT NULL DEFAULT 'owner', expires_at TEXT);
      INSERT INTO owners (platform, user_id) VALUES ('slack', 'U1');
    `)
    old.close()
    const o = new Owners(openDb(path))
    expect(o.home('chief')).toBeUndefined()
    o.setHome('chief', 'slack', 'D1', 'U1')
    expect(o.home('chief')).toEqual({ platform: 'slack', chat: 'D1' })
  })
})

