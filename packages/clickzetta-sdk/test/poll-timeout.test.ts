import { expect, test } from "bun:test"
import { anonymous } from "../src/index"
import { pollJobResult } from "../src/sql/poll"

async function timeoutRun(cancelOnTimeout?: boolean) {
  const cancelled: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json()
      if (request.url.endsWith("/lh/cancelJob")) {
        cancelled.push(body.job_id.id)
        return Response.json({ code: "SUCCESS", data: {} })
      }
      return Response.json({ status: { state: "RUNNING" } })
    },
  })
  try {
    const error = await pollJobResult(
      { baseUrl: server.url.href, tokens: anonymous() },
      { id: "job-1", workspace: "ws", instanceId: 1 },
      { jobTimeoutMs: 100, cancelOnTimeout },
    ).catch((e: Error) => e)
    return { error, cancelled }
  } finally {
    await server.stop(true)
  }
}

test("wait timeout leaves the job running by default", async () => {
  const { error, cancelled } = await timeoutRun()
  expect((error as Error).message).toContain("Job job-1 timed out")
  expect(cancelled).toEqual([])
})

test("wait timeout cancels the job when the caller owns it", async () => {
  const { error, cancelled } = await timeoutRun(true)
  expect((error as Error).message).toContain("Job job-1 timed out")
  expect(cancelled).toEqual(["job-1"])
})

for (const state of ["RUNNING", "SUCCEEDED"]) {
  test(`caller cancellation reaches the ${state} result download`, async () => {
    const controller = new AbortController()
    const closed = await download(state, controller)
    expect(closed).toBe(true)
  })
}

test("the polling deadline applies while downloading results", async () => {
  const closed = await download("SUCCEEDED")
  expect(closed).toBe(true)
})

async function download(state: string, controller?: AbortController) {
  const closed = Promise.withResolvers<boolean>()
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL("/result", request.url).href
      if (request.url === url) {
        request.signal.addEventListener("abort", () => closed.resolve(true), { once: true })
        controller?.abort()
        await Bun.sleep(500)
        closed.resolve(false)
        return new Response("late")
      }
      return Response.json({
        status: { state },
        resultSet: {
          metadata: { format: "TEXT", fields: [{ name: "id", type: { category: "STRING" } }] },
          location: { presignedUrls: [url] },
        },
      })
    },
  })
  try {
    const result = pollJobResult(
      { baseUrl: server.url.href, tokens: anonymous(), signal: controller?.signal },
      { id: "job-1", workspace: "ws", instanceId: 1 },
      controller ? {} : { jobTimeoutMs: 100 },
    )
    await expect(result).rejects.toThrow(controller ? "abort" : "Job job-1 timed out")
    return await Promise.race([closed.promise, Bun.sleep(1000).then(() => false)])
  } finally {
    await server.stop(true)
  }
}
