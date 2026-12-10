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
  tells a secret by its name only. A key should reach only the code that asked for it, so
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
  Bearer header or `?token=`. A page opened without the token can then say which link to
  open, where a 401 would be a blank window.
- The token is in the link the daemon prints: `http://127.0.0.1:<port>/?token=<48 hex>`.
  The chat page reads it once, takes it out of the address with `history.replaceState`,
  and keeps it in `sessionStorage` for that tab only. So it is not in the history, a
  bookmark or a screenshot. The control panel reads the same entry, so its link carries
  no token. If the daemon refuses it, the panel removes it and goes to `/`, which says
  which link to open.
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
alone. The desktop server gets the Docker variables and `XDG_RUNTIME_DIR`, where rootless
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
  by name only. It hasn't run against a real CLI.
- A pack whose server reads a variable it does not declare gets nothing under the API
  loop. Pack authors list such variables in `env_optional` ([packs](../packs.md)).
- Node's `fetch` ignores the proxy variables unless `NODE_USE_ENV_PROXY=1`. That one is on
  the list since 2026-12-10, but connectors behind a proxy have not been tried.

## Status of verification

Real runs on 2026-12-09 and 2026-12-10, recorded in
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

Checked only against stand-ins (`apps/daemon/test/setup.test.ts`, `api.test.ts`): saving
a key, removing one, the 409 for a value from the environment, and one consent at a time.
No real provider key has been saved from the page, and no real Google consent has run.
