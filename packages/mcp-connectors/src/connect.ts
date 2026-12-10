import { randomBytes } from 'node:crypto'
import { Authenticator } from './auth'
import { gmail } from './connectors/google'
import { connector } from './connectors/index'
import { resolveBaseUrl } from './engine'
import { awaitRedirect, consentUrl, exchangeCode, type OAuthProvider, pkce, PROVIDERS, scopesFor } from './oauth'

// Connecting a service while the daemon runs. The terminal command and the
// app's setup page both end up here, so a credential is asked for, checked
// and described the same way whichever one the person used. Nothing in this
// file stores anything: the caller decides where a token lives.

// fetch says only "fetch failed" when the network is down and keeps the reason
// (no such host, connection refused) on `cause`. Anything else thrown here
// already says what went wrong.
const explain = (what: string, err: unknown) => {
  const cause = (err as { cause?: { message?: string; code?: string } }).cause
  return cause ? `could not reach ${what}: ${cause.message || cause.code}` : (err as Error).message
}

export interface Consent {
  // What the person opens in a browser.
  url: string
  // Settles when they come back, refuse, or the wait runs out.
  done: Promise<{ refreshToken: string; scope?: string }>
  // Closes the loopback listener early; done then rejects, unless the browser
  // had already come back, in which case the exchange under way finishes.
  cancel(): void
}

export async function startConsent(
  provider: OAuthProvider,
  opts: { clientId: string; clientSecret: string; connectors?: string[]; timeoutMs?: number; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv },
): Promise<Consent> {
  const { clientId, clientSecret, fetchImpl = fetch, env = process.env } = opts
  const scopes = scopesFor(provider, opts.connectors)
  const state = randomBytes(16).toString('hex')
  const { verifier, challenge } = pkce()
  const { redirectUri, code, close } = await awaitRedirect(state, opts.timeoutMs)
  const tokenUrl = env.AGENTDA_OAUTH_TOKEN_URL || PROVIDERS[provider].tokenUrl
  const done = code.then(async (c) => {
    const exchange = exchangeCode(provider, { clientId, clientSecret, code: c, redirectUri, verifier, tokenUrl }, fetchImpl)
    const { refreshToken, scope } = await exchange.catch((err) => {
      throw new Error(explain(provider, err))
    })
    return { refreshToken, scope }
  })
  // A route hands back the URL and returns; it may attach its handler a tick
  // later, or drop the consent when the page reloads. Either way a refusal
  // must not be the unhandled rejection that takes the daemon down.
  done.catch(() => {})
  return { url: consentUrl(provider, { clientId, redirectUri, scopes, state, challenge }), done, cancel: close }
}

// The client as Google's console hands it over: the JSON behind "Download
// JSON" on an OAuth client, pasted whole.
export function parseGoogleClient(input: string): { clientId: string; clientSecret: string } {
  let j: any
  try {
    j = JSON.parse(input)
  } catch {
    throw new Error('that is not JSON: paste the whole file Google Cloud Console downloads for your OAuth client (Credentials, then Download JSON)')
  }
  const c = j?.installed ?? j?.web ?? {}
  if (!c.client_id || !c.client_secret) {
    throw new Error('that JSON has no client_id and client_secret: it has to be the file for an OAuth client ID, not a service account key or an API key')
  }
  return { clientId: c.client_id, clientSecret: c.client_secret }
}

// Asks GitHub whose token this is. A personal token may call /user whatever
// its scopes, so a refusal is about the token itself and not what it may do.
export async function checkGithub(token: string, opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {}): Promise<{ login: string; name?: string }> {
  const { env = process.env, fetchImpl = fetch } = opts
  const t = token.trim()
  // This is pasted text. A line break in the middle cannot go in a header, and
  // fetch's own error for one quotes the whole value back, token and all.
  if (!/^[\x21-\x7e]+$/.test(t)) {
    throw new Error('that is not a GitHub token: a token is one unbroken run of characters, with no spaces or line breaks — copy it again from github.com/settings/tokens')
  }
  const spec = connector('github')!
  const base = resolveBaseUrl(spec, env)
  const res = await fetchImpl(`${base}/user`, {
    headers: { ...spec.headers, 'user-agent': 'agentda-connectors', authorization: `Bearer ${t}` },
  }).catch((err) => {
    throw new Error(explain('GitHub', err))
  })
  const data = ((await res.json().catch(() => null)) ?? {}) as { login?: string; name?: string | null; message?: string }
  const said = data.message ?? res.statusText
  if (res.status === 401) {
    throw new Error(`GitHub refused that token (${said}): check you copied all of it and it has not expired, or create a new one at github.com/settings/tokens`)
  }
  if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked whose token that is: ${said}`)
  // GitHub itself never answers 200 without a login. A sign-in page does, and
  // so does an address that is not the API (GitHub Enterprise's own site).
  if (!data.login) throw new Error(`the answer from ${base} names no account, so it did not come from GitHub's API: check that address, or a proxy answering in its place`)
  return { login: data.login, name: data.name ?? undefined }
}

