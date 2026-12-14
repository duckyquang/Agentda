import { listedTitle, pick, pickAll } from '../engine'
import type { AuthSpec, ConnectorSpec, HttpRequest } from '../types'

// Microsoft 365 over Microsoft Graph v1.0. All five connectors share one
// app registration and one refresh token (`pnpm connect microsoft`); each asks
// only for the scopes its tools use when it refreshes.

const GRAPH = 'https://graph.microsoft.com/v1.0'

export const MS_SCOPES: Record<string, string[]> = {
  outlook: ['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send'],
  'outlook-calendar': ['offline_access', 'User.Read', 'Calendars.ReadWrite'],
  onedrive: ['offline_access', 'User.Read', 'Files.ReadWrite.All'],
  // ChannelMessage.Read.All needs admin consent in most tenants.
  teams: [
    'offline_access',
    'User.Read',
    'Team.ReadBasic.All',
    'Channel.ReadBasic.All',
    'ChannelMessage.Read.All',
    'ChannelMessage.Send',
    'Chat.ReadWrite',
    'ChatMessage.Send',
  ],
  sharepoint: ['offline_access', 'User.Read', 'Sites.Read.All', 'Files.Read.All'],
}

const msAuth = (id: string): AuthSpec => ({
  kind: 'oauth-refresh',
  provider: 'microsoft',
  clientIdEnv: 'MS_CLIENT_ID',
  clientSecretEnv: 'MS_CLIENT_SECRET',
  refreshTokenEnv: 'MS_REFRESH_TOKEN',
  accessTokenEnv: 'MS_ACCESS_TOKEN',
  tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  scopes: MS_SCOPES[id],
})

const enc = encodeURIComponent
// Graph lists come back as { value: [...], '@odata.nextLink' }.
const list = (d: any, keys: string[], slim?: (x: any) => unknown) => {
  const items = Array.isArray(d?.value) ? d.value : []
  return {
    items: slim ? items.map(slim) : pickAll(items, keys),
    more: d?.['@odata.nextLink'] ? true : undefined,
  }
}
const recipients = (xs: unknown): { emailAddress: { address: string } }[] | undefined =>
  Array.isArray(xs) && xs.length ? xs.map((a) => ({ emailAddress: { address: String(a) } })) : undefined
const addr = (r: any) => r?.emailAddress?.address
const addrs = (rs: any) => (Array.isArray(rs) ? rs.map(addr) : undefined)
const done = (what: string) => (d: any) => (d && typeof d === 'object' && Object.keys(d).length ? d : what)

// ---------------------------------------------------------------- Outlook Mail

const slimMessage = (m: any) => ({
  ...pick(m ?? {}, ['id', 'subject', 'receivedDateTime', 'isRead', 'hasAttachments', 'bodyPreview', 'webLink', 'conversationId']),
  from: addr(m?.from),
  to: addrs(m?.toRecipients),
})

const mailMessage = (a: Record<string, any>) => ({
  subject: a.subject,
  body: { contentType: a.html ? 'HTML' : 'Text', content: a.body ?? '' },
  toRecipients: recipients(a.to),
  ccRecipients: recipients(a.cc),
  bccRecipients: recipients(a.bcc),
})

const mailParams = {
  to: { type: 'array', items: 'string', description: 'Recipient email addresses', required: true },
  subject: { type: 'string', description: 'Subject line', required: true },
  body: { type: 'string', description: 'Message body', required: true },
  cc: { type: 'array', items: 'string', description: 'Cc addresses' },
  bcc: { type: 'array', items: 'string', description: 'Bcc addresses' },
  html: { type: 'boolean', description: 'Treat body as HTML rather than plain text', default: false },
} as const

