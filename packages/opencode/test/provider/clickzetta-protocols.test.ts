// cz_change: end-to-end coverage for the protocol each discovered ClickZetta model
// is asked on (provider.ts clickzettaModelProtocol and the resolveSDK banner). A
// local Bun.serve stands in for the gateway: it answers the two `/models` lists the
// way llm-gateway does and records the path every completion is sent to.
import { afterAll, beforeEach, expect } from "bun:test"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Layer } from "effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Env } from "../../src/env"
import { Plugin } from "../../src/plugin/index"
import { Provider } from "@/provider/provider"
import { testEffect } from "../lib/effect"

const OPENAI_LIST = ["qwen/qwen3.6-flash", "openai/gpt-6.2-sol", "google/gemini-4-neon"]
const ANTHROPIC_LIST = ["anthropic/claude-haiku-4.5", "qwen/qwen3.6-flash"]

const completions: Array<{ path: string; headers: Headers }> = []

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/gateway/v1/models") {
      const ids = request.headers.get("anthropic-version") ? ANTHROPIC_LIST : OPENAI_LIST
      return Response.json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) })
    }
    completions.push({ path: url.pathname, headers: request.headers })
    if (url.pathname.endsWith("/messages"))
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    if (url.pathname.endsWith("/responses"))
      return Response.json({
        id: "resp_1",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "m",
        output: [
          {
            type: "message",
            id: "msg_1",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
        incomplete_details: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    if (url.pathname.endsWith(":generateContent"))
      return Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })
    return Response.json({
      id: "chat_1",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  },
})

afterAll(() => server.stop(true))
beforeEach(() => {
  completions.length = 0
})

const providerID = ProviderV2.ID.make("cz")

// The shape the cz layer injects (bootstrap/runtime-config.ts): the gateway
// package's file:// specifier and the normalized /gateway/v1 base.
const config = {
  provider: {
    cz: {
      name: "ClickZetta",
      npm: pathToFileURL(path.resolve(import.meta.dirname, "../../../clickzetta-ai-gateway/src/index.ts")).href,
      options: { apiKey: "test-virtual-key", baseURL: `http://127.0.0.1:${server.port}/gateway/v1` },
      models: {},
    },
  },
}

const it = testEffect(Layer.mergeAll(Provider.defaultLayer, Env.defaultLayer, Plugin.defaultLayer))

const ask = (modelID: string) =>
  Effect.gen(function* () {
    const provider = yield* Provider.Service
    const model = yield* provider.getModel(providerID, ModelV2.ID.make(modelID))
    const language = yield* provider.getLanguage(model)
    yield* Effect.promise(() => language.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }))
    return model
  })

it.instance(
  "discovery merges both model lists",
  Effect.gen(function* () {
    const providers = yield* Provider.use.list()
    expect(Object.keys(providers[providerID].models).sort()).toEqual([
      "anthropic/claude-haiku-4.5",
      "google/gemini-4-neon",
      "openai/gpt-6.2-sol",
      "qwen/qwen3.6-flash",
    ])
  }),
  { config },
)

it.instance(
  "each model is asked on its protocol",
  Effect.gen(function* () {
    const claude = yield* ask("anthropic/claude-haiku-4.5")
    const gpt = yield* ask("openai/gpt-6.2-sol")
    const gemini = yield* ask("google/gemini-4-neon")
    const qwen = yield* ask("qwen/qwen3.6-flash")
    expect(completions.map((completion) => completion.path)).toEqual([
      "/gateway/v1/messages",
      "/gateway/v1/responses",
      "/gateway/v1beta/models/google/gemini-4-neon:generateContent",
      "/gateway/v1/chat/completions",
    ])
    expect(completions.map((completion) => completion.headers.get("authorization"))).toEqual(
      Array(4).fill("Bearer test-virtual-key"),
    )
    // api.npm names the native SDK, which ProviderTransform shapes the request for.
    expect([claude.api.npm, gpt.api.npm, gemini.api.npm]).toEqual(["@ai-sdk/anthropic", "@ai-sdk/openai", "@ai-sdk/google"])
    expect(qwen.api.npm).toBe(config.provider.cz.npm)
  }),
  { config },
)
