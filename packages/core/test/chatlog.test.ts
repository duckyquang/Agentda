import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ChatLog, openDb } from '../src/index'

// SYNTHETIC: the bots, chats and messages are made up here, and so are the
// tool name and the routine attached to a reply. The log they go into is a
// real SQLite file in a temp folder.

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-chatlog-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
const fresh = () => new ChatLog(openDb(join(dir, `c${n++}.db`)))

// A thread of alternating turns, oldest first: u1, b1, u2, b2, ...
function talk(log: ChatLog, turns: number, text = (who: string, i: number) => `${who}${i}`) {
  for (let i = 1; i <= turns; i++) {
    log.add('bot', 'chat', 'user', text('u', i))
    log.add('bot', 'chat', 'bot', text('b', i))
  }
}

describe('the chat log', () => {
  it('keeps a thread in the order it was said, with whatever was attached to a message', () => {
    const log = fresh()
    const before = Date.now()
    const first = log.add('bot', 'chat', 'user', 'what is on today?')
    log.add('bot', 'chat', 'bot', 'Two meetings.', { tools: ['mcp__gcalendar__list_events'] })
    log.add('bot', 'chat', 'note', 'continuing on gemini-api')

    expect(first).toMatchObject({ bot: 'bot', chat: 'chat', role: 'user', text: 'what is on today?' })
    expect(first.ts).toBeGreaterThanOrEqual(before)
    const all = log.list('bot', 'chat')
    expect(all.map((m) => [m.role, m.text])).toEqual([
      ['user', 'what is on today?'],
      ['bot', 'Two meetings.'],
      ['note', 'continuing on gemini-api'],
    ])
    expect(all[0]).toEqual(first)
    expect(all.map((m) => m.id)).toEqual([first.id, first.id + 1, first.id + 2])
    expect(all[1].meta).toEqual({ tools: ['mcp__gcalendar__list_events'] })
    expect(all[0]).not.toHaveProperty('meta')
  })

  it('still has the thread after a restart, which is the reason it is on disk', () => {
    const path = join(dir, 'restart.db')
    new ChatLog(openDb(path)).add('bot', 'chat', 'user', 'remember this')
    expect(new ChatLog(openDb(path)).list('bot', 'chat').map((m) => m.text)).toEqual(['remember this'])
  })

  it('shows the newest messages of a long thread, still oldest first', () => {
    const log = fresh()
    talk(log, 3)
    expect(log.list('bot', 'chat', 3).map((m) => m.text)).toEqual(['b2', 'u3', 'b3'])
  })

  it('keeps threads apart by bot and by chat, and clears only the one asked for', () => {
    const log = fresh()
    log.add('chief', 'desktop:chief', 'user', 'a')
    log.add('chief', 'desktop:chief', 'bot', 'b')
    log.add('chief', 'tg:42', 'user', 'c')
    log.add('scout', 'desktop:chief', 'user', 'd')

    expect(log.list('chief', 'desktop:chief').map((m) => m.text)).toEqual(['a', 'b'])
    expect(log.clear('chief', 'desktop:chief')).toBe(2)
    expect(log.clear('chief', 'desktop:chief')).toBe(0)
    expect(log.list('chief', 'desktop:chief')).toEqual([])
    expect(log.list('chief', 'tg:42').map((m) => m.text)).toEqual(['c'])
    expect(log.list('scout', 'desktop:chief').map((m) => m.text)).toEqual(['d'])
  })
})

