/**
 * The ClickZetta probe asks each model on a protocol the gateway serves it on.
 * Run: bun test test/llm-probe.test.ts
 */
import { describe, expect, test } from "bun:test"
import { buildLlmProbeRequest, firstClickzettaModel } from "../src/llm/probe"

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

/**
 * A local gateway that answers `/models` the way llm-gateway does: `openai` is the
 * default list, `anthropic` the list asked with `anthropic-version`.
 */
async function withGateway(lists: { openai: string[]; anthropic: string[] }, run: (baseUrl: string) => Promise<void>) {
  const asked: Array<string | null> = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      asked.push(request.headers.get("anthropic-version"))
      const ids = request.headers.get("anthropic-version") ? lists.anthropic : lists.openai
      return Response.json({ object: "list", data: ids.map((id) => ({ id })) })
    },
  })
  await run(`http://127.0.0.1:${server.port}/`).finally(() => server.stop(true))
  return asked
}

describe("firstClickzettaModel", () => {
  test("takes the first model of the default list and asks nothing more", async () => {
    const asked = await withGateway({ openai: ["qwen/qwen3.6-flash"], anthropic: ["anthropic/claude-haiku-4.5"] }, async (baseUrl) => {
      expect(await firstClickzettaModel(baseUrl, "k")).toBe("qwen/qwen3.6-flash")
    })
    expect(asked).toEqual([null])
  })

  test("a key served only Claude is probed with a Claude model from the Anthropic list", async () => {
    const asked = await withGateway(
      { openai: [], anthropic: ["qwen/qwen3.6-flash", "anthropic/claude-haiku-4.5"] },
      async (baseUrl) => {
        const model = await firstClickzettaModel(baseUrl, "k")
        expect(model).toBe("anthropic/claude-haiku-4.5")
        expect(buildLlmProbeRequest("clickzetta", baseUrl, "k", model)!.url).toEndWith("/gateway/v1/messages")
      },
    )
    expect(asked).toEqual([null, "2023-06-01"])
  })

  test("no Claude model on the Anthropic list leaves the caller's default", async () => {
    await withGateway({ openai: [], anthropic: ["qwen/qwen3.6-flash"] }, async (baseUrl) => {
      expect(await firstClickzettaModel(baseUrl, "k")).toBeUndefined()
    })
  })

  test("an unreachable gateway leaves the caller's default", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("") })
    const baseUrl = `http://127.0.0.1:${server.port}/`
    server.stop(true)
    expect(await firstClickzettaModel(baseUrl, "k")).toBeUndefined()
  })
})
