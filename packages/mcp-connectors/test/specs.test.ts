import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildRequest, CONNECTORS, ConnectorRuntime, MAX_OUTPUT, normalizeArgs, requiredEnv, type AuthSpec, type ConnectorSpec } from '../src/index'
import { fakeEnv, MockApi } from './mock'

// The conformance test every connector is held to (SPEC I1, I2). It is what
// "contract-tested" means in the docs: each tool, run with its own example,
// reaches a mock server with a sane method, a fully-filled path, and the
// connector's credentials attached. It does NOT mean the live service was hit.

const RISKS = ['read', 'write', 'outbound', 'destructive']

describe('connector specs are well formed (I1)', () => {
  it('ships a broad catalogue with unique ids', () => {
    const ids = CONNECTORS.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/)
  })

  for (const spec of CONNECTORS) {
    describe(spec.id, () => {
      it('has the metadata the app and docs show', () => {
        expect(spec.name).toBeTruthy()
        expect(spec.description.length).toBeGreaterThan(10)
        expect(spec.docs).toMatch(/^https:\/\//)
        expect(spec.tools.length).toBeGreaterThan(0)
      })

      it('every tool has a unique snake_case name, a risk, a description and an example', () => {
        const names = spec.tools.map((t) => t.name)
        expect(new Set(names).size).toBe(names.length)
        for (const t of spec.tools) {
          expect(t.name, t.name).toMatch(/^[a-z][a-z0-9_]*$/)
          expect(RISKS, `${t.name} risk`).toContain(t.risk)
          expect(t.description.length, `${t.name} description`).toBeGreaterThan(8)
          expect(t.example, `${t.name} example`).toBeTypeOf('object')
          expect(!!t.build || (!!t.method && !!t.path), `${t.name} needs build() or method+path`).toBe(true)
          for (const [pn, p] of Object.entries(t.params)) expect(p.description, `${t.name}.${pn}`).toBeTruthy()
          if (!t.build && t.path) {
            for (const m of t.path.matchAll(/\{([\w.]+)\}/g)) {
              const declared = Object.entries(t.params).some(([n, p]) => p.in === 'path' && (p.wire ?? n) === m[1])
              expect(declared, `${t.name}: path param {${m[1]}} must be declared with in: 'path'`).toBe(true)
            }
          }
          // A read tool that uses a mutating verb is almost always a
          // misclassification. (POST-based search/query APIs set build().)
          if (t.risk === 'read' && !t.build) expect(['GET'], `${t.name} is read but uses ${t.method}`).toContain(t.method)
          if (/(^|_)(delete|remove|trash|merge|refund|cancel)(_|$)/.test(t.name)) {
            expect(['destructive'], `${t.name} sounds destructive`).toContain(t.risk)
          }
          if (/(^|_)(send|post|reply|invite|share|publish)(_|$)/.test(t.name)) {
            expect(['outbound', 'destructive'], `${t.name} sounds outbound`).toContain(t.risk)
          }
        }
      })

      it('every example validates and builds a complete request', () => {
        for (const t of spec.tools) {
          const args = normalizeArgs(t, t.example)
          const req = buildRequest(t, args)
          expect(req.path, t.name).not.toMatch(/\{[\w.]+\}/)
          expect(req.path, t.name).not.toContain('undefined')
        }
      })
    })
  }
})

function expectAuth(spec: ConnectorSpec, auth: AuthSpec, seen: { headers: Record<string, any>; query: Record<string, string> }, env: Record<string, string>) {
  switch (auth.kind) {
    case 'bearer':
      expect(seen.headers.authorization).toBe(`${auth.prefix ?? 'Bearer'} ${env[auth.env]}`)
      break
    case 'header':
      expect(seen.headers[auth.header.toLowerCase()]).toBe(`${auth.prefix ?? ''}${env[auth.env]}`)
      break
    case 'basic':
    case 'basic-key':
      expect(String(seen.headers.authorization)).toMatch(/^Basic /)
      break
    case 'query':
      expect(seen.query[auth.param]).toBe(env[auth.env])
      break
    case 'oauth-refresh':
      expect(seen.headers.authorization).toBe('Bearer minted-token')
      break
    case 'multi':
      for (const p of auth.parts) expectAuth(spec, p, seen, env)
      break
  }
}

