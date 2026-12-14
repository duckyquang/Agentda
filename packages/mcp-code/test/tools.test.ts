import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodeWorkspace, globToRegExp, isPrivateAddress } from '../src/lib'

// The coding hands, tested as plain methods: C1–C6 of the v2 spec. Each test
// gets its own temp root; the state dir sits outside it so walks stay clean.
// SYNTHETIC: every file, command and repository is made up in a temp folder,
// and the ssh that git_push goes through is a stand-in.
const made: string[] = []
const workspaces: CodeWorkspace[] = []

function setup(opts: { bashTimeoutMs?: number } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'agentda-code-')))
  made.push(base)
  const root = join(base, 'root')
  mkdirSync(root)
  const ws = new CodeWorkspace({ roots: [root], stateDir: join(base, 'state'), ...opts })
  workspaces.push(ws)
  return { base, root, ws, f: (p: string) => join(root, p) }
}

afterEach(() => {
  for (const ws of workspaces.splice(0)) ws.dispose()
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('C1: read / write / edit / multi_edit', () => {
  it('reads with cat -n numbering, offset and limit', () => {
    const { ws, f } = setup()
    writeFileSync(f('a.txt'), 'one\ntwo\nthree\nfour\nfive\n')
    expect(ws.read('a.txt')).toBe('     1\tone\n     2\ttwo\n     3\tthree\n     4\tfour\n     5\tfive')
    const part = ws.read('a.txt', { offset: 2, limit: 2 })
    expect(part).toContain('     2\ttwo\n     3\tthree')
    expect(part).not.toContain('four')
    expect(part).toMatch(/lines 2-3 of 5; pass offset=4/)
    expect(ws.read('a.txt', { offset: 99 })).toMatch(/past the end/)
  })

  it('truncates very long lines and refuses directories and binaries', () => {
    const { ws, f } = setup()
    writeFileSync(f('long.txt'), 'x'.repeat(5000))
    expect(ws.read('long.txt')).toContain('[line truncated]')
    mkdirSync(f('dir'))
    expect(() => ws.read('dir')).toThrow(/directory — use ls/)
    writeFileSync(f('bin'), Buffer.from([1, 2, 0, 3]))
    expect(() => ws.read('bin')).toThrow(/binary/)
    expect(() => ws.read('missing.txt')).toThrow(/not found/)
  })

  it('write creates files and parent dirs, but an existing file must be read first', () => {
    const { ws, f } = setup()
    expect(ws.write('deep/new/x.txt', 'hi')).toMatch(/created .*x\.txt .*checkpoint cp-/)
    expect(readFileSync(f('deep/new/x.txt'), 'utf8')).toBe('hi')
    writeFileSync(f('exists.txt'), 'old')
    expect(() => ws.write('exists.txt', 'new')).toThrow(/read .* first/)
    ws.read('exists.txt')
    expect(ws.write('exists.txt', 'new')).toMatch(/overwrote/)
    expect(readFileSync(f('exists.txt'), 'utf8')).toBe('new')
    // Our own write refreshes the read state, so a second write is allowed.
    expect(ws.write('exists.txt', 'newer')).toMatch(/overwrote/)
  })

  it('edit requires uniqueness, reports the match count, and supports replace_all', () => {
    const { ws, f } = setup()
    writeFileSync(f('c.ts'), 'let a = 1\nlet a = 1\nlet b = 2\n')
    ws.read('c.ts')
    expect(() => ws.edit('c.ts', 'let a = 1', 'let a = 3')).toThrow(/occurs 2 times/)
    expect(() => ws.edit('c.ts', 'nope', 'x')).toThrow(/not found/)
    expect(() => ws.edit('c.ts', 'let b', 'let b')).toThrow(/identical/)
    const out = ws.edit('c.ts', 'let b = 2', 'let b = $&')
    expect(out).toMatch(/edited/)
    expect(out).toContain('     3\tlet b = $&') // snippet with line numbers; $& stays literal
    expect(ws.edit('c.ts', 'let a = 1', 'let a = 9', true)).toMatch(/2 replacements/)
    expect(readFileSync(f('c.ts'), 'utf8')).toBe('let a = 9\nlet a = 9\nlet b = $&\n')
  })

  it('multi_edit is atomic: one bad edit and nothing is written', () => {
    const { ws, f } = setup()
    writeFileSync(f('m.txt'), 'alpha beta gamma')
    ws.read('m.txt')
    expect(() => ws.multi_edit('m.txt', [
      { old_string: 'alpha', new_string: 'ALPHA' },
      { old_string: 'missing', new_string: 'x' },
    ])).toThrow(/edit #2 failed, no changes made/)
    expect(readFileSync(f('m.txt'), 'utf8')).toBe('alpha beta gamma')
    expect(ws.checkpoints()).toBe('(no checkpoints)')
    // Sequential: the second edit sees the first one's result.
    ws.multi_edit('m.txt', [
      { old_string: 'alpha', new_string: 'delta' },
      { old_string: 'delta beta', new_string: 'delta BETA' },
    ])
    expect(readFileSync(f('m.txt'), 'utf8')).toBe('delta BETA gamma')
    expect(ws.checkpoints().split('\n')).toHaveLength(1)
  })
})

describe('C2: read-before-edit and staleness', () => {
  it('refuses an edit without a prior read', () => {
    const { ws, f } = setup()
    writeFileSync(f('x.txt'), 'hello')
    expect(() => ws.edit('x.txt', 'hello', 'bye')).toThrow(/read .* first/)
    expect(() => ws.multi_edit('x.txt', [{ old_string: 'hello', new_string: 'bye' }])).toThrow(/read .* first/)
    expect(readFileSync(f('x.txt'), 'utf8')).toBe('hello')
  })

  it('refuses an edit when the file changed on disk after the read', () => {
    const { ws, f } = setup()
    writeFileSync(f('x.txt'), 'hello')
    ws.read('x.txt')
    writeFileSync(f('x.txt'), 'hello world') // someone else got there first
    expect(() => ws.edit('x.txt', 'hello', 'bye')).toThrow(/changed on disk/)
    expect(() => ws.write('x.txt', 'bye')).toThrow(/changed on disk/)
    ws.read('x.txt')
    expect(ws.edit('x.txt', 'world', 'there')).toMatch(/edited/)
  })

  it('catches a same-size rewrite even with the mtime put back', () => {
    const { ws, f } = setup()
    writeFileSync(f('x.txt'), 'aaaa')
    utimesSync(f('x.txt'), 1000, 1000)
    ws.read('x.txt')
    writeFileSync(f('x.txt'), 'bbbb')
    utimesSync(f('x.txt'), 1000, 1000)
    expect(() => ws.edit('x.txt', 'bbbb', 'c')).toThrow(/changed on disk/)
  })
})

describe('C1: glob / grep / ls', () => {
  function tree() {
    const s = setup()
    mkdirSync(s.f('src/lib'), { recursive: true })
    mkdirSync(s.f('node_modules/pkg'), { recursive: true })
    writeFileSync(s.f('src/index.ts'), 'export const A = 1\n// TODO first\n')
    writeFileSync(s.f('src/lib/util.ts'), 'line1\nline2\nfunction helper() {}\nline4\nline5\n')
    writeFileSync(s.f('src/lib/view.tsx'), 'const todo = "lower"\n')
    writeFileSync(s.f('README.md'), '# todo list\n')
    writeFileSync(s.f('node_modules/pkg/index.ts'), 'TODO hidden\n')
    return s
  }

  it('glob matches **, *, ?, {a,b} and skips node_modules', () => {
    const { ws, f } = tree()
    const all = ws.glob('**/*.ts').split('\n')
    expect(all.sort()).toEqual([f('src/index.ts'), f('src/lib/util.ts')].sort())
    expect(ws.glob('*.md')).toBe(f('README.md'))
    expect(ws.glob('src/*.ts')).toBe(f('src/index.ts'))
    expect(ws.glob('src/**/*.{ts,tsx}').split('\n')).toHaveLength(3)
    expect(ws.glob('src/lib/vie?.tsx')).toBe(f('src/lib/view.tsx'))
    expect(ws.glob('*.ts', 'src/lib')).toBe(f('src/lib/util.ts'))
    expect(ws.glob('**/*.py')).toBe('No files found')
    expect(globToRegExp('src/**/*.ts').test('src/a.ts')).toBe(true)
  })

  it('glob sorts newest first', () => {
    const { ws, f } = tree()
    utimesSync(f('src/index.ts'), 1000, 1000)
    utimesSync(f('src/lib/util.ts'), 5000, 5000)
    expect(ws.glob('**/*.ts').split('\n')[0]).toBe(f('src/lib/util.ts'))
  })

  it('grep: files_with_matches, ignore_case, glob filter, count', () => {
    const { ws, f } = tree()
    expect(ws.grep('TODO')).toBe(f('src/index.ts'))
    const ci = ws.grep('todo', { ignore_case: true }).split('\n').sort()
    expect(ci).toEqual([f('README.md'), f('src/index.ts'), f('src/lib/view.tsx')].sort())
    expect(ws.grep('todo', { ignore_case: true, glob: '*.tsx' })).toBe(f('src/lib/view.tsx'))
    expect(ws.grep('todo', { ignore_case: true, glob: 'src/**/*.ts' })).toBe(f('src/index.ts'))
    expect(ws.grep('line', { output_mode: 'count' })).toBe(`${f('src/lib/util.ts')}:4`)
    expect(ws.grep('nothing-here')).toBe('No matches found')
    expect(() => ws.grep('(')).toThrow(/invalid regular expression/)
  })

  it('grep content mode with line numbers and context', () => {
    const { ws, f } = tree()
    const out = ws.grep('helper', { output_mode: 'content', context: 1 })
    const p = f('src/lib/util.ts')
    expect(out).toBe(`${p}-2-line2\n${p}:3:function helper() {}\n${p}-4-line4`)
    // Non-adjacent groups get a separator; head_limit trims.
    const two = ws.grep('line[15]', { output_mode: 'content', path: 'src/lib/util.ts' })
    expect(two).toBe(`${p}:1:line1\n--\n${p}:5:line5`)
    expect(ws.grep('line', { output_mode: 'content', head_limit: 2 })).toMatch(/line1\n.*line2\n\[3 more lines not shown/) // incl. the `--`
  })

  it('ls marks directories with /', () => {
    const { ws, root } = tree()
    expect(ws.ls()).toBe(`${root}:\nREADME.md\nnode_modules/\nsrc/`)
    expect(ws.ls('src')).toContain('lib/')
  })
})

describe('C4: containment', () => {
  it('refuses paths outside the roots, including via ..', () => {
    const { ws, base } = setup()
    writeFileSync(join(base, 'outside.txt'), 'secret')
    expect(() => ws.read(join(base, 'outside.txt'))).toThrow(/outside/)
    expect(() => ws.read('../outside.txt')).toThrow(/outside/)
    expect(() => ws.write('../evil.txt', 'x')).toThrow(/outside/)
    expect(existsSync(join(base, 'evil.txt'))).toBe(false)
    expect(() => ws.ls('..')).toThrow(/outside/)
    expect(() => ws.glob(`${base}/*.txt`)).toThrow(/outside/)
    expect(() => ws.grep('secret', { path: '..' })).toThrow(/outside/)
  })

  it('refuses a symlink inside the root that points outside', () => {
    const { ws, base, f } = setup()
    mkdirSync(join(base, 'secrets'))
    writeFileSync(join(base, 'secrets', 'key.txt'), 'TOP SECRET')
    symlinkSync(join(base, 'secrets'), f('link'))
    symlinkSync(join(base, 'secrets', 'key.txt'), f('key-link.txt'))
    expect(() => ws.read('link/key.txt')).toThrow(/outside/)
    expect(() => ws.read('key-link.txt')).toThrow(/outside/)
    expect(() => ws.write('link/new.txt', 'x')).toThrow(/outside/)
    expect(existsSync(join(base, 'secrets', 'new.txt'))).toBe(false)
    // Walks do not follow the link out either.
    expect(ws.grep('SECRET')).toBe('No matches found')
    expect(ws.glob('**/*.txt')).toBe('No files found')
  })

  it('refuses writes into its own state directory', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'agentda-code-')))
    made.push(base)
    const ws = new CodeWorkspace({ roots: [base], stateDir: join(base, '.agentda-code') })
    expect(() => ws.write('.agentda-code/checkpoints/x', 'x')).toThrow(/state directory/)
    // ...and it ignores itself, so git_commit's `add -A` never stages it.
    expect(readFileSync(join(base, '.agentda-code', '.gitignore'), 'utf8')).toBe('*\n')
  })
})

