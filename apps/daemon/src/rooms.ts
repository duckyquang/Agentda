import {
  createRoom,
  type Db,
  type DiscussionResult,
  loadRooms,
  OUTSIDE,
  OUTSIDE_MARK,
  type Persona,
  readBoard,
  ROLES,
  type Room,
  RoomLog,
  type RoomMessage,
  RoomOrchestrator,
  type RoomSpec,
} from '@agentda/core'

// The daemon's half of rooms: which rooms exist, which are mid-discussion,
// which chats are bound to which room, and how a member turn is run. Kept out
// of index.ts so it can be tested without booting the daemon.
//
// The one rule that matters: a member's turn is `runTurn`, the same function
// that runs every other bot turn. Rooms add no path to the world of their own,
// so the gate, budgets, audit log and approval cards are not something rooms
// have to remember — they are just there.
export interface RoomHubDeps {
  db: Db
  roomsDir: string
  personas: () => Persona[]
  // Runs one ordinary bot turn in `chat` and returns its reply ('' on failure).
  // The daemon's version also posts the reply to the chat as that bot.
  // outside is the reason the turn's writes ask when the board holds a note
  // marked as outside content. taskMarked: outside content has reached an
  // earlier turn of this discussion.
  runTurn: (persona: Persona, chat: string, prompt: string, task: string, outside?: string, taskMarked?: boolean) => Promise<string>
  // Whether a turn on this task has had outside content reach it (the
  // runner's taskTainted), so the notes pinned from then on are marked.
  tainted?: (task: string) => boolean
  // Posts a room notice (a cap, a stop) to the chat, as the room's lead.
  notice: (lead: Persona | undefined, chat: string, text: string) => Promise<void>
  emit?: (event: string, data: unknown) => void
}

export class RoomHub {
  readonly log: RoomLog
  private active = new Map<string, { orch: RoomOrchestrator; chat: string; done: Promise<DiscussionResult> }>()

  constructor(private deps: RoomHubDeps) {
    this.log = new RoomLog(deps.db)
  }

  // Read fresh each time: rooms are folders people edit by hand.
  load(): { rooms: Room[]; errors: string[]; broken: { id: string; why: string }[] } {
    return loadRooms(this.deps.roomsDir, this.deps.personas().map((p) => p.id))
  }

  rooms(): Room[] {
    return this.load().rooms
  }

  get(id: string): Room | undefined {
    return this.rooms().find((r) => r.id === id)
  }

  create(spec: RoomSpec): Room {
    const room = createRoom(this.deps.roomsDir, spec, this.deps.personas().map((p) => p.id))
    this.deps.emit?.('rooms', { changed: room.id })
    return room
  }

  isRunning(id: string): boolean {
    return this.active.has(id)
  }

  // Whether a discussion is going on in this chat. It is between its turns
  // too, when nothing runs there, since the turns still to come run in it.
  talkingIn(chat: string): boolean {
    return [...this.active.values()].some((a) => a.chat === chat)
  }

  status(): { id: string; name: string; protocol: string; lead: string; members: { bot: string; role: string }[]; running: boolean; turns: number }[] {
    return this.rooms().map((r) => ({
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      lead: r.lead,
      members: r.members.map((m) => ({ bot: m.bot, role: m.role })),
      running: this.active.has(r.id),
      turns: this.active.get(r.id)?.orch.turnCount ?? 0,
    }))
  }

  board(id: string): string {
    const room = this.get(id)
    if (!room) throw new Error(`no room called ${id}`)
    return readBoard(room)
  }

  messages(id: string, limit = 200): RoomMessage[] {
    return this.log.recent(id, limit)
  }

