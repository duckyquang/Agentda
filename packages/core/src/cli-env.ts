// What a vendor CLI gets of the daemon's environment. It passes it on: claude
// to every stdio MCP server, hook and Bash command it starts, codex to every
// shell command (its shell_environment_policy inherits everything by
// default). And the daemon's environment is .env.local and the shell, with
// provider keys, bridge tokens and connector credentials in it.
//
// So names that look like secrets come off, and every name Agentda reads for
// a service, except the prefixes the CLI logs in with (keep). Stripped rather
// than allowed as on the API loop (machineEnv): a machine setting nobody
// listed, a proxy or a CA bundle or a socket, still gets through, so what
// this misses is a leak to fix, not every Claude or Codex bot broken at once.
// What a server needs beyond that is in its own entry in mcp.json.
//
// A secret word ends the name, or the name begins as one of the few known to
// go on past one: Bedrock's API key, Terraform's per-host tokens and npm's
// _auth settings. Not a secret word followed by anything, which would take
// OPENAI_IDENTITY_TOKEN_FILE and GIT_CONFIG_KEY_0, a path and a git setting.
const SECRET = /(?:^|_)(?:API)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PASSPHRASE|CREDENTIALS?)$|^AWS_BEARER_TOKEN_|^TF_TOKEN_|^NPM_CONFIG__AUTH/i

// Names Agentda reads for a service that don't look like secrets: connector
// settings and the local model's. AGENTDA_* goes whole. The daemon's tests
// hold every connector's names to this.
const SERVICE = new Set([
  'CONFLUENCE_BASE_URL', 'CONFLUENCE_EMAIL', 'GOOGLE_CLIENT_ID', 'JIRA_BASE_URL', 'JIRA_EMAIL', 'MAILCHIMP_BASE_URL',
  'MS_CLIENT_ID', 'SALESFORCE_INSTANCE_URL', 'SHOPIFY_STORE_URL', 'TWILIO_ACCOUNT_SID', 'WHATSAPP_PHONE_NUMBER_ID',
  'ZENDESK_BASE_URL', 'ZENDESK_USER',
  'OLLAMA_URL', 'OLLAMA_MODEL', 'OLLAMA_NUM_CTX', 'OLLAMA_NUM_PREDICT',
])

export function cliEnv(keep: string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    const strip = SECRET.test(k) || k.startsWith('AGENTDA_') || SERVICE.has(k)
    if (!strip || keep.some((p) => k.startsWith(p))) out[k] = v
  }
  return out
}
