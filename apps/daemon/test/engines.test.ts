import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// The root package.json as it ships, nothing made up. Its engines field is
// what pnpm warns about at install, the one warning a person gets before
// `pnpm start` stops on a Node too old for the flags it is started with.
const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'))

it('asks for Node 22.9.0 or later, since the daemon’s scripts start node with --env-file-if-exists, which came in 22.9.0', () => {
  expect(pkg.scripts.start).toMatch(/^node --env-file-if-exists=/)
  const [major, minor] = (/^>=(\d+)\.(\d+)\.\d+$/.exec(pkg.engines.node) ?? []).slice(1).map(Number)
  expect(major > 22 || (major === 22 && minor >= 9), pkg.engines.node).toBe(true)
})
