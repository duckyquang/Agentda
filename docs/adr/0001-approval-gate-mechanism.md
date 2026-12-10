# ADR 0001: the approval gate rides on a PreToolUse hook, not `--permission-prompt-tool`

Status: accepted, 2026-08-12 · Verified against claude 2.1.206 on macOS

## Context

PRD FR-20 and PLAN Phase 1 both specified the Claude gate as `--permission-prompt-tool`
pointing at an MCP tool the daemon hosts. That flag does not exist in claude 2.1.206
(`claude --help` has no `--permission-prompt-tool`; the permission surface is
`--permission-mode`, `--allowedTools`/`--disallowedTools`, `--tools`, and hooks). The docs
were written against an older or assumed CLI generation.

We need an interception point that can hold a tool call while a human decides, for up to
the FR-22 approval window, without wedging the session.

## Decision

Use a **PreToolUse hook**. The daemon runs a loopback HTTP server and writes a settings
file (loaded with `--settings`, which composes with `--setting-sources ""` so the user's
own hooks stay excluded) whose hook command is a small curl shim. The shim POSTs the hook
payload to the daemon and prints the verdict the daemon returns.

Verified behavior, by running it:

- The hook fires **before** the tool executes and receives `session_id`, `tool_name`, and
  `tool_input` on stdin.
- Returning `permissionDecision: "deny"` blocks the call — the target file was never
  created and the model was told it was denied.
- Returning `"allow"` lets it proceed.
- The CLI **waits** for the hook: a hook that slept 6s stretched the turn by 6s. That is
  what makes a blocking human gate possible at all.
- `timeout` on the hook entry (seconds) is accepted; we set it above the approval window,
  and set `MCP_TOOL_TIMEOUT` on the spawn for the same reason, so the CLI never cancels a
  pending approval out from under the human.

Live tests (`AGENTDA_LIVE=1`, `packages/provider-claude/test/gate-live.test.ts`) assert
deny / allow / timeout-to-deny end to end against the real binary.

## Consequences

- The gate needs no SDK and no credential handling: a genuine binary plus a hook config,
  which keeps the compliance stance in R1 intact.
- Tool availability and approval stay separate (FR-11): granted tools are passed via
  `--tools` / `--mcp-config`, never `--allowedTools`, so every call still reaches the hook.
- The hook is a subprocess per tool call, so the shim must stay tiny; curl is already
  present on macOS and Linux. If that assumption ever breaks, replace the shim with a
  compiled helper — the daemon side does not change.
- Fail-closed by construction: if the daemon is unreachable or the gate throws, the shim's
  output is not a valid allow, and the daemon's own error path returns an explicit deny.
- Codex has no equivalent blocking hook, which is why FR-20's Codex half stays unresolved
  until its adapter lands in Phase 2 — this ADR does not change that.

## Later changes

- **2026-08-13: a Node client instead of curl.** `gate-<cli>.sh` runs
  `node gate-<cli>.mjs`. Node is always there, since the daemon runs on it, and curl's
  handling of a piped body hung a turn in testing. Every failure still prints a deny.
- **2026-12-10: the shim no longer outlives a daemon that is gone.** It printed deny at
  once, but its deadline timer kept it alive for the approval window plus 30 s, 30.5
  minutes by default, and the CLI waits for its hook to exit on every gated call. Run
  with a real daemon and a stand-in `claude` (the real CLI is not installed here): before
  the fix the hook was still running at the run's 20 s cap; after it, it printed deny and
  exited 0 in 392 ms. `packages/core/test/hook-server.test.ts` holds both shims to an
  exit within 5 s.
- **2026-12-10: an answer may take the whole approval window.** The client used `fetch`,
  which gives up after 5 minutes with no answer. So a card answered later was already
  lost: the shim had printed deny and the CLI had dropped the call, while the card stayed
  open and an allow tapped then was audited as allow for a call that never ran. The client
  now uses `node:http`, with the socket's own timeout set to the approval window plus 30 s.
  Run with a real gate server and approval queue on the 30-minute default, the shim
  started as a child the way the CLI starts it, and the allow given at 305 s (neither CLI
  is installed here): before the fix the `claude` hook printed deny at 301.7 s and the
  `codex` hook at 302.0 s; after it the `claude` hook printed allow at 305.5 s and the
  `codex` hook printed nothing, its allow, at 305.8 s.
  `packages/core/test/hook-server-live.test.ts` holds both to that and takes about
  5 minutes, so it runs only with `AGENTDA_LIVE=1` and is not on the CI live list.
