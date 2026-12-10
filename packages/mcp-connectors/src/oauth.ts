import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { GOOGLE_SCOPES } from './connectors/google'
import { MS_SCOPES } from './connectors/microsoft'

// The pieces of the one-time consent flow. startConsent (connect.ts) runs them
// in order, for `pnpm connect google|microsoft` and for a running daemon.
//
// It is the installed-app flow both vendors document for desktop software: a
// loopback redirect on 127.0.0.1, PKCE, and the user's OWN OAuth client (made
// in their own Google Cloud / Entra console). Agentda never ships a client id
// and never sees a password; what it keeps is a refresh token, stored 0600,
// which the connectors trade for short-lived access tokens. Revoking it in
// the vendor's account page cuts every connector off.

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
  // hasOwn, not table[id]: the ids can come off a request, and "constructor"
  // is on every object.
  const unknown = ids.filter((id) => !Object.hasOwn(table, id))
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
// Resolves once, then closes; times out so a closed tab doesn't hang forever,
// and close() ends the wait early. The pages it serves are read by someone who
// started from the app or from a terminal, so they name both.
export function awaitRedirect(
  state: string,
  timeoutMs = 5 * 60_000,
): Promise<{ redirectUri: string; code: Promise<string>; close(): void }> {
  return new Promise((resolveStart, rejectStart) => {
    let settle!: (v: string) => void
    let fail!: (e: Error) => void
    const code = new Promise<string>((res, rej) => {
      settle = res
      fail = rej
    })
    // A refusal or a timeout can land before the caller is listening, or with
    // nobody listening at all, and Node ends the process on a rejection no one
    // handles. This runs inside the daemon, so the rejection is marked handled
    // here; whoever does await `code` still gets it.
    code.catch(() => {})
    let timer: NodeJS.Timeout | undefined
    const stop = (err?: Error) => {
      clearTimeout(timer)
      server.close()
      if (err) fail(err)
    }
    const text = { 'content-type': 'text/plain; charset=utf-8' }
    const server = createServer((req, res) => {
      // Only the query is read: new URL() throws on a request for "//", which
      // anything on this machine can send, and a throw in here ends the
      // process this runs in.
      const query = new URLSearchParams((req.url ?? '').replace(/^[^?]*\??/, ''))
      const got = query.get('code')
      const err = query.get('error')
      // close() refuses new connections and leaves open the ones it has, the
      // one the browser came back on among them. Once the wait is over the
      // state is spent there too, or a second visit would be told "Approved".
      if (!server.listening || query.get('state') !== state) {
        res
          .writeHead(400, text)
          .end('This sign-in does not match the one Agentda is waiting for. Close this tab and start again from Agentda: the app, or the command in your terminal.')
        return
      }
      if (got) {
        res
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end('<h2>Approved</h2><p>You can close this tab and go back to Agentda: the app, or the terminal you started from. It finishes connecting there.</p>')
        stop()
        settle(got)
        return
      }
      // Plain text: the reason comes off the query string, and nothing from a
      // URL belongs in HTML.
      res
        .writeHead(200, text)
        .end(`Not connected. The sign-in page answered: ${err ?? 'no code'}. To try again, close this tab and start from Agentda: the app, or the command in your terminal.`)
      stop(new Error(`consent was not given: ${err ?? 'no code returned'}`))
    })
    server.on('error', rejectStart)
    server.listen(0, '127.0.0.1', () => {
      // Started here, not before: a listener that fails to come up must leave
      // no timer behind to hold the process for the length of the wait.
      timer = setTimeout(() => stop(new Error('timed out waiting for the browser')), timeoutMs)
      const port = (server.address() as { port: number }).port
      resolveStart({ redirectUri: `http://127.0.0.1:${port}`, code, close: () => stop(new Error('cancelled before the browser came back')) })
    })
  })
}
