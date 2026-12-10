import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { SessionStore } from '../src/store'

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
  store.taint('a', 'c') // a second read in it changes nothing
  store.taint('a', 'other')
  expect(store.tainted('a', 'c')).toBe(true)
  expect(store.tainted('b', 'c')).toBe(false) // each bot's own
  store.close()

  // Through a restart, a stale session dropped and a new one saved, since the
  // rest of the conversation is still there.
  store = new SessionStore(path)
  store.clear('a', 'c', 'claude')
  store.set('a', 'c', 'claude', 's4')
  expect(store.tainted('a', 'c')).toBe(true)

  store.forget('c')
  expect(store.tainted('a', 'c')).toBe(false)
  expect(store.get('a', 'c', 'claude')).toBeUndefined()
  expect(store.get('b', 'c', 'codex')).toBeUndefined()
  expect(store.get('a', 'other', 'claude')).toBe('s3')
  expect(store.tainted('a', 'other')).toBe(true)
  store.close()
})
