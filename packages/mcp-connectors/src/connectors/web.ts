import { pick, pickAll } from '../engine'
import type { ConnectorSpec } from '../types'

// Search, fetch and read the open web. Everything here returns text strangers
// wrote, so every read tool is on its connector's untrusted list.

// ---------------------------------------------------------------- helpers

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*|#39);/gi, (m, e: string) => {
    const k = e.toLowerCase()
    if (k in ENTITIES) return ENTITIES[k]
    if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16), m)
    if (k.startsWith('#')) return safeChar(parseInt(k.slice(1), 10), m)
    return m
  })
}
const safeChar = (n: number, fallback: string) => {
  try {
    return Number.isFinite(n) ? String.fromCodePoint(n) : fallback
  } catch {
    return fallback
  }
}

// Readable text from an HTML page: drops script/style/noscript/svg/head
// content and comments, turns block boundaries as line breaks, strips the
// remaining tags, decodes entities, collapses whitespace.
export function htmlToText(html: unknown): string {
  if (typeof html !== 'string') return html === undefined || html === null ? '' : JSON.stringify(html)
  let s = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|head|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    // Source line breaks are not text line breaks in HTML; block tags are.
    .replace(/\s+/g, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/?(p|div|section|article|header|footer|nav|aside|main|li|ul|ol|tr|table|h[1-6]|blockquote|pre|dd|dt|dl|figure|figcaption)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  return s
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim()
}

// True for hosts a server-side fetch must never reach: loopback, RFC 1918,
// link-local (cloud metadata lives at 169.254.169.254), CGNAT, unspecified,
// IPv6 loopback/ULA/link-local, and *.localhost / *.internal names. Takes a
// URL hostname (IPv6 may be bracketed).
export function isPrivateHost(host: string): boolean {
  let h = String(host ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  // IPv4-mapped IPv6 (::ffff:127.0.0.1 or ::ffff:7f00:1)
  const mapped = h.match(/^::ffff:(.+)$/)
  if (mapped) {
    const rest = mapped[1]
    if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) return isPrivateHost(rest)
    const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hex) {
      const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)
      return isPrivateHost([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'))
    }
    return true
  }
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    )
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || /^0*:(0*:)*0*1?$/.test(h)) return true
    if (/^f[cd][0-9a-f]{0,2}:/.test(h)) return true // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]?:/.test(h)) return true // fe80::/10 link-local
    return false
  }
  return false
}

// Parses an absolute URL a tool is about to fetch and refuses anything that
// is not public http(s).
export function publicUrl(raw: unknown): string {
  let u: URL
  try {
    u = new URL(String(raw))
  } catch {
    throw new Error(`not a valid URL: ${String(raw)}`)
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`only http(s) URLs can be fetched, not ${u.protocol}`)
  if (u.username || u.password) throw new Error('URLs with embedded credentials are not allowed')
  if (isPrivateHost(u.hostname)) throw new Error(`refusing to fetch a private or local address: ${u.hostname}`)
  return u.toString()
}

// RSS 2.0 / Atom, parsed with regexes: good enough for the feeds people
// actually subscribe to, and no XML dependency.
export interface FeedItem {
  title?: string
  link?: string
  pubDate?: string
  description?: string
}

