import { compatModels, OpenAICompatClient, type ProviderSpec } from './clients'

const BASE = 'https://api.x.ai/v1'

export const xai: ProviderSpec = {
  id: 'xai-api',
  label: 'xAI',
  keyEnv: 'XAI_API_KEY',
  keyUrl: 'https://console.x.ai/team/default/api-keys',
  defaultModel: 'grok-4',
  client: ({ apiKey, model, baseUrl = BASE }) => new OpenAICompatClient('xai-api', { baseUrl, model, apiKey }),
  verify: ({ apiKey, baseUrl = BASE, fetchImpl }) => compatModels('xai-api', baseUrl, apiKey, fetchImpl),
}
