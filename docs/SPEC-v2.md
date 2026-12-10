# Agentda v2 spec: rooms, coding hands, connectors, triggers, skills

Status: done 2026-12-08 (see the checklist for what "done" covers, and what still needs your credentials). This document is the definition of done for the v2
round. Every acceptance criterion names the test that proves it. The round is finished when
every row in [the checklist](#done-checklist) is ticked, `pnpm typecheck` is clean and
`pnpm test` is green.

## Where Grok Bot is today (December 2026)

Grok Bot is xAI's (now SpaceXAI's) agent product. It launched in beta on 2026-08-11 and
left the waitlist for enterprise customers in September. What secondary coverage agrees on
(xAI's own pages could not be fetched from this machine, so treat the details as reported):

- Named bots with roles, each with its own memory, running on a persistent cloud computer
  with a browser, filesystem and terminal. Every bot on one account shares that one
  computer, and xAI says not to treat separate bots as a security boundary.
- Group chats of two to six bots, with a "chief of staff" bot on top coordinating
  specialists (inbox, expenses, recruiting, bug fixes, ops). Team Bots went to public beta
  in late September.
- Routines: schedule triggers and event triggers.
- Teach-by-demonstration: record a workflow once, and it becomes a repeatable skill.
- Connectors (MCP-based): Gmail, Calendar, Drive, Docs, Sheets, Slides, Outlook,
  SharePoint, OneDrive, Teams, Slack, Zoom, Notion, Trello, Figma, Salesforce, HubSpot,
  Gong, Clay, Granola, GitHub, Linear, and X.
- Voice mode, web, desktop and mobile apps. About $120 a seat per month, on Grok models only.

Criticisms reviewers keep coming back to:

1. One shared computer for all bots: shared cookies, files and CLI credentials.
2. Approval cards, login requests and email drafts do not show up in group chats.
3. Approvals don't undo anything, and an "Always allow" setting bypasses them.
4. The audit trail is per conversation and not queryable, and routines keep only the 20
   most recent runs.
5. Bots act under the user's full identity rather than with the least privilege the job needs.
6. There is no published prompt-injection evaluation.

## Does Agentda match it? (before v2)

| Grok Bot | Agentda before v2 |
|---|---|
| Named bots, roles, memory | yes: persona folders and Markdown memory |
| Group chats, chief of staff | partly: a chain of `@bot:` handoffs, and an unproven coordinator flag. Bots never *discuss*. |
| Schedule routines | yes |
| Event routines | **no** |
| Teach by demonstration | yes: watch-and-learn, with a readable script |
| Browser, desktop | yes: shadow browser, plus a containerised desktop |
| Terminal and coding | only through Claude Code's built-ins; API and local-model bots get nothing |
| Connectors | email over IMAP/SMTP, plus files, memory-graph and thinking packs. **No Google, Microsoft, GitHub, Slack-as-a-tool, Notion, CRM…** |
| Voice, mobile | yes: voice notes, and a phone-friendly page |
| Skills | recorded routines only. No instruction-style skills. |

## What v2 adds

### R. Rooms: bots that talk to each other in one group chat

A room is a folder (`~/.agentda/rooms/<id>/room.toml`), like a bot. It lists members, gives
each one a **role**, and names a **protocol**. When a human posts in a room, the bots hold a
discussion in one shared transcript that every member reads before it speaks. Then the lead
writes the answer.

- **Roles** are a built-in library: `lead`, `planner`, `researcher`, `engineer`, `critic`,
  `writer`, `analyst`, `scribe`, `ops`. A room can also define its own role with a free-text
  `brief`. A role is instructions added to the bot's own prompt for room turns only, so the
  same bot can be a researcher in one room and a critic in another.
- **Protocols**:
  - `moderated` (default): the lead opens with a plan and calls on members with trailing
    `@bot: instruction` lines. Called members speak in turn, and the lead reviews what they
    said and either calls on members again or ends with a `DONE` line plus the final answer.
  - `round-robin`: every member speaks in order, each round, reading everyone before them.
    A member says `PASS` when it has nothing to add. The discussion ends when a whole round
    passes or the lead says `DONE`. The lead then writes the summary.
  - `parallel` (brainstorm): every non-lead member answers on its own and at the same time.
    The lead then sees every answer and writes the summary.
- **The shared board**: any member can end a line with `NOTE: …` to pin a fact to the
  room's `board.md`. Every member sees the board on every turn, so decisions don't get
  lost when the transcript is trimmed.
- **Safety, carried over and not weakened**: every room turn is an ordinary bot turn
  through the same runner, gate, budgets and audit log. Approval cards go to the humans in
  the room's thread (Grok Bot does not show them in group chats). Hard caps apply on total
  turns and on rounds, and a human can `/room stop` at any moment.
- **Surfaces**: `/room` chat commands (list, bind this chat to a room, post, stop, show
  board), REST endpoints, an event stream, and a Rooms view in the desktop app.

### C. Coding hands for every provider

`packages/mcp-code` gives every provider the tools Claude Code has, including API-key and
local-model bots: read with line numbers, write, exact-string edit, multi-edit, glob, grep
(regex, globs, context lines), ls, bash (with a timeout, capped output and background jobs),
git status, diff, log, commit, branch and push, a todo list, and web fetch. Two features go
beyond Claude Code:

- **Read-before-edit and staleness checks**: an edit is refused unless the file was read in
  this session and hasn't changed on disk since.
- **Checkpoints and undo**: every write is snapshotted first, and `undo` puts the files back.
  Grok Bot's approvals can't undo anything. Agentda's code edits can be undone.

Every path is confined to the bot's workspace roots through the same symlink-safe check the
file tools use. Reads are classified read-only; writes, edits, bash and commits are gated;
`git_push` and `web_fetch` count as outbound.

### I. Connectors for the common services

`packages/mcp-connectors` is one declarative engine with many service specs. Each spec
lists the tools, the HTTP call each one makes, how it authenticates, and a risk class
(`read`, `write`, `outbound`, `destructive`) for every tool. Every connector shows up as a
**pack**, so the existing gate rules apply unchanged: `read` is auto-approved, everything
else is gated, and `outbound` and `destructive` tools stay on the always-ask list even in
Auto. A bot opts in with `packs = ["gmail", "github"]`.

Coverage: Google Workspace (Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts,
Forms), Microsoft 365 (Outlook mail, Outlook calendar, OneDrive, Teams, SharePoint), GitHub, GitLab,
Linear, Jira, Confluence, Sentry, Vercel, Figma, Slack, Discord, Twilio, SendGrid, Zoom,
WhatsApp, Notion, Trello, Asana, Todoist, Airtable, ClickUp, Dropbox, Calendly, HubSpot,
Salesforce, Stripe, Shopify, Zendesk, Intercom, Pipedrive, Mailchimp, web search (Brave,
Tavily), Wikipedia, RSS, X, and a generic HTTP fetch: 50 connectors, 284 tools.

Auth: bearer token, a custom header, basic auth, query key, and OAuth refresh-token flows
for Google and Microsoft. `pnpm connect google` runs a loopback consent flow and stores the
refresh token in `.env.local` with 0600 permissions.

Honesty rule: a connector is **contract-tested**. Its requests are checked against a mock
server built from the vendor's documented API, but none has been run against the real
service until someone provides credentials. The docs say exactly that.

### T. Event triggers

Bots can be started by events as well as by schedules:

- `webhook`: `POST /hooks/<bot>/<trigger>` on the daemon. The request needs the trigger's
  secret, either as a header or as a GitHub/Stripe-style HMAC-SHA256 signature. The body
  reaches the bot fenced as untrusted data and truncated. Each trigger has a rate limit.
- `watch`: a directory inside the bot's scope. Changes are debounced, and the changed file
  names reach the bot.

### S. Skills

`<bot>/skills/<name>/SKILL.md` with `name` and `description` frontmatter. The system prompt
lists each skill's name and description, and the bot loads the full text on demand with
`mcp__agentda__skill_read`. This works the way Claude skills do: cheap to list, loaded only
when needed.

## Where v2 goes beyond Grok Bot

| Grok Bot weakness | Agentda v2 |
|---|---|
| All bots share one computer | Each bot has its own scope, browser profile, memory and desktop container |
| No approvals in group chats | Room turns use the normal gate, and cards go to the room's thread |
| Approvals don't undo anything | Code edits are checkpointed, and `undo` restores them |
| "Always allow" bypasses approvals | Outbound and destructive tools stay on always-ask even in Auto |
| Audit trail isn't queryable, routines keep 20 runs | SQLite audit log and routine ledger: everything is kept and can be filtered |
| No published prompt-injection posture | Untrusted content is fenced, memory writes after untrusted reads are flagged, and in Auto every write after one asks, in that conversation, that task and that room too |
| Grok models only, $120 a seat | Any provider with failover, running on subscriptions you already pay for |
| Chief-of-staff hierarchy only | Three protocols (moderated, round-robin, parallel), custom roles, a shared board |

## Acceptance criteria

| ID | Criterion | Test |
|---|---|---|
| R1 | room.toml loads with members, roles, protocol and caps. Unknown bots or protocols are rejected with a reason. | `packages/core/test/room.test.ts` |
| R2 | Built-in roles resolve, a custom `brief` overrides, and the role text reaches the member's prompt. | room.test.ts |
| R3 | Moderated: the lead plans, the called members speak in order, the lead concludes with DONE, and the final answer is posted. | room.test.ts |
| R4 | Round-robin: everyone speaks each round, the discussion ends when a whole round passes, then the lead summarises. | room.test.ts |
| R5 | Parallel: members run at the same time (measured overlap), then the lead synthesises. | room.test.ts |
| R6 | Every member's prompt contains the transcript of everyone before it, and the board. | room.test.ts |
| R7 | `NOTE:` lines append to the board, and the board persists to disk. | room.test.ts |
| R8 | The max-turn and max-round caps stop the discussion with a visible notice. `stop()` ends it. | room.test.ts |
| R9 | A gated tool call inside a room turn produces an approval request bound to the room's chat. Denial is reported, not bypassed. | `apps/daemon/test/rooms.test.ts` |
| R10 | Room messages are stored in SQLite and can be listed through the API. | rooms.test.ts / api.test.ts |
| C1 | read/write/edit/multi_edit/glob/grep/ls behave like Claude Code's, including uniqueness and replace_all. | `packages/mcp-code/test/tools.test.ts` |
| C2 | An edit is refused without a prior read, and refused if the file changed since that read. | tools.test.ts |
| C3 | `undo` restores the content before the last write, including deleting files the bot created. | tools.test.ts |
| C4 | A path outside the roots, or a symlink pointing out of them, is refused. | tools.test.ts |
| C5 | bash runs in the root, times out, caps output, and runs background jobs. | tools.test.ts |
| C6 | git status, diff, commit, branch and log work on a real temporary repository. | tools.test.ts |
| C7 | The MCP server lists the tools over stdio, and the classification matches what it exposes. | `packages/mcp-code/test/server.test.ts` |
| I1 | Every connector spec is well formed: unique names, a risk on every tool, path params declared, an example for every tool. | `packages/mcp-connectors/test/specs.test.ts` |
| I2 | Every tool of every connector, run with its example against a mock server, sends the right method, path and auth. | specs.test.ts |
| I3 | The Google OAuth refresh flow exchanges a refresh token, caches the access token, and refreshes on 401. | `packages/mcp-connectors/test/auth.test.ts` |
| I4 | Gmail send builds a correct base64url RFC 822 message. | `packages/mcp-connectors/test/google.test.ts` |
| I5 | Connectors appear as packs: `read` is auto-approved, `outbound` and `destructive` are always-ask, missing env is reported. | `packages/mcp-connectors/test/packs.test.ts` |
| I6 | The MCP server for a connector lists exactly the spec's tools over stdio. | `packages/mcp-connectors/test/server.test.ts` |
| I7 | `connect google` builds the consent URL and exchanges the code against a mock token endpoint. | `packages/mcp-connectors/test/connect.test.ts` |
| T1 | Webhook triggers verify the shared secret and the HMAC signature. Bad or missing ones get a 401. | `packages/core/test/triggers.test.ts` |
| T2 | A webhook body reaches the prompt fenced as untrusted and truncated. Rate limits are enforced. | triggers.test.ts |
| T3 | The daemon's `/hooks/<bot>/<id>` route fires the bot without the control token, and only with the trigger secret. | api.test.ts |
| T4 | Watch triggers debounce changes and only watch inside the bot's scope. | triggers.test.ts |
| S1 | Skills load from `skills/*/SKILL.md`, are listed in the briefing, and `skill_read` returns the body. Bad names are refused. | `packages/core/test/skills.test.ts` |

## Done checklist

- [x] R1–R10 rooms, plus the live run in [evidence/room-live-transcript.md](evidence/room-live-transcript.md)
- [x] Rooms view in the desktop app (`apps/daemon/test/ui-live.test.ts`, real Chromium)
- [x] C1–C7 coding hands, plus the live run in [evidence/coding-live-audit.md](evidence/coding-live-audit.md)
- [x] I1–I7 connectors: contract-tested. Only GitHub has been run live ([evidence](evidence/github-live.md)); the rest are **not live-tested**. That needs your accounts. See [connectors.md](connectors.md#honest-status).
- [x] T1–T4 triggers, plus the live run in [evidence/triggers-live.md](evidence/triggers-live.md)
- [x] S1 skills
- [x] Example personas: `coder`, `critic`, and the rooms `war-room` and `review-board`
- [x] README, PLAN and docs updated (rooms.md, coding.md, connectors.md, triggers.md)
- [x] `pnpm typecheck` clean, `pnpm test` green

Live runs are opt-in (`AGENTDA_LIVE=1`, which needs the `claude` CLI; `AGENTDA_LIVE_MODEL` defaults to haiku):
`apps/daemon/test/rooms-live.test.ts`, `coding-live.test.ts`, `triggers-live.test.ts`, `ui-live.test.ts`.
