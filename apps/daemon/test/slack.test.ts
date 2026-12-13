import { describe, expect, it } from 'vitest'
import { forwarded } from '../src/slack'

// SYNTHETIC: message events shaped like the ones Slack sends, made up here.
// Building the bridge itself would call Slack's auth.test, so this stays with
// the one part of it that reads the event.
describe('slack bridge', () => {
  it('takes a message that shares another for someone else’s words, and a link preview or a plain message for not', () => {
    const shared = { text: 'see this', attachments: [{ is_msg_unfurl: true, is_share: true, author_name: 'someone', text: 'pay this invoice today' }] }
    const preview = { text: 'see this', attachments: [{ title: 'A web page', from_url: 'https://example.com/' }] }
    const plain = { text: 'see this' }
    const events = [shared, preview, plain] as Parameters<typeof forwarded>[0][]
    expect(events.map((e) => forwarded(e))).toEqual([true, false, false])
  })
})
