# Agentda

AI teammates that do real work in your tools, gated by your approval, running on the AI subscription you already pay for.

## What is Agentda

Agentda runs a roster of AI bot personas on your own machine. Each bot has a job (chief of staff, outbound sales, bug reproduction), its own memory, and access to real tools through MCP: your email, calendar, CRM, repos, spreadsheets. Bots work in the background on schedules or on demand from a chat message, collaborate in shared threads by handing work to each other, and anything consequential stops at an approval queue until you tap Approve. Sending an email, merging a PR, filing an expense: none of it happens silently. When a job needs hands on a screen, a bot browses in its own shadow browser by default — you follow along via screenshots or a live preview while you keep using your machine; it never takes your mouse.

Two commitments shape the whole design:

1. Human-gated by default. Bots draft, research, and prepare. Side effects wait for you. You loosen the gate per bot and per tool, deliberately, not the other way around — up to and including flipping a bot you trust into Auto mode, which trades the tap for a complete audit trail, hard budgets, and an always-ask list for the scary stuff.
2. Bring your own model. Agentda does not resell AI. It drives the official agent CLIs you already have installed and logged into. If you pay for Claude Pro/Max or ChatGPT Plus/Pro, that is your model bill. There is no Agentda subscription and no markup.

## Why

GrokBot proved the product shape: persistent AI staff living in your chat apps, doing real work with real tools. But it is locked to xAI's models and xAI's pricing. We wanted the same thing with the provider as a swappable detail, and with the economics of software you run yourself: open source, local-first, and free beyond the AI subscription you were paying for anyway.

The unlock is that both major vendors now ship headless-capable agent CLIs that authenticate with consumer subscriptions. Claude Code runs non-interactive turns with `claude -p`; Codex does the same with `codex exec`. Agentda orchestrates those binaries instead of reimplementing an agent loop against raw APIs. That means no API keys to get started, and the vendors' own tool-use, sandboxing, and session machinery doing the heavy lifting.

The other thing we refuse to inherit from current agent products: screen work that holds your screen hostage. Every mainstream computer-use feature takes over your browser or desktop while it runs. Agentda's bots do their on-screen work in the background by default, and even when you choose to watch them work in a visible window, the bot never injects OS-level input and can't see your other windows. The honest caveat: a window that just opened holds focus, so keystrokes you have in flight can land in it. On-screen mode waits out that moment before acting and never raises its window uninvited.

Being straight about the subscription path, because we would rather you know this up front:

- Agentda spawns the genuine vendor binaries and lets them authenticate however you configured them. We never read, copy, or transmit your OAuth tokens, and we never call vendor APIs with our own client. To be precise about the footing: headless mode is documented by both vendors, but neither has blessed third-party products orchestrating their CLIs on subscription auth. Anthropic actively enforces server-side against anything that reuses subscription credentials outside the genuine binary; OpenAI has never clarified its position, and heavy automation on consumer ChatGPT accounts has drawn bans. Running the real CLIs locally under your own login is the most defensible version of this pattern, not an officially sanctioned one.
- Bot work draws down the same plan limits as your own usage (both vendors meter in 5-hour rolling windows plus weekly caps). A busy bot is you being busy, as far as your plan is concerned. Agentda will surface limit errors rather than hide them.
- Vendor policy on third-party tools wrapping subscription auth has tightened in stages before and could tighten again. API-key and local-model adapters exist in the plan partly as insurance.

## How it works

The daemon, gate, modes, memory, browser hands, multi-bot, routines, and the Telegram bridge are built and working on Claude today. Paragraphs about Codex, Slack, Discord, and the desktop app describe the design, not shipped code — see [PLAN.md](PLAN.md) for what lands when.

```
Telegram / Slack / Discord / desktop app
        │  (chat bridges)
        ▼
┌─────────────────────────────────────┐
│  Agentda daemon (your machine)      │
│                                     │
│  bot personas ── routines (cron)    │
│       │                             │
│  approval queue ◄── tool-call       │
│       │             interception    │
│  provider adapters                  │
└───────┼─────────────────────────────┘
        ▼
  claude -p ─ stream-json      (your Claude login)
  codex exec --json            (your ChatGPT login)
```

