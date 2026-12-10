import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { decide, defaultPolicy, loadPacks, missingEnv, type Persona, packGrants, refuseOnCodex, withPacks } from '../src/index'

// SYNTHETIC: the packs, the bot and the environments are written here. Each
// pack goes to a temp folder and loads from there for real, and no server
// starts. Only the last test reads the packs that ship in packs/.

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const packsRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'agentda-packs-'))
  roots.push(root)
  return root
}

function writePack(root: string, id: string, body: string) {
  mkdirSync(join(root, id), { recursive: true })
  writeFileSync(join(root, id, 'pack.toml'), body)
}

const READER = `
id = "reader"
name = "Reader"
description = "reads things"
[[servers]]
name = "reader"
command = "npx"
args = ["-y", "some-reader", "{scope}"]
env_required = []
read_only = ["fetch_page", "list_feeds"]
outbound = []
`

const MAILER = `
id = "mailer"
name = "Mailer"
description = "sends things"
[[servers]]
name = "mailer"
command = "npx"
args = ["-y", "some-mailer"]
env_required = ["MAILER_TOKEN"]
read_only = ["list_messages"]
outbound = ["send_message"]
`

const GRAPH = `
id = "graph"
name = "Graph"
description = "keeps a graph"
[[servers]]
name = "graph"
command = "npx"
args = ["-y", "some-graph"]
env_required = ["GRAPH_TOKEN"]
env_optional = ["GRAPH_FILE"]
env = { GRAPH_MODE = "plain" }
read_only = ["read_graph"]
outbound = []
`

const persona = (over: Partial<Persona> = {}): Persona =>
  ({
    id: 'chief',
    dir: '/tmp/chief',
    name: 'chief',
    prompt: '',
    provider: 'claude',
    providers: [{ provider: 'claude' }],
    allowMeteredFailover: false,
    policy: { ...defaultPolicy(), grants: ['mcp__agentda__*'] },
    tools: [],
    agentdaTools: true,
    browser: false,
  desktop: false,
    email: false,
    browserSurface: 'shadow',
    scope: ['/tmp/work'],
    routines: [],
    packs: [],
  coordinator: false,
    ...over,
  }) as Persona

describe('tool packs', () => {
  it('loads packs from a directory, later directories winning', () => {
    const a = packsRoot()
    const b = packsRoot()
    writePack(a, 'reader', READER)
    writePack(b, 'reader', READER.replace('name = "Reader"', 'name = "My Reader"'))
    expect(loadPacks(a, b).map((p) => p.name)).toEqual(['My Reader'])
  })

  it('auto-approves only what the pack calls read-only', () => {
    const root = packsRoot()
    writePack(root, 'mailer', MAILER)
    const grants = packGrants(loadPacks(root), { MAILER_TOKEN: 'x' } as NodeJS.ProcessEnv)
    expect(grants.grants).toEqual(['mcp__mailer__*'])
    expect(grants.autoApprove).toEqual(['mcp__mailer__list_messages'])
    // The send verb is granted but never auto-approved: that is the whole
    // reason the classification exists.
    expect(grants.autoApprove).not.toContain('mcp__mailer__send_message')
    expect(grants.outbound).toEqual(['mcp__mailer__send_message'])
  })

  it('keeps a pack’s outbound verbs asking even in Auto', () => {
    const root = packsRoot()
    writePack(root, 'mailer', MAILER)
    const p = withPacks(persona({ packs: ['mailer'] }), loadPacks(root), { MAILER_TOKEN: 'x' } as NodeJS.ProcessEnv)
    expect(p.policy.alwaysAsk).toContain('mcp__mailer__send_message')
    // Auto mode is not a free-for-all: a third-party server's send verb still
    // stops for a human.
    expect(decide('mcp__mailer__send_message', { ...p.policy, mode: 'auto' }).kind).toBe('approve')
    expect(decide('mcp__mailer__list_messages', { ...p.policy, mode: 'auto' }).kind).toBe('allow')
  })

  it('expands {scope} to the bot’s own directories', () => {
    const root = packsRoot()
    writePack(root, 'reader', READER)
    const p = withPacks(persona({ packs: ['reader'] }), loadPacks(root))
    expect(p.packServers!.reader.args).toEqual(['-y', 'some-reader', '/tmp/work'])
  })

  it('refuses to attach a pack whose credentials are missing, and says which', () => {
    const root = packsRoot()
    writePack(root, 'mailer', MAILER)
    const packs = loadPacks(root)
    expect(missingEnv(packs[0], {} as NodeJS.ProcessEnv)).toEqual(['MAILER_TOKEN'])
    const p = withPacks(persona({ packs: ['mailer'] }), packs, {} as NodeJS.ProcessEnv)
    expect(Object.keys(p.packServers ?? {})).toEqual([])
    expect(p.packNotices!.join(' ')).toContain('MAILER_TOKEN')
  })

  it('says so when a bot names a pack that is not installed', () => {
    const p = withPacks(persona({ packs: ['nope'] }), [])
    expect(p.packNotices!.join(' ')).toContain('nope')
  })

  it('refuses packs on Codex, where an MCP call cannot run at all', () => {
    const root = packsRoot()
    writePack(root, 'mailer', MAILER)
    const packs = loadPacks(root)
    expect(refuseOnCodex(packs)).toMatch(/outbound verbs/)
    const p = withPacks(persona({ provider: 'codex', packs: ['mailer'] }), packs, { MAILER_TOKEN: 'x' } as NodeJS.ProcessEnv)
    expect(Object.keys(p.packServers ?? {})).toEqual([])
    expect(p.policy.grants).not.toContain('mcp__mailer__*')
    expect(p.packNotices!.join(' ')).toContain('ADR 0003')
  })

  it('leaves a bot with no packs exactly as it was', () => {
    const before = persona()
    expect(withPacks(before, [])).toBe(before)
  })
})

