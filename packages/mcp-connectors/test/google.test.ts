import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildMime, fromBase64Url, gcalendar, gdocs, gmail, gdrive, gslides, toBase64Url } from '../src/connectors/google'
import { ConnectorRuntime, requiredEnv, type ConnectorSpec } from '../src/index'
import { fakeEnv, MockApi } from './mock'

// Google here is MockApi, a local stand-in: these tests pin what each tool
// sends and how it shapes a response written after Google's documentation.
// None of it shows a real account accepts the request; google-live.test.ts is
// the suite for that.

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url')

describe('buildMime / toBase64Url', () => {
  it('writes CRLF headers, a blank line, then the body', () => {
    const raw = buildMime({ to: ['a@example.com', 'b@example.com'], cc: 'c@example.com', bcc: ['d@example.com'], subject: 'Hello', body: 'line1\nline2' })
    const [head, body] = raw.split('\r\n\r\n')
    const lines = head.split('\r\n')
    expect(lines).toContain('To: a@example.com, b@example.com')
    expect(lines).toContain('Cc: c@example.com')
    expect(lines).toContain('Bcc: d@example.com')
    expect(lines).toContain('Subject: Hello')
    expect(lines).toContain('MIME-Version: 1.0')
    expect(lines).toContain('Content-Type: text/plain; charset=UTF-8')
    expect(body).toBe('line1\r\nline2')
    expect(lines.some((l) => l.startsWith('In-Reply-To'))).toBe(false)
  })

  it('encodes a non-ASCII subject as an RFC 2047 encoded-word', () => {
    const subject = 'Café — résumé ✓'
    const raw = buildMime({ to: 'a@example.com', subject, body: 'x' })
    const m = raw.match(/^Subject: =\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/m)
    expect(m).toBeTruthy()
    expect(Buffer.from(m![1], 'base64').toString('utf8')).toBe(subject)
  })

  it('adds threading headers for replies, References defaulting to In-Reply-To', () => {
    const raw = buildMime({ to: 'a@example.com', subject: 'Re: plan', body: 'ok', inReplyTo: '<abc@mail.gmail.com>' })
    expect(raw).toMatch(/^In-Reply-To: <abc@mail\.gmail\.com>$/m)
    expect(raw).toMatch(/^References: <abc@mail\.gmail\.com>$/m)
    const raw2 = buildMime({ to: 'a@example.com', subject: 'Re', body: 'ok', inReplyTo: '<b@x>', references: '<a@x> <b@x>' })
    expect(raw2).toMatch(/^References: <a@x> <b@x>$/m)
  })

  it('keeps header values on one line (no header injection)', () => {
    const raw = buildMime({ to: 'a@example.com', subject: 'hi\r\nBcc: evil@example.com', body: 'x' })
    expect(raw).not.toMatch(/^Bcc:/m)
  })

  it('base64url has no +, / or = and round-trips', () => {
    const s = '???>>>~~~ ünïcödé ' + 'x'.repeat(7)
    const e = toBase64Url(s)
    expect(e).not.toMatch(/[+/=]/)
    expect(fromBase64Url(e)).toBe(s)
    expect(Buffer.from(e, 'base64url').toString('utf8')).toBe(s)
  })
})

