import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildRequest, ConnectorRuntime, normalizeArgs } from '../src/index'
import { hubspot, stripe, zendesk } from '../src/connectors/business'
import { htmlToText, http, isPrivateHost, parseFeed, rss } from '../src/connectors/web'
import { MockApi } from './mock'

const api = new MockApi()
let base = ''
beforeAll(async () => {
  base = await api.listen()
})
afterAll(() => api.close())

describe('stripe', () => {
  it('sends form-encoded nested params with a Bearer key', async () => {
    const rt = new ConnectorRuntime(stripe, { STRIPE_SECRET_KEY: 'sk_test_1', AGENTDA_CONNECTOR_STRIPE_URL: base })
    api.reply(200, { id: 'cus_1', email: 'ada@example.com', secret_field: 'x' })
    const r = await rt.call('customer_create', { email: 'ada@example.com', name: 'Ada', metadata: { plan: 'pro', source: 'bot' } })
    expect(r.ok).toBe(true)
    expect(r.text).not.toContain('secret_field')
    const call = api.last
    expect(call.method).toBe('POST')
    expect(call.path).toBe('/customers')
    expect(call.headers.authorization).toBe('Bearer sk_test_1')
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(call.body)
    expect(form.get('email')).toBe('ada@example.com')
    expect(form.get('metadata[plan]')).toBe('pro')
    expect(form.get('metadata[source]')).toBe('bot')
  })

  it('encodes payment link line items as indexed form fields', async () => {
    const rt = new ConnectorRuntime(stripe, { STRIPE_SECRET_KEY: 'sk_test_1', AGENTDA_CONNECTOR_STRIPE_URL: base })
    api.reply(200, { id: 'plink_1', url: 'https://buy.stripe.com/x' })
    await rt.call('payment_link_create', { price: 'price_9', quantity: 2 })
    const form = new URLSearchParams(api.last.body)
    expect(form.get('line_items[0][price]')).toBe('price_9')
    expect(form.get('line_items[0][quantity]')).toBe('2')
  })
})

describe('hubspot', () => {
  it('search posts a body with filterGroups', async () => {
    const rt = new ConnectorRuntime(hubspot, { HUBSPOT_TOKEN: 't', AGENTDA_CONNECTOR_HUBSPOT_URL: base })
    api.reply(200, { total: 1, results: [{ id: '7', properties: { email: 'ada@example.com', firstname: 'Ada' } }] })
    const r = await rt.call('contacts_search', { email: 'ada@example.com' })
    const body = JSON.parse(api.last.body)
    expect(api.last.path).toBe('/crm/v3/objects/contacts/search')
    expect(body.filterGroups).toEqual([{ filters: [{ propertyName: 'email', operator: 'EQ', value: 'ada@example.com' }] }])
    expect(Array.isArray(body.properties)).toBe(true)
    expect(JSON.parse(r.text).results[0]).toMatchObject({ id: '7', firstname: 'Ada' })

    const q = buildRequest(hubspot.tools.find((t) => t.name === 'companies_search')!, { query: 'acme' })
    expect((q.body as any).filterGroups).toEqual([])
  })
})

describe('zendesk', () => {
  it('uses Basic "email/token:apitoken"', async () => {
    const rt = new ConnectorRuntime(zendesk, { ZENDESK_USER: 'me@x.com/token', ZENDESK_API_TOKEN: 'abc', ZENDESK_BASE_URL: base })
    await rt.call('ticket_reply', { ticket_id: 5, body: 'hi' })
    expect(api.last.headers.authorization).toBe(`Basic ${Buffer.from('me@x.com/token:abc').toString('base64')}`)
    expect(JSON.parse(api.last.body)).toEqual({ ticket: { comment: { body: 'hi', public: true } } })
  })
})

describe('isPrivateHost', () => {
  it('blocks loopback, private, link-local and local names', () => {
    for (const h of [
      'localhost',
      'foo.localhost',
      '127.0.0.1',
      '127.1.2.3',
      '10.0.0.5',
      '192.168.1.1',
      '172.16.0.1',
      '172.31.255.255',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
      'fe80::1',
      'fd00::1',
      'metadata.google.internal',
    ]) {
      expect(isPrivateHost(h), h).toBe(true)
    }
  })

  it('allows public hosts', () => {
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '2606:4700::1111', 'en.wikipedia.org']) {
      expect(isPrivateHost(h), h).toBe(false)
    }
  })

  it('fetch_url refuses private hosts and non-http schemes before any request', () => {
    const t = http.tools[0]
    const build = (url: string) => buildRequest(t, normalizeArgs(t, { url }))
    expect(() => build('http://127.0.0.1:8080/admin')).toThrow(/private/)
    expect(() => build('http://169.254.169.254/latest/meta-data')).toThrow(/private/)
    expect(() => build('http://[::1]/')).toThrow(/private/)
    expect(() => build('http://2130706433/')).toThrow(/private/) // decimal 127.0.0.1
    expect(() => build('file:///etc/passwd')).toThrow(/http/)
    expect(() => build('ftp://example.com/x')).toThrow(/http/)
    expect(build('https://example.com/page').path).toBe('https://example.com/page')
  })
})

