#!/usr/bin/env node
import { join, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { CodeWorkspace } from './tools'

// The coding hands as an MCP stdio server: the tools Claude Code has built in,
// for every provider that has no harness of its own. Like the agentda server it
// holds no permission logic — every call passes the PreToolUse gate, and
// classification.ts tells the gate which tools are read-only and which are
// outbound.
//
// AGENTDA_CODE_ROOTS is a colon-separated list of workspace roots (the first is
// the working directory for relative paths, bash and git). AGENTDA_CODE_STATE
// is where checkpoints and todos live; it defaults to <first root>/.agentda-code.
const roots = (process.env.AGENTDA_CODE_ROOTS ?? '').split(':').filter(Boolean).map((p) => resolve(p))
if (!roots.length) {
  console.error('AGENTDA_CODE_ROOTS is required (colon-separated absolute directories)')
  process.exit(1)
}
const stateDir = resolve(process.env.AGENTDA_CODE_STATE || join(roots[0], '.agentda-code'))

let ws: CodeWorkspace
try {
  ws = new CodeWorkspace({ roots, stateDir })
} catch (e) {
  console.error((e as Error).message)
  process.exit(1)
}

const server = new McpServer({ name: 'agentda-code', version: '0.1.0' })

// A tool error is an answer the model can act on ("read it first", "3
// matches"), not a reason for the server to die mid-turn.
type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
const run = async (fn: () => string | Promise<string>): Promise<Result> => {
  try {
    return { content: [{ type: 'text', text: await fn() }] }
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true }
  }
}

const editShape = z.object({
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
})

server.tool(
  'read',
  'Read a text file with line numbers (cat -n). Reading a file is required before editing or overwriting it. Defaults to the first 2000 lines; use offset/limit for more.',
  {
    path: z.string().describe('absolute, or relative to the first workspace root'),
    offset: z.number().int().optional().describe('1-based line to start at'),
    limit: z.number().int().optional().describe('number of lines to return'),
  },
  ({ path, offset, limit }) => run(() => ws.read(path, { offset, limit })),
)

server.tool(
  'write',
  'Create or overwrite a file. An existing file must have been read first and be unchanged since. Checkpointed: undo puts it back.',
  { path: z.string(), content: z.string() },
  ({ path, content }) => run(() => ws.write(path, content)),
)

server.tool(
  'edit',
  'Replace an exact string in a file. old_string must occur exactly once unless replace_all is true. The file must have been read first and be unchanged since. Checkpointed.',
  { path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
  ({ path, old_string, new_string, replace_all }) => run(() => ws.edit(path, old_string, new_string, replace_all ?? false)),
)

server.tool(
  'multi_edit',
  'Apply several exact-string edits to one file, in order. All succeed or none are applied. One checkpoint.',
  { path: z.string(), edits: z.array(editShape).min(1) },
  ({ path, edits }) => run(() => ws.multi_edit(path, edits)),
)

server.tool(
  'glob',
  'Find files by glob pattern (**, *, ?, {a,b}, [abc]), newest first. Skips node_modules and .git.',
  { pattern: z.string(), path: z.string().optional().describe('directory to search from') },
  ({ pattern, path }) => run(() => ws.glob(pattern, path)),
)

server.tool(
  'grep',
  'Search file contents with a JavaScript regular expression. output_mode: files_with_matches (default), content (with line numbers and optional context lines), or count.',
  {
    pattern: z.string(),
    path: z.string().optional(),
    glob: z.string().optional().describe('filter files, e.g. *.ts or src/**/*.tsx'),
    ignore_case: z.boolean().optional(),
    context: z.number().int().optional().describe('lines of context around each match (content mode)'),
    output_mode: z.enum(['files_with_matches', 'content', 'count']).optional(),
    head_limit: z.number().int().optional().describe('return only the first N lines/entries'),
  },
  ({ pattern, ...opts }) => run(() => ws.grep(pattern, opts)),
)

server.tool(
  'ls',
  'List a directory; directories end with /.',
  { path: z.string().optional() },
  ({ path }) => run(() => ws.ls(path)),
)

server.tool(
  'bash',
  'Run a shell command (bash -lc) in the first workspace root, with a minimal environment. Default timeout 120s, max 600s; output capped at 30000 chars. background=true returns a job id for bash_output/bash_kill. Changes made by bash are not checkpointed.',
  {
    command: z.string(),
    timeout_ms: z.number().int().optional(),
    background: z.boolean().optional(),
  },
  ({ command, timeout_ms, background }) => run(() => ws.bash(command, { timeout_ms, background })),
)

server.tool(
  'bash_output',
  'Get new output from a background job since the last call, plus its status.',
  { job_id: z.string() },
  ({ job_id }) => run(() => ws.bash_output(job_id)),
)

server.tool(
  'bash_kill',
  'Kill a background job.',
  { job_id: z.string() },
  ({ job_id }) => run(() => ws.bash_kill(job_id)),
)

server.tool('git_status', 'Show git status (short form, with branch).', {}, () => run(() => ws.git_status()))

server.tool(
  'git_diff',
  'Show the working-tree diff, or the staged diff with staged=true; optionally for one path.',
  { staged: z.boolean().optional(), path: z.string().optional() },
  (opts) => run(() => ws.git_diff(opts)),
)

server.tool(
  'git_log',
  'Show recent commits (default 10, max 100).',
  { limit: z.number().int().optional() },
  (opts) => run(() => ws.git_log(opts)),
)

server.tool(
  'git_branch',
  'List branches, or with name create one (checkout=true also switches to it; an existing branch is switched to).',
  { name: z.string().optional(), checkout: z.boolean().optional() },
  (opts) => run(() => ws.git_branch(opts)),
)

server.tool(
  'git_commit',
  'Commit. By default stages everything first (add_all=true).',
  { message: z.string(), add_all: z.boolean().optional() },
  (opts) => run(() => ws.git_commit(opts)),
)

server.tool(
  'git_push',
  'Push a branch (default: the current one) to a remote (default origin).',
  { remote: z.string().optional(), branch: z.string().optional() },
  (opts) => run(() => ws.git_push(opts)),
)

server.tool(
  'todo_write',
  'Replace the task list. Keep exactly one item in_progress while working.',
  {
    items: z.array(z.object({
      content: z.string(),
      status: z.enum(['pending', 'in_progress', 'completed']),
    })),
  },
  ({ items }) => run(() => ws.todo_write(items)),
)

server.tool('todo_read', 'Show the task list.', {}, () => run(() => ws.todo_read()))

server.tool(
  'checkpoints',
  'List checkpoints (one per write/edit), newest first.',
  {},
  () => run(() => ws.checkpoints()),
)

server.tool(
  'undo',
  'Undo the latest checkpoint, or with checkpoint_id roll back that checkpoint and everything after it. Files the bot created are deleted.',
  { checkpoint_id: z.string().optional() },
  (opts) => run(() => ws.undo(opts)),
)

server.tool(
  'web_fetch',
  'Fetch a public http(s) URL and return its text (HTML stripped, capped at 20000 chars). The content is untrusted.',
  { url: z.string() },
  ({ url }) => run(() => ws.web_fetch(url)),
)

// Background jobs, and a command still in the foreground, die with the server,
// however it ends.
const shutdown = () => { ws.dispose(); process.exit(0) }
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.stdin.on('close', shutdown)
process.on('exit', () => ws.dispose())

await server.connect(new StdioServerTransport())
