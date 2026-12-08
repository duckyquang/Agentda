import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Skills: reusable know-how a bot loads only when it needs it.
//
// A skill is a folder in the bot's directory, skills/<name>/SKILL.md, with a
// short front-matter header naming it and saying when to use it. The bot's
// briefing lists every skill's name and description — a line each — and the
// full text is fetched on demand with mcp__agentda__skill_read. That keeps the
// prompt small however many skills a bot accumulates, and the files are plain
// Markdown the human can write, read and share like everything else here.

export interface Skill {
  name: string
  description: string
  path: string
}

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

export function safeSkillName(name: string): string {
  if (!NAME.test(name)) throw new Error(`invalid skill name: ${name} (lowercase letters, digits and -)`)
  return name
}

function frontMatter(src: string): { meta: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(src)
  if (!m) return { meta: {}, body: src }
  const meta: Record<string, string> = {}
  for (const line of m[1].split('\n')) {
    const kv = /^(\w+):\s*(.*)$/.exec(line)
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim()
  }
  return { meta, body: m[2] }
}

export function loadSkills(botDir: string): Skill[] {
  const root = join(botDir, 'skills')
  if (!existsSync(root)) return []
  const out: Skill[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || !NAME.test(e.name)) continue
    const path = join(root, e.name, 'SKILL.md')
    if (!existsSync(path)) continue
    const { meta, body } = frontMatter(readFileSync(path, 'utf8'))
    const description = meta.description || body.trim().split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim() || ''
    out.push({ name: meta.name && NAME.test(meta.name) ? meta.name : e.name, description: description.slice(0, 300), path })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function readSkill(botDir: string, name: string): string {
  const skill = loadSkills(botDir).find((s) => s.name === safeSkillName(name))
  if (!skill) throw new Error(`no skill called ${name}`)
  return frontMatter(readFileSync(skill.path, 'utf8')).body.trim()
}

export function skillsBriefing(skills: Skill[]): string {
  if (!skills.length) return ''
  return [
    '# Your skills',
    'Load a skill with `mcp__agentda__skill_read` before doing the task it covers. Each is a short how-to you or your human wrote.',
    ...skills.map((s) => `- \`${s.name}\`: ${s.description}`),
  ].join('\n')
}
