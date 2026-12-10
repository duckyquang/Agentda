import { pick, pickAll } from '../engine'
import type { ConnectorSpec } from '../types'

// Messaging, email, SMS and meetings. Nearly every tool here reaches other
// people, so most are `outbound`; reads of message history are untrusted.

const enc = encodeURIComponent
const done = (what: string) => (d: any) => (d && typeof d === 'object' && Object.keys(d).length ? d : what)

// ------------------------------------------------------------------------ Slack

// Slack answers 200 with { ok: false, error } on failure; surface it rather
// than shaping an empty success.
const slackOk =
  (f: (d: any) => unknown) =>
  (d: any): unknown =>
    d && typeof d === 'object' && d.ok === false ? `error: ${d.error ?? 'unknown'}${d.needed ? ` (needs scope ${d.needed})` : ''}` : f(d ?? {})

const slimSlackMessage = (m: any) => ({
  ...pick(m ?? {}, ['ts', 'user', 'text', 'thread_ts', 'reply_count', 'subtype', 'bot_id']),
  reactions: Array.isArray(m?.reactions) ? m.reactions.map((r: any) => `${r.name}:${r.count}`) : undefined,
})
const cursor = (d: any) => d?.response_metadata?.next_cursor || undefined

export const slack: ConnectorSpec = {
  id: 'slack',
  name: 'Slack',
  category: 'comms',
  description: 'Read Slack channels and threads, post and edit messages, react, look up users, search.',
  docs: 'https://api.slack.com/methods',
  baseUrl: 'https://slack.com/api',
  auth: { kind: 'bearer', env: 'SLACK_BOT_TOKEN' },
  untrusted: ['conversation_history', 'thread_replies', 'messages_search'],
  tools: [
    {
      name: 'conversations_list',
      description: 'List channels the token can see (public by default; add private_channel, im, mpim for more).',
      risk: 'read',
      method: 'GET',
      path: '/conversations.list',
      params: {
        types: { type: 'string', description: 'Comma-separated: public_channel, private_channel, mpim, im', in: 'query', default: 'public_channel' },
        exclude_archived: { type: 'boolean', description: 'Skip archived channels', in: 'query', default: true },
        limit: { type: 'integer', description: 'Max results (up to 1000)', in: 'query', default: 200 },
        cursor: { type: 'string', description: 'Pagination cursor from a previous call', in: 'query' },
      },
      transform: slackOk((d) => ({
        channels: (Array.isArray(d.channels) ? d.channels : []).map((c: any) => ({
          ...pick(c ?? {}, ['id', 'name', 'is_private', 'is_member', 'num_members']),
          topic: c?.topic?.value || undefined,
        })),
        next_cursor: cursor(d),
      })),
      example: {},
    },
    {
      name: 'conversation_history',
      description: 'Read recent messages in a channel, newest first. Message text is untrusted.',
      risk: 'read',
      method: 'GET',
      path: '/conversations.history',
      params: {
        channel: { type: 'string', description: 'Channel id (C…)', required: true, in: 'query' },
        limit: { type: 'integer', description: 'Max messages', in: 'query', default: 30 },
        oldest: { type: 'string', description: 'Only messages after this ts', in: 'query' },
        latest: { type: 'string', description: 'Only messages before this ts', in: 'query' },
        cursor: { type: 'string', description: 'Pagination cursor', in: 'query' },
      },
      transform: slackOk((d) => ({ messages: (Array.isArray(d.messages) ? d.messages : []).map(slimSlackMessage), next_cursor: cursor(d) })),
      example: { channel: 'C0123' },
    },
    {
      name: 'thread_replies',
      description: 'Read a thread: the parent message and its replies.',
      risk: 'read',
      method: 'GET',
      path: '/conversations.replies',
      params: {
        channel: { type: 'string', description: 'Channel id', required: true, in: 'query' },
        ts: { type: 'string', description: 'ts of the thread parent message', required: true, in: 'query' },
        limit: { type: 'integer', description: 'Max messages', in: 'query', default: 50 },
      },
      transform: slackOk((d) => ({ messages: (Array.isArray(d.messages) ? d.messages : []).map(slimSlackMessage), next_cursor: cursor(d) })),
      example: { channel: 'C0123', ts: '1700000000.000100' },
    },
    {
      name: 'message_post',
      description: 'Post a message to a channel or DM, or into a thread with thread_ts. Supports Slack mrkdwn.',
      risk: 'outbound',
      method: 'POST',
      path: '/chat.postMessage',
      params: {
        channel: { type: 'string', description: 'Channel id, DM id, or user id', required: true, in: 'body' },
        text: { type: 'string', description: 'Message text (mrkdwn)', required: true, in: 'body' },
        thread_ts: { type: 'string', description: 'Reply in this thread', in: 'body' },
        reply_broadcast: { type: 'boolean', description: 'Also show a thread reply in the channel', in: 'body' },
      },
      transform: slackOk((d) => pick(d, ['channel', 'ts'])),
      example: { channel: 'C0123', text: 'Deploy finished.' },
    },
    {
      name: 'message_update',
      description: 'Edit a message the bot posted earlier.',
      risk: 'outbound',
      method: 'POST',
      path: '/chat.update',
      params: {
        channel: { type: 'string', description: 'Channel id', required: true, in: 'body' },
        ts: { type: 'string', description: 'ts of the message to edit', required: true, in: 'body' },
        text: { type: 'string', description: 'New text', required: true, in: 'body' },
      },
      transform: slackOk((d) => pick(d, ['channel', 'ts', 'text'])),
      example: { channel: 'C0123', ts: '1700000000.000100', text: 'Deploy finished (edited).' },
    },
    {
      name: 'reaction_add',
      description: 'Add an emoji reaction to a message. Visible to everyone in the channel.',
      risk: 'outbound',
      method: 'POST',
      path: '/reactions.add',
      params: {
        channel: { type: 'string', description: 'Channel id', required: true, in: 'body' },
        ts: { type: 'string', description: 'ts of the message', required: true, in: 'body', wire: 'timestamp' },
        name: { type: 'string', description: 'Emoji name without colons, e.g. thumbsup', required: true, in: 'body' },
      },
      transform: slackOk(() => 'reacted'),
      example: { channel: 'C0123', ts: '1700000000.000100', name: 'white_check_mark' },
    },
    {
      name: 'users_list',
      description: 'List workspace members (excluding deleted users).',
      risk: 'read',
      method: 'GET',
      path: '/users.list',
      params: {
        limit: { type: 'integer', description: 'Max results', in: 'query', default: 200 },
        cursor: { type: 'string', description: 'Pagination cursor', in: 'query' },
      },
      transform: slackOk((d) => ({
        members: (Array.isArray(d.members) ? d.members : [])
          .filter((u: any) => !u?.deleted)
          .map((u: any) => ({ ...pick(u ?? {}, ['id', 'name', 'real_name', 'is_bot', 'tz']), title: u?.profile?.title || undefined })),
        next_cursor: cursor(d),
      })),
      example: {},
    },
    {
      name: 'user_info',
      description: 'Look up one user by id: name, title, time zone, email (if the token has users:read.email).',
      risk: 'read',
      method: 'GET',
      path: '/users.info',
      params: {
        user: { type: 'string', description: 'User id (U…)', required: true, in: 'query' },
      },
      transform: slackOk((d) => ({
        ...pick(d.user ?? {}, ['id', 'name', 'real_name', 'is_bot', 'tz', 'is_admin']),
        title: d.user?.profile?.title || undefined,
        email: d.user?.profile?.email,
      })),
      example: { user: 'U0123' },
    },
    {
      name: 'messages_search',
      description:
        'Search messages across the workspace (Slack query syntax: in:#chan from:@user before:2026-01-01). Needs the search:read scope, which only user tokens (xoxp-) have: put a user token in SLACK_BOT_TOKEN to use it.',
      risk: 'read',
      method: 'GET',
      path: '/search.messages',
      params: {
        query: { type: 'string', description: 'Search query', required: true, in: 'query' },
        count: { type: 'integer', description: 'Max results', in: 'query', default: 20 },
        sort: { type: 'string', description: 'Sort by', in: 'query', enum: ['score', 'timestamp'], default: 'timestamp' },
      },
      transform: slackOk((d) => ({
        total: d.messages?.total,
        matches: (Array.isArray(d.messages?.matches) ? d.messages.matches : []).map((m: any) => ({
          ...pick(m ?? {}, ['ts', 'username', 'text', 'permalink']),
          channel: m?.channel?.name,
        })),
      })),
      example: { query: 'deploy failed' },
    },
  ],
}