describe('C3: checkpoints and undo', () => {
  it('undo restores a modified file and deletes a created one', () => {
    const { ws, f } = setup()
    writeFileSync(f('keep.txt'), 'original')
    ws.read('keep.txt')
    ws.edit('keep.txt', 'original', 'changed')
    expect(readFileSync(f('keep.txt'), 'utf8')).toBe('changed')
    expect(ws.undo()).toMatch(/restored .*keep\.txt/)
    expect(readFileSync(f('keep.txt'), 'utf8')).toBe('original')

    ws.write('fresh/new.txt', 'brand new')
    expect(ws.checkpoints()).toMatch(/write .*new\.txt \(new\)/)
    expect(ws.undo()).toMatch(/deleted .*new\.txt/)
    expect(existsSync(f('fresh/new.txt'))).toBe(false)
    expect(ws.undo()).toBe('nothing to undo')
  })

  it('undo forgets the read state, so the next edit needs a fresh read', () => {
    const { ws, f } = setup()
    writeFileSync(f('a.txt'), 'one')
    ws.read('a.txt')
    ws.edit('a.txt', 'one', 'two')
    ws.undo()
    expect(() => ws.edit('a.txt', 'one', 'three')).toThrow(/read .* first/)
  })

  it('undo with a checkpoint id rolls back that checkpoint and everything after it', () => {
    const { ws, f } = setup()
    writeFileSync(f('a.txt'), 'v0')
    ws.read('a.txt')
    ws.write('a.txt', 'v1') // cp-0001
    ws.write('a.txt', 'v2') // cp-0002
    ws.write('b.txt', 'b1') // cp-0003 (created)
    ws.edit('a.txt', 'v2', 'v3') // cp-0004
    const ids = ws.checkpoints().split('\n').map((l) => l.split(/\s+/)[0])
    expect(ids).toEqual(['cp-0004', 'cp-0003', 'cp-0002', 'cp-0001'])
    expect(ws.undo({ checkpoint_id: 'cp-0002' })).toMatch(/undid 3 checkpoints/)
    expect(readFileSync(f('a.txt'), 'utf8')).toBe('v1')
    expect(existsSync(f('b.txt'))).toBe(false)
    expect(ws.checkpoints()).toMatch(/^cp-0001/)
    expect(() => ws.undo({ checkpoint_id: 'cp-9999' })).toThrow(/no such checkpoint/)
  })

  it('keeps only the last 50 checkpoints', () => {
    const { ws } = setup()
    for (let i = 0; i < 55; i++) ws.write(`f${i}.txt`, 'x')
    const lines = ws.checkpoints().split('\n')
    expect(lines).toHaveLength(50)
    expect(lines.at(-1)).toMatch(/^cp-0006/)
  })
})

