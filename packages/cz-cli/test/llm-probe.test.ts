/**
 * The ClickZetta probe asks each model on a protocol the gateway serves it on.
 * Run: bun test test/llm-probe.test.ts
 */
import { describe, expect, test } from "bun:test"
import { buildLlmProbeRequest } from "../src/llm/probe"

describe("buildLlmProbeRequest for ClickZetta", () => {
  test("a Claude model is probed on Anthropic Messages with the Bearer key", () => {
    const probe = buildLlmProbeRequest("clickzetta", "https://gw.example.com/", "k", "anthropic/claude-haiku-4.5")!
    expect(probe.url).toBe("https://gw.example.com/gateway/v1/messages")
    expect(probe.headers["authorization"]).toBe("Bearer k")
    expect(probe.headers["anthropic-version"]).toBe("2023-06-01")
    expect(probe.headers["x-api-key"]).toBeUndefined()
    expect(JSON.parse(probe.body)).toMatchObject({ model: "anthropic/claude-haiku-4.5", max_tokens: 1 })
  })

  test("other models keep chat completions", () => {
    const probe = buildLlmProbeRequest("clickzetta", "https://gw.example.com/", "k", "qwen/qwen3.6-flash")!
    expect(probe.url).toBe("https://gw.example.com/gateway/v1/chat/completions")
  })
})