Local daemon. One long-running process on your machine. It owns the bots, their schedules, their memory, and the connections to chat. Local-first because the credentials, the transcripts, and the tool access all live on hardware you control. The honest corollary: bots only run while your machine is on and awake. Sleep means skipped or late runs (the missed-run policy decides which); a truly always-on host is a later phase.

Provider adapters. Each adapter drives an official CLI headless and normalizes its event stream into a common shape (assistant text, tool call, approval request, result). For Claude Code that is `claude -p --output-format stream-json --input-format stream-json`, with `--resume` for session continuity and `--mcp-config`/`--strict-mcp-config` so the daemon fully controls each bot's tool surface. For Codex it is `codex exec --json` (or `codex mcp-server` for the embedding path), with per-invocation `-c key=value` overrides so we never mutate your config file. Adding a provider means writing one adapter, not touching the rest of the system.

Chat bridges. Thin translators between a messaging platform and the daemon: inbound messages become bot prompts, bot output becomes replies, approval requests become buttons. Telegram is first because it is the least infrastructure (one BotFather token, long polling, no public URL, first-class inline keyboards). Every bridge authenticates the human too: only paired owner accounts can talk to a bot or tap Approve.

Bot personas. A persona is configuration, not code: a system prompt, a provider and model, an MCP tool list, memory, routines, and approval rules, all living as plain files in one folder per bot. Creating a bot is writing a folder. Sharing a bot is copying that folder.

Approval queue. Tool calls get intercepted before execution and parked until you decide. On Claude Code the gate is a PreToolUse hook the daemon answers over loopback, so the CLI itself blocks mid-turn until you decide ([ADR 0001](docs/adr/0001-approval-gate-mechanism.md)). Codex is different, and the [provider matrix](docs/providers.md) explains why in full: its hook can deny a call but loses a race against the tool it should block, so Codex bots run read-only and are contained by the OS sandbox instead. They converse and read; they don't get hands. Decisions arrive as button taps in chat: Telegram inline keyboards, Slack Block Kit, Discord components. Per-bot policies mark genuinely read-only tools as auto-approved so the queue only holds things that matter.

Modes. Every bot runs in Ask or Auto. Ask (the default) blocks gated actions on your tap. Auto runs them unattended — but never invisibly: the same audit log, the same tool and domain allowlists, the same budgets, plus a per-bot always-ask list (payments, deletions, bulk sends out of the box) that keeps asking even in Auto. Flipping a bot to Auto shows you exactly what it will now do without you; one global pause drops everything back to Ask.

Browser hands. Bots get a real browser from the MVP onward, on one of two surfaces. Shadow (default): an isolated headless browser — nothing on your screen, no stolen focus; the bot can take screenshots and describe what it sees; posting them as images in the thread, and the desktop live preview, come with Phase 2. On-screen: the same automation in a visible window, for when you want to watch or a site refuses headless. Either way the bot drives the browser over CDP — it never injects OS-level input and can't see your other windows; the caveat is that a visible window can receive your typing while it holds focus, so on-screen mode waits out the launch moment before acting. Full OS-level desktop control comes later (Phase 4) and defaults to an isolated virtual desktop, not your real one.

Multi-bot threads. Several bots can share one thread, from the MVP onward. Addressing is explicit — a bot acts when named or handed work — handoffs are visible in the thread and capped per task so two models can't ping-pong through your quota, and approvals always route to you, never to another bot.

Memory. Two layers. Session transcripts come free from the CLIs (`claude --resume`, `codex exec resume`), giving each bot conversational continuity. On top, each bot keeps durable notes as plain Markdown files in its folder (contacts, preferences, running state of long tasks), injected into context each run and editable like any other file on your disk.