describe('the newest message the chat page counts as unread', () => {
  it('is a reply or a note, never what the person said or how a card ended, and only in the thread asked about', () => {
    const log = fresh()
    expect(log.newest('chief', 'desktop:chief')).toBeNull()
    const reply = log.add('chief', 'desktop:chief', 'bot', 'Two meetings.')
    log.add('chief', 'desktop:chief', 'user', 'thanks')
    log.add('chief', 'desktop:chief', 'note', 'Denied — mcp__gmail__send_message.', { kind: 'approval', approval: 'a1' })
    expect(log.newest('chief', 'desktop:chief')).toBe(reply.id)

    const bare = log.add('chief', 'desktop:chief', 'note', 'continuing on gemini-api')
    expect(log.newest('chief', 'desktop:chief')).toBe(bare.id)
    const warning = log.add('chief', 'desktop:chief', 'note', '(no reply)', { kind: 'warning' })
    expect(log.newest('chief', 'desktop:chief')).toBe(warning.id)

    log.add('chief', 'tg:42', 'bot', 'elsewhere')
    log.add('scout', 'desktop:chief', 'bot', 'not chief')
    expect(log.newest('chief', 'desktop:chief')).toBe(warning.id)
    expect(log.newest('scout', 'desktop:scout')).toBeNull()
  })

  it('leaves out a routine’s note that it was skipped, which waits on nobody, but not a turn’s skip or a routine’s error', () => {
    const log = fresh()
    const routine = { id: 'morning-brief', occurrence: '2026-12-11T13:00:00.000Z' }
    const reply = log.add('chief', 'desktop:chief', 'bot', 'Two meetings.')
    log.add('chief', 'desktop:chief', 'note', '(skipped: missed while this computer was asleep)', { kind: 'skipped', routine })
    expect(log.newest('chief', 'desktop:chief')).toBe(reply.id)

    const capped = log.add('chief', 'desktop:chief', 'note', '(skipped: soft budget reached: 50 turns per day (estimate))', { kind: 'skipped', turn: 't1' })
    expect(log.newest('chief', 'desktop:chief')).toBe(capped.id)
    const failed = log.add('chief', 'desktop:chief', 'note', 'auth: the key was rejected', { kind: 'error', error: 'auth', routine })
    expect(log.newest('chief', 'desktop:chief')).toBe(failed.id)
  })
})