export const outlook: ConnectorSpec = {
  id: 'outlook',
  name: 'Outlook Mail',
  category: 'microsoft',
  description: 'Read, search, send, reply to, draft, file and delete Outlook / Microsoft 365 mail.',
  docs: 'https://learn.microsoft.com/en-us/graph/api/resources/mail-api-overview',
  baseUrl: GRAPH,
  auth: msAuth('outlook'),
  untrusted: ['messages_list', 'message_get'],
  tools: [
    {
      name: 'messages_list',
      description:
        'List messages in a folder, newest first. Use `search` for free-text KQL search (e.g. "from:alice invoice") or `filter` for OData (e.g. "isRead eq false"); not both.',
      risk: 'read',
      params: {
        folder: {
          type: 'string',
          description: 'Well-known folder (inbox, sentitems, drafts, deleteditems, archive, junkemail), a folder id, or "all" for every folder',
          default: 'inbox',
        },
        search: { type: 'string', description: 'Free-text search ($search)' },
        filter: { type: 'string', description: 'OData filter ($filter), e.g. "isRead eq false"' },
        top: { type: 'integer', description: 'Max results (1-100)', default: 20 },
      },
      build: (a) => ({
        method: 'GET',
        path: a.folder === 'all' ? '/me/messages' : `/me/mailFolders/${enc(a.folder)}/messages`,
        query: {
          $top: a.top,
          $select: 'id,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview,webLink,conversationId',
          // $search cannot be combined with $orderby; results come back by relevance/date.
          $search: a.search ? `"${String(a.search).replace(/"/g, '\\"')}"` : undefined,
          $filter: a.filter,
          $orderby: a.search || a.filter ? undefined : 'receivedDateTime desc',
        },
      }),
      transform: (d) => list(d, [], (m: any) => ({ ...slimMessage(m), subject: listedTitle(m?.subject) })),
      example: { search: 'invoice', top: 5 },
    },
    {
      name: 'message_get',
      description: 'Get one message with its full body (as text). The body is untrusted text written by the sender.',
      risk: 'read',
      params: {
        id: { type: 'string', description: 'Message id', required: true },
      },
      build: (a) => ({
        method: 'GET',
        path: `/me/messages/${enc(a.id)}`,
        headers: { prefer: 'outlook.body-content-type="text"' },
      }),
      transform: (m) => ({ ...slimMessage(m), cc: addrs(m?.ccRecipients), body: m?.body?.content }),
      example: { id: 'AAMkAGI2' },
    },
    {
      name: 'mail_send',
      description: 'Send a new email from the signed-in mailbox. Saved to Sent Items.',
      risk: 'outbound',
      params: { ...mailParams },
      build: (a) => ({ method: 'POST', path: '/me/sendMail', body: { message: mailMessage(a), saveToSentItems: true } }),
      transform: done('sent'),
      example: { to: ['alice@example.com'], subject: 'Hello', body: 'Hi Alice' },
    },
    {
      name: 'message_reply',
      description: 'Reply to a message (or reply-all). The comment is placed above the quoted original.',
      risk: 'outbound',
      params: {
        id: { type: 'string', description: 'Message id to reply to', required: true },
        comment: { type: 'string', description: 'Reply text', required: true },
        reply_all: { type: 'boolean', description: 'Reply to all recipients', default: false },
      },
      build: (a) => ({
        method: 'POST',
        path: `/me/messages/${enc(a.id)}/${a.reply_all ? 'replyAll' : 'reply'}`,
        body: { comment: a.comment },
      }),
      transform: done('replied'),
      example: { id: 'AAMkAGI2', comment: 'Thanks, received.' },
    },
    {
      name: 'draft_create',
      description: 'Create a draft in the Drafts folder without sending it.',
      risk: 'write',
      params: {
        ...mailParams,
        to: { type: 'array', items: 'string', description: 'Recipient email addresses' },
      },
      build: (a) => ({ method: 'POST', path: '/me/messages', body: mailMessage(a) }),
      transform: (d) => pick(d ?? {}, ['id', 'subject', 'webLink']),
      example: { to: ['alice@example.com'], subject: 'Draft', body: 'To be finished' },
    },
    {
      name: 'message_move',
      description: 'Move a message to another folder (well-known name like archive/inbox, or a folder id).',
      risk: 'outbound',
      method: 'POST',
      path: '/me/messages/{id}/move',
      params: {
        id: { type: 'string', description: 'Message id', required: true, in: 'path' },
        destination: { type: 'string', description: 'Destination folder id or well-known name', required: true, in: 'body', wire: 'destinationId' },
      },
      transform: (d) => pick(d ?? {}, ['id', 'parentFolderId', 'subject']),
      example: { id: 'AAMkAGI2', destination: 'archive' },
    },
    {
      name: 'message_delete',
      description: 'Delete a message (moves it to Deleted Items).',
      risk: 'destructive',
      method: 'DELETE',
      path: '/me/messages/{id}',
      params: {
        id: { type: 'string', description: 'Message id', required: true, in: 'path' },
      },
      transform: done('deleted'),
      example: { id: 'AAMkAGI2' },
    },
  ],
}

