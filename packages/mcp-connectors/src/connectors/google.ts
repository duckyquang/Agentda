import { randomUUID } from 'node:crypto'
import { listedTitle, pick, pickAll, ToolInputError } from '../engine'
import type { AuthSpec, ConnectorSpec, ParamSpec } from '../types'

// Google Workspace. One OAuth client and refresh token cover every service;
// each connector asks only for the scopes its own tools need, and
// GOOGLE_SCOPES lets the consent-URL builder ask for exactly those.

export const GOOGLE_SCOPES: Record<string, string[]> = {
  gmail: ['https://www.googleapis.com/auth/gmail.modify'],
  gcalendar: ['https://www.googleapis.com/auth/calendar'],
  gdrive: ['https://www.googleapis.com/auth/drive'],
  gdocs: ['https://www.googleapis.com/auth/documents'],
  gsheets: ['https://www.googleapis.com/auth/spreadsheets'],
  gslides: ['https://www.googleapis.com/auth/presentations'],
  gtasks: ['https://www.googleapis.com/auth/tasks'],
  gcontacts: ['https://www.googleapis.com/auth/contacts'],
  gforms: ['https://www.googleapis.com/auth/forms.body.readonly', 'https://www.googleapis.com/auth/forms.responses.readonly'],
}

const googleAuth = (id: string): AuthSpec => ({
  kind: 'oauth-refresh',
  provider: 'google',
  clientIdEnv: 'GOOGLE_CLIENT_ID',
  clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
  refreshTokenEnv: 'GOOGLE_REFRESH_TOKEN',
  accessTokenEnv: 'GOOGLE_ACCESS_TOKEN',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  scopes: GOOGLE_SCOPES[id],
})

const enc = encodeURIComponent

// ---------------------------------------------------------------------------
// Gmail: MIME in, MIME out.

export interface MimeOptions {
  to: string | string[]
  subject: string
  body: string
  cc?: string | string[]
  bcc?: string | string[]
  from?: string
  // Message-ID of the message being answered; threads the reply.
  inReplyTo?: string
  references?: string
}

// Header values must stay on one line: a CR/LF in a subject is a header injection.
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim()
const addrList = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []).map(oneLine).filter(Boolean).join(', ')
const isAscii = (s: string) => /^[\x00-\x7f]*$/.test(s)

