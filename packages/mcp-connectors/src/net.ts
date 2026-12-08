import { lookup } from 'node:dns/promises'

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

// For connectors whose whole job is fetching a URL the model chose (http, rss).
// The URL is checked when the request is built, but that is not enough on its
// own: a public URL can redirect to 169.254.169.254, and a public-looking name
// can resolve to 10.0.0.5. So every hop is resolved and checked before it is
// fetched, and redirects are followed by hand.
export type Resolver = (host: string) => Promise<{ address: string }[]>
const systemResolver: Resolver = (host) => lookup(host, { all: true })

export async function assertPublic(url: string, resolve: Resolver = systemResolver): Promise<void> {
  const u = new URL(url)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`refusing ${u.protocol} URLs`)
  if (isPrivateHost(u.hostname)) throw new Error(`refusing to fetch a private or local address: ${u.hostname}`)
  // A name that does not resolve will not connect either, so it passes here
  // and fails at fetch.
  const addrs = await resolve(u.hostname.replace(/^\[|\]$/g, '')).catch(() => [])
  const bad = addrs.find((a) => isPrivateHost(a.address))
  if (bad) throw new Error(`refusing ${u.hostname}: it resolves to a private address (${bad.address})`)
  // DNS can still change between this check and the connection; that window
  // is small and stated rather than hidden.
}

export async function fetchPublic(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  maxHops = 5,
  resolve: Resolver = systemResolver,
): Promise<Response> {
  let current = url
  for (let hop = 0; hop <= maxHops; hop++) {
    await assertPublic(current, resolve)
    const res = await fetchImpl(current, { ...init, redirect: 'manual' })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString()
      // A redirect turns a POST into a GET for 301-303; these connectors only
      // GET, so the body never needs carrying.
      init = { ...init, method: 'GET', body: undefined }
      continue
    }
    return res
  }
  throw new Error(`too many redirects (more than ${maxHops})`)
}