// ------------------------------------------------------------ Outlook Calendar

const slimEvent = (e: any) => ({
  ...pick(e ?? {}, ['id', 'subject', 'isAllDay', 'isCancelled', 'showAs', 'webLink', 'bodyPreview']),
  start: e?.start?.dateTime,
  end: e?.end?.dateTime,
  timeZone: e?.start?.timeZone,
  location: e?.location?.displayName || undefined,
  organizer: addr(e?.organizer),
  attendees: Array.isArray(e?.attendees) ? e.attendees.map((x: any) => `${addr(x)} (${x?.status?.response ?? 'none'})`) : undefined,
  joinUrl: e?.onlineMeeting?.joinUrl,
})

const dt = (dateTime: unknown, timeZone: unknown) => (dateTime ? { dateTime, timeZone: timeZone || 'UTC' } : undefined)
const attendees = (xs: unknown, type = 'required') =>
  Array.isArray(xs) && xs.length ? xs.map((a) => ({ emailAddress: { address: String(a) }, type })) : undefined

const eventBody = (a: Record<string, any>) => ({
  subject: a.subject,
  body: a.body !== undefined ? { contentType: 'Text', content: a.body } : undefined,
  start: dt(a.start, a.time_zone),
  end: dt(a.end, a.time_zone),
  location: a.location !== undefined ? { displayName: a.location } : undefined,
  attendees: attendees(a.attendees),
  isAllDay: a.all_day,
  isOnlineMeeting: a.online_meeting,
  onlineMeetingProvider: a.online_meeting ? 'teamsForBusiness' : undefined,
})

const eventParams = {
  subject: { type: 'string', description: 'Event title' },
  start: { type: 'string', description: 'Start, local ISO date-time without offset, e.g. 2026-05-01T09:00:00' },
  end: { type: 'string', description: 'End, local ISO date-time without offset' },
  time_zone: { type: 'string', description: 'IANA or Windows time zone for start/end (default UTC)' },
  body: { type: 'string', description: 'Description (plain text)' },
  location: { type: 'string', description: 'Location display name' },
  attendees: { type: 'array', items: 'string', description: 'Attendee email addresses — Outlook emails each of them an invitation' },
  all_day: { type: 'boolean', description: 'All-day event (start/end must be midnights)' },
  online_meeting: { type: 'boolean', description: 'Attach a Teams meeting link' },
} as const

