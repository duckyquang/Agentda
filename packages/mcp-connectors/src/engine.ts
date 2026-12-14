import { Authenticator } from './auth'
import { fetchPublic } from './net'
import type { ConnectorSpec, HttpRequest, ParamSpec, ToolSpec } from './types'

type Env = Record<string, string | undefined>

// Output cap per call. A model drowning in a 2 MB JSON listing does worse work
// than one given the first 24k characters and told there is more.
export const MAX_OUTPUT = 24_000

export class ToolInputError extends Error {}

// Validates and defaults arguments against the spec. The MCP layer validates
// too (zod), but this runs for every caller — tests, the CLI, anything — so the
// engine never builds a request out of something malformed.
export function normalizeArgs(tool: ToolSpec, input: Record<string, unknown>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [name, p] of Object.entries(tool.params)) {
    let v = input[name]
    if (v === undefined || v === null || v === '') {
      if (p.default !== undefined) v = p.default
      else if (p.required) throw new ToolInputError(`${tool.name}: missing required argument "${name}"`)
      else continue
    }
    out[name] = coerce(tool.name, name, p, v)
  }
  return out
}

function coerce(tool: string, name: string, p: ParamSpec, v: unknown): unknown {
  const bad = () => new ToolInputError(`${tool}: "${name}" must be ${p.type}${p.enum ? ` (one of ${p.enum.join(', ')})` : ''}`)
  switch (p.type) {
    case 'string': {
      if (typeof v !== 'string' && typeof v !== 'number') throw bad()
      const s = String(v)
      if (p.enum && !p.enum.includes(s)) throw bad()
      return s
    }
    case 'number':
    case 'integer': {
      const n = typeof v === 'string' ? Number(v) : v
      if (typeof n !== 'number' || Number.isNaN(n) || (p.type === 'integer' && !Number.isInteger(n))) throw bad()
      return n
    }
    case 'boolean':
      if (typeof v === 'boolean') return v
      if (v === 'true' || v === 'false') return v === 'true'
      throw bad()
    case 'array':
      if (!Array.isArray(v)) throw bad()
      return v
    case 'object':
      if (typeof v !== 'object' || Array.isArray(v)) throw bad()
      return v
  }
}

// The request a tool call becomes, before auth. Pure, so specs can be checked
// without a network.
export function buildRequest(tool: ToolSpec, args: Record<string, any>): HttpRequest {
  if (tool.build) return tool.build(args)
  if (!tool.method || !tool.path) throw new Error(`${tool.name}: spec has neither build() nor method+path`)
  let path = tool.path
  const query: Record<string, any> = {}
  const headers: Record<string, string> = {}
  let body: Record<string, unknown> | undefined
  for (const [name, p] of Object.entries(tool.params)) {
    if (!(name in args) || !p.in) continue
    const wire = p.wire ?? name
    const v = args[name]
    if (p.in === 'path') path = path.replace(`{${wire}}`, encodeURIComponent(String(v)))
    else if (p.in === 'query') query[wire] = Array.isArray(v) ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : v
    else if (p.in === 'header') headers[wire] = String(v)
    else (body ??= {})[wire] = v
  }
  if (/\{[\w.]+\}/.test(path)) throw new ToolInputError(`${tool.name}: path still has unfilled parameters: ${path}`)
  return { method: tool.method, path, query, body, bodyType: tool.bodyType, headers }
}

export function resolveBaseUrl(spec: ConnectorSpec, env: Env = process.env): string {
  // Test and self-hosting override, per connector.
  const override = env[`AGENTDA_CONNECTOR_${spec.id.toUpperCase().replace(/-/g, '_')}_URL`]
  if (override) return override.replace(/\/$/, '')
  if (spec.baseUrlEnv) {
    const v = env[spec.baseUrlEnv]
    if (!v) throw new Error(`${spec.name} needs ${spec.baseUrlEnv} (your site/instance URL)`)
    return v.replace(/\/$/, '')
  }
  return spec.baseUrl.replace(/\/$/, '')
}

function fullUrl(spec: ConnectorSpec, req: HttpRequest, env: Env, authQuery: Record<string, string>): string {
  const base = resolveBaseUrl(spec, env)
  const override = env[`AGENTDA_CONNECTOR_${spec.id.toUpperCase().replace(/-/g, '_')}_URL`]
  let url: URL
  if (/^https?:\/\//.test(req.path)) {
    // Absolute paths (upload hosts and the like) still follow an override, so a
    // test server sees every call and nothing leaks to the real service.
    url = new URL(req.path)
    if (override) {
      const o = new URL(override)
      url = new URL(o.origin + o.pathname.replace(/\/$/, '') + url.pathname + url.search)
    }
  } else {
    url = new URL(base + (req.path.startsWith('/') ? req.path : `/${req.path}`))
  }
  for (const [k, v] of Object.entries({ ...req.query, ...authQuery })) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  return url.toString()
}

function encodeBody(req: HttpRequest): { body?: string; contentType?: string } {
  if (req.body === undefined || req.method === 'GET') return {}
  if (req.bodyType === 'raw') return { body: String(req.body), contentType: req.contentType ?? 'text/plain' }
  if (req.bodyType === 'form') {
    const form = new URLSearchParams()
    const add = (k: string, v: unknown) => {
      if (v === undefined || v === null) return
      if (Array.isArray(v)) v.forEach((x, i) => add(`${k}[${i}]`, x))
      else if (typeof v === 'object') for (const [kk, vv] of Object.entries(v as object)) add(`${k}[${kk}]`, vv)
      else form.append(k, String(v))
    }
    for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) add(k, v)
    return { body: form.toString(), contentType: 'application/x-www-form-urlencoded' }
  }
  return { body: JSON.stringify(req.body), contentType: req.contentType ?? 'application/json' }
}