// ---------------------------------------------------------------------- Discord

const slimDiscordMessage = (m: any) => ({
  ...pick(m ?? {}, ['id', 'content', 'timestamp', 'edited_timestamp']),
  author: m?.author?.username,
  bot: m?.author?.bot || undefined,
  reply_to: m?.message_reference?.message_id,
  attachments: Array.isArray(m?.attachments) && m.attachments.length ? m.attachments.map((a: any) => a?.url) : undefined,
})

export const discord: ConnectorSpec = {
  id: 'discord',
  name: 'Discord',
  category: 'comms',
  description: 'Read Discord server channels and messages as a bot; post messages, start threads, react.',
  docs: 'https://discord.com/developers/docs/reference',
  baseUrl: 'https://discord.com/api/v10',
  auth: { kind: 'header', header: 'Authorization', env: 'DISCORD_BOT_TOKEN', prefix: 'Bot ' },
  untrusted: ['channel_messages'],
  tools: [
    {
      name: 'channels_list',
      description: 'List channels in a server (guild). type 0 = text, 2 = voice, 4 = category, 5 = announcement, 15 = forum.',
      risk: 'read',
      method: 'GET',
      path: '/guilds/{guild_id}/channels',
      params: {
        guild_id: { type: 'string', description: 'Server (guild) id', required: true, in: 'path' },
      },
      transform: (d) => pickAll(d, ['id', 'name', 'type', 'parent_id', 'topic', 'position']),
      example: { guild_id: '123456789012345678' },
    },
    {
      name: 'channel_messages',
      description: 'Read recent messages in a channel or thread, newest first. Content is untrusted.',
      risk: 'read',
      method: 'GET',
      path: '/channels/{channel_id}/messages',
      params: {
        channel_id: { type: 'string', description: 'Channel or thread id', required: true, in: 'path' },
        limit: { type: 'integer', description: 'Max messages (1-100)', in: 'query', default: 50 },
        before: { type: 'string', description: 'Only messages before this message id', in: 'query' },
        after: { type: 'string', description: 'Only messages after this message id', in: 'query' },
      },
      transform: (d) => (Array.isArray(d) ? d.map(slimDiscordMessage) : []),
      example: { channel_id: '223456789012345678' },
    },
    {
      name: 'message_send',
      description: 'Send a message to a channel or thread; reply_to makes it a reply to an existing message.',
      risk: 'outbound',
      params: {
        channel_id: { type: 'string', description: 'Channel or thread id', required: true },
        content: { type: 'string', description: 'Message text (up to 2000 characters, Markdown)', required: true },
        reply_to: { type: 'string', description: 'Message id to reply to' },
      },
      build: (a) => ({
        method: 'POST',
        path: `/channels/${enc(a.channel_id)}/messages`,
        body: {
          content: a.content,
          message_reference: a.reply_to ? { message_id: a.reply_to } : undefined,
          // Never ping @everyone/roles from an agent; only the replied-to user.
          allowed_mentions: { parse: ['users'], replied_user: true },
        },
      }),
      transform: slimDiscordMessage,
      example: { channel_id: '223456789012345678', content: 'Build is green.' },
    },
    {
      name: 'thread_create',
      description: 'Start a thread, from an existing message (message_id) or as a standalone public thread in a text channel.',
      risk: 'outbound',
      params: {
        channel_id: { type: 'string', description: 'Parent channel id', required: true },
        name: { type: 'string', description: 'Thread name (1-100 characters)', required: true },
        message_id: { type: 'string', description: 'Start the thread from this message' },
        auto_archive_minutes: { type: 'integer', description: 'Archive after inactivity', default: 1440 },
      },
      build: (a) =>
        a.message_id
          ? {
              method: 'POST',
              path: `/channels/${enc(a.channel_id)}/messages/${enc(a.message_id)}/threads`,
              body: { name: a.name, auto_archive_duration: a.auto_archive_minutes },
            }
          : {
              method: 'POST',
              path: `/channels/${enc(a.channel_id)}/threads`,
              body: { name: a.name, auto_archive_duration: a.auto_archive_minutes, type: 11 },
            },
      transform: (d) => pick(d ?? {}, ['id', 'name', 'parent_id']),
      example: { channel_id: '223456789012345678', name: 'Incident 42' },
    },
    {
      name: 'reaction_add',
      description: 'React to a message with an emoji (unicode, e.g. 👍, or custom as name:id). Visible to the channel.',
      risk: 'outbound',
      method: 'PUT',
      path: '/channels/{channel_id}/messages/{message_id}/reactions/{emoji}/@me',
      params: {
        channel_id: { type: 'string', description: 'Channel id', required: true, in: 'path' },
        message_id: { type: 'string', description: 'Message id', required: true, in: 'path' },
        emoji: { type: 'string', description: 'Unicode emoji or name:id for a custom emoji', required: true, in: 'path' },
      },
      transform: done('reacted'),
      example: { channel_id: '223456789012345678', message_id: '323456789012345678', emoji: '👍' },
    },
  ],
}