describe('C5: bash', () => {
  it('runs in the root and reports the exit code', async () => {
    const { ws, root } = setup()
    expect(await ws.bash('pwd')).toBe(`${root}\n[exit code: 0]`)
    const bad = await ws.bash('echo oops >&2; exit 3')
    expect(bad).toContain('oops')
    expect(bad).toMatch(/\[exit code: 3\]$/)
  })

  it('times out and kills the process', async () => {
    const { ws } = setup()
    const t0 = Date.now()
    const out = await ws.bash('sleep 5; echo never', { timeout_ms: 300 })
    expect(out).toMatch(/timed out after 300ms/)
    expect(out).not.toContain('never')
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  it('caps output with a truncation note', async () => {
    const { ws } = setup()
    const out = await ws.bash('head -c 100000 /dev/zero | tr "\\0" a; echo; echo END')
    expect(out.length).toBeLessThan(31_000)
    expect(out).toMatch(/output truncated: \d+ chars omitted/)
    expect(out).toContain('END') // the tail survives: that is where errors are
  })

  it('does not leak the parent environment', async () => {
    const { ws } = setup()
    process.env.FAKE_SECRET_FOR_TEST = 'sk-should-not-leak'
    try {
      const out = await ws.bash('echo "[$FAKE_SECRET_FOR_TEST]"; env')
      expect(out).toContain('[]')
      expect(out).not.toContain('sk-should-not-leak')
    } finally {
      delete process.env.FAKE_SECRET_FOR_TEST
    }
  })

  it('runs background jobs with incremental output and kill', async () => {
    const { ws } = setup()
    const started = await ws.bash('echo first; sleep 0.3; echo second; sleep 30', { background: true })
    const id = started.match(/job-\d+/)![0]
    await new Promise((r) => setTimeout(r, 150))
    expect(ws.bash_output(id)).toMatch(/first\n[\s\S]*running/)
    await new Promise((r) => setTimeout(r, 400))
    const next = ws.bash_output(id)
    expect(next).toContain('second')
    expect(next).not.toContain('first') // only what is new
    expect(ws.bash_kill(id)).toBe(`killed ${id}`)
    await new Promise((r) => setTimeout(r, 100))
    expect(ws.bash_output(id)).toMatch(/killed/)
    expect(() => ws.bash_output('job-999')).toThrow(/no such job/)

    const done = (await ws.bash('exit 4', { background: true })).match(/job-\d+/)![0]
    await new Promise((r) => setTimeout(r, 300))
    expect(ws.bash_output(done)).toMatch(/exited \(code 4\)/)
  })

  // The daemon stops the server when the turn ends. A command still running in
  // the foreground has nobody left to read it, and in a process group of its
  // own it doesn't die with the server.
  it('kills a command still running in the foreground when disposed, and everything it started', async () => {
    const { ws, f } = setup()
    // The late write is the child's, which outlives a shell killed on its own.
    const out = ws.bash("echo $$ > pid; sh -c 'sleep 2; echo late > late.txt'; echo done")
    await vi.waitFor(() => expect(readFileSync(f('pid'), 'utf8')).toMatch(/^\d+\n$/), { timeout: 10_000 })
    const group = Number(readFileSync(f('pid'), 'utf8'))
    ws.dispose()
    expect(await out).toBe('(no output)\n[exit code: killed by signal]')
    await vi.waitFor(() => expect(() => process.kill(-group, 0)).toThrow(), { timeout: 5_000 })
    expect(existsSync(f('late.txt'))).toBe(false)
  }, 20_000)

  // A finished command's pid is free for the system to give to another
  // process, which stopping the server must not then kill.
  it('forgets a foreground command once it has finished, so stopping the server signals nothing', async () => {
    const { ws } = setup()
    await ws.bash('true')
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      ws.dispose()
      expect(kill).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
  })
})

describe('C6: git on a real temporary repository', () => {
  it('status, diff, commit, log and branch', async () => {
    const { ws, root, f } = setup()
    const git = (...a: string[]) => execFileSync('git', a, { cwd: root })
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Test Bot')
    git('config', 'user.email', 'bot@example.invalid')
    git('config', 'commit.gpgsign', 'false')

    writeFileSync(f('a.txt'), 'hello\n')
    expect(await ws.git_status()).toMatch(/\?\? a\.txt/)
    expect(await ws.git_log()).toBe('(no commits)')
    expect(await ws.git_commit({ message: 'first commit' })).toMatch(/first commit[\s\S]*a\.txt/)
    expect(await ws.git_status()).toMatch(/## main/)
    expect(await ws.git_log()).toMatch(/^[0-9a-f]+ \d{4}-\d\d-\d\d Test Bot {2}first commit$/)

    ws.read('a.txt')
    ws.edit('a.txt', 'hello', 'goodbye')
    const diff = await ws.git_diff()
    expect(diff).toContain('-hello')
    expect(diff).toContain('+goodbye')
    expect(await ws.git_diff({ staged: true })).toBe('(no changes)')
    expect(await ws.git_diff({ path: 'a.txt' })).toContain('+goodbye')

    expect(await ws.git_branch({ name: 'feature', checkout: true })).toBe('created and switched to branch feature')
    expect(await ws.git_branch()).toMatch(/\* feature[\s\S]*main/)
    await ws.git_commit({ message: 'second' })
    expect((await ws.git_log({ limit: 5 })).split('\n')).toHaveLength(2)
    expect(await ws.git_branch({ name: 'main', checkout: true })).toBe('switched to branch main')
    expect(await ws.git_branch({ name: 'other' })).toBe('created branch other')
    await expect(ws.git_branch({ name: '--delete' })).rejects.toThrow(/invalid branch/)
    await expect(ws.git_push({ remote: '-x' })).rejects.toThrow(/invalid remote/)
    await expect(ws.git_commit({ message: 'nothing to commit' })).rejects.toThrow(/git commit failed/)
  })
})

describe('C6: git_push through the ssh command the daemon was given', () => {
  afterEach(() => vi.unstubAllEnvs())

  // A repository with one commit, and a bare remote it reaches over ssh at
  // loopback port 1. Nothing listens there, so the real ssh is refused and
  // nothing leaves this machine. The stand-in writes down how it was called,
  // and its environment, and runs the far end's command, its last argument,
  // here. Git first asks an ssh it doesn't know by name, with -G, whether it is
  // OpenSSH, and needs a yes before it passes the port.
  function remote() {
    const { base, root, ws } = setup()
    // A core.sshCommand or insteadOf in this machine's own git config would win.
    vi.stubEnv('HOME', base)
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: root }).toString().trim()
    const bare = join(base, 'remote.git')
    git('init', '-q', '--bare', bare)
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'first')
    git('remote', 'add', 'origin', `ssh://127.0.0.1:1${bare}`)
    const calls = join(base, 'calls')
    const ssh = join(base, 'stand-in-ssh')
    writeFileSync(ssh, `#!/bin/sh\n{ echo "$*"; env; } >> '${calls}'\ncase " $* " in *" -G "*) exit 0;; esac\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 })
    return { ws, bare, calls, ssh, head: git('rev-parse', 'HEAD') }
  }

  for (const name of ['GIT_SSH_COMMAND', 'GIT_SSH'] as const) {
    it(`pushes through ${name}, without the daemon's keys`, async () => {
      const { ws, bare, calls, ssh, head } = remote()
      // GIT_SSH_COMMAND is run by a shell, so its path is quoted; GIT_SSH is run as it is.
      vi.stubEnv('GIT_SSH_COMMAND', name === 'GIT_SSH_COMMAND' ? `'${ssh}'` : undefined)
      vi.stubEnv('GIT_SSH', name === 'GIT_SSH' ? ssh : undefined)
      vi.stubEnv('MADE_UP_API_KEY', 'made-up-key-0001')
      expect(await ws.git_push({ branch: 'main' })).toMatch(/main -> main/)
      const seen = readFileSync(calls, 'utf8')
      expect(seen).toContain(`127.0.0.1 git-receive-pack '${bare}'`)
      expect(seen).toContain(`\n${name}=${process.env[name]}\n`)
      expect(seen).not.toContain('made-up-key-0001')
      expect(execFileSync('git', ['--git-dir', bare, 'rev-parse', 'main']).toString().trim()).toBe(head)
    }, 20_000)
  }
})

