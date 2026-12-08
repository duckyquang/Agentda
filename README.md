<div align="center">

<img src="site/logo.svg" width="72" alt="Agentda logo" />

# Agentda

**AI teammates that ask first.**

Bots that do real work in your tools, on your machine, on the AI plan you already pay for.<br />
Anything that sends, pays or deletes waits for your tap.

[![CI](https://github.com/duckyquang/Agentda/actions/workflows/ci.yml/badge.svg)](https://github.com/duckyquang/Agentda/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-1c3d7c.svg)](LICENSE)
![Node 20+](https://img.shields.io/badge/node-20%2B-1c3d7c.svg)
![Status: alpha](https://img.shields.io/badge/status-alpha-6e6e73.svg)

[Quickstart](#quickstart) · [What a bot can do](#what-a-bot-can-do) · [Providers](#providers) · [What has actually been run](#what-has-actually-been-run) · [Docs](docs/)

<br />

<img src="site/og.png" width="820" alt="An Agentda approval card: Chief of Staff wants to send an email, with Approve and Deny buttons" />

</div>

<br />

Agentda runs a roster of bot personas as one local daemon. Each bot has a job, its own memory, and real tools through MCP: your mail, calendar, repos, spreadsheets, a browser. Bots work on a schedule or when you message them, hand work to each other in shared threads, and stop at an approval queue before anything consequential happens. You answer from the desktop app or from Telegram, Slack or Discord.

Two rules shape everything else:

1. **Human-gated by default.** Bots draft, research and prepare. Side effects wait for you. You loosen the gate per bot and per tool, on purpose, up to an Auto mode that trades the tap for a full audit trail, hard budgets, and an always-ask list for payments, deletions and bulk sends.
2. **Bring your own model.** Agentda doesn't resell AI. It drives the official `claude` and `codex` CLIs you're already logged into, or an API key, or a local Ollama model. There is no Agentda subscription and no markup.

## Quickstart

You need Node 20+, pnpm, and one provider: the `claude` CLI logged in, `codex login`, Ollama, or an API key.

```bash
git clone https://github.com/duckyquang/Agentda
cd Agentda && pnpm install
pnpm canary                       # one cheap turn: login works, bot turns are isolated

mkdir -p ~/.agentda
cp -r examples/bots ~/.agentda/bots
cp -r examples/rooms ~/.agentda/rooms

pnpm daemon                       # prints a URL for the desktop UI
```

That's a working setup with no tokens. Open the URL in a browser, or run `pnpm --filter @agentda/desktop dev` for a window.

To reach your bots from chat, set `TELEGRAM_BOT_TOKEN`, `SLACK_BOT_TOKEN` + `SLACK_APP_TOKEN`, or `DISCORD_BOT_TOKEN` in `.env.local`. The daemon prints a pairing code that you send once. Until you pair, the bot answers nobody, because bot usernames are public and "a human approved" has to mean you.

`pnpm connect google` or `pnpm connect microsoft` runs the OAuth consent flow for the Workspace and 365 connectors. The full walkthrough is in [docs/quickstart.md](docs/quickstart.md).

## What a bot can do

| | What it means | More |
|---|---|---|
| **Ask before acting** | Tool calls are intercepted before they run and parked until you decide. Approve, deny, or type "approve but cc Anna" and get a revised card back. Unanswered cards time out to deny. | [ADR 0001](docs/adr/0001-approval-gate-mechanism.md) |
| **Browse in the background** | Each bot drives its own headless browser over CDP. Nothing appears on your screen and it never takes your mouse. Switch to a visible window when you want to watch, and take over the page when the bot gets stuck. | [ADR 0002](docs/adr/0002-browser-surfaces.md) |
| **Use your tools** | 50 services and 282 tools, each classed as read, write, outbound or destructive. Reads are auto-approved. Sends and deletes keep asking even in Auto. | [connectors](docs/connectors.md) |
| **Write code** | `code = true` gives a bot read, edit, glob, grep, bash, git and todos on any provider. An edit is refused unless the file was read first and hasn't changed since, and every write is checkpointed so `undo` puts it back. | [coding](docs/coding.md) |
| **Work in rooms** | A group chat for bots. Post once and the members discuss in one shared transcript, each in a role. Moderated, round-robin or parallel, with decisions pinned to a shared board. Room turns go through the same gate. | [rooms](docs/rooms.md) |
| **Run on a schedule** | Cron routines per bot, with quiet hours, daily turn caps and token budgets. Webhooks and directory watches start a bot when something happens. | [triggers](docs/triggers.md) |
| **Learn by watching** | Record yourself doing a task once. The bot writes it down as a script you read before it ever runs, then replays it and stops at every step that matters. | [watch-and-learn](docs/watch-and-learn.md) |
| **Remember** | Session continuity from the provider, plus durable notes as plain Markdown in the bot's folder. Edit them like any other file. | [PRD](PRD.md) |

## A bot is a folder

A persona is configuration, not code. Creating a bot is writing a folder, and sharing one is copying it.

```
~/.agentda/bots/chief/
├── bot.toml          provider, mode, tools, gates, budgets, routines
├── prompt.md         who the bot is and how it works
├── memory/notes.md   what it has learned, in plain Markdown
└── skills/           SKILL.md files it loads only when it needs one
```

```toml
id = "chief"
name = "Chief of Staff"
provider = "claude"
mode = "ask"

auto_approve = ["mcp__agentda__memory_read", "mcp__agentda__file_read"]
always_ask   = ["Bash", "mcp__*__shell*", "mcp__agentda__file_write"]

daily_turn_cap = 50
quiet_hours = { start = 23, end = 7 }

[[routines]]
id = "morning-brief"
cron = "30 7 * * 1-5"
prompt = "Give me a short brief of what needs my attention today."
```

Five example bots ship in [examples/bots](examples/bots): a chief of staff, an inbox manager, a research scout, a coder and a critic. Two example rooms put them together: a [war room](examples/rooms/war-room/room.toml) where the chief calls on the scout and the critic, and a [review board](examples/rooms/review-board/room.toml) where the critic reviews every change the coder reports.

## Providers

| Provider | Auth | Marginal cost | Status |
|---|---|---|---|
| Claude Code (Pro/Max) | your own `claude` login | none beyond your plan | **working** |
| Codex (ChatGPT Plus/Pro) | your own `codex login` | none beyond your plan | **working**, read-only ([why](docs/providers.md)) |
| Ollama | none | your electricity | **working**, live-verified |
| Anthropic API | API key | per token | built, not yet run against a real key |
| OpenAI API | API key | per token | built, not yet run against a real key |
| xAI API | API key | per token | built, not yet run against a real key |
| Google Gemini API | API key | per token | built, not yet run against a real key |

Bots fail over between providers when one hits a limit. Adding a provider means writing one adapter.

<details>
<summary><b>The fine print on subscription auth</b></summary>

<br />

Agentda spawns the genuine vendor binaries and lets them authenticate however you configured them. It never reads, copies or transmits your OAuth tokens, and it never calls vendor APIs with its own client.

Headless mode is documented by both vendors, but neither has blessed third-party products orchestrating their CLIs on subscription auth. Anthropic enforces server-side against anything that reuses subscription credentials outside the genuine binary. OpenAI has not clarified its position, and heavy automation on consumer ChatGPT accounts has drawn bans. Running the real CLIs locally under your own login is the most defensible version of this pattern. It is not an officially sanctioned one.

Bot work draws down the same plan limits as your own usage. A busy bot is you being busy, as far as your plan is concerned, and Agentda surfaces limit errors instead of hiding them. Vendor policy has tightened before and could again, which is part of why the API-key and local adapters exist.

</details>

## Interfaces

| Interface | Notes | Status |
|---|---|---|
| Desktop app | roster, rooms, chat with a live checklist, approvals inbox, audit log, routine history, persona editor, bot-screen preview with take-over, mic | **working**, live-verified |
| Telegram | long polling, inline-keyboard approvals, owner pairing, voice notes | built, needs your token for a live run |
| Slack | Socket Mode, so no public URL. [App manifest](examples/slack/app-manifest.yaml) checked in | built, needs a workspace for a live run |
| Discord | gateway and buttons | built, needs a bot token for a live run |
| WhatsApp | official Cloud API only | parked, reasoning in [ADR 0005](docs/adr/0005-whatsapp.md) |
| Native mobile | the desktop page works on a phone today | waiting on push notifications ([ADR 0009](docs/adr/0009-mobile.md)) |

## What has actually been run

Alpha. The rule in this repo is that nothing is called verified unless it ran against the real thing, and the date goes next to it.

**Ran for real**

- Against the `claude` CLI on 2026-08-13: gated actions block and only run on approval, denials stop the action, unanswered approvals time out to deny, Auto runs unattended while the always-ask list still blocks, memory survives a restart, a bot browses a real page with zero windows on screen, and two bots finish a task with a visible handoff and stop at the cap.
- Against a local Ollama model and real Chromium on 2026-08-18: an approval card streams to the desktop app and runs only once approved, a typed amendment comes back as a revised card, screencast frames reach the window, take-over refuses the bot the page, and every shipped tool pack was launched and checked against what it exposes.
- On 2026-12-08: a moderated room on a real model ([transcript](docs/evidence/room-live-transcript.md)), coding hands ([audit](docs/evidence/coding-live-audit.md)), triggers ([evidence](docs/evidence/triggers-live.md)), and the GitHub connector's read tools against the real API ([evidence](docs/evidence/github-live.md)).

**Built, never met the real service**

- Telegram, Slack and Discord bridges. Each needs one token.
- The hosted API providers. Any one key settles it.
- Every connector other than GitHub. They are contract-tested against a mock of the vendor's documented API, and [docs/connectors.md](docs/connectors.md) says so per service.
- Voice transcription on real audio.

**Deliberately not built**

- Driving your real desktop. OS-level work runs in a Linux desktop container instead ([ADR 0008](docs/adr/0008-virtual-desktop.md)). The parts that would make the real thing safe, an always-on-top stop control and auto-pause when you touch the keyboard, have to be verified with a human at the machine.

One limit to know up front: bots only run while your machine is on and awake. A [cloud image](packages/cloud-image/README.md) runs the daemon on a box that doesn't sleep, API-key-first. For more than one person, [roles](docs/teams.md) separate being paired from being allowed to approve.

## Agentda and Grok Bot

[Grok Bot](docs/SPEC-v2.md#where-grok-bot-is-today-december-2026) set the product shape: named bots with roles, team chats, routines, teach-by-demonstration, connectors. Agentda covers each of those with the provider as a swappable detail, and goes further where reviewers found gaps.

| Grok Bot (as reported) | Agentda |
|---|---|
| All bots share one cloud computer | each bot has its own scope, browser profile, memory and desktop container |
| Approval cards don't appear in group chats | room turns go through the normal gate, and cards reach the room's thread |
| Approvals can't be undone, and "Always allow" bypasses them | code edits are checkpointed and can be undone. Outbound and destructive tools keep asking even in Auto |
| Per-conversation audit, last 20 routine runs | SQLite audit log and routine ledger, all kept, filterable |
| Chief-of-staff hierarchy only | moderated, round-robin and parallel rooms, nine roles plus custom briefs, a shared board |
| Grok models only, around $120 a seat | Claude, Codex, four hosted APIs or a local model, with failover |

Sources and acceptance tests are in [docs/SPEC-v2.md](docs/SPEC-v2.md).

## Going deeper

- [PRD.md](PRD.md): what this is and why.
- [PLAN.md](PLAN.md): the phased build order and what each phase verified.
- [docs/adr](docs/adr): nine decision records, including the ones that said no.
- [docs/providers.md](docs/providers.md): what each provider can do, established by running it.

## Contributing

Design review is the most useful contribution right now. Read the PRD and the plan, and open an issue where you disagree. For code, provider adapters and chat bridges are the two surfaces meant for outside work, and both are narrow on purpose.

Two ground rules:

- No synthetic demo data presented as real. A number that wasn't measured is labeled as an estimate.
- Anything touching vendor auth follows the path described above. PRs that read credential files or call vendor APIs with subscription tokens get rejected no matter how well they work.

## License

MIT. See [LICENSE](LICENSE).
