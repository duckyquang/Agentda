import { join } from 'node:path'
import { defaultPolicy, type Persona } from '@agentda/core'
import { describe, expect, it, vi } from 'vitest'
import { ownServers } from '../src/servers'

// SYNTHETIC: the bot and every variable below are made up, and nothing starts.

const bot = (over: Partial<Persona> = {}): Persona => ({
  id: 'chief',
  dir: '/bots/chief',
  name: 'Chief',
  prompt: '',
  provider: 'ollama',
  providers: [{ provider: 'ollama' }],
  allowMeteredFailover: false,
  policy: defaultPolicy(),
  tools: [],
  agentdaTools: true,
  browser: true,
  desktop: true,
  email: true,
  code: true,
  browserSurface: 'shadow',
  scope: ['/work/a', '/work/b'],
  routines: [],
  packs: [],
  coordinator: false,
  triggers: [],
  skills: [],
  ...over,
})

// What the daemon's environment can hold: the machine's settings, which the
// API loop hands every server itself; what one server or a program it starts
// reads; and secrets none of them needs.
const ENV = {
  PATH: '/usr/bin',
  HOME: '/home/ana',
  TMPDIR: '/tmp/ana',
  SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
  GIT_SSH_COMMAND: 'ssh -i /home/ana/.ssh/work_key',
  GIT_SSH: '/usr/local/bin/plink',
  AGENTDA_DOCKER: '/usr/local/bin/podman',
  DOCKER_HOST: 'unix:///run/docker.sock',
  DOCKER_CONTEXT: 'desktop-linux',
  DOCKER_CONFIG: '/home/ana/.docker',
  AGENTDA_DESKTOP_IMAGE: 'agentda/desktop:dev',
  XDG_RUNTIME_DIR: '/run/user/1000',
  PLAYWRIGHT_BROWSERS_PATH: '/opt/ms-playwright',
  DISPLAY: ':0',
  WAYLAND_DISPLAY: 'wayland-0',
  AGENTDA_IMAP_HOST: 'imap.example.com',
  AGENTDA_SMTP_PASS: 'smtp-synthetic-0001',
  AGENTDA_CANARY_SECRET: 'canary-0002',
  GITHUB_TOKEN: 'ghp_synthetic0003',
  OPENAI_API_KEY: 'sk-synthetic-0004',
}

describe('the servers Agentda runs for a bot', () => {
  it('hands each one what it, or a program it starts, reads, and nothing another one needs or any secret of the daemon', () => {
    const s = ownServers(bot(), ENV, '/repo', () => 'http://127.0.0.1:4599/api/preview/chief?token=p')
    expect(s.agentda.env).toEqual({ AGENTDA_BOT_DIR: '/bots/chief', AGENTDA_SCOPE: '/work/a:/work/b' })
    expect(s.code.env).toEqual({
      AGENTDA_CODE_ROOTS: '/work/a:/work/b',
      AGENTDA_CODE_STATE: join('/bots/chief', 'code-state'),
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      GIT_SSH_COMMAND: 'ssh -i /home/ana/.ssh/work_key',
      GIT_SSH: '/usr/local/bin/plink',
    })
    expect(s.email.env).toEqual({ AGENTDA_IMAP_HOST: 'imap.example.com', AGENTDA_SMTP_PASS: 'smtp-synthetic-0001' })
    expect(s.desktop.env).toEqual({
      AGENTDA_DESKTOP_STATE: join('/bots/chief', 'desktop'),
      AGENTDA_DESKTOP_CONTAINER: 'agentda-desktop-chief',
      AGENTDA_DESKTOP_IMAGE: 'agentda/desktop:dev',
      AGENTDA_DOCKER: '/usr/local/bin/podman',
      DOCKER_HOST: 'unix:///run/docker.sock',
      DOCKER_CONTEXT: 'desktop-linux',
      DOCKER_CONFIG: '/home/ana/.docker',
      XDG_RUNTIME_DIR: '/run/user/1000',
    })
    expect(s.browser.env).toEqual({
      AGENTDA_BROWSER_PROFILE: join('/bots/chief', 'browser-profile'),
      AGENTDA_BROWSER_SURFACE: 'shadow',
      AGENTDA_PREVIEW_URL: 'http://127.0.0.1:4599/api/preview/chief?token=p',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/ms-playwright',
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_RUNTIME_DIR: '/run/user/1000',
    })
  })

  it('leaves out a variable that is not set, rather than hand over an empty one', () => {
    const s = ownServers(bot(), { PATH: '/usr/bin', SSH_AUTH_SOCK: '', GIT_SSH_COMMAND: '' }, '/repo', () => 'u')
    expect(Object.keys(s.code.env)).toEqual(['AGENTDA_CODE_ROOTS', 'AGENTDA_CODE_STATE'])
    expect(Object.keys(s.desktop.env)).toEqual(['AGENTDA_DESKTOP_STATE', 'AGENTDA_DESKTOP_CONTAINER'])
    expect(s.email.env).toEqual({})
  })

  it('starts only the servers the bot has, from source, and makes a preview address only for a bot with a browser', () => {
    const preview = vi.fn(() => 'u')
    const s = ownServers(bot({ browser: false, desktop: false, email: false, code: false }), ENV, '/repo', preview)
    expect(Object.keys(s)).toEqual(['agentda'])
    expect(preview).not.toHaveBeenCalled()
    expect(s.agentda.command).toBe(process.execPath)
    expect(s.agentda.args).toEqual([join('/repo', 'node_modules/tsx/dist/cli.mjs'), join('/repo', 'packages/mcp-agentda/src/index.ts')])
  })
})
