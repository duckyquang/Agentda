import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { Agent, get } from 'node:http'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  awaitRedirect,
  checkGithub,
  checkGoogle,
  clientFromEnv,
  consentUrl,
  exchangeCode,
  parseGoogleClient,
  pkce,
  scopesFor,
  startConsent,
  upsertEnvFile,
} from '../src/index'
import { MockApi } from './mock'

// Google and GitHub are MockApi throughout this file: a local stand-in that
// records what was sent and answers what the test queued, with bodies written
// after the vendors' documented responses. Nothing here reaches a real service
// or shows that one accepts these requests. github-live.test.ts and
// google-live.test.ts are where that is shown.

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const tmp = () => {
  const root = mkdtempSync(join(tmpdir(), 'oauth-'))
  roots.push(root)
  return root
}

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
    expect(await ok.text()).toMatch(/Approved/)
    expect(await code).toBe('the-code')
  })

  it('tells the person where to go back to, whether they started in the app or in a terminal', async () => {
    const a = await awaitRedirect('s', 5000)
    const mismatch = await (await fetch(`${a.redirectUri}/?state=other&code=x`)).text()
    const approved = await (await fetch(`${a.redirectUri}/?state=s&code=c`)).text()
    const b = await awaitRedirect('s', 5000)
    const refused = await (await fetch(`${b.redirectUri}/?state=s&error=access_denied`)).text()
    expect(refused).toMatch(/access_denied/)
    for (const page of [mismatch, approved, refused]) {
      expect(page).toMatch(/the app/)
      expect(page).toMatch(/terminal/)
    }
  })

  it('answers a refusal in plain text, so nothing taken from the URL is rendered as markup', async () => {
    const { redirectUri } = await awaitRedirect('s', 5000)
    const res = await fetch(`${redirectUri}/?state=s&error=${encodeURIComponent('<script>alert(1)</script>')}`)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
  })

  it('answers a request it cannot parse and keeps waiting, where a throw would end the daemon it runs in', async () => {
    const { redirectUri, code } = await awaitRedirect('s', 5000)
    // new URL() rejects "//" as a request target. Anything on the machine can
    // send it, and it takes no state to do so.
    expect((await fetch(`${redirectUri}//`)).status).toBe(400)
    await fetch(`${redirectUri}/?state=s&code=c`)
    expect(await code).toBe('c')
  })

  it('spends the state when the wait ends, however it ended, so a second visit is never told "Approved"', async () => {
    // fetch dials again for each request. A browser reuses the connection it
    // came back on, and closing the listener leaves that one open.
    const browser = new Agent({ keepAlive: true, maxSockets: 1 })
    const visit = (url: string) =>
      new Promise<number>((resolve, reject) => {
        get(url, { agent: browser }, (res) => res.resume().on('end', () => resolve(res.statusCode!))).on('error', reject)
      })
    try {
      const approved = await awaitRedirect('s', 5000)
      expect(await visit(`${approved.redirectUri}/?state=s&code=c`)).toBe(200)
      expect(await visit(`${approved.redirectUri}/?state=s&code=late`)).toBe(400)
      const refused = await awaitRedirect('s', 5000)
      expect(await visit(`${refused.redirectUri}/?state=s&error=access_denied`)).toBe(200)
      expect(await visit(`${refused.redirectUri}/?state=s&code=late`)).toBe(400)
      const slow = await awaitRedirect('s', 10)
      await expect(slow.code).rejects.toThrow(/timed out/)
      await expect(visit(`${slow.redirectUri}/?state=s&code=late`)).rejects.toThrow(/ECONNREFUSED/)
    } finally {
      browser.destroy()
    }
  })

  it('leaves no timer behind when the listener cannot start', async () => {
    // Listening on 127.0.0.1:0 only fails on a machine out of ports or file
    // descriptors, so the failure is put in by hand.
    const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
      queueMicrotask(() => this.emit('error', new Error('listen EMFILE: too many open files')))
      return this
    })
    vi.useFakeTimers()
    try {
      await expect(awaitRedirect('s')).rejects.toThrow(/EMFILE/)
      // The timeout is five minutes by default, and a process with nothing
      // else to do would be held open that long.
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
      listen.mockRestore()
    }
  })

  it('reads the client from env or the downloaded JSON, and says what is missing', () => {
    expect(clientFromEnv('google', { GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' })).toEqual({ clientId: 'a', clientSecret: 'b' })
    const f = join(tmp(), 'client.json')
    writeFileSync(f, JSON.stringify({ installed: { client_id: 'fid', client_secret: 'fsec' } }))
    expect(clientFromEnv('google', { GOOGLE_OAUTH_CREDENTIALS: f })).toEqual({ clientId: 'fid', clientSecret: 'fsec' })
    expect(() => clientFromEnv('microsoft', {})).toThrow(/MS_CLIENT_ID/)
  })

  it('upserts .env.local without disturbing other lines, at 0600', () => {
    const f = join(tmp(), '.env.local')
    writeFileSync(f, 'TELEGRAM_BOT_TOKEN=abc\nGOOGLE_REFRESH_TOKEN=old\n')
    upsertEnvFile(f, { GOOGLE_REFRESH_TOKEN: 'new', GOOGLE_CLIENT_ID: 'cid' })
    expect(readFileSync(f, 'utf8')).toBe('TELEGRAM_BOT_TOKEN=abc\nGOOGLE_REFRESH_TOKEN=new\nGOOGLE_CLIENT_ID=cid\n')
    expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(() => upsertEnvFile(f, { X: 'a\nEVIL=1' })).toThrow(/multi-line/)
  })
})

describe('connecting from a running daemon', () => {
  const api = new MockApi()
  let base = ''
  beforeAll(async () => {
    base = await api.listen()
  })
  afterAll(() => api.close())

  const client = { clientId: 'cid', clientSecret: 'cs' }
  // A port nothing listens on, for a host that is down. (Port 1 will not do:
  // fetch refuses to dial it at all.)
  const deadHost = async () => {
    const gone = new MockApi()
    const url = await gone.listen()
    await gone.close()
    return url
  }
  // Where the browser would be sent back to, read off the consent URL the way
  // Google reads it.
  const comeBack = (url: string, answer: string) => {
    const u = new URL(url)
    return fetch(`${u.searchParams.get('redirect_uri')}/?state=${u.searchParams.get('state')}&${answer}`)
  }

  it('runs the whole consent: a URL to open, then the refresh token once the browser comes back', async () => {
    api.reply(200, { access_token: 'at', refresh_token: 'rt', scope: 'https://www.googleapis.com/auth/gmail.modify' })
    const consent = await startConsent('google', { ...client, connectors: ['gmail'], env: { AGENTDA_OAUTH_TOKEN_URL: `${base}/token` } })
    const u = new URL(consent.url)
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(u.searchParams.get('client_id')).toBe('cid')
    expect(u.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.modify')
    const redirectUri = u.searchParams.get('redirect_uri')!
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    await comeBack(consent.url, 'code=c0de')
    // The access token minted along the way is not handed on: only what the
    // caller has to keep.
    expect(await consent.done).toEqual({ refreshToken: 'rt', scope: 'https://www.googleapis.com/auth/gmail.modify' })
    const sent = Object.fromEntries(new URLSearchParams(api.last.body))
    expect(api.last.path).toBe('/token')
    expect(sent).toMatchObject({ client_id: 'cid', client_secret: 'cs', code: 'c0de', redirect_uri: redirectUri, grant_type: 'authorization_code' })
    expect(createHash('sha256').update(sent.code_verifier).digest('base64url')).toBe(u.searchParams.get('code_challenge'))
    // A route that cancels on its way out, finished or not, changes nothing.
    consent.cancel()
    expect((await consent.done).refreshToken).toBe('rt')
  })

  it('settles a refusal, a timeout and a cancel without an unhandled rejection, however late the caller listens', async () => {
    const unhandled: unknown[] = []
    const note = (err: unknown) => unhandled.push(err)
    process.on('unhandledRejection', note)
    try {
      const refused = await startConsent('google', client)
      await comeBack(refused.url, 'error=access_denied')
      const slow = await startConsent('google', { ...client, timeoutMs: 10 })
      const dropped = await startConsent('google', client)
      dropped.cancel()
      // The listener on its own is exported too, and nobody awaits this one.
      await awaitRedirect('unwatched', 10)
      // Node reports a rejection nobody handled once the tick ends, and by
      // default ends the process over it. A daemon route returns the URL
      // first and listens later, or never.
      await new Promise((r) => setTimeout(r, 50))
      expect(unhandled).toEqual([])
      await expect(refused.done).rejects.toThrow(/consent was not given: access_denied/)
      await expect(slow.done).rejects.toThrow(/timed out waiting for the browser/)
      await expect(dropped.done).rejects.toThrow(/cancelled/)
      await expect(comeBack(dropped.url, 'code=late')).rejects.toThrow()
    } finally {
      process.off('unhandledRejection', note)
    }
  })

  it('reports a failed code exchange through done', async () => {
    api.reply(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' })
    const consent = await startConsent('google', { ...client, env: { AGENTDA_OAUTH_TOKEN_URL: `${base}/token` } })
    await comeBack(consent.url, 'code=c0de')
    await expect(consent.done).rejects.toThrow(/google did not issue a refresh token \(401\): The OAuth client was not found/)
    // The browser reached the vendor and this machine cannot: a proxy only the
    // browser knows about does that.
    const cutOff = await startConsent('google', { ...client, env: { AGENTDA_OAUTH_TOKEN_URL: `${await deadHost()}/token` } })
    await comeBack(cutOff.url, 'code=c0de')
    await expect(cutOff.done).rejects.toThrow(/^could not reach google: connect ECONNREFUSED/)
  })

  it('refuses connectors that are not the provider’s before it opens a listener', async () => {
    await expect(startConsent('google', { ...client, connectors: ['outlook'] })).rejects.toThrow(/not google connectors: outlook/)
    // The ids may come off a request, and every object has a "constructor".
    await expect(startConsent('google', { ...client, connectors: ['constructor'] })).rejects.toThrow(/not google connectors: constructor/)
  })

  it('reads the OAuth client out of the JSON Google lets you download, pasted as text', () => {
    const installed = { installed: { client_id: 'iid', project_id: 'p', client_secret: 'isec', redirect_uris: ['http://localhost'] } }
    expect(parseGoogleClient(JSON.stringify(installed, null, 2))).toEqual({ clientId: 'iid', clientSecret: 'isec' })
    expect(parseGoogleClient(JSON.stringify({ web: { client_id: 'wid', client_secret: 'wsec' } }))).toEqual({ clientId: 'wid', clientSecret: 'wsec' })
  })

  it('says what to paste when the text is something else', () => {
    expect(() => parseGoogleClient('1234-abc.apps.googleusercontent.com')).toThrow(/not JSON.*Download JSON/)
    // A service account key is the other JSON the same console hands out.
    expect(() => parseGoogleClient(JSON.stringify({ type: 'service_account', client_id: '1', private_key: 'k' }))).toThrow(/no client_id and client_secret.*OAuth client ID/)
  })

  it('asks GitHub whose token it is, with the headers the connector itself sends', async () => {
    const env = { AGENTDA_CONNECTOR_GITHUB_URL: base }
    api.reply(200, { login: 'octocat', id: 1, name: 'The Octocat', html_url: 'https://github.com/octocat' })
    expect(await checkGithub('ghp_good', { env })).toEqual({ login: 'octocat', name: 'The Octocat' })
    expect(api.last).toMatchObject({ method: 'GET', path: '/user' })
    expect(api.last.headers.authorization).toBe('Bearer ghp_good')
    expect(api.last.headers['x-github-api-version']).toBe('2022-11-28')
    // GitHub sends null for an account with no display name.
    api.reply(200, { login: 'nameless', name: null })
    expect(await checkGithub('ghp_good', { env })).toEqual({ login: 'nameless' })
  })

  it('turns a refused GitHub token into something to act on, with what GitHub said', async () => {
    const env = { AGENTDA_CONNECTOR_GITHUB_URL: base }
    api.reply(401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest', status: '401' })
    await expect(checkGithub('ghp_bad', { env })).rejects.toThrow(/GitHub refused that token \(Bad credentials\): check you copied all of it.*create a new one/)
    // Anything else is GitHub's trouble, not the token's, and is not blamed on it.
    api.reply(503, { message: 'Service unavailable' })
    await expect(checkGithub('ghp_good', { env })).rejects.toThrow(/GitHub answered 503.*Service unavailable/)
    await expect(checkGithub('ghp_good', { env: { AGENTDA_CONNECTOR_GITHUB_URL: await deadHost() } })).rejects.toThrow(/^could not reach GitHub: connect ECONNREFUSED/)
    // A good token over its limit gets a 403, and a new token would not help.
    api.reply(403, { message: 'API rate limit exceeded for user ID 1.', documentation_url: 'https://docs.github.com/rest/overview/rate-limits-for-the-rest-api' })
    await expect(checkGithub('ghp_good', { env })).rejects.toThrow(/^GitHub answered 403 when asked whose token that is: API rate limit exceeded for user ID 1\.$/)
  })

  it('does not take a 200 that names no account for GitHub: a sign-in page or the wrong address answers one too', async () => {
    const env = { AGENTDA_CONNECTOR_GITHUB_URL: base }
    const wrong = `the answer from ${base} names no account, so it did not come from GitHub's API: check that address`
    api.reply(200, '<html><title>Sign in to GitHub</title></html>', 'text/html')
    await expect(checkGithub('ghp_good', { env })).rejects.toThrow(wrong)
    // JSON this time, and still not an account.
    api.reply(200, null)
    await expect(checkGithub('ghp_good', { env })).rejects.toThrow(wrong)
  })

  it('never repeats a pasted GitHub token back, however badly it was pasted', async () => {
    const env = { AGENTDA_CONNECTOR_GITHUB_URL: base }
    const before = api.seen.length
    // fetch's own error for a header with a line break in it quotes the header.
    for (const pasted of ['ghp_first\nghp_second', 'ghp_with a space', '']) {
      const message = await checkGithub(pasted, { env }).then(
        () => '',
        (err: Error) => err.message,
      )
      expect(message).toMatch(/^that is not a GitHub token/)
      expect(message).not.toMatch(/ghp_/)
    }
    expect(api.seen.length).toBe(before)
    // The stray space or newline a paste picks up at either end is not the token.
    api.reply(200, { login: 'octocat' })
    await checkGithub('  ghp_good\n', { env })
    expect(api.last.headers.authorization).toBe('Bearer ghp_good')
  })

  const creds = { clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' }
  const googleEnv = (tokenPath = '/__token') => ({
    AGENTDA_CONNECTOR_GMAIL_URL: base,
    AGENTDA_CONNECTOR_GCALENDAR_URL: base,
    AGENTDA_CONNECTOR_GDRIVE_URL: base,
    AGENTDA_OAUTH_TOKEN_URL: `${base}${tokenPath}`,
  })
  const denied = (message: string, reason: string) => ({
    error: { code: 403, message, status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }] },
  })

  it('checks Google with one refresh and one small read per service, and names the account', async () => {
    const before = api.seen.length
    api.reply(200, { emailAddress: 'me@example.com', messagesTotal: 10, threadsTotal: 4, historyId: '7' })
    api.reply(200, { id: 'me@example.com', summary: 'me@example.com', timeZone: 'Europe/London' })
    api.reply(200, { user: { emailAddress: 'me@example.com' } })
    const r = await checkGoogle(creds, ['gmail', 'gcalendar', 'gdrive'], { env: googleEnv() })
    expect(r).toEqual({ email: 'me@example.com', services: { gmail: { ok: true }, gcalendar: { ok: true }, gdrive: { ok: true } } })
    const seen = api.seen.slice(before)
    const refreshes = seen.filter((s) => s.path === '/__token')
    expect(refreshes).toHaveLength(1)
    expect(Object.fromEntries(new URLSearchParams(refreshes[0].body))).toEqual({ client_id: 'cid', client_secret: 'cs', refresh_token: 'rt', grant_type: 'refresh_token' })
    const reads = seen.filter((s) => s.path !== '/__token')
    expect(reads.map((s) => `${s.method} ${s.path}`)).toEqual(['GET /users/me/profile', 'GET /calendars/primary', 'GET /about'])
    expect(reads[2].query).toEqual({ fields: 'user(emailAddress)' })
    for (const s of reads) expect(s.headers.authorization).toBe('Bearer minted-token')
  })

  it('says which of the two usual refusals a service hit, and still checks the others', async () => {
    api.reply(200, { emailAddress: 'me@example.com' })
    api.reply(403, denied('Google Calendar API has not been used in project 42 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=42 then retry.', 'SERVICE_DISABLED'))
    api.reply(403, denied('Request had insufficient authentication scopes.', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'))
    const r = await checkGoogle(creds, ['gmail', 'gcalendar', 'gdrive'], { env: googleEnv() })
    expect(r.email).toBe('me@example.com')
    expect(r.services.gmail).toEqual({ ok: true })
    expect(r.services.gcalendar.ok).toBe(false)
    expect(r.services.gcalendar.error).toMatch(/^the Google Calendar API is not enabled in your Google Cloud project.*Google said: Google Calendar API has not been used in project 42/)
    expect(r.services.gdrive.ok).toBe(false)
    expect(r.services.gdrive.error).toMatch(/^access to Google Drive was not granted: connect Google again and leave Google Drive ticked/)
  })

  it('names both usual causes when a 403 does not say which it is', async () => {
    api.reply(403, { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } })
    const r = await checkGoogle(creds, ['gmail'], { env: googleEnv() })
    expect(r.services.gmail.error).toMatch(/^Gmail refused the request \(403\)\. Usually the Gmail API is not enabled.*or Gmail was left unticked on Google's consent screen\. Google said: The caller does not have permission$/)
  })

  it('does not call a service working on a 200 that is not JSON: something in between answered, not Google', async () => {
    api.reply(200, '<html>Sign in to continue</html>', 'text/html')
    api.reply(200, { user: { emailAddress: 'me@example.com' } })
    const r = await checkGoogle(creds, ['gmail', 'gdrive'], { env: googleEnv() })
    expect(r.services.gmail).toEqual({ ok: false, error: expect.stringMatching(/^Gmail answered 200 but not in JSON, so it was not Google's API that answered: check for a proxy/) })
    expect(r.services.gdrive).toEqual({ ok: true })
  })

  it('reports a dead sign-in on every service asked for, after one refresh and no reads', async () => {
    const before = api.seen.length
    // /token rather than /__token: the mock always mints at the latter.
    api.reply(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
    const r = await checkGoogle(creds, ['gmail', 'gdrive'], { env: googleEnv('/token') })
    expect(r.email).toBeUndefined()
    expect(Object.keys(r.services)).toEqual(['gmail', 'gdrive'])
    for (const s of Object.values(r.services)) {
      expect(s.ok).toBe(false)
      expect(s.error).toMatch(/Google sign-in has expired or was revoked \(Token has been expired or revoked\.\).*7 days.*Testing/)
    }
    expect(api.seen.slice(before).map((s) => s.path)).toEqual(['/token'])
  })

  it('takes the address from Drive when Gmail was not asked for, and from nowhere for Calendar alone', async () => {
    api.reply(200, { id: 'me@example.com' })
    api.reply(200, { user: { emailAddress: 'me@example.com' } })
    expect((await checkGoogle(creds, ['gcalendar', 'gdrive'], { env: googleEnv() })).email).toBe('me@example.com')
    // Google only says a primary calendar's id usually matches the address.
    api.reply(200, { id: 'me@example.com' })
    expect(await checkGoogle(creds, ['gcalendar'], { env: googleEnv() })).toEqual({ email: undefined, services: { gcalendar: { ok: true } } })
  })

  it('reports a service it cannot reach rather than throwing, so one dead host does not hide the rest', async () => {
    api.reply(200, { user: { emailAddress: 'me@example.com' } })
    const r = await checkGoogle(creds, ['gmail', 'gdrive'], { env: { ...googleEnv(), AGENTDA_CONNECTOR_GMAIL_URL: await deadHost() } })
    // "fetch failed" is all fetch says; the reason under it is what helps.
    expect(r.services.gmail).toEqual({ ok: false, error: expect.stringMatching(/^could not reach Gmail: connect ECONNREFUSED/) })
    expect(r.services.gdrive).toEqual({ ok: true })
    expect(r.email).toBe('me@example.com')
    const offline = await checkGoogle(creds, ['gmail', 'gdrive'], { env: { ...googleEnv(), AGENTDA_OAUTH_TOKEN_URL: `${await deadHost()}/token` } })
    for (const s of Object.values(offline.services)) expect(s).toEqual({ ok: false, error: expect.stringMatching(/^could not reach Google: connect ECONNREFUSED/) })
  })

  it('refuses a connector it has no check for, and a list with nothing in it', async () => {
    await expect(checkGoogle(creds, ['gmail', 'gdocs'], { env: googleEnv() })).rejects.toThrow(/no check for gdocs \(try gmail, gcalendar, gdrive\)/)
    // As a key this one would vanish from the result, dead sign-in and all.
    await expect(checkGoogle(creds, ['__proto__'], { env: googleEnv('/token') })).rejects.toThrow(/no check for __proto__/)
    // A dead sign-in is reported per service, so with no service it would not
    // be reported at all.
    await expect(checkGoogle(creds, [], { env: googleEnv() })).rejects.toThrow(/name at least one service to check \(gmail, gcalendar, gdrive\)/)
  })

  it('checks the credentials it was handed, never a token the daemon happens to hold', async () => {
    const before = api.seen.length
    // The Authenticator falls back to GOOGLE_ACCESS_TOKEN when there is no
    // refresh token. For a bot that is a convenience; here it would vouch for
    // a sign-in with someone else's access.
    const r = await checkGoogle({ ...creds, refreshToken: '' }, ['gmail'], { env: { ...googleEnv(), GOOGLE_ACCESS_TOKEN: 'someone-elses' } })
    expect(r.services.gmail).toEqual({ ok: false, error: expect.stringMatching(/GOOGLE_REFRESH_TOKEN is not set/) })
    expect(api.seen.length).toBe(before)
  })
})
