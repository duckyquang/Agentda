# Agentda: where we are and what we build next

This is the working context for the next stretch. [PRD.md](PRD.md) says what Agentda is and why. [PLAN.md](PLAN.md) records what was built, phase by phase. This file says what we are building now.

Written 2026-12-08.

## The MVP in one paragraph

A person opens a web page, pastes an API key for ChatGPT, Gemini or Claude, connects GitHub and Google, and starts chatting with one assistant. They ask for simple things in plain words. The assistant works out what is being asked, does it with the tools it has, and stops for approval before anything that sends, changes or deletes. When a request is outside what it can do, it says no and says why.

## What "done" means

1. **Web chat.** One page in a browser. Type a message, get a reply, see approvals inline in the conversation.
2. **Runs on an API key.** OpenAI, Gemini or Anthropic. One key is enough to use everything in the MVP.
3. **GitHub and Google connected from the page.** No editing `.env.local` by hand.
4. **Simple tasks work end to end** on real accounts. The starting list:
   - GitHub: list my open PRs and issues, summarise a PR, open an issue, comment on an issue.
   - Gmail: find and summarise recent mail, draft a reply, send it after approval.
   - Calendar: what is on today, create an event after approval.
   - Drive: find a file and summarise it.
5. **It recognises the task.** It picks the right tool without being told which one, and asks one short question when the request is ambiguous.
6. **It says no.** If the task needs a tool it doesn't have, a service that isn't connected, or something it shouldn't do, it refuses in one or two sentences, names what is missing, and never pretends it did the work.
7. **Onboarding takes minutes.** From opening the page to the first useful answer without reading docs.

## What already exists

Most of the engine is built. The MVP is mainly a narrower front door plus proving it on real accounts.

| Piece | Where | State |
|---|---|---|
| Web UI with chat, approvals inbox, audit log | `apps/desktop/ui/index.html`, served by the daemon | working, built for the full product so it shows far more than the MVP needs |
| Daemon HTTP API (`/api/send`, `/api/approve`, `/api/events`, `/api/bots`) | `apps/daemon/src/api.ts` | working, bound to 127.0.0.1 with a per-run token |
| Approval gate and risk classes | `packages/core/src/gate.ts` | working, run live |
| API providers: `openai-api`, `gemini-api`, `anthropic-api` | `packages/provider-api` | built, **never run against a real key** |
| GitHub connector, 20 tools | `packages/mcp-connectors/src/connectors/dev.ts` | read tools run live, write tools never run live |
| Google connectors (Gmail, Calendar, Drive, Docs, Sheets and more) | `packages/mcp-connectors/src/connectors/google.ts` | built, **never run against a real account** |
| Google OAuth consent flow | `pnpm connect google`, `packages/mcp-connectors/src/oauth.ts` | built, CLI only |

## What is missing

1. **Setup in the browser.** Keys and tokens are read from the daemon's environment today. The page needs a first-run flow that takes an API key, a GitHub token and Google consent, checks each one works, and stores them locally.
2. **A simpler chat view.** The current UI opens on a roster with rooms, routines and a persona editor. The MVP opens on a single conversation with one default assistant. Everything else stays in the code and out of the way.
3. **A default assistant.** One bot with the GitHub and Google packs attached and a prompt written for task recognition and refusal. The five example bots are not this.
4. **Capability awareness.** The assistant has to know which services are connected right now, so "check my Slack" gets "Slack isn't connected" and not a guess. This is partly prompt and partly feeding it the live connection state each turn.
5. **Live proof.** The three API clients, the Google connectors and the GitHub write tools have to run against real accounts. Things will break here; that is the point of doing it early.
6. **Replies that feel live.** API providers return the whole message at the end of a turn. Chat needs at least a visible "working on it" state with the tool steps, and ideally streamed text.

## Build order

Each step ends with something that was actually run, on a real key and a real account.

1. **Prove the providers.** Run one chat turn and one tool-calling turn on each of the three APIs with a real key. Fix what the wire formats got wrong.
2. **Prove the connectors.** Run the task list above against a real GitHub account and a real Google account, through the gate. Record the results in `docs/evidence/`.
3. **Default assistant.** Write its `bot.toml` and prompt. Build a small set of test requests: ones it should do, ones it should ask about, ones it should refuse. Run them on all three providers and keep the transcripts.
4. **Browser setup.** API key entry with a live check, GitHub token entry with a live check, a Google connect button that runs the consent flow, and a connections panel that shows what is linked and lets you unlink it.
5. **Chat view.** Single conversation, inline approval cards, tool steps shown while a turn runs, clear error messages for a bad key or an expired token.
6. **First-run pass.** Start from a clean machine, follow only what the page says, time it, fix every place where the page left me guessing.

## Decisions to make before building

1. **Local or hosted.** Today the web UI is served by a daemon on your own machine. "Chat on the web" could mean that, or a hosted site anyone can open. Local is a small step from here. Hosted means accounts, storing other people's keys and tokens on a server, and a security review. My recommendation is local for the MVP, with the page designed so hosting it later doesn't mean a rewrite.
2. **Google sign-in.** Right now each user creates their own Google Cloud project and OAuth client, which is the opposite of easy onboarding. The smooth version is one shared Agentda OAuth app, and Gmail and Drive scopes then need Google's verification, which takes weeks and a security assessment for restricted scopes. Options: start in Testing mode with a short list of test users, or launch the MVP with narrower scopes.
3. **Which Google services are in.** Gmail, Calendar and Drive are the proposal. Each one added is more to prove live.
4. **Where keys live.** A local file with tight permissions, or the OS keychain.
5. **Whether subscription logins stay visible.** The `claude` and `codex` CLI providers work today. The MVP asks for API keys, so the question is whether the setup page also offers them or hides them until later.

## Out of scope for the MVP

Rooms, routines and triggers, watch-and-learn, coding hands, the browser and desktop tools, Telegram, Slack and Discord bridges, the other 40-odd connectors, the Tauri desktop shell, teams and roles. All of it stays in the repo. None of it appears in the MVP's first-run experience.

## After the MVP

Roughly in this order, each one decided when we get there:

1. **More than one assistant.** Bring back the roster and let people create a second bot from the page.
2. **Scheduled work.** Routines surfaced in the web UI: a morning brief is the obvious first one.
3. **More connectors**, added in the order people ask for them, each proven live before it is listed.
4. **Subscription providers in the setup flow**, so a Claude or ChatGPT plan works without an API key.
5. **Hosted version**, if the local MVP shows people want it without installing anything.
6. **Chat bridges.** Telegram first, since approvals from a phone are the strongest reason to have one.
7. **Rooms** in the web UI.
8. **Phone-friendly approvals** with push notifications.

## Ground rules that carry over

- Nothing is called working until it ran against the real service, and the date goes next to it.
- No synthetic data presented as real.
- Secrets never go in the repo or in chat. They live in `.env.local` or whatever the setup flow replaces it with.
- Outbound and destructive actions always ask, on every provider.
