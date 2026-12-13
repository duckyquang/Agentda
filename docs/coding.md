# Coding hands for every provider

On Claude Code a bot already has Claude Code's own tools. `packages/mcp-code` gives the
same set to **every** provider, including API-key bots and local models, as an MCP server
the daemon attaches when a bot sets `code = true`:

```toml
code = true
scope = ["~/code/my-project"]   # the first scope entry is the workspace root
```

`examples/bots/coder` is a ready persona with sensible approve and always-ask lists and a
`fix-a-bug` skill.

## Tools

| tool | what it does | gate |
|---|---|---|
| `read` | file with line numbers, offset and limit | read-only |
| `write` | create or overwrite a file | gated |
| `edit` | exact-string replace, unique match or `replace_all` | gated |
| `multi_edit` | several edits to one file, all or nothing | gated |
| `glob`, `grep`, `ls` | find files; regex search with globs and context lines | read-only |
| `bash` | run a command in the workspace, with a timeout, capped output, background mode | gated, always-ask in the example |
| `bash_output`, `bash_kill` | read or stop a background job | read-only / gated |
| `git_status`, `git_diff`, `git_log` | look at the repo | read-only |
| `git_branch`, `git_commit` | branch and commit | gated |
| `git_push` | push | outbound: always-ask |
| `todo_write`, `todo_read` | the bot's task list | read-only |
| `checkpoints`, `undo` | list and restore snapshots | read-only / gated |
| `web_fetch` | fetch a public URL (private addresses refused at every redirect) | outbound |

## What goes beyond Claude Code

- **Read before edit, and staleness checks.** An edit is refused unless the file was read
  in this session, and refused again if the file changed on disk since that read. A bot
  can't overwrite your concurrent change with an old copy.
- **Checkpoints and undo.** Every write and edit snapshots the file first (`cp-0001`, …).
  `undo` puts files back, and deletes files the bot created. An approval you regret can be
  rolled back.
- **Confinement.** Every path is resolved inside the workspace roots with the same
  symlink-safe check the file tools use, so `../` and symlinks pointing out are refused.
- **No secret leakage into the shell.** `bash` runs with a minimal environment (PATH,
  HOME, a few locale variables), not the daemon's, so API keys in `.env.local` are not
  visible to commands the model writes. `git_push` alone gets three more when the daemon
  has them: the ssh agent (`SSH_AUTH_SOCK`) and the ssh command you set (`GIT_SSH_COMMAND`
  or `GIT_SSH`), so a push goes the way it would from your own terminal. Whatever the push
  runs gets them too, and what it prints comes back to the model. That includes your ssh
  command, whose errors can quote it whole, the repository's `pre-push` and
  `reference-transaction` hooks, and any program its `.git/config` names for a push, such
  as a remote's `receivepack`, an `ext::` remote, a `credential.helper` or `core.askPass`
  for an http(s) remote, or `core.sshCommand` when `GIT_SSH_COMMAND` isn't set. The bot
  can rewrite that file, or a hook that's already there, with its file tools, and what it
  puts there can use your ssh agent while it runs. So keep passwords out of
  `GIT_SSH_COMMAND` (no `sshpass -p`): keep keys in the agent, and per-host settings in
  `~/.ssh/config`.

State (read hashes, checkpoints, todos) lives in `<bot>/code-state/`.

## Evidence

`packages/mcp-code/test/tools.test.ts` and `server.test.ts` cover C1–C7 against real
files, a real shell and a real temporary git repo. [`docs/evidence/coding-live-audit.md`](evidence/coding-live-audit.md)
is a live run on the `claude` CLI (model: haiku, 2026-12-08, `apps/daemon/test/coding-live.test.ts`): the bot
read a broken file, edited it under Auto mode, and its `bash` call to run the test stopped
for a human approval before it ran. The audit log rows are in the file.
