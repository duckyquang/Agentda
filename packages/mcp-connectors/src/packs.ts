import type { Pack } from '@agentda/core'
import { CONNECTORS } from './connectors/index'
import { type ConnectorSpec, requiredEnv } from './types'

// Every connector is offered as a pack, so the gate rules packs already have
// apply unchanged: read verbs auto-approve, everything else is gated, and
// outbound + destructive verbs join the always-ask list — they keep stopping
// for a human even in Auto mode.
export function connectorPack(spec: ConnectorSpec, launch: { command: string; args: string[] }, env: NodeJS.ProcessEnv = process.env): Pack {
  const overrideKey = `AGENTDA_CONNECTOR_${spec.id.toUpperCase().replace(/-/g, '_')}_URL`
  const passThrough = Object.fromEntries(
    [overrideKey, 'AGENTDA_OAUTH_TOKEN_URL', ...(spec.auth.kind === 'oauth-refresh' && spec.auth.accessTokenEnv ? [spec.auth.accessTokenEnv] : [])]
      .filter((k) => env[k])
      .map((k) => [k, env[k] as string]),
  )
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    docs: spec.docs,
    verified: spec.live
      ? `contract-tested against a mock of the documented API; live: ${spec.live}`
      : 'contract-tested against a mock of the documented API; not yet run against the live service',
    servers: [
      {
        name: spec.id,
        command: launch.command,
        args: [...launch.args, spec.id],
        envRequired: requiredEnv(spec),
        // The base-URL override travels too, so tests and self-hosted
        // instances reach the server process.
        env: Object.keys(passThrough).length ? passThrough : undefined,
        readOnly: spec.tools.filter((t) => t.risk === 'read').map((t) => t.name),
        outbound: spec.tools.filter((t) => t.risk === 'outbound' || t.risk === 'destructive').map((t) => t.name),
      },
    ],
  }
}

export function connectorPacks(
  launch: { command: string; args: string[] },
  specs: ConnectorSpec[] = CONNECTORS,
  env: NodeJS.ProcessEnv = process.env,
): Pack[] {
  return specs.map((s) => connectorPack(s, launch, env))
}

// Tool names (fully qualified) whose output is untrusted — the runner's
// prompt-injection taint check reads these.
export function untrustedTools(specs: ConnectorSpec[] = CONNECTORS): string[] {
  return specs.flatMap((s) => (s.untrusted ?? []).map((t) => `mcp__${s.id}__${t}`))
}
