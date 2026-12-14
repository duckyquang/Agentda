import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { type BotPolicy, defaultPolicy, type Mode } from './gate'
import { loadSkills, type Skill } from './skills'
import { parseTriggers, type Trigger } from './triggers'

// A bot is a directory, not a database row (PRD FR-9): bot.toml + prompt.md +
// memory/*.md. Copy the folder to share the bot; edit the files by hand any time.
export interface Persona {
  id: string
  dir: string
  name: string
  prompt: string
  provider: string // first choice; providers[] is the full ordered chain
  providers: { provider: string; metered?: boolean }[]
  allowMeteredFailover: boolean
  model?: string // for API providers, which model to call
  policy: BotPolicy
  tools: string[] // built-in tool grants (availability only; the gate still runs)
  agentdaTools: boolean // attach Agentda's own MCP server (memory + scoped files)
  browser: boolean // attach browser hands (opt-in: Playwright is a heavy install)
  desktop: boolean // attach a whole Linux desktop in a container (opt-in: needs a container runtime)
  email: boolean // attach IMAP/SMTP hands (opt-in: needs mailbox credentials)
  browserSurface: 'shadow' | 'on-screen'
  scope: string[] // directories the file tools may touch, absolute
  mcpConfig?: string // extra MCP config file, relative to the bot dir
  packs: string[] // tool pack ids this bot uses (PLAN Phase 3)
  // A coordinator may hand work to several bots in one turn and then gets a
  // last turn to make sense of what came back (FR-38). Every hop still counts
  // against the same per-task cap.
  coordinator: boolean
  // Filled in by withPacks(): the servers those packs resolve to, and anything
  // the user needs to hear about them.
  packServers?: Record<string, { command: string; args: string[]; env?: Record<string, string> }>
  packNotices?: string[]
  // `steps` points at a recorded routine file in the bot directory. A routine
  // with one replays that script; a routine without one is a prompt, as before.
  // `tz` is the IANA zone its cron is read in, the machine's when unset.
  routines: {
    id: string
    cron: string
    prompt: string
    enabled: boolean
    steps?: string
    tz?: string
    catchUpMinutes?: number
    readsOnly?: boolean
  }[]
  // Event triggers (webhooks, directory watches): routines started by
  // something happening rather than by the clock.
  triggers: Trigger[]
  // skills/<name>/SKILL.md: how-tos listed in the briefing, loaded on demand.
  skills: Skill[]
  // Coding hands for any provider (packages/mcp-code), rooted at `scope`.
  code: boolean
  quietHours?: { start: number; end: number } // local hours, [start, end)
  dailyTurnCap?: number
  weeklyTurnCap?: number
}

// A bot may name one provider or an ordered chain. Metered entries are marked
// so failover can refuse to spend money without an explicit opt-in (FR-6).
function normalizeChain(cfg: Record<string, any>): { provider: string; metered?: boolean }[] {
  const METERED = /^(anthropic|openai|xai|gemini)-api$/
  const raw = Array.isArray(cfg.providers) && cfg.providers.length ? cfg.providers : [cfg.provider ?? 'claude']
  return raw.map((entry: any) => {
    const provider = typeof entry === 'string' ? entry : String(entry.provider)
    const metered = typeof entry === 'object' && entry.metered !== undefined ? !!entry.metered : METERED.test(provider)
    return { provider, metered }
  })
}

const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

// Server names from an attached MCP config, so their tools can be granted
// without the user listing every tool by hand.
function mcpServerNames(dir: string, cfg: Record<string, any>): string[] {
  if (typeof cfg.mcp_config !== 'string') return []
  const path = join(dir, cfg.mcp_config)
  if (!existsSync(path)) return []
  try {
    return Object.keys(JSON.parse(readFileSync(path, 'utf8')).mcpServers ?? {})
  } catch {
    return []
  }
}