export const outlookCalendar: ConnectorSpec = {
  id: 'outlook-calendar',
  name: 'Outlook Calendar',
  category: 'microsoft',
  description: 'Read and manage Outlook / Microsoft 365 calendar events, invite people, and find meeting times.',
  docs: 'https://learn.microsoft.com/en-us/graph/api/resources/calendar',
  baseUrl: GRAPH,
  auth: msAuth('outlook-calendar'),
  untrusted: ['events_list', 'event_get'],
  tools: [
    {
      name: 'events_list',
      description: 'List events (recurring ones expanded) between two date-times, earliest first.',
      risk: 'read',
      method: 'GET',
      path: '/me/calendarView',
      params: {
        start: { type: 'string', description: 'Window start, ISO 8601 (e.g. 2026-05-01T00:00:00Z)', required: true, in: 'query', wire: 'startDateTime' },
        end: { type: 'string', description: 'Window end, ISO 8601', required: true, in: 'query', wire: 'endDateTime' },
        top: { type: 'integer', description: 'Max results', in: 'query', wire: '$top', default: 50 },
        orderby: { type: 'string', description: 'Sort order', in: 'query', wire: '$orderby', default: 'start/dateTime' },
      },
      transform: (d) => list(d, [], (e: any) => ({ ...slimEvent(e), subject: listedTitle(e?.subject) })),
      example: { start: '2026-05-01T00:00:00Z', end: '2026-05-08T00:00:00Z' },
    },
    {
      name: 'event_get',
      description: 'Get one event with attendees, responses, body and Teams join link.',
      risk: 'read',
      method: 'GET',
      path: '/me/events/{id}',
      params: {
        id: { type: 'string', description: 'Event id', required: true, in: 'path' },
      },
      transform: (e) => ({ ...slimEvent(e), body: e?.body?.content }),
      example: { id: 'AAMkAGE1' },
    },
    {
      name: 'event_create',
      description: 'Create an event. With attendees it sends invitations, so it reaches other people. Set online_meeting for a Teams link.',
      risk: 'outbound',
      params: {
        ...eventParams,
        subject: { ...eventParams.subject, required: true },
        start: { ...eventParams.start, required: true },
        end: { ...eventParams.end, required: true },
      },
      build: (a) => ({ method: 'POST', path: '/me/events', body: eventBody(a) }),
      transform: slimEvent,
      example: { subject: 'Sync', start: '2026-05-01T09:00:00', end: '2026-05-01T09:30:00', attendees: ['bob@example.com'], online_meeting: true },
    },
    {
      name: 'event_update',
      description: 'Change an event. If it has attendees, Outlook sends them the update.',
      risk: 'outbound',
      params: {
        id: { type: 'string', description: 'Event id', required: true },
        ...eventParams,
        attendees: { ...eventParams.attendees, description: 'Replaces the attendee list; new attendees get invitations' },
      },
      build: (a) => {
        const { id: _id, ...rest } = a
        return { method: 'PATCH', path: `/me/events/${enc(a.id)}`, body: eventBody(rest) }
      },
      transform: slimEvent,
      example: { id: 'AAMkAGE1', subject: 'Sync (moved)', start: '2026-05-01T10:00:00', end: '2026-05-01T10:30:00' },
    },
    {
      name: 'event_cancel',
      description: 'Cancel a meeting you organize: attendees get a cancellation with your comment, and it is removed.',
      risk: 'destructive',
      method: 'POST',
      path: '/me/events/{id}/cancel',
      params: {
        id: { type: 'string', description: 'Event id', required: true, in: 'path' },
        comment: { type: 'string', description: 'Message to attendees', in: 'body' },
      },
      transform: done('cancelled'),
      example: { id: 'AAMkAGE1', comment: 'Sorry, need to cancel.' },
    },
    {
      name: 'event_delete',
      description: 'Delete an event from your calendar (as organizer this also cancels it for attendees, without a comment).',
      risk: 'destructive',
      method: 'DELETE',
      path: '/me/events/{id}',
      params: {
        id: { type: 'string', description: 'Event id', required: true, in: 'path' },
      },
      transform: done('deleted'),
      example: { id: 'AAMkAGE1' },
    },
    {
      name: 'meeting_times_find',
      description: 'Suggest meeting slots when you and the attendees are free within a window. Read-only (a POST in Graph).',
      risk: 'read',
      params: {
        attendees: { type: 'array', items: 'string', description: 'Attendee email addresses', required: true },
        start: { type: 'string', description: 'Window start, local ISO date-time', required: true },
        end: { type: 'string', description: 'Window end, local ISO date-time', required: true },
        time_zone: { type: 'string', description: 'Time zone for the window (default UTC)', default: 'UTC' },
        duration_minutes: { type: 'integer', description: 'Meeting length in minutes', default: 30 },
        max_candidates: { type: 'integer', description: 'Max suggestions', default: 5 },
      },
      build: (a) => ({
        method: 'POST',
        path: '/me/findMeetingTimes',
        body: {
          attendees: attendees(a.attendees),
          timeConstraint: { activityDomain: 'work', timeSlots: [{ start: dt(a.start, a.time_zone), end: dt(a.end, a.time_zone) }] },
          meetingDuration: `PT${a.duration_minutes}M`,
          maxCandidates: a.max_candidates,
          returnSuggestionReasons: true,
        },
      }),
      transform: (d) => ({
        emptySuggestionsReason: d?.emptySuggestionsReason || undefined,
        suggestions: (Array.isArray(d?.meetingTimeSuggestions) ? d.meetingTimeSuggestions : []).map((s: any) => ({
          start: s?.meetingTimeSlot?.start?.dateTime,
          end: s?.meetingTimeSlot?.end?.dateTime,
          confidence: s?.confidence,
          reason: s?.suggestionReason,
        })),
      }),
      example: { attendees: ['bob@example.com'], start: '2026-05-01T09:00:00', end: '2026-05-01T17:00:00' },
    },
  ],
}

