export { anthropic, AnthropicClient } from './anthropic'
export {
  type ChatOptions,
  classifyError,
  type ModelClient,
  type ModelReply,
  type Msg,
  OpenAICompatClient,
  type ProviderSpec,
  type StopReason,
  type ToolCall,
  type ToolSpec,
} from './clients'
export { gemini, GeminiClient } from './gemini'
export { ApiAdapter, type ApiTurnOptions, machineEnv, toolTimeout } from './loop'
export { OllamaClient } from './ollama'
export { openai, OpenAIResponsesClient } from './openai'
export { apiAdapter, ollamaAdapter, ollamaModels, ollamaToolModels, PROVIDERS, providerSpec } from './registry'
export { xai } from './xai'