export function loadPersona(dir: string): Persona {
  const cfgPath = join(dir, 'bot.toml')
  if (!existsSync(cfgPath)) throw new Error(`no bot.toml in ${dir}`)
  const cfg = parseToml(readFileSync(cfgPath, 'utf8')) as Record<string, any>
  const id = String(cfg.id ?? dir.split('/').pop())

  const promptPath = join(dir, 'prompt.md')
  const mode: Mode = cfg.mode === 'auto' ? 'auto' : 'ask'
  const base = defaultPolicy(mode)

  return {
    id,
    dir,
    name: String(cfg.name ?? id),
    prompt: existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : '',
    provider: String(Array.isArray(cfg.providers) && cfg.providers.length ? cfg.providers[0].provider ?? cfg.providers[0] : (cfg.provider ?? 'claude')),
    providers: normalizeChain(cfg),
    allowMeteredFailover: cfg.allow_metered_failover === true,
    model: typeof cfg.model === 'string' ? cfg.model : undefined,
    policy: {
      mode,
      // What this bot may touch at all: the built-ins it was given, plus every
      // tool of each MCP server attached to it. Explicit `grants` in bot.toml
      // overrides for finer control (e.g. one tool from a server, not all).
      grants: asStringArray(cfg.grants).length
        ? asStringArray(cfg.grants)
        : [
            ...asStringArray(cfg.tools),
            ...(cfg.agentda_tools !== false ? ['mcp__agentda__*'] : []),
            ...(cfg.browser === true ? ['mcp__browser__*'] : []),
            ...(cfg.desktop === true ? ['mcp__desktop__*'] : []),
            ...(cfg.email === true ? ['mcp__email__*'] : []),
            ...(cfg.code === true ? ['mcp__code__*'] : []),
            ...mcpServerNames(dir, cfg).map((s) => `mcp__${s}__*`),
          ],
      autoApprove: asStringArray(cfg.auto_approve),
      // Callers may extend the always-ask list but never shrink the shell
      // default out of it by omission — dropping it takes an explicit
      // always_ask entry list that simply doesn't include shell patterns.
      alwaysAsk: cfg.always_ask === undefined ? base.alwaysAsk : asStringArray(cfg.always_ask),
    },
    tools: asStringArray(cfg.tools),
    agentdaTools: cfg.agentda_tools !== false,
    browser: cfg.browser === true,
    desktop: cfg.desktop === true,
    email: cfg.email === true,
    browserSurface: cfg.browser_surface === 'on-screen' ? 'on-screen' : 'shadow',
    scope: asStringArray(cfg.scope).map((p) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : resolve(p))),
    mcpConfig: typeof cfg.mcp_config === 'string' ? join(dir, cfg.mcp_config) : undefined,
    packs: asStringArray(cfg.packs),
    coordinator: cfg.coordinator === true,
    triggers: parseTriggers(cfg.triggers, dir),
    skills: loadSkills(dir),
    code: cfg.code === true,
    routines: Array.isArray(cfg.routines)
      ? cfg.routines.map((r: any, i: number) => ({
          id: String(r.id ?? `r${i}`),
          cron: String(r.cron),
          prompt: String(r.prompt),
          enabled: r.enabled !== false,
          steps: typeof r.steps === 'string' ? join(dir, r.steps) : undefined,
          tz: typeof r.tz === 'string' && r.tz ? r.tz : undefined,
          // A day at most: a run days late is the backlog FR-34 rules out.
          catchUpMinutes: typeof r.catch_up_minutes === 'number' && r.catch_up_minutes > 0 ? Math.min(r.catch_up_minutes, 1440) : undefined,
          // A recorded routine replays its steps: no model runs to hold to reads.
          readsOnly: r.reads_only === true && typeof r.steps !== 'string' ? true : undefined,
        }))
      : [],
    quietHours:
      cfg.quiet_hours && typeof cfg.quiet_hours.start === 'number' && typeof cfg.quiet_hours.end === 'number'
        ? { start: cfg.quiet_hours.start, end: cfg.quiet_hours.end }
        : undefined,
    dailyTurnCap: typeof cfg.daily_turn_cap === 'number' ? cfg.daily_turn_cap : undefined,
    weeklyTurnCap: typeof cfg.weekly_turn_cap === 'number' ? cfg.weekly_turn_cap : undefined,
  }
}

