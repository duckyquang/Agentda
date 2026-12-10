// A connector is a service described as data: where it lives, how it
// authenticates, and what each tool does over HTTP. One engine runs them all,
// so adding a service is writing a spec, not writing a server — and every
// spec is held to the same conformance test (shape, risk class, an example
// call that reaches a mock server with the right method, path, and auth).

// What a tool does to the world. This is the whole point of the risk field:
// the gate needs to know it, and a service's docs never say it.
//   read        — only reads; auto-approved
//   write       — changes data the account can write to (a draft, a label, a new file); gated.
//                 Not always the user's own: a folder or calendar someone shared counts too
//   outbound    — reaches other people or changes what they see (sends, posts, invites,
//                 shares, assigns); gated and always-ask
//   destructive — deletes, refunds, merges; gated and always-ask
export type Risk = 'read' | 'write' | 'outbound' | 'destructive'

export type ParamType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array'

export interface ParamSpec {
  type: ParamType
  description: string
  required?: boolean
  // Where the value goes on the wire. `path` params must appear as {name} in
  // the tool's path. `body` params are collected into a JSON object. Omitted
  // for params consumed only by a custom `build`.
  in?: 'path' | 'query' | 'body' | 'header'
  // The wire name when it differs from the tool param (e.g. `q` vs `query`).
  wire?: string
  enum?: readonly string[]
  default?: unknown
  items?: ParamType // element type for arrays
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string // relative to baseUrl, or absolute https URL
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  // How to encode body. json is the default; form for Slack/Twilio/Stripe-style
  // APIs; raw sends a string as-is with the given content type.
  bodyType?: 'json' | 'form' | 'raw'
  contentType?: string
  headers?: Record<string, string>
}

export interface ToolSpec {
  name: string
  description: string
  risk: Risk
  method?: HttpRequest['method']
  path?: string
  params: Record<string, ParamSpec>
  bodyType?: HttpRequest['bodyType']
  // For calls a flat param mapping cannot express (GraphQL, MIME, nested
  // bodies). Receives validated args; returns the full request.
  build?: (args: Record<string, any>) => HttpRequest
  // Shape the response for the model: big JSON blobs waste context and hide
  // the thing it needed.
  transform?: (data: any, args: Record<string, any>) => unknown
  // An argument set that exercises the tool. Required: it is what the
  // conformance test runs, so a tool without one is a tool nobody has called.
  example: Record<string, unknown>
}

export type AuthSpec =
  | { kind: 'none' }
  | { kind: 'bearer'; env: string; prefix?: string }
  | { kind: 'header'; header: string; env: string; prefix?: string }
  | { kind: 'basic'; userEnv: string; passEnv: string }
  // A username fixed as a literal (e.g. Stripe secret key as basic user, empty pass)
  | { kind: 'basic-key'; env: string }
  | { kind: 'query'; param: string; env: string }
  | {
      kind: 'oauth-refresh'
      provider: 'google' | 'microsoft' | 'generic'
      clientIdEnv: string
      clientSecretEnv: string
      refreshTokenEnv: string
      tokenUrl: string
      // Lets a pre-minted access token stand in for the refresh trio.
      accessTokenEnv?: string
      scopes?: string[]
    }
  // Several credentials at once, e.g. Trello's key + token as query params.
  | { kind: 'multi'; parts: AuthSpec[] }

export interface ConnectorSpec {
  id: string // pack id and MCP server name: [a-z0-9-]+
  name: string
  category: 'google' | 'microsoft' | 'dev' | 'comms' | 'productivity' | 'business' | 'web'
  description: string
  docs: string // the vendor's API reference this spec was written against
  baseUrl: string
  // Set when the base URL is per-tenant (Jira site, Shopify store, GitLab
  // host): the env var that supplies it. Overrides baseUrl.
  baseUrlEnv?: string
  auth: AuthSpec
  // Other variables its tools read when they are set, such as a default
  // sender id. A server the API loop starts gets the machine's settings and
  // what its pack names, nothing else.
  optionalEnv?: string[]
  // Extra headers every call needs (API version pins, Notion-Version, …).
  headers?: Record<string, string>
  tools: ToolSpec[]
  // Untrusted content: tools whose output is text a stranger wrote. Used by
  // the runner's taint check, so a memory write after reading mail is flagged.
  untrusted?: string[]
  // The connector fetches URLs the model chose (http, rss): every hop, redirects
  // included, must resolve to a public address. Off when a base-URL override is
  // set, which is how tests and self-hosted setups point at a local server.
  publicOnly?: boolean
  // What has actually been run against the real service, and where the record
  // is. Absent means contract-tested only, and the pack says so.
  live?: string
}

// Environment variables a connector needs before it can be attached.
export function requiredEnv(spec: ConnectorSpec): string[] {
  const walk = (a: AuthSpec): string[] => {
    switch (a.kind) {
      case 'none':
        return []
      case 'bearer':
      case 'header':
      case 'query':
      case 'basic-key':
        return [a.env]
      case 'basic':
        return [a.userEnv, a.passEnv]
      case 'oauth-refresh':
        return [a.clientIdEnv, a.clientSecretEnv, a.refreshTokenEnv]
      case 'multi':
        return a.parts.flatMap(walk)
    }
  }
  return [...new Set([...walk(spec.auth), ...(spec.baseUrlEnv ? [spec.baseUrlEnv] : [])])]
}

// The ones it reads only when they are set: the base-URL override, the token
// endpoint and a pre-minted token for OAuth, and what the spec lists itself.
export function optionalEnv(spec: ConnectorSpec): string[] {
  const oauth = (a: AuthSpec): Extract<AuthSpec, { kind: 'oauth-refresh' }>[] =>
    a.kind === 'oauth-refresh' ? [a] : a.kind === 'multi' ? a.parts.flatMap(oauth) : []
  return [
    ...new Set([
      `AGENTDA_CONNECTOR_${spec.id.toUpperCase().replace(/-/g, '_')}_URL`,
      ...oauth(spec.auth).flatMap((a) => ['AGENTDA_OAUTH_TOKEN_URL', ...(a.accessTokenEnv ? [a.accessTokenEnv] : [])]),
      ...(spec.optionalEnv ?? []),
    ]),
  ]
}
