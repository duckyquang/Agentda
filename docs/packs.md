# Tool packs

> The 50 built-in [connectors](connectors.md) (Google Workspace, Microsoft 365, GitHub,
> Slack, Notion, CRMs…) show up as packs too, under their own ids (`packs = ["gmail"]`).
> A pack file in `packs/` with the same id wins, so you can swap a connector for a
> maintained MCP server of your choice.

A pack is a curated pointer at an MCP server somebody else maintains, plus the two things a
config file cannot infer: what credentials it needs, and which of its verbs reach the
outside world.

```toml
# packs/mailer/pack.toml
id = "mailer"
name = "Mailer"
description = "Read and send mail."
docs = "https://github.com/…"
verified = "2026-08-18: launched with npx, tools/list matched the classification below"

[[servers]]
name = "mailer"
command = "npx"
args = ["-y", "some-mailer-mcp", "{scope}"]
env_required = ["MAILER_TOKEN"]
env_optional = ["MAILER_FROM"]
read_only = ["list_messages", "read_message"]
outbound = ["send_message"]
```

`{scope}` expands to the bot's own allowed directories, so one pack definition serves every
bot without anyone editing paths into it.

The three ways a server gets a variable:

- `env_required`: what it can't work without. Until each one is set, the pack is not
  attached, and the daemon says which: `mailer needs MAILER_TOKEN, so it is not attached`.
- `env_optional`: what it reads only when set, such as where to keep its data. Each one
  that is set goes to the server.
- `env`: a table of fixed values, which win over both.

