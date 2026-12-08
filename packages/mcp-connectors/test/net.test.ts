import { describe, expect, it } from 'vitest'
import { connector, ConnectorRuntime } from '../src/index'
import { fetchPublic } from '../src/net'

// SSRF guard for the connectors that fetch model-chosen URLs. The fake fetch
// stands in for the network so the test never leaves the machine; DNS for
// literal IPs resolves locally.
describe('public-only fetching', () => {
  it('follows a redirect to a public address but refuses one to a private address', async () => {
    const hops: string[] = []
    const fake = (async (url: string) => {
      hops.push(url)
      if (url === 'http://93.184.216.34/a') return new Response('', { status: 302, headers: { location: 'http://93.184.216.35/b' } })
      if (url === 'http://93.184.216.35/b') return new Response('', { status: 301, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
      return new Response('ok')
    }) as unknown as typeof fetch
    await expect(fetchPublic(fake, 'http://93.184.216.34/a', { method: 'GET' })).rejects.toThrow(/private or local address: 169\.254\.169\.254/)
    expect(hops).toEqual(['http://93.184.216.34/a', 'http://93.184.216.35/b'])
  })

  it('refuses a public-looking name that resolves to a private address', async () => {
    const fake = (async () => new Response('never')) as unknown as typeof fetch
    const dns = async (host: string) => (host === 'innocent.example' ? [{ address: '93.184.216.34' }, { address: '10.0.0.5' }] : [])
    await expect(fetchPublic(fake, 'http://innocent.example/', {}, 5, dns)).rejects.toThrow(/resolves to a private address \(10\.0\.0\.5\)/)
  })

  it('caps redirect chains', async () => {
    let n = 0
    const fake = (async () => new Response('', { status: 302, headers: { location: `http://93.184.216.34/${n++}` } })) as unknown as typeof fetch
    await expect(fetchPublic(fake, 'http://93.184.216.34/', {})).rejects.toThrow(/too many redirects/)
  })

  it('the http connector goes through the guard when no override is set', async () => {
    const fake = (async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1:9/' } })) as unknown as typeof fetch
    const rt = new ConnectorRuntime(connector('http')!, {}, fake)
    await expect(rt.call('fetch_url', { url: 'http://93.184.216.34/' })).rejects.toThrow(/private or local/)
  })
})
