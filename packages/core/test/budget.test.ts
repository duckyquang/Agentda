import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkBudget, inQuietHours, recordTurn } from '../src/budget'
import { openDb } from '../src/db'

// Made in beforeAll: a file whose tests are all skipped never runs its afterAll.
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentda-budget-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
const db = () => openDb(join(dir, `b${n++}.db`))

describe('usage guardrails', () => {
  it('stops scheduled work at the soft window budget', () => {
    const d = db()
    expect(checkBudget(d, 'b', { perWindow: 2 }).ok).toBe(true)
    recordTurn(d, 'b')
    recordTurn(d, 'b')
    const v = checkBudget(d, 'b', { perWindow: 2 })
    expect(v.ok).toBe(false)
    expect(!v.ok && v.reason).toContain('estimate') // never claim it's the vendor's real metering
  })

  it('counts per bot, not globally', () => {
    const d = db()
    recordTurn(d, 'noisy')
    recordTurn(d, 'noisy')
    expect(checkBudget(d, 'quiet', { perWindow: 1 }).ok).toBe(true)
  })

  it('quiet hours block, including across midnight', () => {
    const d = db()
    const at = (h: number) => new Date(2026, 0, 1, h, 0, 0)
    expect(checkBudget(d, 'b', { quietHours: { start: 22, end: 7 } }, at(23)).ok).toBe(false)
    expect(checkBudget(d, 'b', { quietHours: { start: 22, end: 7 } }, at(3)).ok).toBe(false)
    expect(checkBudget(d, 'b', { quietHours: { start: 22, end: 7 } }, at(12)).ok).toBe(true)
    expect(checkBudget(d, 'b', { quietHours: { start: 9, end: 17 } }, at(12)).ok).toBe(false)
  })

  // The chat page holds a brief's next runs to the same rule, by the hour alone.
  it('counts an hour as quiet from the start up to the end, on both sides of midnight', () => {
    const quiet = (q: { start: number; end: number }, ...hours: number[]) => hours.filter((h) => inQuietHours(h, q))
    expect(quiet({ start: 23, end: 7 }, 22, 23, 0, 6, 7)).toEqual([23, 0, 6])
    expect(quiet({ start: 9, end: 17 }, 8, 9, 16, 17)).toEqual([9, 16])
    // The same hour twice is no quiet hours at all, not the whole day.
    expect(quiet({ start: 8, end: 8 }, 0, 8, 23)).toEqual([])
  })
})