// The cheapest read each service has. Gmail and Drive answer with the
// account's own address. Calendar's primary id only usually matches it
// (Google's wording), so it is not passed off as one.
const PROBES: Record<string, { path: string; email?: (d: any) => string | undefined }> = {
  gmail: { path: '/users/me/profile', email: (d) => d.emailAddress },
  gcalendar: { path: '/calendars/primary' },
  gdrive: { path: '/about?fields=user(emailAddress)', email: (d) => d.user?.emailAddress },
}

// Why a Google API said no, in words that lead to the fix. The two refusals a
// new connection meets both carry their reason in the body: the API was never
// switched on in the person's own Cloud project, or its box was left unticked
// on the consent screen.
function refusal(name: string, status: number, data: any): string {
  const said = data?.error?.message ?? 'no reason given'
  const body = JSON.stringify(data)
  if (/SERVICE_DISABLED|accessNotConfigured/.test(body)) {
    return `the ${name} API is not enabled in your Google Cloud project: enable it under APIs & Services, give it a minute, then check again. Google said: ${said}`
  }
  if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/.test(body)) {
    return `access to ${name} was not granted: connect Google again and leave ${name} ticked on Google's consent screen. Google said: ${said}`
  }
  if (status === 403) {
    return `${name} refused the request (403). Usually the ${name} API is not enabled in your Google Cloud project, or ${name} was left unticked on Google's consent screen. Google said: ${said}`
  }
  return `${name} returned ${status}: ${said}`
}

// One refresh, then one small read per service, so a page can show each as
// working or say why not. Nothing Google or the network does makes this
// reject: a dead sign-in fails every service asked for, with the reason.
export async function checkGoogle(
  creds: { clientId: string; clientSecret: string; refreshToken: string },
  connectors: string[],
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<{ email?: string; services: Record<string, { ok: boolean; error?: string }> }> {
  const { env = process.env, fetchImpl = fetch } = opts
  const known = Object.keys(PROBES).join(', ')
  // With nothing to report it on, a dead sign-in would come back looking fine.
  if (!connectors.length) throw new Error(`name at least one service to check (${known})`)
  const unknown = connectors.filter((id) => !Object.hasOwn(PROBES, id))
  if (unknown.length) throw new Error(`no check for ${unknown.join(', ')} (try ${known})`)
  const names = PROVIDERS.google.env
  // Not the whole environment: the daemon's may hold a token for some other
  // account (GOOGLE_ACCESS_TOKEN), and these credentials must not pass on it.
  const own = { AGENTDA_OAUTH_TOKEN_URL: env.AGENTDA_OAUTH_TOKEN_URL, [names.id]: creds.clientId, [names.secret]: creds.clientSecret, [names.refresh]: creds.refreshToken }
  const auth = new Authenticator(gmail.auth, own, fetchImpl)
  const services: Record<string, { ok: boolean; error?: string }> = {}
  let headers: Record<string, string>
  try {
    headers = (await auth.apply()).headers
  } catch (err) {
    for (const id of connectors) services[id] = { ok: false, error: explain('Google', err) }
    return { services }
  }
  let email: string | undefined
  for (const id of connectors) {
    const spec = connector(id)!
    try {
      const res = await fetchImpl(resolveBaseUrl(spec, env) + PROBES[id].path, { headers: { accept: 'application/json', ...headers } })
      const data = await res.json().catch(() => null)
      // Google answers these reads in JSON. A 200 that is not JSON came from
      // something in between, and must not pass for the service working.
      if (res.ok && !data) throw new Error(`${spec.name} answered ${res.status} but not in JSON, so it was not Google's API that answered: check for a proxy or a sign-in page in the way`)
      if (res.ok) email ??= PROBES[id].email?.(data)
      services[id] = res.ok ? { ok: true } : { ok: false, error: refusal(spec.name, res.status, data) }
    } catch (err) {
      services[id] = { ok: false, error: explain(spec.name, err) }
    }
  }
  return { email, services }
}