Rooms. A group chat for bots. You post once, and the members discuss it in one shared transcript that each of them reads before it speaks, each in a role (lead, researcher, critic, engineer, planner, writer, analyst, scribe, ops, or your own brief). There are three protocols: *moderated*, where the lead calls on members, reviews and concludes; *round-robin*, where everyone speaks each round until a whole round passes; and *parallel*, a brainstorm where everyone answers at once and the lead synthesises. Decisions get pinned to a shared board. Every room turn still goes through the gate, and approval cards from a room reach you in the room's thread. That is the gap reviewers point out in Grok Bot's group chats. See [docs/rooms.md](docs/rooms.md).

Coding hands. `code = true` gives any bot, on any provider, Claude Code's toolset: read, write, exact-string edit, multi-edit, glob, grep, bash with background jobs, git, todos and web fetch. Two things go further than Claude Code: an edit is refused unless the file was read first and hasn't changed since, and every write is checkpointed so `undo` can put it back. See [docs/coding.md](docs/coding.md).

Connectors. There are 50 services and 282 tools, each tool classed as read, write, outbound or destructive: Google Workspace (Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts, Forms), Microsoft 365 (Outlook mail and calendar, OneDrive, Teams, SharePoint), GitHub, GitLab, Linear, Jira, Confluence, Sentry, Vercel, Figma, Slack, Discord, Twilio, SendGrid, Zoom, WhatsApp, Notion, Trello, Asana, Todoist, Airtable, ClickUp, Dropbox, Calendly, HubSpot, Salesforce, Stripe, Shopify, Zendesk, Intercom, Pipedrive, Mailchimp, Brave Search, Tavily, Wikipedia, RSS, X and a safe web fetch. Reads are auto-approved, and sends and deletes keep asking even in Auto. `pnpm connect google|microsoft` runs the OAuth consent flow once. Every connector is contract-tested against a mock of the vendor's documented API. None has run against a real account yet, and [docs/connectors.md](docs/connectors.md) says so per service.

Triggers and skills. Webhooks (HMAC-verified, GitHub and Stripe style) and directory watches start a bot when something happens, with the payload fenced as untrusted ([docs/triggers.md](docs/triggers.md)). Skills are `skills/<name>/SKILL.md` files: the bot sees their names and loads the full text only when it needs one.

Routines. Cron-style schedules per bot: the morning briefing at 7am, the inbox sweep every hour, the weekly expense roll-up. A routine is just a scheduled prompt to a persona, so everything above (tools, memory, approvals) applies unchanged. Routines fire only while the machine is awake, and they respect quiet hours and token budgets.

## Agentda and Grok Bot

