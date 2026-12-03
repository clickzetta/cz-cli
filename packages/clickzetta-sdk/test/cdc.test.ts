import { afterAll, beforeEach, expect, test } from "bun:test"
import { staticTokenSource } from "../src/auth/token.js"
import type { StudioConfig } from "../src/types/index.js"
import {
  addCdcTables,
  cdcSavedVersions,
  cdcScheduleDetail,
  getCdcMergePreview,
  getSavedCdcMergeObjects,
  previewCdcMerge,
  setCdcSchedule,
  stageCdcPreview,
  startCdcEdit,
} from "../src/studio/cdc.js"
let calls: { path: string; method: string; body: Record<string, unknown> | undefined; headers: Headers }[] = []
let failure = false
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    calls.push({
      path: new URL(req.url).pathname + new URL(req.url).search,
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" ? undefined : await req.json(),
    })
    return Response.json(
      failure
        ? { code: "CDC_TABLE_CHANGE_INVALID", message: "snapshot unavailable", requestId: "server-request" }
        : { code: 200, data: { status: "DRY_RUN", baseRevision: "rev" } },
    )
  },
})
afterAll(() => server.stop(true))
beforeEach(() => {
  calls = []
  failure = false
})
const config: StudioConfig = {
  baseUrl: `http://127.0.0.1:${server.port}`,
  tokens: staticTokenSource({ token: "test", instanceId: 1, userId: 2 }),
  instanceName: "test",
  instanceId: 1,
  userId: 2,
  tenantId: 3,
  workspaceName: "ws",
  workspaceId: 4,
  projectId: 5,
  customHeaders: { czClientSessionUid: "session" },
}
const rule = {
  datasourceExpression: { exact: [9] },
  dbExpression: {},
  schemaExpression: { exact: ["app"] },
  tableExpression: { match: ["^orders_"] },
}
test("preview and snapshots use product endpoint shapes with the same caller session", async () => {
  await previewCdcMerge(config, 7, "public", "orders", [rule])
  await getCdcMergePreview(config, "a/b")
  await startCdcEdit(config, 7)
  await stageCdcPreview(config, 7, "server-uuid")
  expect(calls.map((x) => x.headers.get("czClientSessionUid"))).toEqual(["session", "session", "session", "session"])
  expect(calls[0]?.body).toMatchObject({
    pipelineId: 7,
    projectId: 5,
    workspace: "ws",
    pipelineRule: [rule],
    preview: true,
    viewPoint: 2,
  })
  expect(calls[1]).toMatchObject({
    path: "/ide-admin/v1/timelyTask/pipeline/check/async/result?uuid=a%2Fb",
    method: "GET",
  })
  expect(calls[2]).toMatchObject({
    path: "/ide-admin/v1/timelyTask/ruleContent/start/edit?pipelineId=7",
    method: "GET",
  })
  expect(calls[3]?.body).toEqual({ pipelineId: 7, pipelineType: 2, templateType: 2, uuid: "server-uuid" })
})
test("addition forwards concurrency identity verbatim without confirmation credentials", async () => {
  const body = {
    dataFileId: 7,
    dryRun: false,
    requestId: "stable",
    expectedRevision: "rev",
    jobs: [{ source: { namespace: "app", dataObject: "t" }, sink: { namespace: "public", dataObject: "t" } }],
  }
  await addCdcTables(config, body)
  expect(calls[0]?.body).toEqual(body)
})
test("scheduler control uses the real scheduler id and resume scope", async () => {
  await cdcScheduleDetail(config, 7)
  await setCdcSchedule(config, 77, false)
  await setCdcSchedule(config, 77, true)
  expect(calls[1]?.body).toEqual({ scheduleTaskId: 77, updateBy: "2", workspace: "ws" })
  expect(calls[1]?.path).toBe("/ide-admin/v1/scheduleTask/offlineTask")
  expect(calls[2]?.body).toMatchObject({ scheduleTaskId: 77, taskResumeScope: "2" })
  expect(calls[2]?.path).toBe("/ide-admin/v1/scheduleTask/onlineTask")
})
test("latest version snapshot lookup is task scoped", async () => {
  await cdcSavedVersions(config, 7)
  expect(calls[0]?.body).toEqual({ dataFileId: 7, pageIndex: 1, pageSize: 2, collectType: 1 })
})
test("saved source lookup uses the saved view, not the edit session", async () => {
  await getSavedCdcMergeObjects(config, 7, "public", "orders")
  expect(calls[0]?.path).toBe("/ide-admin/v1/timelyTask/pipeline/preview")
  expect(calls[0]?.body).toEqual({
    pipelineId: 7,
    workspace: "ws",
    virtualSchema: "public",
    virtualTable: "orders",
    preview: true,
    viewPoint: 2,
  })
})
test("business errors preserve server request id for diagnosis", async () => {
  failure = true
  let thrown: unknown
  try {
    await cdcSavedVersions(config, 7)
  } catch (e) {
    thrown = e
  }
  expect(thrown).toMatchObject({
    code: "CDC_TABLE_CHANGE_INVALID",
    requestId: "server-request",
    message: "snapshot unavailable",
  })
})
