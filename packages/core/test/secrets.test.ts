import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SecretStore } from '../src/index'

const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))
const store = () => {
  const root = mkdtempSync(join(tmpdir(), 'agentda-sec-'))
  roots.push(root)
  return new SecretStore(join(root, 'secrets.json'))
}
// Shaped like a key and issued by nobody.
const FAKE_KEY = 'sk-test-0000-not-a-real-key'

describe('the secret store', () => {
  it('keeps a pasted key off group-readable disk, and lists names without values', () => {
    const s = store()
    s.set('OPENAI_API_KEY', FAKE_KEY)
    expect(s.get('OPENAI_API_KEY')).toBe(FAKE_KEY)
    expect(s.names()).toEqual(['OPENAI_API_KEY'])
    expect(statSync((s as any).path).mode & 0o077).toBe(0) // owner only
  })

  it('closes up a file that was left readable by others', () => {
    const s = store()
    // The second is what an interrupted save leaves beside the first, and the
    // next save writes there before moving it into place.
    for (const left of [(s as any).path, `${(s as any).path}.tmp`]) {
      writeFileSync(left, '{}')
      chmodSync(left, 0o644)
    }
    s.set('GITHUB_TOKEN', FAKE_KEY)
    expect(statSync((s as any).path).mode & 0o077).toBe(0)
  })

  it('keeps a new key from whoever opened the file while it was readable', () => {
    const s = store()
    writeFileSync((s as any).path, '{}')
    chmodSync((s as any).path, 0o644)
    // An open handle outlives a chmod, so the key must never be written into
    // the file that handle is on.
    const theirs = openSync((s as any).path, 'r')
    s.set('GITHUB_TOKEN', FAKE_KEY)
    expect(readFileSync(theirs, 'utf8')).toBe('{}')
    closeSync(theirs)
    expect(s.get('GITHUB_TOKEN')).toBe(FAKE_KEY)
  })

  it('drops the whitespace a paste brings along with the key', () => {
    const s = store()
    s.set('GITHUB_TOKEN', `  ${FAKE_KEY}\n`)
    expect(s.get('GITHUB_TOKEN')).toBe(FAKE_KEY)
  })

  it('rejects what could not be an environment variable before it is stored', () => {
    const s = store()
    for (const name of ['', 'openai_api_key', '1PASSWORD', 'HAS SPACE', 'A-B', '__proto__']) {
      expect(() => s.set(name, FAKE_KEY), name).toThrow(/secret name/)
    }
    for (const value of ['', '   ', '\n']) {
      expect(() => s.set('OPENAI_API_KEY', value), JSON.stringify(value)).toThrow(/cannot be empty/)
    }
    for (const value of ['sk-one\nsk-two', 'sk-one\rsk-two', 'sk-one\r\nsk-two']) {
      // The message goes back to the page and into logs, so it names the
      // secret and never repeats what was typed.
      expect(() => s.set('OPENAI_API_KEY', value)).toThrow(/^OPENAI_API_KEY cannot contain a line break$/)
    }
    expect(s.names()).toEqual([])
  })

  it('reads a corrupt file as empty rather than taking the daemon down with it', () => {
    const s = store()
    writeFileSync((s as any).path, '{ not json')
    expect(s.names()).toEqual([])
    expect(s.env({})).toEqual({})
    s.set('OPENAI_API_KEY', FAKE_KEY)
    expect(s.get('OPENAI_API_KEY')).toBe(FAKE_KEY)
  })

  it('does not report a key as present when a hand edit left it without a value', () => {
    const s = store()
    writeFileSync((s as any).path, JSON.stringify({ GITHUB_TOKEN: null, OPENAI_API_KEY: 42, GEMINI_API_KEY: '', lower: 'x', ANTHROPIC_API_KEY: FAKE_KEY }))
    expect(s.names()).toEqual(['ANTHROPIC_API_KEY'])
    expect(s.env({ GEMINI_API_KEY: 'from-the-shell' })).toEqual({ GEMINI_API_KEY: 'from-the-shell', ANTHROPIC_API_KEY: FAKE_KEY })
  })

  it('forgets a secret, and says whether there was one to forget', () => {
    const s = store()
    s.set('GITHUB_TOKEN', FAKE_KEY)
    s.set('OPENAI_API_KEY', FAKE_KEY)
    expect(s.remove('GITHUB_TOKEN')).toBe(true)
    expect(s.get('GITHUB_TOKEN')).toBeUndefined()
    expect(s.names()).toEqual(['OPENAI_API_KEY'])
    expect(s.remove('GITHUB_TOKEN')).toBe(false)
    expect(s.remove('constructor')).toBe(false)
  })

  it('sees a value written through another instance, because nothing is cached', () => {
    const s = store()
    const other = new SecretStore((s as any).path)
    s.set('GITHUB_TOKEN', FAKE_KEY)
    expect(other.get('GITHUB_TOKEN')).toBe(FAKE_KEY)
    other.remove('GITHUB_TOKEN')
    expect(s.names()).toEqual([])
  })

  it('lays stored values over the environment it is given, and the stored one wins', () => {
    const s = store()
    s.set('GITHUB_TOKEN', FAKE_KEY)
    expect(s.env({ GITHUB_TOKEN: 'from-the-shell', PATH: '/usr/bin' })).toEqual({ GITHUB_TOKEN: FAKE_KEY, PATH: '/usr/bin' })
  })

  it('never writes a stored secret into process.env itself', () => {
    // A child started without an environment of its own inherits process.env,
    // and the vendor CLIs get whatever of it cliEnv can't tell is a secret by
    // its name, so a key that landed there could reach them.
    const s = store()
    const before = { ...process.env }
    s.set('AGENTDA_SECRET_STORE_TEST', FAKE_KEY)
    const env = s.env()
    expect(env.AGENTDA_SECRET_STORE_TEST).toBe(FAKE_KEY)
    expect(env.PATH).toBe(process.env.PATH)
    env.AGENTDA_SECRET_STORE_TEST_TWO = 'set on the copy'
    expect(process.env).toEqual(before)
  })
})