export function loadPersonas(botsDir: string): Persona[] {
  if (!existsSync(botsDir)) return []
  return readdirSync(botsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(botsDir, e.name, 'bot.toml')))
    .map((e) => loadPersona(join(botsDir, e.name)))
}

// Memory is plain Markdown in the bot's directory: the user can open and edit it
// like any file, and it survives everything (FR-25).
export function memoryDir(p: Persona): string {
  const d = join(p.dir, 'memory')
  mkdirSync(d, { recursive: true })
  return d
}

export function readMemory(p: Persona): string {
  const d = memoryDir(p)
  return readdirSync(d)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => `## ${f}\n${readFileSync(join(d, f), 'utf8').trim()}`)
    .join('\n\n')
    .trim()
}

export function writeMemory(p: Persona, file: string, content: string): { path: string; before: string } {
  if (!/^[\w.-]+$/.test(file) || file.includes('..')) throw new Error(`invalid memory file name: ${file}`)
  const name = file.endsWith('.md') ? file : `${file}.md`
  const path = join(memoryDir(p), name)
  const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
  writeFileSync(path, content)
  return { path, before }
}

// Mode changes persist by rewriting the one line in bot.toml, so what the user
// sees in the file is always the truth (NFR-7). setConfigValues refuses a
// switch that would leave the file unable to load, or the bot's mode as it was.
export function setPersonaMode(p: Persona, mode: Mode): void {
  setConfigValues(join(p.dir, 'bot.toml'), { mode })
  p.policy.mode = mode
}

// --- Persona management (PLAN Phase 2) ---------------------------------------
//
// A bot is a directory, so creating and editing one is file work, not database
// work. Edits are made line by line rather than by re-serialising the TOML,
// because bot.toml is a file the user also opens and comments; a round-trip
// through a TOML writer would silently eat their comments and reorder
// everything the first time they touched a toggle in the desktop app.

export interface PersonaPatch {
  name?: string
  mode?: Mode
  providers?: string[]
  model?: string | null
  allowMeteredFailover?: boolean
  agentdaTools?: boolean
  browser?: boolean
  browserSurface?: 'shadow' | 'on-screen'
  email?: boolean
  scope?: string[]
  autoApprove?: string[]
  alwaysAsk?: string[]
  dailyTurnCap?: number | null
  weeklyTurnCap?: number | null
  packs?: string[]
  prompt?: string
}

