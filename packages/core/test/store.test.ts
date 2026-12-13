import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { SessionStore, UNTRACKED } from '../src/store'

// SYNTHETIC: the bots, chats and session ids are made up.

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-store-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('round-trips and survives reopen', () => {
  const path = join(dir, 'nested', 'agentda.db') // ctor must create parent dirs
  let store = new SessionStore(path)
  expect(store.get('default', 'local', 'claude')).toBeUndefined()

  store.set('default', 'local', 'claude', 'session-1')
  store.set('default', 'local', 'claude', 'session-2') // upsert wins
  expect(store.get('default', 'local', 'claude')).toBe('session-2')
  store.close()

  store = new SessionStore(path) // restart survival is the whole point (PLAN Phase 0)
  expect(store.get('default', 'local', 'claude')).toBe('session-2')
  store.clear('default', 'local', 'claude')
  expect(store.get('default', 'local', 'claude')).toBeUndefined()
  store.close()
})

it('keeps a conversation marked once outside content reached it, until that conversation starts over', () => {
  const path = join(dir, 'marked.db')
  let store = new SessionStore(path)
  store.set('a', 'c', 'claude', 's1')
  store.set('b', 'c', 'codex', 's2')
  store.set('a', 'other', 'claude', 's3')
  store.taint('a', 'c')
  const since = store.tainted('a', 'c')
  expect(since).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/) // by SQLite's clock
  store.taint('a', 'c') // a second read in it changes nothing
  store.taint('a', 'other')
  expect(store.tainted('a', 'c')).toBe(since)
  expect(store.tainted('b', 'c')).toBeUndefined() // each bot's own
  store.close()

  // Through a restart, a stale session dropped and a new one saved, since the
  // rest of the conversation is still there.
  store = new SessionStore(path)
  store.clear('a', 'c', 'claude')
  store.set('a', 'c', 'claude', 's4')
  expect(store.tainted('a', 'c')).toBe(since)

  store.forget('c')
  expect(store.tainted('a', 'c')).toBeUndefined()
  expect(store.get('a', 'c', 'claude')).toBeUndefined()
  expect(store.get('b', 'c', 'codex')).toBeUndefined()
  expect(store.get('a', 'other', 'claude')).toBe('s3')
  expect(store.tainted('a', 'other')).toBeDefined()
  store.close()
})

// A database as SessionStore and openDb left it before tainted_chats
// (a70b825^): the sessions, and the threads of the chat page.
function before(path: string): Database.Database {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`CREATE TABLE sessions (
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      provider TEXT NOT NULL,
      session_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (bot, chat, provider)
    );
    CREATE TABLE chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      meta_json TEXT,
      ts INTEGER NOT NULL
    )`)
  return db
}

it('marks every conversation a database from before the marks holds, once, since what they read was never kept', () => {
  const path = join(dir, 'before.db')
  const old = before(path)
  const session = old.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, datetime('now'))`)
  session.run('a', 'tg:1', 'claude', 's1')
  session.run('a', 'tg:1', 'codex', 't1')
  session.run('b', 'room:launch', 'openai-api', 'api')
  // A thread on the chat page whose every turn failed, so it saved no session.
  old.prepare(`INSERT INTO chat_messages (bot, chat, role, text, ts) VALUES ('c', 'desktop:c', 'user', 'what did Anna send?', 0)`).run()
  // And one that saved a session, as most do, so it is in both tables.
  session.run('e', 'desktop:e', 'claude', 's5')
  old.prepare(`INSERT INTO chat_messages (bot, chat, role, text, ts) VALUES ('e', 'desktop:e', 'user', 'file the invoice', 0)`).run()
  old.close()

  let store = new SessionStore(path)
  expect(store.tainted('a', 'tg:1')).toBe(UNTRACKED)
  expect(store.tainted('b', 'room:launch')).toBe(UNTRACKED)
  expect(store.tainted('c', 'desktop:c')).toBe(UNTRACKED)
  expect(store.tainted('e', 'desktop:e')).toBe(UNTRACKED)
  expect(store.tainted('b', 'tg:1')).toBeUndefined()
  store.set('d', 'tg:2', 'claude', 's2') // begun after the upgrade
  store.close()

  // Only that once: from then on a conversation is marked by what it reads.
  store = new SessionStore(path)
  expect(store.tainted('d', 'tg:2')).toBeUndefined()
  store.forget('tg:1')
  expect(store.tainted('a', 'tg:1')).toBeUndefined()
  expect(store.tainted('b', 'room:launch')).toBe(UNTRACKED)
  store.close()
})

it('marks them at the next start when the first try fails part way, rather than never', () => {
  const path = join(dir, 'full.db')
  const old = before(path)
  old.prepare(`INSERT INTO chat_messages (bot, chat, role, text, ts) VALUES ('c', 'desktop:c', 'user', 'what did Anna send?', 0)`).run()
  old.close()

  const prepare = Database.prototype.prepare
  const full = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, ...args: [string]) {
    if (args[0].includes('FROM chat_messages')) throw new Error('SQLITE_FULL: database or disk is full')
    return prepare.apply(this, args)
  } as typeof prepare)
  try {
    expect(() => new SessionStore(path)).toThrow('SQLITE_FULL')
  } finally {
    full.mockRestore()
  }
  const store = new SessionStore(path)
  expect(store.tainted('c', 'desktop:c')).toBe(UNTRACKED)
  store.close()
})