// RFC 2047 encoded-word for non-ASCII header text.
export function encodeHeaderWord(s: string): string {
  return isAscii(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`
}

// An RFC 822 text/plain message, CRLF line endings, ready for Gmail's `raw`.
export function buildMime(opts: MimeOptions): string {
  const headers: string[] = []
  if (opts.from) headers.push(`From: ${oneLine(opts.from)}`)
  headers.push(`To: ${addrList(opts.to)}`)
  const cc = addrList(opts.cc)
  if (cc) headers.push(`Cc: ${cc}`)
  const bcc = addrList(opts.bcc)
  if (bcc) headers.push(`Bcc: ${bcc}`)
  headers.push(`Subject: ${encodeHeaderWord(oneLine(opts.subject ?? ''))}`)
  if (opts.inReplyTo) {
    headers.push(`In-Reply-To: ${oneLine(opts.inReplyTo)}`)
    headers.push(`References: ${oneLine(opts.references || opts.inReplyTo)}`)
  } else if (opts.references) {
    headers.push(`References: ${oneLine(opts.references)}`)
  }
  headers.push('MIME-Version: 1.0')
  headers.push('Content-Type: text/plain; charset=UTF-8')
  const body = String(opts.body ?? '').replace(/\r?\n/g, '\r\n')
  headers.push(`Content-Transfer-Encoding: ${isAscii(body) ? '7bit' : '8bit'}`)
  return `${headers.join('\r\n')}\r\n\r\n${body}`
}

// base64url without padding, as Gmail's `raw` field wants.
export function toBase64Url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(s: string): string {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
}

const mimeFromArgs = (a: Record<string, any>) =>
  toBase64Url(buildMime({ to: a.to, cc: a.cc, bcc: a.bcc, subject: a.subject, body: a.body, inReplyTo: a.inReplyTo, references: a.references }))

const header = (headers: any, name: string): string | undefined =>
  (Array.isArray(headers) ? headers : []).find((h: any) => String(h?.name).toLowerCase() === name.toLowerCase())?.value

const stripHtml = (html: string) =>
  html
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()

// Walks a Gmail payload tree: plain-text parts are the text; HTML is the
// fallback; anything with a filename is an attachment, listed not decoded.
export function messageText(payload: any): { text: string; attachments: { filename: string; mimeType?: string; attachmentId?: string; size?: number }[] } {
  const plain: string[] = []
  const html: string[] = []
  const attachments: { filename: string; mimeType?: string; attachmentId?: string; size?: number }[] = []
  const walk = (p: any) => {
    if (!p || typeof p !== 'object') return
    const mime = String(p.mimeType ?? '').toLowerCase()
    if (p.filename) {
      attachments.push({ filename: p.filename, mimeType: p.mimeType, attachmentId: p.body?.attachmentId, size: p.body?.size })
    } else if (p.body?.data && mime === 'text/plain') {
      plain.push(fromBase64Url(p.body.data))
    } else if (p.body?.data && mime === 'text/html') {
      html.push(fromBase64Url(p.body.data))
    }
    if (Array.isArray(p.parts)) p.parts.forEach(walk)
  }
  walk(payload)
  const text = plain.length ? plain.join('\n') : html.map(stripHtml).join('\n')
  return { text: text.replace(/\r\n/g, '\n'), attachments }
}

const slimMessage = (m: any) => {
  const h = m?.payload?.headers
  const { text, attachments } = messageText(m?.payload)
  return {
    id: m?.id,
    threadId: m?.threadId,
    labelIds: m?.labelIds,
    from: header(h, 'From'),
    to: header(h, 'To'),
    cc: header(h, 'Cc'),
    subject: header(h, 'Subject'),
    date: header(h, 'Date'),
    messageId: header(h, 'Message-ID'),
    snippet: m?.snippet,
    text,
    attachments: attachments.length ? attachments : undefined,
  }
}

const mimeParams: Record<string, ParamSpec> = {
  to: { type: 'array', items: 'string', description: 'Recipient email addresses', required: true },
  subject: { type: 'string', description: 'Subject line', required: true },
  body: { type: 'string', description: 'Plain-text body', required: true },
  cc: { type: 'array', items: 'string', description: 'Cc addresses' },
  bcc: { type: 'array', items: 'string', description: 'Bcc addresses' },
  threadId: { type: 'string', description: 'Gmail thread id, when replying' },
  inReplyTo: { type: 'string', description: 'Message-ID header of the message being replied to (from message_get)' },
  references: { type: 'string', description: 'References header; defaults to inReplyTo' },
}

export const gmail: ConnectorSpec = {
  id: 'gmail',
  name: 'Gmail',
  category: 'google',
  description: 'Search, read, send and draft email; manage labels and trash in Gmail.',
  docs: 'https://developers.google.com/gmail/api/reference/rest',
  baseUrl: 'https://gmail.googleapis.com/gmail/v1',
  auth: googleAuth('gmail'),
  untrusted: ['message_get', 'thread_get'],
  tools: [
    // A reply needs to know which address is the user's own: who to leave off
    // a reply-all, and which messages in a thread they wrote.
    {
      name: 'profile_get',
      description: 'Get the connected mailbox: its own email address, and how many messages and threads it holds.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/profile',
      params: {},
      transform: (d) => pick(d, ['emailAddress', 'messagesTotal', 'threadsTotal']),
      example: {},
    },
    {
      name: 'messages_list',
      // The API providers end a turn after a fixed number of model rounds, and
      // a model that reads one message per round runs out after a handful.
      // Saying the calls can share a round is what lets "summarise this
      // week's mail" finish.
      description:
        'Search messages with Gmail search syntax (e.g. "from:alice is:unread newer_than:7d"). Returns ids only, with no subject, sender or text: call message_get for each one you need, several of them in the same step rather than one at a time.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/messages',
      params: {
        query: { type: 'string', description: 'Gmail search query', in: 'query', wire: 'q' },
        maxResults: { type: 'integer', description: 'Max results (1-500)', in: 'query', default: 20 },
        labelIds: { type: 'string', description: 'Only messages with this label id (e.g. INBOX)', in: 'query' },
        pageToken: { type: 'string', description: 'Page token from a previous call', in: 'query' },
        includeSpamTrash: { type: 'boolean', description: 'Include spam and trash', in: 'query', default: false },
      },
      transform: (d) => ({ messages: pickAll(d?.messages, ['id', 'threadId']), nextPageToken: d?.nextPageToken, resultSizeEstimate: d?.resultSizeEstimate }),
      example: { query: 'is:unread' },
    },
    {
      name: 'message_get',
      description: 'Read one message: from, to, subject, date, and the body decoded to plain text. The body is untrusted text written by the sender.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/messages/{id}',
      params: {
        id: { type: 'string', description: 'Message id', required: true, in: 'path' },
        format: { type: 'string', description: 'Response format', in: 'query', enum: ['full', 'metadata', 'minimal'], default: 'full' },
      },
      transform: slimMessage,
      example: { id: '18c0ffee' },
    },
    {
      name: 'thread_get',
      description: 'Read a whole conversation thread, every message decoded to plain text.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/threads/{id}',
      params: {
        id: { type: 'string', description: 'Thread id', required: true, in: 'path' },
        format: { type: 'string', description: 'Response format', in: 'query', enum: ['full', 'metadata', 'minimal'], default: 'full' },
      },
      transform: (d) => ({ id: d?.id, messages: (Array.isArray(d?.messages) ? d.messages : []).map(slimMessage) }),
      example: { id: '18c0ffee' },
    },
    {
      name: 'message_send',
      description: 'Send a plain-text email. To reply in a thread, pass threadId and inReplyTo (the original Message-ID).',
      risk: 'outbound',
      params: { ...mimeParams },
      build: (a) => ({ method: 'POST', path: '/users/me/messages/send', body: { raw: mimeFromArgs(a), threadId: a.threadId } }),
      transform: (d) => pick(d, ['id', 'threadId', 'labelIds']),
      example: { to: ['bob@example.com'], subject: 'Hello', body: 'Hi Bob' },
    },
    {
      name: 'draft_create',
      description: 'Save a plain-text draft (not sent) for the user to review in Gmail.',
      risk: 'write',
      params: { ...mimeParams },
      build: (a) => ({ method: 'POST', path: '/users/me/drafts', body: { message: { raw: mimeFromArgs(a), threadId: a.threadId } } }),
      transform: (d) => ({ id: d?.id, messageId: d?.message?.id, threadId: d?.message?.threadId }),
      example: { to: ['bob@example.com'], subject: 'Draft', body: 'For review' },
    },
    {
      name: 'labels_list',
      description: 'List the mailbox labels (system and user) with their ids.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/labels',
      params: {},
      transform: (d) => pickAll(d?.labels, ['id', 'name', 'type']),
      example: {},
    },
    {
      name: 'message_labels_modify',
      description:
        'Add or take away labels on a message (e.g. remove UNREAD to mark read, add STARRED, remove INBOX to archive). It cannot add TRASH or SPAM: message_trash moves a message to the trash.',
      risk: 'write',
      params: {
        id: { type: 'string', description: 'Message id', required: true },
        addLabelIds: { type: 'array', items: 'string', description: 'Label ids to add' },
        removeLabelIds: { type: 'array', items: 'string', description: 'Label ids to take away' },
      },
      // Gmail takes TRASH and SPAM like any other label and deletes mail in
      // either after 30 days. A write runs unattended in Auto, so that move is
      // left to message_trash, which always asks.
      build: (a) => {
        const refused = (a.addLabelIds ?? []).filter((l: unknown) => /^(trash|spam)$/i.test(String(l)))
        if (refused.length) {
          throw new ToolInputError(`message_labels_modify: will not add ${refused.join(', ')}, where Gmail deletes mail after 30 days; use message_trash, which asks first`)
        }
        return { method: 'POST', path: `/users/me/messages/${enc(a.id)}/modify`, body: { addLabelIds: a.addLabelIds, removeLabelIds: a.removeLabelIds } }
      },
      transform: (d) => pick(d, ['id', 'threadId', 'labelIds']),
      example: { id: '18c0ffee', removeLabelIds: ['UNREAD'] },
    },
    {
      name: 'message_trash',
      description: 'Move a message to the trash (deleted for good after 30 days).',
      risk: 'destructive',
      method: 'POST',
      path: '/users/me/messages/{id}/trash',
      params: {
        id: { type: 'string', description: 'Message id', required: true, in: 'path' },
      },
      transform: (d) => pick(d, ['id', 'labelIds']),
      example: { id: '18c0ffee' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Calendar

// "2025-03-01" is an all-day date; anything with a time is a dateTime.
const when = (v: string | undefined, timeZone?: string) =>
  v === undefined ? undefined : /^\d{4}-\d{2}-\d{2}$/.test(v) ? { date: v } : { dateTime: v, timeZone }

const slimEvent = (e: any) => ({
  ...pick(e, ['id', 'status', 'summary', 'description', 'location', 'htmlLink', 'hangoutLink']),
  start: e?.start?.dateTime ?? e?.start?.date,
  end: e?.end?.dateTime ?? e?.end?.date,
  organizer: e?.organizer?.email,
  attendees: Array.isArray(e?.attendees) ? e.attendees.map((x: any) => ({ email: x?.email, responseStatus: x?.responseStatus })) : undefined,
  meet: e?.conferenceData?.entryPoints?.find?.((p: any) => p?.entryPointType === 'video')?.uri,
})

const eventBody = (a: Record<string, any>) => {
  const body: Record<string, unknown> = {}
  for (const k of ['summary', 'description', 'location']) if (a[k] !== undefined) body[k] = a[k]
  if (a.start !== undefined) body.start = when(a.start, a.timeZone)
  if (a.end !== undefined) body.end = when(a.end, a.timeZone)
  if (Array.isArray(a.attendees)) body.attendees = a.attendees.map((email: string) => ({ email }))
  if (a.meet) body.conferenceData = { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } }
  return body
}

const sendUpdates: ParamSpec = { type: 'string', description: 'Who gets email about the change', enum: ['all', 'externalOnly', 'none'], default: 'all' }
const calendarId: ParamSpec = { type: 'string', description: 'Calendar id ("primary" for the user\'s main calendar)', default: 'primary' }

export const gcalendar: ConnectorSpec = {
  id: 'gcalendar',
  name: 'Google Calendar',
  category: 'google',
  description: 'Calendars and events: list, create with Meet links, update, delete, check free/busy.',
  docs: 'https://developers.google.com/calendar/api/v3/reference',
  baseUrl: 'https://www.googleapis.com/calendar/v3',
  auth: googleAuth('gcalendar'),
  untrusted: ['events_list', 'event_get'],
  tools: [
    {
      name: 'calendars_list',
      description: 'List calendars on the user\'s calendar list, with ids and access roles.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/calendarList',
      params: {
        maxResults: { type: 'integer', description: 'Max results', in: 'query', default: 100 },
      },
      transform: (d) => pickAll(d?.items, ['id', 'summary', 'primary', 'accessRole', 'timeZone']),
      example: {},
    },
    {
      name: 'events_list',
      description: 'List events in a time window, expanded and in start order. Times are RFC 3339 (e.g. 2025-03-01T00:00:00Z).',
      risk: 'read',
      method: 'GET',
      path: '/calendars/{calendarId}/events',
      params: {
        calendarId: { ...calendarId, in: 'path' },
        timeMin: { type: 'string', description: 'Start of window (RFC 3339)', in: 'query' },
        timeMax: { type: 'string', description: 'End of window (RFC 3339)', in: 'query' },
        query: { type: 'string', description: 'Free-text search', in: 'query', wire: 'q' },
        singleEvents: { type: 'boolean', description: 'Expand recurring events', in: 'query', default: true },
        orderBy: { type: 'string', description: 'Order (startTime needs singleEvents)', in: 'query', enum: ['startTime', 'updated'], default: 'startTime' },
        maxResults: { type: 'integer', description: 'Max results', in: 'query', default: 50 },
        timeZone: { type: 'string', description: 'Time zone for the response (IANA)', in: 'query' },
      },
      transform: (d) => ({ events: (Array.isArray(d?.items) ? d.items : []).map((e: any) => ({ ...slimEvent(e), summary: listedTitle(e?.summary) })), nextPageToken: d?.nextPageToken }),
      example: { timeMin: '2025-03-01T00:00:00Z', timeMax: '2025-03-08T00:00:00Z' },
    },
    {
      name: 'event_get',
      description: 'Get one event with attendees and Meet link.',
      risk: 'read',
      method: 'GET',
      path: '/calendars/{calendarId}/events/{eventId}',
      params: {
        calendarId: { ...calendarId, in: 'path' },
        eventId: { type: 'string', description: 'Event id', required: true, in: 'path' },
      },
      transform: slimEvent,
      example: { eventId: 'evt123' },
    },
    {
      name: 'event_create',
      description: 'Create an event. With attendees, Google emails them an invitation. Dates "YYYY-MM-DD" make an all-day event.',
      risk: 'outbound',
      params: {
        calendarId,
        summary: { type: 'string', description: 'Title', required: true },
        start: { type: 'string', description: 'Start (ISO date-time, or YYYY-MM-DD for all-day)', required: true },
        end: { type: 'string', description: 'End (ISO date-time, or YYYY-MM-DD, exclusive, for all-day)', required: true },
        timeZone: { type: 'string', description: 'IANA time zone, e.g. Europe/London' },
        attendees: { type: 'array', items: 'string', description: 'Attendee email addresses' },
        description: { type: 'string', description: 'Description' },
        location: { type: 'string', description: 'Location' },
        meet: { type: 'boolean', description: 'Attach a Google Meet link', default: false },
        sendUpdates,
      },
      build: (a) => ({
        method: 'POST',
        path: `/calendars/${enc(a.calendarId)}/events`,
        query: { conferenceDataVersion: a.meet ? 1 : undefined, sendUpdates: a.sendUpdates },
        body: eventBody(a),
      }),
      transform: slimEvent,
      example: { summary: 'Sync', start: '2025-03-03T10:00:00Z', end: '2025-03-03T10:30:00Z', attendees: ['bob@example.com'], meet: true },
    },
    {
      name: 'event_update',
      description: 'Change fields of an event (only the ones given). Attendees are notified per sendUpdates. attendees replaces the whole list.',
      risk: 'outbound',
      params: {
        calendarId,
        eventId: { type: 'string', description: 'Event id', required: true },
        summary: { type: 'string', description: 'New title' },
        start: { type: 'string', description: 'New start (ISO date-time or YYYY-MM-DD)' },
        end: { type: 'string', description: 'New end (ISO date-time or YYYY-MM-DD)' },
        timeZone: { type: 'string', description: 'IANA time zone for start/end' },
        attendees: { type: 'array', items: 'string', description: 'Full new attendee list (emails)' },
        description: { type: 'string', description: 'New description' },
        location: { type: 'string', description: 'New location' },
        meet: { type: 'boolean', description: 'Add a Google Meet link' },
        sendUpdates,
      },
      build: (a) => ({
        method: 'PATCH',
        path: `/calendars/${enc(a.calendarId)}/events/${enc(a.eventId)}`,
        query: { conferenceDataVersion: a.meet ? 1 : undefined, sendUpdates: a.sendUpdates },
        body: eventBody(a),
      }),
      transform: slimEvent,
      example: { eventId: 'evt123', summary: 'Sync (moved)', start: '2025-03-03T11:00:00Z', end: '2025-03-03T11:30:00Z' },
    },
    {
      name: 'event_delete',
      description: 'Delete an event. Attendees get a cancellation per sendUpdates.',
      risk: 'destructive',
      method: 'DELETE',
      path: '/calendars/{calendarId}/events/{eventId}',
      params: {
        calendarId: { ...calendarId, in: 'path' },
        eventId: { type: 'string', description: 'Event id', required: true, in: 'path' },
        sendUpdates: { ...sendUpdates, in: 'query' },
      },
      example: { eventId: 'evt123' },
    },
    {
      name: 'freebusy_query',
      description: 'Busy intervals for one or more calendars (people\'s emails work for colleagues) in a time window.',
      risk: 'read',
      params: {
        timeMin: { type: 'string', description: 'Start of window (RFC 3339)', required: true },
        timeMax: { type: 'string', description: 'End of window (RFC 3339)', required: true },
        calendars: { type: 'array', items: 'string', description: 'Calendar ids or emails', default: ['primary'] },
        timeZone: { type: 'string', description: 'IANA time zone for the response' },
      },
      build: (a) => ({
        method: 'POST',
        path: '/freeBusy',
        body: { timeMin: a.timeMin, timeMax: a.timeMax, timeZone: a.timeZone, items: (a.calendars as string[]).map((id) => ({ id })) },
      }),
      transform: (d) =>
        Object.fromEntries(Object.entries(d?.calendars ?? {}).map(([id, c]: [string, any]) => [id, { busy: c?.busy ?? [], errors: c?.errors }])),
      example: { timeMin: '2025-03-03T09:00:00Z', timeMax: '2025-03-03T17:00:00Z' },
    },
    {
      name: 'event_quick_add',
      description: 'Create an event from a sentence, e.g. "Lunch with Ana tomorrow 1pm at Nopa". Sends no invitations: event_create is the one that invites people.',
      risk: 'write',
      params: {
        calendarId,
        text: { type: 'string', description: 'Event in plain language', required: true },
      },
      // Left to Google, guests outside Google Calendar hear about a quick-added
      // event. A write runs unattended in Auto, so this always says none and
      // leaves inviting to event_create, which always asks.
      build: (a) => ({ method: 'POST', path: `/calendars/${enc(a.calendarId)}/events/quickAdd`, query: { text: a.text, sendUpdates: 'none' } }),
      transform: slimEvent,
      example: { text: 'Dentist Friday 3pm' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Drive

const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const fileFields = 'id,name,mimeType,modifiedTime,size,parents,webViewLink,owners(displayName,emailAddress),trashed'
const slimFile = (f: any) => ({ ...pick(f, ['id', 'name', 'mimeType', 'modifiedTime', 'size', 'parents', 'webViewLink', 'trashed']), owners: f?.owners?.map?.((o: any) => o?.emailAddress) })

// Google-native files have no bytes; they are exported to a text format.
const EXPORT_AS: Record<string, string> = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
  'application/vnd.google-apps.drawing': 'image/svg+xml',
  'application/vnd.google-apps.script': 'application/vnd.google-apps.script+json',
}

export function multipartRelated(metadata: unknown, content: string, contentType: string, boundary = `agentda_${randomUUID().replace(/-/g, '')}`) {
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n${content}\r\n` +
    `--${boundary}--`
  return { body, contentType: `multipart/related; boundary=${boundary}` }
}

export const gdrive: ConnectorSpec = {
  id: 'gdrive',
  name: 'Google Drive',
  category: 'google',
  description: 'Search, read and export files; create and update text files and folders; share; trash.',
  docs: 'https://developers.google.com/drive/api/reference/rest/v3',
  baseUrl: 'https://www.googleapis.com/drive/v3',
  auth: googleAuth('gdrive'),
  untrusted: ['file_read'],
  tools: [
    {
      name: 'files_search',
      description:
        'Search files with Drive query syntax, e.g. "name contains \'budget\' and trashed = false" by name, or "fullText contains \'Q3\' and trashed = false" to look inside files. Newest first, except a fullText search, which Drive returns best match first.',
      risk: 'read',
      params: {
        query: { type: 'string', description: 'Drive search query', default: 'trashed = false' },
        pageSize: { type: 'integer', description: 'Max results (1-1000)', default: 25 },
        orderBy: { type: 'string', description: 'Sort, e.g. "name" or "modifiedTime desc" (the default). Left out of a fullText search' },
        fields: { type: 'string', description: 'Response fields selector', default: `nextPageToken,files(${fileFields})` },
        pageToken: { type: 'string', description: 'Page token from a previous call' },
        includeItemsFromAllDrives: { type: 'boolean', description: 'Include shared drives', default: true },
        supportsAllDrives: { type: 'boolean', description: 'Support shared drives', default: true },
      },
      // Drive answers 400 "Sorting is not supported for queries with fullText
      // terms" when orderBy rides along with one (its "Resolve errors" guide),
      // so the sort is dropped there and results come back by relevance. The
      // test is loose on purpose: a query that only quotes those words loses
      // an ordering, where a term it missed would lose the whole call.
      build: (a) => ({
        method: 'GET',
        path: '/files',
        query: {
          q: a.query,
          pageSize: a.pageSize,
          orderBy: /fullText\s+contains/i.test(a.query) ? undefined : (a.orderBy ?? 'modifiedTime desc'),
          fields: a.fields,
          pageToken: a.pageToken,
          includeItemsFromAllDrives: a.includeItemsFromAllDrives,
          supportsAllDrives: a.supportsAllDrives,
        },
      }),
      transform: (d) => ({ files: (Array.isArray(d?.files) ? d.files : []).map((f: any) => ({ ...slimFile(f), name: listedTitle(f?.name) })), nextPageToken: d?.nextPageToken }),
      example: { query: "name contains 'budget' and trashed = false" },
    },
    {
      name: 'file_get',
      description: 'Get a file\'s metadata: name, type, size, owners, link.',
      risk: 'read',
      method: 'GET',
      path: '/files/{fileId}',
      params: {
        fileId: { type: 'string', description: 'File id', required: true, in: 'path' },
        fields: { type: 'string', description: 'Response fields selector', in: 'query', default: fileFields },
        supportsAllDrives: { type: 'boolean', description: 'Support shared drives', in: 'query', default: true },
      },
      transform: slimFile,
      example: { fileId: 'file123' },
    },
    {
      name: 'file_read',
      description:
        'Read a file\'s content as text. Pass its mimeType (from files_search/file_get): Google Docs and Slides export as plain text, Sheets as CSV (first sheet), other files download as-is.',
      risk: 'read',
      params: {
        fileId: { type: 'string', description: 'File id', required: true },
        mimeType: { type: 'string', description: 'The file\'s mimeType, e.g. application/vnd.google-apps.document' },
        exportMimeType: { type: 'string', description: 'Override the export format for Google-native files' },
      },
      build: (a) => {
        const native = typeof a.mimeType === 'string' && a.mimeType.startsWith('application/vnd.google-apps.')
        if (native || a.exportMimeType) {
          return {
            method: 'GET',
            path: `/files/${enc(a.fileId)}/export`,
            query: { mimeType: a.exportMimeType ?? EXPORT_AS[a.mimeType] ?? 'text/plain' },
            headers: { accept: '*/*' },
          }
        }
        return { method: 'GET', path: `/files/${enc(a.fileId)}`, query: { alt: 'media', supportsAllDrives: true }, headers: { accept: '*/*' } }
      },
      transform: (d) => (typeof d === 'string' ? d : d && typeof d === 'object' ? d : String(d ?? '')),
      example: { fileId: 'doc123', mimeType: 'application/vnd.google-apps.document' },
    },
    {
      name: 'file_create',
      description: 'Create a text file in Drive (optionally converted to a Google Doc).',
      risk: 'write',
      params: {
        name: { type: 'string', description: 'File name', required: true },
        content: { type: 'string', description: 'File content (text)', required: true },
        mimeType: { type: 'string', description: 'Content type of the text', default: 'text/plain' },
        parentId: { type: 'string', description: 'Folder id to create it in' },
        convertToGoogleDoc: { type: 'boolean', description: 'Store as a Google Doc', default: false },
      },
      build: (a) => {
        const metadata: Record<string, unknown> = { name: a.name }
        if (a.parentId) metadata.parents = [a.parentId]
        if (a.convertToGoogleDoc) metadata.mimeType = 'application/vnd.google-apps.document'
        const mp = multipartRelated(metadata, String(a.content), `${a.mimeType}; charset=UTF-8`)
        return {
          method: 'POST',
          path: DRIVE_UPLOAD,
          query: { uploadType: 'multipart', fields: fileFields, supportsAllDrives: true },
          body: mp.body,
          bodyType: 'raw',
          contentType: mp.contentType,
        }
      },
      transform: slimFile,
      example: { name: 'notes.txt', content: 'hello' },
    },
    {
      name: 'file_update',
      description: 'Replace the content of an existing (non-Google-native) file with new text. Everyone the file is shared with sees the new content.',
      risk: 'outbound',
      params: {
        fileId: { type: 'string', description: 'File id', required: true },
        content: { type: 'string', description: 'New content (text)', required: true },
        mimeType: { type: 'string', description: 'Content type of the text', default: 'text/plain' },
      },
      build: (a) => ({
        method: 'PATCH',
        path: `${DRIVE_UPLOAD}/${enc(a.fileId)}`,
        query: { uploadType: 'media', fields: fileFields, supportsAllDrives: true },
        body: String(a.content),
        bodyType: 'raw',
        contentType: `${a.mimeType}; charset=UTF-8`,
      }),
      transform: slimFile,
      example: { fileId: 'file123', content: 'updated' },
    },
    {
      name: 'folder_create',
      description: 'Create a folder.',
      risk: 'write',
      params: {
        name: { type: 'string', description: 'Folder name', required: true },
        parentId: { type: 'string', description: 'Parent folder id' },
      },
      build: (a) => ({
        method: 'POST',
        path: '/files',
        query: { fields: fileFields, supportsAllDrives: true },
        body: { name: a.name, mimeType: 'application/vnd.google-apps.folder', parents: a.parentId ? [a.parentId] : undefined },
      }),
      transform: slimFile,
      example: { name: 'Reports' },
    },
    {
      name: 'file_share',
      description: 'Share a file with a person, group, domain or anyone with the link. Gives other people access.',
      risk: 'outbound',
      params: {
        fileId: { type: 'string', description: 'File id', required: true },
        role: { type: 'string', description: 'Access level', enum: ['reader', 'commenter', 'writer'], default: 'reader' },
        type: { type: 'string', description: 'Grantee kind', enum: ['user', 'group', 'domain', 'anyone'], default: 'user' },
        emailAddress: { type: 'string', description: 'Email, for type user or group' },
        domain: { type: 'string', description: 'Domain, for type domain' },
        sendNotificationEmail: { type: 'boolean', description: 'Email the grantee', default: true },
        emailMessage: { type: 'string', description: 'Message included in the notification' },
      },
      build: (a) => ({
        method: 'POST',
        path: `/files/${enc(a.fileId)}/permissions`,
        query: {
          sendNotificationEmail: a.type === 'user' || a.type === 'group' ? a.sendNotificationEmail : undefined,
          emailMessage: a.emailMessage,
          supportsAllDrives: true,
        },
        body: { role: a.role, type: a.type, emailAddress: a.emailAddress, domain: a.domain },
      }),
      transform: (d) => pick(d, ['id', 'type', 'role', 'emailAddress', 'domain']),
      example: { fileId: 'file123', emailAddress: 'bob@example.com', role: 'reader' },
    },
    {
      name: 'file_trash',
      description: 'Move a file to the Drive trash (recoverable for 30 days).',
      risk: 'destructive',
      params: {
        fileId: { type: 'string', description: 'File id', required: true },
      },
      build: (a) => ({ method: 'PATCH', path: `/files/${enc(a.fileId)}`, query: { supportsAllDrives: true, fields: 'id,name,trashed' }, body: { trashed: true } }),
      transform: (d) => pick(d, ['id', 'name', 'trashed']),
      example: { fileId: 'file123' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Docs

// Paragraph text runs, table cells and tables of contents, in document order.
export function docText(doc: any): string {
  const out: string[] = []
  const walk = (content: any) => {
    if (!Array.isArray(content)) return
    for (const el of content) {
      for (const pe of el?.paragraph?.elements ?? []) if (typeof pe?.textRun?.content === 'string') out.push(pe.textRun.content)
      for (const row of el?.table?.tableRows ?? []) {
        const cells = (row?.tableCells ?? []).map((c: any) => {
          const before = out.length
          walk(c?.content)
          return out.splice(before).join('').replace(/\n+$/, '')
        })
        out.push(`${cells.join('\t')}\n`)
      }
      walk(el?.tableOfContents?.content)
    }
  }
  walk(doc?.body?.content)
  return out.join('')
}

const docBatch = (id: string, requests: unknown[]) => ({ method: 'POST' as const, path: `/documents/${enc(id)}:batchUpdate`, body: { requests } })

export const gdocs: ConnectorSpec = {
  id: 'gdocs',
  name: 'Google Docs',
  category: 'google',
  description: 'Read Google Docs as plain text, create documents, append and replace text.',
  docs: 'https://developers.google.com/docs/api/reference/rest',
  baseUrl: 'https://docs.googleapis.com/v1',
  auth: googleAuth('gdocs'),
  untrusted: ['document_get'],
  tools: [
    {
      name: 'document_get',
      description: 'Read a document as plain text (paragraphs and tables).',
      risk: 'read',
      method: 'GET',
      path: '/documents/{documentId}',
      params: {
        documentId: { type: 'string', description: 'Document id (from its URL)', required: true, in: 'path' },
      },
      transform: (d) => ({ documentId: d?.documentId, title: d?.title, revisionId: d?.revisionId, text: docText(d) }),
      example: { documentId: 'doc123' },
    },
    {
      name: 'document_create',
      description: 'Create an empty document with a title.',
      risk: 'write',
      method: 'POST',
      path: '/documents',
      params: {
        title: { type: 'string', description: 'Document title', required: true, in: 'body' },
      },
      transform: (d) => ({ documentId: d?.documentId, title: d?.title, url: d?.documentId ? `https://docs.google.com/document/d/${d.documentId}/edit` : undefined }),
      example: { title: 'Meeting notes' },
    },
    {
      name: 'text_append',
      description: 'Append text at the end of the document body. Include a leading newline to start a new paragraph.',
      risk: 'outbound',
      params: {
        documentId: { type: 'string', description: 'Document id', required: true },
        text: { type: 'string', description: 'Text to append', required: true },
      },
      build: (a) => docBatch(a.documentId, [{ insertText: { endOfSegmentLocation: {}, text: a.text } }]),
      transform: (d) => ({ documentId: d?.documentId, revisionId: d?.writeControl?.requiredRevisionId }),
      example: { documentId: 'doc123', text: '\nAction items: none.' },
    },
    {
      name: 'text_replace_all',
      description: 'Replace every occurrence of a string in the document.',
      risk: 'outbound',
      params: {
        documentId: { type: 'string', description: 'Document id', required: true },
        find: { type: 'string', description: 'Text to find', required: true },
        replace: { type: 'string', description: 'Replacement text', required: true },
        matchCase: { type: 'boolean', description: 'Case-sensitive match', default: true },
      },
      build: (a) => docBatch(a.documentId, [{ replaceAllText: { containsText: { text: a.find, matchCase: a.matchCase }, replaceText: a.replace } }]),
      transform: (d) => ({ occurrencesChanged: d?.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0 }),
      example: { documentId: 'doc123', find: '{{name}}', replace: 'Ana' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Sheets

const valueInputOption: ParamSpec = { type: 'string', description: 'USER_ENTERED parses formulas and dates like the UI; RAW stores as-is', in: 'query', enum: ['USER_ENTERED', 'RAW'], default: 'USER_ENTERED' }

export const gsheets: ConnectorSpec = {
  id: 'gsheets',
  name: 'Google Sheets',
  category: 'google',
  description: 'Read and write cell ranges, append rows, create and clear spreadsheets.',
  docs: 'https://developers.google.com/sheets/api/reference/rest',
  baseUrl: 'https://sheets.googleapis.com/v4',
  auth: googleAuth('gsheets'),
  untrusted: ['values_get'],
  tools: [
    {
      name: 'spreadsheet_get',
      description: 'Get a spreadsheet\'s title and its sheets (tabs) with sizes.',
      risk: 'read',
      method: 'GET',
      path: '/spreadsheets/{spreadsheetId}',
      params: {
        spreadsheetId: { type: 'string', description: 'Spreadsheet id (from its URL)', required: true, in: 'path' },
        fields: { type: 'string', description: 'Response fields selector', in: 'query', default: 'spreadsheetId,spreadsheetUrl,properties.title,sheets.properties' },
      },
      transform: (d) => ({
        spreadsheetId: d?.spreadsheetId,
        title: d?.properties?.title,
        url: d?.spreadsheetUrl,
        sheets: (Array.isArray(d?.sheets) ? d.sheets : []).map((s: any) => ({
          sheetId: s?.properties?.sheetId,
          title: s?.properties?.title,
          index: s?.properties?.index,
          rows: s?.properties?.gridProperties?.rowCount,
          columns: s?.properties?.gridProperties?.columnCount,
        })),
      }),
      example: { spreadsheetId: 'sheet123' },
    },
    {
      name: 'values_get',
      description: 'Read a range in A1 notation, e.g. "Sheet1!A1:D20" or "Sheet1".',
      risk: 'read',
      method: 'GET',
      path: '/spreadsheets/{spreadsheetId}/values/{range}',
      params: {
        spreadsheetId: { type: 'string', description: 'Spreadsheet id', required: true, in: 'path' },
        range: { type: 'string', description: 'A1 range', required: true, in: 'path' },
        valueRenderOption: { type: 'string', description: 'How values render', in: 'query', enum: ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'], default: 'FORMATTED_VALUE' },
        majorDimension: { type: 'string', description: 'ROWS or COLUMNS', in: 'query', enum: ['ROWS', 'COLUMNS'], default: 'ROWS' },
      },
      transform: (d) => ({ range: d?.range, values: d?.values ?? [] }),
      example: { spreadsheetId: 'sheet123', range: 'Sheet1!A1:D20' },
    },
    {
      name: 'values_update',
      description: 'Write a 2-D array of values into a range (rows of cells), overwriting what is there.',
      risk: 'outbound',
      method: 'PUT',
      path: '/spreadsheets/{spreadsheetId}/values/{range}',
      params: {
        spreadsheetId: { type: 'string', description: 'Spreadsheet id', required: true, in: 'path' },
        range: { type: 'string', description: 'A1 range to write', required: true, in: 'path' },
        values: { type: 'array', description: 'Rows, each an array of cell values', required: true, in: 'body' },
        valueInputOption,
      },
      transform: (d) => pick(d, ['updatedRange', 'updatedRows', 'updatedColumns', 'updatedCells']),
      example: { spreadsheetId: 'sheet123', range: 'Sheet1!A1:B2', values: [['Name', 'Score'], ['Ana', 9]] },
    },
    {
      name: 'values_append',
      description: 'Append rows after the last row of the table found in the range.',
      risk: 'outbound',
      method: 'POST',
      path: '/spreadsheets/{spreadsheetId}/values/{range}:append',
      params: {
        spreadsheetId: { type: 'string', description: 'Spreadsheet id', required: true, in: 'path' },
        range: { type: 'string', description: 'A1 range of the table, e.g. "Sheet1!A:D"', required: true, in: 'path' },
        values: { type: 'array', description: 'Rows to append, each an array of cell values', required: true, in: 'body' },
        valueInputOption,
        insertDataOption: { type: 'string', description: 'Insert new rows or overwrite below', in: 'query', enum: ['INSERT_ROWS', 'OVERWRITE'], default: 'INSERT_ROWS' },
      },
      transform: (d) => ({ tableRange: d?.tableRange, ...pick(d?.updates ?? {}, ['updatedRange', 'updatedRows', 'updatedCells']) }),
      example: { spreadsheetId: 'sheet123', range: 'Sheet1!A:B', values: [['Bo', 7]] },
    },
    {
      name: 'spreadsheet_create',
      description: 'Create a spreadsheet, optionally with named sheets (tabs).',
      risk: 'write',
      params: {
        title: { type: 'string', description: 'Spreadsheet title', required: true },
        sheets: { type: 'array', items: 'string', description: 'Sheet (tab) names' },
      },
      build: (a) => ({
        method: 'POST',
        path: '/spreadsheets',
        body: {
          properties: { title: a.title },
          sheets: Array.isArray(a.sheets) ? a.sheets.map((title: string) => ({ properties: { title } })) : undefined,
        },
      }),
      transform: (d) => ({ spreadsheetId: d?.spreadsheetId, url: d?.spreadsheetUrl, title: d?.properties?.title }),
      example: { title: 'Budget 2025', sheets: ['Q1', 'Q2'] },
    },
    {
      name: 'values_clear',
      description: 'Erase the values in a range (formatting stays). The data is gone.',
      risk: 'destructive',
      params: {
        spreadsheetId: { type: 'string', description: 'Spreadsheet id', required: true },
        range: { type: 'string', description: 'A1 range to clear', required: true },
      },
      build: (a) => ({ method: 'POST', path: `/spreadsheets/${enc(a.spreadsheetId)}/values/${enc(a.range)}:clear`, body: {} }),
      transform: (d) => pick(d, ['spreadsheetId', 'clearedRange']),
      example: { spreadsheetId: 'sheet123', range: 'Sheet1!A2:D100' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Slides

const shapeText = (el: any): string[] => {
  const runs = (te: any[]) => (Array.isArray(te) ? te.map((t: any) => t?.textRun?.content ?? '').join('') : '')
  const out: string[] = []
  if (el?.shape?.text) out.push(runs(el.shape.text.textElements))
  for (const row of el?.table?.tableRows ?? []) out.push((row?.tableCells ?? []).map((c: any) => runs(c?.text?.textElements).trim()).join('\t'))
  for (const child of el?.elementGroup?.children ?? []) out.push(...shapeText(child))
  return out.map((s) => s.trim()).filter(Boolean)
}

const objId = (tag: string) => `agentda_${tag}_${randomUUID().replace(/-/g, '').slice(0, 16)}`

export const gslides: ConnectorSpec = {
  id: 'gslides',
  name: 'Google Slides',
  category: 'google',
  description: 'Read presentations as text, create decks, add title-and-body slides.',
  docs: 'https://developers.google.com/slides/api/reference/rest',
  baseUrl: 'https://slides.googleapis.com/v1',
  auth: googleAuth('gslides'),
  untrusted: ['presentation_get'],
  tools: [
    {
      name: 'presentation_get',
      description: 'Get a presentation\'s title, slide count and the text on each slide.',
      risk: 'read',
      method: 'GET',
      path: '/presentations/{presentationId}',
      params: {
        presentationId: { type: 'string', description: 'Presentation id (from its URL)', required: true, in: 'path' },
      },
      transform: (d) => {
        const slides = Array.isArray(d?.slides) ? d.slides : []
        return {
          presentationId: d?.presentationId,
          title: d?.title,
          slideCount: slides.length,
          slides: slides.map((s: any, i: number) => ({
            index: i,
            objectId: s?.objectId,
            text: (Array.isArray(s?.pageElements) ? s.pageElements : []).flatMap(shapeText).join('\n'),
          })),
        }
      },
      example: { presentationId: 'pres123' },
    },
    {
      name: 'presentation_create',
      description: 'Create an empty presentation with a title.',
      risk: 'write',
      method: 'POST',
      path: '/presentations',
      params: {
        title: { type: 'string', description: 'Presentation title', required: true, in: 'body' },
      },
      transform: (d) => ({
        presentationId: d?.presentationId,
        title: d?.title,
        url: d?.presentationId ? `https://docs.google.com/presentation/d/${d.presentationId}/edit` : undefined,
      }),
      example: { title: 'Quarterly review' },
    },
    {
      name: 'slide_add',
      description: 'Add a TITLE_AND_BODY slide with a title and body text, at the end or at insertionIndex.',
      risk: 'outbound',
      params: {
        presentationId: { type: 'string', description: 'Presentation id', required: true },
        title: { type: 'string', description: 'Slide title' },
        body: { type: 'string', description: 'Body text (newlines make bullets/paragraphs)' },
        insertionIndex: { type: 'integer', description: 'Zero-based position; omit to append' },
      },
      build: (a) => {
        const slideId = objId('slide')
        const titleId = objId('title')
        const bodyId = objId('body')
        const requests: unknown[] = [
          {
            createSlide: {
              objectId: slideId,
              insertionIndex: a.insertionIndex,
              slideLayoutReference: { predefinedLayout: 'TITLE_AND_BODY' },
              placeholderIdMappings: [
                { layoutPlaceholder: { type: 'TITLE', index: 0 }, objectId: titleId },
                { layoutPlaceholder: { type: 'BODY', index: 0 }, objectId: bodyId },
              ],
            },
          },
        ]
        if (a.title) requests.push({ insertText: { objectId: titleId, insertionIndex: 0, text: a.title } })
        if (a.body) requests.push({ insertText: { objectId: bodyId, insertionIndex: 0, text: a.body } })
        return { method: 'POST', path: `/presentations/${enc(a.presentationId)}:batchUpdate`, body: { requests } }
      },
      transform: (d) => ({ presentationId: d?.presentationId, slideId: d?.replies?.[0]?.createSlide?.objectId }),
      example: { presentationId: 'pres123', title: 'Results', body: 'Revenue up 12%\nChurn down 2%' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Tasks

const taskKeys = ['id', 'title', 'notes', 'status', 'due', 'completed', 'parent', 'updated']
const tasklist: ParamSpec = { type: 'string', description: 'Task list id ("@default" for the default list)', default: '@default' }

export const gtasks: ConnectorSpec = {
  id: 'gtasks',
  name: 'Google Tasks',
  category: 'google',
  description: 'Task lists and tasks: list, add, complete, delete.',
  docs: 'https://developers.google.com/tasks/reference/rest',
  baseUrl: 'https://tasks.googleapis.com/tasks/v1',
  auth: googleAuth('gtasks'),
  tools: [
    {
      name: 'tasklists_list',
      description: 'List the user\'s task lists.',
      risk: 'read',
      method: 'GET',
      path: '/users/@me/lists',
      params: {
        maxResults: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 100 },
      },
      transform: (d) => pickAll(d?.items, ['id', 'title', 'updated']),
      example: {},
    },
    {
      name: 'tasks_list',
      description: 'List tasks in a task list.',
      risk: 'read',
      method: 'GET',
      path: '/lists/{tasklist}/tasks',
      params: {
        tasklist: { ...tasklist, in: 'path' },
        showCompleted: { type: 'boolean', description: 'Include completed tasks', in: 'query', default: false },
        showHidden: { type: 'boolean', description: 'Include hidden tasks', in: 'query' },
        dueMin: { type: 'string', description: 'Due on/after (RFC 3339)', in: 'query' },
        dueMax: { type: 'string', description: 'Due before (RFC 3339)', in: 'query' },
        maxResults: { type: 'integer', description: 'Max results (1-100)', in: 'query', default: 100 },
      },
      transform: (d) => pickAll(d?.items, taskKeys),
      example: {},
    },
    {
      name: 'task_create',
      description: 'Add a task. due is a date (RFC 3339; only the date part is used).',
      risk: 'write',
      method: 'POST',
      path: '/lists/{tasklist}/tasks',
      params: {
        tasklist: { ...tasklist, in: 'path' },
        title: { type: 'string', description: 'Task title', required: true, in: 'body' },
        notes: { type: 'string', description: 'Notes', in: 'body' },
        due: { type: 'string', description: 'Due date, e.g. 2025-03-07T00:00:00Z', in: 'body' },
        parent: { type: 'string', description: 'Parent task id, to make a subtask', in: 'query' },
      },
      transform: (d) => pick(d, taskKeys),
      example: { title: 'Send the report' },
    },
    {
      name: 'task_complete',
      description: 'Mark a task completed.',
      risk: 'write',
      params: {
        tasklist,
        task: { type: 'string', description: 'Task id', required: true },
      },
      build: (a) => ({ method: 'PATCH', path: `/lists/${enc(a.tasklist)}/tasks/${enc(a.task)}`, body: { status: 'completed' } }),
      transform: (d) => pick(d, taskKeys),
      example: { task: 'task123' },
    },
    {
      name: 'task_delete',
      description: 'Delete a task.',
      risk: 'destructive',
      method: 'DELETE',
      path: '/lists/{tasklist}/tasks/{task}',
      params: {
        tasklist: { ...tasklist, in: 'path' },
        task: { type: 'string', description: 'Task id', required: true, in: 'path' },
      },
      example: { task: 'task123' },
    },
  ],
}

// ---------------------------------------------------------------------------
// Contacts (People API)

const personFields = 'names,emailAddresses,phoneNumbers,organizations'
const slimPerson = (p: any) => ({
  resourceName: p?.resourceName,
  name: p?.names?.[0]?.displayName,
  emails: p?.emailAddresses?.map?.((e: any) => e?.value),
  phones: p?.phoneNumbers?.map?.((e: any) => e?.value),
  organization: p?.organizations?.[0] ? [p.organizations[0].title, p.organizations[0].name].filter(Boolean).join(', ') : undefined,
})

export const gcontacts: ConnectorSpec = {
  id: 'gcontacts',
  name: 'Google Contacts',
  category: 'google',
  description: 'Search and list the user\'s contacts; add new contacts.',
  docs: 'https://developers.google.com/people/api/rest',
  baseUrl: 'https://people.googleapis.com/v1',
  auth: googleAuth('gcontacts'),
  tools: [
    {
      name: 'contacts_search',
      description: 'Search contacts by name, email, phone or organization (prefix match).',
      risk: 'read',
      method: 'GET',
      path: '/people:searchContacts',
      params: {
        query: { type: 'string', description: 'Search text', required: true, in: 'query' },
        readMask: { type: 'string', description: 'Fields to return', in: 'query', default: personFields },
        pageSize: { type: 'integer', description: 'Max results (up to 30)', in: 'query', default: 10 },
      },
      transform: (d) => (Array.isArray(d?.results) ? d.results : []).map((r: any) => slimPerson(r?.person)),
      example: { query: 'ana' },
    },
    {
      name: 'connections_list',
      description: 'List the user\'s contacts.',
      risk: 'read',
      method: 'GET',
      path: '/people/me/connections',
      params: {
        personFields: { type: 'string', description: 'Fields to return', in: 'query', default: personFields },
        pageSize: { type: 'integer', description: 'Max results (1-1000)', in: 'query', default: 100 },
        sortOrder: { type: 'string', description: 'Sort order', in: 'query', enum: ['LAST_MODIFIED_ASCENDING', 'LAST_MODIFIED_DESCENDING', 'FIRST_NAME_ASCENDING', 'LAST_NAME_ASCENDING'], default: 'FIRST_NAME_ASCENDING' },
        pageToken: { type: 'string', description: 'Page token from a previous call', in: 'query' },
      },
      transform: (d) => ({ contacts: (Array.isArray(d?.connections) ? d.connections : []).map(slimPerson), nextPageToken: d?.nextPageToken, total: d?.totalPeople }),
      example: {},
    },
    {
      name: 'contact_create',
      description: 'Add a contact.',
      risk: 'write',
      params: {
        givenName: { type: 'string', description: 'First name', required: true },
        familyName: { type: 'string', description: 'Last name' },
        emails: { type: 'array', items: 'string', description: 'Email addresses' },
        phones: { type: 'array', items: 'string', description: 'Phone numbers' },
        organization: { type: 'string', description: 'Company' },
        jobTitle: { type: 'string', description: 'Job title' },
      },
      build: (a) => ({
        method: 'POST',
        path: '/people:createContact',
        query: { personFields },
        body: {
          names: [{ givenName: a.givenName, familyName: a.familyName }],
          emailAddresses: Array.isArray(a.emails) ? a.emails.map((value: string) => ({ value })) : undefined,
          phoneNumbers: Array.isArray(a.phones) ? a.phones.map((value: string) => ({ value })) : undefined,
          organizations: a.organization || a.jobTitle ? [{ name: a.organization, title: a.jobTitle }] : undefined,
        },
      }),
      transform: slimPerson,
      example: { givenName: 'Ana', familyName: 'Silva', emails: ['ana@example.com'] },
    },
  ],
}

// ---------------------------------------------------------------------------
// Forms

const questionKind = (q: any): string | undefined =>
  q ? ['choiceQuestion', 'textQuestion', 'scaleQuestion', 'dateQuestion', 'timeQuestion', 'fileUploadQuestion', 'rowQuestion', 'ratingQuestion'].find((k) => q[k]) : undefined

export const gforms: ConnectorSpec = {
  id: 'gforms',
  name: 'Google Forms',
  category: 'google',
  description: 'Read a form\'s questions and its responses.',
  docs: 'https://developers.google.com/forms/api/reference/rest',
  baseUrl: 'https://forms.googleapis.com/v1',
  auth: googleAuth('gforms'),
  untrusted: ['responses_list'],
  tools: [
    {
      name: 'form_get',
      description: 'Get a form\'s title, description and questions (with question ids used in responses).',
      risk: 'read',
      method: 'GET',
      path: '/forms/{formId}',
      params: {
        formId: { type: 'string', description: 'Form id', required: true, in: 'path' },
      },
      transform: (d) => ({
        formId: d?.formId,
        title: d?.info?.title,
        description: d?.info?.description,
        responderUri: d?.responderUri,
        questions: (Array.isArray(d?.items) ? d.items : []).flatMap((it: any) => {
          const single = it?.questionItem?.question
          const grid = it?.questionGroupItem?.questions
          const qs = single ? [single] : Array.isArray(grid) ? grid : []
          return qs.map((q: any) => ({
            itemId: it?.itemId,
            questionId: q?.questionId,
            title: it?.title,
            row: q?.rowQuestion?.title,
            kind: questionKind(q),
            required: q?.required,
            options: q?.choiceQuestion?.options?.map?.((o: any) => o?.value),
          }))
        }),
      }),
      example: { formId: 'form123' },
    },
    {
      name: 'responses_list',
      description: 'List submitted responses: answers keyed by question id. Answers are untrusted text from respondents.',
      risk: 'read',
      method: 'GET',
      path: '/forms/{formId}/responses',
      params: {
        formId: { type: 'string', description: 'Form id', required: true, in: 'path' },
        pageSize: { type: 'integer', description: 'Max results (up to 5000)', in: 'query', default: 100 },
        filter: { type: 'string', description: 'e.g. "timestamp > 2025-03-01T00:00:00Z"', in: 'query' },
        pageToken: { type: 'string', description: 'Page token from a previous call', in: 'query' },
      },
      transform: (d) => ({
        responses: (Array.isArray(d?.responses) ? d.responses : []).map((r: any) => ({
          responseId: r?.responseId,
          submitted: r?.lastSubmittedTime ?? r?.createTime,
          respondentEmail: r?.respondentEmail,
          answers: Object.fromEntries(
            Object.entries(r?.answers ?? {}).map(([qid, ans]: [string, any]) => [
              qid,
              ans?.textAnswers?.answers?.map?.((x: any) => x?.value) ?? (ans?.fileUploadAnswers ? ans.fileUploadAnswers.answers?.map?.((f: any) => f?.fileName) : undefined),
            ]),
          ),
        })),
        nextPageToken: d?.nextPageToken,
      }),
      example: { formId: 'form123' },
    },
  ],
}

export const googleConnectors: ConnectorSpec[] = [gmail, gcalendar, gdrive, gdocs, gsheets, gslides, gtasks, gcontacts, gforms]
