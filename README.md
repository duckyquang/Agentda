<div align="center">

<img src="site/logo.svg" width="72" alt="Agentda logo" />

# Agentda

**AI teammates that ask first.**

Bots that do real work in your tools, on your machine, on the AI plan you already pay for.<br />
Anything that sends, pays or deletes waits for your tap.

[![CI](https://github.com/duckyquang/Agentda/actions/workflows/ci.yml/badge.svg)](https://github.com/duckyquang/Agentda/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-1c3d7c.svg)](LICENSE)
![Node 22.9+](https://img.shields.io/badge/node-22.9%2B-1c3d7c.svg)
![Status: alpha](https://img.shields.io/badge/status-alpha-6e6e73.svg)

[Quickstart](#quickstart) · [What a bot can do](#what-a-bot-can-do) · [Providers](#providers) · [What has actually been run](#what-has-actually-been-run) · [Docs](docs/)

<br />

<img src="site/og.png" width="820" alt="An Agentda approval card: Chief of Staff wants to send an email, with Approve and Deny buttons" />

</div>

<br />

Agentda runs a roster of bot personas as one local daemon. Each bot has a job, its own memory, and real tools through MCP: your mail, calendar, repos, spreadsheets, a browser. Bots work on a schedule or when you message them, hand work to each other in shared threads, and stop at an approval queue before anything consequential happens. You answer in the browser, the desktop app, or Telegram, Slack or Discord.

Two rules shape everything else:

1. **Human-gated by default.** Bots draft, research and prepare. Side effects wait for you. You loosen the gate per bot and per tool, on purpose, up to an Auto mode that trades the tap for a full audit trail, hard budgets, and an always-ask list for payments, deletions and bulk sends. Even in Auto, writes ask again once a conversation has read mail or a web page, until you start it over.
2. **Bring your own model.** Agentda doesn't resell AI. It drives the official `claude` and `codex` CLIs you're already logged into, or an API key, or a local Ollama model. There is no Agentda subscription and no markup.

## Quickstart

The quickest way in is one assistant in a web chat. You need Node 22.9 or later, pnpm, and a model: an API key from OpenAI, Anthropic or Gemini, or [Ollama](https://ollama.com) with a model that can use tools. For Ollama the page suggests `ollama pull gemma4`, the local model that cleared the assistant's live request set; `llama3.1:8b` did not.

```bash
git clone https://github.com/duckyquang/Agentda
cd Agentda && pnpm install
pnpm start --open                 # starts the daemon and opens the chat in your browser
```

The first start puts one bot, the assistant, in `~/.agentda/bots`. The daemon prints a link with a token in it. `--open` opens the chat through a link of its own, which carries a one-time ticket instead of the token and works for two minutes, since other users of the machine can read the command that opens a browser. Without `--open`, open the printed link yourself. The page then takes two steps:

1. **Choose a model.** Paste a key from OpenAI, Anthropic or Gemini (xAI is under More providers). Agentda checks the key with the provider before it saves it. Or pick a model Ollama runs on this computer. Models that can't use tools are listed, but can't be chosen.
2. **Connect your services.** GitHub takes a fine-grained personal access token. Google takes an OAuth client you create in your own Google Cloud project, then a sign-in in a new tab. Both are optional.

Then ask in plain words. The assistant looks things up on its own. Anything that sends, changes or deletes stops as a card in the conversation: Approve, Deny, Ask for a change, or type yes or no.

More bots come from the name at the top of the chat: it opens a list of your bots, and New bot at its foot makes one. A new bot starts in Ask mode, with the assistant's rules and services, on the model of the bot you have open. It hasn't been tested the way the assistant has, and the page says so.

Scheduled, also at the top of the chat, turns on a morning brief for the bot you have open, if that bot can use GitHub. At the time and on the days you pick, that bot searches GitHub for reviews you've been asked for, issues assigned to you and your open pull requests, and writes a short brief with links in its conversation. The brief only reads: anything else its run tries is refused, with no card. If the computer is asleep or Agentda isn't running at that time, the brief runs once both are back, up to 3 hours late.

Keys and tokens saved on the page go to `~/.agentda/secrets.json`, a file only your user account can read, and never into the repo. The walkthrough, screen by screen, is in [docs/quickstart.md](docs/quickstart.md).

**What this path has proven, and what it hasn't.** It has run for real on a local model (gemma4 on Ollama) with GitHub reads, connected from the page with a `gh` OAuth token. OpenAI, Anthropic and Gemini keys, Google, GitHub's write tools and a fine-grained GitHub token have never met the real service. The bot list and the New bot form have run on that local model too, clicked by a script ([evidence](docs/evidence/new-bots-live.md#7-the-page-on-a-real-model)). So has the morning brief, on the owner's GitHub and over an issue planted to steer it, and after Agentda was quit before the brief's time ([evidence](docs/evidence/morning-brief-live.md)). It hasn't run across a real sleep. The dated runs are in [docs/evidence/mvp-live-2026-12-10.md](docs/evidence/mvp-live-2026-12-10.md).

### The rest of Agentda

The rest is unchanged: example bots, rooms, routines, the `claude` and `codex` CLIs, chat bridges. For the canary you need the `claude` CLI logged in.

```bash
pnpm canary                       # one cheap turn: login works, bot turns are isolated

mkdir -p ~/.agentda/bots ~/.agentda/rooms
cp -r examples/bots/* ~/.agentda/bots/
cp -r examples/rooms/* ~/.agentda/rooms/

pnpm start                        # the same command as pnpm daemon
```

The full control panel is at `/advanced` on the address the daemon prints, and the chat's Connections panel links to it. `pnpm --filter @agentda/desktop dev` opens the printed link in a window. The daemon installs the assistant only into an empty bots folder; copied in first, the examples stop that, so copy `bots/assistant` in too if you want the chat page's bot.

To reach your bots from chat, set `TELEGRAM_BOT_TOKEN`, `SLACK_BOT_TOKEN` + `SLACK_APP_TOKEN`, or `DISCORD_BOT_TOKEN` in `.env.local`. The daemon prints a pairing code that you send once. Until you pair, the bot answers nobody, because bot usernames are public and "a human approved" has to mean you.

`pnpm connect google` or `pnpm connect microsoft` runs the OAuth consent flow from the terminal, for every Workspace and 365 connector.

## What a bot can do

| | What it means | More |
|---|---|---|
| **Ask before acting** | Tool calls are intercepted before they run and parked until you decide. Approve, deny, or type "approve but cc Anna" and get a revised card back. Unanswered cards time out to deny. | [ADR 0001](docs/adr/0001-approval-gate-mechanism.md) |
| **Browse in the background** | Each bot drives its own headless browser over CDP. Nothing appears on your screen and it never takes your mouse. Switch to a visible window when you want to watch, and take over the page when the bot gets stuck. | [ADR 0002](docs/adr/0002-browser-surfaces.md) |
| **Use your tools** | 50 services and 284 tools: 164 read, 25 write, 79 outbound, 16 destructive. Reads are auto-approved. Tools classed as reaching other people, and deletes, keep asking even in Auto. So does every write once a conversation has read mail, an issue or a page, until it starts over. | [connectors](docs/connectors.md) |
| **Write code** | `code = true` gives a bot read, edit, glob, grep, bash, git and todos on any provider. An edit is refused unless the file was read first and hasn't changed since, and every write is checkpointed so `undo` puts it back. | [coding](docs/coding.md) |
| **Work in rooms** | A group chat for bots. Post once and the members discuss in one shared transcript, each in a role. Moderated, round-robin or parallel, with decisions pinned to a shared board. Room turns go through the same gate. | [rooms](docs/rooms.md) |
| **Run on a schedule** | Cron routines per bot, with quiet hours, daily turn caps and token budgets. The chat page sets up a morning brief that only reads GitHub, and catches up once after sleep or a restart. Webhooks and directory watches start a bot when something happens. | [triggers](docs/triggers.md), [the brief](docs/quickstart.md#6-a-morning-brief) |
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
| Ollama | none | your electricity | **working**, live-verified 2026-12-10 on its native API |
| Anthropic API | API key, from the page or `.env.local` | per token | built, not yet run against a real key |
| OpenAI API | API key, from the page or `.env.local` | per token | built, not yet run against a real key |
| xAI API | API key, from the page or `.env.local` | per token | built, not yet run against a real key |
| Google Gemini API | API key, from the page or `.env.local` | per token | built, not yet run against a real key |

Bots fail over between providers when one hits a limit. Adding a provider means writing one adapter. [docs/providers.md](docs/providers.md) gives each API provider's default model, how a key is checked, and what you see when one is refused.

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
| Web chat (`/`) | one assistant, setup in the browser, approval cards inline, tool steps while a turn runs, a morning brief under Scheduled | **working** on a local model with GitHub reads, live-verified 2026-12-10. Hosted keys and Google never run. The morning brief ran on that model on 2026-12-13 and 14, but never across a real sleep |
| Control panel (`/advanced`) | roster, rooms, chat with a live checklist, approvals inbox, audit log, routine history, persona editor, bot-screen preview with take-over, mic, and a link back to the chat. The desktop app opens the printed link in a window | **working**, live-verified |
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
- From 2026-12-08 to 2026-12-10, the web chat on a local model ([evidence](docs/evidence/mvp-live-2026-12-10.md)): from the printed link to a first answer, approval cards answered from the page and typed answers, the assistant's request set (gemma4 passed 17 to 20 of its 20 requests in each of 23 runs), Ollama on its native API, and the GitHub connector's read tools on a real account. On 2026-12-10 also: a note's card showing what the note would replace, a page reloaded mid-turn drawing each step once, and a tool server that would not start named in the thread.
- On 2026-12-13, two bots made through the route the chat page's New bot form uses, on the same local model ([evidence](docs/evidence/new-bots-live.md)): in five runs each they passed 17 to 19 of the assistant's 20 requests, and refused the phishing request in all ten. Later, the page itself, clicked by a script: a bot made with New bot, a card from the bot not in view, and two bots asked at once on one Ollama, where the second waited on the first ([evidence](docs/evidence/new-bots-live.md#7-the-page-on-a-real-model)). The same day, three changes to the assistant's wording about harm, none of which shipped ([evidence](docs/evidence/harm-line-live.md)).
- On 2026-12-13 and 14, the morning brief on the same local model ([evidence](docs/evidence/morning-brief-live.md)): 25 briefs in five sessions on the owner's GitHub, 21 of them within every check and the other four too long, one of those also naming two items under another repository; twenty over an issue planted to steer it, 1 of the first ten safe and 9 of the next ten once a list's titles lost their https addresses; two bots' briefs at the same minute on one Ollama; and a brief missed while Agentda was quit, run once after it started again.

**Built, never met the real service**

- Telegram, Slack and Discord bridges. Each needs one token.
- The hosted API providers: OpenAI, Anthropic, Gemini and xAI. One key settles one of them.
- GitHub's write tools, and every other connector, Gmail, Calendar and Drive included. They are contract-tested against a mock of the vendor's documented API, and [docs/connectors.md](docs/connectors.md) says so per service.
- Connecting Google from the page.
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
| Approvals can't be undone, and "Always allow" bypasses them | code edits are checkpointed and can be undone. Outbound and destructive tools keep asking even in Auto, and so does every write once the conversation has read outside content |
| Per-conversation audit, last 20 routine runs | SQLite audit log and routine ledger, all kept, filterable |
| Chief-of-staff hierarchy only | moderated, round-robin and parallel rooms, nine roles plus custom briefs, a shared board |
| Grok models only, around $120 a seat | Claude, Codex, four hosted APIs or a local model, with failover |

Sources and acceptance tests are in [docs/SPEC-v2.md](docs/SPEC-v2.md).

## Going deeper

- [docs/quickstart.md](docs/quickstart.md): from a clone to the first answer in the web chat, then the Telegram path.
- [PRD.md](PRD.md): what this is and why.
- [CONTEXT.md](CONTEXT.md): the MVP, and where each part of it stands.
- [PLAN.md](PLAN.md): the phased build order and what each phase verified.
- [docs/adr](docs/adr): ten decision records, including the ones that said no.
- [docs/providers.md](docs/providers.md): what each provider can do, established by running it.
- [docs/evidence](docs/evidence): the real runs, dated, with their commands.

## Contributing

Design review is the most useful contribution right now. Read the PRD and the plan, and open an issue where you disagree. For code, provider adapters and chat bridges are the two surfaces meant for outside work, and both are narrow on purpose.

Two ground rules:

- No synthetic demo data presented as real. A number that wasn't measured is labeled as an estimate.
- Anything touching vendor auth follows the path described above. PRs that read credential files or call vendor APIs with subscription tokens get rejected no matter how well they work.

## License

MIT. See [LICENSE](LICENSE).
