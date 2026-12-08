import { createServer, type IncomingMessage, type Server } from 'node:http'

export interface Seen {
  method: string
  path: string
  query: Record<string, string>
  headers: IncomingMessage['headers']
  body: string
}

// A stand-in for any vendor API: records every request and answers with
// whatever the test queued (default: 200 {}). Bound to loopback on a random
// port, so no test ever reaches a real service.
export class MockApi {
  seen: Seen[] = []
  private replies: { status: number; body: unknown; type?: string }[] = []
  private server: Server
  port = 0

  constructor() {
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        this.seen.push({ method: req.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body })
        // Token endpoints answer themselves, so OAuth connectors need no
        // choreography in tests.
        const r =
          url.pathname === '/__token'
            ? { status: 200, body: { access_token: 'minted-token', expires_in: 3600 }, type: undefined }
            : (this.replies.shift() ?? { status: 200, body: {} })
        res.writeHead(r.status, { 'content-type': r.type ?? 'application/json' })
        res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body))
      })
    })
  }

  reply(status: number, body: unknown, type?: string): this {
    this.replies.push({ status, body, type })
    return this
  }

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.port = (this.server.address() as { port: number }).port
    return `http://127.0.0.1:${this.port}`
  }

  get last(): Seen {
    return this.seen[this.seen.length - 1]
  }

  close(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()))
  }
}

// Fake credentials for every env var a connector names, so the auth layer has
// something to send and the test can see it was sent.
export function fakeEnv(names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((n) => [n, n.endsWith('_URL') ? '' : `test-${n.toLowerCase()}`]))
}
