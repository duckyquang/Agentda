import { join } from 'node:path'
import type { Persona } from '@agentda/core'

export interface ServerEntry {
  command: string
  args: string[]
  env: Record<string, string>
}

const pick = (env: NodeJS.ProcessEnv, names: string[]) =>
  Object.fromEntries(names.filter((n) => env[n]).map((n) => [n, env[n]!]))

// Agentda's own MCP servers for one bot, run from source through tsx like the
// rest of the workspace. The API loop hands a server the machine's settings
// (PATH, HOME, TMPDIR, locale, proxies, CA certificates) and its entry's env,
// and nothing else, so an entry carries every other variable its server reads,
// or a program the server starts does.
export function ownServers(p: Persona, env: NodeJS.ProcessEnv, repoRoot: string, previewUrl: () => string): Record<string, ServerEntry> {
  const server = (pkg: string, vars: Record<string, string>): ServerEntry => ({
    command: process.execPath,
    args: [join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), join(repoRoot, `packages/${pkg}/src/index.ts`)],
    env: vars,
  })
  return {
    ...(p.agentdaTools && {
      agentda: server('mcp-agentda', { AGENTDA_BOT_DIR: p.dir, AGENTDA_SCOPE: p.scope.join(':') }),
    }),
    ...(p.code && {
      code: server('mcp-code', {
        // Rooted at the bot's scope; undo history lives with the bot, not in
        // the repository it is editing.
        AGENTDA_CODE_ROOTS: p.scope.join(':'),
        AGENTDA_CODE_STATE: join(p.dir, 'code-state'),
        // git push over SSH: the person's agent, and the ssh command they set,
        // if any. mcp-code gives them to git push alone, but anything the push
        // runs sees them, a program the repo's own config names too, and what it
        // prints goes back to the model, so a password in GIT_SSH_COMMAND can
        // reach it (docs/coding.md).
        ...pick(env, ['SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'GIT_SSH']),
      }),
    }),
    ...(p.email && {
      // Mailbox credentials come from the daemon's environment or its secret
      // store, never from bot files on disk.
      email: server('mcp-email', pick(env, Object.keys(env).filter((k) => /^AGENTDA_(IMAP|SMTP)_/.test(k)))),
    }),
    ...(p.desktop && {
      desktop: server('mcp-desktop', {
        // The desktop's own state lives with the bot, so a login it does
        // survives the container it was done in.
        AGENTDA_DESKTOP_STATE: join(p.dir, 'desktop'),
        AGENTDA_DESKTOP_CONTAINER: `agentda-desktop-${p.id}`,
        // Which docker, and which engine it talks to. Rootless Docker and
        // Podman keep their socket under XDG_RUNTIME_DIR.
        ...pick(env, ['AGENTDA_DESKTOP_IMAGE', 'AGENTDA_DOCKER', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'XDG_RUNTIME_DIR']),
      }),
    }),
    ...(p.browser && {
      browser: server('mcp-browser', {
        AGENTDA_BROWSER_PROFILE: join(p.dir, 'browser-profile'),
        AGENTDA_BROWSER_SURFACE: p.browserSurface,
        // Where to send screencast frames, so the desktop can watch a shadow
        // session and take it over mid-run.
        AGENTDA_PREVIEW_URL: previewUrl(),
        // Where Playwright keeps Chromium, and on Linux the display a window
        // opens on, for the on-screen surface and a take-over: X11's, or
        // Wayland's, whose socket is under XDG_RUNTIME_DIR.
        ...pick(env, ['PLAYWRIGHT_BROWSERS_PATH', 'XDG_CACHE_HOME', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']),
      }),
    }),
  }
}
