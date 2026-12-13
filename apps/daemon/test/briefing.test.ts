import { connector } from '@agentda/mcp-connectors'
import { describe, expect, it } from 'vitest'
import { briefing } from '../src/briefing'

// SYNTHETIC: the connections, accounts and times below are made up.

describe('the briefing in front of every turn', () => {
  it('gives the date, weekday, local time and zone, since a model has no clock of its own', () => {
    const text = briefing([], new Date('2026-12-09T21:05:00Z'), 'Europe/Vienna')
    expect(text).toContain('Wednesday, 9 December 2026 (2026-12-09)')
    expect(text).toContain('The local time is 22:05, time zone Europe/Vienna (GMT+01:00)')
  })

  it('dates the day where the person is, not in UTC: late evening in London is already tomorrow in Tokyo', () => {
    expect(briefing([], new Date('2026-12-09T23:30:00Z'), 'Asia/Tokyo')).toContain('Thursday, 10 December 2026 (2026-12-10). The local time is 08:30')
  })

  it('says which services answer now and as whom, so the bot neither offers what it cannot reach nor asks who you are', () => {
    const text = briefing(
      [
        { name: 'GitHub', connected: true, seen: { account: 'octocat', failed: false } },
        { name: 'Google Calendar', connected: true, seen: { failed: false } },
        { name: 'Gmail', connected: false, seen: { account: 'stale@example.com', failed: false } },
      ],
      new Date('2026-12-09T12:00:00Z'),
      'UTC',
    )
    expect(text).toContain('- GitHub: connected, as octocat')
    expect(text).toContain('- Google Calendar: connected\n')
    // An account last seen on a service that is not connected now is not one
    // the bot can act as.
    expect(text).toContain('- Gmail (mail): not connected: the person can connect it from the Connections panel in this app')
    expect(text.includes('stale@example.com')).toBe(false)
  })

  it('says what a service that is not connected holds, since a request for a doc or a meeting rarely names the service', () => {
    // By the names the specs give them, which is what the daemon passes, so a
    // renamed connector fails here and not in front of a person.
    const named = (id: string, connected: boolean) => ({ name: connector(id)!.name, connected, seen: { failed: false } })
    const off = briefing(['github', 'gmail', 'gcalendar', 'gdrive'].map((id) => named(id, false)), new Date(), 'UTC')
    expect(off).toContain('- GitHub (repositories, issues and pull requests): not connected: ')
    expect(off).toContain('- Gmail (mail): not connected: ')
    expect(off).toContain('- Google Calendar (events and meetings): not connected: ')
    expect(off).toContain('- Google Drive (files and documents): not connected: ')
    // A connected one brings tools that say what they reach.
    const on = briefing([named('gdrive', true)], new Date(), 'UTC')
    expect(on).toContain('- Google Drive: connected')
    // A pack of your own can be called anything, constructor included.
    expect(briefing([{ name: 'constructor', connected: false }], new Date(), 'UTC')).toContain('- constructor: not connected')
  })

  it('does not call a service the last check failed on usable, so the bot does not offer what will fail', () => {
    const text = briefing([{ name: 'GitHub', connected: true, seen: { account: 'octocat', failed: true } }], new Date(), 'UTC')
    expect(text).toContain('- GitHub: connected, but the last check of it failed: the Connections panel says why')
    expect(text.includes('octocat')).toBe(false)
  })

  it('sends the person to the Connections panel only for a service it can connect, and not at all with none listed', () => {
    const text = briefing([{ name: 'Slack', connected: false }], new Date(), 'UTC')
    expect(text).toContain('- Slack: not connected')
    expect(text.includes('Connections panel')).toBe(false)
    expect(briefing([], new Date(), 'UTC').includes('Connections panel')).toBe(false)
  })

  // Not that it can schedule nothing: with a calendar it can put a meeting
  // in it, and a reminder with it.
  it('tells every bot last, after its services, that it can do nothing later by itself, and where the person sets up the brief when the page has one for it', () => {
    const later = "# Scheduled work\nYou can't do anything later by yourself, so don't promise to send, check or remind anyone of anything later."
    const scheduled = `${later} The person sets up the morning brief under Scheduled at the top of the Agentda chat page.`
    const text = briefing([{ name: 'GitHub', connected: true }], new Date('2026-12-09T12:00:00Z'), 'UTC', true)
    expect(text.split('\n\n').slice(-2)).toEqual(['# Your services\n- GitHub: connected', scheduled])
    // A bot with no services can't do anything later either, and the page has
    // no brief for it.
    expect(briefing([], new Date('2026-12-09T12:00:00Z'), 'UTC').split('\n\n').at(-1)).toBe(later)
  })

  it('does not throw on a time zone the runtime cannot name: an empty TZ reads back as Etc/Unknown', () => {
    expect(briefing([], new Date('2026-12-09T23:30:00Z'), 'Etc/Unknown')).toContain('time zone UTC (GMT+00:00)')
    expect(briefing([], new Date('2026-12-09T23:30:00Z'), '')).toContain('time zone UTC (GMT+00:00)')
  })
})
