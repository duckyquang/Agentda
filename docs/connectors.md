# Connectors

Agentda ships **50 connectors with 284 tools** for the services people use most: Google
Workspace, Microsoft 365, developer tools, team chat, productivity apps, CRM and commerce,
and the web. By risk class that is 164 read, 25 write, 79 outbound and 16 destructive
(counted from `CONNECTORS` on 2026-12-10). They are built on one declarative engine
(`packages/mcp-connectors`). Each service is a spec that lists its tools, the HTTP call
each tool makes, how it authenticates, and a **risk class** for every tool.

## Honest status

Every connector is **contract-tested**, and only GitHub's read tools have been run live.
Each tool, run with its example arguments against a mock of the vendor's documented API,
is checked for the method, path, query, body and authentication it sends
(`packages/mcp-connectors/test/`). Apart from GitHub's reads (below), no tool has been run
against the real service, because that needs your account. The persona editor and
`/packs` say this next to every connector. Please report a connector that fails against the
real API: the fix is usually one line in its spec.

**GitHub reads, live (2026-12-08 to 2026-12-10):** every read tool was called against
`api.github.com` by `test/github-live.test.ts`, with the results checked against git and
against GitHub's own answers. The last run, on 2026-12-10, passed 19 of 19 with the server
started the way the daemon starts it. A bot on the real `claude` CLI answered from that
data on 2026-12-08 while its attempt to open an issue stopped at an approval card, and the
assistant on `gemma4:latest` answered GitHub questions through the chat page on
2026-12-09. Every run used the owner's `gh` OAuth token; the fine-grained token the chat
page asks for has not been tried. Records: [evidence/github-live.md](evidence/github-live.md)
for the first run, and [evidence/mvp-live-2026-12-10.md](evidence/mvp-live-2026-12-10.md#1-github-connector-every-read-tool)
for the rest.

**Not run live:**

- GitHub's write, outbound and destructive tools. Only their gating is checked, offline.
  Running them needs a test repository and the owner's go-ahead.
- Gmail, Calendar and Drive, and the Google sign-in on the chat page. There is no Google
  OAuth client on this machine, so none of them has met Google.
- Microsoft 365 and every other connector. Each needs an account.

Specific uncertainties, found while building and not yet confirmed against the vendor:

- **Todoist** uses REST v2 (`api.todoist.com/rest/v2`). Todoist has announced a unified v1
  API, and v2 may be retired.
- **Mailchimp** sends the API key as a bearer token. Mailchimp documents basic auth (any
  username plus the key), and bearer is not confirmed to work.
- **Zoom** `meeting_delete`'s "email registrants" flag maps to `schedule_for_reminder`. That
  mapping is a best reading of Zoom's docs, not a confirmed one.
- **Google Drive** asks for the full `drive` scope, so the bot can read files it did not create.
  If you only need files the bot made, `drive.file` is narrower. Change it in `GOOGLE_SCOPES`.
- **Microsoft Graph** OData parameters (`$top`, `$filter`, …) are sent percent-encoded
  (`%24top`). Graph is expected to accept that, but it has not been confirmed.

## Other connectors' writes that reach people (2026-12-10)

33 tools in the connectors the assistant doesn't use moved from `write` to `outbound`, so
each now asks in Auto, where a `write` runs unattended, as well as in Ask. All but `outlook`
`message_move` reach other people, as [the four in the next section](#what-changed-for-the-assistant-2026-12-10)
do: they see the change or are told about it. None of the 33 has met its real service.

The class belongs to the tool, not the call. An Asana task with no assignee asks, and so
does an upload to a path that holds nothing yet.

- Moving mail: `outlook` `message_move`. To Deleted Items it does what `message_delete`
  does, and that always asks.
- Money and mailing lists: `stripe` `invoice_create` (with `auto_advance` and automatic
  charging, Stripe finalizes it after about an hour and charges the card) and
  `invoice_item_create` (it rides on the customer's next invoice), and `mailchimp`
  `member_add` (Mailchimp emails the person, or puts them on the next campaign).
- New work, which reaches as far as GitHub's `issue_create`: `jira` `issue_create`, `linear`
  `issue_create`, `clickup` `task_create`, `asana` `task_create` and `trello` `card_create`.
- Handing out, moving or closing work, which tells the people who follow it: `jira`
  `issue_assign` and `issue_transition`, `linear` `issue_update`, `clickup` `task_update`,
  `asana` `task_complete`, `trello` `card_update`, `notion` `page_update` (a status or a
  person), `todoist` `task_close` and `sentry` `issue_resolve`.
- Rewriting or adding to what others read: `confluence` `page_update`, `slack`
  `message_update` and `notion` `blocks_append`.
- Changing a file or table others see, like Drive's `file_update`: `gdocs`
  `text_replace_all` and `text_append`, `gsheets` `values_update` and `values_append`,
  `gslides` `slide_add`, `airtable` `records_create` and `records_update`, and `onedrive`
  and `dropbox` `file_upload`.
- Support and the shop: `zendesk` `ticket_update` (a status change can fire triggers that
  email the requester) and `ticket_note` (the requester never sees it, but by default
  Zendesk emails it to the ticket's assignee), and `shopify` `product_update` (it changes
  the public storefront).

Left as `write`: `hubspot`'s contact and deal writes and `salesforce`'s record writes, which
reach someone only when they set an owner or the account has workflows that fire;
`notion` `page_create` and `todoist` `task_create`, which are shared only when their parent
page or project is; and the notes only teammates see, `hubspot` `note_create` and
`intercom` `conversation_note`.

## What changed for the assistant (2026-12-10)

The web chat's assistant runs on GitHub, Gmail, Calendar and Drive, and building it changed
those four. Only the GitHub reads among these changes have met the real service.

New tools, both reads:

- `github` `user_get`: the connected account's login, name and profile address. Search
  understands `@me`, but every other tool wants a real login, so "open an issue on my repo"
  needs this first.
- `gmail` `profile_get`: the mailbox's own address and its message and thread counts, so a
  reply knows which address is yours.

Risk classes raised from `write` to `outbound`, because other people see the change and a
`write` runs unattended in Auto until the conversation has read outside content:

- `github` `issue_update` (closing or assigning notifies people), `file_put` and
  `branch_create` (both visible to everyone with access, and both can start the
  repository's workflows).
- `gdrive` `file_update` (everyone the file is shared with sees the new content).

Other changes:

- `gmail` `message_labels_modify` refuses to add `TRASH` or `SPAM`, where Gmail deletes mail
  after 30 days. Moving mail to the trash is left to `message_trash`, which always asks.
- `gcalendar` `event_quick_add` always sends `sendUpdates=none`, so it never emails guests.
  Inviting people is left to `event_create`, which always asks.
- `gmail` `messages_list` says plainly that it returns ids only, and to read several
  messages in one step.
- `github` `issues_list` and `issues_search` give a 200-character excerpt of each body;
  `issue_get` and `pr_get` give the whole of one. `issue_comments` takes `per_page`.
- `gdrive` `files_search` drops the sort for a `fullText` search, which Drive refuses to
  sort.
- A number or a boolean written as a string in its exact form (`"5"`, `"true"`) is
  accepted. In 19 live transcripts of the assistant from 2026-12-09 and 2026-12-10,
  `llama3.1:8b` wrote a number that way in 125 of its 227 GitHub calls, and all 77 of those
  that reached the server failed validation. `"10abc"`, `" 7 "` and `""` are still refused.
- An expired Google sign-in says so, and says how to connect again: from the chat page or
  with `pnpm connect google`. A consent screen left in Testing expires it every 7 days.

## Using one

A connector is a **pack**, so a bot opts in the same way:

```toml
packs = ["gmail", "gcalendar", "github"]
```

You can also tick it in the control panel's persona editor, which shows which credentials
are still missing. The gate rules apply without change:

| risk | in Ask mode | in Auto mode |
|---|---|---|
| `read` | auto-approved | auto-approved |
| `write` | asks | runs, audited; asks once the conversation has read outside content |
| `outbound` (sends, posts, invites, shares, or changes what other people see) | asks | **still asks** |
| `destructive` (deletes, cancels, refunds) | asks | **still asks** |

`write` means data the account can write to, which is not always the person's own.
`gdrive` `file_create` and `folder_create` take a `parentId`, `onedrive` `folder_create` a
parent folder, and `gcalendar` `event_quick_add` a `calendarId`, and any of them can name
a folder or calendar someone else shared. So in Auto a write asks once outside content has
reached the conversation: after the bot has read an email, an issue or a page there, a
trigger (a webhook or a watched folder) has run a turn there, or a member who may not
approve or a forwarded message has written there, every write asks, with a card that says
why, until the conversation starts over (Start new chat, `/new`). An email asking for a
file in someone else's folder gets a card. The assistant stays in Ask anyway, and its
`always_ask` list makes every GitHub and Google tool that isn't a read ask, in Auto too.

Responses from services that carry other people's text (mail, chat, tickets, web pages)
are marked untrusted. After a bot reads them, its memory writes are flagged, as they are
after browsing, and in Auto every later write in that conversation asks.

Credentials come from two places, and never from the bot folder:

- the daemon's environment: `.env.local` at the repo root (0600) or your shell;
- for GitHub and Google, the chat page, which keeps them in `~/.agentda/secrets.json`
  (0600). A value saved there wins over the same variable in the environment.

A connector with a required variable missing is not attached, and the daemon says which:
`gmail needs GOOGLE_REFRESH_TOKEN, so it is not attached`. Two variables help with testing
and self-hosting: `AGENTDA_CONNECTOR_<ID>_URL` points one connector at another base URL
(for GitHub Enterprise, a self-hosted GitLab, or a mock), and `AGENTDA_OAUTH_TOKEN_URL`
overrides the token endpoint of the Google and Microsoft connectors.

### What a connector's process is handed

On an API provider or Ollama, each connector runs as its own MCP server process. The
daemon hands it the machine's settings (`PATH`, `HOME`, `TMPDIR`, locale, proxies, CA
certificates; the full list is in [packs](packs.md#what-a-packs-server-is-handed)) and the
connector's own variables: the ones in the table below, and those it reads when set. Those
are its base-URL override, for Google and Microsoft the token endpoint and a pre-minted
access token (`GOOGLE_ACCESS_TOKEN`, `MS_ACCESS_TOKEN`), and for WhatsApp
`WHATSAPP_PHONE_NUMBER_ID`. Nothing else: no provider key, no bridge token, no other
connector's credentials. In the live run of 2026-12-10, the GitHub server got exactly
`TMPDIR`, `LANG` and `GITHUB_TOKEN` besides the MCP SDK's defaults.

Node's own `fetch` ignores the proxy variables unless `NODE_USE_ENV_PROXY=1` is set. Since
2026-12-10 that one is handed over too when it is set, but a connector behind a proxy has
still not been tried. A bot on the `claude` CLI is different: the CLI starts the servers,
with its own environment. Since 2026-12-10 that is the daemon's without the names that
look like secrets and the variables Agentda reads for a service, so no other connector's
credentials either, but with Claude's own login in it. Since 2026-12-13 a value with a
password in a URL comes off too, and a package index such as `PIP_INDEX_URL` keeps its URL
with the password cut out. `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` in either case and
git's `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` keep theirs, so a connector there
still gets a proxy's password when one is set
([packs](packs.md#what-a-packs-server-is-handed)). That hasn't run against a real `claude`
yet. Codex bots get no connectors, since they get no packs.

## GitHub and Google from the chat page

The chat page connects the two services the assistant uses, in step 2 of its setup or
later from Connections. [The quickstart](quickstart.md#3-connect-your-services) walks
through both.

**GitHub** takes a fine-grained personal access token, made at
[github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new)
for the repositories the assistant should see. Give it read access to Contents and
Metadata; to let it open issues and pull requests, also Issues and Pull requests with read
and write access. The page asks GitHub whose token it is (`GET /user`) before it saves it,
as `GITHUB_TOKEN`. A token from the environment is shown, and can't be removed from the
page.

**Google** takes your own OAuth client, then a sign-in:

1. In Google Cloud Console, create a project, turn on the Gmail, Calendar and Drive APIs,
   and set up the OAuth consent screen. While the app is in Testing, add yourself as a
   test user.
2. Under Credentials, create an OAuth client ID of the type Desktop app, and download its
   JSON file.
3. Choose that file on the page, or paste what is in it. Then press "Connect Google", and
   sign in and allow access in the tab Google opens.

The sign-in asks only for what `gmail`, `gcalendar` and `gdrive` need: the `gmail.modify`,
`calendar` and `drive` scopes. It uses PKCE and a random state, comes back to `127.0.0.1`
on the daemon's machine, and waits up to 5 minutes. Only one sign-in runs at a time; a new
one drops the old. The page then checks each of the three services and shows "Works" or
why not. "Disconnect" forgets the sign-in and keeps the client; "Remove client" forgets
both. A sign-in made this way covers only those three: for Docs, Sheets and the rest, use
`pnpm connect google` below, after "Remove client" on the page.

The GitHub flow has run for real from the page on 2026-12-09 and 2026-12-10, with the
owner's `gh` OAuth token pasted in: the page showed "Connected as …" and the assistant
answered from GitHub. A fine-grained token has not been tried. The Google flow has never
run.

`http` and `rss` fetch arbitrary public URLs. They refuse private and loopback addresses,
and they check every redirect hop again after DNS resolution, so a page cannot redirect a
bot into your LAN.

## Google Workspace and Microsoft 365: `pnpm connect`

From a terminal, for every Google and Microsoft connector. Both use OAuth with **your own**
OAuth client. Agentda ships no client id and never sees a password.

**Google**

1. In Google Cloud Console, create a project. Enable the APIs you want (Gmail, Calendar,
   Drive, Docs, Sheets, Slides, Tasks, People, Forms) and configure the OAuth consent
   screen. While the app is in *Testing*, add yourself as a test user.
2. Under **Credentials → Create credentials → OAuth client ID**, choose **Desktop app**.
3. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env.local`. Alternatively, set
   `GOOGLE_OAUTH_CREDENTIALS=/path/to/client_secret.json` to point at the downloaded JSON.
4. Run `pnpm connect google`, or `pnpm connect google gmail gcalendar` to ask only for those
   scopes. Open the printed URL and approve. The redirect lands on 127.0.0.1, and the
   client and `GOOGLE_REFRESH_TOKEN` are written to `.env.local` with 0600 permissions.

While the chat page keeps a Google client or sign-in, `pnpm connect google` stops and says
so. The daemon uses what the page saved ahead of `.env.local`, so a sign-in written
there would never be used. Connect again on the page, or press "Remove client" there first.

Google expires refresh tokens after 7 days while the consent screen is in *Testing*. Publish
the app (it can stay unverified for your own use) to keep them.

**Microsoft**

1. In the Entra admin center, go to **App registrations → New registration**. Add a
   **Mobile and desktop applications** redirect URI of `http://127.0.0.1`, which is what
   the flow listens on, on a random port. Entra ignores the port for loopback addresses.
   If the portal refuses the IP form, add it in the app manifest instead. Then create a
   client secret. The Microsoft flow has not been run against a real tenant yet.
2. Put `MS_CLIENT_ID` and `MS_CLIENT_SECRET` in `.env.local`.
3. Run `pnpm connect microsoft` (or `pnpm connect microsoft outlook teams`).
   `offline_access` is always requested so that a refresh token comes back.

The flow uses PKCE and a random state, and it times out if nothing arrives. To cut every
connector off at once, revoke the app in your Google or Microsoft account.

## Token-based services

Set the variable named in the table, in `.env.local`. Where to get each token:

- **GitHub:** a fine-grained personal access token. **GitLab:** a personal access token.
- **Linear:** a personal API key. **Sentry:** an auth token. **Vercel:** an access token.
  **Figma:** a personal access token.
- **Jira, Confluence:** an Atlassian API token plus your email, and your site URL
  (`https://you.atlassian.net`) in `JIRA_BASE_URL` or `CONFLUENCE_BASE_URL`.
- **Slack:** a bot token (`xoxb-…`) for an app with the scopes you need. **Discord:** a bot
  token.
- **Twilio:** your account SID and auth token. **SendGrid:** an API key. **Zoom:** a
  server-to-server OAuth access token. **WhatsApp:** a Cloud API token.
- **Notion:** an internal integration secret. Share the pages you want it to see with the
  integration.
- **Trello:** an API key and token. **Asana, Todoist, Airtable, ClickUp, Dropbox,
  Calendly:** a personal access token.
- **HubSpot:** a private app token. **Salesforce:** an access token and your instance URL.
  **Stripe:** a restricted key is strongly recommended over the secret key. **Shopify:** an
  admin API token and your store URL. **Zendesk:** an email, an API token and your subdomain
  URL. **Intercom:** an access token. **Pipedrive:** an API token. **Mailchimp:** an API key
  and your data-centre URL (`https://us21.api.mailchimp.com/3.0`).
- **Brave Search, Tavily:** an API key. **X:** a bearer token. **Wikipedia, http, rss:**
  nothing needed.

## Every connector

Tool counts are broken down by risk: read / write / outbound / destructive.
### Google Workspace

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `gmail` | Gmail | 9 (5/2/1/1) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gcalendar` | Google Calendar | 8 (4/1/2/1) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gdrive` | Google Drive | 8 (3/2/2/1) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gdocs` | Google Docs | 4 (1/1/2/0) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gsheets` | Google Sheets | 6 (2/1/2/1) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gslides` | Google Slides | 3 (1/1/1/0) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gtasks` | Google Tasks | 5 (2/2/0/1) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gcontacts` | Google Contacts | 3 (2/1/0/0) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |
| `gforms` | Google Forms | 2 (2/0/0/0) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` |

### Microsoft 365

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `outlook` | Outlook Mail | 7 (2/1/3/1) | `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REFRESH_TOKEN` |
| `outlook-calendar` | Outlook Calendar | 7 (3/0/2/2) | `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REFRESH_TOKEN` |
| `onedrive` | OneDrive | 8 (4/1/2/1) | `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REFRESH_TOKEN` |
| `teams` | Microsoft Teams | 7 (5/0/2/0) | `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REFRESH_TOKEN` |
| `sharepoint` | SharePoint | 4 (4/0/0/0) | `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REFRESH_TOKEN` |

### Developer tools

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `github` | GitHub | 21 (13/0/7/1) | `GITHUB_TOKEN` |
| `gitlab` | GitLab | 11 (7/0/3/1) | `GITLAB_TOKEN` |
| `linear` | Linear | 8 (5/0/3/0) | `LINEAR_API_KEY` |
| `jira` | Jira | 7 (3/0/4/0) | `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_BASE_URL` |
| `confluence` | Confluence | 4 (2/0/2/0) | `CONFLUENCE_EMAIL`, `CONFLUENCE_API_TOKEN`, `CONFLUENCE_BASE_URL` |
| `sentry` | Sentry | 5 (4/0/1/0) | `SENTRY_AUTH_TOKEN` |
| `vercel` | Vercel | 4 (4/0/0/0) | `VERCEL_TOKEN` |
| `figma` | Figma | 4 (3/0/1/0) | `FIGMA_TOKEN` |

### Communication

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `slack` | Slack | 9 (6/0/3/0) | `SLACK_BOT_TOKEN` |
| `discord` | Discord | 5 (2/0/3/0) | `DISCORD_BOT_TOKEN` |
| `twilio` | Twilio | 3 (1/0/2/0) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` |
| `sendgrid` | SendGrid | 3 (2/0/1/0) | `SENDGRID_API_KEY` |
| `zoom` | Zoom | 5 (3/1/0/1) | `ZOOM_ACCESS_TOKEN` |
| `whatsapp` | WhatsApp Business | 2 (0/0/2/0) | `WHATSAPP_TOKEN`; `WHATSAPP_PHONE_NUMBER_ID` is read when set |

### Productivity and files

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `notion` | Notion | 7 (4/1/2/0) | `NOTION_TOKEN` |
| `trello` | Trello | 6 (3/0/3/0) | `TRELLO_API_KEY`, `TRELLO_TOKEN` |
| `asana` | Asana | 7 (4/0/3/0) | `ASANA_TOKEN` |
| `todoist` | Todoist | 5 (2/1/1/1) | `TODOIST_TOKEN` |
| `airtable` | Airtable | 6 (3/0/2/1) | `AIRTABLE_TOKEN` |
| `clickup` | ClickUp | 7 (5/0/2/0) | `CLICKUP_TOKEN` |
| `dropbox` | Dropbox | 7 (4/0/2/1) | `DROPBOX_TOKEN` |
| `calendly` | Calendly | 3 (3/0/0/0) | `CALENDLY_TOKEN` |

### CRM, support and commerce

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `hubspot` | HubSpot | 8 (4/4/0/0) | `HUBSPOT_TOKEN` |
| `salesforce` | Salesforce | 6 (4/2/0/0) | `SALESFORCE_ACCESS_TOKEN`, `SALESFORCE_INSTANCE_URL` |
| `stripe` | Stripe | 11 (5/1/4/1) | `STRIPE_SECRET_KEY` |
| `shopify` | Shopify | 7 (5/0/2/0) | `SHOPIFY_ACCESS_TOKEN`, `SHOPIFY_STORE_URL` |
| `zendesk` | Zendesk | 6 (3/0/3/0) | `ZENDESK_USER`, `ZENDESK_API_TOKEN`, `ZENDESK_BASE_URL` |
| `intercom` | Intercom | 5 (3/1/1/0) | `INTERCOM_TOKEN` |
| `pipedrive` | Pipedrive | 4 (3/1/0/0) | `PIPEDRIVE_API_TOKEN` |
| `mailchimp` | Mailchimp | 4 (2/0/2/0) | `MAILCHIMP_API_KEY`, `MAILCHIMP_BASE_URL` |

### Web

| id | service | tools (read/write/outbound/destructive) | needs |
|---|---|---|---|
| `brave-search` | Brave Search | 2 (2/0/0/0) | `BRAVE_API_KEY` |
| `tavily` | Tavily | 2 (2/0/0/0) | `TAVILY_API_KEY` |
| `http` | Web page fetch | 1 (1/0/0/0) | — |
| `wikipedia` | Wikipedia | 3 (3/0/0/0) | — |
| `rss` | RSS & Atom feeds | 1 (1/0/0/0) | — |
| `x` | X (Twitter) | 4 (3/0/1/0) | `X_BEARER_TOKEN` |


## Adding one

Write a `ConnectorSpec` in `packages/mcp-connectors/src/connectors/` (copy `github` in
`dev.ts`), add it to `CONNECTORS`, and give every tool a `risk` and an `example`. The
conformance test (`specs.test.ts`) then runs every example against the mock and fails on
anything malformed: a duplicate name, a missing risk, an undeclared path parameter, or a
request that doesn't match.
