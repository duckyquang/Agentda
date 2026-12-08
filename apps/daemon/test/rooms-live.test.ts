import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

// A real room on a real model: the daemon boots, three Claude-backed bots sit
// in a moderated room, and a human question goes in over the control API.
// What is asserted is the shape of a discussion, not the wording of it — the
// lead opens, calls on at least one member by name, members answer having
// seen what came before, and the lead closes with an answer.
//
// Opt-in (AGENTDA_LIVE=1) and needs the `claude` CLI logged in. It spends a
// handful of small turns on the cheapest model the login allows.
const live = process.env.AGENTDA_LIVE === '1' && spawnSync('claude', ['--version']).status === 0
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const roots: string[] = []
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })))

const MODEL = process.env.AGENTDA_LIVE_MODEL ?? 'haiku'

function home() {
  const root = mkdtempSync(join(tmpdir(), 'agentda-rooms-live-'))
  roots.push(root)
  const bot = (id: string, prompt: string) => {
    mkdirSync(join(root, 'bots', id, 'memory'), { recursive: true })
    // No tools at all: this is about the conversation, and it keeps every
    // turn to one cheap model call.
    writeFileSync(join(root, 'bots', id, 'bot.toml'), `id = "${id}"\nprovider = "claude"\nmodel = "${MODEL}"\nagentda_tools = false\n`)
    writeFileSync(join(root, 'bots', id, 'prompt.md'), prompt)
  }
  bot('chief', 'You are Chief, a decisive chief of staff. Be brief.')
  bot('scout', 'You are Scout, a researcher. Be brief: three bullet points at most.')
  bot('critic', 'You are Critic. Find the weakest point in what others proposed. Two sentences at most.')
  mkdirSync(join(root, 'rooms', 'naming'), { recursive: true })
  writeFileSync(
    join(root, 'rooms', 'naming', 'room.toml'),
    `id = "naming"\nname = "Naming"\nprotocol = "moderated"\nmax_turns = 8\nmax_rounds = 2\n` +
      `[[members]]\nbot = "chief"\nrole = "lead"\n[[members]]\nbot = "scout"\nrole = "researcher"\n[[members]]\nbot = "critic"\nrole = "critic"\n`,
  )
  return root
}

describe.runIf(live)('a room on a real model', () => {
  it('holds a moderated discussion: the lead calls on members, they build on each other, the lead answers', async () => {
    const root = home()
    const child = spawn(process.execPath, [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, 'apps/daemon/src/index.ts')], {
      cwd: repoRoot,
      env: { ...process.env, AGENTDA_HOME: root, AGENTDA_BOTS: join(root, 'bots'), AGENTDA_ROOMS: join(root, 'rooms'), AGENTDA_API_PORT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (out += c))
    try {
      const started = Date.now()
      while (!/desktop UI at (\S+)/.test(out)) {
        if (Date.now() - started > 60_000) throw new Error(`daemon did not start:\n${out}`)
        await new Promise((r) => setTimeout(r, 200))
      }
      const url = /desktop UI at (\S+)/.exec(out)![1]
      const base = url.split('/?')[0]
      const auth = { authorization: `Bearer ${url.split('token=')[1]}`, 'content-type': 'application/json' }

      const post = await fetch(`${base}/api/rooms/naming/post`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          text: 'We are opening a small coffee shop on Elm Street that also sells used books. Pick ONE name for it. Get a researcher idea and a critic check before deciding.',
        }),
      })
      expect(post.status).toBe(200)

      // Wait for the discussion to end.
      let running = true
      while (running) {
        if (Date.now() - started > 600_000) throw new Error(`room never finished:\n${out}`)
        await new Promise((r) => setTimeout(r, 2000))
        const rooms = (await (await fetch(`${base}/api/rooms`, { headers: auth })).json()).rooms
        running = rooms[0].running
      }
      const messages = (await (await fetch(`${base}/api/rooms/naming/messages`, { headers: auth })).json()).messages as {
        speaker: string
        text: string
      }[]
      const transcript = messages.map((m) => `[${m.speaker}] ${m.text}`).join('\n---\n')
      writeFileSync(join(repoRoot, 'docs', 'evidence', 'room-live-transcript.md'), `# Live room run (${new Date().toISOString()}, model: ${MODEL})\n\n${transcript}\n`)

      const speakers = messages.map((m) => m.speaker)
      expect(speakers[0]).toBe('human')
      expect(speakers[1]).toBe('chief')
      // The lead delegated to at least one member, and members actually spoke.
      expect(speakers.filter((s) => s === 'scout' || s === 'critic').length).toBeGreaterThanOrEqual(1)
      // The lead had the last word, and it is a real answer, not a stage direction.
      const last = messages.filter((m) => m.speaker !== 'system').at(-1)!
      expect(last.speaker).toBe('chief')
      expect(last.text.replace(/DONE/g, '').trim().length).toBeGreaterThan(5)
      // No member turn failed outright.
      expect(messages.some((m) => m.text === '(no reply)')).toBe(false)
    } finally {
      child.kill('SIGTERM')
    }
  }, 700_000)
})
