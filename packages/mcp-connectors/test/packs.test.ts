import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decide, loadPersona, missingEnv, withPacks } from '@agentda/core'
import { writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Authenticator, connector, connectorPacks, CONNECTORS, untrustedTools } from '../src/index'

// Connectors reach bots as packs, so the gate's existing rules apply (I5).
const launch = { command: 'node', args: ['server.ts'] }

function botWith(packs: string[], mode: 'ask' | 'auto' = 'ask') {
  const dir = mkdtempSync(join(tmpdir(), 'cpack-'))
  writeFileSync(join(dir, 'bot.toml'), `id = "b"\nmode = "${mode}"\npacks = ${JSON.stringify(packs)}\n`)
  return loadPersona(dir)
}

describe('connectors as packs (I5)', () => {
  const packs = connectorPacks(launch)

  it('every connector becomes a pack launching the engine with its own id', () => {
    expect(packs).toHaveLength(CONNECTORS.length)
    const gh = packs.find((p) => p.id === 'github')!
    expect(gh.servers[0]).toMatchObject({ name: 'github', command: 'node', args: ['server.ts', 'github'], envRequired: ['GITHUB_TOKEN'] })
    expect(gh.verified).toMatch(/live: 2026-12-08/)
    expect(packs.find((p) => p.id === 'gmail')!.verified).toMatch(/not yet run against the live service/)
  })

  it('reads auto-approve; writes ask; outbound and destructive ask even in Auto', () => {
    const p = withPacks(botWith(['github'], 'auto'), packs, { GITHUB_TOKEN: 't' })
    expect(decide('mcp__github__issues_list', p.policy)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    // A write runs unattended in Auto (audited), and asks in Ask.
    expect(decide('mcp__github__issue_update', p.policy)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
    const ask = withPacks(botWith(['github']), packs, { GITHUB_TOKEN: 't' })
    expect(decide('mcp__github__issue_update', ask.policy)).toMatchObject({ kind: 'approve' })
    for (const t of ['issue_comment', 'pr_merge', 'pr_create']) {
      expect(decide(`mcp__github__${t}`, p.policy)).toMatchObject({ kind: 'approve', reason: expect.stringMatching(/always-ask/) })
    }
  })

  it('gmail send stays behind a human even in Auto; reading mail does not', () => {
    const env = { GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', GOOGLE_REFRESH_TOKEN: 'c' }
    const p = withPacks(botWith(['gmail'], 'auto'), packs, env)
    expect(decide('mcp__gmail__message_send', p.policy)).toMatchObject({ kind: 'approve' })
    expect(decide('mcp__gmail__message_trash', p.policy)).toMatchObject({ kind: 'approve' })
    expect(decide('mcp__gmail__messages_list', p.policy)).toMatchObject({ kind: 'allow' })
  })

  it('a connector without credentials is reported and left off', () => {
    const gh = packs.find((p) => p.id === 'github')!
    expect(missingEnv(gh, {})).toEqual(['GITHUB_TOKEN'])
    const p = withPacks(botWith(['github', 'notion']), packs, { GITHUB_TOKEN: 't' })
    expect(p.packNotices?.join(' ')).toMatch(/notion needs NOTION_TOKEN/)
    expect(Object.keys(p.packServers ?? {})).toEqual(['github'])
  })

  it('names untrusted outputs for the taint check', () => {
    expect(untrustedTools()).toContain('mcp__github__issue_get')
    expect(untrustedTools()).toContain('mcp__gmail__message_get')
  })

  it('OAuth connectors accept a pre-minted access token when no refresh token exists', async () => {
    const a = new Authenticator(connector('gmail')!.auth, { GOOGLE_ACCESS_TOKEN: 'ya29' })
    expect((await a.apply()).headers.authorization).toBe('Bearer ya29')
  })
})