// --------------------------------------------------------------------- OneDrive

const slimItem = (i: any) => ({
  ...pick(i ?? {}, ['id', 'name', 'size', 'lastModifiedDateTime', 'webUrl']),
  folder: i?.folder ? true : undefined,
  childCount: i?.folder?.childCount,
  mimeType: i?.file?.mimeType,
  path: i?.parentReference?.path,
})

// Encodes a drive path segment by segment, keeping the slashes.
const drivePath = (p: string) =>
  String(p)
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map(enc)
    .join('/')

// Addresses a drive item by id, by path from root, or the root itself.
const itemRef = (a: Record<string, any>, drive = '/me/drive') =>
  a.item_id ? `${drive}/items/${enc(a.item_id)}` : a.path && drivePath(a.path) ? `${drive}/root:/${drivePath(a.path)}:` : `${drive}/root`

export const onedrive: ConnectorSpec = {
  id: 'onedrive',
  name: 'OneDrive',
  category: 'microsoft',
  description: 'Browse, search, read, upload, organize and share files in OneDrive for Business / personal.',
  docs: 'https://learn.microsoft.com/en-us/graph/api/resources/onedrive',
  baseUrl: GRAPH,
  auth: msAuth('onedrive'),
  untrusted: ['file_content', 'items_search'],
  tools: [
    {
      name: 'children_list',
      description: 'List the files and folders inside a folder (by item_id or path; root if neither).',
      risk: 'read',
      params: {
        item_id: { type: 'string', description: 'Folder item id' },
        path: { type: 'string', description: 'Folder path from the drive root, e.g. "Documents/Reports"' },
        top: { type: 'integer', description: 'Max results', default: 50 },
      },
      build: (a) => ({ method: 'GET', path: `${itemRef(a)}/children`, query: { $top: a.top } }),
      transform: (d) => list(d, [], slimItem),
      example: { path: 'Documents' },
    },
    {
      name: 'items_search',
      description: 'Search the drive by file name and content.',
      risk: 'read',
      params: {
        query: { type: 'string', description: 'Search text', required: true },
        top: { type: 'integer', description: 'Max results', default: 25 },
      },
      build: (a) => ({
        method: 'GET',
        path: `/me/drive/root/search(q='${enc(String(a.query).replace(/'/g, "''"))}')`,
        query: { $top: a.top },
      }),
      transform: (d) => list(d, [], slimItem),
      example: { query: 'budget' },
    },
    {
      name: 'item_get',
      description: 'Get metadata for a file or folder (by item_id or path).',
      risk: 'read',
      params: {
        item_id: { type: 'string', description: 'Item id' },
        path: { type: 'string', description: 'Path from the drive root' },
      },
      build: (a) => ({ method: 'GET', path: itemRef(a) }),
      transform: (i) => ({ ...slimItem(i), createdBy: i?.createdBy?.user?.displayName, lastModifiedBy: i?.lastModifiedBy?.user?.displayName }),
      example: { path: 'Documents/notes.txt' },
    },
    {
      name: 'file_content',
      description: 'Download a file as text (by item_id or path). Best for text, CSV, Markdown, JSON; binary files come back garbled.',
      risk: 'read',
      params: {
        item_id: { type: 'string', description: 'File item id' },
        path: { type: 'string', description: 'File path from the drive root' },
      },
      build: (a) => ({ method: 'GET', path: `${itemRef(a)}/content`, headers: { accept: '*/*' } }),
      example: { path: 'Documents/notes.txt' },
    },
    {
      name: 'file_upload',
      description: 'Create or overwrite a small (<4 MB) text file at a path.',
      risk: 'outbound',
      params: {
        path: { type: 'string', description: 'Destination path from the drive root, including file name', required: true },
        content: { type: 'string', description: 'File contents', required: true },
        content_type: { type: 'string', description: 'MIME type', default: 'text/plain' },
        conflict: { type: 'string', description: 'If the file exists', enum: ['replace', 'rename', 'fail'], default: 'replace' },
      },
      build: (a) => ({
        method: 'PUT',
        path: `/me/drive/root:/${drivePath(a.path)}:/content`,
        query: { '@microsoft.graph.conflictBehavior': a.conflict },
        body: a.content,
        bodyType: 'raw',
        contentType: a.content_type,
      }),
      transform: slimItem,
      example: { path: 'Documents/agentda.txt', content: 'hello' },
    },
    {
      name: 'folder_create',
      description: 'Create a folder inside a parent folder (by parent item_id or path; root if neither).',
      risk: 'write',
      params: {
        name: { type: 'string', description: 'New folder name', required: true },
        item_id: { type: 'string', description: 'Parent folder item id' },
        path: { type: 'string', description: 'Parent folder path from the drive root' },
      },
      build: (a) => ({
        method: 'POST',
        path: `${itemRef(a)}/children`,
        body: { name: a.name, folder: {}, '@microsoft.graph.conflictBehavior': 'rename' },
      }),
      transform: slimItem,
      example: { name: 'Reports', path: 'Documents' },
    },
    {
      name: 'item_share',
      description: 'Create a sharing link for a file or folder. "anonymous" links work for anyone who has them.',
      risk: 'outbound',
      params: {
        item_id: { type: 'string', description: 'Item id' },
        path: { type: 'string', description: 'Path from the drive root' },
        type: { type: 'string', description: 'Link permission', enum: ['view', 'edit'], default: 'view' },
        scope: { type: 'string', description: 'Who the link works for', enum: ['anonymous', 'organization', 'users'], default: 'organization' },
      },
      build: (a) => ({ method: 'POST', path: `${itemRef(a)}/createLink`, body: { type: a.type, scope: a.scope } }),
      transform: (d) => ({ id: d?.id, url: d?.link?.webUrl, type: d?.link?.type, scope: d?.link?.scope }),
      example: { path: 'Documents/notes.txt' },
    },
    {
      name: 'item_delete',
      description: 'Delete a file or folder (moves it to the recycle bin).',
      risk: 'destructive',
      params: {
        item_id: { type: 'string', description: 'Item id' },
        path: { type: 'string', description: 'Path from the drive root' },
      },
      build: (a) => {
        if (!a.item_id && !a.path) throw new Error('item_delete: give item_id or path (refusing to address the drive root)')
        return { method: 'DELETE', path: itemRef(a) }
      },
      transform: done('deleted'),
      example: { item_id: '01ABCDEF' },
    },
  ],
}

