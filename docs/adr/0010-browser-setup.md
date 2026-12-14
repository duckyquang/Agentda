# ADR 0010: setup happens in the browser, on a page the local daemon serves

Status: accepted, 2026-12-10 · Recorded from what `apps/daemon/src/{api,setup,index}.ts` and `packages/core/src/secrets.ts` do

## Context

The MVP in [CONTEXT.md](../../CONTEXT.md) is a person who opens a page, pastes an API key,
connects GitHub and Google, and chats with one assistant. Before it, every key and token
came from the daemon's environment (`.env.local` or the shell), the only page was the full
control panel, and Google's consent ran only from `pnpm connect google`.

Setup in the browser puts secrets on a page: provider keys, a GitHub token, a Google
client secret and refresh token. The same page shows text other people wrote, such as
mail and issues, which a model can repeat back as markup. And CONTEXT.md left five
questions open, three of which this answers: local or hosted, where keys live, and which
Google services are in.

## Decision

**A local daemon serves the page.** The daemon on the person's own machine serves the
chat at `/` (`apps/desktop/ui/chat.html`) and the old control panel at `/advanced`. It
binds to 127.0.0.1, on port 4599 or any free port when that one is taken, and answers only
to loopback host names unless `AGENTDA_API_HOSTS` names more. A hosted site would mean
accounts and keeping other people's keys on a server, which the MVP does not need.

**Credentials live in a 0600 file in the Agentda home, never in `process.env`.**
`SecretStore` keeps what the page saves in `<home>/secrets.json` (by default
`~/.agentda/secrets.json`):

- Each write goes to a fresh `secrets.json.tmp`, created with mode 0600, then renamed over
  the file. Whoever already has the old file open never sees the new keys, and a crash
  leaves the old keys whole.
- Names are environment variable names (`OPENAI_API_KEY`, `GITHUB_TOKEN`,
  `GOOGLE_REFRESH_TOKEN`), so code that already takes an env argument reads a stored
  value exactly as it reads one from the shell.
- Values reach code through `env()` and are never copied into `process.env`. Child
  processes inherit `process.env`, and the vendor CLIs get it through `cliEnv`, which
  tells a secret by its name, or by a password in a URL. A key should reach only the code
  that asked for it, so
  keeping it out of `process.env` still matters.
- A stored value wins over the same name in the environment: it is what the person
  entered on the page, and a variable left in the shell may be one they forgot.
- Keys stay out of the bot folders, which are meant to be copied and shared. That is the
  same reason the Telegram tokens live in `telegram.json` beside it.

CONTEXT.md also named the OS keychain. It was not built.

**Values from the environment are shown, but cannot be removed from the page.**
`.env.local`, which `pnpm start` loads, and the shell still work. The setup status says
where each value comes from (`source: 'stored'` or `'env'`), and the page says "The key
comes from the environment Agentda was started with." It hides Remove for an API key, and
Disconnect for a GitHub token or a Google sign-in, that come from the environment. A
request to remove one anyway gets a 409:
"`<NAME>` comes from the environment the daemon was started with (your shell or
.env.local), not from this page: remove it there and restart the daemon". Saying it was
removed would leave it connected.

**The pages are served without the token, and the token leaves the address bar.**

- Both pages are markup and script with nothing secret in them, so `GET /`, `/advanced`
  and `/index.html` answer without the token. Every `/api` route still asks for it, as a
  Bearer header or `?token=`, but `POST /api/ticket`, which trades the ticket `--open`
  hands the browser for it (below). A page opened without the token can then say which
  link to open, where a 401 would be a blank window.
- The token is in the link the daemon prints: `http://127.0.0.1:<port>/?token=<48 hex>`.
  The chat page reads it once, takes it out of the address with `history.replaceState`,
  and keeps it in `sessionStorage` for that tab only. So it is not in the history, a
  bookmark or a screenshot. The control panel reads the same entry, so its link carries
  no token. If the daemon refuses it, the panel removes it and goes to `/`, which says
  which link to open.
- `pnpm start --open` hands the program that opens a browser (`open` on macOS, `xdg-open`
  on Linux) a link of its own, `http://127.0.0.1:<port>/?ticket=<48 hex>`, never the
  token. Other users of the machine can read that program's command line (`ps`, or
  `/proc` on Linux), and on Linux a browser it starts can keep the link in its own. The
  ticket is 24 random bytes, kept only in the daemon's memory; it works once, for two
  minutes after the daemon is ready, and a new one replaces the last. The chat page takes
  it out of the address with `history.replaceState`, then trades it at
  `POST /api/ticket`, which comes after the Host check and before the token check. The
  route answers 200 with the token once and 410 with `kind: 'used'` after that; a ticket
  past its two minutes, replaced or from an earlier run gets 410 with `kind: 'expired'`.
  Only that POST spends a ticket, so a prefetch or a link preview that loads the page
  leaves it, and a ticket is never taken as a credential. The page keeps the token as it
  keeps a printed link's. Otherwise it says "This link was already used", "This link has
  expired", or, when the trade finds no daemon or an answer that is not about the ticket,
  "Open Agentda from its link", and shows what the printed link looks like. The printed
  line, which the desktop shell reads over a pipe, still carries the token.
