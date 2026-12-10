import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface Seen {
  method: string
  path: string // query string included
  headers: IncomingMessage['headers']
  body: any // parsed JSON, undefined when the request had none
}

// A stand-in for a model vendor's HTTP API: records every request and answers
// with whatever the test queued (default: 200 {}). Bound to loopback on a
// random port, so no test ever reaches a real service or spends a real key.
export class MockApi {
  seen: Seen[] = []
  private replies: ((res: ServerResponse) => void)[] = []
  private server: Server

  constructor() {
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        this.seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: body ? JSON.parse(body) : undefined })
        const reply = this.replies.shift()
        if (reply) return reply(res)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      })
    })
  }

  reply(status: number, body: unknown): this {
    this.replies.push((res) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
    return this
  }

  // An event stream, written one piece at a time with a pause between, so the
  // test decides where the network cuts it. With drop, the connection goes
  // away after the last piece instead of the reply ending.
  stream(pieces: (string | Buffer)[], drop = false): this {
    this.replies.push(async (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const p of pieces) {
        res.write(p)
        await new Promise((r) => setTimeout(r, 5))
      }
      if (drop) res.destroy()
      else res.end()
    })
    return this
  }

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}`
  }

  get last(): Seen {
    return this.seen[this.seen.length - 1]
  }

  close(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()))
  }
}
