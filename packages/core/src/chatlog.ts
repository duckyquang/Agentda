import type { Db } from './db'

// The transcript of a one-to-one chat. The vendor CLIs keep a session of their
// own and resume it. A provider reached with an API key keeps nothing, so
// without this every message would start a new conversation, and the page
// would lose its thread on a reload.
export interface ChatMessage {
  id: number
  bot: string
  chat: string
  // A note is for the person reading the thread and was never part of the
  // conversation: a provider switch, an error.
  role: 'user' | 'bot' | 'note'
  text: string
  ts: number // epoch milliseconds
  meta?: Record<string, unknown>
}

interface Row extends Omit<ChatMessage, 'meta'> {
  meta_json: string | null
}

const fromRow = ({ meta_json, ...m }: Row): ChatMessage => (meta_json ? { ...m, meta: JSON.parse(meta_json) } : m)

export class ChatLog {
  constructor(private db: Db) {}

  add(bot: string, chat: string, role: ChatMessage['role'], text: string, meta?: Record<string, unknown>): ChatMessage {
    const ts = Date.now()
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO chat_messages (bot, chat, role, text, meta_json, ts) VALUES (?, ?, ?, ?, ?, ?)')
      .run(bot, chat, role, text, meta ? JSON.stringify(meta) : null, ts)
    return { id: Number(lastInsertRowid), bot, chat, role, text, ts, ...(meta && { meta }) }
  }

  // The newest `limit` messages, in the order they were said.
  list(bot: string, chat: string, limit = 200): ChatMessage[] {
    return (
      this.db
        .prepare('SELECT id, bot, chat, role, text, ts, meta_json FROM chat_messages WHERE bot = ? AND chat = ? ORDER BY id DESC LIMIT ?')
        .all(bot, chat, limit) as Row[]
    )
      .reverse()
      .map(fromRow)
  }

  // The newest message in a thread that the person did not write, that is not
  // how a card ended, and that is not a routine's note that it was skipped,
  // which waits on nobody: what the chat page counts as a reply nobody has
  // read.
  newest(bot: string, chat: string): number | null {
    const row = this.db
      .prepare(
        `SELECT id FROM chat_messages WHERE bot = ? AND chat = ?
         AND (role = 'bot' OR (role = 'note' AND json_extract(meta_json, '$.kind') IS NOT 'approval'))
         AND NOT (role = 'note' AND json_extract(meta_json, '$.kind') IS 'skipped' AND json_extract(meta_json, '$.routine') IS NOT NULL)
         ORDER BY id DESC LIMIT 1`,
      )
      .get(bot, chat) as { id: number } | undefined
    return row?.id ?? null
  }

  clear(bot: string, chat: string): number {
    return this.db.prepare('DELETE FROM chat_messages WHERE bot = ? AND chat = ?').run(bot, chat).changes
  }

  // The conversation so far, as a provider replays it for context. Notes stay
  // out: they were written for the person, and the model never said them. When
  // the thread is over either limit the oldest turns go first. The result never
  // opens on an assistant turn and never carries a blank one, because some APIs
  // reject the whole request for either.
  //
  // `answering` is the id of the message the turn will answer. That message
  // and any the person sent after it are not history yet, but replies logged
  // after it arrived are: a message sent while the bot was busy waits its
  // turn, and by then the reply it was waiting behind is part of the thread.
  //
  // Nobody typed what a routine's reply answers, and nothing is logged as the
  // person's that they didn't type. So the reply carries a fixed line to go in
  // their place, such as "Morning brief (scheduled)": the history still
  // alternates, and the routine's prompt, which may say "only read", is never
  // heard by a later turn as something the person asked.
  history(
    bot: string,
    chat: string,
    opts: { maxMessages?: number; maxChars?: number; answering?: number } = {},
  ): { role: 'user' | 'assistant'; content: string }[] {
    const newestFirst = this.db
      .prepare(
        `SELECT role, text, json_extract(meta_json, '$.routine.heard') AS heard FROM chat_messages
         WHERE bot = ? AND chat = ? AND role IN ('user', 'bot') AND NOT (role = 'user' AND id >= ?) ORDER BY id DESC LIMIT ?`,
      )
      .all(bot, chat, opts.answering ?? Number.MAX_SAFE_INTEGER, opts.maxMessages ?? 40) as { role: 'user' | 'bot'; text: string; heard: string | null }[]
    const out: { role: 'user' | 'assistant'; content: string }[] = []
    let chars = 0
    for (const r of newestFirst) {
      if (!r.text.trim()) continue
      chars += r.text.length + (r.heard?.length ?? 0)
      if (chars > (opts.maxChars ?? 24_000)) break
      out.unshift({ role: r.role === 'bot' ? 'assistant' : 'user', content: r.text })
      if (r.heard) out.unshift({ role: 'user', content: r.heard })
    }
    while (out[0]?.role === 'assistant') out.shift()
    return out
  }
}