On the API providers and Ollama, these lists are the only way a variable reaches the server.
See [What a pack's server is handed](#what-a-packs-server-is-handed).

## Why verbs are classified

`read_only` becomes the pack's auto-approve list. Everything else is gated — including
tools the pack forgot to mention, because unlisted means unclassified means gated. A pack
cannot make an action quieter by omission, only louder.

`outbound` is narrower: verbs that send, post, buy, or write to someone else. Those are
never auto-approved *and* they join the bot's always-ask list, so they keep stopping for a
human even in Auto mode — a pack is a server we do not control, and Auto is not a
free-for-all. They are also what makes a pack refuse to attach to a provider whose gate does
not work.

## Installing one

Packs ship in [`packs/`](../packs) and can be added per user in `~/.agentda/packs`. A user
copy of the same id wins. A bot opts in by id:

```toml
packs = ["files", "thinking"]
```

or by ticking it in the control panel's persona editor, which also shows what a pack still
needs before it can be turned on. Credentials come from the daemon's environment
(`.env.local` or your shell) or from what the chat page saved in `~/.agentda/secrets.json`,
never from the bot directory: a bot folder is meant to be copied and shared.

Headless runs cannot complete interactive MCP OAuth, so a pack needing OAuth is set up
before a bot is pointed at it. `claude.ai` connectors do not work outside a claude.ai login
and so are not usable here at all.

## What a pack's server is handed

On an API provider or Ollama, the daemon starts each server with two things from its
environment, and nothing else:

- The machine's settings, when set: `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`
  (the MCP SDK's defaults on macOS and Linux), `TMPDIR`, `TMP`, `TEMP`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`,
  `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and `ALL_PROXY` in either case,
  `NODE_USE_ENV_PROXY` (without it, Node's own `fetch` ignores the proxy variables),
  `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR`.
- The variables its pack names in `env_required` and `env_optional`, and its `env` table.

Provider keys, chat-bridge tokens and other packs' credentials never reach it. A server may
be a third-party package run with npx, and the daemon holds all of those.

For someone writing a pack, that means: list every variable the server reads. One that
isn't listed never arrives, and the server behaves as if it were unset. `memory-graph` is the
example. It reads `MEMORY_FILE_PATH`, and before that was listed in `env_optional` the
server never saw it and kept its graph inside npx's cache. On 2026-12-10, with it listed,
`@modelcontextprotocol/server-memory` 1.0.0 got only `TMPDIR`, `LANG` and
`MEMORY_FILE_PATH`, and wrote its graph to that path
([evidence](evidence/mvp-live-2026-12-10.md#8-what-a-tool-process-is-handed)).

Two things this doesn't cover yet:

- npx gets the same list, so `npm_config_*` variables don't reach it. They stay off on
  purpose, since some of them hold registry tokens. A registry or proxy set in `~/.npmrc`
  still reaches it, since `HOME` is passed. Neither has been tried behind a proxy or a
  private registry.
- A bot on the `claude` CLI is different: the CLI starts the servers, and they get the
  CLI's environment. Since 2026-12-10 that is the daemon's without names that look like
  secrets, `AGENTDA_*` or the other variables Agentda reads for a service, but with
  Claude's own login: `ANTHROPIC_*` and `CLAUDE_*`, plus a cloud's credentials while
  that cloud's switch is on. `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_MANTLE` and
  `CLAUDE_CODE_USE_ANTHROPIC_AWS` keep `AWS_*`, `CLAUDE_CODE_USE_VERTEX` and
  `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` keep `GOOGLE_APPLICATION_CREDENTIALS`, and
  `CLAUDE_CODE_USE_FOUNDRY` keeps `AZURE_*` and `MSI_SECRET`. A switch is on when Claude
  reads it so: `1`, `true`, `yes` or `on`, in any case. One set to `0`, `false` or
  nothing keeps no cloud's. A name looks like a secret when it ends in a word such as
  `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `PAT`, ends `_PWD` as `MYSQL_PWD` does, is
  `SSHPASS`, or starts `AWS_BEARER_TOKEN_`, `TF_TOKEN_` or `npm_config__auth`. A value
  with a password in a URL, such as `postgres://app:pw@db/app`, comes off too, under
  whatever name, except in `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`, which the CLI
  reaches its API through, and in git's `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`,
  since git stops at one of a pair without the other. Past that, a secret under a name
  that doesn't look like one still reaches every server, and so does every variable a
  pack declares that neither rule takes off. Anything else a server needs still goes in
  `env_required` or `env_optional`. This hasn't run against a real `claude` yet, only
  against a stand-in. Codex bots get no packs (below).

## A bot's own servers

A server that isn't a pack goes in an MCP config file in the bot's folder, which
`bot.toml` names:

```toml
mcp_config = "mcp.json"
```

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["-y", "some-notes-server"],
      "env": { "NOTES_TOKEN": "${NOTES_TOKEN}" }
    }
  }
}
```

Every tool of every server in it is granted to the bot, unless `bot.toml` lists `grants`
of its own. The folder is meant to be shared, so a secret doesn't go in the file: write
`${NAME}` in a server's `env`, or in a remote server's `headers`, and each turn fills it
in from the daemon's environment (`.env.local` or the shell). A key saved on the chat
page isn't read here, since the daemon never puts those in its environment. Only values
in `env` and `headers` are filled in, since `args` are on the process list for anyone on
the machine to read, and only in that form:
`$NAME` and `${NAME:-default}` are left as written. A variable that isn't set stops the
turn before it starts, with an error that names the server and the variable. On `claude`,
the CLI then fills in a `${NAME}` or `${NAME:-default}` that is left, from its own
environment (Claude's docs say it does so in a server's `command`, `args`, `env`, `url`
and `headers`, and keeps a `${NAME}` it doesn't have as written); `$NAME` is not one of
those forms, so it stays as written. That environment drops names that look like secrets,
so `${TOKEN:-}` hands the server an empty token. But it keeps Claude's own login, a
cloud's credentials while that cloud's switch is on, and any secret under a name that
doesn't look like one (above), so `${ANTHROPIC_API_KEY:-}` in a server's `env`, or
`${ANTHROPIC_API_KEY}` in its `args`, hands the server the API key if `.env.local` or the
shell sets one. A remote server's `url` isn't filled in here, so a token that goes in it
has to be written in the file; a header is the place for one. A remote (`http`) server
runs only on `claude`, and only there are its `headers` filled in: the API providers and
Ollama start only servers with a `command`, and leave it out of the turn with a note that
they could not start it, so a variable only its headers name doesn't stop their turns.

The value is written in one place: the turn's own copy of the file, in a folder made for
the turn and removed when it ends. Only your user account can read it (`0600`), which
still lets any command the turn runs read it, as it can a pack's credentials in the same
file. A turn on the `claude` CLI still running when the daemon stops leaves its folder
behind, since the CLI may still be using what is in it. The server gets its `env` on top
of what any server is handed (above): the CLI's environment on `claude`, the machine's
settings on an API provider or Ollama. Codex bots and replayed routines run no servers,
so nothing is filled in or written for them, and a variable that isn't set doesn't stop
their turns.

## Codex

Packs are refused on Codex-backed bots. Not filtered — refused, with the reason. `codex
exec` cancels every MCP call whatever the configuration says ([ADR
0003](adr/0003-codex-gate-and-embedding.md)), so an attached pack would look available and
silently do nothing, and an outbound verb in that state is exactly the failure PRD M4 calls
a release blocker.

This is also why the "approval proxy for outbound-verb servers on Codex" that Phase 3
planned is not built. The proxy would itself be an MCP server, so it would be cancelled
like everything else. Refusing the attachment is what the proxy was there to guarantee, and
it is guaranteed by not lying about what is attached. If upstream fixes the cancellation,
the proxy becomes worth building and the gate plumbing is already shared.

## Vetting

A pack lands only after it has been run. `apps/daemon/test/packs-live.test.ts` launches
every shipped pack for real and asks it for its tool list, then checks that nothing in the
classification is invented — a tool listed as read-only that the server does not have means
the classification was written from a README rather than from the server. Tools the server
has and the pack does not mention are reported and left gated.

Since 2026-12-10 the test starts each server with what the daemon would hand it on an API
provider or Ollama, the machine's settings and its pack's own variables
([above](#what-a-packs-server-is-handed)), and no longer with the test's whole
environment, which `test:live` fills from `.env.local` too.

```bash
AGENTDA_LIVE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm test:live apps/daemon/test/packs-live.test.ts
```

It is on the CI live list, which passed 148 of 148 in 10 files on 2026-12-10.

## What ships today

| Pack | What it is | Reads when set | Status |
|---|---|---|---|
| `files` | The reference filesystem server, scoped to the bot's own directories | – | vetted 2026-08-18 by running it |
| `memory-graph` | Entities-and-relations memory, for bots tracking people and projects | `MEMORY_FILE_PATH` | vetted 2026-08-18 by running it; `MEMORY_FILE_PATH` checked live 2026-12-10 |
| `thinking` | A step-by-step scratchpad; touches nothing | `DISABLE_THOUGHT_LOGGING` | vetted 2026-08-18 by running it |

Phase 3 named Gmail, Google Sheets and Google Calendar as the first packs. They arrived as
built-in connectors instead (`gmail`, `gsheets`, `gcalendar`), which a bot attaches by id
like any pack; the assistant attaches `gmail`, `gcalendar` and `gdrive`. None of them has
run against Google: there is no Google OAuth client on this machine. See
[connectors](connectors.md#honest-status) and [USER_REQUEST.md](../USER_REQUEST.md).
