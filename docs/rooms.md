# Rooms: bots that discuss in one group chat

A **room** is a group chat for bots. You post once, the bots talk it over in a single
shared transcript that every member reads before it speaks, and the lead writes the answer.
This is different from a handoff (`@scout: …`), which passes one task down a chain. In a
room the bots hear each other, push back, and build on what the others said.

## A room is a folder

```
~/.agentda/rooms/war-room/
  room.toml   # members, roles, protocol, caps
  board.md    # decisions pinned during discussions (written by the room)
```

```toml
id = "war-room"
name = "War room"
topic = "Plan and decide, with research and a second opinion"
protocol = "moderated"     # moderated | round-robin | parallel
max_turns = 10             # hard cap on bot turns per discussion
max_rounds = 2             # how many times the lead may call on members again

[[members]]
bot = "chief"
role = "lead"

[[members]]
bot = "scout"
role = "researcher"

[[members]]
bot = "critic"
role = "critic"
brief = "Optional: replaces the built-in role text with your own."
```

Copy the examples to start: `cp -r examples/rooms ~/.agentda/rooms`. Set `AGENTDA_ROOMS` to
keep them somewhere else. A room is checked when it loads: unknown bots, unknown protocols,
fewer than two members, a duplicate member or more than one lead are all rejected, and the
error says why.

## Roles

A role is extra instructions added to the bot's own prompt, **for room turns only**. The
same bot can be a researcher in one room and a critic in another, and stays itself in
direct chat.

| role | brief (abridged) |
|---|---|
| `lead` | plans, calls on members with `@bot:` lines, reviews, and writes the final answer |
| `planner` | turns the goal into ordered steps with owners and done-criteria; flags the riskiest step |
| `researcher` | looks facts up with tools rather than guessing, cites sources, says what it could not verify |
| `engineer` | designs, builds with its tools, tests, and reports exactly what changed and how it was checked |
| `critic` | stress-tests the others' claims and names the weakest point |
| `writer` | turns the discussion into clear prose for the reader the human named |
| `analyst` | computes, compares and sanity-checks figures, showing the arithmetic |
| `scribe` | pins every decision, open question and action item to the board |
| `ops` | carries out the agreed actions with its tools, never anything the room has not agreed |

`/room roles` lists them with their full text. A `brief` on a member replaces the role's
text. The lead is the member with `role = "lead"`, or the bot named by a top-level `lead = "…"`;
a lead named that way keeps its own role and also gets the lead's job.

## Protocols

- **moderated** (the default). The lead opens with a plan and calls on members with trailing
  `@bot: instruction` lines. Each called member speaks in turn. The lead then reviews and
  either calls on members again (up to `max_rounds`) or writes `DONE` and the final answer.
  Two turns are always kept back for the lead's review and conclusion, so a capped
  discussion still ends with an answer.
- **round-robin**. Every member speaks each round, in order, reading everyone before it. A
  member with nothing to add says `PASS`. The discussion ends when a whole round passes or
  the lead says `DONE`, and the lead then summarises.
- **parallel** (brainstorm). Every non-lead member answers at the same time from the same
  starting point, without seeing the others. The lead then reads every answer and writes
  the synthesis.

## The board

Any member can write a line starting `NOTE:` to pin a fact to `board.md`. The board is
shown to every member on every turn, so decisions survive even when the transcript is
trimmed. Read it with `/room board war-room` or the Board link in the control panel.

A note pinned once outside content has reached the discussion (a member read mail or a
web page, or spoke after one that did, or was already marked when it spoke) starts with
`(outside content)`. While a note marked that way is on the board, every member turn in
the room starts as if it had read it, so its writes ask in Auto too, in every later
discussion and from every chat. Read the note, and if it is fine, delete the mark from
`board.md` by hand: that is how you say you have checked it. Then start the room's
conversation over (see below): every member turn while the mark was there marked that
member's conversation in the room's chat, and it keeps asking until it starts over. Do it
in that order: while the note keeps its mark, each member's next turn in the room marks its
new conversation again. Notes
pinned before 2026-12-10 carry no mark whatever they came from, so read a board from before
then yourself.

## Safety is not relaxed in a room

Every room turn is an ordinary bot turn through the same runner, gate, budgets and audit
log. A member that tries a gated tool produces an approval card like any other, bound to
the room's chat, and a denial is reported in the transcript rather than routed around
(`apps/daemon/test/rooms.test.ts`). The transcript of other bots reaches each member fenced
as data, not as instructions. Hard caps on turns and rounds end a discussion with a visible
notice, and `/room stop` ends it after the current turn.

Fencing is not the whole answer, because the members speaking after a reader still act on
what it said. So every turn of a discussion is one task: once any member's turn has read
outside content, the writes of every member who speaks after it ask, even in Auto, with
the reason on the card. A member whose turn was marked, this way or by the board, stays
marked in the room's chat too, until it starts over: `/new` in a bridge chat, or the "new
conversation" link on the room in the control panel. Neither works while a discussion is
going on there: `/new` answers that a reply is still in progress, and the link only shows
while the room is not discussing.

A message to a room from someone paired who may not approve, or a forwarded one, marks
every member's conversation in the chat it came from before it is posted. It is turned
away while the room is discussing in another chat, since the conversations there would not
be marked. It is also turned away while the room is discussing here and another room is
discussing too, since the daemon only checks whether some discussion is going on in this
chat, not which room's it is
([teams](teams.md#what-a-member-says-counts-as-outside-content)).

## Using a room

From any chat bridge (Telegram, Slack, Discord):

```
/room                         list rooms
/room war-room <message>      start a discussion
/room join war-room           every message in this chat goes to the room
/room leave                   undo that
/room stop [id]               stop after the current turn
/room board [id]              show the board
/room roles                   the role library
```

A message sent while a discussion is running is added to it as a human interjection.
In a joined chat, a message that starts by addressing one bot (`@scout …`) still goes
to that bot alone.

In the control panel (`/advanced` on the address the daemon prints), rooms are listed under
the bots. Opening one shows the transcript with
who said what in which role, a composer that posts to the room, the board, a stop link
while it is running, and a "new conversation" link while it is not. Approval cards from
members show up inline.

REST API (control token required): `GET /api/rooms`, `POST /api/rooms` (create),
`GET /api/rooms/<id>/messages`, `GET /api/rooms/<id>/board`, `POST /api/rooms/<id>/post`,
`POST /api/rooms/<id>/stop`, `POST /api/rooms/<id>/new` (start the panel's conversation
with the room over: its members forget that chat, and what was read in it stops making
their writes ask; refused with a 400 while the room is talking, or while another turn in
its chat, or work handed on there, has not finished). The event stream sends
`room` (each new message) and `rooms` (a room started, finished or changed).

## Evidence

[`docs/evidence/room-live-transcript.md`](evidence/room-live-transcript.md) is a real
moderated discussion between three bots on the `claude` CLI (model: haiku), recorded by
`apps/daemon/test/rooms-live.test.ts` on 2026-12-08. In it the lead called on both members,
the critic ruled out options and pushed back that nothing had been checked, the researcher
pinned a note to the board, and the lead wrote the answer.