const cdata = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
const tag = (block: string, name: string): string | undefined => {
  const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}\\s*>`, 'i'))
  return m ? cdata(m[1]).trim() : undefined
}
const clean = (s: string | undefined, max = 500): string | undefined => {
  if (s === undefined) return undefined
  // Feed bodies are often escaped HTML: decode once, then strip.
  const t = htmlToText(decodeEntities(s))
  return t.length > max ? `${t.slice(0, max)}…` : t
}

export function parseFeed(xml: unknown, limit = 20): { title?: string; items: FeedItem[] } {
  if (typeof xml !== 'string') return { items: [] }
  const items: FeedItem[] = []
  const isAtom = /<feed\b/i.test(xml) && !/<rss\b/i.test(xml)
  const blocks = xml.match(isAtom ? /<entry\b[\s\S]*?<\/entry\s*>/gi : /<item\b[\s\S]*?<\/item\s*>/gi) ?? []
  for (const b of blocks.slice(0, limit)) {
    if (isAtom) {
      const links = [...b.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1])
      const alt = links.find((l) => /rel=["']alternate["']/i.test(l)) ?? links.find((l) => !/rel=/i.test(l)) ?? links[0]
      const href = alt?.match(/href=["']([^"']+)["']/i)?.[1]
      items.push({
        title: clean(tag(b, 'title'), 300),
        link: href ? decodeEntities(href) : undefined,
        pubDate: tag(b, 'published') ?? tag(b, 'updated'),
        description: clean(tag(b, 'summary') ?? tag(b, 'content')),
      })
    } else {
      items.push({
        title: clean(tag(b, 'title'), 300),
        link: clean(tag(b, 'link'), 2000) ?? tag(b, 'guid'),
        pubDate: tag(b, 'pubDate') ?? tag(b, 'dc:date'),
        description: clean(tag(b, 'description') ?? tag(b, 'content:encoded')),
      })
    }
  }
  const head = xml.replace(isAtom ? /<entry\b[\s\S]*$/i : /<item\b[\s\S]*$/i, '')
  return { title: clean(tag(head, 'title'), 300), items }
}

// ---------------------------------------------------------------- Brave Search

const braveResults = (list: unknown) =>
  pickAll(list, ['title', 'url', 'description', 'age']).map((r: any) => ({
    ...r,
    title: typeof r.title === 'string' ? htmlToText(r.title) : r.title,
    description: typeof r.description === 'string' ? htmlToText(r.description) : r.description,
  }))

export const braveSearch: ConnectorSpec = {
  id: 'brave-search',
  name: 'Brave Search',
  category: 'web',
  description: 'Web and news search from the independent Brave Search index.',
  docs: 'https://api-dashboard.search.brave.com/app/documentation/web-search/get-started',
  baseUrl: 'https://api.search.brave.com/res/v1',
  auth: { kind: 'header', header: 'X-Subscription-Token', env: 'BRAVE_API_KEY' },
  untrusted: ['web_search', 'news_search'],
  tools: [
    {
      name: 'web_search',
      description: 'Search the web. Returns title, URL and snippet per result.',
      risk: 'read',
      method: 'GET',
      path: '/web/search',
      params: {
        query: { type: 'string', description: 'Search query', required: true, in: 'query', wire: 'q' },
        count: { type: 'integer', description: 'Max results (1-20)', in: 'query', default: 10 },
        freshness: { type: 'string', description: 'pd = past day, pw = week, pm = month, py = year', in: 'query', enum: ['pd', 'pw', 'pm', 'py'] },
        country: { type: 'string', description: 'Two-letter country code', in: 'query' },
      },
      transform: (d) => (d && typeof d === 'object' ? braveResults(d.web?.results) : d),
      example: { query: 'model context protocol' },
    },
    {
      name: 'news_search',
      description: 'Search recent news articles.',
      risk: 'read',
      method: 'GET',
      path: '/news/search',
      params: {
        query: { type: 'string', description: 'Search query', required: true, in: 'query', wire: 'q' },
        count: { type: 'integer', description: 'Max results (1-50)', in: 'query', default: 10 },
        freshness: { type: 'string', description: 'pd = past day, pw = week, pm = month, py = year', in: 'query', enum: ['pd', 'pw', 'pm', 'py'] },
      },
      transform: (d) => (d && typeof d === 'object' ? braveResults(d.results) : d),
      example: { query: 'renewable energy', freshness: 'pw' },
    },
  ],
}

// ---------------------------------------------------------------- Tavily

export const tavily: ConnectorSpec = {
  id: 'tavily',
  name: 'Tavily',
  category: 'web',
  description: 'Search built for agents: ranked results with extracted content, plus page extraction.',
  docs: 'https://docs.tavily.com/documentation/api-reference/endpoint/search',
  baseUrl: 'https://api.tavily.com',
  auth: { kind: 'bearer', env: 'TAVILY_API_KEY' },
  untrusted: ['search', 'extract'],
  tools: [
    {
      name: 'search',
      description: 'Search the web; optionally include a short synthesized answer.',
      risk: 'read',
      build: (a) => ({
        method: 'POST',
        path: '/search',
        body: {
          query: a.query,
          topic: a.topic,
          search_depth: a.search_depth,
          max_results: a.max_results,
          include_answer: a.include_answer,
          time_range: a.time_range,
          include_domains: a.include_domains,
          exclude_domains: a.exclude_domains,
        },
      }),
      params: {
        query: { type: 'string', description: 'Search query', required: true },
        topic: { type: 'string', description: 'Search category', enum: ['general', 'news', 'finance'], default: 'general' },
        search_depth: { type: 'string', description: 'basic is cheaper; advanced is more thorough', enum: ['basic', 'advanced'], default: 'basic' },
        max_results: { type: 'integer', description: 'Max results (1-20)', default: 5 },
        include_answer: { type: 'boolean', description: 'Include a short LLM-generated answer', default: false },
        time_range: { type: 'string', description: 'Only results from this window', enum: ['day', 'week', 'month', 'year'] },
        include_domains: { type: 'array', items: 'string', description: 'Only these domains' },
        exclude_domains: { type: 'array', items: 'string', description: 'Never these domains' },
      },
      transform: (d) =>
        d && typeof d === 'object' && !Array.isArray(d) ? { answer: d.answer || undefined, results: pickAll(d.results, ['title', 'url', 'content', 'score', 'published_date']) } : d,
      example: { query: 'latest MCP spec changes' },
    },
    {
      name: 'extract',
      description: 'Extract the main content of up to 20 URLs as text.',
      risk: 'read',
      build: (a) => ({ method: 'POST', path: '/extract', body: { urls: a.urls, extract_depth: a.extract_depth, format: 'text' } }),
      params: {
        urls: { type: 'array', items: 'string', description: 'URLs to extract', required: true },
        extract_depth: { type: 'string', description: 'advanced handles tables and embedded content', enum: ['basic', 'advanced'], default: 'basic' },
      },
      transform: (d) =>
        d && typeof d === 'object' && !Array.isArray(d)
          ? { results: pickAll(d.results, ['url', 'raw_content']), failed: Array.isArray(d.failed_results) && d.failed_results.length ? d.failed_results : undefined }
          : d,
      example: { urls: ['https://example.com/article'] },
    },
  ],
}

// ---------------------------------------------------------------- HTTP fetch

export const http: ConnectorSpec = {
  id: 'http',
  name: 'Web page fetch',
  category: 'web',
  description: 'Fetch any public web page and read it as plain text. Private and local addresses are refused.',
  docs: 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Methods/GET',
  baseUrl: 'https://example.com',
  auth: { kind: 'none' },
  untrusted: ['fetch_url'],
  tools: [
    {
      name: 'fetch_url',
      description: 'GET a public http(s) URL and return its readable text (HTML is stripped; JSON is returned as-is).',
      risk: 'read',
      build: (a) => ({
        method: 'GET',
        path: publicUrl(a.url),
        headers: { accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5' },
      }),
      params: {
        url: { type: 'string', description: 'Absolute http(s) URL', required: true },
        max_chars: { type: 'integer', description: 'Truncate the text to this many characters', default: 20000 },
      },
      transform: (d, a) => {
        const text = typeof d === 'string' ? (/<[a-z!/][^>]*>/i.test(d) ? htmlToText(d) : d.trim()) : JSON.stringify(d ?? null, null, 1)
        const max = Number(a?.max_chars) || 20000
        return text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more characters]` : text
      },
      example: { url: 'https://example.com/page' },
    },
  ],
}

