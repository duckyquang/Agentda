# Event triggers

Routines start a bot on a schedule. Triggers start it when something happens.

```toml
# in bot.toml
[[triggers]]
id = "gh-issues"
kind = "webhook"
prompt = "A GitHub event arrived. If it is a new issue, triage it: label, and draft a reply for me to approve."
min_interval_sec = 10   # rate limit (default 10 for webhooks)
max_bytes = 8000        # payload kept for the prompt (cap 64000)

[[triggers]]
id = "receipts"
kind = "watch"
path = "~/Receipts"     # must be inside the bot's scope
prompt = "New receipts landed. File each one into the expense sheet."
debounce_ms = 2000      # wait for a burst of changes to settle (default 2000)
min_interval_sec = 30
```

## Webhooks

`POST http://127.0.0.1:<port>/hooks/<bot>/<trigger>`. `/triggers` in chat (or
`GET /api/triggers`) shows each trigger's URL and secret. The route does not take the
control token: it takes the **trigger's own secret**, in one of these forms:

- `X-Agentda-Secret: <secret>`
- GitHub: `X-Hub-Signature-256: sha256=<hmac>` (set the webhook secret to the trigger secret)
- Stripe: `Stripe-Signature: t=…,v1=…`, refused if older than 5 minutes
- generic: `X-Signature-256` or `X-Signature` with an HMAC-SHA256 of the body

Anything else gets a 401. An unknown bot or trigger gets a 404, a disabled one 409, one
fired faster than its rate limit 429, and bodies over 1 MB 413. An accepted event gets 202
and the turn runs in the background.

Secrets are minted on first use and stored in `~/.agentda/triggers.json` (0600), never
in the bot folder, because a bot folder is meant to be shared. The daemon listens on
loopback, so to receive events from GitHub or Stripe you need a tunnel you choose and
trust.

The body reaches the bot **fenced as untrusted data** inside `<event>…</event>`, with any
closing tag in it escaped, and truncated to `max_bytes`. The turn is marked untrusted, so
memory writes after it are flagged the same way as after reading web pages or email, and
in Auto every write it makes asks first. A triggered bot in Auto waits on a card for each
one, and one nobody answers is denied at the approval timeout.

The turn runs in the bot's home chat, the private chat on a chat bridge where an owner or
an approver last talked to it ([teams](teams.md#where-routines-and-triggers-post)). It
runs in the bot's desktop chat instead while the bot has no home chat, the person in it
may no longer approve, or no bridge on that platform is set up to speak for the bot. On
Telegram that is the bot's own bridge or the shared one, and one that has failed no longer
counts. A Slack or Discord bridge still counts after it fails to start, so the turn runs
in the home chat and its reply may not get there. What it read stays in that conversation:
a CLI resumes the chat's session and saves the event into it, and in the bot's desktop
chat an API provider is later sent the reply. So the turn marks the conversation, and from
then on the bot's writes there ask in Auto too, yours included, until it starts over
(Start new chat in the app, `/new` in a bridge chat). On a chat bridge, a bot it hands
work to asks for that work's writes as well. In the bot's own thread in the app the reply
hands nothing on, and a note under it names the bot that was not asked.

## Watches

A watch trigger fires when files change under `path`, which must resolve inside the bot's
scope (checked when the daemon loads it). Changes are debounced and the changed file names
are listed in the prompt. Watches are re-synced on `/reload`.

## Evidence

`packages/core/test/triggers.test.ts` (T1, T2, T4) and `apps/daemon/test/api.test.ts` (T3).
[`docs/evidence/triggers-live.md`](evidence/triggers-live.md): a live run on the `claude`
CLI (2026-12-08) where a GitHub-signed webhook and a dropped file each started a turn, and
an unsigned webhook got a 401. `apps/daemon/test/thread-live.test.ts` runs a webhook and a
dropped file through the daemon on a stand-in model: a write in either one's turn asks in
Auto, and a webhook's mark stays on the conversation until it is started over.