describe('todos and web_fetch', () => {
  it('persists the todo list in the state dir', () => {
    const { ws, base } = setup()
    expect(ws.todo_read()).toBe('(no todos)')
    ws.todo_write([{ content: 'write tests', status: 'completed' }, { content: 'ship', status: 'in_progress' }])
    expect(ws.todo_read()).toBe('1. [x] write tests\n2. [~] ship')
    expect(JSON.parse(readFileSync(join(base, 'state', 'todos.json'), 'utf8'))).toHaveLength(2)
    expect(() => ws.todo_write([{ content: 'x', status: 'nope' as never }])).toThrow(/invalid status/)
  })

  it('web_fetch refuses loopback, private hosts and non-http schemes', async () => {
    const { ws } = setup()
    await expect(ws.web_fetch('http://127.0.0.1:8080/')).rejects.toThrow(/private/)
    await expect(ws.web_fetch('http://localhost/')).rejects.toThrow(/private/)
    await expect(ws.web_fetch('http://[::1]/')).rejects.toThrow(/private/)
    await expect(ws.web_fetch('http://169.254.169.254/latest/meta-data')).rejects.toThrow(/private/)
    await expect(ws.web_fetch('file:///etc/passwd')).rejects.toThrow(/only http and https/)
    await expect(ws.web_fetch('not a url')).rejects.toThrow(/invalid URL/)
    expect(isPrivateAddress('10.1.2.3')).toBe(true)
    expect(isPrivateAddress('::ffff:192.168.0.1')).toBe(true)
    expect(isPrivateAddress('93.184.216.34')).toBe(false)
  })
})