describe('the history a provider replays', () => {
  it('is what the person and the bot said, without the notes written for the person', () => {
    const log = fresh()
    log.add('bot', 'chat', 'user', 'list my open PRs')
    log.add('bot', 'chat', 'note', 'auth: the key was rejected')
    log.add('bot', 'chat', 'user', 'try again')
    log.add('bot', 'chat', 'bot', 'You have two.')
    log.add('bot', 'other-chat', 'user', 'not this thread')

    expect(log.history('bot', 'chat')).toEqual([
      { role: 'user', content: 'list my open PRs' },
      { role: 'user', content: 'try again' },
      { role: 'assistant', content: 'You have two.' },
    ])
  })

  it('keeps the newest turns when the thread is longer than maxMessages, and notes do not use up the count', () => {
    const log = fresh()
    talk(log, 3)
    log.add('bot', 'chat', 'note', 'a note')
    log.add('bot', 'chat', 'note', 'another')
    expect(log.history('bot', 'chat', { maxMessages: 4 }).map((m) => m.content)).toEqual(['u2', 'b2', 'u3', 'b3'])
  })

  it('never opens on an assistant turn, which some APIs reject outright', () => {
    const log = fresh()
    talk(log, 3)
    // The newest three are b2, u3, b3: the cut lands on a reply, so it goes.
    expect(log.history('bot', 'chat', { maxMessages: 3 })).toEqual([
      { role: 'user', content: 'u3' },
      { role: 'assistant', content: 'b3' },
    ])
    expect(log.history('bot', 'chat', { maxMessages: 1 })).toEqual([])
  })

  it('drops the oldest turns first to stay within maxChars', () => {
    const log = fresh()
    talk(log, 3, (who, i) => `${who}${i}`.padEnd(10, '.'))
    // Four turns of ten characters fit in 45; the fifth would not.
    expect(log.history('bot', 'chat', { maxChars: 45 }).map((m) => m.content.slice(0, 2))).toEqual(['u2', 'b2', 'u3', 'b3'])
    expect(log.history('bot', 'chat', { maxChars: 40 }).map((m) => m.content.slice(0, 2))).toEqual(['u2', 'b2', 'u3', 'b3'])
    expect(log.history('bot', 'chat', { maxChars: 39 }).map((m) => m.content.slice(0, 2))).toEqual(['u3', 'b3'])
  })

  it('gives up a turn that is over maxChars on its own, and all before it, rather than replaying part of it', () => {
    const log = fresh()
    log.add('bot', 'chat', 'user', 'an earlier question')
    log.add('bot', 'chat', 'bot', 'an earlier answer')
    log.add('bot', 'chat', 'user', 'x'.repeat(50))
    expect(log.history('bot', 'chat', { maxChars: 40 })).toEqual([])
    // Its reply fits, but with the question gone it would open the history.
    log.add('bot', 'chat', 'bot', 'a short reply')
    expect(log.history('bot', 'chat', { maxChars: 40 })).toEqual([])
    log.add('bot', 'chat', 'user', 'a follow-up')
    expect(log.history('bot', 'chat', { maxChars: 40 })).toEqual([{ role: 'user', content: 'a follow-up' }])
  })

  it('leaves out a blank turn, so one empty message cannot fail every request after it', () => {
    const log = fresh()
    log.add('bot', 'chat', 'user', '  \n')
    log.add('bot', 'chat', 'bot', 'Hello.')
    log.add('bot', 'chat', 'user', 'hi')
    log.add('bot', 'chat', 'bot', '')
    // The blank user turn is gone, so the reply after it would open the
    // history and goes too.
    expect(log.history('bot', 'chat')).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('answers a message sent while the bot was busy with the reply it waited behind in view, and nothing sent after it', () => {
    const log = fresh()
    log.add('bot', 'chat', 'user', 'my name is Ana')
    // Typed before the first reply came back, so it was logged first.
    const second = log.add('bot', 'chat', 'user', 'what is my name?')
    const third = log.add('bot', 'chat', 'user', 'and my surname?')
    log.add('bot', 'chat', 'bot', 'Nice to meet you, Ana.')

    expect(log.history('bot', 'chat', { answering: second.id })).toEqual([
      { role: 'user', content: 'my name is Ana' },
      { role: 'assistant', content: 'Nice to meet you, Ana.' },
    ])
    log.add('bot', 'chat', 'bot', 'Your name is Ana.')
    expect(log.history('bot', 'chat', { answering: third.id }).map((m) => m.content)).toEqual([
      'my name is Ana',
      'what is my name?',
      'Nice to meet you, Ana.',
      'Your name is Ana.',
    ])
  })

  // A routine's reply answers nothing the person typed, and is logged with
  // the line that goes in their place.
  const brief = (log: ChatLog, text: string, heard = 'Morning brief (scheduled)') =>
    log.add('bot', 'chat', 'bot', text, { routine: { id: 'morning-brief', occurrence: '2026-12-11T13:00:00.000Z', heard } })

  it('puts a routine’s line in the person’s place in front of its reply, so a thread that opens on one keeps it', () => {
    const log = fresh()
    brief(log, 'Nothing is waiting on you.')
    log.add('bot', 'chat', 'user', 'thanks')
    log.add('bot', 'chat', 'bot', 'Any time.')
    brief(log, 'One review is waiting.', 'Morning brief (run now)')
    expect(log.history('bot', 'chat')).toEqual([
      { role: 'user', content: 'Morning brief (scheduled)' },
      { role: 'assistant', content: 'Nothing is waiting on you.' },
      { role: 'user', content: 'thanks' },
      { role: 'assistant', content: 'Any time.' },
      { role: 'user', content: 'Morning brief (run now)' },
      { role: 'assistant', content: 'One review is waiting.' },
    ])
  })

  it('keeps two routine replies in a row alternating, and a message of the person’s that got no reply before them', () => {
    const log = fresh()
    log.add('bot', 'chat', 'user', 'is anyone there?')
    brief(log, 'Brief one.')
    brief(log, 'Brief two.')
    expect(log.history('bot', 'chat')).toEqual([
      { role: 'user', content: 'is anyone there?' },
      { role: 'user', content: 'Morning brief (scheduled)' },
      { role: 'assistant', content: 'Brief one.' },
      { role: 'user', content: 'Morning brief (scheduled)' },
      { role: 'assistant', content: 'Brief two.' },
    ])
  })

  it('counts a routine’s line against maxChars with its reply, and keeps or drops the two together', () => {
    const log = fresh()
    log.add('bot', 'chat', 'user', 'hi')
    // 20 characters of reply and 25 of 'Morning brief (scheduled)'.
    brief(log, 'x'.repeat(20))
    expect(log.history('bot', 'chat', { maxChars: 45 }).map((m) => m.content)).toEqual(['Morning brief (scheduled)', 'x'.repeat(20)])
    expect(log.history('bot', 'chat', { maxChars: 44 })).toEqual([])
  })

  it('holds to 40 turns and 24,000 characters unless told otherwise', () => {
    // One speaker throughout, so nothing is dropped for opening on a reply
    // and what comes back is cut by the limits alone.
    const many = fresh()
    for (let i = 1; i <= 50; i++) many.add('bot', 'chat', 'user', `u${i}`)
    expect(many.history('bot', 'chat').map((m) => m.content)).toEqual(Array.from({ length: 40 }, (_, i) => `u${i + 11}`))

    const long = fresh()
    for (let i = 1; i <= 20; i++) long.add('bot', 'chat', 'user', 'x'.repeat(2_000))
    expect(long.history('bot', 'chat')).toHaveLength(12)
  })
})