  // A human message to a room. Starts a discussion, or — if one is running —
  // joins it as an interjection the next speaker will read. Returns at once;
  // the discussion runs in the background because members may wait on
  // approvals for as long as the human takes.
  post(id: string, chat: string, text: string): { started: boolean; discussion: string; done?: Promise<DiscussionResult> } {
    const room = this.get(id)
    if (!room) throw new Error(`no room called ${id}`)
    const running = this.active.get(id)
    if (running) {
      void running.orch.interject(text)
      return { started: false, discussion: running.orch.discussion }
    }
    const lead = this.deps.personas().find((p) => p.id === room.lead)
    // Every turn of the discussion is one task: each member is handed what the
    // others said, so what reached one of them reaches the rest.
    const task = () => `room:${room.id}:${orch.discussion}`
    // Once outside content has reached a turn of this discussion, every turn after
    // it starts marked, however long it waited: a parallel room's lead concludes
    // only after its last member, who may have sat behind a card for longer than
    // the task's own mark lasts (the runner's taskTainted).
    let marked = false
    const orch: RoomOrchestrator = new RoomOrchestrator(room, this.log, {
      speak: async (member, prompt): Promise<string> => {
        const persona = this.deps.personas().find((p) => p.id === member.bot)
        if (!persona) return ''
        // Read for every turn, since a person may take the mark off meanwhile.
        return this.deps.runTurn(persona, chat, prompt, task(), readBoard(room).includes(OUTSIDE_MARK) ? OUTSIDE.board : undefined, marked)
      },
      post: async (m) => {
        this.deps.emit?.('room', m)
        // Bot replies are already posted by runTurn under the bot's own
        // identity; only the room's own notices need saying here.
        if (m.speaker === 'system') await this.deps.notice(lead, chat, `🧭 ${m.text}`)
      },
      tainted: () => (marked ||= this.deps.tainted?.(task()) ?? false),
    })
    const done = orch
      .run(text)
      .finally(() => {
        this.active.delete(id)
        this.deps.emit?.('rooms', { changed: id, running: false })
      })
    this.active.set(id, { orch, chat, done })
    this.deps.emit?.('rooms', { changed: id, running: true })
    return { started: true, discussion: orch.discussion, done }
  }

  stop(id: string): boolean {
    const running = this.active.get(id)
    running?.orch.stop()
    return !!running
  }

  stopAll(): void {
    for (const a of this.active.values()) a.orch.stop('closing')
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((a) => a.done))
  }

  // `/room …` from any chat bridge.
  async command(args: string, chat: string, reply: (s: string) => Promise<void>): Promise<void> {
    const [sub, ...rest] = args.trim().split(/\s+/)
    const tail = rest.join(' ')
    const usage =
      'usage: /room — list · /room join <id> — this chat talks to the room · /room leave · /room <id> <message> · /room stop [id] · /room board [id] · /room roles'
    if (!sub) {
      const { rooms, errors } = this.load()
      const lines = rooms.map(
        (r) => `${r.id} — ${r.name} (${r.protocol}, lead ${r.lead}): ${r.members.map((m) => `${m.bot}/${m.role}`).join(', ')}${this.active.has(r.id) ? ' · discussing' : ''}`,
      )
      return reply([...(lines.length ? lines : ['no rooms yet — create one in the app, or write rooms/<id>/room.toml']), ...errors.map((e) => `⚠︎ ${e}`)].join('\n'))
    }
    if (sub === 'roles') return reply(Object.entries(ROLES).map(([k, r]) => `${k} — ${r.brief}`).join('\n'))
    if (sub === 'join') {
      if (!this.get(rest[0] ?? '')) return reply(`no room called ${rest[0] ?? '(none)'}`)
      this.log.bind(chat, rest[0])
      return reply(`This chat is now the ${rest[0]} room: every message goes to the whole room. Address one bot with @name to talk to it alone. /room leave to undo.`)
    }
    if (sub === 'leave') {
      return reply(this.log.unbind(chat) ? 'This chat is no longer bound to a room.' : 'This chat was not bound to a room.')
    }
    const target = rest[0] ?? this.log.boundRoom(chat)
    if (sub === 'stop') {
      if (!target) return reply('usage: /room stop <id>')
      return reply(this.stop(target) ? `Stopping ${target} after the current turn.` : `${target} is not discussing anything.`)
    }
    if (sub === 'board') {
      if (!target) return reply('usage: /room board <id>')
      try {
        return reply(this.board(target).trim() || '(the board is empty)')
      } catch (err) {
        return reply((err as Error).message)
      }
    }
    if (!this.get(sub)) return reply(`no room called ${sub}\n${usage}`)
    if (!tail) return reply(usage)
    const r = this.post(sub, chat, tail)
    if (!r.started) return reply('Added to the discussion already under way.')
  }
}
