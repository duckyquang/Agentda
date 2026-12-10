import { CONNECTORS, optionalEnv, requiredEnv } from '@agentda/mcp-connectors'
import { machineEnv } from '@agentda/provider-api'
import { claudeEnv } from '@agentda/provider-claude'
import { codexEnv } from '@agentda/provider-codex'
import { describe, expect, it, vi } from 'vitest'

// SYNTHETIC: every value below is made up. Only names are compared or
// listed, so a failure prints no value.

const made = (names: string[]) => Object.fromEntries(names.map((k) => [k, `made-up-${k}`]))

describe('what the vendor CLIs are handed of the daemon’s environment', () => {
  it('no connector’s variables, whatever their names look like', () => {
    // A name that fails here and doesn't look like a secret goes in SERVICE
    // in packages/core/src/cli-env.ts.
    const names = [...new Set(CONNECTORS.flatMap((s) => [...requiredEnv(s), ...optionalEnv(s)]))]
    expect(names.length).toBeGreaterThan(0)
    expect(names.filter((k) => k in claudeEnv(made(names)))).toEqual([])
    expect(names.filter((k) => k in codexEnv(made(names)))).toEqual([])
  })

  it('none of the daemon’s own keys, tokens and settings, but each CLI’s own key', () => {
    const daemon = [
      'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'CODEX_API_KEY', 'AGENTDA_API_MODEL',
      'TELEGRAM_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'DISCORD_BOT_TOKEN', 'AGENTDA_API_TOKEN',
      'AGENTDA_IMAP_PASS', 'AGENTDA_SMTP_PASS', 'GOOGLE_OAUTH_CREDENTIALS', 'GOOGLE_ACCESS_TOKEN',
      'OLLAMA_URL', 'OLLAMA_MODEL', 'OLLAMA_NUM_CTX', 'OLLAMA_NUM_PREDICT', 'AGENTDA_VOICE', 'AGENTDA_WHISPER_MODEL',
    ]
    // The two keys the billing warnings name, so each warning is about a key
    // its CLI really gets.
    expect(daemon.filter((k) => k in claudeEnv(made(daemon)))).toEqual(['ANTHROPIC_API_KEY'])
    expect(daemon.filter((k) => k in codexEnv(made(daemon)))).toEqual(['CODEX_API_KEY'])
  })

  // The API loop starts a server with only these and its entry's env, and the
  // same entry reaches a server the CLI starts. So what the API loop hands
  // over must reach the CLI unchanged, or one of Agentda's own servers would
  // start on a CLI without something it needs.
  it('everything the API loop hands a server, so a server the CLI starts gets it too', () => {
    for (const k of ['TMPDIR', 'LANG', 'TZ', 'HTTPS_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
      vi.stubEnv(k, `made-up-${k}`)
    }
    try {
      const machine = machineEnv()
      const claude = claudeEnv()
      const codex = codexEnv()
      expect(Object.keys(machine).filter((k) => claude[k] !== machine[k] || codex[k] !== machine[k])).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
