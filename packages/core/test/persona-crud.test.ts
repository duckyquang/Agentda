import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import {
  appendRoutine,
  archivePersona,
  createPersona,
  installPersona,
  loadPersona,
  loadPersonas,
  type Persona,
  readMemory,
  removeRoutine,
  setConfigValues,
  setPersonaMode,
  setRoutine,
  updatePersona,
  writeMemory,
} from '../src/index'

// SYNTHETIC: every bot here is made up in a temp folder, its bot.toml written
// by hand, apart from the shipped examples copied in from examples/bots and
// the assistant from bots/assistant.

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const tmp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
const botsDir = () => tmp('agentda-bots-')
const examples = fileURLToPath(new URL('../../../examples/bots', import.meta.url))

describe('creating and editing a bot from the app', () => {
  it('creates a directory a human can read, and loads it straight back', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'scout', name: 'Scout', browser: true, providers: ['codex', 'claude'] })
    expect(p.name).toBe('Scout')
    expect(p.browser).toBe(true)
    expect(p.providers.map((x) => x.provider)).toEqual(['codex', 'claude'])
    expect(existsSync(join(bots, 'scout', 'prompt.md'))).toBe(true)
    expect(loadPersonas(bots).map((x) => x.id)).toEqual(['scout'])
  })

  it('refuses ids that would not survive being a directory name or a mention', () => {
    const bots = botsDir()
    for (const id of ['../evil', 'Has Spaces', '', 'UPPER']) {
      expect(() => createPersona(bots, { id }), id).toThrow()
    }
    createPersona(bots, { id: 'chief' })
    expect(() => createPersona(bots, { id: 'chief' })).toThrow(/already exists/)
  })

  it('keeps the comments and layout the user wrote', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const cfg = join(bots, 'chief', 'bot.toml')
    writeFileSync(cfg, '# my notes bot\nid = "chief"\nname = "Chief"\nmode = "ask"\n\n# runs every morning\n[[routines]]\nid = "am"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n')

    updatePersona(loadPersona(join(bots, 'chief')), { mode: 'auto', browser: true })
    const after = readFileSync(cfg, 'utf8')
    expect(after).toContain('# my notes bot')
    expect(after).toContain('# runs every morning')
    expect(after).toContain('mode = "auto"')
    // The new key must land above the routine table, or it silently becomes
    // part of the routine instead of the bot.
    expect(after.indexOf('browser = true')).toBeLessThan(after.indexOf('[[routines]]'))
    const reloaded = loadPersona(join(bots, 'chief'))
    expect(reloaded.routines).toHaveLength(1)
    expect(reloaded.browser).toBe(true)
  })

  it('writes the prompt to prompt.md, not into the config', () => {
    const bots = botsDir()
    const p = updatePersona(createPersona(bots, { id: 'chief' }), { prompt: 'You are terse.' })
    expect(p.prompt).toBe('You are terse.')
    expect(readFileSync(join(bots, 'chief', 'bot.toml'), 'utf8')).not.toContain('You are terse')
  })

  it('clears a value by patching it to null', () => {
    const bots = botsDir()
    const p = updatePersona(createPersona(bots, { id: 'chief' }), { model: 'llama3.1:8b', dailyTurnCap: 20 })
    expect(p.model).toBe('llama3.1:8b')
    expect(updatePersona(p, { model: null, dailyTurnCap: null }).model).toBeUndefined()
  })

  it('archives instead of deleting, because memory is the user\'s own writing', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    writeFileSync(join(p.dir, 'memory', 'notes.md'), 'remember this')
    const dest = archivePersona(bots, p, 'stamp')
    expect(loadPersonas(bots)).toEqual([])
    expect(readFileSync(join(dest, 'memory', 'notes.md'), 'utf8')).toBe('remember this')
  })

  it('refuses to archive anything that is not a bot directory under the bots folder', () => {
    const bots = botsDir()
    const elsewhere = createPersona(botsDir(), { id: 'chief' })
    expect(() => archivePersona(bots, elsewhere)).toThrow(/refusing/)
  })

  it('does not confuse a key with one that merely starts the same', () => {
    const bots = botsDir()
    const cfg = join(bots, 'chief', 'bot.toml')
    createPersona(bots, { id: 'chief' })
    setConfigValues(cfg, { model: 'a', model_notes: 'b' })
    setConfigValues(cfg, { model: 'c' })
    const src = readFileSync(cfg, 'utf8')
    expect(src).toContain('model = "c"')
    expect(src).toContain('model_notes = "b"')
  })

  it('edits the bot\'s own key, not one of the same name inside a routine', () => {
    const bots = botsDir()
    const cfg = join(bots, 'chief', 'bot.toml')
    createPersona(bots, { id: 'chief' })
    // The bot has no name line, so it goes by its id. The routine's label is
    // a key the loader ignores, and it is the user's to keep.
    const routine = '[[routines]]\nid = "am"\nname = "Morning brief"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n'
    const written = `id = "chief"\nmode = "ask"\n\n${routine}`
    writeFileSync(cfg, written)

    expect(updatePersona(loadPersona(join(bots, 'chief')), { name: 'Chief of Staff' }).name).toBe('Chief of Staff')
    expect(readFileSync(cfg, 'utf8')).toBe(`id = "chief"\nmode = "ask"\n\nname = "Chief of Staff"\n${routine}`)

    setConfigValues(cfg, { name: null })
    expect(readFileSync(cfg, 'utf8')).toBe(written)
    // Nothing of the bot's is left to clear, and the routine's is not it.
    setConfigValues(cfg, { name: null })
    expect(readFileSync(cfg, 'utf8')).toBe(written)
  })

  it('still mends a line the user broke by hand, though the file no longer parses', () => {
    const bots = botsDir()
    const cfg = join(bots, 'chief', 'bot.toml')
    const p = createPersona(bots, { id: 'chief' })
    // A model typed without its quotes. The daemon holds the bot as it loaded
    // it, so the app can still send the edit that puts the line right.
    writeFileSync(cfg, 'id = "chief"\nmodel = llama3.1:8b\n')
    expect(() => loadPersona(join(bots, 'chief'))).toThrow()

    expect(updatePersona(p, { model: 'llama3.1:8b' }).model).toBe('llama3.1:8b')
    expect(readFileSync(cfg, 'utf8')).toBe('id = "chief"\nmodel = "llama3.1:8b"\n')
  })

  it('still saves an edit to a file the user broke by hand, though the file stays broken', () => {
    const bots = botsDir()
    const cfg = join(bots, 'chief', 'bot.toml')
    createPersona(bots, { id: 'chief' })
    writeFileSync(cfg, 'id = "chief"\nmode = "ask"\nmodel = llama3.1:8b\n')
    setConfigValues(cfg, { mode: 'auto' })
    expect(readFileSync(cfg, 'utf8')).toBe('id = "chief"\nmode = "auto"\nmodel = llama3.1:8b\n')
  })

  it('replaces the whole of an array the user spread over several lines', () => {
    // Both shipped examples write auto_approve one tool to a line. Replacing
    // only the line that opens the array left the rest behind, and a bot.toml
    // that no longer parsed.
    for (const id of ['scout', 'coder']) {
      const bots = botsDir()
      cpSync(join(examples, id), join(bots, id), { recursive: true })
      const before = loadPersona(join(bots, id))
      expect(before.policy.autoApprove.length, id).toBeGreaterThan(1)

      const after = updatePersona(before, { autoApprove: ['mcp__agentda__memory_read'] })
      expect(after.policy.autoApprove, id).toEqual(['mcp__agentda__memory_read'])
      expect(after.policy.alwaysAsk, id).toEqual(before.policy.alwaysAsk)
      expect(after.dailyTurnCap, id).toBe(before.dailyTurnCap)
    }
  })

  it('finds where such an array really ends, whatever brackets sit in its strings and comments', () => {
    const bots = botsDir()
    const cfg = join(bots, 'chief', 'bot.toml')
    createPersona(bots, { id: 'chief' })
    writeFileSync(
      cfg,
      [
        'id = "chief"',
        'auto_approve = [',
        '  "mcp__odd__[tool]",  # a ] in a comment, and an apostrophe: don\'t',
        "  'mcp__lit]eral',",
        '  "mcp__esc\\"aped]",',
        ']',
        'scope = [ # and a [ in this one',
        '  "/tmp/a",',
        ']',
        'mode = "auto" # stays',
        '',
      ].join('\n'),
    )
    expect(loadPersona(join(bots, 'chief')).policy.autoApprove).toHaveLength(3)

    setConfigValues(cfg, { auto_approve: ['mcp__agentda__memory_read'], scope: null })
    expect(readFileSync(cfg, 'utf8')).toBe('id = "chief"\nauto_approve = ["mcp__agentda__memory_read"]\nmode = "auto" # stays\n')
  })

  it('drops patch keys it does not recognise instead of writing them out', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    updatePersona(p, { name: 'Chief', ...({ evil: 'x', __proto__: 'y' } as object) })
    const src = readFileSync(join(bots, 'chief', 'bot.toml'), 'utf8')
    expect(src).toContain('name = "Chief"')
    expect(src).not.toContain('evil')
    expect(src).not.toContain('undefined')
  })

  it('refuses a value TOML cannot hold, and changes nothing when it does', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const before = readFileSync(join(bots, 'chief', 'bot.toml'), 'utf8')
    // NaN spells something else in TOML; writing it would leave the file
    // unparseable and the bot would vanish on the next reload.
    expect(() => updatePersona(p, { dailyTurnCap: Number.NaN, prompt: 'changed' })).toThrow()
    expect(readFileSync(join(bots, 'chief', 'bot.toml'), 'utf8')).toBe(before)
    expect(readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8')).not.toBe('changed')
    expect(loadPersona(join(bots, 'chief')).id).toBe('chief')
  })

  // A chain as a person may write it by hand. No shipped bot writes these.
  const tables = (header = '[[providers]]') =>
    `id = "chief"\nmode = "ask"\n\n${header}\nprovider = "claude"\n\n${header}\nprovider = "ollama"\nmetered = true\n`

  it('refuses to change a chain written as [[providers]] tables, and writes nothing, since a providers line above them would not load', () => {
    // The same tables, spaced, quoted or indented as TOML allows.
    for (const header of ['[[providers]]', '[[ providers ]]', '[["providers"]]', "[['providers']]", '  [[providers]]', '\t[[ providers ]]']) {
      const bots = botsDir()
      const p = createPersona(bots, { id: 'chief' })
      const cfg = join(bots, 'chief', 'bot.toml')
      writeFileSync(cfg, tables(header))
      const prompt = readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8')

      expect(() => updatePersona(loadPersona(p.dir), { providers: ['ollama'], prompt: 'changed' }), header).toThrow(
        `${cfg} lists the providers as [[providers]] tables, which cannot be changed from here`,
      )
      expect(readFileSync(cfg, 'utf8'), header).toBe(tables(header))
      expect(readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8'), header).toBe(prompt)
      expect(loadPersona(p.dir).providers.map((x) => x.provider), header).toEqual(['claude', 'ollama'])
    }
  })

  // The panel ticks packs on the bot as the daemon last read it. A pack added
  // to bot.toml by hand since was dropped from the list it sent back.
  it('refuses packs sent over a list changed in bot.toml by hand since the bot was read, and writes nothing', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief', packs: ['github'] })
    const cfg = join(bots, 'chief', 'bot.toml')
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('packs = ["github"]', 'packs = ["github", "thinking"]'))
    const before = readFileSync(cfg, 'utf8')
    const prompt = readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8')
    expect(() => updatePersona(p, { packs: ['github', 'files'], prompt: 'changed' })).toThrow(
      `${cfg} lists other packs than when the bots were last read: reload them, then tick the packs again`,
    )
    expect([readFileSync(cfg, 'utf8'), readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8')]).toEqual([before, prompt])
    // The rest still saves, and the packs once the bot is read again.
    expect(updatePersona(p, { dailyTurnCap: 20 }).packs).toEqual(['github', 'thinking'])
    expect(updatePersona(loadPersona(p.dir), { packs: ['github', 'thinking', 'files'] }).packs).toEqual(['github', 'thinking', 'files'])
  })

  it('saves the rest when a chain written as tables comes back unchanged', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const cfg = join(bots, 'chief', 'bot.toml')
    writeFileSync(cfg, tables())

    const after = updatePersona(loadPersona(p.dir), { name: 'Chief', providers: ['claude', 'ollama'] })
    expect(after.name).toBe('Chief')
    expect(after.providers).toEqual([{ provider: 'claude', metered: false }, { provider: 'ollama', metered: true }])
    // The name goes above the first table, and the tables stay as written.
    expect(readFileSync(cfg, 'utf8')).toBe(tables().replace('[[providers]]', 'name = "Chief"\n[[providers]]'))
  })

  // An escaped header gets past the check for tables, and a key in quotes past
  // the match for the line to replace. Either way a second chain would be
  // written, and the file would no longer load.
  it('refuses a change that would leave bot.toml unable to load, and writes nothing', () => {
    const escaped = tables('[["\\u0070roviders"]]')
    const written = {
      'escaped header': escaped,
      'escaped header, CRLF': escaped.replaceAll('\n', '\r\n'),
      'key in quotes': 'id = "chief"\n"providers" = ["claude", "ollama"]\n',
    }
    for (const [what, src] of Object.entries(written)) {
      const bots = botsDir()
      const p = createPersona(bots, { id: 'chief' })
      const cfg = join(bots, 'chief', 'bot.toml')
      writeFileSync(cfg, src)
      const prompt = readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8')

      expect(() => updatePersona(loadPersona(p.dir), { providers: ['ollama'], prompt: 'changed' }), what).toThrow(
        `${cfg} would no longer load after this change, so nothing was written`,
      )
      expect(readFileSync(cfg, 'utf8'), what).toBe(src)
      expect(readFileSync(join(bots, 'chief', 'prompt.md'), 'utf8'), what).toBe(prompt)
      expect(loadPersona(p.dir).providers.map((x) => x.provider), what).toEqual(['claude', 'ollama'])
    }
  })

  // /mode and the panel's switch both come here. A mode line set above "mode"
  // in quotes set the key twice, and the next load dropped every bot.
  it('refuses a mode switch that would leave bot.toml unable to load, and writes nothing', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const cfg = join(bots, 'chief', 'bot.toml')
    const src = 'id = "chief"\n"mode" = "ask"\n'
    writeFileSync(cfg, src)
    const loaded = loadPersona(p.dir)

    expect(() => setPersonaMode(loaded, 'auto')).toThrow(`${cfg} would no longer load after this change, so nothing was written`)
    expect(readFileSync(cfg, 'utf8')).toBe(src)
    expect(loaded.policy.mode).toBe('ask')
    expect(loadPersonas(bots).map((x) => x.policy.mode)).toEqual(['ask'])
  })

  // The switch changes the first line that starts `mode =`. That may be a
  // routine's, below the bot's own mode in quotes, or a line in a multi-line
  // string above it: the bot stayed in Auto and was said to be in Ask.
  it('refuses a mode switch that would land on a routine’s line or in a string, and writes nothing', () => {
    const written = {
      'a routine’s mode under the bot’s in quotes': 'id = "chief"\n"mode" = "auto"\n\n[[routines]]\nid = "am"\nmode = "quiet"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n',
      'a mode line in a string above the bot’s': 'id = "chief"\nabout = """\nmode = "in a string"\n"""\nmode = "auto"\n',
    }
    for (const [what, src] of Object.entries(written)) {
      const bots = botsDir()
      const p = createPersona(bots, { id: 'chief' })
      const cfg = join(bots, 'chief', 'bot.toml')
      writeFileSync(cfg, src)
      const loaded = loadPersona(p.dir)

      expect(() => setPersonaMode(loaded, 'ask'), what).toThrow(`${cfg} sets mode where this can't change it`)
      expect(readFileSync(cfg, 'utf8'), what).toBe(src)
      expect(loaded.policy.mode, what).toBe('auto')
    }
  })

  // Saved from the panel, a new name went over the routine's label, and the
  // bot kept its own.
  it('refuses a name that would land on a routine’s line, and writes nothing', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const cfg = join(bots, 'chief', 'bot.toml')
    const src = 'id = "chief"\n"name" = "Chief"\n\n[[routines]]\nid = "am"\nname = "Morning brief"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n'
    writeFileSync(cfg, src)

    expect(() => updatePersona(loadPersona(p.dir), { name: 'Chief of Staff' })).toThrow(`${cfg} sets name where this can't change it`)
    expect(readFileSync(cfg, 'utf8')).toBe(src)
  })

  // `/mode chief ask` on a bot already in Ask, or a save that sends back the
  // name it already has, still changed the first line that starts with the key,
  // a routine's or one in a string, and said nothing.
  it('writes nothing for a mode or name the bot already has, and saves the rest', () => {
    const named = 'id = "chief"\n"name" = "Chief"\nmode = "ask"\n\n[[routines]]\nid = "am"\nname = "Morning brief"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n'
    const asked: [string, string, (p: Persona) => unknown, string?][] = [
      ['a routine’s mode under the bot’s in quotes', 'id = "chief"\n"mode" = "ask"\n\n[[routines]]\nid = "am"\nmode = "quiet"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n', (p) => setPersonaMode(p, 'ask')],
      ['a mode line in a string above the bot’s', 'id = "chief"\nabout = """\nmode = "in a string"\n"""\nmode = "ask"\n', (p) => setPersonaMode(p, 'ask')],
      ['a line of a routine’s prompt', 'id = "chief"\n"mode" = "ask"\n\n[[routines]]\nid = "am"\ncron = "0 9 * * *"\nprompt = """\nCheck the inbox.\nmode = "quiet" means list it and send nothing.\n"""\n', (p) => setPersonaMode(p, 'ask')],
      ['a routine’s name under the bot’s in quotes', named, (p) => updatePersona(p, { name: 'Chief' })],
      ['the same name sent with a new mode', named, (p) => updatePersona(p, { name: 'Chief', mode: 'auto' }), named.replace('mode = "ask"', 'mode = "auto"')],
    ]
    for (const [what, src, ask, after = src] of asked) {
      const bots = botsDir()
      const p = createPersona(bots, { id: 'chief' })
      const cfg = join(bots, 'chief', 'bot.toml')
      writeFileSync(cfg, src)

      ask(loadPersona(p.dir))
      expect(readFileSync(cfg, 'utf8'), what).toBe(after)
    }
  })

  it('switches the bot\'s own mode, not a key of that name inside a routine', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const cfg = join(bots, 'chief', 'bot.toml')
    const routine = '[[routines]]\nid = "am"\nmode = "quiet"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n'
    writeFileSync(cfg, `id = "chief"\n\n${routine}`)

    setPersonaMode(loadPersona(p.dir), 'auto')
    expect(readFileSync(cfg, 'utf8')).toBe(`id = "chief"\n\nmode = "auto"\n${routine}`)
    expect(loadPersona(p.dir).policy.mode).toBe('auto')
  })

  it('appends a recorded routine without disturbing a byte of what came before', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'scout' })
    const cfg = join(bots, 'scout', 'bot.toml')
    writeFileSync(cfg, '# my scout\nid = "scout"\nname = "Scout"\nmode = "ask"\n\n# the morning one\n[[routines]]\nid = "am"\ncron = "0 9 * * *"\nprompt = "check the inbox"\n')
    const before = readFileSync(cfg, 'utf8')

    const after = appendRoutine(loadPersona(join(bots, 'scout')), {
      id: 'pay',
      cron: '0 9 * * 1',
      prompt: 'pay the weekly invoice',
      steps: 'pay.toml',
    })
    const src = readFileSync(cfg, 'utf8')
    expect(src.startsWith(before)).toBe(true)
    expect(src).toContain('# the morning one')
    expect(after.routines.map((r) => r.id)).toEqual(['am', 'pay'])
    // A recorded routine arrives switched off. It has a schedule and a script;
    // it runs when the human says so.
    expect(after.routines[1].enabled).toBe(false)
    expect(after.routines[1].steps).toContain('pay.toml')
  })

  it('refuses a second routine with the same id, rather than shadowing the first', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'scout' })
    const one = appendRoutine(p, { id: 'pay', cron: '0 9 * * 1', prompt: 'pay' })
    expect(() => appendRoutine(one, { id: 'pay', cron: '0 10 * * 1', prompt: 'pay again' })).toThrow(/already has a routine/)
    // Written by hand, in single quotes or with the key quoted, it is the same id.
    for (const id of ["id = 'pay'", '"id" = "pay"']) {
      const dir = join(bots, 'scout')
      writeFileSync(join(dir, 'bot.toml'), `id = "scout"\n\n[[routines]]\n${id}\ncron = "0 9 * * 1"\nprompt = "pay"\n`)
      const before = readFileSync(join(dir, 'bot.toml'), 'utf8')
      expect(() => appendRoutine(p, { id: 'pay', cron: '0 10 * * 1', prompt: 'pay again' }), id).toThrow('scout already has a routine called pay')
      expect(readFileSync(join(dir, 'bot.toml'), 'utf8'), id).toBe(before)
    }
  })

  // A crafted request to the panel's route can carry a mode. Auto is the
  // panel's toggle, which says what it means first.
  it('makes every bot in Ask, whatever mode it is handed', () => {
    const bots = botsDir()
    expect(createPersona(bots, { id: 'chief', mode: 'auto' }).policy.mode).toBe('ask')
    const src = readFileSync(join(bots, 'chief', 'bot.toml'), 'utf8')
    expect(src).toMatch(/^mode = "ask"$/m)
    expect(src).not.toContain('auto')
  })

  // Its three-line bot.toml, left behind, is a bot on claude at the next
  // reload, after the route that made it answered that it failed. From a
  // folder that was already there only bot.toml goes: the prompt.md it wrote
  // stays, which is no bot without a bot.toml.
  it('takes away a folder it made when a later step fails, and only its bot.toml from one that was there', () => {
    const bots = botsDir()
    const bad = { autoApprove: [{}] as unknown as string[] }
    expect(() => createPersona(bots, { id: 'chief', ...bad })).toThrow('cannot write object to bot.toml')
    expect(existsSync(join(bots, 'chief'))).toBe(false)

    mkdirSync(join(bots, 'scout', 'memory'), { recursive: true })
    writeFileSync(join(bots, 'scout', 'memory', 'notes.md'), 'remember this')
    expect(() => createPersona(bots, { id: 'scout', ...bad })).toThrow('cannot write object to bot.toml')
    expect(existsSync(join(bots, 'scout', 'bot.toml'))).toBe(false)
    expect(readFileSync(join(bots, 'scout', 'memory', 'notes.md'), 'utf8')).toBe('remember this')
    expect(loadPersonas(bots)).toEqual([])
  })
})

