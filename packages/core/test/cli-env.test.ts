import { describe, expect, it } from 'vitest'
import { cliEnv } from '../src/index'

// SYNTHETIC: the environments below are written by hand, and every value in
// them is made up.

describe('what a vendor CLI is handed', () => {
  it('loses secret-looking names, AGENTDA_* and the services Agentda reads, and keeps the machine’s settings', () => {
    const strip = [
      'OPENAI_API_KEY', 'openai_api_key', 'DB_PASSWORD', 'NPM_TOKEN', 'SENDGRID_APIKEY', 'SSH_KEY_PASSPHRASE',
      'GOOGLE_OAUTH_CREDENTIALS', 'STRIPE_SECRET', 'AGENTDA_HOME', 'AGENTDA_SMTP_HOST', 'JIRA_EMAIL', 'OLLAMA_URL',
    ]
    // The last three end near a secret word and are not one: git's password
    // helper, git's own config and Claude's thinking budget.
    const keep = [
      'PATH', 'HOME', 'TMPDIR', 'LANG', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
      'SSH_AUTH_SOCK', 'DOCKER_HOST', 'DISPLAY', 'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'MAX_THINKING_TOKENS',
    ]
    const env = Object.fromEntries([...strip, ...keep].map((k) => [k, `made-up-${k}`]))
    // Only names are compared, so a failure prints no value.
    expect(Object.keys(cliEnv([], env)).sort()).toEqual([...keep].sort())
  })

  it('keeps what the CLI logs in with, and leaves the environment it read alone', () => {
    const env = { CODEX_API_KEY: 'made-up', OPENAI_API_KEY: 'made-up', PATH: '/usr/bin' }
    expect(cliEnv(['CODEX_'], env)).toEqual({ CODEX_API_KEY: 'made-up', PATH: '/usr/bin' })
    expect(env).toEqual({ CODEX_API_KEY: 'made-up', OPENAI_API_KEY: 'made-up', PATH: '/usr/bin' })
  })
})
