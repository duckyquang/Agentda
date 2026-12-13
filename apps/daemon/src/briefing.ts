// A time zone the runtime cannot name makes every format below throw. An
// empty TZ reads back as Etc/Unknown, and a TZ it does not know as nothing at
// all, in which case the clock it keeps is UTC.
const known = (zone: string | undefined): zone is string => {
  if (!zone) return false
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

// What a service holds, said of one that is not connected. A connected one
// brings tools that describe themselves; a missing one is only a name, and
// "share the planning doc" never says Google Drive.
const holds = new Map([
  ['GitHub', 'repositories, issues and pull requests'],
  ['Gmail', 'mail'],
  ['Google Calendar', 'events and meetings'],
  ['Google Drive', 'files and documents'],
])

// Facts a model cannot know for itself, put in front of every turn: when it
// is, which of the bot's services it can reach right now, and that nothing it
// says makes anything happen later. What to do with them is the bot's own
// prompt; this only says what is true. brief is whether the chat page has a
// morning brief for this bot to turn on or show.
export function briefing(
  services: { name: string; connected: boolean; seen?: { account?: string; failed: boolean } }[],
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  brief = false,
): string {
  const zone = known(timeZone) ? timeZone : 'UTC'
  const at = (opts: Intl.DateTimeFormatOptions, locale = 'en-GB') => new Intl.DateTimeFormat(locale, { timeZone: zone, ...opts }).format(now)
  const offset = new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'longOffset' })
    .formatToParts(now)
    .find((p) => p.type === 'timeZoneName')?.value
  const lines = [
    '# Right now',
    `Today is ${at({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} (${at({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA')}). The local time is ${at({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}, time zone ${zone} (${offset}).`,
  ]
  if (services.length) {
    lines.push('', '# Your services')
    for (const s of services) {
      // Only a service the Connections panel handles is ever checked, and only
      // such a service can be connected there.
      const state = !s.connected
        ? `not connected${s.seen ? ': the person can connect it from the Connections panel in this app' : ''}`
        : s.seen?.failed
          ? 'connected, but the last check of it failed: the Connections panel says why'
          : `connected${s.seen?.account ? `, as ${s.seen.account}` : ''}`
      const what = !s.connected && holds.get(s.name)
      lines.push(`- ${s.name}${what ? ` (${what})` : ''}: ${state}`)
    }
  }
  // Asked to send something every morning, a bot would otherwise promise what
  // nothing keeps. Here and not in prompt.md, which a bot already installed
  // has as the person's own copy. Not that it can schedule nothing: with a
  // calendar it can put a meeting in it. And Scheduled only where the page
  // has a brief for this bot: elsewhere it is a dead end.
  lines.push(
    '',
    '# Scheduled work',
    `You can't do anything later by yourself, so don't promise to send, check or remind anyone of anything later.${brief ? ' The person sets up the morning brief under Scheduled at the top of the Agentda chat page.' : ''}`,
  )
  return lines.join('\n')
}