const tomlValue = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map((x) => tomlValue(x)).join(', ')}]`
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'boolean') return String(v)
  // NaN and Infinity have TOML spellings that mean something else entirely, and
  // a bad number here would leave bot.toml unparseable — which makes the bot
  // vanish on the next reload.
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  throw new Error(`cannot write ${typeof v} to bot.toml`)
}

// How many lines the value starting on line `at` takes up. People write a long
// array one item to a line, and replacing only its first line leaves the rest
// behind as a file that no longer parses. Brackets inside strings and comments
// are stepped over, not counted.
function valueLines(lines: string[], at: number): number {
  let depth = 0
  for (let i = at; i < lines.length; i++) {
    for (const [tok] of lines[i].matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|#.*|[[\]]/g)) {
      if (tok === '[') depth++
      else if (tok === ']') depth--
    }
    if (depth <= 0) return i - at + 1
  }
  return 1
}

// Replaces top-level keys in place, appending the ones that are missing ABOVE
// the first table header — an appended key after `[[routines]]` would silently
// become part of that routine instead of the bot.
export function setConfigValues(cfgPath: string, values: Record<string, unknown>): void {
  const src = readFileSync(cfgPath, 'utf8')
  // The bot's own keys, as the parser sees them. A line that sets a key the
  // bot does not have belongs to a routine or a trigger, and stays as it is.
  let was: Record<string, unknown> | undefined
  try {
    was = parseToml(src)
  } catch {
    // A file that no longer parses is patched by name, as it always was: the
    // patch may be what mends it.
  }
  const own = was && Object.keys(was)
  let lines = src.split('\n')
  for (const [key, value] of Object.entries(values)) {
    // A value the bot already has is not written again: the check below passes
    // such a write whichever line it changed.
    if (was && isDeepStrictEqual(was[key], value ?? undefined)) continue
    const at = !own || own.includes(key) ? lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l)) : -1
    if (value === null || value === undefined) {
      if (at >= 0) lines.splice(at, valueLines(lines, at))
      continue
    }
    const rendered = `${key} = ${tomlValue(value)}`
    if (at >= 0) {
      lines.splice(at, valueLines(lines, at), rendered)
    } else {
      const firstTable = lines.findIndex((l) => /^\s*\[/.test(l))
      lines.splice(firstTable === -1 ? lines.length : firstTable, 0, rendered)
    }
  }
  // Keep the file tidy when keys are inserted next to a trailing blank line.
  while (lines.length > 1 && lines.at(-1) === '' && lines.at(-2) === '') lines.pop()
  const next = lines.join('\n')
  // A line the match above misses, a key in quotes say, gets the key set twice,
  // and a bot.toml that no longer parses takes every bot with it on the next
  // start. A file that loaded is left as it was instead.
  if (own) {
    let after: Record<string, unknown>
    try {
      after = parseToml(next)
    } catch (e) {
      throw new Error(`${cfgPath} would no longer load after this change, so nothing was written: make it in that file by hand (${(e as Error).message.split('\n')[0]})`)
    }
    // The first line that starts with the key may be a routine's, or may sit in
    // a multi-line string, and then the bot's own value is left as it was.
    const missed = Object.keys(values).find((k) => JSON.stringify(after[k]) !== JSON.stringify(values[k] ?? undefined))
    if (missed) throw new Error(`${cfgPath} sets ${missed} where this can't change it, so nothing was written: make it in that file by hand`)
  }
  writeFileSync(cfgPath, next)
}

const PATCH_KEYS: Record<keyof PersonaPatch, string> = {
  name: 'name',
  mode: 'mode',
  providers: 'providers',
  model: 'model',
  allowMeteredFailover: 'allow_metered_failover',
  agentdaTools: 'agentda_tools',
  browser: 'browser',
  browserSurface: 'browser_surface',
  email: 'email',
  scope: 'scope',
  autoApprove: 'auto_approve',
  alwaysAsk: 'always_ask',
  dailyTurnCap: 'daily_turn_cap',
  weeklyTurnCap: 'weekly_turn_cap',
  packs: 'packs',
  prompt: 'prompt', // handled separately: prompt.md, not a config key
}

