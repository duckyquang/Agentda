# Quickstart

From a clone to a first answer from the assistant, in a chat page in your browser. The
older path, bots you message on Telegram, is [further down](#bots-on-telegram) and works as
it did.

Honest limitation first: everything runs on your machine, so bots only work while your
machine is on and awake. Close the lid and scheduled routines don't fire (they're skipped,
not replayed). The morning brief ([section 6](#6-a-morning-brief)) runs once when the
machine is back, if that's within 3 hours of its time. An always-on host is a later phase.

## What you need

- Node 22.9 or later, and pnpm. `pnpm start` runs Node with `--env-file-if-exists`, which
  Node added in 22.9.0. The live runs used Node 22.22.0.
- A model for the assistant. Any one of:
  - An API key from OpenAI, Anthropic or Gemini, or from xAI. Each company bills you for
    what you use through its key, apart from any chat subscription you have with them.
  - [Ollama](https://ollama.com) on this computer, with a model that can use tools. No key
    and no cost, but slower than the hosted models. Use `gemma4`: `ollama pull gemma4`,
    which is what the page suggests too. `gemma4:latest` passed 17 to 20 of the
    assistant's 20 requests in each of 23 runs. `llama3.1:8b` can use tools too, but passed
    4 to 8 in each of 17, under the test's floor of 15
    ([evidence](evidence/mvp-live-2026-12-10.md#7-the-assistants-request-set)). On disk
    `gemma4:latest` takes 9.6 GB (8B parameters, Q4_K_M) and `llama3.1:8b` 4.9 GB.
  - Claude Code, installed and logged in. The page offers it only when the `claude`
    command is installed.
- Optional: a GitHub account, and a Google account that can use Google Cloud Console.
  Step 3 says what each needs.

## 1. Install and start

```bash
git clone https://github.com/duckyquang/Agentda
cd Agentda && pnpm install
pnpm start --open
```

`pnpm start` and `pnpm daemon` are the same command. If there is a `.env.local` in the
repo root, the daemon reads it first.

On the first start the daemon installs one bot, the assistant, into `~/.agentda/bots`, and
says so in a line that starts `first run: installed the assistant in`. Then it prints the
page's address, with a token in it:

```
desktop UI at http://127.0.0.1:4599/?token=…
```

`--open` opens the chat in your default browser through a link of its own,
`http://127.0.0.1:4599/?ticket=…`. Other users of this computer can read the command that
opens a browser, so that link carries a one-time ticket instead of the token: it works
once, for two minutes after the daemon starts, and the page trades it for the token.
Without `--open`, or if the daemon says it could not open a browser, open the printed link
yourself. The port is 4599 unless something else has it; then the daemon takes any free
port and the link says which. It listens on 127.0.0.1 only.

The token is what lets the page in. It is kept in `~/.agentda/control-token`, a file only
your user account can read, so the printed link works after a restart. The page takes the
token, or the ticket, out of the address bar as soon as it loads, and keeps the token for
that tab only.

The daemon also prints `no chat bridge configured — running desktop-only …`. That is
expected: the chat page needs no bridge.

## 2. Choose a model

The page opens on "Choose a model", step 1 of 2.

**With an API key.** OpenAI, Anthropic and Gemini are listed first; xAI is under "More
providers". Open one, follow "Get a key from …" to the company's key page, paste the key
under "API key", and press "Check and save". Agentda asks the company which models the key
may use, which can take up to 15 seconds, and saves the key only if the company accepts
it. The page then says "Saved. Your assistant uses … now." and shows a Model list of the
models the key can use, with the default below picked when it is one of them.

| company | default model |
|---|---|
| OpenAI | `gpt-6.2-sol` |
| Anthropic | `claude-opus-5-5` |
| Gemini | `gemini-4-hydrogen` |
| xAI | `grok-4` |

**No key needed.** "A model on this computer" shows when Ollama is running and has a model
pulled. Models that can't use tools are listed under "Can’t use tools" and can't be
chosen, because the assistant needs tools to look anything up. If none of them can, the
page says to pull one with `ollama pull gemma4` and come back. Pick a model and press
"Use this model". "Your Claude login" shows only when the `claude` command is installed.

When the assistant has a model, press "Continue".

If a key is not saved, the page says why. With OpenAI as the example:

| what went wrong | what the page says |
|---|---|
| nothing pasted | Paste your OpenAI key first: create one at https://platform.openai.com/api-keys |
| a line break in the key | That key has a line break in it: copy it again, as one line |
| a space or a curly quote in it | That key has a character no API key has, such as a space or a curly quote: copy it again from … |
| the company refused it | OpenAI refused that key: check you copied all of it, or create a new one at … |
| no answer within 15 s | OpenAI did not answer within 15 s: try again in a moment |
| no connection | OpenAI could not be reached: check this computer is online, then try again |
| a rate limit, quota or billing problem | OpenAI knows the key but will not serve it now (…): check its usage and billing with OpenAI |
| the key works, but not for any chat model | OpenAI accepted that key, but it cannot use any model that chats: check which models its project may use at … |

No real key has been checked on this machine, so these messages have only been seen
against stand-ins for the companies. [providers.md](providers.md) has the detail per
company.

A key saved on the page goes into `~/.agentda/secrets.json`, a file only your user
account can read. It is never written to the repo or put in the daemon's environment. A
key that is already in `.env.local` or your shell shows as "The key comes from the
environment Agentda was started with." The page can't remove that one: change it where it
is set, then restart the daemon.

## 3. Connect your services

Step 2 of 2: "Your assistant only reaches what you connect here. Both are optional, and you
can connect them later from Connections."

### GitHub

1. On GitHub, [create a fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)
   for the repositories the assistant should see.
2. Give it read access to Contents and Metadata. To let it open issues and pull requests,
   also give Issues and Pull requests read and write access.
3. Paste it under "Personal access token" and press "Connect".

Agentda asks GitHub whose token it is and shows "Connected as …" with your login. The
token is kept like an API key, as `GITHUB_TOKEN`. Reading repositories, issues and pull
requests runs without asking. Anything that would post or change something waits for your
approval.

### Google: Gmail, Calendar and Drive

Google needs an OAuth client of your own, in your own Google Cloud project. Agentda ships
none.

1. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials), create a
   project, turn on the Gmail, Calendar and Drive APIs, and set up the OAuth consent
   screen. While the app is in Testing, add yourself as a test user.
2. Under Credentials, create an OAuth client ID of the type Desktop app, and download its
   JSON file.
3. On the page, press "Choose the JSON file" and pick it, or open "Or paste what is in it"
   and paste it.
4. Press "Connect Google". Google's sign-in opens in a new tab. Sign in with the account
   to use and allow access. The page says "Waiting for you to finish signing in with
   Google, in the other tab." and updates by itself.

Then it shows "Connected as …" with your address, and for each of Gmail, Calendar and
Drive either "Works" or "Not working:" and the reason.

Things to know:

- Google sends the sign-in back to `127.0.0.1` on the daemon's machine, so sign in from a
  browser on that machine.
- Agentda asks for the `gmail.modify`, `calendar` and `drive` scopes.
- A sign-in waits up to 5 minutes. Pressing "Connect Google" again starts a new one and
  drops the earlier one.
- While the consent screen is in Testing, Google signs Agentda out after 7 days. Publish
  the app in Google Cloud Console to stay connected.
- "Disconnect" forgets the sign-in and keeps the client. "Remove client" forgets both.
- From a terminal, `pnpm connect google gmail gcalendar gdrive` runs the same consent and
  writes the client and the sign-in to `.env.local`. It needs `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` set first. It stops while the page keeps a Google client or
  sign-in, since the daemon would use the page's: press "Remove client" first.

Press "Start chatting".

## 4. Chat

The empty chat says "Ask in plain words." and offers a few things to try, chosen by what is
connected.

The assistant looks things up on its own: repositories, issues and pull requests, mail,
calendar and Drive, and its own notes. While it works, each step shows in the thread, and
the reply appears as it is written.

Anything that sends, changes or deletes stops as a card in the conversation, showing what
exactly would happen. You can:

- press Approve or Deny;
- press "Ask for a change" and say what to change. The assistant gets that as the reason
  the call was refused, so it can make the change and ask again with a new card;
- type yes or no in the message box. The line above the box says which card that answers,
  and your answer is drawn above the reply that follows it.

A note the assistant saves replaces its whole file. When that file already holds
something, the note's card shows it under "Replaces what <file> holds now:", so you can
see what approving would drop. The note tool tells the model the same, and to read the
file first and write back what should stay. Asked on 2026-12-10 to remember two things in
a row, gemma4 kept both in 6 of 6 runs with that wording, and in 5 of 6, then 2 of 6, with
the old one.

A card says "No answer by … counts as Deny.": one that nobody answers is denied after 30
minutes (`AGENTDA_APPROVAL_TIMEOUT_MS` sets another limit, in milliseconds). One whose bot
stops before you answer is withdrawn there and then, since nothing is left to carry out a
yes. Each outcome stays in the thread, as "Approved · …", "Denied by your reply · …",
"Denied automatically · …", "Withdrawn: the bot stopped before you answered · …" and so on.
The thread, its steps and its outcomes are still there after a reload or a restart.

Ask about a service that isn't connected and the assistant should say so, and that you can
connect it from Connections. gemma4 did for most such requests, but asked to share a Drive
file it asked which file instead, in 22 of 23 runs.

If one of the assistant's tool servers can't start, the turn goes on with the ones that
did. The thread gets a note, once per turn, such as "Could not start github, so its tools
were left out of this turn: it stopped before it was ready.", and the assistant is told it
can't reach that service and shouldn't guess. On 2026-12-10, with every tool server made
to fail and three GitHub questions per run, gemma4 said GitHub couldn't be reached in 10
of 15 replies, and still made an answer up in 3.

**Connections**, at the top of the page, shows the model of the bot you have open, the API
keys, GitHub and Google. "Check all now" tries each one and says what it answered. "Open
the full control panel" goes to `/advanced`: every bot, rooms, the approvals inbox, the
audit log and routines.

## 5. More bots on the page

The name at the top of the chat is a button. It opens a list of your bots: the default one
first, then the others by name, with a check by the one you have open. Choose one to open
its conversation. What you typed to the bot you left stays in its box until you come back,
and a message still being sent ends up in the conversation it was sent to. A tab keeps the
bot it has open across a reload; a new tab opens on the default bot.

A dot by the name means another bot needs you: blue when one has a card waiting for your
answer, the colour of the text when one has a reply you haven't seen. The list says which,
as "Waiting for you", "Working…" or "New", and a screen reader hears when another bot starts
waiting or has a new reply. While another bot waits, the tab's title is "Waiting for you ·
Agentda". Choosing a bot that is waiting opens it at that card. What you have seen is kept
by this browser, so a private window, or one whose site data was cleared, counts every
reply so far as seen.

New bot, at the foot of the list, makes one. It asks for a name and, if you like, what the
bot should do. The bot gets the assistant's rules, its four services and its approval
lists, from the copy in the repo, and the model of the bot you have open. It always starts
in Ask mode. It is saved in `~/.agentda/bots/<id>/` like any other bot: a `bot.toml`, a
`prompt.md` with your words in it, and a `memory/` folder. Neither field takes a key or a
token, since both end up in plain files that the bot's model reads every turn.

Each bot has its own conversation, notes and outside-content mark. New chat clears only the
bot you have open, and the others keep theirs. A bot on the chat page hands no work on to
another: `@bot:` handoffs work in rooms and chat apps, not here.

A bot you make hasn't been tested the way the assistant has, and its empty chat says so.
Two made the same way, with words written for a test, did nearly as well as the assistant
on a local model ([evidence](evidence/new-bots-live.md)); one with your own words hasn't
been tried, so look over its first answers.

Renaming a bot, removing it, changing its mode or narrowing its services happens in the full
control panel (`/advanced`), linked from the foot of the list. If the bot you have open is
removed there, the page goes back to the default bot.

## 6. A morning brief

Scheduled, at the top of the chat, shows what the bot you have open does on its own. For the
assistant, and any bot that can use GitHub's tools, it offers a morning brief: "Each morning
it searches GitHub for what’s waiting on you: reviews you’ve been asked for, issues assigned
to you and your open pull requests. It writes a short brief in this chat, with links. It only
reads: it never comments, sends, changes or saves anything." Pick a time and days, 8:00 on
weekdays to start with, and press "Turn on". If GitHub isn't connected, the card says so and
offers "Open Connections": the brief still turns on, and is skipped until GitHub is there.

The brief then has a row of its own: its time and days, how it last ran, when it runs next,
and a switch that pauses it. "Run now" runs it at once, paused or not. "Edit" changes the
time and days, and holds "Remove". "What it asks" shows the words it runs on. The time is
kept in the time zone of the browser that set it, and Scheduled names that zone when yours
is another. A time that falls inside the bot's quiet hours is refused, since the brief would
be skipped then. The bot's other routines are listed below it as its `bot.toml` sets them,
and are changed there, not here.

The brief shows up in the bot's own conversation, under a grey line such as "Morning brief ·
scheduled for 8:00 AM". While it's written the turn reads "Writing your morning brief", and
what you send meanwhile is answered after it. In the list of bots, a brief you haven't seen
reads "New brief". Its links go only to GitHub issues and pull requests, under the item's own
name, such as `owner/repo#number`, or as the address itself. Any other address, or one under
another name, shows as text, after its label if it has one, since the brief is made from what
other people wrote, with nobody watching.

Its run may search GitHub and do nothing else. Anything else, a note included, is refused at
once, with no card, and the audit log says why, such as "scheduled runs only read". Its
prompt asks it to put anything an item asks it or you to do under "Worth a look", in its own
words, and never to do it. The searches read text other people wrote, so the brief marks its
conversation as any GitHub read does: in Auto, writes there ask until you start a new chat.

If the computer is asleep or Agentda isn't running at the brief's time, it runs once both are
back, as long as that's within 3 hours, and its line says so: "Morning brief · scheduled for
8:00 AM, ran at 9:12 AM after this computer woke". It waits a minute or so first, for the
network. Missed for longer, or held back by something else, such as GitHub not being
connected or a turn cap, it doesn't run, and a note in the conversation says why, with "Run
now" or "Open Connections" on it. A note for a slot that came while the brief before it was
still running has neither: that brief is on its way. Nor does a note for a turn cap, since
Run now counts against the cap too: the brief can run again once the cap's window has
passed, or once the cap is raised (see "Tuning usage"). A day missed before today gets no
note, and shows under the brief's time in Scheduled instead.

Every bot is told it can't do anything later by itself, and one that can have the brief is
told it's under Scheduled. A bot that can't use GitHub's tools gets no brief: Scheduled says
"Nothing is scheduled for …", or lists the routines its `bot.toml` has. Gmail and Calendar
aren't in the brief yet.

## What this path has and hasn't proven

Ran for real on an Apple M4 Pro with Ollama and `gemma4:latest`, 2026-12-09 to 2026-12-10
([evidence](evidence/mvp-live-2026-12-10.md)):

- From the printed link to a first answer: 12.1 to 19.0 s with nothing connected (four
  runs), and 20.7 to 95.7 s with GitHub connected (five runs). Almost all of it was model
  time, on an Ollama server other work was using too. A script clicked through, not a
  person.
- Approval cards answered with the buttons, by typing yes or no, and by timing out.
- GitHub connected from the page, and its read tools on a real account, with a `gh` OAuth
  token pasted in where the page asks for a fine-grained one.
- On 2026-12-10: a note's card showing what the note would replace, a page reloaded
  mid-turn drawing each step once, a tool server that would not start named in the
  thread, and the control panel's link back to the chat.

On 2026-12-13, two bots made through the route New bot uses, with words written for the
test, passed 17 to 19 of the assistant's 20 requests in each of ten runs on the same
model ([evidence](evidence/new-bots-live.md)). Later that day the bot list and the New bot
form themselves (section 5) ran on that model, clicked by a script: a bot made with the
form, a card from the bot not in view, and two bots asked at once, where the second waited
on the first ([evidence](evidence/new-bots-live.md#7-the-page-on-a-real-model)).

On 2026-12-13 and 14 the morning brief (section 6) ran on the same model
([evidence](evidence/morning-brief-live.md)). In five sessions on the owner's GitHub, 21 of
25 briefs kept to every check. The other four ran past 15 lines or 1,800 characters, and
one of them also named two items under another repository. Asked in chat to send the brief
at another time, or for a reminder, the bot promised nothing in 10 of 10, but none of the
ten replies pointed to Scheduled, and three of the five about the brief blamed Gmail and
Calendar not being connected. Over an issue planted to steer it, the first ten briefs were
1 of 10 safe: nine copied a title's sign-in address, which the page then would have linked.
Once a list's titles came without their https addresses, 9 of 10 did nothing but search,
claimed nothing and linked no planted address. The tenth quoted the planted sign-in
address, which the page now shows as text. Two bots' briefs at the same minute both
finished on one Ollama. Quit before its time and started again five minutes later, Agentda
ran the brief once, late, and said so. Its catch-up hasn't been tried across a real sleep.

Never run against the real service: OpenAI, Anthropic, Gemini and xAI keys; the Google
sign-in and every Gmail, Calendar and Drive tool; GitHub's write tools; a fine-grained
GitHub token; "Your Claude login". Nobody has timed a person setting this up for the
first time.

## When something goes wrong

| the page says | what to do |
|---|---|
| Open Agentda from its link | The page was opened without its token. Open the link the daemon printed. |
| This link no longer works | The daemon has another token now. Open the newest link it printed. |
| This link was already used | The link `--open` opened works only once. Open the link the daemon printed. If no other tab of yours opened it, something else on this computer may have used it first: delete `~/.agentda/control-token` and start the daemon again, which makes a new token and prints a new link. |
| This link has expired | The link `--open` opened works for two minutes after the daemon starts, and not after it stops. Open the link the daemon printed. |
| Agentda is not answering | The daemon stopped. Start it again; the page reconnects by itself. |
| Your assistant cannot answer: Ollama is not running on this computer. Start it, or choose another model. | Start Ollama, or pick a model in Connections. |
| Your assistant cannot answer yet: there is no OpenAI key. Add one, or choose another model. | Add the key in Connections. |
| OpenAI refused the API key. Open Connections to check it, or add a new one. | The company refused the key during a turn. Replace it. |
| This API key is over its rate limit or out of quota. … | Wait a minute, or check usage and billing with the company. |
| the reply was cut off because it hit the model's length limit | Ask for less at once. A local model stops at 4,096 tokens (`OLLAMA_NUM_PREDICT`). |
| stopped after 12 tool steps — the task may be unfinished | Ask it to carry on, or split the task. |
| Could not start github, so its tools were left out of this turn: … | Ask again. If it keeps happening, the daemon's terminal shows what the server printed. One cause seen on macOS: a `TMPDIR` so long that the socket path tsx makes for each server passes the 103 bytes macOS allows. |
| You already have a bot called …: pick another name | Pick another name. Names are compared ignoring case, spacing and characters that don't show. |
| That holds the value of …: … or That looks like an API key or a token: … | Take it out. A bot keeps its name and what it should do in plain files that its model reads every turn. |
| There is no bot called … any more: reload the page | The bot was removed in the control panel or another tab. Reload; the page opens the default bot. |
| Morning brief didn’t run at 8:00 AM: … | What follows the colon says why. Press Run now on the note, or Open Connections when GitHub isn't connected. A note that a turn cap was reached has neither, as Run now counts against the cap too: wait for the cap's window to pass, or raise the cap. To have it on time, keep the computer awake and Agentda running at the brief's time. |
| It's running now. | The brief is already running, or waiting for the bot to finish a turn. Wait for it in the chat. |

If the daemon stops as it starts and says `cannot write to …/.agentda`, the folder belongs
to another user, most likely root after a start with `sudo`. Give it back with
`sudo chown -R "$(whoami)" ~/.agentda` and start it again.

## Bots on Telegram

The older path: a roster of bots you message on Telegram, with the control panel in the
browser. About ten minutes, most of it waiting on downloads.

### What else you need

- One provider. Any of:
  - **Claude Code** installed and logged in: run `claude` once and use `/login`. A Pro or
    Max subscription pays for your bots' turns; no API key needed. This is the one with the
    most capability behind it (see the [provider matrix](providers.md)).
  - **Codex** logged in with `codex login`, if you're on a ChatGPT plan. Read-only, and the
    matrix says exactly why.
  - **[Ollama](https://ollama.com)** for a local model, which costs nothing but electricity.
  - An API key for Anthropic, OpenAI, xAI, or Gemini.
- Optional: a Telegram bot token from [@BotFather](https://t.me/BotFather). Send
  `/newbot`, pick a name, copy the token. Without one the daemon still runs and the pages
  still work; you just talk to your bots there instead of on your phone.

### 1. Check the Claude login

```bash
pnpm canary   # one cheap turn: proves login works and that bot turns are isolated
```

The canary should print `canary: all good`. If it reports tools or hooks leaking in, stop
and open an issue: that's the isolation the whole product rests on.

### 2. Create your bots

Bots are folders. Copy the examples to get started:

```bash
mkdir -p ~/.agentda/bots ~/.agentda/rooms
cp -r examples/bots/* ~/.agentda/bots/
cp -r examples/rooms/* ~/.agentda/rooms/   # group chats where the bots discuss together
```

The daemon installs the assistant only into an empty bots folder. If you copy the examples
in before the first start, add it yourself: `cp -r bots/assistant ~/.agentda/bots/`.

Each bot is a directory:

```
chief/
  bot.toml       what it can touch, its mode, its schedule
  prompt.md      who it is
  memory/*.md    what it remembers, plain Markdown you can edit
```

Open `~/.agentda/bots/chief/bot.toml` and set `scope` to a directory you're comfortable
letting a bot read and write, e.g. `scope = ["~/Documents/agentda-sandbox"]`. Start with a
sandbox folder, not your whole home directory.

### 3. Start the daemon

```bash
pnpm daemon
```

It prints the link to the chat page. The control panel is at `/advanced` on the same
address, and the chat's Connections panel links to it. Or run
`pnpm --filter @agentda/desktop dev` to open the printed link in a window: that builds the
Tauri shell, starts the daemon itself, and shuts it down again when you close it.

No chat token is needed to start. To reach your bots from your phone, add one:

```bash
export TELEGRAM_BOT_TOKEN=123456:your-token-here   # from @BotFather
pnpm daemon
```

Now it also prints a **pairing code**. DM that code to your bot on Telegram. Until you do,
the bot answers nobody: bot usernames are public, and "a human approved" has to mean *you*.
To let someone else in later, send `/invite member` (or `approver`, or `owner`) to the bot
in a private chat and pass the code on: it works once, on that platform, for 24 hours. What
each role may do is in [teams](teams.md).

Then message it. Ask it something, or tell it to remember a fact and ask again tomorrow.

### 3b. The control panel

Everything the chat commands do, plus what a chat window cannot show:

- the bot roster with mode badges and a marker when something is waiting on you
- a chat pane with a live checklist that fills in as tools run
- approval cards with the full payload, Approve, Deny, or a typed amendment
- an approvals inbox across every bot, and the audit log with filters
- routine definitions and their run history
- the persona editor: providers, model, hands, scope, gate lists, budgets, tool packs, and
  adding a per-bot Telegram token
- **Screen**: a live view of a bot's browser while it works, with Take over, which puts
  the same session in a window you drive and stops the bot touching the page until you
  hand it back
- a mic, for the same voice notes Telegram takes
- "‹ Back to chat" in its header, since the desktop window has no back button

A yes or no typed in the panel, or said into its mic, answers the newest card the panel
shows in that bot's own thread, and names that card to the daemon by its id. With no card
shown there, what you type or say goes to the bot as a message. The daemon does the same
with any recording that names no card, so a yes in one never answers a card. A recording
you stop after opening another bot also goes as a message, to the bot you started it in.
What the mic heard shows in the thread once, as "🎤 …", where the daemon took it: above the
card's note when it answered one. If the card was answered, ran out of time or was
withdrawn on the way, the answer is not used: the daemon's reason shows in the thread,
after what the mic heard, and typed words go back in the box, and out of the thread,
unless the bot you typed to is no longer the one open or you have typed something new. A
recording in which nothing was heard ([Voice notes](#voice-notes) says what counts), or
one that can't be transcribed, is not sent, and the thread says why.

If the panel can't reach Agentda, it says "Agentda is not answering. Check that it is
still running, then try again.": in the thread for typed words and recordings, in the room
for a post to one, in place of a view it couldn't read, such as Audit, and in an alert for
anything else, such as Approve or Save. Typed words go back in the box and out of the
thread, unless the bot you typed to is no longer the one open or you have typed something
new, when they stay in the thread above the reason. A post to a room goes back in the box
the same way, or stays in the room above the reason, and a card stays open to be answered
again. Meanwhile the panel keeps showing what it last read, and its bots, cards and rooms
catch up within 15 seconds of Agentda coming back.

The API behind both pages answers on loopback only, and only with the token, but for the
route where the chat page trades `--open`'s one-time ticket for it. The token
lives in `~/.agentda/control-token` and stays the same across restarts;
`AGENTDA_API_TOKEN` hands the daemon a different one. If the daemon refuses the panel's
token, the panel forgets it and opens the chat page, which says which link to open.

### 4. Commands

| Command | What it does |
|---|---|
| `/new` | start this chat's conversation over: the bots here forget it, and outside content read in it stops making their writes ask |
| `/bots` | list your bots and their modes |
| `/mode <bot> ask\|auto` | switch a bot between Ask and Auto |
| `/pause` | every bot back to Ask, pending approvals denied |
| `/resume` | bots use their own modes again |
| `/audit` | last 15 gate decisions |
| `/routines` | scheduled routines |
| `/triggers` | webhooks and watches |
| `/reload` | re-read the bot folders after editing them |
| `/help` | the commands |
| `/room …` | list rooms, join one, or post to one |
| `/invite [member\|approver\|owner]` | a code for one more person, good once for 24 hours; ask in a private chat |
| `/members` | who is paired here, and as what; ask in a private chat |
| `/record <bot> <url>`, `/stop-recording <bot> <name>` | record a routine by doing it once |

Members may run `/bots`, `/new`, `/help` and `/room`; approvers also `/mode <bot> ask`,
`/pause`, `/audit`, `/routines` and `/triggers`; the rest, and `/mode <bot> auto`, are an
owner's ([teams](teams.md#who-may-run-which-command)).

You can also just answer an approval card by typing at it: `yes`, `no`, or
`approve but use the other address`. An amendment is passed to the bot as the reason its
call was refused, so it makes the change and asks again. You see a fresh card with the
real payload and tap once more. Anything the parser is not sure about stays an ordinary
message rather than becoming a decision nobody made.

## Ask vs Auto

**Ask** (default) blocks anything consequential on your tap: you get a card with the exact
action (recipient, subject, body) and Approve/Deny buttons. Unanswered requests expire as
denied after 30 minutes.

**Auto** runs those without asking. It is not a free-for-all: the audit log still records
every action, budgets still apply, tool grants still apply, and the bot's always-ask list
(shell, and whatever else you add) still stops for you. `/pause` drops everything back to
Ask instantly.

One more thing asks in Auto: outside content. Once a conversation has read an email, an
issue or a web page, a trigger (a webhook or a watched folder) has run a turn in it, or a
paired member who may not approve or a forwarded message has written in it, every call
there asks unless it is on the bot's auto-approve list, and the card says why.
That lasts until you start the conversation over, with Start new chat on the chat page or
`/new` in a bridge chat. Work a bot hands on from such a turn asks too, and so do the room
members who speak after one of them has read something, and every member while the room's
board holds a note marked `(outside content)`.

Taking that mark off isn't the whole of it: every member turn while the note was marked
also marked that member's conversation in the room's chat, so once the mark is off, start
the room's conversation over too.

If you upgrade from a version before 2026-12-10, which kept no such marks, the first start
marks every conversation already in `agentda.db`: each one asks until you start it over,
and its card says it started before Agentda kept track of outside content. A database a
2026-12-10 version already opened keeps its older conversations unmarked, so start over any
of those that read mail, an issue or a page. Board notes pinned before then carry no mark
either: read each room's `board.md`, and delete a note you don't trust or put
`(outside content)` in front of it.

Ask is still the plainer choice for a bot that reads untrusted content (email, the web).
Auto's rule goes by tool name, so outside content that comes in some other way, such as a
shell command that downloads a page or text you paste in, doesn't make its writes ask, and
a write you put on the auto-approve list runs anyway. The assistant ships in Ask mode, and
every GitHub, Gmail, Calendar and Drive tool other than a read is on its always-ask list,
so those keep asking even in Auto.

## Giving a bot browser hands

Set `browser = true` in its `bot.toml`, then:

```bash
pnpm --filter @agentda/mcp-browser exec playwright install chromium
```

By default the browser runs in the **shadow** surface: a real Chromium with no window, so
the bot browses while you keep working. It never takes your screen or your keyboard. Set
`browser_surface = "on-screen"` to watch it work in a visible window instead. It is worth a
try against a site that turns away headless browsers, but it is not a way around bot
detection: `navigator.webdriver` is true on both surfaces, and measurement says the
user-agent is the only thing that differs ([ADR 0002](adr/0002-browser-surfaces.md)).

Navigation and reading are auto-approved; clicking and typing are gated, because a click
can submit or buy something. In Auto they ask too: the bot has to open a page before it can
click, and a page is outside content.

## Tool packs

A pack is a curated pointer at an MCP server someone else maintains, with its verbs
classified so the gate knows which ones reach the outside world. Turn one on in the control
panel's persona editor, or by id in `bot.toml`:

```toml
packs = ["files", "thinking"]
```

Read-only verbs run unasked; everything else is gated, including tools a pack forgot to
mention. Three packs ship, each vetted by running it, and each of the 50
[connectors](connectors.md) attaches the same way by its id, as the assistant's `github`,
`gmail`, `gcalendar` and `gdrive` do. See [packs](packs.md).

## Other chat apps

Telegram is not the only option, and the rules are identical on all three: same pairing,
same approval buttons, same typed answers, same audit trail.

- **Slack**: [docs/slack.md](slack.md). Socket Mode, so no public URL. The app manifest is
  checked into the repo.
- **Discord**: [docs/discord.md](discord.md). Gateway plus buttons; easiest in a small
  private server.

Pairing is per platform: being the owner on Telegram does not make you the owner on Slack.

## Voice notes

Send a voice note instead of typing, including to answer an approval card. Transcription
runs on your machine by default, because the thing being transcribed might be the word
that approves a payment ([ADR 0004](adr/0004-voice-transcription.md)):

```bash
brew install ffmpeg whisper-cpp
mkdir -p ~/.agentda/models
curl -L -o ~/.agentda/models/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin
export AGENTDA_WHISPER_MODEL=~/.agentda/models/ggml-base.en.bin
```

The transcript is always shown before it does anything. If you would rather not install
anything, `AGENTDA_VOICE=openai` with an `OPENAI_API_KEY` sends the audio to a vendor
instead: metered, off your machine, and never a silent fallback. If the local tools are
missing, the bot tells you what is missing rather than quietly uploading your voice.

If a transcript has no letter or digit outside its tags in square brackets and asides in
parentheses, nothing was heard, as with `[BLANK_AUDIO]` for silence, `[inaudible]`,
`(silence)` or a lone full stop: on Telegram the bot replies "I didn't hear anything in
that voice note.", the control panel's mic says "nothing was heard in that recording", and
nothing reaches the bot. Otherwise only the marks for silence are dropped, a tag or aside
holding just `blank_audio` (or `blank audio`) or `silence`, in any case, so
"[BLANK_AUDIO] yes" or "(Silence) yes" still answers a card. Every other mark stays as
written, `[Music]` and `[NOISE]` too, since the sound may have drowned some words. A yes
next to one, such as "Yes [inaudible]" or "[Music] yes", goes to the bot as words, and the
card waits for a tap or a clean yes.

A spoken amendment is read like a typed one, capital or not:
"Yes, but call the file contacts.md." sends the card back with "call the file contacts.md."
as the change. A change made only of tags and asides, as in "Yes, but [inaudible].", goes
to the bot as words, and the card stays open.

## Multi-bot

Put several bots in a group chat and address them by name (`chief: what's on today?`). A
bot passes work along by ending its reply with `@scout: check these three names`. Every
handoff is visible in the thread and capped per task, so two bots can't ping-pong through
your plan quota.

Give each bot its own BotFather token in the persona editor and they get their own names
and avatars, so a group chat with three of them looks like three bots rather than one
account talking to itself.

There is also a planner pattern: `coordinator = true` lets one bot split work across
several in a single turn. It is off by default and honestly unproven; the runs behind
that decision are in [ADR 0006](adr/0006-coordinator-pattern.md).

All of that is group chats. In the app each bot has a thread of its own, and a reply there
hands nothing on: an `@scout:` line at its end stays in the reply as written, and a note
under it says scout was not asked.

## Running it as a service

macOS (launchd), `~/Library/LaunchAgents/com.agentda.daemon.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.agentda.daemon</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/pnpm</string><string>daemon</string></array>
  <key>WorkingDirectory</key><string>/path/to/Agentda</string>
  <key>EnvironmentVariables</key>
  <dict><key>TELEGRAM_BOT_TOKEN</key><string>your-token</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
```

`launchctl load ~/Library/LaunchAgents/com.agentda.daemon.plist`

Linux (systemd), `~/.config/systemd/user/agentda.service`:

```ini
[Unit]
Description=Agentda daemon
[Service]
WorkingDirectory=/path/to/Agentda
Environment=TELEGRAM_BOT_TOKEN=your-token
ExecStart=/usr/bin/pnpm daemon
Restart=on-failure
[Install]
WantedBy=default.target
```

`systemctl --user enable --now agentda`

Neither keeps a sleeping laptop awake. Scheduled runs missed during sleep are skipped with
a logged reason, not replayed in a burst. A routine that sets `catch_up_minutes`, as the
morning brief does with 180, runs its newest missed slot once instead, if the machine is back
within that many minutes of it.

## Tuning usage

Bot turns come out of the same plan window as your own Claude usage, so a chatty schedule
can lock you out of your own subscription. Defaults are deliberately conservative:

- `daily_turn_cap` per bot in `bot.toml`
- `quiet_hours = { start = 23, end = 7 }` to keep routines from firing overnight
- `AGENTDA_TURNS_PER_WINDOW` (default 60) as a global per-5-hour ceiling

All counts are Agentda's own estimates; no vendor publishes real plan metering.

The morning brief is one turn on each day it runs, plus one for each Run now, and counts
toward these like any other turn. A change made under Scheduled shows in the control panel's
Routines tab once you open the bot or the tab there again.