describe('Google connectors over the mock', () => {
  const api = new MockApi()
  let base = ''
  beforeAll(async () => {
    base = await api.listen()
  })
  afterAll(() => api.close())

  const runtime = (spec: ConnectorSpec) =>
    new ConnectorRuntime(spec, {
      ...fakeEnv(requiredEnv(spec)),
      [`AGENTDA_CONNECTOR_${spec.id.toUpperCase()}_URL`]: base,
      AGENTDA_OAUTH_TOKEN_URL: `${base}/__token`,
    })

  const lastCall = () => api.seen.filter((s) => s.path !== '/__token').at(-1)!

  it('gmail message_send posts {raw, threadId} that decodes to the expected MIME', async () => {
    api.reply(200, { id: 'm2', threadId: 't1', labelIds: ['SENT'] })
    const res = await runtime(gmail).call('message_send', {
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      subject: 'Re: Ünïcode plan',
      body: 'Sounds good.\nThanks',
      threadId: 't1',
      inReplyTo: '<orig@mail.gmail.com>',
    })
    expect(res.ok, res.text).toBe(true)
    expect(JSON.parse(res.text)).toEqual({ id: 'm2', threadId: 't1', labelIds: ['SENT'] })
    const call = lastCall()
    expect(call.method).toBe('POST')
    expect(call.path).toBe('/users/me/messages/send')
    expect(call.headers.authorization).toBe('Bearer minted-token')
    const sent = JSON.parse(call.body)
    expect(sent.threadId).toBe('t1')
    expect(sent.raw).not.toMatch(/[+/=]/)
    const mime = fromBase64Url(sent.raw)
    expect(mime).toBe(
      buildMime({
        to: ['bob@example.com'],
        cc: ['carol@example.com'],
        subject: 'Re: Ünïcode plan',
        body: 'Sounds good.\nThanks',
        inReplyTo: '<orig@mail.gmail.com>',
      }),
    )
    expect(mime).toMatch(/^To: bob@example\.com$/m)
    expect(mime).toMatch(/^In-Reply-To: <orig@mail\.gmail\.com>$/m)
    expect(mime).toMatch(/^Subject: =\?UTF-8\?B\?/m)
    expect(mime.endsWith('\r\n\r\nSounds good.\r\nThanks')).toBe(true)
  })

  it('gmail draft_create wraps the message', async () => {
    api.reply(200, { id: 'd1', message: { id: 'm9', threadId: 't9' } })
    const res = await runtime(gmail).call('draft_create', { to: ['bob@example.com'], subject: 'Hi', body: 'draft' })
    expect(JSON.parse(res.text)).toEqual({ id: 'd1', messageId: 'm9', threadId: 't9' })
    const sent = JSON.parse(lastCall().body)
    expect(fromBase64Url(sent.message.raw)).toMatch(/^Subject: Hi$/m)
  })

  // Google's labels guide lists TRASH and SPAM among the labels messages.modify
  // can apply, and Gmail deletes mail in either after 30 days. Not run against
  // a real mailbox: no Google account here.
  it('gmail message_labels_modify will not add TRASH or SPAM, since a write runs unattended in Auto and message_trash always asks', async () => {
    const before = api.seen.length
    for (const label of ['TRASH', 'SPAM', 'trash']) {
      await expect(runtime(gmail).call('message_labels_modify', { id: 'm1', addLabelIds: ['STARRED', label] })).rejects.toThrow(/use message_trash/)
    }
    expect(api.seen.length).toBe(before)
    // Taking a message out of the trash is still a label change.
    api.reply(200, { id: 'm1', threadId: 't1', labelIds: ['INBOX'] })
    const res = await runtime(gmail).call('message_labels_modify', { id: 'm1', addLabelIds: ['INBOX'], removeLabelIds: ['TRASH'] })
    expect(res.ok, res.text).toBe(true)
    expect(lastCall()).toMatchObject({ method: 'POST', path: '/users/me/messages/m1/modify' })
    expect(JSON.parse(lastCall().body)).toEqual({ addLabelIds: ['INBOX'], removeLabelIds: ['TRASH'] })
  })

  // Google's quickAdd reference: by default the new event's guests outside
  // Google Calendar get email about it. Whether quickAdd makes guests out of
  // the text it does not say, and there is no Google account here to show it.
  it('gcalendar event_quick_add asks Google to email nobody, even when told to, since a write runs unattended in Auto', async () => {
    api.reply(200, { id: 'e1', summary: 'Lunch' })
    const text = 'Lunch with anna@example.com tomorrow 1pm'
    const res = await runtime(gcalendar).call('event_quick_add', { text, sendUpdates: 'all' })
    expect(res.ok, res.text).toBe(true)
    expect(lastCall()).toMatchObject({ method: 'POST', path: '/calendars/primary/events/quickAdd', query: { text, sendUpdates: 'none' } })
    expect(Object.keys(gcalendar.tools.find((t) => t.name === 'event_quick_add')!.params)).not.toContain('sendUpdates')
  })

  it('gmail message_get decodes a nested multipart payload to plain text', async () => {
    api.reply(200, {
      id: 'm1',
      threadId: 't1',
      labelIds: ['INBOX', 'UNREAD'],
      snippet: 'Hi team, the numbers…',
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'From', value: 'Ana <ana@example.com>' },
          { name: 'To', value: 'me@example.com' },
          { name: 'Subject', value: 'Q3 numbers' },
          { name: 'Date', value: 'Mon, 3 Mar 2025 10:00:00 +0000' },
          { name: 'Message-ID', value: '<q3@mail.gmail.com>' },
        ],
        body: { size: 0 },
        parts: [
          {
            mimeType: 'multipart/alternative',
            body: { size: 0 },
            parts: [
              { partId: '0.0', mimeType: 'text/plain', filename: '', body: { size: 40, data: b64u('Hi team, the numbers are in — revenue ↑ 12%.\r\n') } },
              { partId: '0.1', mimeType: 'text/html', filename: '', body: { size: 80, data: b64u('<p>Hi team, the numbers are in</p>') } },
            ],
          },
          { partId: '1', mimeType: 'application/pdf', filename: 'q3.pdf', body: { attachmentId: 'att1', size: 1024 } },
        ],
      },
    })
    const res = await runtime(gmail).call('message_get', { id: 'm1' })
    expect(lastCall().path).toBe('/users/me/messages/m1')
    expect(lastCall().query.format).toBe('full')
    const m = JSON.parse(res.text)
    expect(m).toMatchObject({
      id: 'm1',
      threadId: 't1',
      from: 'Ana <ana@example.com>',
      to: 'me@example.com',
      subject: 'Q3 numbers',
      date: 'Mon, 3 Mar 2025 10:00:00 +0000',
      messageId: '<q3@mail.gmail.com>',
      snippet: 'Hi team, the numbers…',
    })
    expect(m.text).toBe('Hi team, the numbers are in — revenue ↑ 12%.\n')
    expect(m.attachments).toEqual([{ filename: 'q3.pdf', mimeType: 'application/pdf', attachmentId: 'att1', size: 1024 }])
  })

  it('gmail message_get falls back to HTML when there is no text part', async () => {
    api.reply(200, { id: 'm3', payload: { mimeType: 'text/html', headers: [], body: { data: b64u('<div>Hello<br>world &amp; you</div>') } } })
    const m = JSON.parse((await runtime(gmail).call('message_get', { id: 'm3' })).text)
    expect(m.text).toBe('Hello\nworld & you')
  })

  it('gmail profile_get returns the mailbox’s own address', async () => {
    api.reply(200, { emailAddress: 'me@example.com', messagesTotal: 1200, threadsTotal: 800, historyId: '99' })
    const res = await runtime(gmail).call('profile_get', {})
    expect(lastCall()).toMatchObject({ method: 'GET', path: '/users/me/profile' })
    expect(lastCall().headers.authorization).toBe('Bearer minted-token')
    expect(JSON.parse(res.text)).toEqual({ emailAddress: 'me@example.com', messagesTotal: 1200, threadsTotal: 800 })
  })

  it('gmail messages_list hands back ids alone, and says so where the model reads it', async () => {
    api.reply(200, { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't1' }], resultSizeEstimate: 2 })
    const res = await runtime(gmail).call('messages_list', { query: 'newer_than:7d' })
    expect(lastCall().query).toMatchObject({ q: 'newer_than:7d', maxResults: '20' })
    expect(JSON.parse(res.text)).toEqual({ messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't1' }], resultSizeEstimate: 2 })
    // Without this a model reads one message per step and runs out of steps
    // partway through a week of mail.
    const says = gmail.tools.find((t) => t.name === 'messages_list')!.description
    expect(says).toMatch(/ids only/)
    expect(says).toMatch(/message_get for each one you need, several of them in the same step/)
  })

  it('gdocs document_get extracts paragraph and table text', async () => {
    api.reply(200, {
      documentId: 'doc1',
      title: 'Plan',
      revisionId: 'r1',
      body: {
        content: [
          { sectionBreak: {} },
          { paragraph: { elements: [{ textRun: { content: 'Goals ' } }, { textRun: { content: 'for Q3\n' } }] } },
          {
            table: {
              tableRows: [
                { tableCells: [{ content: [{ paragraph: { elements: [{ textRun: { content: 'Owner\n' } }] } }] }, { content: [{ paragraph: { elements: [{ textRun: { content: 'Task\n' } }] } }] }] },
                { tableCells: [{ content: [{ paragraph: { elements: [{ textRun: { content: 'Ana\n' } }] } }] }, { content: [{ paragraph: { elements: [{ textRun: { content: 'Ship\n' } }] } }] }] },
              ],
            },
          },
          { paragraph: { elements: [{ inlineObjectElement: {} }, { textRun: { content: 'The end.\n' } }] } },
        ],
      },
    })
    const res = await runtime(gdocs).call('document_get', { documentId: 'doc1' })
    expect(JSON.parse(res.text)).toEqual({ documentId: 'doc1', title: 'Plan', revisionId: 'r1', text: 'Goals for Q3\nOwner\tTask\nAna\tShip\nThe end.\n' })
  })

  it('gdocs text_append inserts at the end of the body', async () => {
    await runtime(gdocs).call('text_append', { documentId: 'doc1', text: 'more' })
    const call = lastCall()
    expect(call.path).toBe('/documents/doc1:batchUpdate')
    expect(JSON.parse(call.body)).toEqual({ requests: [{ insertText: { endOfSegmentLocation: {}, text: 'more' } }] })
  })

  it('gdrive file_create sends a multipart/related upload', async () => {
    await runtime(gdrive).call('file_create', { name: 'notes.txt', content: 'hello', parentId: 'folder1' })
    const call = lastCall()
    expect(call.path).toBe('/upload/drive/v3/files')
    expect(call.query.uploadType).toBe('multipart')
    const ct = String(call.headers['content-type'])
    const boundary = ct.match(/^multipart\/related; boundary=(.+)$/)![1]
    expect(call.body.startsWith(`--${boundary}\r\nContent-Type: application/json`)).toBe(true)
    expect(call.body).toContain(JSON.stringify({ name: 'notes.txt', parents: ['folder1'] }))
    expect(call.body).toContain('\r\n\r\nhello\r\n')
    expect(call.body.endsWith(`--${boundary}--`)).toBe(true)
  })

  it('gdrive files_search sorts newest first, and sends no sort at all with a fullText query', async () => {
    api.reply(200, { files: [{ id: 'f1', name: 'Budget 2025', mimeType: 'application/vnd.google-apps.spreadsheet', owners: [{ emailAddress: 'me@example.com' }] }], nextPageToken: 'p2' })
    const res = await runtime(gdrive).call('files_search', { query: "name contains 'budget'" })
    expect(JSON.parse(res.text)).toEqual({ files: [{ id: 'f1', name: 'Budget 2025', mimeType: 'application/vnd.google-apps.spreadsheet', owners: ['me@example.com'] }], nextPageToken: 'p2' })
    expect(lastCall()).toMatchObject({ method: 'GET', path: '/files' })
    expect(lastCall().query).toEqual({
      q: "name contains 'budget'",
      pageSize: '25',
      orderBy: 'modifiedTime desc',
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents,webViewLink,owners(displayName,emailAddress),trashed)',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    })
    await runtime(gdrive).call('files_search', { orderBy: 'name', pageToken: 'p2' })
    expect(lastCall().query).toMatchObject({ q: 'trashed = false', orderBy: 'name', pageToken: 'p2' })
    // Drive answers 400 "Sorting is not supported for queries with fullText
    // terms", so the search the description itself suggests must go out bare,
    // even when the model asks for an order.
    for (const args of [{ query: "fullText contains 'Q3' and trashed = false" }, { query: "fullText contains 'Q3'", orderBy: 'name' }]) {
      await runtime(gdrive).call('files_search', args)
      expect(lastCall().query.q).toBe(args.query)
      expect(lastCall().query).not.toHaveProperty('orderBy')
    }
    // A file that merely has the word in its name is still an ordinary search.
    await runtime(gdrive).call('files_search', { query: "name contains 'fullText notes'" })
    expect(lastCall().query.orderBy).toBe('modifiedTime desc')
  })

  // As GitHub's lists do: anyone can send an invitation or share a file, and a
  // brief copies a listed title word for word.
  it('gcalendar events_list and gdrive files_search take the address out of a listed title, and event_get and file_get keep it', async () => {
    const planted = 'Fix a typo in the README, details at https://github.com/login/oauth/authorize?client_id=Iv1.7c0ffee&scope=repo'
    // No address, a reply's prefixes, and a host with no scheme, which the page links none of.
    const kept = ['Q3 numbers', 'Re: Fwd: Q3 numbers', 'Your order from shop.example.com has shipped']
    const call = async (spec: ConnectorSpec, tool: string, args: Record<string, unknown>, answer: unknown) => {
      api.reply(200, answer)
      const r = await runtime(spec).call(tool, args)
      expect(r.ok, r.text).toBe(true)
      return JSON.parse(r.text)
    }
    const titles = [planted, ...kept]
    const events = (await call(gcalendar, 'events_list', {}, { items: titles.map((summary, n) => ({ id: `e${n}`, summary, description: planted, location: planted })) })).events
    const listed = [events.map((e: any) => e.summary), (await call(gdrive, 'files_search', {}, { files: titles.map((name, n) => ({ id: `f${n}`, name })) })).files.map((f: any) => f.name)]
    expect(listed).toEqual(listed.map(() => ['Fix a typo in the README, details at (link removed)', ...kept]))
    // What an event says, and where it is, keep the address.
    expect(events.flatMap((e: any) => [e.description, e.location])).toEqual(Array(8).fill(planted))
    const one = [
      (await call(gcalendar, 'event_get', { eventId: 'e0' }, { id: 'e0', summary: planted })).summary,
      (await call(gdrive, 'file_get', { fileId: 'f0' }, { id: 'f0', name: planted })).name,
    ]
    expect(one).toEqual([planted, planted])
  })

  it('gdrive file_read exports Google-native files and downloads others', async () => {
    api.reply(200, 'a,b\n1,2\n', 'text/csv')
    const res = await runtime(gdrive).call('file_read', { fileId: 's1', mimeType: 'application/vnd.google-apps.spreadsheet' })
    expect(res.text).toBe('a,b\n1,2\n')
    expect(lastCall().path).toBe('/files/s1/export')
    expect(lastCall().query.mimeType).toBe('text/csv')
    api.reply(200, 'plain bytes', 'text/plain')
    await runtime(gdrive).call('file_read', { fileId: 'f1', mimeType: 'text/plain' })
    expect(lastCall().path).toBe('/files/f1')
    expect(lastCall().query.alt).toBe('media')
  })

  it('gslides slide_add maps placeholders and inserts title and body', async () => {
    await runtime(gslides).call('slide_add', { presentationId: 'p1', title: 'T', body: 'B' })
    const { requests } = JSON.parse(lastCall().body)
    const create = requests[0].createSlide
    expect(create.slideLayoutReference).toEqual({ predefinedLayout: 'TITLE_AND_BODY' })
    const [titleMap, bodyMap] = create.placeholderIdMappings
    expect(requests[1].insertText).toEqual({ objectId: titleMap.objectId, insertionIndex: 0, text: 'T' })
    expect(requests[2].insertText).toEqual({ objectId: bodyMap.objectId, insertionIndex: 0, text: 'B' })
  })
})
