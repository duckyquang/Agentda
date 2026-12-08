import { describe, expect, it } from 'vitest'
import { Authenticator } from '../src/auth'
import { ConnectorRuntime } from '../src/engine'
import { connector } from '../src/connectors'
import type { AuthSpec } from '../src/types'

// I3: the OAuth refresh flow. A refresh token is swapped for an access token,
// that token is reused until it nears expiry, concurrent calls share one
// refresh, and a 401 forces exactly one more refresh rather than a loop.

const spec: AuthSpec = {
  kind: 'oauth-refresh',
  provider: 'google',
  tokenUrl: 'https://oauth2.example/token',
  clientIdEnv: 'CID',
  clientSecretEnv: 'CSECRET',
  refreshTokenEnv: 'RTOKEN',
} as AuthSpec
const env = { CID: 'client', CSECRET: 'secret', RTOKEN: 'refresh-1' }

function tokenServer(expiresIn = 3600) {
  const calls: URLSearchParams[] = []
  const impl = (async (_url: string, init: RequestInit) => {
    calls.push(new URLSearchParams(String(init.body)))
    await new Promise((r) => setTimeout(r, 5))
    return new Response(JSON.stringify({ access_token: `access-${calls.length}`, expires_in: expiresIn }), { status: 200 })
  }) as unknown as typeof fetch
  return { calls, impl }
}

describe('oauth refresh (I3)', () => {
  it('exchanges the refresh token and sends the access token as a bearer', async () => {
    const t = tokenServer()
    const a = new Authenticator(spec, env, t.impl)
    expect((await a.apply()).headers.authorization).toBe('Bearer access-1')
    expect(t.calls[0].get('grant_type')).toBe('refresh_token')
    expect(t.calls[0].get('refresh_token')).toBe('refresh-1')
    expect(t.calls[0].get('client_id')).toBe('client')
  })

  it('caches the access token and shares one refresh between concurrent calls', async () => {
    const t = tokenServer()
    const a = new Authenticator(spec, env, t.impl)
    const all = await Promise.all([a.apply(), a.apply(), a.apply()])
    await a.apply()
    expect(t.calls).toHaveLength(1)
    expect(new Set(all.map((x) => x.headers.authorization))).toEqual(new Set(['Bearer access-1']))
  })

  it('refreshes again when the token is about to expire', async () => {
    const t = tokenServer(30) // inside the 60-second safety margin
    const a = new Authenticator(spec, env, t.impl)
    await a.apply()
    expect((await a.apply()).headers.authorization).toBe('Bearer access-2')
  })

  it('reports a failed refresh with the fix', async () => {
    const impl = (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as unknown as typeof fetch
    await expect(new Authenticator(spec, env, impl).apply()).rejects.toThrow(/invalid_grant.*pnpm connect google/)
  })

  it('a 401 from the API forces one refresh and one retry, not a loop', async () => {
    const seen: string[] = []
    let refreshes = 0
    const impl = (async (url: string, init: RequestInit) => {
      if (String(url).includes('/__token')) {
        refreshes++
        return new Response(JSON.stringify({ access_token: `access-${refreshes}`, expires_in: 3600 }), { status: 200 })
      }
      seen.push(String((init.headers as Record<string, string>).authorization))
      return new Response('{"error":"expired"}', { status: 401 })
    }) as unknown as typeof fetch
    const rt = new ConnectorRuntime(
      connector('gmail')!,
      {
        AGENTDA_CONNECTOR_GMAIL_URL: 'http://127.0.0.1:9',
        AGENTDA_OAUTH_TOKEN_URL: 'http://127.0.0.1:9/__token',
        GOOGLE_CLIENT_ID: 'c',
        GOOGLE_CLIENT_SECRET: 's',
        GOOGLE_REFRESH_TOKEN: 'r',
      },
      impl,
    )
    const res = await rt.call('messages_list', { query: 'from:anna' })
    expect(res.ok).toBe(false)
    expect(res.status).toBe(401)
    expect(seen).toEqual(['Bearer access-1', 'Bearer access-2'])
    expect(refreshes).toBe(2)
  })
})