describe('every tool reaches the API with method, path and auth (I2)', () => {
  const api = new MockApi()
  let base = ''
  beforeAll(async () => {
    base = await api.listen()
  })
  afterAll(() => api.close())

  for (const spec of CONNECTORS) {
    it(spec.id, async () => {
      const env: Record<string, string> = {
        ...fakeEnv(requiredEnv(spec)),
        [`AGENTDA_CONNECTOR_${spec.id.toUpperCase().replace(/-/g, '_')}_URL`]: base,
        AGENTDA_OAUTH_TOKEN_URL: `${base}/__token`,
      }
      if (spec.baseUrlEnv) env[spec.baseUrlEnv] = base
      const rt = new ConnectorRuntime(spec, env)
      for (const t of spec.tools) {
        const before = api.seen.length
        // OAuth connectors mint a token on first use (cached after), so the
        // mock answers the token endpoint by path rather than by queue order.
        api.reply(200, {})
        const res = await rt.call(t.name, t.example)
        expect(res.ok, `${t.name}: ${res.text}`).toBe(true)
        const calls = api.seen.slice(before).filter((s) => s.path !== '/__token')
        expect(calls.length, `${t.name} made ${calls.length} calls`).toBe(1)
        const call = calls[0]
        const req = buildRequest(t, normalizeArgs(t, t.example))
        expect(call.method, t.name).toBe(req.method)
        expectAuth(spec, spec.auth, call, env)
        if (req.method !== 'GET' && req.body !== undefined) expect(call.body.length, `${t.name} body`).toBeGreaterThan(0)
      }
    })
  }
})

describe('engine behaviour', () => {
  it('validates required args, enums and types before any request', () => {
    const t = CONNECTORS.find((c) => c.id === 'github')!.tools.find((x) => x.name === 'issues_list')!
    expect(() => normalizeArgs(t, { repo: 'x' })).toThrow(/owner/)
    expect(() => normalizeArgs(t, { owner: 'o', repo: 'r', state: 'weird' })).toThrow(/one of/)
    expect(normalizeArgs(t, { owner: 'o', repo: 'r' }).state).toBe('open')
  })

  it('names the missing credential instead of sending an empty header', async () => {
    const spec = CONNECTORS.find((c) => c.id === 'github')!
    const rt = new ConnectorRuntime(spec, {})
    // The model relays this, so it names both ways a person may have connected.
    await expect(rt.call('repos_list', {})).rejects.toThrow(/GITHUB_TOKEN is not set — connect this service in the Agentda app if it is listed there, or set GITHUB_TOKEN in \.env\.local/)
  })

  it('reports HTTP errors as text the bot can relay', async () => {
    const api = new MockApi()
    const base = await api.listen()
    const spec = CONNECTORS.find((c) => c.id === 'github')!
    api.reply(403, { message: 'Resource not accessible by integration' })
    const rt = new ConnectorRuntime(spec, { GITHUB_TOKEN: 't', AGENTDA_CONNECTOR_GITHUB_URL: base })
    const r = await rt.call('repos_list', {})
    expect(r.ok).toBe(false)
    expect(r.text).toMatch(/403.*not accessible/)
    await api.close()
  })

  it('truncates huge responses and says so', async () => {
    const api = new MockApi()
    const base = await api.listen()
    const spec = CONNECTORS.find((c) => c.id === 'github')!
    api.reply(200, 'x'.repeat(50_000), 'text/plain')
    const rt = new ConnectorRuntime(spec, { GITHUB_TOKEN: 't', AGENTDA_CONNECTOR_GITHUB_URL: base })
    const r = await rt.call('pr_diff', { owner: 'o', repo: 'r', number: 1 })
    expect(r.text.length).toBeLessThan(25_000)
    expect(r.text).toMatch(/truncated/)
    // The cut falls inside the emoji. Half of one would be left as invalid
    // text for whichever model reads the result.
    api.reply(200, `${'x'.repeat(MAX_OUTPUT - 1)}😀${'y'.repeat(100)}`, 'text/plain')
    const split = await rt.call('pr_diff', { owner: 'o', repo: 'r', number: 1 })
    expect(split.text).toContain('xx\n… [truncated')
    await api.close()
  })
})