// ----------------------------------------------------------------------- Twilio

// The account SID is part of every path but auth only reaches headers, so
// build() reads it from the account_sid arg or TWILIO_ACCOUNT_SID, else falls
// back to the literal ACCOUNT_SID (which Twilio will reject with 404).
const twilioSid = (a: Record<string, any>) => enc(a.account_sid || process.env.TWILIO_ACCOUNT_SID || 'ACCOUNT_SID')
const accountSidParam = {
  type: 'string',
  description: 'Account SID (AC…). Defaults to TWILIO_ACCOUNT_SID; only needed for subaccounts.',
} as const
const slimSms = (m: any) => pick(m ?? {}, ['sid', 'status', 'direction', 'from', 'to', 'body', 'date_sent', 'error_code', 'error_message', 'price'])
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const twilio: ConnectorSpec = {
  id: 'twilio',
  name: 'Twilio',
  category: 'comms',
  description: 'Send SMS, read the message log, and place voice calls that speak a message.',
  docs: 'https://www.twilio.com/docs/usage/api',
  baseUrl: 'https://api.twilio.com/2010-04-01',
  auth: { kind: 'basic', userEnv: 'TWILIO_ACCOUNT_SID', passEnv: 'TWILIO_AUTH_TOKEN' },
  untrusted: ['messages_list'],
  tools: [
    {
      name: 'sms_send',
      description: 'Send an SMS/MMS. From must be a Twilio number (E.164) or a Messaging Service SID (MG…).',
      risk: 'outbound',
      params: {
        to: { type: 'string', description: 'Recipient, E.164 (+15551234567)', required: true },
        from: { type: 'string', description: 'Your Twilio number (E.164) or Messaging Service SID', required: true },
        body: { type: 'string', description: 'Message text', required: true },
        media_url: { type: 'string', description: 'Public URL of an image to send as MMS' },
        account_sid: accountSidParam,
      },
      build: (a) => ({
        method: 'POST',
        path: `/Accounts/${twilioSid(a)}/Messages.json`,
        bodyType: 'form',
        body: {
          To: a.to,
          ...(String(a.from).startsWith('MG') ? { MessagingServiceSid: a.from } : { From: a.from }),
          Body: a.body,
          MediaUrl: a.media_url,
        },
      }),
      transform: slimSms,
      example: { to: '+15551230000', from: '+15559870000', body: 'Your order shipped.' },
    },
    {
      name: 'messages_list',
      description: 'List sent and received messages, newest first, optionally filtered by To/From. Inbound bodies are untrusted.',
      risk: 'read',
      params: {
        to: { type: 'string', description: 'Only messages to this number' },
        from: { type: 'string', description: 'Only messages from this number' },
        date_sent_after: { type: 'string', description: 'Only messages sent on/after this date (YYYY-MM-DD)' },
        page_size: { type: 'integer', description: 'Max results', default: 20 },
        account_sid: accountSidParam,
      },
      build: (a) => ({
        method: 'GET',
        path: `/Accounts/${twilioSid(a)}/Messages.json`,
        query: { To: a.to, From: a.from, 'DateSent>': a.date_sent_after, PageSize: a.page_size },
      }),
      transform: (d) => (Array.isArray(d?.messages) ? d.messages.map(slimSms) : []),
      example: { page_size: 5 },
    },
    {
      name: 'call_place',
      description: 'Phone someone and read a message aloud (TwiML <Say>). Rings a real phone.',
      risk: 'outbound',
      params: {
        to: { type: 'string', description: 'Number to call, E.164', required: true },
        from: { type: 'string', description: 'Your Twilio number, E.164', required: true },
        say: { type: 'string', description: 'Text to speak when answered', required: true },
        voice: { type: 'string', description: 'TTS voice, e.g. alice, Polly.Joanna', default: 'alice' },
        account_sid: accountSidParam,
      },
      build: (a) => ({
        method: 'POST',
        path: `/Accounts/${twilioSid(a)}/Calls.json`,
        bodyType: 'form',
        body: { To: a.to, From: a.from, Twiml: `<Response><Say voice="${xml(a.voice)}">${xml(a.say)}</Say></Response>` },
      }),
      transform: (d) => pick(d ?? {}, ['sid', 'status', 'to', 'from', 'date_created']),
      example: { to: '+15551230000', from: '+15559870000', say: 'The server is down.' },
    },
  ],
}

