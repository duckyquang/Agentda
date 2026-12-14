import type { ApprovalQueue, ApprovalRequest } from './approvals'
import { OUTSIDE } from './gate'
import type { Owners, Role } from './owners'
import type { Persona } from './persona'

// What every chat platform has to give us, and nothing more. Telegram, Slack
// and Discord disagree about almost everything except this: you can post a
// message, edit one, post something with two buttons on it, and be told when a
// button was pressed.
export interface OutboundRef {
  chat: string
  messageId: string
}

export interface BridgeTransport {
  platform: string
  // How long a card's payload may be, note included: what the platform's card
  // leaves room for. 3000 when unset.
  cardLimit?: number
  send(chat: string, text: string): Promise<OutboundRef | undefined>
  edit(ref: OutboundRef, text: string): Promise<void>
  // The approve/deny buttons are the platform's own widget, so it renders them.
  askApproval(chat: string, req: ApprovalRequest, body: string): Promise<OutboundRef | undefined>
  closeCard(ref: OutboundRef, outcome: string): Promise<void>
}

// Who sent a message or a command, on which platform: /invite mints a code for
// the platform it was asked on. outside is set when what they sent counts as
// outside content (OUTSIDE.member, OUTSIDE.forwarded): it is the reason a turn
// it reaches asks for its writes, Auto or not.
export interface Sender {
  platform: string
  id: string
  role: Role
  outside?: string
}

export interface BridgeHost {
  owners: Owners
  queue: ApprovalQueue
  personas: () => Persona[]
  onMessage: (persona: Persona, chat: string, text: string, reply: (s: string) => Promise<void>, from: Sender) => Promise<void>
  onCommand: (cmd: string, args: string, chat: string, reply: (s: string) => Promise<void>, from: Sender) => Promise<void>
  logDropped: (userId: string, why: string) => void
  // Set when this bridge speaks for exactly one persona (its own bot token, its
  // own Slack app): then a message never has to name anyone.
  bound?: () => Persona | undefined
  // Whether the chat is bound to a room, so it talks to the room rather than
  // to one bot.
  inRoom?: (chat: string) => boolean
}

// The payload in full, because the human has to see the concrete action at the
// moment of decision — not a summary of it.
//
// When it does not fit, say so. A payload silently cut at the platform's limit
// means the human approved a prefix, and which prefix they saw is chosen by
// whoever wrote the content. The note fits inside the limit, sized for the
// longest count it could show: a platform that cut the card again would cut
// the note off first. A limit with no room even for the note shows none of the
// payload, rather than nearly all of it.
export function cardBody(req: ApprovalRequest, limit = 3000): string {
  const full = JSON.stringify(req.input ?? {}, null, 2)
  if (full.length <= limit) return full
  const note = (n: number) => `\n\n… cut short here: ${n} more characters. Open the desktop app to read the whole thing before approving.`
  const cut = full.slice(0, Math.max(0, limit - note(full.length).length))
  return cut + note(full.length - cut.length)
}