// ------------------------------------------------------------------------ Teams

const slimChatMessage = (m: any) => ({
  ...pick(m ?? {}, ['id', 'createdDateTime', 'webUrl', 'replyToId']),
  from: m?.from?.user?.displayName ?? m?.from?.application?.displayName,
  subject: m?.subject || undefined,
  body: m?.body?.content,
})

const teamsBody = (a: Record<string, any>) => ({ body: { contentType: a.html ? 'html' : 'text', content: a.content } })

export const teams: ConnectorSpec = {
  id: 'teams',
  name: 'Microsoft Teams',
  category: 'microsoft',
  description: 'Teams, channels and chats: read messages and post to channels and chats.',
  docs: 'https://learn.microsoft.com/en-us/graph/api/resources/teams-api-overview',
  baseUrl: GRAPH,
  auth: msAuth('teams'),
  untrusted: ['channel_messages', 'chat_messages'],
  tools: [
    {
      name: 'teams_list',
      description: 'List the teams you are a member of.',
      risk: 'read',
      method: 'GET',
      path: '/me/joinedTeams',
      params: {},
      transform: (d) => list(d, ['id', 'displayName', 'description']),
      example: {},
    },
    {
      name: 'channels_list',
      description: 'List channels in a team.',
      risk: 'read',
      method: 'GET',
      path: '/teams/{team_id}/channels',
      params: {
        team_id: { type: 'string', description: 'Team id', required: true, in: 'path' },
      },
      transform: (d) => list(d, ['id', 'displayName', 'description', 'membershipType', 'webUrl']),
      example: { team_id: 'team-1' },
    },
    {
      name: 'channel_messages',
      description: 'List recent top-level messages in a channel (needs ChannelMessage.Read.All, usually admin-consented).',
      risk: 'read',
      method: 'GET',
      path: '/teams/{team_id}/channels/{channel_id}/messages',
      params: {
        team_id: { type: 'string', description: 'Team id', required: true, in: 'path' },
        channel_id: { type: 'string', description: 'Channel id', required: true, in: 'path' },
        top: { type: 'integer', description: 'Max results (up to 50)', in: 'query', wire: '$top', default: 20 },
      },
      transform: (d) => list(d, [], slimChatMessage),
      example: { team_id: 'team-1', channel_id: '19:abc@thread.tacv2' },
    },
    {
      name: 'channel_message_send',
      description: 'Post a message to a channel, or reply in a thread with reply_to.',
      risk: 'outbound',
      params: {
        team_id: { type: 'string', description: 'Team id', required: true },
        channel_id: { type: 'string', description: 'Channel id', required: true },
        content: { type: 'string', description: 'Message text', required: true },
        reply_to: { type: 'string', description: 'Id of the top-level message to reply to' },
        html: { type: 'boolean', description: 'Treat content as HTML', default: false },
      },
      build: (a) => ({
        method: 'POST',
        path: `/teams/${enc(a.team_id)}/channels/${enc(a.channel_id)}/messages${a.reply_to ? `/${enc(a.reply_to)}/replies` : ''}`,
        body: teamsBody(a),
      }),
      transform: (d) => pick(d ?? {}, ['id', 'webUrl', 'createdDateTime']),
      example: { team_id: 'team-1', channel_id: '19:abc@thread.tacv2', content: 'Build is green.' },
    },
    {
      name: 'chats_list',
      description: 'List your 1:1 and group chats, most recently active first.',
      risk: 'read',
      method: 'GET',
      path: '/me/chats',
      params: {
        top: { type: 'integer', description: 'Max results (up to 50)', in: 'query', wire: '$top', default: 20 },
        expand: { type: 'string', description: 'Expand related data', in: 'query', wire: '$expand', default: 'members' },
      },
      transform: (d) =>
        list(d, [], (c: any) => ({
          ...pick(c ?? {}, ['id', 'topic', 'chatType', 'lastUpdatedDateTime', 'webUrl']),
          topic: listedTitle(c?.topic),
          members: Array.isArray(c?.members) ? c.members.map((m: any) => m?.displayName) : undefined,
        })),
      example: {},
    },
    {
      name: 'chat_messages',
      description: 'List recent messages in a chat.',
      risk: 'read',
      method: 'GET',
      path: '/chats/{chat_id}/messages',
      params: {
        chat_id: { type: 'string', description: 'Chat id', required: true, in: 'path' },
        top: { type: 'integer', description: 'Max results (up to 50)', in: 'query', wire: '$top', default: 20 },
      },
      transform: (d) => list(d, [], slimChatMessage),
      example: { chat_id: '19:abc@unq.gbl.spaces' },
    },
    {
      name: 'chat_message_send',
      description: 'Send a message in a 1:1 or group chat.',
      risk: 'outbound',
      params: {
        chat_id: { type: 'string', description: 'Chat id', required: true },
        content: { type: 'string', description: 'Message text', required: true },
        html: { type: 'boolean', description: 'Treat content as HTML', default: false },
      },
      build: (a) => ({ method: 'POST', path: `/chats/${enc(a.chat_id)}/messages`, body: teamsBody(a) }),
      transform: (d) => pick(d ?? {}, ['id', 'webUrl', 'createdDateTime']),
      example: { chat_id: '19:abc@unq.gbl.spaces', content: 'On my way.' },
    },
  ],
}

