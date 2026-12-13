import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const NAME = /^[A-Z][A-Z0-9_]*$/

// What a person pastes into the setup page while the daemon is running: API
// keys and connector tokens. They sit in one 0600 file in the daemon's home,
// next to the Telegram tokens and for the same reason: a bot folder is meant
// to be copied and shared, and a key is not.
//
// Names are environment variable names (OPENAI_API_KEY, GITHUB_TOKEN), so the
// code that already takes an env argument reads a stored value exactly as it
// reads one from the shell, with no mapping in between.
//
// Values leave through env() and are never copied into process.env. Child
// processes inherit process.env, the vendor CLIs less only what cliEnv can
// tell by its name or by a password in a URL, and a key should reach only the
// code that asked for it.
export class SecretStore {
  constructor(private path: string) {}

  private read(): Map<string, string> {
    if (!existsSync(this.path)) return new Map()
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
      // Only the shape set() writes. These values are laid over an
      // environment, so a null or a number left by a hand edit must not pass
      // for a key that is there.
      return new Map(
        Object.entries(parsed ?? {}).filter((e): e is [string, string] => NAME.test(e[0]) && typeof e[1] === 'string' && e[1] !== ''),
      )
    } catch {
      // A corrupt file must not stop the daemon booting: the setup page can
      // take the keys again and write a fresh one.
      return new Map()
    }
  }

  private write(all: Map<string, string>): void {
    mkdirSync(dirname(this.path), { recursive: true })
    // Written beside the file and moved over it, never into it. Writing into a
    // file that was left readable puts the new keys in front of whoever already
    // has it open, and no chmod afterwards takes that back. A crash part-way
    // also leaves the old keys, not half a file that reads as none.
    const tmp = `${this.path}.tmp`
    rmSync(tmp, { force: true }) // a leftover keeps its old mode otherwise
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(all), null, 2), { mode: 0o600 })
    renameSync(tmp, this.path)
  }

  get(name: string): string | undefined {
    return this.read().get(name)
  }

  // Names only, so a list of what is connected cannot carry a value into a log
  // or an API response by accident.
  names(): string[] {
    return [...this.read().keys()]
  }

  set(name: string, value: string): void {
    const v = value.trim()
    if (!NAME.test(name)) throw new Error('a secret name must be capitals, digits or underscores, like OPENAI_API_KEY')
    if (!v) throw new Error(`${name} cannot be empty`)
    // A line break in the middle is a paste gone wrong, and a value like that
    // could not be sent in an HTTP header anyway.
    if (/[\r\n]/.test(v)) throw new Error(`${name} cannot contain a line break`)
    this.write(this.read().set(name, v))
  }

  remove(name: string): boolean {
    const all = this.read()
    if (!all.delete(name)) return false
    this.write(all)
    return true
  }

  // The environment to hand a credential consumer. A stored value wins over
  // one already in base: it is what the person entered on the page, where a
  // variable left in the shell may be one they forgot about.
  env(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return { ...base, ...Object.fromEntries(this.read()) }
  }
}
