import { describe, expect, it } from 'vitest'
import { cliEnv } from '../src/index'

// SYNTHETIC: the environments below are written by hand, and every value in
// them is made up.

describe('what a vendor CLI is handed', () => {
  it('loses secret-looking names, AGENTDA_* and the services Agentda reads, and keeps the machine’s settings', () => {
    // From TOKEN on: a secret word alone, its shorter spellings, the singular,
    // and names that go on past one.
    const strip = [
      'OPENAI_API_KEY', 'openai_api_key', 'DB_PASSWORD', 'NPM_TOKEN', 'SENDGRID_APIKEY', 'SSH_KEY_PASSPHRASE',
      'GOOGLE_OAUTH_CREDENTIALS', 'STRIPE_SECRET', 'AGENTDA_HOME', 'AGENTDA_SMTP_HOST', 'JIRA_EMAIL', 'OLLAMA_URL',
      'TOKEN', 'APIKEY', 'MYSQL_PASSWD', 'SMTP_PASS', 'GCP_CREDENTIAL',
      'AWS_BEARER_TOKEN_BEDROCK', 'TF_TOKEN_app_terraform_io', 'npm_config__authToken',
    ]
    // The last seven look close to a secret and are not one: git's password
    // helper, git's own config, Claude's thinking budget, the token files of
    // Codex's and AWS's workload identity, npm's registry, and Terraform's log
    // level (of Terraform's names, only TF_TOKEN_* are secrets).
    const keep = [
      'PATH', 'HOME', 'TMPDIR', 'LANG', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
      'SSH_AUTH_SOCK', 'DOCKER_HOST', 'DISPLAY', 'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'MAX_THINKING_TOKENS',
      'OPENAI_IDENTITY_TOKEN_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'npm_config_registry', 'TF_LOG',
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
