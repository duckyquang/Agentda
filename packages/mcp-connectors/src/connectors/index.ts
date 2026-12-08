import type { ConnectorSpec } from '../types'
import { businessConnectors } from './business'
import { commsConnectors } from './comms'
import { devConnectors } from './dev'
import { devExtraConnectors } from './dev-extra'
import { googleConnectors } from './google'
import { microsoftConnectors } from './microsoft'
import { productivityConnectors } from './productivity'
import { webConnectors } from './web'

// Every connector Agentda ships. Order is display order in the app.
export const CONNECTORS: ConnectorSpec[] = [
  ...googleConnectors,
  ...microsoftConnectors,
  ...devConnectors,
  ...devExtraConnectors,
  ...commsConnectors,
  ...productivityConnectors,
  ...businessConnectors,
  ...webConnectors,
]

export function connector(id: string): ConnectorSpec | undefined {
  return CONNECTORS.find((c) => c.id === id)
}
