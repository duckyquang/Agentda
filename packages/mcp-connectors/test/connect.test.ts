import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { awaitRedirect, clientFromEnv, consentUrl, exchangeCode, pkce, scopesFor, upsertEnvFile } from '../src/index'
import { MockApi } from './mock'

describe('pnpm connect (I7)', () => {
  it('builds a Google consent URL that yields a refresh token, with PKCE', () => {
    const { verifier, challenge } = pkce()
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge)
    const u = new URL(consentUrl('google', { clientId: 'cid', redirectUri: 'http://127.0.0.1:5555', scopes: scopesFor('google', ['gmail', 'gcalendar']), state: 'st', challenge }))
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'cid',
      redirect_uri: 'http://127.0.0.1:5555',
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      code_challenge_method: 'S256',
      state: 'st',
    })
    expect(u.searchParams.get('scope')).toMatch(/gmail/)
    expect(u.searchParams.get('scope')).toMatch(/calendar/)
    expect(u.searchParams.get('scope')).not.toMatch(/drive/)
  })

  it('asks Microsoft for offline_access and refuses unknown connectors', () => {
    expect(scopesFor('microsoft', ['outlook'])).toContain('offline_access')
    expect(() => scopesFor('google', ['outlook'])).toThrow(/not google connectors: outlook/)
  })

  it('exchanges the code at the token endpoint and returns the refresh token', async () => {
    const api = new MockApi()
    const base = await api.listen()
    api.reply(200, { access_token: 'at', refresh_token: 'rt', scope: 'x' })
    const t = await exchangeCode('google', { clientId: 'cid', clientSecret: 'cs', code: 'c0de', redirectUri: 'http://127.0.0.1:1', verifier: 'v', tokenUrl: `${base}/token` })
    expect(t.refreshToken).toBe('rt')
    expect(Object.fromEntries(new URLSearchParams(api.last.body))).toEqual({
      client_id: 'cid',
      client_secret: 'cs',
      code: 'c0de',
      redirect_uri: 'http://127.0.0.1:1',
      grant_type: 'authorization_code',
      code_verifier: 'v',
    })
    api.reply(400, { error: 'invalid_grant', error_description: 'Bad code' })
    await expect(exchangeCode('google', { clientId: 'c', clientSecret: 's', code: 'x', redirectUri: 'r', verifier: 'v', tokenUrl: `${base}/token` })).rejects.toThrow(/Bad code/)
    await api.close()
  })

  it('catches the loopback redirect, and refuses a mismatched state', async () => {
    const { redirectUri, code } = await awaitRedirect('good-state', 5000)
    expect((await fetch(`${redirectUri}/?state=evil&code=x`)).status).toBe(400)
    const ok = await fetch(`${redirectUri}/?state=good-state&code=the-code`)
    expect(await ok.text()).toMatch(/Connected/)
    expect(await code).toBe('the-code')
  })

  it('reads the client from env or the downloaded JSON, and says what is missing', () => {
    expect(clientFromEnv('google', { GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' })).toEqual({ clientId: 'a', clientSecret: 'b' })
    const f = join(mkdtempSync(join(tmpdir(), 'oauth-')), 'client.json')
    writeFileSync(f, JSON.stringify({ installed: { client_id: 'fid', client_secret: 'fsec' } }))
    expect(clientFromEnv('google', { GOOGLE_OAUTH_CREDENTIALS: f })).toEqual({ clientId: 'fid', clientSecret: 'fsec' })
    expect(() => clientFromEnv('microsoft', {})).toThrow(/MS_CLIENT_ID/)
  })

  it('upserts .env.local without disturbing other lines, at 0600', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'oauth-')), '.env.local')
    writeFileSync(f, 'TELEGRAM_BOT_TOKEN=abc\nGOOGLE_REFRESH_TOKEN=old\n')
    upsertEnvFile(f, { GOOGLE_REFRESH_TOKEN: 'new', GOOGLE_CLIENT_ID: 'cid' })
    expect(readFileSync(f, 'utf8')).toBe('TELEGRAM_BOT_TOKEN=abc\nGOOGLE_REFRESH_TOKEN=new\nGOOGLE_CLIENT_ID=cid\n')
    expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(() => upsertEnvFile(f, { X: 'a\nEVIL=1' })).toThrow(/multi-line/)
  })
})
