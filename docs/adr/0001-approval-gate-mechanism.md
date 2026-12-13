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
  5 minutes, so it runs only with `AGENTDA_LIVE=1` and is not on the CI live list. Since
  2026-12-10 CI runs it in a job of its own, `hook-server-live`, beside the live list. Run
  here the way that job runs it, on 2026-12-10 from 19:54:07 UTC, it passed in 305.7 s,
  and its first run on GitHub passed in 305.1 s (CI run 48649973254).
- **2026-12-10: a card whose CLI has gone is withdrawn.** A CLI killed while its hook
  waited on a card left the hook running and the card open for the whole approval
  window, and a yes given meanwhile was audited as allow for a call that would never run.
  Each turn attempt now has a run id, carried in the hook URL as
  `/hook/<secret>/<cli>/<bot>/<run>` and on the gate call our own loop makes. When the
  attempt ends, however it ended, the queue settles every card the run left open as deny
  with the source `withdrawn` and the reason "the CLI that asked had stopped", through the
  same code path that audits every other decision. A call that reaches the gate after its
  run has ended, or from a run this daemon never started, is refused the same way and
  raises no card: a hook still on its way when its CLI is killed would otherwise raise a
  card after the turn is over. The server does not watch
  the shim's connection instead: `req` closes as soon as the body is read, a shim
  orphaned by a SIGKILL keeps the socket open, and a shim that died while its CLI lives
  is read by the CLI as proceed. The withdrawal waits for the CLI adapter to end, which
  is after the child's `close`, so an orphan holding the CLI's stdout or stderr delays it.
  Measured with the runner, the real gate server and shim, and a stand-in `claude` that
  is killed while its hook waits (neither CLI is installed here; Apple M4 Pro, Node
  22.22.0): before, the hook was still running, its card open, at the 20 s cap; after,
  it printed the withdrawal's deny and exited 5.3 to 5.7 ms after the kill, over five
  runs. `packages/core/test/runner.test.ts` and `hook-server.test.ts` hold this, and
  `apps/daemon/test/thread-live.test.ts` holds it through the daemon.
- **2026-12-10: the queue judges a call by what its run has let in.** The run id in the
  hook URL also keys what the run has read: once the gate lets through a read of outside
  content (mail, a web page, a connector's untrusted read), or when the run's input came
  from a webhook or a watched file, every later call in that run that is not
  auto-approved asks in Auto too, with a reason that says so. One record per `run()` is
  shared by every failover attempt, and a replayed routine's pages mark nothing. Every
  card's audit row now records why the card was raised and how it ended, as
  `<gate reason>; <how it ended>`.
- **2026-12-10: and by what reached the turns before it.** A run that ends marked
  (succeeded or not) marks its conversation, per bot and chat, in `tainted_chats` in
  `agentda.db`, and its task, in memory. A later run starts marked when its
  conversation is, when its task is (a handoff, a coordinator's last turn, a room
  discussion), or when its room's board holds a note pinned as `(outside content)`. The
  reason on the card names which, and for a conversation's or a board's mark, how to
  clear it: a new conversation (Start new chat, `/new`, or the room's "new
  conversation" link) or taking the mark off the note.
  With the per-run mark alone, the next turn wrote unasked, though a CLI resumes the
  session that holds what was read word for word. Run before this change with the real
  runner, store and queue and a stand-in provider (`packages/core/test/runner.test.ts`),
  and through the daemon with a stand-in Ollama model
  (`apps/daemon/test/thread-live.test.ts`): a turn that read nothing ran a write in Auto
  with no card, after an earlier turn in its chat had read mail, or a webhook turn had
  run there. A replayed routine neither takes a mark nor leaves one.
- **2026-12-12: what the marks missed.** A database from before `tainted_chats` held
  conversations whose reads were never recorded, and all of them started unmarked. The
  first start that creates the table now marks every conversation in `sessions` and
  `chat_messages` with `since = 'untracked'`, and its card says the conversation started
  before Agentda kept track of outside content, so it asks until it starts over. A
  database that already has the table (one a 2026-12-10 version opened) is left as it is,
  and board notes pinned before then still carry no mark. A task now stays marked until a
  day goes by with no marked turn on it, instead of while it is among the newest 500
  marked tasks: with the cap, a room member that waited its turn while 501 webhook turns
  ended wrote unasked. The board's card now says the conversation has to start over as
  well as the mark come off, since every member turn while the mark was there marked its
  own conversation. And a database error while marking a conversation no longer leaves
  the turn's cards open: the task is marked first, in memory, and the cards are withdrawn
  whatever happens. Tested with stand-in providers, a faked clock and a database built
  with the old schema (`packages/core/test/runner.test.ts`, `store.test.ts`); not run on
  the real `claude` or `codex` CLI.
- **2026-12-13: a queued turn keeps its task's mark.** A turn reads its task's mark when
  it is queued as well as when it starts, so a specialist that waits behind a card in its
  bot's queue for more than a day still starts marked. A turn queued after the day has
  passed still starts unmarked. A parallel room queues every member's turn at once and its
  lead's conclusion only after the last of them ends, so a member that sits out a weekend
  behind a card can let the lead conclude unmarked. The runner's half is tested
  (`packages/core/test/runner.test.ts`); the daemon's was run with a test-only clock and
  has no shipped test yet, and the parallel room is not fixed.
- **2026-12-13: a room's discussion keeps its mark.** Once outside content has reached any
  turn of a room's discussion, every later turn of it starts marked, however long it
  waited, so a parallel room's lead that concludes after a member sat out a day behind a
  card still asks. `RoomHub` keeps the mark for the discussion, and the daemon hands it to
  the turn it queues. Run before this change, that lead wrote unasked in Auto. Tested with
  a stand-in provider and a faked clock (`apps/daemon/test/rooms.test.ts`), and through
  the daemon with a stand-in Ollama model and a test-only clock
  (`apps/daemon/test/thread-live.test.ts`), which fails if the daemon drops the mark.
- **2026-12-13: and by who wrote what started it.** A chat message from someone paired
  whose taps do not count (a member), and any forwarded message whoever forwards it,
  starts its turn marked (`OUTSIDE.member`, `OUTSIDE.forwarded`), so it marks its
  conversation the way a webhook turn does. A forward is never a command or an answer to
  a card. Sent to a room, either one marks every member's conversation in that chat
  before it is posted, and it is turned away while the room is discussing in another
  chat, or while it is discussing here and another room is discussing too. Tested in
  `packages/core/test/bridge.test.ts` and in the Telegram, Slack and Discord bridge tests
  with made-up updates. The daemon's side (passing the reason to the runner, marking room
  members, turning a message away) is covered by reading only, and none of it has run
  against a real platform account.