- Pages go out with `referrer-policy: no-referrer`, so no page they link to gets the
  address.
- The token is kept in `<home>/control-token`: 48 hex characters, mode 0600, made again if
  malformed, and set back to 0600 on every start. It outlives a restart, so the printed
  link and an open page keep working. `AGENTDA_API_TOKEN` overrides it and is deleted from
  `process.env` once read, because every process the daemon starts would inherit it, and
  it answers approvals.

**The CSP has a per-response nonce.** Each page response gets a fresh nonce, 16 random
bytes in base64, written onto the page's own `<script>` and `<style>` tags. The policy is
`default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; style-src-attr
'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action
'none'; frame-ancestors 'none'`. Markup that reaches the page some other way, such as a
model's reply or an email subject, cannot run, and nothing loads from anywhere but the
daemon. `style-src-attr 'unsafe-inline'` stays because both pages set `style=""` on
elements they build, and an attribute cannot carry a nonce. The `data:` images are the
bot-screen preview. Pages also go out with `x-content-type-options: nosniff` and
`cache-control: no-store`.

**One Google consent at a time.** Connect Google starts a consent for Gmail, Calendar and
Drive with the person's own OAuth client: PKCE, a random state, and a listener on
127.0.0.1 that waits up to 5 minutes. Starting another cancels the one waiting. It is
cancelled once the new one is ready, not before, so two starts at once cannot both find
nothing to cancel. A consent that was replaced or cancelled is ignored if its browser
comes back later. Saving a client with a different ID cancels the consent and drops the
refresh token, which cannot work with another client.

**The assistant is the first-run bot.** When the bots folder is empty, the daemon copies
`bots/assistant` from the repo into it and logs "first run: installed the assistant in
…". If that fails it exits, rather than serve a page with nobody to talk to. A folder that
already has bots is left alone, and the page talks to the bot with the id `assistant`, or
else the first one. The assistant runs in Ask mode, with the `github`, `gmail`,
`gcalendar` and `gdrive` packs, each attached once its service is connected. Its own reads
and each pack's reads are auto-approved by full name. Everything else from those four
packs, and its own writes, are on its always-ask list, so they ask in Auto too. Saving a
key or choosing a model from the page rewrites its `providers` line and its model.

**Since 2026-12-13 the page talks to the bot it has in view.** The setup routes that are
about a bot take `?bot=<id>`: the status read, the live check, saving a key and choosing a
model. Without it they act on the default bot, the one with the id `assistant` or else the
first, as before. A read about a bot that is gone describes the default bot, with
`default: true`, which is how a tab finds out. A change to one is refused before any
vendor is asked, with "there is no bot called … any more: reload the page", and so is a
change to a bot archived while the vendor was still checking its key or model; a key that
checked out is kept. Saving a key or choosing a model rewrites the `providers` line and
the model of the bot in view, and a refusal names that bot, or "the assistant" for the
default one. Removing a key and connecting GitHub or Google are about the machine and take
no bot.

`POST /api/setup/bot` makes a bot from the repo's `bots/assistant`: its packs and both
gate lists, in Ask mode, with the name given and the person's words as one paragraph after
the prompt's first. It runs on the model of the bot in view, and on that bot's chain of
providers up to the first metered one it would fail over to, since failing over onto a
metered provider is the other bot's opt-in. Its id comes from the name, and an id a loaded
bot has, a folder in the bots folder has, or the database still holds rows under, is
passed over. The panel's form, where the id is typed, refuses such an id and says why. A
name is refused if it has a character it cannot keep, such as a direction mark or any
other invisible format character but the joiners some scripts and emoji need, or if it
reads the same as a bot's already there; the words lose those characters and their blank
lines. A key or a token in either, or the value of a stored secret, is refused by its
name, never its value. Every bot made or installed starts in Ask, whatever its template
says, and an installed copy that still reads Auto after the switch is taken away. The
first-run install is unchanged.

**The page keeps the bot in view per tab.** The chat page switches bots from the name at
the top, and keeps the one in view in the tab's session storage, so a reload stays on it
and a new tab opens on the default bot. What has been seen of each bot is kept per
browser in local storage, as bot ids and message numbers only, and the first read of
the list counts everything so far as seen: a dot can be missing, never wrong. New bot
sends `POST /api/setup/bot?bot=<id in view>` with the name and the words and nothing
else. Every signal about another bot is also in words: the switch's description, the
list's rows, one spoken note per change, and the tab's title.

**Tool processes get an allowlisted environment.** A server the API loop starts, for
OpenAI, Anthropic, Gemini, xAI and Ollama, gets:

- the MCP SDK's defaults: `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`;
- the machine's settings, when set: `TMPDIR`, `TMP`, `TEMP`, `LANG`, `LC_ALL`,
  `LC_CTYPE`, `TZ`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and `ALL_PROXY` in both cases,
  `NODE_USE_ENV_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`;