// ---------------------------------------------------------------- Wikipedia

const WIKI_API = 'https://en.wikipedia.org/w/api.php'

export const wikipedia: ConnectorSpec = {
  id: 'wikipedia',
  name: 'Wikipedia',
  category: 'web',
  description: 'English Wikipedia: search articles, page summaries and full plain-text extracts.',
  docs: 'https://en.wikipedia.org/api/rest_v1/',
  baseUrl: 'https://en.wikipedia.org/api/rest_v1',
  auth: { kind: 'none' },
  untrusted: ['page_summary', 'search', 'page_text'],
  tools: [
    {
      name: 'page_summary',
      description: 'Get the lead summary of an article by title.',
      risk: 'read',
      build: (a) => ({ method: 'GET', path: `/page/summary/${encodeURIComponent(String(a.title).trim().replace(/ /g, '_'))}`, query: { redirect: true } }),
      params: { title: { type: 'string', description: 'Article title, e.g. "Ada Lovelace"', required: true } },
      transform: (d) =>
        d && typeof d === 'object' && !Array.isArray(d)
          ? { ...pick(d, ['title', 'description', 'extract']), url: d.content_urls?.desktop?.page }
          : d,
      example: { title: 'Ada Lovelace' },
    },
    {
      name: 'search',
      description: 'Full-text search for articles. Returns titles and snippets.',
      risk: 'read',
      build: (a) => ({
        method: 'GET',
        path: WIKI_API,
        query: { action: 'query', list: 'search', srsearch: a.query, srlimit: a.limit, format: 'json', formatversion: 2 },
      }),
      params: {
        query: { type: 'string', description: 'Search terms', required: true },
        limit: { type: 'integer', description: 'Max results (1-50)', default: 10 },
      },
      transform: (d) =>
        d && typeof d === 'object' && Array.isArray(d.query?.search)
          ? d.query.search.map((r: any) => ({ title: r.title, snippet: htmlToText(String(r.snippet ?? '')), timestamp: r.timestamp }))
          : d,
      example: { query: 'analytical engine' },
    },
    {
      name: 'page_text',
      description: 'Get the full plain-text content of an article (long; use page_summary first).',
      risk: 'read',
      build: (a) => ({
        method: 'GET',
        path: WIKI_API,
        query: { action: 'query', prop: 'extracts', explaintext: 1, redirects: 1, titles: a.title, format: 'json', formatversion: 2 },
      }),
      params: { title: { type: 'string', description: 'Article title', required: true } },
      transform: (d) => {
        const p = d && typeof d === 'object' && Array.isArray(d.query?.pages) ? d.query.pages[0] : undefined
        return p ? { title: p.title, missing: p.missing || undefined, text: p.extract } : d
      },
      example: { title: 'Ada Lovelace' },
    },
  ],
}

