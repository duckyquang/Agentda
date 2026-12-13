import { BRIEF_READS, decide, type Persona } from '@agentda/core'

// Why a brief was skipped without a model turn: a turn spent saying that
// nothing is connected would only use up the person's window.
export const NOTHING_TO_READ = "GitHub isn't connected"

// Whether a brief for this bot could make any of its reads. The gate lets one
// through only when decide() allows it as read-only (readsOnly in gate.ts), so
// a read that Auto would run unasked doesn't count: the brief is refused it.
export function canRead(p: Persona): boolean {
  return Object.keys(BRIEF_READS).some((tool) => {
    const outcome = decide(tool, p.policy)
    return outcome.kind === 'allow' && outcome.source === 'auto-class'
  })
}
