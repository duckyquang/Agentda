// How the gate should treat each coding tool. The server itself holds no
// permission logic (one gate, one audit trail); it only publishes which of its
// tools are safe to auto-approve and which send data off the machine.

// Every tool the server exposes, in registration order. The server test checks
// the live tools/list against this, so the classification below cannot drift
// from what is actually on offer.
export const CODE_TOOLS = [
  'read', 'write', 'edit', 'multi_edit', 'glob', 'grep', 'ls',
  'bash', 'bash_output', 'bash_kill',
  'git_status', 'git_diff', 'git_log', 'git_branch', 'git_commit', 'git_push',
  'todo_write', 'todo_read', 'checkpoints', 'undo', 'web_fetch',
] as const

export type CodeTool = (typeof CODE_TOOLS)[number]

// Auto-approvable: they look but do not touch. todo_write is here on purpose —
// it only rewrites the server's own todos.json, and a bot that has to ask
// before updating its own checklist stops keeping one. bash_output only reads
// a job that was already approved when it started.
export const CODE_READ_ONLY: CodeTool[] = [
  'read', 'glob', 'grep', 'ls',
  'git_status', 'git_diff', 'git_log',
  'todo_read', 'todo_write', 'checkpoints', 'bash_output',
]

// Outbound: data leaves the machine (or an untrusted page comes in). These stay
// on the always-ask list even in Auto.
export const CODE_OUTBOUND: CodeTool[] = ['git_push', 'web_fetch']

// Everything else — write, edit, multi_edit, bash, bash_kill, git_commit,
// git_branch, undo — is gated by omission: a tool nobody classified is a tool
// that asks.
