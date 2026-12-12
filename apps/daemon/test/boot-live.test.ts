import { spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { afterAll, describe, expect, it } from 'vitest'

// The daemon's entry point is a 600-line script that wires a gate server, a
// control API, a scheduler and up to three chat bridges at module top level.
// Nothing else can import it — so nothing else notices when it stops starting.
//
// This boots the real process and watches what it says. It needs no provider,
// no token and no network: a daemon with one local bot and no bridges is a
// complete, running daemon.
const live = process.env.AGENTDA_LIVE === '1'
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

function botHome(extra = '') {
  const root = mkdtempSync(join(tmpdir(), 'agentda-boot-'))
  roots.push(root)
  mkdirSync(join(root, 'bots', 'tester', 'memory'), { recursive: true })
  writeFileSync(join(root, 'bots', 'tester', 'bot.toml'), `id = "tester"\nname = "Tester"\nprovider = "ollama"\nmode = "ask"\n${extra}`)
  writeFileSync(join(root, 'bots', 'tester', 'prompt.md'), 'You are terse.')
  return root
}

function boot(root: string, env: Record<string, string> = {}, args: string[] = []) {
  // No key or token from this shell: test:live reads .env.local, where the
  // README puts a chat bridge's token, and with one every daemon here would
  // join the real chat. What a test hands in is its own.
  const shell = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_(KEY|TOKEN|SECRET)$|^GOOGLE_/.test(k)))
  const child = spawn(
    process.execPath,
    [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, 'apps/daemon/src/index.ts'), ...args],
    {
      cwd: repoRoot,
      env: { ...shell, AGENTDA_HOME: root, AGENTDA_BOTS: join(root, 'bots'), AGENTDA_API_PORT: '0', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let out = ''
  child.stdout.on('data', (c) => (out += c))
  child.stderr.on('data', (c) => (out += c))
  const waitFor = (re: RegExp, ms = 60_000) =>
    new Promise<RegExpMatchArray>((resolve, reject) => {
      const started = Date.now()
      const tick = setInterval(() => {
        const m = out.match(re)
        if (m) {
          clearInterval(tick)
          resolve(m)
        } else if (Date.now() - started > ms) {
          clearInterval(tick)
          reject(new Error(`never saw ${re}. Output so far:\n${out}`))
        }
      }, 100)
    })
  // close, not exit: exit can come before the last of the output has been read.
  const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
  return { child, waitFor, exited, output: () => out }
}

describe.runIf(live)('the daemon actually starts', () => {
  it('comes up with no token at all and serves the desktop API', async () => {
    const d = boot(botHome())
    const [, url] = await d.waitFor(/desktop UI at (\S+)/)
    expect(d.output()).toContain('gate listening on 127.0.0.1')
    // Optional means optional: no Telegram, no Slack, no Discord, still a daemon.
    // Waited for, since it is written after the link, in a write of its own.
    await d.waitFor(/running desktop-only/)

    const base = url.split('/?')[0]
    const token = url.split('token=')[1]
    const state = await (await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json()
    expect(state.bots.map((b: { id: string }) => b.id)).toEqual(['tester'])

    d.child.kill('SIGTERM')
    expect(await d.exited).toBe(0)
    // Graceful, not killed: the shutdown path has to run, or approvals are
    // stranded and the database is left mid-write.
    expect(d.output()).toContain('shutting down')
  }, 120_000)

  it('prints a pairing code per platform in use, and none when no bridge is running', async () => {
    const d = boot(botHome())
    // The last thing a start with no bridge says, so a code would be out by now.
    await d.waitFor(/running desktop-only/)
    expect(d.output()).not.toContain('PAIRING CODE')
    d.child.kill('SIGTERM')
    await d.exited
  }, 120_000)

  // Root can write anywhere, so there it would start.
  it.skipIf(process.getuid?.() === 0)('says which folder it cannot write, and stops', async () => {
    const root = botHome()
    chmodSync(root, 0o555)
    try {
      const d = boot(root)
      expect(await d.exited).toBe(1)
      expect(d.output()).toContain(`cannot write to ${root}: give it to the user the daemon runs as (uid ${process.getuid?.()})`)
      expect(d.output()).not.toContain('SqliteError')
    } finally {
      chmodSync(root, 0o755)
    }
  }, 120_000)

  it('attaches a bot’s packs at boot and says so when one cannot work', async () => {
    // `mailer` is not installed, so the daemon has to name it rather than start
    // a bot that quietly has fewer tools than its config claims.
    const d = boot(botHome('packs = ["thinking", "mailer"]\n'))
    const [, url] = await d.waitFor(/desktop UI at (\S+)/)
    // On stderr, which may reach us after stdout's link.
    await d.waitFor(/tester: tester names a pack that is not installed: mailer/)

    const base = url.split('/?')[0]
    const token = url.split('token=')[1]
    const bot = await (await fetch(`${base}/api/bots/tester`, { headers: { authorization: `Bearer ${token}` } })).json()
    expect(bot.autoApprove).toContain('mcp__thinking__sequentialthinking')

    d.child.kill('SIGTERM')
    await d.exited
  }, 120_000)

  it('installs the assistant on the first run, so a new home has someone to talk to, and only then', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentda-boot-empty-'))
    roots.push(root)
    mkdirSync(join(root, 'bots'), { recursive: true })
    const first = boot(root)
    const [, url] = await first.waitFor(/desktop UI at (\S+)/)
    expect(first.output()).toContain(`first run: installed the assistant in ${join(root, 'bots')}`)
    const state = async (u: string) =>
      (await (await fetch(`${u.split('/?')[0]}/api/state`, { headers: { authorization: `Bearer ${u.split('token=')[1]}` } })).json()) as { bots: { id: string; provider: string }[] }
    expect((await state(url)).bots).toMatchObject([{ id: 'assistant', provider: 'openai-api' }])
    expect(existsSync(join(root, 'bots', 'assistant', 'prompt.md'))).toBe(true)
    first.child.kill('SIGTERM')
    expect(await first.exited).toBe(0)

    // The second run finds it there and leaves it, edits and all.
    writeFileSync(join(root, 'bots', 'assistant', 'prompt.md'), 'Edited by hand.')
    const second = boot(root)
    const [, again] = await second.waitFor(/desktop UI at (\S+)/)
    expect(second.output()).not.toContain('first run')
    expect((await state(again)).bots.map((b) => b.id)).toEqual(['assistant'])
    expect(readFileSync(join(root, 'bots', 'assistant', 'prompt.md'), 'utf8')).toBe('Edited by hand.')
    second.child.kill('SIGTERM')
    await second.exited
  }, 120_000)

  it('keeps its control token across a restart, in a file only its owner can read, unless one is handed in', async () => {
    const root = botHome()
    const first = boot(root)
    const [, url] = await first.waitFor(/desktop UI at (\S+)/)
    first.child.kill('SIGTERM')
    await first.exited
    const token = url.split('token=')[1]
    expect(token).toMatch(/^[0-9a-f]{48}$/)
    expect(statSync(join(root, 'control-token')).mode & 0o777).toBe(0o600)

    // Loosened by hand, or by a restore from a backup, it is tightened again.
    chmodSync(join(root, 'control-token'), 0o644)
    const second = boot(root)
    const [, again] = await second.waitFor(/desktop UI at (\S+)/)
    second.child.kill('SIGTERM')
    await second.exited
    // An open page keeps working through a restart only if this holds.
    expect(again.split('token=')[1]).toBe(token)
    expect(statSync(join(root, 'control-token')).mode & 0o777).toBe(0o600)

    const handed = boot(root, { AGENTDA_API_TOKEN: 'handed-in-token' })
    const [, mine] = await handed.waitFor(/desktop UI at (\S+)/)
    expect(mine.endsWith('?token=handed-in-token')).toBe(true)
    const status = (await fetch(`${mine.split('/?')[0]}/api/state`, { headers: { authorization: 'Bearer handed-in-token' } })).status
    handed.child.kill('SIGTERM')
    await handed.exited
    expect(status).toBe(200)
    // The stored one is left for the next run without it.
    expect(readFileSync(join(root, 'control-token'), 'utf8')).toBe(token)
  }, 120_000)

  it('writes a new token into a file of its own, not into one others may already have open', async () => {
    const root = botHome()
    const path = join(root, 'control-token')
    writeFileSync(path, 'not a token\n', { mode: 0o644 })
    chmodSync(path, 0o644)
    // Opened while the file was readable by anyone: a chmod afterwards does
    // not take a handle back.
    const held = openSync(path, 'r')
    const d = boot(root)
    const [, url] = await d.waitFor(/desktop UI at (\S+)/)
    d.child.kill('SIGTERM')
    await d.exited
    const token = url.split('token=')[1]
    const seen = readFileSync(held, 'utf8')
    closeSync(held)
    expect(seen.includes(token)).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe(token)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  }, 120_000)

  it('keeps a token handed in through the environment out of every process it starts, a bot’s own tools among them', async () => {
    const root = botHome()
    // A stand-in for the command --open runs, which writes down the token it
    // inherited, if any.
    const fake = join(root, 'fake-bin')
    mkdirSync(fake)
    for (const cmd of ['open', 'xdg-open']) writeFileSync(join(fake, cmd), '#!/bin/sh\necho "${AGENTDA_API_TOKEN:-none}" > "$OPENED"\n', { mode: 0o755 })
    const opened = join(root, 'opened.txt')
    const d = boot(root, { AGENTDA_API_TOKEN: 'handed-in-token', PATH: `${fake}:${process.env.PATH}`, OPENED: opened }, ['--open'])
    const [, url] = await d.waitFor(/desktop UI at (\S+)/)
    const started = Date.now()
    while (!existsSync(opened) && Date.now() - started < 10_000) await new Promise((r) => setTimeout(r, 100))
    const status = (await fetch(`${url.split('/?')[0]}/api/state`, { headers: { authorization: 'Bearer handed-in-token' } })).status
    d.child.kill('SIGTERM')
    await d.exited
    expect(status).toBe(200)
    expect(readFileSync(opened, 'utf8')).toBe('none\n')
  }, 120_000)

  // The command that opens a browser shows its arguments to every user of the
  // machine, so it gets a ticket the page trades once for the token.
  it('hands the browser a one-time ticket when started with --open, never the token, and the page it opens signs in with it once', async () => {
    // An empty home: the assistant installed there has no model yet, so a
    // page that got in lands on the first step of setup.
    const root = mkdtempSync(join(tmpdir(), 'agentda-boot-open-'))
    roots.push(root)
    mkdirSync(join(root, 'bots'))
    // Stand-ins for the commands that open a browser, which write down what
    // they were asked to open.
    const fake = join(root, 'fake-bin')
    mkdirSync(fake)
    for (const cmd of ['open', 'xdg-open']) writeFileSync(join(fake, cmd), '#!/bin/sh\necho "$@" >> "$OPENED"\n', { mode: 0o755 })
    const opened = join(root, 'opened.txt')
    // What the stand-ins were handed is then opened in Chromium, launched as
    // chat-ui-live launches it.
    const browser = await chromium.launch({ channel: 'chromium', executablePath: process.env.AGENTDA_CHROMIUM })
    const d = boot(root, { PATH: `${fake}:${process.env.PATH}`, OPENED: opened }, ['--open'])
    try {
      const [, url] = await d.waitFor(/desktop UI at (\S+)/)
      const started = Date.now()
      while (!existsSync(opened) && Date.now() - started < 10_000) await new Promise((r) => setTimeout(r, 100))
      const base = url.split('/?')[0]
      const token = url.split('token=')[1]
      // The printed link is as it was: the person's own terminal shows it, and
      // the desktop shell reads it there.
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{48}$/)
      const handed = readFileSync(opened, 'utf8').split('\n').filter(Boolean)
      expect(handed).toEqual([expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/\?ticket=[0-9a-f]{48}$/)])
      expect(handed[0].startsWith(`${base}/`)).toBe(true)
      expect(handed[0].includes(token)).toBe(false)

      const page = await browser.newPage()
      await page.goto(handed[0])
      await page.getByRole('heading', { name: 'Choose a model' }).waitFor()
      expect(page.url()).toBe(`${base}/`)
      expect(await page.evaluate(() => sessionStorage.getItem('agentda-token'))).toBe(token)
      const again = await browser.newPage()
      await again.goto(handed[0])
      await again.getByRole('heading', { name: 'This link was already used' }).waitFor()
      const printed = await browser.newPage()
      await printed.goto(url)
      await printed.getByRole('heading', { name: 'Choose a model' }).waitFor()
    } finally {
      await browser.close()
      d.child.kill('SIGTERM')
      await d.exited
    }
  }, 120_000)

  // The chat page links to the control panel without the token, and the panel
  // takes the one the tab keeps: every route either calls still asks for it,
  // but the one that trades a ticket for it.
  it('serves the chat page at / and the control panel at /advanced without the token, and nothing they call', async () => {
    const d = boot(botHome())
    const [, url] = await d.waitFor(/desktop UI at (\S+)/)
    const base = url.split('/?')[0]
    const chat = await fetch(`${base}/`)
    const advanced = await fetch(`${base}/advanced`)
    const state = await fetch(`${base}/api/state`)
    d.child.kill('SIGTERM')
    await d.exited
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]+$/)
    expect(chat.status).toBe(200)
    expect(chat.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(advanced.status).toBe(200)
    expect(advanced.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(state.status).toBe(401)
  }, 120_000)

  it('shuts down with its parent when the desktop shell asks it to', async () => {
    const d = boot(botHome(), { AGENTDA_EXIT_WITH_PARENT: '1' })
    await d.waitFor(/desktop UI at/)
    // The window being killed outright is the case this exists for: no signal
    // arrives, only the pipe closing.
    d.child.stdin.end()
    expect(await d.exited).toBe(0)
    expect(d.output()).toContain('shutting down')
  }, 120_000)
})
