# More than one person

Agentda starts as one person's bots. When a second person needs to use them, the question
that matters is not who can chat — it is whose tap counts as an approval.

## Roles

| Role | Can talk to the bots | Can answer approval cards | Can invite people |
|---|---|---|---|
| `owner` | yes | yes | yes |
| `approver` | yes | yes | no |
| `member` | yes | **no** | no |

The first person to pair is an owner, so nothing changes for one person. Everyone paired
before roles existed stays an owner too.

A member's tap is refused with a note only they see, and the card keeps its buttons for
someone who may answer it. A stranger's tap, in a group or channel where they can see the
card, is refused the same way. Typing "yes" at a card doesn't answer it either, or the button
would be guarded and the keyboard would not: the card stays open, and the words are taken as
an ordinary message.

## Who may run which command

| Commands | Who may run them |
|---|---|
| `/bots` `/new` `/help` `/room` | anyone paired |
| `/mode <bot> ask` `/pause` `/audit` `/routines` `/triggers` | an owner or an approver |
| `/mode <bot> auto` `/resume` `/invite` `/members` `/reload` `/record` `/stop-recording` | an owner |

Talking to the bots is for anyone paired. Looking at what they did, and stopping them, is for
anyone whose taps count. Letting people in, reloading, recording, and whatever turns Auto back
on are the owner's. Anyone else who sends one of those is told which role it takes, and nothing
runs. A command the bridge doesn't know shows the help. The check is made in the one place all
three bridges share, so it is the same on Telegram, Slack and Discord.

## Inviting someone

```
/invite approver
/invite member
/invite owner
/members
```

`/invite` on its own makes a code for a member. The role travels with the invite code, so what
someone gets is decided before they ever use it. They send that code to the bot once, from
their own account. A code works once, only on the platform where it was asked for, and only
for 24 hours. It can be used while other people are paired: that is what it is for.

Ask for an invite, and for `/members`, in a private chat with the bot. The answer goes to the
chat the command came from, where anyone who can read it could use the code first or see who
is paired, so in a group or a channel the bot says to ask in private instead.

The code the daemon prints at startup is not an invite. It pairs the first person on a
platform, and once anyone there is paired it lets nobody else in. Codes made before invites
had an expiry keep that rule too.

Someone who is not paired gets no answer to a message, whatever it says — a wrong code, a used
one, one that ran out — and the drop is logged. The one exception is a platform where nobody
is paired yet, where the bot says to send the code the daemon printed.

Pairing is per platform. Being an approver on Telegram does not make you one on Slack —
they are different account systems and the daemon has no way to know they are the same
person.

## What a member says counts as outside content

A member's message reaches the bots like anyone's, but nobody who may approve stands behind
its words. So the turn it starts runs as if outside content had reached it: its writes ask,
even in Auto, and the card says why. The conversation is marked too, so the writes after it
keep asking until a new conversation starts (`/new` in chat, Start new chat in the app).

The card goes where every card goes: to the chat the turn runs in and to the desktop app. In
a member's private chat with the bot, that is a chat where nobody's tap counts, so the card
can be answered only in the desktop app, and nobody answering it means no when the approval
timeout runs out (30 minutes unless `AGENTDA_APPROVAL_TIMEOUT_MS` says otherwise). In a group,
an owner or an approver in it can answer.

In a chat bound to a room, or with `/room <id> <message>`, the message goes to the whole room,
so every room member's conversation in that chat is marked before it is posted. A room already
discussing in another chat is not joined from this one, and while two rooms are discussing,
neither is joined this way, because the daemon cannot then tell which chat each is in. The
bot says so, and the message can be sent once the discussion has finished.

## Forwarded messages

A forwarded message is someone else's words, whoever forwards it, so it counts as outside
content even from an owner. It is never taken as a command, and never as an answer to a card.

Telegram marks a forward with `forward_origin` (servers before Bot API 7 sent `forward_date`),
Slack marks a shared message with an attachment flagged `is_msg_unfurl`, and Discord marks a
forward with a message reference of type `Forward`. Slack and Discord hand the bots only the
words the person typed themselves, not the message passed on, so there the mark errs on the
careful side.

## Where routines and triggers post

Each bot has a home chat: the private chat on a chat bridge where an owner or an approver last
talked to it. A group never becomes one, nor does a chat bound to a room, and a member talking
to a bot one to one does not move it. It is kept in the database, so it is still the home chat
after a restart. The bot's routines and triggers post there.

Until a bot has one, its routines and triggers post in its own desktop thread instead.
They post there too while no bridge on the home chat's platform is set up to speak for the
bot, and once the person it is with may no longer approve. A Slack or Discord bridge still
counts after it fails to start, so a routine's reply may then not get there. A home chat
is checked against rooms only when it is set. If that private chat is later bound to a
room with `/room join`, the routines still post there until an owner or an approver talks
to the bot in another private chat that is not bound to a room. Their own posts do not go
to the room, but a message sent in that chat goes to the whole room unless it opens with a
bot's name.

## The audit log answers "who"

Every decision a human makes is recorded with their platform and account id in the same row
as the decision, not a join away from it. Decisions no human made — an auto-approved read,
a timeout, an ungranted tool, a withdrawn card — have no name against them, because
attributing those to somebody would be a lie.

`/audit` shows it in chat to an owner or an approver, and the control panel's audit view
(`/advanced`) has a **who** column.

## What this does not do yet

- **Routing.** A card goes to the desktop app, and to the chat its turn runs in when that
  is a bridge chat. A card from a turn in the app shows only in the app. Approvers
  elsewhere don't see it, and sending a particular bot's approvals to a particular person
  is not built.
- **Per-bot roles.** A role is for the whole daemon, not per bot.
- **Removing someone.** There is no command to unpair a person or change their role.
- **Editing rights.** Roles gate the commands above and the approval cards, not editing
  personas or routines, which is desktop-only anyway: the desktop is reached with the
  daemon's own token.

None of this has been run against a real second account on a real platform — there is no
Telegram, Slack or Discord token here. The rules are tested in the one place all three bridges
share, and each bridge's wiring with made-up updates: Telegram through grammY's own dispatch,
Discord through its client's listener, and Slack through a stand-in for Bolt's app. See
[USER_REQUEST.md](../USER_REQUEST.md).
