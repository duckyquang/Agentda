import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { awaitRedirect, clientFromEnv, consentUrl, exchangeCode, type OAuthProvider, pkce, PROVIDERS, scopesFor, upsertEnvFile } from '@agentda/mcp-connectors'

// pnpm connect google [gmail gcalendar …]
// pnpm connect microsoft [outlook teams …]
//
// Opens the vendor's consent page for the connectors named (all of that
// vendor's when none are), catches the redirect on 127.0.0.1, and writes the
// refresh token to .env.local — the file the daemon already loads.
const [provider, ...connectors] = process.argv.slice(2)
if (provider !== 'google' && provider !== 'microsoft') {
  console.error('usage: pnpm connect google|microsoft [connector ids…]')
  process.exit(1)
}
const p = provider as OAuthProvider
const envFile = join(fileURLToPath(new URL('../../..', import.meta.url)), '.env.local')

try {
  const client = clientFromEnv(p)
  const scopes = scopesFor(p, connectors)
  const state = randomBytes(16).toString('hex')
  const { verifier, challenge } = pkce()
  const { redirectUri, code } = await awaitRedirect(state)
  console.log(`Open this URL in your browser and approve access:\n\n${consentUrl(p, { clientId: client.clientId, redirectUri, scopes, state, challenge })}\n`)
  console.log(`Asking for: ${scopes.join(' ')}`)
  const tokens = await exchangeCode(p, { ...client, code: await code, redirectUri, verifier })
  const names = PROVIDERS[p].env
  upsertEnvFile(envFile, { [names.id]: client.clientId, [names.secret]: client.clientSecret, [names.refresh]: tokens.refreshToken })
  console.log(`\nConnected. Saved ${names.refresh} to ${envFile} (0600). Restart the daemon, then add the packs to a bot, e.g. packs = ["gmail", "gcalendar"].`)
  process.exit(0)
} catch (err) {
  console.error((err as Error).message)
  process.exit(1)
}
