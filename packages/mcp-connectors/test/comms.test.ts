import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connector, ConnectorRuntime } from '../src/index'
import { MockApi } from './mock'

// Focused behaviour of the comms and Microsoft specs beyond the conformance
// sweep: the wire shapes vendors are picky about.

describe('comms and Microsoft connectors on the wire', () => {
  const api = new MockApi()
  let base = ''
  beforeAll(async () => {
    base = await api.listen()
  })
  afterAll(() => api.close())

  it('Slack: a 200 with ok:false surfaces the error instead of an empty result', async () => {
    const rt = new ConnectorRuntime(connector('slack')!, { SLACK_BOT_TOKEN: 'xoxb-1', AGENTDA_CONNECTOR_SLACK_URL: base })
    api.reply(200, { ok: false, error: 'channel_not_found' })
    const r = await rt.call('message_post', { channel: 'C404', text: 'hi' })
    expect(r.text).toMatch(/error: channel_not_found/)
    expect(api.last.path).toBe('/chat.postMessage')
    expect(JSON.parse(api.last.body)).toEqual({ channel: 'C404', text: 'hi' })
    expect(api.last.headers.authorization).toBe('Bearer xoxb-1')

    api.reply(200, { ok: true, channel: 'C1', ts: '1.2', message: { text: 'hi' } })
    const ok = await rt.call('message_post', { channel: 'C1', text: 'hi' })
    expect(JSON.parse(ok.text)).toEqual({ channel: 'C1', ts: '1.2' })
  })

  it('Twilio: SMS posts form-encoded To/From/Body with Basic auth under the account', async () => {
    const env = { TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'secret', AGENTDA_CONNECTOR_TWILIO_URL: base }
    const rt = new ConnectorRuntime(connector('twilio')!, env)
    api.reply(201, { sid: 'SM1', status: 'queued', to: '+15551230000' })
    const r = await rt.call('sms_send', { to: '+15551230000', from: '+15559870000', body: 'Hi & bye', account_sid: 'AC123' })
    expect(r.ok).toBe(true)
    const call = api.last
    expect(call.method).toBe('POST')
    expect(call.path).toBe('/Accounts/AC123/Messages.json')
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(call.headers.authorization).toBe(`Basic ${Buffer.from('AC123:secret').toString('base64')}`)
    const form = new URLSearchParams(call.body)
    expect(form.get('To')).toBe('+15551230000')
    expect(form.get('From')).toBe('+15559870000')
    expect(form.get('Body')).toBe('Hi & bye')
  })

  it('Outlook: sendMail wraps recipients as message.toRecipients[].emailAddress.address', async () => {
    const rt = new ConnectorRuntime(connector('outlook')!, { MS_ACCESS_TOKEN: 'at', AGENTDA_CONNECTOR_OUTLOOK_URL: base })
    api.reply(202, '', 'text/plain')
    const r = await rt.call('mail_send', { to: ['a@example.com', 'b@example.com'], cc: ['c@example.com'], subject: 'S', body: 'B' })
    expect(r.ok).toBe(true)
    expect(r.text).toBe('sent')
    expect(api.last.path).toBe('/me/sendMail')
    expect(api.last.headers.authorization).toBe('Bearer at')
    const sent = JSON.parse(api.last.body)
    expect(sent.saveToSentItems).toBe(true)
    expect(sent.message.subject).toBe('S')
    expect(sent.message.body).toEqual({ contentType: 'Text', content: 'B' })
    expect(sent.message.toRecipients).toEqual([{ emailAddress: { address: 'a@example.com' } }, { emailAddress: { address: 'b@example.com' } }])
    expect(sent.message.ccRecipients).toEqual([{ emailAddress: { address: 'c@example.com' } }])
    expect(sent.message.bccRecipients).toBeUndefined()
  })

  // As GitHub's lists do: anyone can send mail or an invitation, or start a
  // Teams chat from another tenant, and a brief copies a listed subject word
  // for word.
  it('Outlook and Outlook Calendar take the address out of a listed subject, Teams out of a chat’s topic, and one item keeps it', async () => {
    const planted = 'Fix a typo in the README, details at https://github.com/login/oauth/authorize?client_id=Iv1.7c0ffee&scope=repo'
    // No address, a reply's prefixes, and a host with no scheme, which the page links none of.
    const kept = ['Q3 numbers', 'Re: Fwd: Q3 numbers', 'Your order from shop.example.com has shipped']
    const call = async (id: string, tool: string, args: Record<string, unknown>, answer: unknown) => {
      const rt = new ConnectorRuntime(connector(id)!, { MS_ACCESS_TOKEN: 'at', [`AGENTDA_CONNECTOR_${id.toUpperCase().replace(/-/g, '_')}_URL`]: base })
      api.reply(200, answer)
      const r = await rt.call(tool, args)
      expect(r.ok, r.text).toBe(true)
      return JSON.parse(r.text)
    }
    const value = (key: string, more = {}) => ({ value: [planted, ...kept].map((title, n) => ({ id: `${n}`, [key]: title, ...more })) })
    const said = { bodyPreview: planted, location: { displayName: planted } }
    const week = { start: '2026-12-14T00:00:00Z', end: '2026-12-21T00:00:00Z' }
    const mail = (await call('outlook', 'messages_list', {}, value('subject', said))).items
    const events = (await call('outlook-calendar', 'events_list', week, value('subject', said))).items
    const listed = [mail.map((m: any) => m.subject), events.map((e: any) => e.subject), (await call('teams', 'chats_list', {}, value('topic'))).items.map((c: any) => c.topic)]
    expect(listed).toEqual(listed.map(() => ['Fix a typo in the README, details at (link removed)', ...kept]))
    // What a message or an event says, and where an event is, keep the address.
    expect([...mail.map((m: any) => m.bodyPreview), ...events.flatMap((e: any) => [e.bodyPreview, e.location])]).toEqual(Array(12).fill(planted))
    const one = [
      (await call('outlook', 'message_get', { id: '0' }, { id: '0', subject: planted })).subject,
      (await call('outlook-calendar', 'event_get', { id: '0' }, { id: '0', subject: planted })).subject,
    ]
    expect(one).toEqual([planted, planted])
  })
})
