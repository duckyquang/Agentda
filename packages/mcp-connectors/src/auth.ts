import type { AuthSpec } from './types'

type Env = Record<string, string | undefined>

// Applies a connector's credentials to one request. Credentials come from the
// environment the daemon hands the server — never from bot files, which are
// meant to be copied and shared.
export interface AuthApplied {
  headers: Record<string, string>
  query: Record<string, string>
}

interface CachedToken {
  token: string
  expiresAt: number
}

export class Authenticator {
  private cache?: CachedToken
  private inflight?: Promise<string>

  constructor(
    private spec: AuthSpec,
    private env: Env = process.env,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async apply(): Promise<AuthApplied> {
    const out: AuthApplied = { headers: {}, query: {} }
    await this.applyTo(this.spec, out)
    return out
  }

  // A 401 on an OAuth connector usually means the cached access token died
  // early (revoked, clock skew). One forced refresh is worth trying; more
  // than one is a loop.
  invalidate(): boolean {
    const had = this.hasRefresh(this.spec)
    this.cache = undefined
    return had
  }

  private hasRefresh(a: AuthSpec): boolean {
    if (a.kind === 'oauth-refresh') return !!this.env[a.refreshTokenEnv]
    if (a.kind === 'multi') return a.parts.some((p) => this.hasRefresh(p))
    return false
  }

  // The errors here reach the chat: the model relays them to someone who
  // connected from the app's page or from a terminal, so they name both ways.
  // Every connector shares this one, and the app does not connect them all.
  private need(name: string): string {
    const v = this.env[name]
    if (!v) throw new Error(`missing credential: ${name} is not set — connect this service in the Agentda app if it is listed there, or set ${name} in .env.local and restart the daemon`)
    return v
  }

  private async applyTo(a: AuthSpec, out: AuthApplied): Promise<void> {
    switch (a.kind) {
      case 'none':
        return
      case 'bearer':
        out.headers.authorization = `${a.prefix ?? 'Bearer'} ${this.need(a.env)}`
        return
      case 'header':
        out.headers[a.header.toLowerCase()] = `${a.prefix ?? ''}${this.need(a.env)}`
        return
      case 'basic':
        out.headers.authorization = `Basic ${Buffer.from(`${this.need(a.userEnv)}:${this.need(a.passEnv)}`).toString('base64')}`
        return
      case 'basic-key':
        out.headers.authorization = `Basic ${Buffer.from(`${this.need(a.env)}:`).toString('base64')}`
        return
      case 'query':
        out.query[a.param] = this.need(a.env)
        return
      case 'oauth-refresh':
        out.headers.authorization = `Bearer ${await this.accessToken(a)}`
        return
      case 'multi':
        for (const p of a.parts) await this.applyTo(p, out)
        return
    }
  }

  private async accessToken(a: Extract<AuthSpec, { kind: 'oauth-refresh' }>): Promise<string> {
    // A pre-minted token is allowed for quick tests, but only when no refresh
    // token exists: a refresh token is the durable setup and should win.
    if (!this.env[a.refreshTokenEnv] && a.accessTokenEnv && this.env[a.accessTokenEnv]) {
      return this.env[a.accessTokenEnv] as string
    }
    if (this.cache && this.cache.expiresAt > Date.now() + 60_000) return this.cache.token
    // Concurrent tool calls share one refresh rather than stampeding the token
    // endpoint.
    this.inflight ??= this.refresh(a).finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  private async refresh(a: Extract<AuthSpec, { kind: 'oauth-refresh' }>): Promise<string> {
    const tokenUrl = this.env.AGENTDA_OAUTH_TOKEN_URL || a.tokenUrl
    const body = new URLSearchParams({
      client_id: this.need(a.clientIdEnv),
      client_secret: this.need(a.clientSecretEnv),
      refresh_token: this.need(a.refreshTokenEnv),
      grant_type: 'refresh_token',
      ...(a.provider === 'microsoft' && a.scopes ? { scope: a.scopes.join(' ') } : {}),
    })
    const res = await this.fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    })
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string }
    if (!res.ok || !data.access_token) {
      const said = data.error_description ?? data.error ?? 'no access_token'
      const name = a.provider[0].toUpperCase() + a.provider.slice(1)
      // The app's page connects Google; Microsoft has only the command.
      const again = `connect ${name} again${a.provider === 'google' ? ', in the Agentda app or' : ''} with \`pnpm connect ${a.provider}\``
      // invalid_grant is the token endpoint saying the refresh token itself is
      // dead: nothing but a new consent brings it back. On Google a consent
      // screen left in Testing causes this every 7 days, so it is said here.
      if (data.error === 'invalid_grant') {
        const testing = a.provider === 'google' ? '. Google ends a sign-in after 7 days while the OAuth consent screen is in Testing' : ''
        throw new Error(`the ${name} sign-in has expired or was revoked (${said}): ${again}${testing}`)
      }
      throw new Error(`token refresh failed (${res.status}): ${said} — if it keeps failing, ${again}`)
    }
    this.cache = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 }
    return data.access_token
  }
}