describe('reading a routine’s schedule from bot.toml', () => {
  // A routine written by hand, with the lines given at the end of its block.
  const routine = (lines: string) => {
    const dir = join(botsDir(), 'chief')
    mkdirSync(dir)
    writeFileSync(join(dir, 'bot.toml'), `id = "chief"\n\n[[routines]]\nid = "am"\ncron = "0 8 * * 1-5"\nprompt = "brief me"\n${lines}`)
    return loadPersona(dir).routines[0]
  }

  it('reads its zone, how late it may still run, and that it only reads', () => {
    expect(routine('tz = "America/New_York"\ncatch_up_minutes = 180\nreads_only = true\n')).toMatchObject({
      tz: 'America/New_York',
      catchUpMinutes: 180,
      readsOnly: true,
    })
  })

  it('leaves each out when it is missing, or is not what it should be', () => {
    for (const lines of [
      '',
      'tz = ""\ncatch_up_minutes = 0\nreads_only = false\n',
      'tz = 5\ncatch_up_minutes = -30\nreads_only = "true"\n',
      'catch_up_minutes = "180"\nreads_only = 1\n',
    ]) {
      const r = routine(lines)
      expect([r.tz, r.catchUpMinutes, r.readsOnly], lines).toEqual([undefined, undefined, undefined])
    }
  })

  it('runs it no more than a day late', () => {
    expect(routine('catch_up_minutes = 5000\n').catchUpMinutes).toBe(1440)
    expect(routine('catch_up_minutes = inf\n').catchUpMinutes).toBe(1440)
  })

  it('never makes a recorded routine reads-only', () => {
    const r = routine('steps = "pay.toml"\nreads_only = true\n')
    expect(r.steps).toContain('pay.toml')
    expect(r.readsOnly).toBeUndefined()
  })
})

