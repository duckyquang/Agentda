import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decide, loadPersona, missingEnv, withPacks } from '@agentda/core'
import { writeFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { Authenticator, connector, connectorPacks, CONNECTORS, optionalEnv, requiredEnv, untrustedTools } from '../src/index'

// SYNTHETIC: the bots, the credentials and every env are made up here. An env
// is a plain object, never a process environment, and no server or bridge
// starts. The connectors are the real list, and the last test reads their
// source.

// Connectors reach bots as packs, so the gate's existing rules apply (I5).
const launch = { command: 'node', args: ['server.ts'] }
const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

function botWith(packs: string[], mode: 'ask' | 'auto' = 'ask') {
  const dir = mkdtempSync(join(tmpdir(), 'cpack-'))
  roots.push(dir)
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
    const env = { GITHUB_TOKEN: 't', GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', GOOGLE_REFRESH_TOKEN: 'c' }
    const p = withPacks(botWith(['github', 'gmail'], 'auto'), packs, env)
    expect(decide('mcp__github__issues_list', p.policy)).toMatchObject({ kind: 'allow', source: 'auto-class' })
    // A write runs unattended in Auto (audited), and asks in Ask.
    expect(decide('mcp__gmail__message_labels_modify', p.policy)).toMatchObject({ kind: 'allow', source: 'auto-mode' })
    const ask = withPacks(botWith(['github', 'gmail']), packs, env)
    expect(decide('mcp__gmail__message_labels_modify', ask.policy)).toMatchObject({ kind: 'approve' })
    for (const t of ['issue_comment', 'pr_merge', 'pr_create']) {
      expect(decide(`mcp__github__${t}`, p.policy)).toMatchObject({ kind: 'approve', reason: expect.stringMatching(/always-ask/) })
    }
  })

  it('asks in Auto before a change other people see: an issue edit, a commit, a branch, a shared file overwritten', () => {
    const env = { GITHUB_TOKEN: 't', GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', GOOGLE_REFRESH_TOKEN: 'c' }
    const p = withPacks(botWith(['github', 'gdrive'], 'auto'), packs, env)
    for (const t of ['github__issue_update', 'github__file_put', 'github__branch_create', 'gdrive__file_update']) {
      expect(decide(`mcp__${t}`, p.policy), t).toMatchObject({ kind: 'approve', reason: expect.stringMatching(/always-ask/) })
    }
    // A new file or folder stays a write, though parentId can put it in a
    // shared drive or in a folder someone else owns.
    for (const t of ['file_create', 'folder_create']) expect(decide(`mcp__gdrive__${t}`, p.policy), t).toMatchObject({ kind: 'allow', source: 'auto-mode' })
  })

  it('asks in Auto before the other connectors’ writes that reach people: work handed out, moved or closed, an invoice, a subscriber, a page, table or file others see', () => {
    // Other people see or hear of each of these, and a move to Deleted Items
    // is a delete. The class is per tool, so each asks whatever its
    // arguments: an Asana task with no assignee, or an upload to a path that
    // holds nothing yet.
    const reach = [
      'outlook__message_move',
      'stripe__invoice_create', 'stripe__invoice_item_create', 'mailchimp__member_add',
      'jira__issue_create', 'linear__issue_create', 'clickup__task_create', 'asana__task_create', 'trello__card_create',
      'jira__issue_assign', 'jira__issue_transition', 'linear__issue_update', 'clickup__task_update', 'asana__task_complete',
      'trello__card_update', 'notion__page_update', 'todoist__task_close', 'sentry__issue_resolve',
      'confluence__page_update', 'slack__message_update', 'notion__blocks_append',
      'gdocs__text_replace_all', 'gdocs__text_append', 'gsheets__values_update', 'gsheets__values_append', 'gslides__slide_add',
      'airtable__records_create', 'airtable__records_update', 'onedrive__file_upload', 'dropbox__file_upload',
      'zendesk__ticket_update', 'zendesk__ticket_note', 'shopify__product_update',
    ]
    expect(new Set(reach).size).toBe(33)
    const risk = (t: string) => {
      const [id, name] = t.split('__')
      return connector(id)?.tools.find((x) => x.name === name)?.risk
    }
    const ids = [...new Set(reach.map((t) => t.split('__')[0]))]
    const env = Object.fromEntries(ids.flatMap((id) => requiredEnv(connector(id)!)).map((k) => [k, 't']))
    const p = withPacks(botWith(ids, 'auto'), packs, env)
    for (const t of reach) {
      expect(risk(t), t).toBe('outbound')
      expect(decide(`mcp__${t}`, p.policy), t).toMatchObject({ kind: 'approve', reason: expect.stringMatching(/always-ask/) })
    }
    // A new document of one's own stays a write. The risk is checked too,
    // since the pack's grant would let a renamed tool through either way.
    for (const t of ['gdocs__document_create', 'gsheets__spreadsheet_create']) {
      expect(risk(t), t).toBe('write')
      expect(decide(`mcp__${t}`, p.policy), t).toMatchObject({ kind: 'allow', source: 'auto-mode' })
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

// A tool process gets the machine's settings and its own entry's env, nothing
// else from the daemon. So the entry must carry each variable its connector
// reads, and only those.
describe('what a connector server is handed', () => {
  const attached = (env: Record<string, string>) =>
    withPacks(botWith(CONNECTORS.map((s) => s.id)), connectorPacks(launch, CONNECTORS, env), env).packServers ?? {}

  it('hands on an optional variable that is set: the WhatsApp sender id, a base-URL override, an OAuth token endpoint', () => {
    const env = {
      WHATSAPP_TOKEN: 't',
      WHATSAPP_PHONE_NUMBER_ID: '1234',
      GITHUB_TOKEN: 't',
      AGENTDA_CONNECTOR_GITHUB_URL: 'http://127.0.0.1:9',
      GOOGLE_CLIENT_ID: 'a',
      GOOGLE_CLIENT_SECRET: 'b',
      GOOGLE_REFRESH_TOKEN: 'c',
      AGENTDA_OAUTH_TOKEN_URL: 'http://127.0.0.1:9/token',
    }
    const servers = attached(env)
    expect(servers.whatsapp.env).toEqual({ WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1234' })
    expect(servers.github.env).toEqual({ GITHUB_TOKEN: 't', AGENTDA_CONNECTOR_GITHUB_URL: 'http://127.0.0.1:9' })
    expect(servers.gmail.env).toMatchObject({ GOOGLE_REFRESH_TOKEN: 'c', AGENTDA_OAUTH_TOKEN_URL: 'http://127.0.0.1:9/token' })
  })

  it('leaves out an optional variable that is not set, rather than passing it empty', () => {
    const servers = attached({ WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '', GITHUB_TOKEN: 't' })
    expect(servers.whatsapp.env).toEqual({ WHATSAPP_TOKEN: 't' })
    expect(servers.github.env).toEqual({ GITHUB_TOKEN: 't' })
  })

  it('never hands on what its connector does not read, such as another service’s key or the token endpoint to GitHub', () => {
    const all = Object.fromEntries(CONNECTORS.flatMap((s) => [...requiredEnv(s), ...optionalEnv(s)]).map((k) => [k, `set-${k}`]))
    const servers = attached({ ...all, AGENTDA_CANARY_SECRET: 'canary', OPENAI_API_KEY: 'sk-canary' })
    expect(Object.keys(servers)).toHaveLength(CONNECTORS.length)
    for (const s of CONNECTORS) {
      expect(Object.keys(servers[s.id].env ?? {}).sort(), s.id).toEqual([...new Set([...requiredEnv(s), ...optionalEnv(s)])].sort())
    }
    expect(servers.github.env).not.toHaveProperty('AGENTDA_OAUTH_TOKEN_URL')
  })

  it('names every variable a connector’s own code reads, so none is lost when the rest is withheld', () => {
    const dir = fileURLToPath(new URL('../src/connectors/', import.meta.url))
    const read = readdirSync(dir).flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/process\.env(?:\.|\[['"])([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))
    expect(read).toContain('WHATSAPP_PHONE_NUMBER_ID')
    const named = new Set(CONNECTORS.flatMap((s) => [...requiredEnv(s), ...optionalEnv(s)]))
    expect(read.filter((k) => !named.has(k))).toEqual([])
  })
})