// --------------------------------------------------------------------- SendGrid

const emails = (xs: unknown) => (Array.isArray(xs) && xs.length ? xs.map((e) => ({ email: String(e) })) : undefined)

export const sendgrid: ConnectorSpec = {
  id: 'sendgrid',
  name: 'SendGrid',
  category: 'comms',
  description: 'Send transactional email (plain, HTML or dynamic template), list templates, read delivery stats.',
  docs: 'https://www.twilio.com/docs/sendgrid/api-reference',
  baseUrl: 'https://api.sendgrid.com/v3',
  auth: { kind: 'bearer', env: 'SENDGRID_API_KEY' },
  tools: [
    {
      name: 'mail_send',
      description: 'Send an email. Give text/html content, or template_id with template_data for a dynamic template. From must be a verified sender.',
      risk: 'outbound',
      params: {
        to: { type: 'array', items: 'string', description: 'Recipient addresses', required: true },
        from: { type: 'string', description: 'Verified sender address', required: true },
        from_name: { type: 'string', description: 'Sender display name' },
        subject: { type: 'string', description: 'Subject (optional with a template that sets one)' },
        text: { type: 'string', description: 'Plain-text body' },
        html: { type: 'string', description: 'HTML body' },
        cc: { type: 'array', items: 'string', description: 'Cc addresses' },
        reply_to: { type: 'string', description: 'Reply-To address' },
        template_id: { type: 'string', description: 'Dynamic template id (d-…)' },
        template_data: { type: 'object', description: 'Handlebars data for the template' },
      },
      build: (a) => {
        const content = [
          ...(a.text ? [{ type: 'text/plain', value: a.text }] : []),
          ...(a.html ? [{ type: 'text/html', value: a.html }] : []),
        ]
        return {
          method: 'POST',
          path: '/mail/send',
          body: {
            personalizations: [{ to: emails(a.to), cc: emails(a.cc), dynamic_template_data: a.template_data }],
            from: { email: a.from, name: a.from_name },
            reply_to: a.reply_to ? { email: a.reply_to } : undefined,
            subject: a.subject,
            content: content.length ? content : undefined,
            template_id: a.template_id,
          },
        }
      },
      transform: done('accepted for delivery'),
      example: { to: ['alice@example.com'], from: 'noreply@example.com', subject: 'Welcome', text: 'Hello!' },
    },
    {
      name: 'templates_list',
      description: 'List email templates (dynamic by default).',
      risk: 'read',
      method: 'GET',
      path: '/templates',
      params: {
        generations: { type: 'string', description: 'Template generation', in: 'query', enum: ['legacy', 'dynamic', 'legacy,dynamic'], default: 'dynamic' },
        page_size: { type: 'integer', description: 'Max results (1-200)', in: 'query', default: 50 },
      },
      transform: (d) =>
        (Array.isArray(d?.result) ? d.result : Array.isArray(d?.templates) ? d.templates : []).map((t: any) => ({
          ...pick(t ?? {}, ['id', 'name', 'generation', 'updated_at']),
          active_version: (Array.isArray(t?.versions) ? t.versions : []).find((v: any) => v?.active === 1)?.subject,
        })),
      example: {},
    },
    {
      name: 'stats_get',
      description: 'Global email stats (requests, delivered, opens, clicks, bounces, spam reports) per day/week/month.',
      risk: 'read',
      method: 'GET',
      path: '/stats',
      params: {
        start_date: { type: 'string', description: 'YYYY-MM-DD', required: true, in: 'query' },
        end_date: { type: 'string', description: 'YYYY-MM-DD (default today)', in: 'query' },
        aggregated_by: { type: 'string', description: 'Bucket size', in: 'query', enum: ['day', 'week', 'month'], default: 'day' },
      },
      transform: (d) => (Array.isArray(d) ? d.map((x: any) => ({ date: x?.date, ...(x?.stats?.[0]?.metrics ?? {}) })) : []),
      example: { start_date: '2026-05-01' },
    },
  ],
}

