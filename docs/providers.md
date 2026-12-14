# Provider matrix

What each provider can do, and how Agentda talks to it. Last updated 2026-12-14.

- Claude Code and Codex: verified by running them on 2026-08-13, against `claude` 2.1.206
  and `codex-cli` 0.146.1. Since 2026-12-10 both start without the daemon's secrets
  ([packs](packs.md#what-a-packs-server-is-handed)), and neither has run that way yet.
- Ollama: verified by running it on 2026-12-10, against Ollama 0.33.2 with `llama3.1:8b`
  and `gemma4:latest` ([evidence](evidence/mvp-live-2026-12-10.md#2-ollama-on-its-native-api)).
- OpenAI, Anthropic, Gemini and xAI: built to each company's documented API and never run
  against a real key. There is none on the machine they were written on.

| | Claude Code | Codex | API keys | Ollama (local) |
|---|---|---|---|---|
| Auth | your Claude Pro/Max login | your ChatGPT login | your API key, from the chat page or `.env.local` | none |
| Marginal cost | none beyond your plan | none beyond your plan | metered per token | electricity |
| Conversation | yes | yes | yes | yes |
| Memory (read) | yes | yes, injected into the prompt | yes | yes |
| Memory (write) | yes, gated | **no** | yes, gated | yes, gated |
| Files, email, browser | yes, gated | **no** | yes, gated | yes, gated |
| Mid-turn approval | yes, hook blocks the call | **no — see below** | yes, in-process | yes, in-process |
| Session resume | yes | yes | no; the chat page sends recent history again | no; the chat page sends a shorter history again |
| Streaming text | yes | whole message per turn | yes | yes |
| Tool packs | yes | **refused, loudly** (see below) | yes | yes |
| Status | shipped | shipped, read-only | built, never run against a real key | shipped, live-verified 2026-12-10 |

## Why Codex bots are read-only

Codex has a hooks system that fires for every tool, MCP calls included, and a hook can deny
a call. It looks like parity with Claude. It isn't, for two reasons we established by
running the binary — the evidence tables live in
[ADR 0003](adr/0003-codex-gate-and-embedding.md):

1. **MCP tool calls cannot execute in `codex exec` at all.** With hooks, without hooks, with
   `approval_policy="never"` — the call is cancelled either way. That's
   openai/codex#24135, upstream of anything we control.
2. **A denial races the tool it should block.** With an instant deny hook, a denied
   `apply_patch` never writes. With a real gate — which takes time, because a human is
   deciding — the same denial is recorded in the audit log *and the file exists anyway*.

A gate that only wins when it answers in microseconds is not a human-in-the-loop gate. So
Codex bots run `--sandbox read-only`: containment enforced by the OS rather than by a hook
that might lose. Verified to refuse a write even when the human approves it.

That still leaves Codex genuinely useful — conversation, reasoning, reading its memory and
workspace, thread resume — and it is a real second provider for the policy hedge. It just
doesn't get hands.

This is also why [tool packs](packs.md) are refused on Codex rather than filtered. A pack
that looked attached and silently never ran would be worse than one never offered, and an
outbound verb in that state is precisely the failure PRD M4 calls a release blocker. It is
the same reason the "approval proxy for outbound-verb servers on Codex" that Phase 3 planned
does not exist: the proxy would itself be an MCP server, so it would be cancelled exactly
like the calls it was there to gate.

If upstream fixes both issues, Codex gains write tools by changing a default and deleting a
restriction. The hook plumbing, the queue, and the audit path are already shared with Claude.

## Choosing providers for a bot

`bot.toml` takes either one provider or an ordered chain:

```toml
providers = ["claude", "codex"]
allow_metered_failover = false   # set true to let it fall onto API billing
model = "claude-sonnet-5"        # for API providers only
```

Failover moves to the next provider only for failures another provider could fix — a plan
limit or a login problem. A crash or a bad prompt fails the same way everywhere, so
retrying it just spends twice. Sessions aren't portable between providers, so a switch
starts fresh, seeded from the bot's memory files, and the thread says "context rebuilt", not
"resumed".

Falling from a subscription onto metered billing changes what you pay, so it needs the
explicit opt-in above.

The chat page sets these lines for the assistant. Saving a key, or picking a model, writes
`providers = ["<that provider>"]` and its `model` into the assistant's `bot.toml`.

A chain can also be written as `[[providers]]` tables, which can say whether an entry is
metered. Without `metered`, the four `-api` providers count as metered and the rest don't:

```toml
[[providers]]
provider = "claude"

[[providers]]
provider = "ollama"
metered = true
```

The control panel and the chat page leave a chain written this way as it is. A save that
keeps the chain saves everything else in it. One that changes the chain is refused before
anything is written, and the error names the `bot.toml` to edit by hand, or to turn into
one `providers = [...]` line. On the chat page, saving a key that would change such a
chain still saves the key; only the switch to it is refused. Inline tables, as in
`providers = [{ provider = "ollama", metered = true }]`, load the same way, but a save
from the control panel that changes the chain writes them back as plain names, and the
`metered` marks are lost.

The check knows a `[[providers]]` header however it is spaced, quoted or indented. A chain
written another way, with an escape in the key such as `[["provid\u0065rs"]]`, or on one
line with the key in quotes, `"providers" = [...]`, gets every save that sends a chain
refused, the panel's Save of a changed chain included, since writing the chain would leave
the file unable to load. The error names the `bot.toml` to change by hand.

## API-key providers

`openai-api`, `anthropic-api`, `gemini-api`, `xai-api` and `ollama` run through Agentda's
own agent loop rather than a vendor CLI. That has one real advantage: the approval gate is
a plain function call before a tool executes, so it is genuinely mid-turn with no hook, no
shim, and no race.

How the loop behaves, the same for all five:

- A turn runs at most 12 tool steps, then stops with "stopped after 12 tool steps — the
  task may be unfinished".
- A call to a tool the bot doesn't have gets `No such tool: <name>` back and never reaches
  the gate.
- A tool server that won't start is left out, and the turn goes on with the others. The
  thread gets a note, `Could not start <server>, so its tools were left out of this turn:
  <why>.`, and the model is told, after the rest of its prompt, that it can't reach that
  server now and shouldn't make up what it would have said. The why is in Agentda's own
  words: its command was not found, it stopped before it was ready, it did not answer in
  time, or it failed as it started, with an error code when there is one. The server's own
  error is never passed on, since it can quote the command line or a token. After a
  failover the next provider starts the servers again and its model is told too, but a
  note the turn has already shown is not shown again.
- A denied call gets `Denied: the human refused this action.` back, or the reason you gave.
  Any other calls in the same reply are not run, and get
  `Not run: an earlier call in this step was denied.`
- A tool call gets 11 minutes, or as many milliseconds as `MCP_TOOL_TIMEOUT` says when
  the daemon's environment (`.env.local` or the shell) sets it to a whole number above 0,
  in digits or with an exponent such as `1e6`, `1.8e6` or `1e+6`, up to 2^31 - 1, the
  longest timer Node keeps. Any other value, such as `30m`, `1.5`, `1_800_000` or
  `0x10`, gets 11 minutes. That outlasts every shipped tool with a limit of its own: the
  code server's `bash` takes 120 s unless asked for more, up to 600 s, and then kills
  what it started and says so.
  A call still going at the limit comes back to the model with the limit in it:
  `Tool failed: no answer within 11 minutes; what it started may still be running, so
  check before you run it again.` The limit used to be the MCP SDK's 60 s, and a call
  past it came back as `Tool failed: MCP error -32001: Request timed out` while what it
  started ran on: on 2026-12-10, with a real code server and a scripted model,
  `sleep 70 && touch marker` was reported failed after 60.29 s, and the marker was there
  at 76.0 s.
- A server that hangs holds its bot's turn, and the messages queued behind it, for the
  whole limit on every call. Nothing ends the turn sooner but stopping the daemon. The
  desktop server sets no limit of its own, and the connectors and mail give up only on a
  connection that goes quiet, so a call to one of those can still be running when the
  model is told. On the `claude` provider the same variable is the CLI's tool limit, so
  it has to stay above the approval window, 30 minutes by default, or the CLI drops a
  card someone is still deciding on. Claude's docs say it reads any scientific notation,
  such as `1.8e6`, and digit separators, such as `64_000`. This loop takes an exponent
  after digits, as in `1e6`, `1.8e6` or `1e+6`, when the number it gives is whole, and no
  separators, so a whole number of 1000 or more, in plain digits or as in `1e6` or
  `1.8e6`, is read the same by both.
- Text streams as the model writes it. In a bot's own thread on the chat page, the last 40
  messages, up to 24,000 characters (6,000 for Ollama), are sent again with each turn,
  since these providers keep no session. A turn from a chat bridge or a webhook gets none.
  A webhook turn's reply still joins the thread, so it marks the conversation, as a turn
  that reads mail or a page does: from then on the bot's writes there ask in Auto too,
  until you start a new chat. A bridge chat is marked the same way and asks until `/new`,
  though these providers are sent nothing from it.

### Where a key comes from

- **The chat page.** "Choose a model", or Connections later. The daemon checks the key with
  the company first, and saves it only if the company accepts it, in
  `~/.agentda/secrets.json`, a file only your user account can read. The key never goes
  into the daemon's environment, so no tool process inherits it.
- **The daemon's environment.** `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or
  `XAI_API_KEY`, in `.env.local` or the shell. The page shows such a key as coming from the
  environment and can't remove it. `AGENTDA_API_MODEL` sets the model for it. A bot on the
  `claude` or `codex` CLI gets none of these, except `ANTHROPIC_API_KEY` on `claude`, which
  Claude logs in with. Nor does anything the CLI runs, its Bash and shell commands
  included, and the same goes for `GITHUB_TOKEN`, `GH_TOKEN`, every other name that looks
  like a secret and a password in a URL, but for a proxy's and git's config ([which
  names](packs.md#what-a-packs-server-is-handed)), so `gh` or `npm` there uses its own
  login under `HOME`. A server in the bot's own `mcp_config` is handed a secret it names
  as `${NAME}` in its `env` or `headers` ([how](packs.md#a-bots-own-servers)). `codex`
  runs with `--ignore-user-config`, which leaves out only `$CODEX_HOME/config.toml`, so a
  model provider picked in `/etc/codex/config.toml` or a managed configuration still
  applies. Its key in the environment, an `env_key` such as `AZURE_OPENAI_API_KEY`, or
  the `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` that Codex's Bedrock provider
  reads, comes off like any other secret, so that provider can't sign in with a key from
  the environment (Bedrock still finds credentials under `~/.aws`, since `HOME` stays).

A provider is registered as soon as it has a key from either place, without a restart. If
both have one, the page's wins. A bot that names a provider with no key fails with
`no adapter for <provider>`. The chat page says so first, in a banner: "Your assistant
cannot answer yet: there is no <company> key. Add one, or choose another model."

### Each provider

| | OpenAI | Anthropic | Gemini | xAI |
|---|---|---|---|---|
| id | `openai-api` | `anthropic-api` | `gemini-api` | `xai-api` |
| key | `OPENAI_API_KEY` | `ANTHROPIC_API_KEY` | `GEMINI_API_KEY` | `XAI_API_KEY` |
| default model | `gpt-6.2-sol` | `claude-opus-5-5` | `gemini-4-hydrogen` | `grok-4` |
| API | Responses (`/v1/responses`) | Messages (`/v1/messages`), version `2026-10-21` | `generateContent` and `streamGenerateContent`, v1beta | chat completions, the OpenAI-compatible dialect |
| key checked with | `GET /v1/models` | `GET /v1/models` | `GET /v1beta/models` | `GET /v1/models` |
| models offered | GPT-5 and later, without the `-pro` models | every model listed | `gemini-` models that can `generateContent`, without the speech, image, live and other special-purpose ones | every model listed |
| where a key is made | [platform.openai.com](https://platform.openai.com/api-keys) | [platform.claude.com](https://platform.claude.com/keys/api-keys) | [aistudio.google.com](https://aistudio.google.com/apikey) | [console.x.ai](https://console.x.ai/team/default/api-keys) |

The default model is the one chosen when the key can use it, and otherwise the first model
the check returned. OpenAI, Anthropic and Gemini also list it first; xAI's list stays in
the order xAI sends it.

**OpenAI, on the Responses API.** The code's reason: it is the only OpenAI API through
which GPT-6.2 calls tools. Requests go with `store: false`, since a person's mail and files
are not OpenAI's to keep. The reasoning then comes back encrypted and goes in again with
the results of the calls it led to, so the thinking carries over between steps. Reasoning
effort is `low`, OpenAI's pick for chat with tools; `medium`, the default, slows every
step. `max_output_tokens` is 25,000. Tool schemas go as the MCP server's author wrote them
(`strict: false`). The system prompt goes first as a developer message, which can be
served from the cache. The `-pro` models are left out of the list because they refuse low
effort and can take minutes to answer.

**Anthropic, on Messages.** Thinking is always on for Claude Opus 5.5 and counts toward
`max_tokens`, so the cap is 64,000 for a streamed reply and 16,000 for a whole one. The
system prompt and the last tool carry cache marks, so later steps of a turn read them from
the cache. Thinking blocks and their signatures go back unchanged on the next step.

**Gemini.** The key goes in the `x-goog-api-key` header, never in the address, which
proxies and access logs keep. Tool schemas go as `parametersJsonSchema`, which takes JSON
Schema as MCP servers write it. A model turn goes back with its thought signatures, which
Gemini 3 and 4 require on the next step of a tool turn.

**xAI.** The OpenAI-compatible chat completions client, at `https://api.x.ai/v1`. There is
no live test for it yet.

### Errors, and what the person sees

Every failure gets a kind. The kind decides what the page says and whether a bot with a
chain fails over: a refused key and a limit can be fixed by another provider, anything else
can't.

| kind | OpenAI | Anthropic | Gemini | xAI |
|---|---|---|---|---|
| refused key | 401 | `authentication_error` | `API_KEY_INVALID` | 401 or 403, or wording such as "invalid api key" |
| limit | 429, or `rate_limit_exceeded` after the reply began | `rate_limit_error`, `billing_error`, or a spend limit the owner set | `RESOURCE_EXHAUSTED`, `FAILED_PRECONDITION` | 429, or wording such as "rate limit" or "quota" |
| other | 403: a country OpenAI does not serve, or a model the key's project can't use | `permission_error` (a key that may not use this model), and the rest | the rest, by status and wording | the rest |

A spend limit on Anthropic comes back as a 400 like a malformed request, so only its
wording tells the two apart. A Gemini key refused is a 400 too, told apart by its reason.

When a key is checked on the page, the person sees one of these, with the company's name
and key page filled in:

| what happened | what the page says |
|---|---|
| refused | `<company> refused that key: check you copied all of it, or create a new one at <key page>` |
| limit | `<company> knows the key but will not serve it now (<their words>): check its usage and billing with <company>` |
| no answer within 15 s | `<company> did not answer within 15 s: try again in a moment` |
| no connection | `<company> could not be reached: check this computer is online, then try again` |
| anything else | `<company> could not check the key: <their words>` |
| accepted, but no chat model | `<company> accepted that key, but it cannot use any model that chats: check which models its project may use at <key page>` |

A key that is empty, has a line break, or has a character no key has (a space, a curly
quote) is refused before anything is sent. A refused key is described in Agentda's own
words, because OpenAI and xAI quote the start and end of the key back.

During a turn:

- **Refused key.** The chat page says "<company> refused the API key. Open Connections to
  check it, or add a new one.", with a button that opens Connections. Elsewhere the bot
  says "The provider refused this API key. Check it with the provider, or replace it with
  a new one."
- **Limit.** "This API key is over its rate limit or out of quota. Wait a minute and try
  again, or check its usage and billing with the provider. API use is billed apart from a
  chat subscription.", with the same button on the chat page.
- **Anything else.** The provider's own words.
- **No answer.** "<provider> could not be reached", or, when a server takes the request and
  then sends nothing for 5 minutes, "<provider> sent nothing for 5 minutes, so the request
  was given up". Text that arrived before a stall is still shown.
- **A reply that ended early** adds a warning: "the reply was cut off because it hit the
  model's length limit", "the model declined to answer this", "the provider's content
  filter blocked the reply", or "the model stopped without answering".

None of the hosted providers' errors has been seen from the real service. The wording above
is the code's, unit-tested against hand-written replies
([synthetic tests](evidence/mvp-live-2026-12-10.md#synthetic-tests)).

## Ollama

Ollama runs on your machine, so there is no key. What stands in for a key check is whether
the server answers and what it has pulled. `OLLAMA_URL` names the server (default
`http://127.0.0.1:11434`; an address ending in `/v1` still works). `OLLAMA_MODEL` sets the
model when a bot names none (default `llama3.1:8b`). The chat page always saves a model
with the provider, so the default only matters for a `bot.toml` written by hand.

**Which model to pull: `gemma4`.** The page and the daemon suggest `ollama pull gemma4`
when Ollama has no model that can use tools. On the assistant's 20 requests,
`gemma4:latest` passed 17 to 20 in each of 23 runs, and `llama3.1:8b` passed 4 to 8 in each
of 17, against a floor of 15 ([evidence](evidence/mvp-live-2026-12-10.md#7-the-assistants-request-set)).
As Ollama 0.33.2 listed them on 2026-12-10, `gemma4:latest` is 8B parameters at Q4_K_M and
takes 9.6 GB on disk, and `llama3.1:8b` takes 4.9 GB.

**The native API, not `/v1`.** Agentda talks to Ollama's own `/api/chat`, because only that
one takes a context size. Through the OpenAI-compatible `/v1`, Ollama 0.33.2 on a 24 GB M4
Pro gave the model 4,096 tokens and cut a prompt that did not fit down to its last 2,050,
without telling the caller. The assistant's prompt and tools alone come to about 8,000. On
2026-12-09 a code word placed early in a 5,924-token prompt was lost through `/v1` and kept
through the native API ([evidence](evidence/mvp-live-2026-12-10.md#2-ollama-on-its-native-api)).

**Context: 32,768 tokens** (`OLLAMA_NUM_CTX`). That fits the prompt and tools, a replayed
history and a large tool result. It costs memory: `llama3.1:8b` took 4.90 GiB at 4,096
tokens, 6.42 at 16,384 and 8.50 at 32,768, as Ollama reported it on 2026-12-09. A model
trained on less is held to its own limit by Ollama. Because Agentda always sends a
context size, a larger one set elsewhere (`OLLAMA_CONTEXT_LENGTH`, a Modelfile, the app's
slider) is lowered to 32,768 unless `OLLAMA_NUM_CTX` says otherwise.

**Reply cap: 4,096 tokens** (`OLLAMA_NUM_PREDICT`). Ollama sets no cap of its own, and one
`llama3.1:8b` reply that would not stop once held the shared server for 302 s. The longest
real reply in the assistant's live runs was 2,040 tokens. A reply that reaches the cap ends
with the "cut off" warning; on 2026-12-10 `llama3.1:8b` reached it after 107 s. A value
below 1, or one that is not a number, falls back to the default for both settings.

**Only models that can use tools.** The daemon asks Ollama which models list the `tools`
capability, all at once within 2 s, and the chat page offers only those. The others are shown under
"Can’t use tools" and can't be chosen, and the daemon refuses them too: the assistant has
to call tools to look anything up, and a model without them can only guess. When Ollama
can't say for every model, every model is offered. Listing `tools` is not a promise:
`qwen2.5-coder:14b` lists it, but wrote its calls as plain text in a live run.

**What the person sees.** "Ollama is not answering on this machine: start it, then try
again" when choosing a model with Ollama stopped, and the banner "Your assistant cannot
answer: Ollama is not running on this computer. Start it, or choose another model." in the
chat. When no pulled model can use tools, the page says "None of these models can use
tools, which your assistant needs to look things up for you. Pull one that can with
`ollama pull gemma4`, then come back here." With nothing pulled the page doesn't offer
Ollama, and the daemon refuses it with "Ollama has no models yet: pull one with
`ollama pull gemma4`, then try again". A model that isn't pulled gives Ollama's own words,
for example `ollama 404: {"error":"model '…' not found"}`.

## What has run against the real service

| provider | status | the command |
|---|---|---|
| Claude Code | live-verified 2026-08-13; not run since it stopped getting the daemon's secrets on 2026-12-10 | `pnpm canary` |
| Codex | live-verified 2026-08-13, read-only; not run since it stopped getting the daemon's secrets on 2026-12-10 | [ADR 0003](adr/0003-codex-gate-and-embedding.md) |
| Ollama | live-verified 2026-12-10: 9 of 9 at 04:08, 06:19 and 07:03 UTC, `llama3.1:8b`; the assistant's request set on `gemma4:latest` | `AGENTDA_LIVE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm test:live packages/provider-api/test/ollama-live.test.ts` |
| OpenAI | never run against a real key | `AGENTDA_LIVE=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm test:live packages/provider-api/test/openai-live.test.ts`, with `OPENAI_API_KEY` in `.env.local` |
| Anthropic | never run against a real key | the same with `anthropic-live.test.ts` and `ANTHROPIC_API_KEY` |
| Gemini | never run against a real key | the same with `gemini-live.test.ts` and `GEMINI_API_KEY` |
| xAI | never run against a real key | no live test yet |

`test:live` reads `.env.local`, not the keys saved on the page. Each hosted test lists the
models twice, once with a made-up key, and sends a few short requests to the default
model, which bills the key a little. Nothing in the account is created or changed.

`pnpm canary` reads `.env.local` too, as `pnpm start` does, and spends each CLI's turn
with what a bot's turn would get, so the login it checks is the one a bot uses.
