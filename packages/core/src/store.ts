import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'

// The since of a conversation that was already there when this store began
// to keep track: whether outside content reached it was never recorded.
export const UNTRACKED = 'untracked'

// Provider session ids keyed by (bot, chat, provider), so a daemon or REPL
// restart picks a conversation back up via resume. PLAN Phase 0.
export class SessionStore {
  private db: Database.Database

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path)
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      bot TEXT NOT NULL,
      chat TEXT NOT NULL,
      provider TEXT NOT NULL,
      session_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (bot, chat, provider)
    )`)
    // Conversations outside content has reached, whose writes ask in Auto
    // until they start over. Per bot and chat, not per provider: an API
    // provider is sent the thread whoever wrote it, and a failover resumes
    // the other provider's session in the same chat.
    const has = (table: string) => !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table)
    if (!has('tainted_chats')) {
      // A database from before this table holds conversations that may have
      // read anything, in a CLI's session or in the thread an API provider is
      // sent, so each one is marked until it starts over. In one transaction,
      // since a table made but left unfilled would stay that way.
      this.db.transaction(() => {
        this.db.exec(`CREATE TABLE IF NOT EXISTS tainted_chats (
          bot TEXT NOT NULL,
          chat TEXT NOT NULL,
          since TEXT NOT NULL,
          PRIMARY KEY (bot, chat)
        )`)
        const seed = (from: string) =>
          this.db.prepare(`INSERT OR IGNORE INTO tainted_chats (bot, chat, since) SELECT DISTINCT bot, chat, ? FROM ${from}`).run(UNTRACKED)
        seed('sessions')
        // The threads, when openDb shares this file.
        if (has('chat_messages')) seed('chat_messages')
      })()
    }
  }

  get(bot: string, chat: string, provider: string): string | undefined {
    const row = this.db
      .prepare('SELECT session_id FROM sessions WHERE bot = ? AND chat = ? AND provider = ?')
      .get(bot, chat, provider) as { session_id: string } | undefined
    return row?.session_id
  }

  set(bot: string, chat: string, provider: string, sessionId: string): void {
    this.db
      .prepare(
        `INSERT INTO sessions (bot, chat, provider, session_id, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT(bot, chat, provider) DO UPDATE SET
           session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(bot, chat, provider, sessionId)
  }

  // Drops one stale session and keeps the mark: the thread, and the other
  // provider's session, still hold what was read.
  clear(bot: string, chat: string, provider: string): void {
    this.db.prepare('DELETE FROM sessions WHERE bot = ? AND chat = ? AND provider = ?').run(bot, chat, provider)
  }

  // When outside content first reached this conversation, UNTRACKED for one
  // from before that was kept, or undefined while none has.
  tainted(bot: string, chat: string): string | undefined {
    const row = this.db.prepare('SELECT since FROM tainted_chats WHERE bot = ? AND chat = ?').get(bot, chat) as { since: string } | undefined
    return row?.since
  }

  taint(bot: string, chat: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO tainted_chats (bot, chat, since) VALUES (?, ?, datetime('now'))`).run(bot, chat)
  }

  // A new conversation: every bot that spoke in the chat starts over, one
  // handed work there too, and nothing read in the old one makes writes ask.
  forget(chat: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM sessions WHERE chat = ?').run(chat)
      this.db.prepare('DELETE FROM tainted_chats WHERE chat = ?').run(chat)
    })()
  }

  close(): void {
    this.db.close()
  }
}
