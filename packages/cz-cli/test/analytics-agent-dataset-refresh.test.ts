import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "cz-dataset-refresh-"))
const requests: unknown[] = []
const synced = {
  datasetId: 195,
  requestId: "refresh-195",
  addedColumns: ["new_column"],
  metadataStatus: "SYNCED",
  viewStatus: "SYNCED",
  indexStatus: "SUBMITTED",
  recoveryStatus: "NOT_REQUIRED",
}
let reply = () => Response.json({ success: true, data: synced })
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    requests.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      token: request.headers.get("Authorization"),
      body: await request.json(),
    })
    return reply()
  },
})

await Bun.write(join(home, ".clickzetta", "profiles.toml"), `
[profiles.test]
service = "http://127.0.0.1:${server.port}"
protocol = "http"
instance = "test"
workspace = ""
analysis_agent_endpoint = "http://127.0.0.1:${server.port}"
[profiles.test.agent]
token = "refresh-test-token"
tenant_id = 55
user_id = 44
instance_id = 11
`)

afterAll(() => {
  server.stop(true)
  rmSync(home, { recursive: true, force: true })
})

beforeEach(() => {
  requests.length = 0
  reply = () => Response.json({ success: true, data: synced })
})

async function run(args: string[]) {
  const child = Bun.spawn(
    [process.execPath, "src/main.ts", "analytics-agent", "dataset", "refresh", ...args, "--profile", "test"],
    {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, CLICKZETTA_TEST_HOME: home, CZ_PROFILE: "", CZ_WORKSPACE: "" },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [output, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { output, stderr, code }
}

test.each([false, true])("refreshes by dataset ID with force=%s", async (force) => {
  const result = await run(["--dataset-id", "195", ...(force ? ["--force"] : [])])
  expect(result.code, result.output + result.stderr).toBe(0)
  expect(requests).toEqual([{
    method: "POST",
    path: "/open/api/v1/analytics-agent/datasets/refresh",
    query: { tenantId: "55" },
    token: "refresh-test-token",
    body: { datasetId: 195, force },
  }])
  expect(JSON.parse(result.output).data).toEqual(synced)
})

test.each(["0", "1.5"])("rejects invalid dataset ID %s before HTTP", async (id) => {
  const result = await run(["--dataset-id", id])
  expect(result.code, result.output + result.stderr).toBe(2)
  expect(JSON.parse(result.output).error).toMatchObject({
    code: "USAGE_ERROR",
    message: expect.stringContaining("--dataset-id"),
  })
  expect(requests).toHaveLength(0)
})

test("preserves conflict details and the actual state of an untouched view", async () => {
  const data = { ...synced, metadataStatus: "NOT_CHANGED", viewStatus: "NOT_CHANGED", indexStatus: "NOT_SUBMITTED" }
  const message = "实际视图与登记定义不一致，可能存在手工修改；force 不会覆盖该修改"
  reply = () => Response.json({ success: false, code: "DATASET_REFRESH_VIEW_CONFLICT", message, data }, { status: 409 })
  const result = await run(["--dataset-id", "195", "--force"])
  expect(result.code, result.output + result.stderr).toBe(1)
  expect(JSON.parse(result.output)).toMatchObject({
    error: { code: "DATASET_REFRESH_VIEW_CONFLICT", message: expect.stringContaining(message) },
    request: { status: 409, requestId: "refresh-195" },
    data,
  })
  expect(requests).toHaveLength(1)
})

test.each(["RESTORED", "UNKNOWN"])("shows recovery state %s in text output", async (recoveryStatus) => {
  const data = {
    ...synced, recoveryStatus, viewStatus: recoveryStatus,
    metadataStatus: "ROLLED_BACK", indexStatus: "NOT_SUBMITTED",
  }
  reply = () => Response.json({
    success: false, code: "DATASET_REFRESH_FAILED", message: "字段刷新失败", data,
  }, { status: 502 })
  const result = await run(["--dataset-id", "195", "--format", "text"])
  expect(result.code, result.output + result.stderr).toBe(1)
  expect(result.output).toContain("DATASET_REFRESH_FAILED")
  expect(result.output).toContain("requestId=refresh-195")
  expect(result.output).toContain(`viewStatus=${recoveryStatus}`)
  expect(result.output).toContain(`recoveryStatus=${recoveryStatus}`)
})

test("retains a permission error with no recovery data", async () => {
  reply = () => Response.json({ success: false, code: "CZD-20007", message: "没有数据集写入权限", data: null }, { status: 403 })
  const result = await run(["--dataset-id", "195"])
  expect(result.code, result.output + result.stderr).toBe(1)
  expect(JSON.parse(result.output)).toMatchObject({
    error: { code: "CZD-20007", message: "HTTP 403: 没有数据集写入权限" },
    request: { status: 403 },
  })
})