- then its own entry's `env`, which wins.

`npm_config_*` stays off the list: some of those variables hold registry tokens, and npx
still reads `~/.npmrc` through `HOME`.

Before, it got the daemon's whole environment: every provider key, bridge token and
connector secret, packs run with npx included. Each entry now names what its server
reads. A connector gets its credentials and the optional variables its spec reads, a TOML
pack its `env_required` and `env_optional`, and Agentda's own servers what
`apps/daemon/src/servers.ts` lists for each, each variable only when it is set. The code
server gets `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND` and `GIT_SSH`, and hands them to `git push`
alone, though whatever that push runs sees them too: its ssh command, the repository's
`pre-push` and `reference-transaction` hooks, and any program its `.git/config` names for
a push. What those print goes back to the model ([coding](../coding.md)). The desktop
server gets the Docker variables and `XDG_RUNTIME_DIR`, where rootless
Docker and Podman keep their socket. The browser
server gets `PLAYWRIGHT_BROWSERS_PATH`, `XDG_CACHE_HOME`, and the display variables of X11
and Wayland (`DISPLAY`, `XAUTHORITY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR`). None of these
has been tried on a Wayland-only desktop or with rootless Docker or Podman.

## Consequences

- The page works only where the daemon runs. Google's redirect lands on 127.0.0.1 on the
  daemon's machine, so the sign-in has to happen in a browser on that machine.
- `secrets.json` is as private as the person's account on the machine: mode 0600 keeps
  other users out, not other programs the same user runs. The same is true of
  `.env.local`.
- Keys saved on the page are not in `.env.local`, so `pnpm test:live` does not see them.
  The live tests take keys from `.env.local` or the shell.
- The token still rides in the event stream's address, since `EventSource` cannot send
  headers, and DevTools shows it when the stream fails.
- Since 2026-12-10 the vendor CLIs (`claude`, `codex`) start without names that look like
  secrets and without the variables Agentda reads for a service, and keep their own login
  (`packages/core/src/cli-env.ts`). That is a strip list, not the allowlist, and it goes
  by name, and by value only for a password in a URL (since 2026-12-13; a package index
  keeps its URL without the password). It hasn't run against a real CLI.
- A pack whose server reads a variable it does not declare gets nothing under the API
  loop. Pack authors list such variables in `env_optional` ([packs](../packs.md)).
- Node's `fetch` ignores the proxy variables unless `NODE_USE_ENV_PROXY=1`. That one is on
  the list since 2026-12-10, but connectors behind a proxy have not been tried.
- Someone on the machine who reads `--open`'s ticket and trades it before the browser does
  gets the token, and the person's tab then says "This link was already used". Single use
  makes that visible but does not prevent it, and the daemon prints nothing about it. The
  quickstart's way back is to delete `control-token` and restart, which makes a new token.
- A browser that takes more than two minutes to show the page, behind a profile picker or
  a first-run screen for example, gets "This link has expired", and the person opens the
  printed link instead. So does a ticket from an earlier run of the daemon, however young.

## Status of verification

Real runs from 2026-12-09 to 2026-12-12, recorded in
[evidence/mvp-live-2026-12-10.md](../evidence/mvp-live-2026-12-10.md):

- The headers (no-referrer, a nonce CSP, `frame-ancestors 'none'`) on the real daemon,
  in the chat page's security review on 2026-12-10.
- Of seven addresses a real Chromium session went through on 2026-12-10, only the
  printed link carried the token, and the page removed it at once. `/advanced` opened
  with none.
- Later on 2026-12-10, the control panel given a token the daemon refused removed it and
  went to `/`: once opened with a made-up token, and once after the daemon restarted
  with a new one.
- Every real page run started from an empty temp home, and the page found the assistant
  the daemon installed.
- GitHub connected from the page, with the owner's `gh` OAuth token pasted in: the check
  named the account, on 2026-12-09 and 2026-12-10.
- On 2026-12-10 the GitHub connector's server got exactly `TMPDIR`, `LANG` and
  `GITHUB_TOKEN` beyond the SDK's defaults, and the memory-graph pack got its
  `MEMORY_FILE_PATH` and wrote where it pointed.
- On 2026-12-10 the real daemon, started with `--open` in an empty temp home, handed a
  stand-in opener one `?ticket=` link and no token. Playwright 1.62.1's Chromium
  151.0.7922.34 opened it and landed on "Choose a model" with `/` in the address and the
  printed token kept for the tab. The same link in a second tab said "This link was
  already used", and the printed link still worked (`boot-live.test.ts`, evidence
  section 15). It passed again on 2026-12-12 with the control panel's fixes merged. No
  real `open` or `xdg-open`, default browser, Linux desktop, Firefox or Safari has run it.

Checked only against stand-ins (`apps/daemon/test/setup.test.ts`, `api.test.ts`): saving
a key, removing one, the 409 for a value from the environment, one consent at a time, and
the ticket's two minutes, two trades racing for one ticket, and the Host check in front
of its route.
No real provider key has been saved from the page, and no real Google consent has run.
