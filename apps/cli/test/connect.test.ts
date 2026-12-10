import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// SYNTHETIC: the client and the saved sign-in are made up. The command is the
// real one, run as a child process against an Agentda home in a temp folder.
// It is stopped as soon as it prints Google's consent URL, so nothing reaches
// Google and nothing is written to .env.local.

const repo = fileURLToPath(new URL('../../..', import.meta.url))
let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agentda-cli-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

// What the command printed, up to its exit or to the consent URL.
function connect(home: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repo, 'node_modules/tsx/dist/cli.mjs'), join(repo, 'apps/cli/src/connect.ts'), 'google'], {
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: tmpdir(), AGENTDA_HOME: home, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs' },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => {
      out += c
      if (/accounts\.google\.com/.test(out)) child.kill()
    })
    child.stderr.on('data', (c) => (err += c))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
  })
}

describe('pnpm connect google', () => {
  // The daemon lays what the setup page saved over .env.local, so a sign-in
  // written to .env.local while the page keeps one is never used: an expired
  // one stays expired after the restart the command asks for.
  it('stops before the consent when the app keeps a Google sign-in, and says to connect there instead', async () => {
    const home = join(root, 'connected-in-the-app')
    mkdirSync(home)
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({ GOOGLE_CLIENT_ID: 'app-cid', GOOGLE_CLIENT_SECRET: 'app-cs', GOOGLE_REFRESH_TOKEN: 'app-rt' }))
    const r = await connect(home)
    expect(r.code, r.err).toBe(1)
    expect(r.out).not.toMatch(/accounts\.google\.com/)
    expect(r.err).toMatch(/^Google is set up in the Agentda app/)
    expect(r.err).toMatch(/connect Google again there/)
    expect(r.err).not.toMatch(/app-/)
  }, 30_000)

  it('runs the consent as before when the app keeps nothing for Google', async () => {
    const home = join(root, 'nothing-in-the-app')
    mkdirSync(home)
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({ GITHUB_TOKEN: 'ghp_made_up' }))
    const r = await connect(home)
    expect(r.err).toBe('')
    expect(r.out).toMatch(/Open this URL in your browser/)
    expect(new URL(r.out.match(/https:\/\/accounts\.google\.com\S+/)![0]).searchParams.get('client_id')).toBe('cid')
  }, 30_000)
})