// A pack's server gets the machine's settings and what its entry carries,
// nothing else from the daemon, so what the pack declares is all it gets.
describe('what a pack server is handed', () => {
  it('hands on an optional variable the pack names, when it is set', () => {
    const root = packsRoot()
    writePack(root, 'graph', GRAPH)
    const grants = packGrants(loadPacks(root), { GRAPH_TOKEN: 't', GRAPH_FILE: '/srv/graph.jsonl' } as NodeJS.ProcessEnv)
    expect(grants.servers.graph.env).toEqual({ GRAPH_TOKEN: 't', GRAPH_FILE: '/srv/graph.jsonl', GRAPH_MODE: 'plain' })
  })

  it('attaches without an optional variable, and leaves it out rather than passing it empty', () => {
    const root = packsRoot()
    writePack(root, 'graph', GRAPH)
    const p = withPacks(persona({ packs: ['graph'] }), loadPacks(root), { GRAPH_TOKEN: 't', GRAPH_FILE: '' } as NodeJS.ProcessEnv)
    expect(p.packNotices).toBeUndefined()
    expect(p.packServers!.graph.env).toEqual({ GRAPH_TOKEN: 't', GRAPH_MODE: 'plain' })
  })

  it('never hands on a variable the pack does not name, such as another service’s key', () => {
    const root = packsRoot()
    writePack(root, 'graph', GRAPH)
    const env = { GRAPH_TOKEN: 't', GRAPH_FILE: 'g', AGENTDA_CANARY_SECRET: 'canary', OPENAI_API_KEY: 'sk-canary', GITHUB_TOKEN: 'ghp-canary' }
    const p = withPacks(persona({ packs: ['graph'] }), loadPacks(root), env as NodeJS.ProcessEnv)
    expect(Object.keys(p.packServers!.graph.env ?? {}).sort()).toEqual(['GRAPH_FILE', 'GRAPH_MODE', 'GRAPH_TOKEN'])
  })

  it('names what the shipped servers read when set, so the graph stays where MEMORY_FILE_PATH puts it', () => {
    const shipped = loadPacks(fileURLToPath(new URL('../../../packs', import.meta.url)))
    const optional = Object.fromEntries(shipped.flatMap((p) => p.servers.map((s) => [s.name, s.envOptional ?? []])))
    // From each server's own code (version 1.0.0 of each, as npx runs them).
    expect(optional).toEqual({ files: [], graph: ['MEMORY_FILE_PATH'], thinking: ['DISABLE_THOUGHT_LOGGING'] })
  })
})
