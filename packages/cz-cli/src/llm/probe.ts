import { normalizeClickzettaGatewayUrl } from "./clickzetta-provider.js"

export function normalizeLlmBaseUrl(provider: string, url: string | undefined) {
  if (!url) return undefined
  let baseURL = url.replace(/\/+$/, "")
  if (provider === "clickzetta") return normalizeClickzettaGatewayUrl(baseURL)
  const needsVersionPrefix = ["anthropic", "openai", "openai-compatible"].includes(provider)
  const hasVersionPath = /\/v\d+(\/|$)/.test(baseURL) || /\/openai(\/|$)/.test(baseURL)
  if (needsVersionPrefix && !hasVersionPath) baseURL += "/v1"
  return baseURL
}

/**
 * cz_change: the first model the gateway actually serves this key, for probing.
 *
 * `agent llm test` needs SOME model id to send a chat request. For ClickZetta entries
 * llm.json never stores one (native-config.ts providerFromInput deliberately keeps no
 * catalog — it is discovered at runtime), so the probe fell back to a hardcoded
 * DEFAULT_PROBE_MODELS id. On a tenant that does not serve that id, `llm test`
 * reported a 404 failure for an entry the TUI was using happily: two surfaces, two
 * verdicts, from the same credential.
 *
 * Asking the catalog first makes the verdicts agree — the probe uses a model the
 * gateway just said it has, which is exactly the set the TUI's picker is built from.
 * The TUI's catalog merges two lists (opencode provider.ts clickzettaModelIDs): the
 * default `/models` list names OpenAI-protocol models, and the list asked with
 * `anthropic-version` names the Claude models. A key served only Claude leaves the
 * default list empty, so the Anthropic list is asked next. Only a Claude id is taken
 * from it, because that is the id buildLlmProbeRequest sends to `/messages`, the one
 * protocol such a key is served on.
 * Best-effort: any failure returns undefined and the caller keeps the old default, so
 * the diagnostic never gets worse than before. The URL is built from the same
 * normalizer every other reader uses; opencode's discovery loop carries its own copy
 * of this concat (provider/provider.ts clickzettaModelsUrl) because it cannot import
 * from this package.
 */
export async function firstClickzettaModel(baseUrl: string | undefined, apiKey: string): Promise<string | undefined> {
  const base = normalizeLlmBaseUrl("clickzetta", baseUrl)
  if (!base) return undefined
  const openai = await listClickzettaModels(base, apiKey, {}).catch(() => [])
  if (openai[0]) return openai[0]
  const anthropic = await listClickzettaModels(base, apiKey, { "anthropic-version": "2023-06-01" }).catch(() => [])
  return anthropic.find((id) => id.toLowerCase().includes("claude"))
}

export async function discoverClickzettaModels(baseUrl: string | undefined, apiKey: string) {
  const base = normalizeLlmBaseUrl("clickzetta", baseUrl)
  if (!base) throw new Error("The selected ClickZetta LLM has no gateway URL.")
  const results = await Promise.allSettled([
    listClickzettaModels(base, apiKey, {}),
    listClickzettaModels(base, apiKey, { "anthropic-version": "2023-06-01" }),
  ])
  const available = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : [])
  if (available.length === 0) {
    const failure = results.find((result) => result.status === "rejected")
    throw failure?.reason ?? new Error("The gateway model catalog could not be read.")
  }
  return [...new Set(available.flat())]
}

async function listClickzettaModels(base: string, apiKey: string, headers: Record<string, string>) {
  const response = await fetch(`${base}/models`, {
    method: "GET",
    headers: { ...headers, Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  })
  if (!response.ok) throw new Error(`Gateway model catalog request failed (HTTP ${response.status}).`)
  const body = await response.json() as { data?: Array<{ id?: unknown }> } | null
  if (!Array.isArray(body?.data)) throw new Error("The gateway returned an invalid model catalog.")
  return body.data.flatMap((entry) => (typeof entry?.id === "string" ? [entry.id] : []))
}

export interface LlmProbe {
  url: string
  method: "POST"
  kind: "chat.completions"
  headers: Record<string, string>
  body: string
}

const DEFAULT_PROBE_MODELS: Record<string, string> = {
  clickzetta: "deepseek/deepseek-v4-pro",
  anthropic: "claude-haiku-4-5-20241022",
  openai: "gpt-4.1-mini",
  "openai-compatible": "gpt-4.1-mini",
  openrouter: "openai/gpt-4.1-mini",
  google: "gemini-2.0-flash",
  azure: "gpt-4.1-mini",
}

export function buildLlmProbeRequest(provider: string, baseUrl: string | undefined, apiKey: string, model?: string): LlmProbe | undefined {
  const probeModel = model ?? DEFAULT_PROBE_MODELS[provider] ?? "gpt-4.1-mini"

  if (provider === "anthropic") {
    const base = normalizeLlmBaseUrl(provider, baseUrl) ?? "https://api.anthropic.com/v1"
    return {
      url: base + "/messages",
      method: "POST",
      kind: "chat.completions",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        model: probeModel,
        max_tokens: 1,
        messages: [{ role: "user", content: "hi" }],
      }),
    }
  }

  if (provider === "google") {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${probeModel}:generateContent?key=${apiKey}`,
      method: "POST",
      kind: "chat.completions",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { maxOutputTokens: 1 },
      }),
    }
  }

  if (provider === "azure") {
    const base = (normalizeLlmBaseUrl(provider, baseUrl) ?? baseUrl)?.replace(/\/+$/, "")
    if (!base) return undefined
    return {
      url: base + `/deployments/${probeModel}/chat/completions?api-version=2024-10-21`,
      method: "POST",
      kind: "chat.completions",
      headers: {
        "api-key": apiKey,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
      }),
    }
  }

  if (provider === "bedrock") return undefined

  const normalized = normalizeLlmBaseUrl(provider, baseUrl)
  if (!normalized) return undefined
  // The ClickZetta gateway serves Claude models on Anthropic Messages only (chat
  // completions answers GATEWAY_NO_UPSTREAM_CANDIDATES), the protocol opencode's
  // discovery asks them on (provider.ts clickzettaModelProtocol). The gateway
  // authenticates with the Bearer virtual key on this path too.
  if (provider === "clickzetta" && probeModel.toLowerCase().includes("claude")) {
    return {
      url: normalized + "/messages",
      method: "POST",
      kind: "chat.completions",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        model: probeModel,
        max_tokens: 1,
        messages: [{ role: "user", content: "hi" }],
      }),
    }
  }
  return {
    url: normalized + "/chat/completions",
    method: "POST",
    kind: "chat.completions",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      model: probeModel,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    }),
  }
}
