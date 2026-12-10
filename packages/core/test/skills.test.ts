import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { loadPersona, loadSkills, readSkill, skillsBriefing } from '../src/index'

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

function bot() {
  const dir = mkdtempSync(join(tmpdir(), 'agentda-skills-'))
  roots.push(dir)
  writeFileSync(join(dir, 'bot.toml'), 'id = "b"\n')
  const add = (name: string, src: string) => {
    mkdirSync(join(dir, 'skills', name), { recursive: true })
    writeFileSync(join(dir, 'skills', name, 'SKILL.md'), src)
  }
  add('weekly-report', '---\nname: weekly-report\ndescription: How to write the Friday status report\n---\n# Weekly report\n1. Pull merged PRs\n2. Summarise')
  add('no-front', '# Expense filing\nFile receipts under the right category.\n')
  mkdirSync(join(dir, 'skills', 'Bad Name'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'Bad Name', 'SKILL.md'), 'x')
  mkdirSync(join(dir, 'skills', 'empty'), { recursive: true })
  return dir
}

describe('skills (S1)', () => {
  it('loads skills with descriptions, skipping bad names and empty folders', () => {
    const dir = bot()
    expect(loadSkills(dir)).toEqual([
      { name: 'no-front', description: 'File receipts under the right category.', path: join(dir, 'skills/no-front/SKILL.md') },
      { name: 'weekly-report', description: 'How to write the Friday status report', path: join(dir, 'skills/weekly-report/SKILL.md') },
    ])
    expect(loadPersona(dir).skills.map((s) => s.name)).toEqual(['no-front', 'weekly-report'])
  })

  it('lists names and descriptions in the briefing, not the bodies', () => {
    const b = skillsBriefing(loadSkills(bot()))
    expect(b).toMatch(/`weekly-report`: How to write the Friday status report/)
    expect(b).toMatch(/skill_read/)
    expect(b).not.toMatch(/Pull merged PRs/)
    expect(skillsBriefing([])).toBe('')
  })

  it('reads a body on demand and refuses traversal', () => {
    const dir = bot()
    expect(readSkill(dir, 'weekly-report')).toBe('# Weekly report\n1. Pull merged PRs\n2. Summarise')
    expect(() => readSkill(dir, '../../etc/passwd')).toThrow(/invalid skill name/)
    expect(() => readSkill(dir, 'missing')).toThrow(/no skill called/)
  })
})