[Grok Bot](docs/SPEC-v2.md#where-grok-bot-is-today-december-2026) (xAI, beta since August 2026) set the product shape: named bots with roles, team group chats under a chief of staff, routines, teach-by-demonstration, and connectors. Agentda now covers each of those. Where reviewers have found Grok Bot weak, it goes further:

| Grok Bot (as reported) | Agentda |
|---|---|
| All bots share one cloud computer | each bot has its own scope, browser profile, memory, and desktop container |
| Approval cards don't appear in group chats | room turns go through the normal gate; cards reach the room's thread |
| Approvals can't be undone; "Always allow" bypasses them | code edits are checkpointed and can be undone; outbound and destructive tools keep asking even in Auto |
| Per-conversation audit, last 20 routine runs | SQLite audit log and routine ledger, all kept, filterable |
| Chief-of-staff hierarchy only | moderated, round-robin and parallel rooms, nine roles plus custom briefs, a shared board |
| Grok models only, around $120 a seat | Claude, Codex, Anthropic/OpenAI/xAI/Gemini APIs, or a local model, with failover |

The full gap analysis, with sources, and the acceptance tests are in [docs/SPEC-v2.md](docs/SPEC-v2.md).

## Providers

| Provider | Auth | Marginal cost | Status |
|---|---|---|---|
| Claude Code (Pro/Max subscription) | your own `claude` login on your machine | none beyond your Claude plan | **working** |
| Codex (ChatGPT Plus/Pro subscription) | your own `codex login` | none beyond your ChatGPT plan | **working** — read-only, see [providers](docs/providers.md) |
| Anthropic API (`ANTHROPIC_API_KEY`) | API key | per-token API billing | built, unverified against a real key |
| OpenAI API (`OPENAI_API_KEY`) | API key | per-token API billing | built, unverified against a real key |
| xAI API (Grok) | API key | per-token API billing | built, unverified against a real key |
| Google Gemini API | API key | per-token API billing | built, unverified against a real key |
| Local models (Ollama) | none | your electricity | **working**, live-verified |

The API-key rows matter for anyone running bots hard enough to hit plan windows, and for Business/Enterprise setups where the sanctioned automation credential is an API key or access token anyway.

## Interfaces

| Interface | Notes | Status |
|---|---|---|
| Desktop app | bot roster, rooms (transcript, board, stop), chat with a live checklist, approvals inbox, audit log with filters, routine history, persona editor, bot-screen preview with take-over, mic | **working**, live-verified |
| Telegram | long polling, inline-keyboard approvals, owner pairing, voice notes, one BotFather identity per bot | **built** — needs your token for a live run |
| Slack | Socket Mode, so no public URL; [app manifest](examples/slack/app-manifest.yaml) checked in | **built** — needs a workspace for a live run |
| Discord | gateway + buttons; bots can only DM users who share a server, so onboarding runs through a small private guild | **built** — needs a bot token for a live run |
| WhatsApp | official Cloud API only (no Baileys: linked-number bans are real); business verification, a public webhook, and pre-approved templates all fight our local-first design | **parked**, with the reasoning in [ADR 0005](docs/adr/0005-whatsapp.md) |
| Mobile | native app in Phase 5; until then Telegram is the mobile client, and honestly a good one | Phase 5 |

## Example bot personas

The kind of staff we are building toward, borrowed from what GrokBot demonstrated works:

- Chief of Staff: triages your inbox and calendar, drafts replies, preps a morning briefing, chases loose ends. Approval gates on every outbound email.
- Sales Outbound: researches prospects, drafts personalized sequences, logs to the CRM. You approve each send; it handles the drudgery.
- Talent Scout: monitors job boards and GitHub for candidates matching a brief, assembles profiles, drafts outreach.
- Expense Manager: reads receipts out of email, categorizes, fills the report, flags anomalies. Submission is gated.
- Bug Repro: watches the issue tracker, attempts to reproduce new reports in a sandboxed checkout, posts a minimal repro or asks the reporter for what is missing. Comment posting is gated until you trust it.

Each of these is a persona folder: prompt, tools, routines, gates. The daemon does not care what the job is.

## Project status

Alpha, and Phases 0 through 5 are built: the daemon, the approval gate with its audit log, Ask/Auto modes, per-bot memory, browser hands on both surfaces, multi-bot handoffs, scheduled routines, usage guardrails, a second and third provider with failover, the desktop app, three chat bridges on one shared set of rules, tool packs, recorded routines you can read before they run, and a containerised desktop for work a browser cannot reach.

What has actually been run, and when, is written down rather than implied. Against the real `claude` CLI on 2026-08-13: gated actions block and only run on approval, denials stop the action, unanswered approvals time out to deny, Auto mode runs unattended while the always-ask list still blocks, memory survives a restart, a bot browses a real page with zero windows on screen, and two bots complete a task with a visible handoff and stop at the cap. Against a local Ollama model and real Chromium on 2026-08-18: an approval card streams to the desktop with its payload and runs only once approved, a typed amendment comes back as a revised card with the corrected payload, screencast frames reach the window and take-over refuses the bot the page, and every shipped tool pack was launched and checked against what it actually exposes.

What is built but has never met the real service says so, in [PLAN.md](PLAN.md) and in [USER_REQUEST.md](USER_REQUEST.md): a live Telegram run, the email recipe, Slack, Discord, voice transcription on real audio, and the hosted API providers. Each needs one credential or one install, and none of them blocks anything else.

Watch-and-learn ships too: record yourself doing a task once and the bot writes it down as a script you read before it ever runs, then replays it on a schedule — stopping for you at every step that matters, and handing you the browser when it cannot go on ([docs](docs/watch-and-learn.md)). OS-level work defaults to a Linux desktop in a container rather than yours: 0.8 seconds to start, measured, and watchable live ([ADR 0008](docs/adr/0008-virtual-desktop.md)).

One Phase 4 item is deliberately not built: driving your *real* desktop. It is the most dangerous thing in this product, and the parts that would make it safe — an always-on-top stop control and auto-pause the moment you touch the keyboard — have to be verified with a human at the machine, not merely written.

Off the laptop too: a [cloud image](packages/cloud-image/README.md) that runs the daemon on a box that doesn't sleep — API-key-first, with the vendor CLIs deliberately absent — and [roles](docs/teams.md) for more than one person, where being paired is not the same as being allowed to approve, and every decision carries the name of whoever made it.

Two things are deliberately not built, each for a stated reason rather than because we ran out of time: driving your **real** desktop, whose safety parts must be verified with a human at the machine rather than merely written; and a **native mobile app**, because the spike found the blocker was the page rather than the wrapper — the layout is fixed and works on a phone today, and a wrapper waits until push notifications make it worth one ([ADR 0009](docs/adr/0009-mobile.md)).

Read [PRD.md](PRD.md) for what we are building and why, and [PLAN.md](PLAN.md) for the phased build order and what each phase actually verified.

## Quickstart

Full walkthrough in [docs/quickstart.md](docs/quickstart.md). The short version — Node 20+, pnpm, and the `claude` CLI logged in (`claude`, then `/login`):

```bash
git clone https://github.com/duckyquang/Agentda
cd Agentda && pnpm install
pnpm canary                       # one cheap turn: login works, bot turns are isolated

mkdir -p ~/.agentda
cp -r examples/bots ~/.agentda/bots
cp -r examples/rooms ~/.agentda/rooms

pnpm connect google               # optional: Gmail, Calendar, Drive, Docs, Sheets… (docs/connectors.md)

pnpm daemon                       # prints a URL for the desktop UI
```

No token needed to start: the daemon runs desktop-only and prints a URL you can open in any
browser, or `pnpm --filter @agentda/desktop dev` opens it as a window. Add
`TELEGRAM_BOT_TOKEN` (from @BotFather), `SLACK_BOT_TOKEN` + `SLACK_APP_TOKEN`, or
`DISCORD_BOT_TOKEN` to reach your bots from chat; the daemon prints a pairing code you send
once, so only you can talk to them or answer approvals.

Until you pair, the bot answers nobody: Telegram usernames are public, and "a human approved" has to mean you.

There's also `pnpm chat`, a bare REPL against your subscription with no bots, tools, or Telegram involved — useful for checking the provider path in isolation. `/new` starts a fresh session, `/quit` exits.

Real transcript (recorded 2026-08-12, `claude` 2.1.206, subscription auth, no API key exported; costs are the CLI's own estimates):

```
agentda chat · claude adapter · new session
you> My favorite color is teal. Just reply OK, one word.
OK
(session 47161a41 · ~$0.03 est)
you> What is 1+1? One short sentence.
1 + 1 equals 2.
(session 47161a41 · ~$0.03 est)

===== process restarted =====
agentda chat · claude adapter · resuming session 47161a41…
you> What did I say my favorite color was? One word.
Teal.
(session 47161a41 · ~$0.00 est)
```

What's next: the Codex adapter on ChatGPT-plan auth, API-key providers, voice, and the desktop app — see [PLAN.md](PLAN.md) Phase 2.

## Contributing

The most useful contributions right now are design review, not code: read the PRD and the plan, and open an issue where you disagree. Once Phase 1 lands, the surfaces meant for outside contribution are provider adapters and chat bridges, both deliberately narrow interfaces.

Ground rules already in effect:

- No synthetic demo data presented as real. If a number in a doc or PR was not measured, it is labeled as an estimate.
- Anything touching vendor auth follows the compliant path described above. PRs that read credential files or call vendor APIs with subscription tokens will be rejected regardless of how well they work.

## License

MIT. See [LICENSE](LICENSE).
