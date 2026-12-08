import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { GOOGLE_SCOPES } from './connectors/google'
import { MS_SCOPES } from './connectors/microsoft'

// The one-time consent flow behind `pnpm connect google|microsoft`.
//
// It is the installed-app flow both vendors document for desktop software: a
// loopback redirect on 127.0.0.1, PKCE, and the user's OWN OAuth client (made
// in their own Google Cloud / Entra console). Agentda never ships a client id
// and never sees a password; what it keeps is a refresh token, written to
// .env.local with 0600, which the connectors trade for short-lived access
// tokens. Revoking it in the vendor's account page cuts every connector off.

export type OAuthProvider = 'google' | 'microsoft'

export const PROVIDERS: Record<OAuthProvider, { authUrl: string; tokenUrl: string; env: { id: string; secret: string; refresh: string }; scopes: Record<string, string[]> }> = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    env: { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET', refresh: 'GOOGLE_REFRESH_TOKEN' },
    scopes: GOOGLE_SCOPES,
  },
  microsoft: {
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    env: { id: 'MS_CLIENT_ID', secret: 'MS_CLIENT_SECRET', refresh: 'MS_REFRESH_TOKEN' },
    scopes: MS_SCOPES,
  },
}

// Scopes for the chosen connectors (all of the provider's when none named).
export function scopesFor(provider: OAuthProvider, connectors: string[] = []): string[] {
  const table = PROVIDERS[provider].scopes
  const ids = connectors.length ? connectors : Object.keys(table)
  const unknown = ids.filter((id) => !table[id])
  if (unknown.length) throw new Error(`not ${provider} connectors: ${unknown.join(', ')} (try ${Object.keys(table).join(', ')})`)
  const all = new Set(ids.flatMap((id) => table[id]))
  if (provider === 'microsoft') all.add('offline_access')
  return [...all]
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function consentUrl(
  provider: OAuthProvider,
  o: { clientId: string; redirectUri: string; scopes: string[]; state: string; challenge: string },
): string {
  const u = new URL(PROVIDERS[provider].authUrl)
  u.searchParams.set('client_id', o.clientId)
  u.searchParams.set('redirect_uri', o.redirectUri)
  u.searchParams.set('response_type', 'code')
  u.searchParams.set('scope', o.scopes.join(' '))
  u.searchParams.set('state', o.state)
  u.searchParams.set('code_challenge', o.challenge)
  u.searchParams.set('code_challenge_method', 'S256')
  if (provider === 'google') {
    // offline + consent is what makes Google issue a refresh token every time,
    // not just the first time this client was approved.
    u.searchParams.set('access_type', 'offline')
    u.searchParams.set('prompt', 'consent')
  }
  return u.toString()
}

export async function exchangeCode(
  provider: OAuthProvider,
  o: { clientId: string; clientSecret: string; code: string; redirectUri: string; verifier: string; tokenUrl?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ refreshToken: string; accessToken: string; scope?: string }> {
  const res = await fetchImpl(o.tokenUrl ?? PROVIDERS[provider].tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: o.clientId,
      client_secret: o.clientSecret,
      code: o.code,
      redirect_uri: o.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: o.verifier,
    }),
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, string>
  if (!res.ok || !data.refresh_token) {
    throw new Error(
      `${provider} did not issue a refresh token (${res.status}): ${data.error_description ?? data.error ?? 'no refresh_token in the response'}`,
    )
  }
  return { refreshToken: data.refresh_token, accessToken: data.access_token, scope: data.scope }
}

// Reads the client from env, or from the JSON Google's console downloads
// (`{"installed": {"client_id", "client_secret"}}`).
export function clientFromEnv(provider: OAuthProvider, env: NodeJS.ProcessEnv = process.env): { clientId: string; clientSecret: string } {
  const names = PROVIDERS[provider].env
  let clientId = env[names.id]
  let clientSecret = env[names.secret]
  const file = provider === 'google' ? env.GOOGLE_OAUTH_CREDENTIALS : undefined
  if ((!clientId || !clientSecret) && file && existsSync(file)) {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const c = j.installed ?? j.web ?? {}
    clientId ??= c.client_id
    clientSecret ??= c.client_secret
  }
  if (!clientId || !clientSecret) {
    throw new Error(
      provider === 'google'
        ? 'set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (or GOOGLE_OAUTH_CREDENTIALS=/path/to/client.json) — see docs/connectors.md'
        : 'set MS_CLIENT_ID and MS_CLIENT_SECRET from your Entra app registration — see docs/connectors.md',
    )
  }
  return { clientId, clientSecret }
}

// Upserts KEY=value lines in an env file without disturbing the rest, and
// keeps it 0600: it holds credentials.
export function upsertEnvFile(path: string, values: Record<string, string>): void {
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
  for (const [k, v] of Object.entries(values)) {
    if (/[\r\n]/.test(v)) throw new Error(`refusing to write a multi-line value for ${k}`)
    const i = lines.findIndex((l) => l.startsWith(`${k}=`))
    if (i >= 0) lines[i] = `${k}=${v}`
    else {
      if (lines.length && lines[lines.length - 1] === '') lines.pop()
      lines.push(`${k}=${v}`, '')
    }
  }
  writeFileSync(path, lines.join('\n'), { mode: 0o600 })
  chmodSync(path, 0o600)
}

// Waits for the browser to come back to the loopback redirect with a code.
// Resolves once, then closes; times out so a closed tab doesn't hang forever.
export function awaitRedirect(state: string, timeoutMs = 5 * 60_000): Promise<{ redirectUri: string; code: Promise<string> }> {
  return new Promise((resolveStart, rejectStart) => {
    let settle!: (v: string) => void
    let fail!: (e: Error) => void
    const code = new Promise<string>((res, rej) => {
      settle = res
      fail = rej
    })
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const got = url.searchParams.get('code')
      const err = url.searchParams.get('error')
      if (url.searchParams.get('state') !== state) {
        res.writeHead(400).end('State mismatch — close this tab and run the command again.')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
        got ? '<h2>Connected.</h2><p>You can close this tab and go back to the terminal.</p>' : `<h2>Not connected</h2><p>${err ?? 'no code'}</p>`,
      )
      clearTimeout(timer)
      server.close()
      if (got) settle(got)
      else fail(new Error(`consent was not given: ${err ?? 'no code returned'}`))
    })
    const timer = setTimeout(() => {
      server.close()
      fail(new Error('timed out waiting for the browser'))
    }, timeoutMs)
    server.on('error', rejectStart)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      resolveStart({ redirectUri: `http://127.0.0.1:${port}`, code })
    })
  })
}
