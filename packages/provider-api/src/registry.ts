import { anthropic } from './anthropic'
import type { ProviderSpec } from './clients'
import { gemini } from './gemini'
import { ApiAdapter } from './loop'
import { OllamaClient } from './ollama'
import { openai } from './openai'
import { xai } from './xai'

// The providers a person can bring a key for, and how one key becomes an
// adapter the runner can use. A key can arrive while the daemon is running,
// so nothing here reads one from the environment: the caller hands it over.
export const PROVIDERS: ProviderSpec[] = [anthropic, openai, gemini, xai]

export const providerSpec = (id: string) => PROVIDERS.find((p) => p.id === id)

export function apiAdapter(spec: ProviderSpec, opts: { apiKey: string; model?: string; baseUrl?: string }): ApiAdapter {
  const client = spec.client({ apiKey: opts.apiKey, model: opts.model ?? spec.defaultModel, baseUrl: opts.baseUrl })
  return new ApiAdapter(client, spec.id)
}

// Ollama is not in the list above: a local server has no key to check, and
// what stands in for one is whether it is running and what it has pulled.
// OLLAMA_URL names the server. It used to name the server's /v1 route, so an
// address written that way still works.
const ollamaUrl = (url = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434') => url.replace(/\/(v1\/?)?$/, '')

export function ollamaAdapter(opts: { baseUrl?: string; model?: string; numCtx?: number; numPredict?: number } = {}): ApiAdapter {
  // Asked for less than 1, Ollama runs the model on 4 tokens of context
  // without a word, so -1 falls back like a value that is not a number. A
  // reply cap below 1 is no cap at all, so it falls back the same way.
  const ctx = Number(process.env.OLLAMA_NUM_CTX)
  const predict = Number(process.env.OLLAMA_NUM_PREDICT)
  return new ApiAdapter(
    new OllamaClient({
      baseUrl: ollamaUrl(opts.baseUrl),
      model: opts.model ?? process.env.OLLAMA_MODEL ?? 'llama3.1:8b',
      numCtx: opts.numCtx ?? (ctx > 0 ? ctx : undefined),
      numPredict: opts.numPredict ?? (predict > 0 ? predict : undefined),
    }),
  )
}

// The names of the pulled models, or undefined when no server answers within
// 2 s.
export async function ollamaModels(baseUrl?: string): Promise<string[] | undefined> {
  try {
    const res = await fetch(`${ollamaUrl(baseUrl)}/api/tags`, { signal: AbortSignal.timeout(2000) })
    return ((await res.json()).models as { name: string }[]).map((m) => m.name)
  } catch {
    // nothing is listening, or what is listening is not Ollama
    return undefined
  }
}

// Which of these models can call tools, as the server reports each one, or
// undefined when it cannot tell: no answer for all of them within 2 s, or a
// model it says nothing about. A model it could not tell about is not known to
// lack tools, so the whole answer is undefined rather than a list without it.
export async function ollamaToolModels(models: string[], baseUrl?: string): Promise<string[] | undefined> {
  const signal = AbortSignal.timeout(2000)
  try {
    const capabilities = await Promise.all(
      models.map(async (model) => {
        const res = await fetch(`${ollamaUrl(baseUrl)}/api/show`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model }),
          signal,
        })
        return (await res.json()).capabilities as unknown
      }),
    )
    // An older Ollama says nothing of what a model can do.
    if (!capabilities.every((c) => Array.isArray(c) && c.length)) return undefined
    return models.filter((_, i) => (capabilities[i] as string[]).includes('tools'))
  } catch {
    return undefined
  }
}