describe('writing a routine’s schedule to bot.toml', () => {
  const chief = (src: string) => {
    const dir = join(botsDir(), 'chief')
    mkdirSync(dir)
    writeFileSync(join(dir, 'bot.toml'), src)
    return { p: loadPersona(dir), cfg: join(dir, 'bot.toml') }
  }

  it('appends a routine with its zone, how late it may run and that it only reads, and none of them unless given', () => {
    const bots = botsDir()
    const p = createPersona(bots, { id: 'chief' })
    const cfg = join(bots, 'chief', 'bot.toml')
    const before = readFileSync(cfg, 'utf8')
    const brief = { id: 'morning-brief', cron: '0 8 * * 1-5', prompt: 'Write my\nmorning brief.', tz: 'Europe/London', catchUpMinutes: 180, readsOnly: true, enabled: true }
    expect(appendRoutine(p, brief).routines).toEqual([brief])
    appendRoutine(p, { id: 'pm', cron: '0 17 * * *', prompt: 'wrap up' })
    expect(readFileSync(cfg, 'utf8')).toBe(
      `${before}\n[[routines]]\nid = "morning-brief"\ncron = "0 8 * * 1-5"\ntz = "Europe/London"\nprompt = "Write my\\nmorning brief."\ncatch_up_minutes = 180\nreads_only = true\nenabled = true\n` +
        '\n[[routines]]\nid = "pm"\ncron = "0 17 * * *"\nprompt = "wrap up"\nenabled = false\n',
    )
  })

  it('ends a routine with the note it is given, as comments, which go when the routine does', () => {
    const { p, cfg } = chief('id = "chief"\n')
    appendRoutine(p, { id: 'am', cron: '0 8 * * 1-5', prompt: 'brief me' }, ['Settings go above [[routines]].', 'Below here they are this one’s.'])
    expect(readFileSync(cfg, 'utf8')).toBe(
      'id = "chief"\n\n[[routines]]\nid = "am"\ncron = "0 8 * * 1-5"\nprompt = "brief me"\nenabled = false\n# Settings go above [[routines]].\n# Below here they are this one’s.\n',
    )
    removeRoutine(p, 'am')
    expect(readFileSync(cfg, 'utf8')).toBe('id = "chief"\n')
  })

  it('changes a routine’s time, zone and whether it is on where they stand, and no other byte', () => {
    const src = [
      '# my chief',
      'id = "chief"',
      '',
      '# first thing',
      '[[routines]]',
      'id = "inbox"',
      'cron = "0 7 * * *"',
      'prompt = "sort the inbox"',
      '',
      '# the brief, weekdays',
      '[[routines]]',
      "id = 'am'",
      '  cron = "0 8 * * 1-5"',
      "  tz = 'Europe/London'",
      '  enabled = false # back on the 5th',
      'prompt = "brief me"',
      '',
    ].join('\n')
    const { p, cfg } = chief(src)
    const after = setRoutine(p, 'am', { cron: '30 7 * * *', tz: 'America/New_York', enabled: true })
    expect(readFileSync(cfg, 'utf8')).toBe(src.replace('"0 8 * * 1-5"', '"30 7 * * *"').replace("'Europe/London'", '"America/New_York"').replace('false #', 'true #'))
    expect(after.routines.map((r) => [r.id, r.cron, r.tz, r.enabled])).toEqual([
      ['inbox', '0 7 * * *', undefined, true],
      ['am', '30 7 * * *', 'America/New_York', true],
    ])
  })

  it('puts a line the routine lacks right after its id', () => {
    const src = 'id = "chief"\n\n[[routines]]\nid = "am"\ncron = "0 8 * * 1-5"\nprompt = "brief me"\n'
    const { p, cfg } = chief(src)
    setRoutine(p, 'am', { tz: 'Asia/Tokyo', enabled: false })
    expect(readFileSync(cfg, 'utf8')).toBe(src.replace('id = "am"\n', 'id = "am"\ntz = "Asia/Tokyo"\nenabled = false\n'))
  })

  // A prompt is a multi-line string, and either kind may hold a line that
  // reads as a key, a header or a comment: here one that reads as the very
  // routine being changed.
  it('finds the routine past prompts whose lines read as keys, tables and comments', () => {
    const inbox = ['id = "chief"', '', '[[routines]]', 'id = "inbox"', 'cron = "0 7 * * *"', 'prompt = """', '[[routines]]', 'id = "am"', 'cron = "0 9 * * *"', '# step two"""', '']
    const am = ['[[routines]]', "prompt = '''", '[[routines]]', 'enabled = true', '# step one', "[then] the rest'''", 'id = "am"', 'cron = "0 8 * * 1-5"', 'enabled = false', '']
    const src = [...inbox.slice(0, -1), ...am].join('\n')
    const { p, cfg } = chief(src)
    setRoutine(p, 'am', { cron: '30 7 * * *', enabled: true })
    expect(readFileSync(cfg, 'utf8')).toBe(src.replace('cron = "0 8 * * 1-5"\nenabled = false', 'cron = "30 7 * * *"\nenabled = true'))
    expect(removeRoutine(p, 'am').routines.map((r) => r.id)).toEqual(['inbox'])
    expect(readFileSync(cfg, 'utf8')).toBe(inbox.join('\n'))
  })

  it('takes a routine out with the comments above it, and leaves the next routine its own', () => {
    const head = '# my chief\nid = "chief"\n'
    const inbox = '# first thing\n[[routines]]\nid = "inbox"\ncron = "0 7 * * *"\nprompt = "sort the inbox"\n'
    const am = '# the brief\n# on weekdays\n[[routines]]\nid = "am"\ncron = "0 8 * * 1-5"\nprompt = "brief me"\n# enabled = true\n'
    const weekly = '# fridays\n[[routines]]\nid = "weekly"\ncron = "0 17 * * 5"\nprompt = "review the week"\n# not in August\n'
    const { p, cfg } = chief(`${head}\n${inbox}\n${am}\n${weekly}`)
    expect(removeRoutine(p, 'am').routines.map((r) => r.id)).toEqual(['inbox', 'weekly'])
    expect(readFileSync(cfg, 'utf8')).toBe(`${head}\n${inbox}\n${weekly}`)
    expect(removeRoutine(p, 'weekly').routines.map((r) => r.id)).toEqual(['inbox'])
    expect(readFileSync(cfg, 'utf8')).toBe(`${head}\n${inbox}`)
  })

  it('leaves a note at the end of the file, past a blank line, whether or not the file ends with a newline', () => {
    const am = '[[routines]]\nid = "am"\ncron = "0 8 * * 1-5"\nprompt = "brief me"\n# back on the 5th\n'
    for (const end of ['', '\n']) {
      const { p, cfg } = chief(`id = "chief"\n\n${am}\n# call Sam about the budget${end}`)
      removeRoutine(p, 'am')
      expect(readFileSync(cfg, 'utf8'), JSON.stringify(end)).toBe(`id = "chief"\n\n# call Sam about the budget${end}`)
    }
  })

  it('refuses a routine it cannot find as one table, or a result that reads back as more than the change or not at all, and writes nothing', () => {
    const refused = (src: string, change: (p: Persona) => Persona, message: string) => {
      const { p, cfg } = chief(src)
      expect(() => change(p), src).toThrow(message.replace('<cfg>', cfg))
      expect(readFileSync(cfg, 'utf8'), src).toBe(src)
    }
    const am = '[[routines]]\nid = "am"\ncron = "0 8 * * 1-5"\nprompt = "brief me"\n'
    const on = (p: Persona) => setRoutine(p, 'am', { enabled: true })
    const off = (p: Persona) => removeRoutine(p, 'am')
    for (const change of [on, off]) {
      refused('id = "chief"\nroutines = [{ id = "am", cron = "0 8 * * 1-5", prompt = "brief me" }]\n', change, '<cfg> has no [[routines]] table for am, so nothing was written: make the change in that file by hand')
      refused(`id = "chief"\n\n${am}\n${am}`, change, '<cfg> has more than one [[routines]] table for am, so nothing was written')
      refused(`id = "chief"\n\n${am.replace('"am"', '"pm"')}`, change, 'chief has no routine called am')
    }
    // A key in quotes is not the line looked for, so a second enabled would be
    // written. And a table of the routine's own would be left behind, to join
    // the routine before it.
    refused(`id = "chief"\n\n${am}"enabled" = false\n`, on, '<cfg> would change more than this routine, so nothing was written: make the change in that file by hand')
    refused(`id = "chief"\n\n${am.replace('"am"', '"inbox"')}\n${am}[routines.env]\nquiet = true\n`, off, '<cfg> would change more than this routine')
    // A setting added at the end of the file is read as the last routine's,
    // and would go with it.
    refused(`id = "chief"\n\n${am}daily_turn_cap = 20\n`, off, '<cfg> would change more than this routine, so nothing was written: make the change in that file by hand')
    // A table can't follow routines written inline.
    const add = (p: Persona) => appendRoutine(p, { id: 'pm', cron: '0 17 * * *', prompt: 'wrap up' })
    for (const inline of ['routines = []', 'routines = [{ id = "am", cron = "0 8 * * 1-5", prompt = "brief me" }]']) {
      refused(`id = "chief"\n${inline}\n`, add, '<cfg> would change more than this routine, so nothing was written: make the change in that file by hand')
    }
  })
})