describe('htmlToText', () => {
  it('strips scripts, styles, comments and tags; decodes entities; collapses whitespace', () => {
    const html = `<!doctype html><html><head><title>T</title><style>body{color:red}</style></head>
      <body><script>alert("x")</script><!-- hidden -->
      <h1>Hello&nbsp;&amp; welcome</h1>
      <p>First   <b>bold</b>
      paragraph.</p><p>Second &lt;tag&gt; &#8212; done</p></body></html>`
    const text = htmlToText(html)
    expect(text).toBe('Hello & welcome\nFirst bold paragraph.\nSecond <tag> \u2014 done')
    expect(text).toContain('Hello & welcome')
    expect(text).toContain('First bold paragraph.')
    expect(text).toContain('Second <tag> — done')
    expect(text).not.toMatch(/ {2}|\n\n/)
  })

  it('fetch_url returns readable text through the runtime', async () => {
    const rt = new ConnectorRuntime(http, { AGENTDA_CONNECTOR_HTTP_URL: base })
    api.reply(200, '<html><body><script>x()</script><p>Just the text</p></body></html>', 'text/html')
    const r = await rt.call('fetch_url', { url: 'https://example.com/a?b=1' })
    expect(r.text).toBe('Just the text')
    expect(api.last.path).toBe('/a')
    expect(api.last.query.b).toBe('1')
  })
})

describe('rss', () => {
  const rss2 = `<?xml version="1.0"?><rss version="2.0"><channel><title>My Blog</title>
    <item><title>First &amp; best</title><link>https://blog.example/1</link><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>
    <description><![CDATA[<p>Hello <b>world</b></p>]]></description></item>
    <item><title>Second</title><link>https://blog.example/2</link><description>&lt;p&gt;Escaped html&lt;/p&gt;</description></item>
    </channel></rss>`
  const atom = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>
    <link href="https://atom.example/"/>
    <entry><title type="html">Entry one</title><link rel="alternate" href="https://atom.example/e1"/>
    <updated>2024-02-01T00:00:00Z</updated><summary>Summary one</summary></entry>
    <entry><title>Entry two</title><link href="https://atom.example/e2"/><published>2024-02-02T00:00:00Z</published>
    <content type="html">&lt;p&gt;Body two&lt;/p&gt;</content></entry></feed>`

  it('parses RSS 2.0', () => {
    const f = parseFeed(rss2)
    expect(f.title).toBe('My Blog')
    expect(f.items).toEqual([
      { title: 'First & best', link: 'https://blog.example/1', pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT', description: 'Hello world' },
      { title: 'Second', link: 'https://blog.example/2', pubDate: undefined, description: 'Escaped html' },
    ])
  })

  it('parses Atom', () => {
    const f = parseFeed(atom)
    expect(f.title).toBe('Atom Feed')
    expect(f.items).toEqual([
      { title: 'Entry one', link: 'https://atom.example/e1', pubDate: '2024-02-01T00:00:00Z', description: 'Summary one' },
      { title: 'Entry two', link: 'https://atom.example/e2', pubDate: '2024-02-02T00:00:00Z', description: 'Body two' },
    ])
  })

  it('the transform tolerates {} and honours limit; the runtime parses XML responses', async () => {
    const t = rss.tools[0]
    expect(t.transform!({}, {})).toEqual({ items: [] })
    expect((t.transform!(rss2, { limit: 1 }) as any).items).toHaveLength(1)
    const rt = new ConnectorRuntime(rss, { AGENTDA_CONNECTOR_RSS_URL: base })
    api.reply(200, atom, 'application/atom+xml')
    const r = await rt.call('feed_read', { url: 'https://atom.example/feed' })
    expect(JSON.parse(r.text).items[1].link).toBe('https://atom.example/e2')
  })
})
