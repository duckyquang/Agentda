import { describe, expect, it } from 'vitest'
import { cliEnv } from '../src/index'

// SYNTHETIC: the environments below are written by hand, and every value in
// them is made up.

describe('what a vendor CLI is handed', () => {
  it('loses secret-looking names, AGENTDA_* and the services Agentda reads, and keeps the machine’s settings', () => {
    // From TOKEN on: a secret word alone, its shorter spellings, the singular,
    // names that go on past one, and the passwords of Postgres, MySQL and
    // sshpass and a GitHub personal access token, whose names end like no other.
    const strip = [
      'OPENAI_API_KEY', 'openai_api_key', 'DB_PASSWORD', 'NPM_TOKEN', 'SENDGRID_APIKEY', 'SSH_KEY_PASSPHRASE',
      'GOOGLE_OAUTH_CREDENTIALS', 'STRIPE_SECRET', 'AGENTDA_HOME', 'AGENTDA_SMTP_HOST', 'JIRA_EMAIL', 'OLLAMA_URL',
      'TOKEN', 'APIKEY', 'MYSQL_PASSWD', 'SMTP_PASS', 'GCP_CREDENTIAL',
      'AWS_BEARER_TOKEN_BEDROCK', 'TF_TOKEN_app_terraform_io', 'npm_config__authToken',
      'PGPASSWORD', 'MYSQL_PWD', 'SSHPASS', 'GITHUB_PAT',
    ]
    // From GIT_ASKPASS on, they look close to a secret and are not one: git's
    // password helper, git's own config, Claude's thinking budget, the token
    // files of Codex's and AWS's workload identity, npm's registry, Terraform's
    // log level (of Terraform's names, only TF_TOKEN_* are secrets), and the
    // working directory and the one before it, which end as MYSQL_PWD does.
    const keep = [
      'PATH', 'HOME', 'TMPDIR', 'LANG', 'HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
      'SSH_AUTH_SOCK', 'DOCKER_HOST', 'DISPLAY', 'GIT_ASKPASS', 'GIT_CONFIG_KEY_0', 'MAX_THINKING_TOKENS',
      'OPENAI_IDENTITY_TOKEN_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'npm_config_registry', 'TF_LOG', 'PWD', 'OLDPWD',
    ]
    const env = Object.fromEntries([...strip, ...keep].map((k) => [k, `made-up-${k}`]))
    // Only names are compared, so a failure prints no value.
    expect(Object.keys(cliEnv([], env)).sort()).toEqual([...keep].sort())
  })

  it('loses a value with a password in a URL, whatever its name, but not a proxy’s, git’s config or the CLI’s login, and a package index keeps its URL', () => {
    const strip = {
      DATABASE_URL: 'postgres://app:made-up@db.example:5432/app',
      // No user, and the scheme in capitals.
      REDIS_URL: 'REDIS://:made-up@cache.example:6379',
      MONGO_URI: 'mongodb://app:made-up@a.example:27017,b.example:27017/app',
      // A URL inside a longer value.
      DB: 'jdbc:mysql://app:made-up@db.example/app',
      // Named like a proxy, but not one the CLI reads.
      CORP_HTTPS_PROXY: 'http://me:made-up@proxy.example:8080',
      HTTPS_PROXY_BACKUP: 'http://me:made-up@proxy.example:8080',
    }
    const keep = {
      // No password: a user alone, a port, an @ past the host or in another
      // word, no URL.
      GIT_REMOTE: 'ssh://git@github.com:22/me/repo.git',
      DOCKER_HOST: 'tcp://docker.example:2376',
      npm_config_registry: 'https://registry.example:443/@scope/',
      DOCKER_OPTS: '-H tcp://0.0.0.0:2376 --label maintainer=me@example.com',
      CONTACT: 'mailto:me@example.com',
      // The CLI reaches its API through the proxy, and git stops at half a pair.
      HTTP_PROXY: 'http://me:made-up@proxy.example:8080',
      HTTPS_PROXY: 'http://me:made-up@proxy.example:8080',
      all_proxy: 'socks5://me:made-up@proxy.example:1080',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'url.https://me:made-up@github.com/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/',
      GIT_CONFIG_KEY_1: 'http.proxy',
      GIT_CONFIG_VALUE_1: 'http://me:made-up@proxy.example:8080',
      // What the CLI logs in with.
      ANTHROPIC_BASE_URL: 'https://me:made-up@gateway.example',
    }
    // Only names are compared, so a failure prints no value.
    expect(Object.keys(cliEnv(['ANTHROPIC_'], { ...strip, ...keep })).sort()).toEqual(Object.keys(keep).sort())
  })

  it('keeps a package index’s URL with the user and password cut out, so pip, uv, npm and go still look there', () => {
    // Made-up values, so comparing them prints nothing real.
    expect(
      cliEnv([], {
        // An email for the user.
        PIP_INDEX_URL: 'https://me@example.com:made-up@pypi.example/simple',
        PIP_EXTRA_INDEX_URL: 'https://me:made-up@a.example/simple https://b.example/simple',
        UV_INDEX: 'corp=https://__token__:made-up@pypi.example/simple',
        npm_config_registry: 'https://me:made-up@registry.example/',
        GOPROXY: 'https://me:made-up@goproxy.example,direct',
      }),
    ).toEqual({
      PIP_INDEX_URL: 'https://pypi.example/simple',
      PIP_EXTRA_INDEX_URL: 'https://a.example/simple https://b.example/simple',
      UV_INDEX: 'corp=https://pypi.example/simple',
      npm_config_registry: 'https://registry.example/',
      GOPROXY: 'https://goproxy.example,direct',
    })
  })

  it('reads a long value once, so a big variable costs a turn no time', () => {
    // Trying a scheme at every letter took about 5 s for this on an M4 Pro.
    const at = performance.now()
    cliEnv([], { BIG: 'a'.repeat(100_000) })
    expect(performance.now() - at).toBeLessThan(500)
  })

  it('keeps what the CLI logs in with, and leaves the environment it read alone', () => {
    const env = { CODEX_API_KEY: 'made-up', OPENAI_API_KEY: 'made-up', PATH: '/usr/bin' }
    expect(cliEnv(['CODEX_'], env)).toEqual({ CODEX_API_KEY: 'made-up', PATH: '/usr/bin' })
    expect(env).toEqual({ CODEX_API_KEY: 'made-up', OPENAI_API_KEY: 'made-up', PATH: '/usr/bin' })
  })
})