export interface CallResult {
  ok: boolean
  status: number
  text: string
}

// Runs one tool of one connector end to end: validate, build, authenticate,
// send, shape, truncate. Errors come back as text for the model rather than
// throwing, because "403: insufficient scope" is something the bot can report.
export class ConnectorRuntime {
  readonly auth: Authenticator

  constructor(
    readonly spec: ConnectorSpec,
    private env: Env = process.env,
    private fetchImpl: typeof fetch = fetch,
  ) {
    this.auth = new Authenticator(spec.auth, env, fetchImpl)
  }

  tool(name: string): ToolSpec {
    const t = this.spec.tools.find((x) => x.name === name)
    if (!t) throw new ToolInputError(`${this.spec.id} has no tool called ${name}`)
    return t
  }

  async call(name: string, input: Record<string, unknown>): Promise<CallResult> {
    const tool = this.tool(name)
    const args = normalizeArgs(tool, input)
    const req = buildRequest(tool, args)
    let res = await this.send(req)
    if (res.status === 401 && this.auth.invalidate()) res = await this.send(req)
    const raw = await res.text()
    if (!res.ok) {
      return { ok: false, status: res.status, text: truncate(`${this.spec.name} returned ${res.status}: ${raw || res.statusText}`) }
    }
    let data: unknown = raw
    if ((res.headers.get('content-type') ?? '').includes('json') && raw) {
      try {
        data = JSON.parse(raw)
      } catch {
        // keep as text
      }
    }
    // GraphQL reports failures in a 200.
    if (data && typeof data === 'object' && Array.isArray((data as any).errors) && (data as any).errors.length && !(data as any).data) {
      return { ok: false, status: res.status, text: truncate(`${this.spec.name} error: ${JSON.stringify((data as any).errors)}`) }
    }
    const shaped = tool.transform ? tool.transform(data, args) : data
    const text = typeof shaped === 'string' ? shaped : JSON.stringify(shaped, null, 1)
    return { ok: true, status: res.status, text: truncate(text || `(${res.status}, empty response)`) }
  }

  private async send(req: HttpRequest): Promise<Response> {
    const auth = await this.auth.apply()
    const url = fullUrl(this.spec, req, this.env, auth.query)
    const { body, contentType } = encodeBody(req)
    const overridden = !!this.env[`AGENTDA_CONNECTOR_${this.spec.id.toUpperCase().replace(/-/g, '_')}_URL`]
    const send = this.spec.publicOnly && !overridden ? (u: string, init: RequestInit) => fetchPublic(this.fetchImpl, u, init) : this.fetchImpl
    return send(url, {
      method: req.method,
      headers: {
        accept: 'application/json',
        'user-agent': 'agentda-connectors',
        ...this.spec.headers,
        ...(contentType ? { 'content-type': contentType } : {}),
        ...req.headers,
        ...auth.headers,
      },
      body,
    })
  }
}

// The first `max` characters, less a trailing half of an emoji. A cut by index
// can split one, half of one is not valid text, and some model APIs refuse a
// whole request that carries it.
export const cut = (s: string, max: number) => s.slice(0, max).replace(/[\ud800-\udbff]$/, '')

export function truncate(s: string, max = MAX_OUTPUT): string {
  return s.length <= max ? s : `${cut(s, max)}\n… [truncated ${s.length - max} more characters — narrow the query to see them]`
}

// Small helpers specs use to keep responses readable.
export const pick = <T extends Record<string, any>>(o: T, keys: string[]): Partial<T> =>
  Object.fromEntries(keys.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]])) as Partial<T>

export const pickAll = (list: unknown, keys: string[]): unknown[] =>
  Array.isArray(list) ? list.map((x) => pick(x as Record<string, any>, keys)) : []

// A brief copies a listed title word for word, and the chat page links an
// address in a reply, https:host in a Markdown link too, so a listed title
// keeps none. The page reads https:"@host as the host. http::Uri has no host
// and stays. A path ends before a letter past ASCII, as Chinese runs on after
// it with no space; a host keeps them, as the URL parser does. Nothing here
// may backtrack far: a stranger can write a title of any length.
const ADDRESS = /([a-z][a-z\d+.-]{0,31}:\/\/|https?:(?!:[^\s@]*(?!\S)))[^\s/?#\\]*[!-~]*/gi
const TRAILING = '<>"\'`.,;:!?)]*_'
export const listedTitle = (title: unknown) => {
  if (typeof title !== 'string') return title
  // Looked for as a brief may tidy it: with no character nothing draws in
  // ASCII text, and no space by the // of https:// before a host.
  const bare = title
    .replace(/(?<=[!-~])\p{Default_Ignorable_Code_Point}+(?=[!-~])/gu, '')
    .replace(/(?<=https?:)\s*\/\/\s*(?=[^\s/?#.]*\.[^\s/?#]*[/?#])/gi, '//')
  const shown = bare.replace(ADDRESS, (url: string, scheme: string) => {
    let end = url.length
    while (end > 0 && TRAILING.includes(url[end - 1])) end--
    return end > scheme.length ? `(link removed)${url.slice(end)}` : url
  })
  return shown === bare ? title : shown
}