// ------------------------------------------------------------------------- Zoom

const slimMeeting = (m: any) => pick(m ?? {}, ['id', 'topic', 'type', 'start_time', 'duration', 'timezone', 'join_url', 'agenda', 'status', 'password'])

export const zoom: ConnectorSpec = {
  id: 'zoom',
  name: 'Zoom',
  category: 'comms',
  description: 'List, schedule, inspect and delete Zoom meetings; list cloud recordings.',
  docs: 'https://developers.zoom.us/docs/api/',
  baseUrl: 'https://api.zoom.us/v2',
  auth: { kind: 'bearer', env: 'ZOOM_ACCESS_TOKEN' },
  tools: [
    {
      name: 'meetings_list',
      description: 'List your meetings.',
      risk: 'read',
      method: 'GET',
      path: '/users/me/meetings',
      params: {
        type: { type: 'string', description: 'Which meetings', in: 'query', enum: ['scheduled', 'live', 'upcoming', 'upcoming_meetings', 'previous_meetings'], default: 'upcoming' },
        page_size: { type: 'integer', description: 'Max results (up to 300)', in: 'query', default: 30 },
      },
      transform: (d) => (Array.isArray(d?.meetings) ? d.meetings.map(slimMeeting) : []),
      example: {},
    },
    {
      name: 'meeting_create',
      description: 'Schedule a meeting on your account and get its join link. Nobody is invited: share the link separately.',
      risk: 'write',
      params: {
        topic: { type: 'string', description: 'Meeting title', required: true },
        start_time: { type: 'string', description: 'Start, ISO 8601 (e.g. 2026-05-01T09:00:00Z, or local with timezone)' },
        duration: { type: 'integer', description: 'Length in minutes', default: 30 },
        timezone: { type: 'string', description: 'IANA time zone for a local start_time' },
        agenda: { type: 'string', description: 'Description' },
        waiting_room: { type: 'boolean', description: 'Enable the waiting room' },
      },
      build: (a) => ({
        method: 'POST',
        path: '/users/me/meetings',
        body: {
          topic: a.topic,
          // 2 = scheduled; 1 = instant when no start time is given.
          type: a.start_time ? 2 : 1,
          start_time: a.start_time,
          duration: a.duration,
          timezone: a.timezone,
          agenda: a.agenda,
          settings: a.waiting_room !== undefined ? { waiting_room: a.waiting_room } : undefined,
        },
      }),
      transform: slimMeeting,
      example: { topic: 'Weekly sync', start_time: '2026-05-01T09:00:00Z' },
    },
    {
      name: 'meeting_get',
      description: 'Get one meeting: time, join URL, passcode, settings.',
      risk: 'read',
      method: 'GET',
      path: '/meetings/{meetingId}',
      params: {
        meeting_id: { type: 'string', description: 'Meeting id', required: true, in: 'path', wire: 'meetingId' },
      },
      transform: (m) => ({ ...slimMeeting(m), host_email: m?.host_email }),
      example: { meeting_id: '85746065432' },
    },
    {
      name: 'meeting_delete',
      description: 'Delete a meeting. With notify, registrants and alternative hosts get cancellation emails.',
      risk: 'destructive',
      method: 'DELETE',
      path: '/meetings/{meetingId}',
      params: {
        meeting_id: { type: 'string', description: 'Meeting id', required: true, in: 'path', wire: 'meetingId' },
        notify: { type: 'boolean', description: 'Email a cancellation to registrants', in: 'query', wire: 'schedule_for_reminder', default: false },
      },
      transform: done('deleted'),
      example: { meeting_id: '85746065432' },
    },
    {
      name: 'recordings_list',
      description: 'List your cloud recordings in a date range (max one month per call).',
      risk: 'read',
      method: 'GET',
      path: '/users/me/recordings',
      params: {
        from: { type: 'string', description: 'Start date YYYY-MM-DD', in: 'query' },
        to: { type: 'string', description: 'End date YYYY-MM-DD', in: 'query' },
        page_size: { type: 'integer', description: 'Max results', in: 'query', default: 30 },
      },
      transform: (d) =>
        (Array.isArray(d?.meetings) ? d.meetings : []).map((m: any) => ({
          ...pick(m ?? {}, ['uuid', 'id', 'topic', 'start_time', 'duration', 'share_url']),
          files: (Array.isArray(m?.recording_files) ? m.recording_files : []).map((f: any) => pick(f ?? {}, ['recording_type', 'file_type', 'file_size', 'play_url'])),
        })),
      example: { from: '2026-05-01', to: '2026-05-31' },
    },
  ],
}