// A reply too long for one message, as several, each as long as the platform
// takes. One ends after the last paragraph that fits, or else the last line,
// and a line longer than a whole message is cut where the limit falls. Put
// back together, the parts are the text, in order, less any part that would
// have been only blank space: no platform sends a message of nothing.
export function splitMessage(text: string, limit: number): string[] {
  // At 1 an emoji never fits, and at 0 nothing does: the loop would never end.
  // Written this way round so NaN is refused too.
  if (!(limit >= 2)) throw new RangeError(`splitMessage needs a limit of at least 2, not ${limit}`)
  const parts: string[] = []
  let rest = text
  while (rest.length > limit) {
    const fits = rest.slice(0, limit)
    const paragraph = fits.lastIndexOf('\n\n')
    const line = fits.lastIndexOf('\n')
    let at = paragraph > 0 ? paragraph + 2 : line > 0 ? line + 1 : limit
    // Never between the two halves of an emoji, which no platform would send.
    if (at === limit && /[\uD800-\uDBFF]/.test(rest[at - 1])) at--
    parts.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  parts.push(rest)
  return parts.filter((p) => p.trim())
}

// An edit in place cannot become two messages, so a text past the limit is
// cut, at a line if one fits, and says where it stops.
export function cutMessage(text: string, limit: number): string {
  if (text.length <= limit) return text
  const mark = '\n… (cut short)'
  const [first = ''] = splitMessage(text, limit - mark.length)
  return first.trimEnd() + mark
}

// Who may run which command. Talking to the bots is what anyone paired may
// do. Looking at what they did, and stopping them (/pause, /mode … ask), is
// for anyone whose taps count. Letting people in, reloading or recording,
// and whatever turns Auto back on (/mode … auto, /resume) are the owner's.
// A command not listed here is shown the help.
const COMMANDS = new Map<string, 'anyone' | 'approver' | 'owner'>([
  ['help', 'anyone'],
  ['bots', 'anyone'],
  ['new', 'anyone'],
  ['room', 'anyone'],
  ['rooms', 'anyone'],
  ['mode', 'approver'],
  ['pause', 'approver'],
  ['audit', 'approver'],
  ['routines', 'approver'],
  ['triggers', 'approver'],
  ['invite', 'owner'],
  ['members', 'owner'],
  ['resume', 'owner'],
  ['reload', 'owner'],
  ['record', 'owner'],
  ['stop-recording', 'owner'],
])

// Commands whose answer is for the asker alone, with what a group is told
// instead: an invite's code pairs whoever sends it first, and the members list
// names everyone paired.
const PRIVATE = new Map([
  ['invite', 'Ask for an invite in a private chat with the bot: anyone who can read this chat could use the code.'],
  ['members', 'Ask for /members in a private chat with the bot: it names everyone paired and what they may do.'],
])

// What someone who pairs with an invite is told they may now do.
const JOINED: Record<Role, string> = {
  owner: 'Paired as an owner: you can talk to these bots, answer their approvals, and run every command.',
  approver: 'Paired as an approver: you can talk to these bots and answer their approvals. Every decision is recorded under your name.',
  member:
    'Paired as a member: you can talk to these bots, but your taps do not count as approvals. What you write counts as outside content, so their writes after it ask, even in Auto. In a group an owner or an approver there can answer the card; from your private chat with a bot only the desktop app can, and a card nobody answers is refused when it times out.',
}

// The rules that must be identical on every platform (FR-18): who may talk,
// who may approve, and what a message means. Platform code below this line
// deals with SDKs; platform code never deals with permission.
export class Bridge {
  private cards = new Map<string, OutboundRef>()

  constructor(
    private transport: BridgeTransport,
    private host: BridgeHost,
  ) {}

  get platform(): string {
    return this.transport.platform
  }

  // Returns false when the sender is not allowed to be here. Someone not paired
  // may pair and nothing else — a bot's handle is public on every one of these
  // platforms, so "a human approved" has to mean a specific human. Which codes
  // count is Owners' to say: the printed one while nobody is paired, an invite
  // until it expires.
  async authenticate(userId: string | undefined, text: string | undefined, reply: (s: string) => Promise<void>): Promise<boolean> {
    if (userId && this.host.owners.isOwner(this.platform, userId)) return true
    const code = text?.trim().split(/\s+/).pop()
    if (userId && code && this.host.owners.claim(this.platform, code, userId)) {
      const role = this.host.owners.role(this.platform, userId)!
      await reply(
        role === 'owner' && this.host.owners.count(this.platform) === 1
          ? 'Paired. This account is now the owner — only you can talk to these bots or answer approvals.'
          : JOINED[role],
      )
      return false
    }
    if (this.host.owners.count(this.platform) === 0 && text) {
      await reply('Send the pairing code the daemon printed at startup to claim this bot.')
      return false
    }
    // Anything else from a stranger is dropped, logged, and not answered.
    this.host.logDropped(String(userId ?? 'unknown'), `not a paired owner on ${this.platform}`)
    return false
  }

  // One route for every inbound message, whatever carried it: typed, pasted, or
  // transcribed from a voice note. from is the sender's id on this platform,
  // and what they may do here goes by the role they were paired with.
  // forwarded is set for a message passed on from somewhere else.
  async inbound(
    text: string,
    chat: string,
    isPrivate: boolean,
    reply: (s: string) => Promise<void>,
    from: string,
    forwarded = false,
  ): Promise<void> {
    const role = this.host.owners.role(this.platform, from)
    if (!role) {
      this.host.logDropped(from || 'unknown', `not a paired owner on ${this.platform}`)
      return
    }
    const mayApprove = this.host.owners.canApprove(this.platform, from)
    // Words nobody who may approve stands behind: a member's, and anything
    // forwarded, whoever forwards it. A turn they reach asks for its writes,
    // Auto or not, and so does the conversation after it until it starts over.
    const sender: Sender = { platform: this.platform, id: from, role, outside: forwarded ? OUTSIDE.forwarded : mayApprove ? undefined : OUTSIDE.member }

    // A forwarded message is someone else's words, so it is never a command,
    // and never an answer to a card either.
    if (text.startsWith('/') && !forwarded) {
      const [word, ...rest] = text.slice(1).split(/\s+/)
      const name = word.split('@')[0]
      const cmd = COMMANDS.has(name) ? name : 'help'
      // Auto runs gated actions without asking anyone.
      const auto = cmd === 'mode' && rest[1] === 'auto'
      const needs = auto ? 'owner' : COMMANDS.get(cmd)
      const allowed = needs === 'owner' ? this.host.owners.canAdmin(this.platform, from) : needs === 'approver' ? mayApprove : true
      if (!allowed) {
        this.host.logDropped(from, `/${cmd} refused: ${role} on ${this.platform}`)
        await reply(
          needs === 'owner' ? `Only an owner can ${auto ? 'put a bot in Auto' : `use /${cmd}`}.` : `Only an owner or an approver can use /${cmd}.`,
        )
        return
      }
      const alone = PRIVATE.get(cmd)
      if (alone && !isPrivate) {
        await reply(alone)
        return
      }
      try {
        await this.host.onCommand(cmd, rest.join(' '), chat, reply, sender)
      } catch (err) {
        // Said, not thrown: on Telegram an error out of an update stops the
        // bridge polling, and every card after it goes nowhere.
        await reply(`/${cmd} failed: ${(err as Error).message}`).catch(() => {})
      }
      return
    }

    // A card is open in this thread and you typed at it: answer the card rather
    // than starting a turn (FR-21). Only text the parser is sure about counts.
    // Typing "yes" is answering a card, so it needs the same permission a tap
    // does — otherwise the button is guarded and the keyboard is not.
    const answered = mayApprove && !forwarded ? this.host.queue.answerByText(text, { chat }, `${this.platform}:${from}`) : undefined
    if (answered) {
      await reply(
        answered.amendment
          ? `Sent back for a change: ${answered.amendment}\nYou'll get a new card with the revised ${answered.tool} call.`
          : `${answered.decision === 'allow' ? 'Approved' : 'Denied'} — ${answered.tool}.`,
      )
      return
    }

    const personas = this.host.bound?.() ? [this.host.bound()!] : this.host.personas()
    // Explicit addressing in group chats (FR-35): a bot acts when named. In a
    // 1:1 chat the single bot answers, or the first one if several are loaded.
    const named = personas.find((p) => new RegExp(`(^|\\s)@?${p.id}\\b`, 'i').test(text))
    const persona = named ?? (isPrivate ? personas[0] : undefined)
    if (!persona) {
      if (personas.length) await reply(`Name a bot: ${personas.map((p) => p.id).join(', ')}`)
      return
    }
    // Its routines and triggers post in the private chat someone who may
    // approve last talked to it in: never a group, nor a chat bound to a room.
    if (isPrivate && mayApprove && !this.host.inRoom?.(chat)) this.host.owners.setHome(persona.id, this.platform, chat, from)

    // NOT awaited, and this is the whole reason this line has a comment. Every
    // one of these platforms delivers updates one at a time: while this handler
    // waits for a turn, the platform cannot deliver the next update — and the
    // next update is the Approve press the turn is blocked on. Awaiting here
    // meant every gated action timed out to deny while the human looked at a
    // card whose buttons did nothing.
    void this.host.onMessage(persona, chat, text, reply, sender).catch(async (err: Error) => {
      await reply(`${persona.id} failed: ${err.message}`).catch(() => {})
    })
  }

  // A button press. The security-critical check is the same everywhere: it is
  // only an approval if the person pressing it is allowed to approve — which,
  // once a team exists, is narrower than being paired at all. A refused press
  // leaves the card open, so the platform must leave its buttons alone too and
  // tell only the one who pressed.
  decide(userId: string | undefined, data: string): { ok: boolean; text: string; refused?: boolean } {
    if (!userId || !this.host.owners.canApprove(this.platform, userId)) {
      const paired = !!userId && this.host.owners.isOwner(this.platform, userId)
      this.host.logDropped(String(userId ?? 'unknown'), `button press from ${paired ? 'someone who may not approve' : 'a stranger'} on ${this.platform}`)
      return { ok: false, refused: true, text: paired ? 'You can talk to these bots, but you cannot approve their actions.' : 'Not your bot.' }
    }
    const [action, id] = data.split(':')
    const decision = action === 'ok' ? 'allow' : 'deny'
    const settled = this.host.queue.settle(id, { decision, source: 'human-tap', by: `${this.platform}:${userId}` })
    this.cards.delete(id)
    return { ok: settled, text: settled ? (decision === 'allow' ? 'Approved' : 'Denied') : 'Already resolved' }
  }

  async ask(req: ApprovalRequest, chat: string): Promise<void> {
    const ref = await this.transport.askApproval(chat, req, cardBody(req, this.transport.cardLimit))
    if (ref) this.cards.set(req.id, ref)
  }

  // When an approval resolves without a tap (timeout, pause, shutdown, a
  // withdrawal) the card must stop showing live buttons.
  async closeCard(id: string, outcome: string): Promise<void> {
    const ref = this.cards.get(id)
    if (!ref) return
    this.cards.delete(id)
    await this.transport.closeCard(ref, outcome).catch(() => {})
  }

  checklist(chat: string, title: string): LiveChecklist {
    return new LiveChecklist(this.transport, chat, title)
  }
}

export type StepStatus = 'run' | 'wait' | 'ok' | 'deny'

// The checklist the user watches while a turn happens, edited in place instead
// of posted as a stream of new messages. Throttled because every one of these
// platforms rate-limits edits — Telegram hardest, at roughly one per second per
// chat — and a bot that trips its own rate limit stops being live at all.
export class LiveChecklist {
  private steps: { name: string; status: StepStatus }[] = []
  private ref?: OutboundRef
  private lastEdit = 0
  private timer?: NodeJS.Timeout
  private closed = false
  // Paints run one at a time. Without this, two updates in flight both see no
  // message yet and both post one, which is how a "live" checklist turns into
  // a wall of near-identical messages.
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private transport: BridgeTransport,
    private chat: string,
    private title: string,
    private throttleMs = 1000,
  ) {}

  add(name: string, status: StepStatus = 'run'): void {
    this.steps.push({ name, status })
    this.schedule()
  }

  mark(name: string, status: StepStatus): void {
    const step = [...this.steps].reverse().find((s) => s.name === name)
    if (step) step.status = status
    else this.steps.push({ name, status })
    this.schedule()
  }

  // Nothing to show means nothing posted: an empty checklist is noise, and the
  // reply says everything anyway. The last paint is forced so the final state
  // always lands, whatever the throttle was holding.
  async finish(): Promise<void> {
    this.closed = true
    clearTimeout(this.timer)
    if (this.steps.length) this.schedule(true)
    await this.chain
  }

  private text(): string {
    const marks: Record<StepStatus, string> = { run: '·', wait: '◷', ok: '✓', deny: '✗' }
    return [this.title, ...this.steps.map((s) => `${marks[s.status]} ${s.name}`)].join('\n')
  }

  private schedule(force = false): void {
    if (this.closed && !force) return
    const wait = this.lastEdit + this.throttleMs - Date.now()
    if (wait > 0 && !force) {
      // Coalesce: one trailing edit rather than a queue of them.
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.schedule(), wait)
      this.timer.unref?.()
      return
    }
    this.lastEdit = Date.now()
    this.chain = this.chain.then(() => this.paint()).catch(() => {
      // A checklist that cannot be drawn must never fail the turn it describes.
    })
  }

  private async paint(): Promise<void> {
    if (!this.ref) this.ref = await this.transport.send(this.chat, this.text())
    else await this.transport.edit(this.ref, this.text())
  }
}
