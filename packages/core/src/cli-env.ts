// What a vendor CLI gets of the daemon's environment. It passes it on: claude
// to every stdio MCP server, hook and Bash command it starts, codex to every
// shell command (its shell_environment_policy inherits everything by
// default). And the daemon's environment is .env.local and the shell, with
// provider keys, bridge tokens and connector credentials in it.
//
// So names that look like secrets come off, and so do values with a password
// in a URL (a package index's keeps the URL, without the password) and every
// name Agentda reads for a service, except the prefixes the CLI logs in with
// (keep). Stripped rather than allowed as on the API loop
// (machineEnv): a machine setting nobody listed, a proxy or a CA bundle or a
// socket, still gets through, so what this misses is a leak to fix, not every
// Claude or Codex bot broken at once. What a server needs beyond that is in
// its own entry in mcp.json.
//
// A secret word ends the name, or the name begins as one of the few known to
// go on past one: Bedrock's API key, Terraform's per-host tokens and npm's
// _auth settings. Not a secret word followed by anything, which would take
// OPENAI_IDENTITY_TOKEN_FILE and GIT_CONFIG_KEY_0, a path and a git setting.
// PASSWORD needs no _ before it, for Postgres's PGPASSWORD, and PWD does, for
// MySQL's MYSQL_PWD, since PWD and OLDPWD are the working directory. A PAT is
// a personal access token (GITHUB_PAT), and SSHPASS is sshpass's password.
const SECRET = /(?:^|_)(?:API)?(?:KEY|TOKEN|SECRET|PASS|PASSPHRASE|CREDENTIALS?|PAT)$|PASSW(?:OR)?D$|_PWD$|^SSHPASS$|^AWS_BEARER_TOKEN_|^TF_TOKEN_|^NPM_CONFIG__AUTH/i

// A password in a URL, under whatever name, as in
// DATABASE_URL=postgres://app:pw@db/app: a : before the last @ of what follows
// ://, up to the path. A scheme is tried only where one can begin, so a long
// value is read once rather than once a letter.
const URL_PASSWORD = /(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/[^\s/?#:]*:[^\s/?#]*@/i
// The names that keep theirs. The CLI reaches its API through the proxy, and
// the API loop hands the proxy variables to every server too. Git stops at a
// GIT_CONFIG_KEY_<n> without its GIT_CONFIG_VALUE_<n>, or the other way round.
const URL_KEPT = /^(?:(?:HTTPS?|ALL)_PROXY|GIT_CONFIG_(?:KEY|VALUE)_\d+)$/i
// A package index or registry keeps its URL with the user and password cut
// out, as claude's own scrub does for PIP_INDEX_URL and NPM_CONFIG_REGISTRY.
// Without the variable pip, uv, npm and go look in their public index, where
// a package named like a private one can be anyone's. A private index asks
// for its login instead.
const URL_CUT = /^(?:PIP_(?:EXTRA_)?INDEX_URL|UV_(?:EXTRA_)?INDEX_URL|UV_(?:DEFAULT_)?INDEX|NPM_CONFIG_REGISTRY|YARN_(?:NPM_)?REGISTRY(?:_SERVER)?|PIPENV_PYPI_MIRROR|GOPROXY)$/i
const USERINFO = /(?<![a-z\d+.-])([a-z][a-z\d+.-]*:\/\/)[^\s/?#:]*:[^\s/?#]*@/gi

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
    const url = URL_PASSWORD.test(v ?? '') && !URL_KEPT.test(k)
    const strip = SECRET.test(k) || k.startsWith('AGENTDA_') || SERVICE.has(k) || (url && !URL_CUT.test(k))
    if (keep.some((p) => k.startsWith(p))) out[k] = v
    else if (!strip) out[k] = url ? v!.replace(USERINFO, '$1') : v
  }
  return out
}