// --------------------------------------------------------------------- WhatsApp

// The sending phone number id is part of the path; like Twilio's SID it comes
// from the arg or WHATSAPP_PHONE_NUMBER_ID, else the placeholder PHONE_NUMBER_ID.
const waPhone = (a: Record<string, any>) => enc(a.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID || 'PHONE_NUMBER_ID')
const phoneIdParam = { type: 'string', description: 'Sending phone number id. Defaults to WHATSAPP_PHONE_NUMBER_ID.' } as const
const waResult = (d: any) => ({ to: d?.contacts?.[0]?.wa_id, message_id: d?.messages?.[0]?.id, status: d?.messages?.[0]?.message_status })

export const whatsapp: ConnectorSpec = {
  id: 'whatsapp',
  name: 'WhatsApp Business',
  category: 'comms',
  description: 'Send WhatsApp messages through the Cloud API: free text inside the 24-hour window, approved templates any time.',
  docs: 'https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages',
  baseUrl: 'https://graph.facebook.com/v21.0',
  auth: { kind: 'bearer', env: 'WHATSAPP_TOKEN' },
  optionalEnv: ['WHATSAPP_PHONE_NUMBER_ID'],
  tools: [
    {
      name: 'message_send',
      description: 'Send a text message. Only delivered if the recipient messaged you in the last 24 hours; otherwise use template_send.',
      risk: 'outbound',
      params: {
        to: { type: 'string', description: 'Recipient phone number with country code, digits only', required: true },
        text: { type: 'string', description: 'Message text', required: true },
        preview_url: { type: 'boolean', description: 'Render a link preview', default: false },
        phone_number_id: phoneIdParam,
      },
      build: (a) => ({
        method: 'POST',
        path: `/${waPhone(a)}/messages`,
        body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: a.to, type: 'text', text: { body: a.text, preview_url: a.preview_url } },
      }),
      transform: waResult,
      example: { to: '15551230000', text: 'Your table is ready.' },
    },
    {
      name: 'template_send',
      description: 'Send an approved message template (works outside the 24-hour window).',
      risk: 'outbound',
      params: {
        to: { type: 'string', description: 'Recipient phone number with country code, digits only', required: true },
        template: { type: 'string', description: 'Template name', required: true },
        language: { type: 'string', description: 'Template language code', default: 'en_US' },
        body_params: { type: 'array', items: 'string', description: 'Values for the body {{1}}, {{2}}, … placeholders' },
        components: { type: 'array', items: 'object', description: 'Raw components array (overrides body_params) for header/button parameters' },
        phone_number_id: phoneIdParam,
      },
      build: (a) => ({
        method: 'POST',
        path: `/${waPhone(a)}/messages`,
        body: {
          messaging_product: 'whatsapp',
          to: a.to,
          type: 'template',
          template: {
            name: a.template,
            language: { code: a.language },
            components:
              a.components ??
              (Array.isArray(a.body_params) && a.body_params.length
                ? [{ type: 'body', parameters: a.body_params.map((t: unknown) => ({ type: 'text', text: String(t) })) }]
                : undefined),
          },
        },
      }),
      transform: waResult,
      example: { to: '15551230000', template: 'hello_world' },
    },
  ],
}

export const commsConnectors: ConnectorSpec[] = [slack, discord, twilio, sendgrid, zoom, whatsapp]
