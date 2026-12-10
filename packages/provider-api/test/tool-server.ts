import { existsSync, writeFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

// A stdio MCP server for loop.test.ts with one tool per way a call can end:
// `works` returns a result, `fails` returns a result the server marks as an
// error, and `throws` answers with a protocol error, which is what makes the
// client's callTool reject, under the `code` it is given, if any. `works` and
// `fails` answer only after `ms` milliseconds when given them, so a call can
// outlast the loop's limit. `env` answers with the environment this process
// was started with, as JSON, so a test can see what reached it. A fixture, not
// a tool anyone ships.
const server = new Server({ name: 'fixture', version: '0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ['works', 'fails', 'throws', 'env'].map((name) => ({ name, inputSchema: { type: 'object' as const, properties: {} } })),
}))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === 'throws') throw Object.assign(new Error('the server gave up'), { code: req.params.arguments?.code })
  if (req.params.name === 'env') return { content: [{ type: 'text', text: JSON.stringify(process.env) }] }
  // Unref'd, so a call the loop gave up on does not keep this process alive
  // once its stdin closes.
  const ms = Number(req.params.arguments?.ms ?? 0)
  if (ms) await new Promise((r) => setTimeout(r, ms).unref())
  const ok = req.params.name === 'works'
  return { content: [{ type: 'text', text: ok ? 'done' : 'no such file' }], isError: !ok }
})

// For a test of how the loop starts its servers: one entry makes a file as it
// starts, and another answers only once that file is there, or quits after 5 s.
if (process.env.FIXTURE_MAKES) writeFileSync(process.env.FIXTURE_MAKES, '')
for (let i = 0; process.env.FIXTURE_AWAITS && !existsSync(process.env.FIXTURE_AWAITS); i++) {
  if (i === 100) process.exit(1)
  await new Promise((r) => setTimeout(r, 50))
}

await server.connect(new StdioServerTransport())