describe('the morning brief the assistant ships with', () => {
  const shipped = fileURLToPath(new URL('../../../bots/assistant', import.meta.url))
  const copy = () => {
    const dir = join(botsDir(), 'assistant')
    cpSync(shipped, dir, { recursive: true })
    return dir
  }

  it('is off, only reads, may run up to three hours late, and has no zone until the page sets one', () => {
    expect(loadPersona(shipped).routines).toEqual([
      { id: 'morning-brief', cron: '0 8 * * 1-5', prompt: expect.stringMatching(/^Write my morning brief\./), enabled: false, catchUpMinutes: 180, readsOnly: true },
    ])
  })

  it('is turned on, moved and paused with only its own lines changing, and taken out to leave the file as it was before it', () => {
    const dir = copy()
    const cfg = join(dir, 'bot.toml')
    const before = readFileSync(cfg, 'utf8')
    const on = setRoutine(loadPersona(dir), 'morning-brief', { cron: '30 7 * * *', tz: 'Europe/London', enabled: true })
    expect(readFileSync(cfg, 'utf8')).toBe(
      before
        .replace('id = "morning-brief"\n', 'id = "morning-brief"\ntz = "Europe/London"\n')
        .replace('cron = "0 8 * * 1-5"', 'cron = "30 7 * * *"')
        .replace('enabled = false', 'enabled = true'),
    )
    // Paused, it keeps its zone: that is how the page tells it from a brief
    // never set up.
    expect(setRoutine(on, 'morning-brief', { enabled: false }).routines).toEqual([expect.objectContaining({ tz: 'Europe/London', enabled: false, readsOnly: true })])
    expect(removeRoutine(on, 'morning-brief').routines).toEqual([])
    expect(readFileSync(cfg, 'utf8')).toBe(before.slice(0, before.indexOf('\n\n[[routines]]') + 1))
  })

  // A routine recorded for the assistant is added after the brief's end note.
  it('keeps its end note when a routine added after it is taken out, and takes it along when it is taken out itself', () => {
    const dir = copy()
    const cfg = join(dir, 'bot.toml')
    const before = readFileSync(cfg, 'utf8')
    const pay = { id: 'pay', cron: '0 9 * * 1', prompt: 'pay the weekly invoice' }
    removeRoutine(appendRoutine(loadPersona(dir), pay), 'pay')
    expect(readFileSync(cfg, 'utf8')).toBe(before)
    expect(removeRoutine(appendRoutine(loadPersona(dir), pay), 'morning-brief').routines.map((r) => r.id)).toEqual(['pay'])
    expect(readFileSync(cfg, 'utf8')).not.toContain("# A setting of the bot's own")
  })

  // The setup page saves a model as a new key, which goes just above the first
  // table. Words above the brief's header would then sit over the model.
  it('keeps its words with it when the setup page adds a key', () => {
    const dir = copy()
    const cfg = join(dir, 'bot.toml')
    const before = readFileSync(cfg, 'utf8')
    updatePersona(loadPersona(dir), { model: 'gemma4:latest' })
    const after = readFileSync(cfg, 'utf8')
    expect(after.replace('model = "gemma4:latest"\n', '')).toBe(before)
    expect(after.indexOf('model = ')).toBeLessThan(after.indexOf('# The morning brief.'))
  })

  // For a person editing the file by hand: the brief is the chat page's to
  // turn on, and a setting added at the end of the file is read as the brief's.
  it('says to leave it off for the chat page to turn on, and where a setting of the bot’s own goes', () => {
    const lines = readFileSync(join(shipped, 'bot.toml'), 'utf8').trimEnd().split('\n')
    expect(lines.find((l) => l.startsWith('# The morning brief.'))).toBe('# The morning brief. Leave it off here: the chat page will turn it on, and')
    expect(lines.slice(-2)).toEqual(["# A setting of the bot's own goes above [[routines]]: added below here, it", '# would be read as part of the brief, and ignored.'])
  })

  // setConfigValues and the panel's other edits match bot.toml line by line,
  // with no idea of strings.
  it('has a prompt no line of which reads as a key or a table', () => {
    const [brief] = loadPersona(shipped).routines
    for (const line of brief.prompt.split('\n')) {
      expect(line).not.toMatch(/^\s*\w+\s*=/)
      expect(line).not.toMatch(/^\s*\[/)
    }
  })
})

// A template as it looks after somebody has run a bot straight out of it: the
// four parts of a bot, plus state that belongs to that run.
function template(botToml = 'id = "assistant"\nname = "Assistant"\npacks = ["github", "gmail"]\n') {
  const dir = join(tmp('agentda-template-'), 'template')
  mkdirSync(join(dir, 'memory'), { recursive: true })
  mkdirSync(join(dir, 'skills', 'triage'), { recursive: true })
  mkdirSync(join(dir, 'browser-profile'))
  writeFileSync(join(dir, 'bot.toml'), botToml)
  writeFileSync(join(dir, 'prompt.md'), 'You help with GitHub and Google.')
  writeFileSync(join(dir, 'memory', 'notes.md'), 'nothing yet')
  writeFileSync(join(dir, 'skills', 'triage', 'SKILL.md'), 'How to triage an inbox.')
  writeFileSync(join(dir, 'browser-profile', 'Cookies'), 'a logged-in session')
  return dir
}

describe('installing a bot from a template', () => {
  it('copies the bot under the id the template names, into a bots folder that need not exist yet', () => {
    const bots = join(botsDir(), 'not', 'made', 'yet')
    const p = installPersona(template(), bots)
    expect(p).toMatchObject({
      id: 'assistant',
      name: 'Assistant',
      dir: join(bots, 'assistant'),
      prompt: 'You help with GitHub and Google.',
      packs: ['github', 'gmail'],
    })
    expect(p.skills.map((s) => s.name)).toEqual(['triage'])
    expect(readMemory(p)).toContain('nothing yet')
    expect(loadPersonas(bots).map((x) => x.id)).toEqual(['assistant'])
  })

  it('leaves behind what is not part of a bot, like the browser profile of whoever ran the template', () => {
    const bots = botsDir()
    installPersona(template(), bots)
    expect(readdirSync(join(bots, 'assistant')).sort()).toEqual(['bot.toml', 'memory', 'prompt.md', 'skills'])
  })

  it('takes a template that is nothing more than a bot.toml', () => {
    const tpl = join(botsDir(), 'bare')
    mkdirSync(tpl)
    writeFileSync(join(tpl, 'bot.toml'), 'id = "bare"\n')
    const bots = botsDir()
    expect(installPersona(tpl, bots).id).toBe('bare')
    expect(readdirSync(join(bots, 'bare'))).toEqual(['bot.toml'])
  })

  it('hands over a copy: editing the installed bot leaves the template as it was', () => {
    const tpl = template()
    updatePersona(installPersona(tpl, botsDir()), { name: 'Mine', prompt: 'changed' })
    expect(loadPersona(tpl)).toMatchObject({ name: 'Assistant', prompt: 'You help with GitHub and Google.' })
  })

  it('refuses to install over a bot that is already there, and leaves that bot alone', () => {
    const bots = botsDir()
    const tpl = template()
    const first = installPersona(tpl, bots)
    writeMemory(first, 'notes', 'what the user taught it')
    expect(() => installPersona(tpl, bots)).toThrow('a bot called assistant already exists')
    expect(readMemory(first)).toContain('what the user taught it')
  })

  it('refuses a template whose id would put the copy outside the bots folder', () => {
    const bots = join(botsDir(), 'bots')
    expect(() => installPersona(template('id = "../escaped"\n'), bots)).toThrow(/bot id must be/)
    expect(existsSync(join(bots, '..', 'escaped'))).toBe(false)
  })

  it('installs a template that says Auto in Ask, and leaves the template as it was', () => {
    const tpl = template('id = "assistant"\nname = "Assistant"\nmode = "auto"\n')
    const bots = botsDir()
    expect(installPersona(tpl, bots).policy.mode).toBe('ask')
    expect(readFileSync(join(bots, 'assistant', 'bot.toml'), 'utf8')).toBe('id = "assistant"\nname = "Assistant"\nmode = "ask"\n')
    expect(readFileSync(join(tpl, 'bot.toml'), 'utf8')).toBe('id = "assistant"\nname = "Assistant"\nmode = "auto"\n')
  })

  // A template kept somewhere read-only is copied read-only, and the copy
  // cannot then be put in Ask.
  it.skipIf(process.getuid?.() === 0)('takes away a copy it could not put in Ask', () => {
    const tpl = template('id = "assistant"\nname = "Assistant"\nmode = "auto"\n')
    chmodSync(join(tpl, 'bot.toml'), 0o444)
    const bots = botsDir()
    expect(() => installPersona(tpl, bots)).toThrow(/EACCES/)
    expect(existsSync(join(bots, 'assistant'))).toBe(false)
  })

  // The line the switch to Ask changes is in the string; the mode is below it.
  // The copy is gone by the time the refusal is read, so its reason names the
  // template too.
  it('takes away a copy that still reads Auto after the switch to Ask', () => {
    const tpl = template('id = "assistant"\nname = "Assistant"\nabout = """\nmode = "in a string"\n"""\nmode = "auto"\n')
    const cfg = join(tpl, 'bot.toml')
    const bots = botsDir()
    expect(() => installPersona(tpl, bots)).toThrow(`${cfg} could not be put in Ask: set mode = "ask" in it by hand (${cfg} sets mode where this can't change it`)
    expect(existsSync(join(bots, 'assistant'))).toBe(false)
  })
})

