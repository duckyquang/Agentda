import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The cloud image's build files, read as they are. Nothing is built here: only
// `docker build -f packages/cloud-image/Dockerfile -t agentda/daemon .` shows
// that the image builds and runs.
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const image = join(repoRoot, 'packages/cloud-image')

describe('the cloud image', () => {
  it('copies the package.json of every workspace package before it installs', () => {
    // pnpm installs only the packages whose package.json it finds, and says
    // nothing of the rest, which then have no dependencies in the image.
    // pnpm-workspace.yaml's globs are packages/* and apps/*.
    const dockerfile = readFileSync(join(image, 'Dockerfile'), 'utf8')
    const found = ['apps', 'packages'].flatMap((top) =>
      readdirSync(join(repoRoot, top))
        .map((d) => `${top}/${d}`)
        .filter((d) => existsSync(join(repoRoot, d, 'package.json'))),
    )
    expect(found.length).toBeGreaterThan(10)
    for (const dir of found) expect(dockerfile, dir).toContain(`\nCOPY ${dir}/package.json ${dir}/\n`)
  })

  it('lets in only what the daemon runs from, and keeps out of that what git keeps out of the repository, keys and installed modules among them', () => {
    // The README builds with the repository root as the context, so beside the
    // Dockerfile docker reads only an ignore file named after it.
    expect(existsSync(join(image, '.dockerignore'))).toBe(false)
    const lines = readFileSync(join(image, 'Dockerfile.dockerignore'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
    // Everything out, then back in by name, so .git and whatever else the
    // checkout holds stay out without being named.
    expect(lines[0]).toBe('*')
    const allowed = lines.filter((l) => l.startsWith('!')).map((l) => l.slice(1))
    expect(allowed.sort()).toEqual(['LICENSE', 'apps', 'bots', 'package.json', 'packages', 'packs', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json'])
    // Git matches a pattern with no slash in it, a last one aside, at any
    // depth; docker matches from the root of the context, so those take **/.
    // The last line that matches wins, so they come after the ones above.
    const kept = readFileSync(join(repoRoot, '.gitignore'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => l.replace(/\/$/, ''))
      .map((l) => (l.includes('/') ? l : `**/${l}`))
    expect(kept).toEqual(expect.arrayContaining(['**/node_modules', '**/.env', '**/.env*.local', '**/browser-profile']))
    const lastAllowed = lines.map((l) => l.startsWith('!')).lastIndexOf(true)
    for (const k of kept) expect(lines.indexOf(k), k).toBeGreaterThan(lastAllowed)
  })

  it('gives /data to the user it runs as', () => {
    // A new named volume takes its owner from the image. Left to VOLUME, /data
    // is root's and the daemon cannot open its database: so it went on
    // 2026-12-12, the first time the image ran with a volume.
    const dockerfile = readFileSync(join(image, 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('install -d -o agentda -g agentda /data')
    expect(dockerfile.indexOf('install -d -o agentda')).toBeLessThan(dockerfile.indexOf('VOLUME ["/data"]'))
    expect(dockerfile).toMatch(/\nUSER agentda\n/)
  })
})