// ---------------------------------------------------------------- RSS / Atom

export const rss: ConnectorSpec = {
  id: 'rss',
  name: 'RSS & Atom feeds',
  category: 'web',
  description: 'Read any public RSS 2.0 or Atom feed: newest items with title, link, date and summary.',
  docs: 'https://www.rssboard.org/rss-specification',
  baseUrl: 'https://example.com',
  auth: { kind: 'none' },
  untrusted: ['feed_read'],
  tools: [
    {
      name: 'feed_read',
      description: 'Fetch a feed URL and list its items (title, link, pubDate, description).',
      risk: 'read',
      build: (a) => ({
        method: 'GET',
        path: publicUrl(a.url),
        headers: { accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5' },
      }),
      params: {
        url: { type: 'string', description: 'Feed URL', required: true },
        limit: { type: 'integer', description: 'Max items', default: 20 },
      },
      transform: (d, a) => parseFeed(d, Number(a?.limit) || 20),
      example: { url: 'https://example.com/feed.xml' },
    },
  ],
}

// ---------------------------------------------------------------- X

const X_TWEET_FIELDS = 'created_at,author_id,public_metrics,conversation_id,lang'
const xTweets = (d: any) => {
  if (!d || typeof d !== 'object' || !Array.isArray(d.data)) return d
  const users = new Map<string, string>((d.includes?.users ?? []).map((u: any) => [u.id, u.username]))
  return {
    posts: d.data.map((t: any) => ({ ...pick(t, ['id', 'text', 'created_at', 'author_id']), author: users.get(t.author_id), metrics: t.public_metrics })),
    next_token: d.meta?.next_token,
  }
}

export const x: ConnectorSpec = {
  id: 'x',
  name: 'X (Twitter)',
  category: 'web',
  description: 'X API v2: search recent posts, look up users and their posts, publish a post.',
  docs: 'https://docs.x.com/x-api/introduction',
  baseUrl: 'https://api.x.com/2',
  auth: { kind: 'bearer', env: 'X_BEARER_TOKEN' },
  untrusted: ['posts_search', 'user_get', 'user_posts'],
  tools: [
    {
      name: 'posts_search',
      description: 'Search posts from the last 7 days with X query syntax (e.g. "from:nasa -is:retweet").',
      risk: 'read',
      method: 'GET',
      path: '/tweets/search/recent',
      params: {
        query: { type: 'string', description: 'Search query', required: true, in: 'query' },
        max_results: { type: 'integer', description: 'Max results (10-100)', in: 'query', default: 10 },
        next_token: { type: 'string', description: 'Paging token', in: 'query' },
        tweet_fields: { type: 'string', description: 'Fields to include', in: 'query', wire: 'tweet.fields', default: X_TWEET_FIELDS },
        expansions: { type: 'string', description: 'Expansions', in: 'query', default: 'author_id' },
        user_fields: { type: 'string', description: 'User fields for expansions', in: 'query', wire: 'user.fields', default: 'username' },
      },
      transform: xTweets,
      example: { query: 'model context protocol -is:retweet' },
    },
    {
      name: 'user_get',
      description: 'Look up a user by username (handle without the @).',
      risk: 'read',
      method: 'GET',
      path: '/users/by/username/{username}',
      params: {
        username: { type: 'string', description: 'Handle without @', required: true, in: 'path' },
        user_fields: {
          type: 'string',
          description: 'Fields to include',
          in: 'query',
          wire: 'user.fields',
          default: 'description,public_metrics,created_at,verified,location,url',
        },
      },
      transform: (d) => (d && typeof d === 'object' && d.data ? d.data : d),
      example: { username: 'nasa' },
    },
    {
      name: 'user_posts',
      description: "A user's most recent posts, by user id (get it from user_get).",
      risk: 'read',
      method: 'GET',
      path: '/users/{user_id}/tweets',
      params: {
        user_id: { type: 'string', description: 'User id', required: true, in: 'path' },
        max_results: { type: 'integer', description: 'Max results (5-100)', in: 'query', default: 10 },
        exclude: { type: 'string', description: 'Exclude retweets and/or replies, e.g. "retweets,replies"', in: 'query' },
        pagination_token: { type: 'string', description: 'Paging token', in: 'query' },
        tweet_fields: { type: 'string', description: 'Fields to include', in: 'query', wire: 'tweet.fields', default: X_TWEET_FIELDS },
      },
      transform: xTweets,
      example: { user_id: '11348282' },
    },
    {
      name: 'post_create',
      description:
        'Publish a post (optionally as a reply). Public and immediate. Needs a user-context token (OAuth 2.0 user access token with tweet.write); an app-only bearer token is rejected.',
      risk: 'outbound',
      build: (a) => ({
        method: 'POST',
        path: '/tweets',
        body: { text: a.text, reply: a.reply_to ? { in_reply_to_tweet_id: a.reply_to } : undefined },
      }),
      params: {
        text: { type: 'string', description: 'Post text (up to 280 characters on standard accounts)', required: true },
        reply_to: { type: 'string', description: 'Post id to reply to' },
      },
      transform: (d) => (d && typeof d === 'object' && d.data ? d.data : d),
      example: { text: 'Hello from Agentda' },
    },
  ],
}

export const webConnectors: ConnectorSpec[] = [braveSearch, tavily, http, wikipedia, rss, x]
