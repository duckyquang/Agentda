import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SecretStore } from '@agentda/core'
import { clientFromEnv, PROVIDERS, startConsent, upsertEnvFile } from '@agentda/mcp-connectors'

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
const envFile = join(fileURLToPath(new URL('../../..', import.meta.url)), '.env.local')
const names = PROVIDERS[provider].env

// The daemon lays what the app's setup page saved over .env.local. While the
// app keeps any part of a sign-in, one written here would never be used, and
// an expired one would stay expired after the restart this asks for.
const home = process.env.AGENTDA_HOME ?? join(homedir(), '.agentda')
if (new SecretStore(join(home, 'secrets.json')).names().some((n) => Object.values(names).includes(n))) {
  const name = provider[0].toUpperCase() + provider.slice(1)
  console.error(`${name} is set up in the Agentda app, and the daemon uses what the app keeps ahead of .env.local: connect ${name} again there. To keep it in .env.local instead, remove the client in the app first.`)
  process.exit(1)
}

try {
  const client = clientFromEnv(provider)
  const consent = await startConsent(provider, { ...client, connectors })
  // Left over from a test, this would send a real consent's code somewhere
  // that is not the vendor, so it is said before anyone approves anything.
  const override = process.env.AGENTDA_OAUTH_TOKEN_URL
  if (override) console.log(`AGENTDA_OAUTH_TOKEN_URL is set: the code will be exchanged at ${override}, not ${PROVIDERS[provider].tokenUrl}\n`)
  console.log(`Open this URL in your browser and approve access:\n\n${consent.url}\n`)
  console.log(`Asking for: ${new URL(consent.url).searchParams.get('scope')}`)
  const { refreshToken } = await consent.done
  upsertEnvFile(envFile, { [names.id]: client.clientId, [names.secret]: client.clientSecret, [names.refresh]: refreshToken })
  console.log(`\nConnected. Saved ${names.refresh} to ${envFile} (0600). Restart the daemon, then add the packs to a bot, e.g. packs = ["gmail", "gcalendar"].`)
  process.exit(0)
} catch (err) {
  console.error((err as Error).message)
  process.exit(1)
}