export function updatePersona(p: Persona, patch: PersonaPatch): Persona {
  const values: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch)) {
    const configKey = PATCH_KEYS[key as keyof PersonaPatch]
    // The patch arrives over HTTP, so anything not on the list is dropped
    // rather than written out as a config key nobody recognises.
    if (!configKey || key === 'prompt' || value === undefined) continue
    values[configKey] = value
  }
  // A bot.toml may list its chain as [[providers]] tables, the key quoted or
  // not. A providers line written above them sets the key twice, and the file
  // then fails to load, taking every bot with it on the next start. A chain
  // sent as it stands is left alone and the rest saved; only a different one
  // is refused, before anything is written. A spelling this misses, such as
  // an escaped key, is refused by setConfigValues instead, changed or not,
  // with a vaguer message.
  const cfg = join(p.dir, 'bot.toml')
  if (values.providers !== undefined && /^\s*\[\[\s*(["']?)providers\1\s*\]\]/m.test(readFileSync(cfg, 'utf8'))) {
    if (JSON.stringify(values.providers) !== JSON.stringify(p.providers.map((x) => x.provider))) {
      throw new Error(`${cfg} lists the providers as [[providers]] tables, which cannot be changed from here: edit that file, or replace the tables with one providers = [...] line`)
    }
    delete values.providers
  }
  // Packs are ticked on the bot as last read, p. Sent over a list changed in
  // bot.toml by hand since, they would undo that, so they are refused until
  // the bots are read again.
  if (values.packs !== undefined) {
    let now: string[] | undefined
    try {
      now = loadPersona(p.dir).packs
    } catch {
      // Patched by name, as setConfigValues does: the patch may mend it.
    }
    if (now && !isDeepStrictEqual(now, p.packs)) throw new Error(`${cfg} lists other packs than when the bots were last read: reload them, then tick the packs again`)
  }
  // bot.toml first: setConfigValues refuses a value TOML can't hold, or a file
  // that would no longer load, before writing it, and an edit that was refused
  // must not change the prompt either.
  if (Object.keys(values).length) setConfigValues(cfg, values)
  if (patch.prompt !== undefined) writeFileSync(join(p.dir, 'prompt.md'), patch.prompt)
  return loadPersona(p.dir)
}

export const VALID_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

export function createPersona(botsDir: string, spec: { id: string; name?: string } & PersonaPatch): Persona {
  // The id becomes a directory name and is matched against message text, so it
  // stays boring on purpose.
  if (!VALID_ID.test(spec.id)) throw new Error('bot id must be lowercase letters, digits or dashes (max 32)')
  const dir = join(botsDir, spec.id)
  if (existsSync(join(dir, 'bot.toml'))) throw new Error(`a bot called ${spec.id} already exists`)
  const fresh = !existsSync(dir)
  mkdirSync(join(dir, 'memory'), { recursive: true })
  try {
    writeFileSync(
      join(dir, 'bot.toml'),
      [`id = "${spec.id}"`, `name = ${JSON.stringify(spec.name ?? spec.id)}`, 'mode = "ask"', ''].join('\n'),
    )
    writeFileSync(join(dir, 'prompt.md'), spec.prompt ?? `You are ${spec.name ?? spec.id}.\n`)
    // Every bot starts in Ask. Auto is the panel's toggle, which says what it means first.
    const { id, mode: _mode, ...patch } = spec
    return updatePersona(loadPersona(dir), patch)
  } catch (err) {
    // Left behind, a bot.toml is a bot on the next reload, on claude.
    if (fresh) rmSync(dir, { recursive: true, force: true })
    else rmSync(join(dir, 'bot.toml'), { force: true })
    throw err
  }
}

// Gives the user a bot that was written ahead of time, as their own copy to
// edit. Only the four things that make up a bot are taken: a template folder
// someone has run a bot out of also holds that bot's browser profile and undo
// history, and those are not part of what a bot is.
export function installPersona(templateDir: string, botsDir: string): Persona {
  const { id } = loadPersona(templateDir)
  if (!VALID_ID.test(id)) throw new Error('bot id must be lowercase letters, digits or dashes (max 32)')
  const dir = join(botsDir, id)
  if (existsSync(dir)) throw new Error(`a bot called ${id} already exists`)
  mkdirSync(dir, { recursive: true })
  try {
    for (const part of ['bot.toml', 'prompt.md', 'memory', 'skills']) {
      if (existsSync(join(templateDir, part))) cpSync(join(templateDir, part), join(dir, part), { recursive: true })
    }
    const p = loadPersona(dir)
    // Every bot starts in Ask, whatever the template it came from says.
    if (p.policy.mode === 'auto') {
      const tpl = join(templateDir, 'bot.toml')
      try {
        setPersonaMode(p, 'ask')
      } catch (e) {
        // The copy is taken away below, so the reason names the template, which
        // has the same lines.
        throw new Error(`${tpl} could not be put in Ask: set mode = "ask" in it by hand (${(e as Error).message.replaceAll(join(dir, 'bot.toml'), tpl)})`)
      }
    }
    return p
  } catch (err) {
    // Left behind, a copy that never got to Ask is a bot in Auto on the next reload.
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

// Deleting a bot deletes its memory, which is the user's own writing and the
// one thing here that cannot be regenerated. So this moves the directory into
// a trash folder instead: reversible with `mv`, and gone whenever they say so.
export function archivePersona(botsDir: string, p: Persona, stamp = new Date().toISOString().replace(/[:.]/g, '-')): string {
  const resolvedBots = resolve(botsDir)
  const dir = resolve(p.dir)
  if (dir !== join(resolvedBots, p.id) || !existsSync(join(dir, 'bot.toml'))) {
    throw new Error(`refusing to archive ${dir}: not a bot directory inside ${resolvedBots}`)
  }
  const trash = join(resolvedBots, '.trash')
  mkdirSync(trash, { recursive: true })
  const dest = join(trash, `${p.id}-${stamp}`)
  renameSync(dir, dest)
  return dest
}

// What loadPersona reads of a routine.
const ROUTINE_KEYS = ['id', 'cron', 'prompt', 'enabled', 'steps', 'tz', 'catch_up_minutes', 'reads_only']

const byHand = (cfgPath: string) => new Error(`${cfgPath} would change more than this routine, so nothing was written: make the change in that file by hand`)

// Adds a routine to the end of bot.toml, leaving every byte before it alone.
// A recorded routine arrives disabled: it has a schedule and a script, and it
// runs when the human says so and not before. A note goes right under it as
// comments, which removeRoutine takes out with it.
export function appendRoutine(
  p: Persona,
  routine: { id: string; cron: string; prompt: string; steps?: string; enabled?: boolean; tz?: string; catchUpMinutes?: number; readsOnly?: boolean },
  note: string[] = [],
): Persona {
  if (!/^[\w-]+$/.test(routine.id)) throw new Error('routine id must be letters, digits, dashes or underscores')
  const cfgPath = join(p.dir, 'bot.toml')
  const before = readFileSync(cfgPath, 'utf8')
  // As TOML reads it, so an id in single quotes is the same id.
  let cfg: Record<string, any> = {}
  try {
    cfg = parseToml(before) as Record<string, any>
  } catch {
    // Refused below: with the routine added, it won't read either.
  }
  if (Array.isArray(cfg.routines) && cfg.routines.some((r) => r?.id === routine.id)) throw new Error(`${p.id} already has a routine called ${routine.id}`)
  const block = [
    '[[routines]]',
    `id = ${JSON.stringify(routine.id)}`,
    `cron = ${JSON.stringify(routine.cron)}`,
    ...(routine.tz ? [`tz = ${JSON.stringify(routine.tz)}`] : []),
    `prompt = ${JSON.stringify(routine.prompt)}`,
    ...(routine.steps ? [`steps = ${JSON.stringify(routine.steps)}`] : []),
    ...(routine.catchUpMinutes ? [`catch_up_minutes = ${tomlValue(routine.catchUpMinutes)}`] : []),
    ...(routine.readsOnly ? ['reads_only = true'] : []),
    `enabled = ${routine.enabled === true}`,
    ...note.map((line) => `# ${line}`),
    '',
  ].join('\n')
  // After a blank line, so the comments that end the file stay with what they
  // follow: right above the header, they would be taken for its own.
  const next = before + (before.endsWith('\n') ? '\n' : '\n\n') + block
  // Routines written inline, as routines = [...], can't take a table after
  // them: the file would no longer load.
  try {
    parseToml(next)
  } catch {
    throw byHand(cfgPath)
  }
  writeFileSync(cfgPath, next)
  return loadPersona(p.dir)
}

// Which lines of a TOML file start inside a multi-line string. A line of a
// prompt can read as a key, a comment or a table header, and is none of them.
function insideStrings(src: string): boolean[] {
  const inside = src.split('\n').map(() => false)
  for (const m of src.matchAll(/"""(?:[^\\]|\\[\s\S])*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#.*/g)) {
    const from = src.slice(0, m.index).split('\n').length
    for (let i = from; i < from + m[0].split('\n').length - 1; i++) inside[i] = true
  }
  return inside
}

// The one [[routines]] table in bot.toml with this id: its header, its id line,
// and where it ends, at the next header or the end of the file. A routine in an
// inline array has no table to edit, and of two with one id there is no
// telling which the person meant, so both are left to them.
function routineTable(p: Persona, id: string) {
  const cfgPath = join(p.dir, 'bot.toml')
  const src = readFileSync(cfgPath, 'utf8')
  const cfg = parseToml(src) as Record<string, any>
  const at = Array.isArray(cfg.routines) ? cfg.routines.findIndex((r: any) => r?.id === id) : -1
  if (at < 0) throw new Error(`${p.id} has no routine called ${id}`)
  const lines = src.split('\n')
  const inside = insideStrings(src)
  const tables: { header: number; idLine: number; end: number }[] = []
  for (let header = 0; header < lines.length; header++) {
    if (inside[header] || !/^\s*\[\[\s*routines\s*\]\]/.test(lines[header])) continue
    let end = header + 1
    while (end < lines.length && (inside[end] || !/^\s*\[/.test(lines[end]))) end++
    const idLine = lines.findIndex((l, i) => i > header && i < end && !inside[i] && /^\s*id\s*=\s*(["'])(.*?)\1/.exec(l)?.[2] === id)
    if (idLine >= 0) tables.push({ header, idLine, end })
  }
  if (tables.length !== 1) {
    throw new Error(`${cfgPath} has ${tables.length ? 'more than one' : 'no'} [[routines]] table for ${id}, so nothing was written: make the change in that file by hand`)
  }
  return { cfgPath, cfg, at, lines, inside, ...tables[0] }
}

// The lines were found by matching, and a match can be wrong, so the file is
// written only if it then reads as `want`: what it held, with this one change.
function writeRoutines(cfgPath: string, lines: string[], want: unknown): void {
  const next = lines.join('\n')
  let same = false
  try {
    same = isDeepStrictEqual(parseToml(next), want)
  } catch {
    // A result that no longer parses is refused like any other.
  }
  if (!same) throw byHand(cfgPath)
  writeFileSync(cfgPath, next)
}

// The chat page turns the morning brief on and off and moves it with this.
// Each line is changed where it is, as setConfigValues does with the bot's own
// keys, so the person's comments and layout stay theirs.
export function setRoutine(p: Persona, id: string, change: { cron?: string; tz?: string; enabled?: boolean }): Persona {
  const t = routineTable(p, id)
  const missing: string[] = []
  for (const key of ['cron', 'tz', 'enabled'] as const) {
    const value = change[key]
    if (value === undefined) continue
    t.cfg.routines[t.at][key] = value
    const at = t.lines.findIndex((l, i) => i > t.header && i < t.end && !t.inside[i] && new RegExp(`^\\s*${key}\\s*=`).test(l))
    if (at < 0) missing.push(`${key} = ${tomlValue(value)}`)
    // Only the value, so a comment after it stays.
    else t.lines[at] = t.lines[at].replace(/^(\s*\w+\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s#]*)/, (_, lead) => lead + tomlValue(value))
  }
  t.lines.splice(t.idLine + 1, 0, ...missing)
  writeRoutines(t.cfgPath, t.lines, t.cfg)
  return loadPersona(p.dir)
}

// Takes a routine out with the comments right above its header and the blank
// line above those, and the comments right after its last line. Comments
// right above the next header are that table's, and a note further down, past
// a blank line, is the person's.
export function removeRoutine(p: Persona, id: string): Persona {
  const { cfgPath, cfg, at, lines, inside, header, end } = routineTable(p, id)
  // A key no routine reads is most likely a setting of the bot's own, added at
  // the end of the file and so read as the last routine's: it would go too.
  if (Object.keys(cfg.routines[at]).some((k) => !ROUTINE_KEYS.includes(k))) throw byHand(cfgPath)
  // Of a string's lines, only its last, with the closing quotes, can sit at the
  // edge of a walk: it may start with #, but is never blank.
  const comment = (i: number) => !inside[i] && /^\s*#/.test(lines[i])
  const blank = (i: number) => !lines[i].trim()
  let from = header
  while (from > 0 && comment(from - 1)) from--
  if (from > 0 && blank(from - 1)) from--
  // The id line is neither, so the table's last line is found at worst there.
  let last = end - 1
  while (comment(last) || blank(last)) last--
  let to = last + 1
  while (to < end && comment(to)) to++
  if (to === end && end < lines.length) to = last + 1
  lines.splice(from, to - from)
  cfg.routines.splice(at, 1)
  if (!cfg.routines.length) delete cfg.routines
  writeRoutines(cfgPath, lines, cfg)
  return loadPersona(p.dir)
}

