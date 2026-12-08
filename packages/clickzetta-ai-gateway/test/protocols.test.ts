/**
 * Tests for the wire protocols createClickzetta speaks: the path and auth headers
 * each one sends to the gateway, and the chat-completions retry when the gateway
 * has no endpoint for a model on the protocol it was asked on.
 * Run: bun test test/protocols.test.ts
 *
 * A local Bun.serve stands in for the gateway and answers each path with the
 * smallest body its AI SDK provider parses.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { APICallError } from "@ai-sdk/provider"
import { createClickzetta } from "../src/index"

const API_KEY = "test-virtual-key"
const PROMPT = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }]

const requests: Array<{ path: string; headers: Headers; body: Record<string, unknown> }> = []
/** Paths the fake gateway answers with GATEWAY_NO_UPSTREAM_CANDIDATES. */
const unserved = new Set<string>()

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    requests.push({ path, headers: request.headers, body: await request.json() })
    if (unserved.has(path))
      return Response.json(
        { error: { code: "GATEWAY_NO_UPSTREAM_CANDIDATES", message: "no upstream candidates", source: "gateway" } },
        { status: 400 },
      )
    if (path.endsWith("/messages"))
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "anthropic/claude-haiku-4.5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    if (path.endsWith("/responses"))
      return Response.json({
        id: "resp_1",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "openai/gpt-6.2-sol",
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
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      })
    if (path.endsWith(":generateContent"))
      return Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })
    return Response.json({
      id: "chat_1",
      object: "chat.completion",
      created: 1,
      model: "any",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  },
})

// A bare host, the way llm.json stores most entries: every protocol's path is
// derived from it.
const BASE_URL = `http://127.0.0.1:${server.port}/`

beforeEach(() => {
  requests.length = 0
  unserved.clear()
})

afterAll(() => server.stop(true))

function generate(protocol: "chat" | "responses" | "anthropic" | "gemini", modelId: string) {
  return createClickzetta({ name: "clickzetta", baseURL: BASE_URL, apiKey: API_KEY, protocol })
    .languageModel(modelId)
    .doGenerate({ prompt: PROMPT })
}

describe("protocol routing", () => {
  test("chat completions is the default", async () => {
    await createClickzetta({ name: "clickzetta", baseURL: BASE_URL, apiKey: API_KEY })
      .languageModel("qwen/qwen3.6-flash")
      .doGenerate({ prompt: PROMPT })
    expect(requests.map((request) => request.path)).toEqual(["/gateway/v1/chat/completions"])
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${API_KEY}`)
  })

  test("anthropic asks /messages with the Bearer virtual key", async () => {
    const result = await generate("anthropic", "anthropic/claude-haiku-4.5")
    expect(result.content).toEqual([{ type: "text", text: "ok" }])
    expect(requests.map((request) => request.path)).toEqual(["/gateway/v1/messages"])
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${API_KEY}`)
    expect(requests[0]!.headers.get("anthropic-version")).toBeTruthy()
    expect(requests[0]!.headers.get("x-api-key")).toBeNull()
    expect(requests[0]!.body["model"]).toBe("anthropic/claude-haiku-4.5")
  })

  test("responses asks /responses", async () => {
    await generate("responses", "openai/gpt-6.2-sol")
    expect(requests.map((request) => request.path)).toEqual(["/gateway/v1/responses"])
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${API_KEY}`)
    expect(requests[0]!.body["model"]).toBe("openai/gpt-6.2-sol")
  })

  test("gemini asks the /v1beta model path with Bearer and no x-goog-api-key", async () => {
    const result = await generate("gemini", "google/gemini-4-neon")
    expect(result.content).toEqual([{ type: "text", text: "ok" }])
    expect(requests.map((request) => request.path)).toEqual([
      "/gateway/v1beta/models/google/gemini-4-neon:generateContent",
    ])
    expect(requests[0]!.headers.get("authorization")).toBe(`Bearer ${API_KEY}`)
    expect(requests[0]!.headers.get("x-goog-api-key")).toBeNull()
  })
})

describe("chat-completions retry on an unserved protocol", () => {
  test("responses retries as chat completions", async () => {
    unserved.add("/gateway/v1/responses")
    const result = await generate("responses", "openai/gpt-oss")
    expect(result.content).toEqual([{ type: "text", text: "ok" }])
    expect(requests.map((request) => request.path)).toEqual(["/gateway/v1/responses", "/gateway/v1/chat/completions"])
  })

  test("gemini retries as chat completions", async () => {
    unserved.add("/gateway/v1beta/models/google/gemini-4-argon:generateContent")
    await generate("gemini", "google/gemini-4-argon")
    expect(requests.map((request) => request.path)).toEqual([
      "/gateway/v1beta/models/google/gemini-4-argon:generateContent",
      "/gateway/v1/chat/completions",
    ])
  })

  test("a stream retries too", async () => {
    unserved.add("/gateway/v1/responses")
    await createClickzetta({ name: "clickzetta", baseURL: BASE_URL, apiKey: API_KEY, protocol: "responses" })
      .languageModel("openai/gpt-oss")
      .doStream({ prompt: PROMPT })
    expect(requests.map((request) => request.path)).toEqual(["/gateway/v1/responses", "/gateway/v1/chat/completions"])
  })

  test("anthropic reports the refusal without a retry", async () => {
    unserved.add("/gateway/v1/messages")
    const error = await generate("anthropic", "anthropic/claude-haiku-4.5").catch((caught: unknown) => caught)
    expect(APICallError.isInstance(error)).toBe(true)
    expect(requests.map((request) => request.path)).toEqual(["/gateway/v1/messages"])
  })

  test("chat completions reports the refusal without a retry", async () => {
    unserved.add("/gateway/v1/chat/completions")
    const error = await generate("chat", "qwen/qwen3.6-flash").catch((caught: unknown) => caught)
    expect(APICallError.isInstance(error)).toBe(true)
    expect(requests).toHaveLength(1)
  })
})