// ------------------------------------------------------------------- SharePoint

export const sharepoint: ConnectorSpec = {
  id: 'sharepoint',
  name: 'SharePoint',
  category: 'microsoft',
  description: 'Find SharePoint sites and read their lists, list items and document libraries.',
  docs: 'https://learn.microsoft.com/en-us/graph/api/resources/sharepoint',
  baseUrl: GRAPH,
  auth: msAuth('sharepoint'),
  untrusted: ['list_items', 'site_drive_items'],
  tools: [
    {
      name: 'sites_search',
      description: 'Search SharePoint sites by keyword.',
      risk: 'read',
      method: 'GET',
      path: '/sites',
      params: {
        query: { type: 'string', description: 'Search text', required: true, in: 'query', wire: 'search' },
      },
      transform: (d) => list(d, ['id', 'displayName', 'name', 'webUrl', 'description']),
      example: { query: 'marketing' },
    },
    {
      name: 'lists_list',
      description: 'List the lists and document libraries in a site.',
      risk: 'read',
      method: 'GET',
      path: '/sites/{site_id}/lists',
      params: {
        site_id: { type: 'string', description: 'Site id (hostname,siteCollectionId,siteId) from sites_search', required: true, in: 'path' },
      },
      transform: (d) =>
        list(d, [], (l: any) => ({ ...pick(l ?? {}, ['id', 'displayName', 'description', 'webUrl', 'lastModifiedDateTime']), template: l?.list?.template })),
      example: { site_id: 'contoso.sharepoint.com,1,2' },
    },
    {
      name: 'list_items',
      description: 'List items in a SharePoint list, with their column values.',
      risk: 'read',
      method: 'GET',
      path: '/sites/{site_id}/lists/{list_id}/items',
      params: {
        site_id: { type: 'string', description: 'Site id', required: true, in: 'path' },
        list_id: { type: 'string', description: 'List id or title', required: true, in: 'path' },
        expand: { type: 'string', description: 'Expand column values', in: 'query', wire: '$expand', default: 'fields' },
        top: { type: 'integer', description: 'Max results', in: 'query', wire: '$top', default: 50 },
      },
      transform: (d) =>
        list(d, [], (i: any) => {
          const { '@odata.etag': _e, ...fields } = i?.fields ?? {}
          return { ...pick(i ?? {}, ['id', 'webUrl', 'lastModifiedDateTime']), fields }
        }),
      example: { site_id: 'contoso.sharepoint.com,1,2', list_id: 'Tasks' },
    },
    {
      name: 'site_drive_items',
      description: "List files in a site's default document library (root, or a folder path inside it).",
      risk: 'read',
      params: {
        site_id: { type: 'string', description: 'Site id', required: true },
        path: { type: 'string', description: 'Folder path inside the library' },
        top: { type: 'integer', description: 'Max results', default: 50 },
      },
      build: (a): HttpRequest => ({ method: 'GET', path: `${itemRef({ path: a.path }, `/sites/${enc(a.site_id)}/drive`)}/children`, query: { $top: a.top } }),
      transform: (d) => list(d, [], slimItem),
      example: { site_id: 'contoso.sharepoint.com,1,2' },
    },
  ],
}

export const microsoftConnectors: ConnectorSpec[] = [outlook, outlookCalendar, onedrive, teams, sharepoint]
