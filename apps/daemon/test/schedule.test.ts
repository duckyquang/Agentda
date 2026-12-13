import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, loadPersona, withPacks } from '@agentda/core'
import { connectorPacks } from '@agentda/mcp-connectors'
import { describe, expect, it } from 'vitest'
import { canRead } from '../src/schedule'

// SYNTHETIC: the GitHub token and the briefer bot are made up. Nothing here
// starts a server or reaches GitHub: whether a brief could read is for the
// gate to say, from the bot's policy alone.

const assistant = loadPersona(fileURLToPath(new URL('../../../bots/assistant', import.meta.url)))
// An empty environment, so nothing set in the shell running this gets read.
const packs = connectorPacks({ command: 'node', args: ['server.ts'] }, undefined, {})

describe('whether a brief has anything to read', () => {
  it('has, for the assistant, once GitHub is connected, and not before', () => {
    expect(canRead(withPacks(assistant, packs, { GITHUB_TOKEN: 'x' }))).toBe(true)
    expect(canRead(withPacks(assistant, packs, {}))).toBe(false)
  })

  // A bot in Auto with a GitHub server of its own: in a chat its search runs
  // unasked. A scheduled run is refused whatever isn't auto-approved, so a
  // brief there would have every read refused.
  it('hasn’t when its search would run only because the bot is in Auto', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentda-schedule-'))
    const briefer = (toml = '') => {
      writeFileSync(join(dir, 'bot.toml'), `id = "briefer"\nmode = "auto"\nmcp_config = "mcp.json"\n${toml}`)
      return loadPersona(dir)
    }
    try {
      writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { github: { command: 'node', args: ['github.mjs'] } } }))
      expect(decide('mcp__github__issues_search', briefer().policy)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
      expect(canRead(briefer())).toBe(false)
      expect(canRead(briefer('auto_approve = ["mcp__github__issues_search"]\n'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
