import { beforeEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { clearTokenCache } from "@clickzetta/sdk"
import { onFetch, onStudio, stubStudioContext } from "./support/cz-fixtures.js"
import { compileCdc, parseCdcInput } from "../src/commands/cdc-config.js"
const { execute } = await import("../src/execute.ts")
let stored: unknown
let settings: Record<string, unknown>
let writes: { body: Record<string, unknown>; session?: string }[]
let requests: { path: string; body: unknown; session?: string }[]
let snapshot = true
let extraPreviewData: Record<string, unknown>
let addition: Record<string, unknown>
let sourceType: number
let mode: number
let runtimeFailure: boolean
let pgSlots: { slotName: string; active: unknown }[]
let strictSaveDates: boolean
let duplicateSnapshotFails: boolean
let savedSources: { sourceDatasourceId: number; namespace: string; dataObject: string; db?: string }[]
let existingParams: Record<string, unknown>[]
let existingInputParams: Record<string, unknown>[]
let existingOutputParams: Record<string, unknown>[]
let draftRevision: string
let draftVersion: number
let workspaceParams: { paramKey: string; paramValue: string; sourceType?: number; encrypt?: number }[]
let groupParams: string
let taskGroupId: number | undefined
let taskDetailOverrides: Record<string, unknown>
let detailReadFails: boolean
const temp = (name: string, value: unknown) => {
  const p = join(process.env.CLICKZETTA_TEST_HOME!, name)
  writeFileSync(p, JSON.stringify(value))
  return p
}
const output = (s: string) =>
  JSON.parse(
    s
      .trim()
      .split("\n")
      .find((l) => l.startsWith("{"))!,
  )
const mergeInput = () => ({
  source_datasource_name: "source",
  sink_datasource_name: "lakehouse",
  vc: "SYNC",
  virtual_tables: [
    {
      target_schema: "public",
      target_table: "merged",
      rules: [
        {
          schema_filter: { condition: "equals", value: "app" },
          table_filter: { condition: "regex", value: "^orders_" },
        },
      ],
    },
  ],
})
const useExisting = () => {
  stored = compileCdc(
    parseCdcInput("mirror", {
      source_datasource_name: "source",
      sink_datasource_name: "lakehouse",
      jobs: [{ source_schema: "app", source_table: "old" }],
    }),
    { id: 10, name: "source", dsType: 5 },
    { id: 20, name: "lakehouse", dsType: 1 },
  )
}

beforeEach(() => {
  clearTokenCache()
  writeFileSync(
    join(process.env.CLICKZETTA_TEST_HOME!, ".clickzetta", "profiles.toml"),
    "[profiles.test]\npat='test'\nworkspace='ws'\ninstance='inst'\n",
  )
  stubStudioContext({ userId: 7, projectId: 9, workspaceName: "ws" })
  stored = undefined
  settings = {
    scheduleCreatedType: "1",
    retryCount: 5,
    cronExpress: "0 0 2 * * ?",
    etlVcCode: "SYNC",
    schemaName: "public",
  }
  writes = []
  requests = []
  snapshot = true
  sourceType = 5
  mode = 20
  runtimeFailure = false
  pgSlots = []
  strictSaveDates = false
  duplicateSnapshotFails = false
  savedSources = [{ sourceDatasourceId: 10, namespace: "app", dataObject: "orders_1" }]
  extraPreviewData = {}
  existingParams = [
    {
      paramKey: "sys_task_id",
      paramValue: "bizdate",
      paramType: "auto",
      encrypt: false,
      ignore: false,
      id: "1",
      ref: 0,
    },
  ]
  existingInputParams = []
  existingOutputParams = []
  draftRevision = "rev-1"
  draftVersion = 1
  workspaceParams = [{ paramKey: "ws_date", paramValue: "$[yyyyMMdd]", sourceType: 0, encrypt: 0 }]
  groupParams = JSON.stringify([{ paramKey: "g1", paramValue: "gv", ref: 1, taskRef: 1 }])
  taskGroupId = 55
  taskDetailOverrides = {}
  detailReadFails = false
  addition = {
    status: "DRY_RUN",
    baseRevision: "r1",
    dryRun: true,
    affectedSourceTableCount: 1,
    affectedTargetTableCount: 1,
    matchedSourceTableCount: 2,
  }
  onFetch({
    match: () => true,
    respond: (url, _method, body, headers) => {
      const path = new URL(url).pathname
      requests.push({ path, body, session: headers.czclientsessionuid })
      const b = body as Record<string, unknown>
      if (path === "/ide-admin/v1/dataFile/getDetail" && detailReadFails) return { code: 4001 }
      if (path === "/ide-admin/v1/dataFile/getDetail")
        return {
          code: 0,
          data: {
            id: 123,
            dataFileName: "cdc",
            fileType: 281,
            fileStatus: mode,
            currentVersion: draftVersion,
            draftRevision,
            cdcTaskId: 456,
            deployStatus: 1,
            fileContent: stored === undefined ? "" : JSON.stringify(stored),
            hasConfig: !!stored,
            paramValueList: existingParams,
            inputParamValueList: existingInputParams,
            outputParamValueList: existingOutputParams,
            groupId: taskGroupId,
            ...taskDetailOverrides,
          },
        }
      if (path === "/ide-admin/v1/workspaceParams/list")
        return { code: 0, data: { params: workspaceParams, total: workspaceParams.length } }
      if (path === "/ide-admin/v1/dataFileGroup/getDetail")
        return { code: 0, data: { id: 55, name: "grp", params: groupParams } }
      if (path === "/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail") return { code: 0, data: settings }
      if (path === "/ide-admin/v1/fileVersion/getFileDetailByVersion")
        return { code: 0, data: { taskConfigurationDetail: settings } }
      if (path === "/ide-admin/v1/timelyTask/getDetail")
        return runtimeFailure
          ? { code: "FAILED", message: "runtime unavailable" }
          : { code: 0, data: { taskStatus: 1 } }
      if (path === "/ide-authority/v1/projectDataSources/list")
        return {
          code: 0,
          data: {
            list: [
              { id: 10, dsName: "source", dsType: sourceType },
              { id: 20, dsName: "lakehouse", dsType: 1 },
            ],
          },
        }
      if (path === "/clickzetta-lakeconsole/api/v1/vcluster/list")
        return { code: 0, data: [{ id: "sync-1", name: "SYNC", type: "INTEGRATION" }] }
      if (path === "/ide-admin/v1/timelyTask/pipeline/slotList")
        return { code: 0, data: [{ datasourceId: 10, db: "db", pipelineSlotMetaVos: pgSlots }] }
      if (path === "/ide-admin/v1/timelyTask/pipeline/checkTables/v2") return { code: 0, data: { checkResult: true } }
      if (path === "/ide-admin/v1/timelyTask/pipeline/check/async") return { code: 0, data: "preview-uuid" }
      if (path === "/ide-admin/v1/timelyTask/pipeline/preview") return { code: 0, data: savedSources }
      if (path === "/ide-admin/v1/timelyTask/pipeline/check/async/result")
        return {
          code: 0,
          data: {
            finish: true,
            valid: true,
            previewObjectVos: [
              {
                sourceDatasourceId: 10,
                namespace: "app",
                dataObject: "orders_1",
                ...(sourceType === 7 ? { db: "db" } : {}),
              },
            ],
            objectMessages: [
              { columnName: "id", columnType: "INT", primary: true },
              { columnName: "name", columnType: "VARCHAR", primary: false },
            ],
            ...extraPreviewData,
          },
        }
      if (path === "/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration") {
        writes.push({ body: b, session: headers.czclientsessionuid })
        if (b.expectedDraftRevision !== undefined) {
          if (b.expectedDraftRevision !== draftRevision || b.baseVersion !== draftVersion) {
            return { code: "CDC_DRAFT_CHANGED", message: "Draft changed during save" }
          }
        }
        if (duplicateSnapshotFails && b.onlySaveContent === 1 && JSON.stringify(stored) === b.dataFileContent)
          return { code: "IDE-SYSTEM_EXCEPTION", message: "Duplicate snapshot relation" }
        if (
          strictSaveDates &&
          b.onlySaveContent === 0 &&
          [b.activeStartTime, b.activeEndTime].some(
            (value) => typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value),
          )
        )
          return { code: "IDE-SYSTEM_EXCEPTION", message: "Invalid save date: expected ISO timestamp" }
        if (b.onlySaveContent === 1) {
          stored = JSON.parse(String(b.dataFileContent))
          existingParams = Array.isArray(b.paramValueList) ? (b.paramValueList as Record<string, unknown>[]) : []
          existingInputParams = Array.isArray(b.inputParamValueList)
            ? (b.inputParamValueList as Record<string, unknown>[])
            : []
          existingOutputParams = Array.isArray(b.outputParamValueList)
            ? (b.outputParamValueList as Record<string, unknown>[])
            : []
        } else settings = { ...settings, ...b }
        draftRevision = `rev-${writes.length + 1}`
        return { code: 0, data: true }
      }
      if (path === "/ide-admin/v1/fileDateVersion/listDetails")
        return { code: 0, data: [{ id: 700, fileContent: JSON.stringify(stored), cdcTaskRollbackAble: snapshot }] }
      if (path === "/ide-admin/v1/dataFileConfiguration/addCdcRealtimeTables")
        return { code: 0, data: { ...addition, dryRun: b.dryRun } }
      if (path === "/ide-admin/v1/scheduleTask/getDetail")
        return { code: 0, data: { scheduleTaskId: 9001, taskStatus: 1 } }
      if (path === "/ide-authority/v1/projectDataSources/getDataObjectMeta")
        return { code: 0, data: { columns: [{ name: "id", type: "INT", primary: true }] } }
      if (path === "/ide-authority/v1/projectDataSources/listDataObjects")
        return { code: 0, data: { list: ["orders"], total: 1 } }
      if (path === "/ide-admin/v1/ai/mcp/listFiles") return { code: 0, data: { list: [] } }
      if (path === "/ide-admin/v1/dataFile/addAndReturnId") return { code: 0, data: 123 }
      if (path === "/ide-admin/v1/dataFile/deleteFile") return { code: 0, data: true }
      if (path === "/ide-admin/v1/timelyTask/pipeline/offline") {
        taskDetailOverrides = { fileFlowStatus: "20", deployStatus: "0", cdcTaskId: undefined }
        return { code: 0, data: null }
      }
      if (
        [
          "/ide-admin/v1/timelyTask/ruleContent/start/edit",
          "/ide-admin/v1/timelyTask/ruleContent/change/tmp",
          "/ide-admin/v1/timelyTask/pipeline/createSlot",
          "/ide-admin/v1/scheduleTask/offlineTask",
          "/ide-admin/v1/scheduleTask/onlineTask",
        ].includes(path)
      )
        return { code: 0, data: true }
      throw new Error(`Unexpected test request: ${path}`)
    },
  })
})

test.each([
  ["published", { fileFlowStatus: 110, deployStatus: 1 }],
  ["modified after publication", { fileFlowStatus: 80, deployStatus: 3 }],
  ["stopped with a deployment", { fileFlowStatus: 20, deployStatus: 3, cdcTaskId: undefined }],
  ["registered with draft status", { fileFlowStatus: 20, deployStatus: 0 }],
  ["submitting", { fileFlowStatus: 30, deployStatus: 0, cdcTaskId: undefined }],
  ["unknown", { fileStatus: undefined, deployStatus: 0, cdcTaskId: undefined }],
] as const)("task delete --yes rejects a CDC task in the %s state", async (_label, detail) => {
  taskDetailOverrides = detail
  const result = await execute("task delete 123 --yes")
  expect(result.exitCode).not.toBe(0)
  expect(output(result.output).error.code).toBe("CDC_TASK_NOT_OFFLINE")
  expect(result.output).toContain("cz-cli task cdc offline 123")
  expect(requests.map((request) => request.path)).toEqual(["/ide-admin/v1/dataFile/getDetail"])
})

test("task delete --yes sends no delete when Studio cannot read the task", async () => {
  detailReadFails = true
  const result = await execute("task delete 123 --yes")
  expect(result.exitCode).not.toBe(0)
  expect(requests.map((request) => request.path)).toEqual(["/ide-admin/v1/dataFile/getDetail"])
})

test("task delete --yes rejects conflicting task types without deleting the task", async () => {
  taskDetailOverrides = { taskDetail: { fileType: 4 }, fileType: 281 }
  const result = await execute("task delete 123 --yes")
  expect(result.exitCode).not.toBe(0)
  expect(output(result.output).error.code).toBe("INVALID_RESPONSE")
  expect(requests.map((request) => request.path)).toEqual(["/ide-admin/v1/dataFile/getDetail"])
})

test("task delete --yes allows deletion of a new CDC draft", async () => {
  taskDetailOverrides = { fileFlowStatus: 10, deployStatus: 0, cdcTaskId: undefined }
  const result = await execute("task delete 123 --yes")
  expect(result.exitCode).toBe(0)
  expect(requests.map((request) => request.path)).toEqual([
    "/ide-admin/v1/dataFile/getDetail",
    "/ide-admin/v1/dataFile/deleteFile",
  ])
})

test("task delete -y requires a separate CDC offline operation", async () => {
  taskDetailOverrides = { fileFlowStatus: 110, deployStatus: 1 }
  const rejected = await execute("task delete 123 -y")
  expect(rejected.exitCode).not.toBe(0)
  expect(output(rejected.output).error.code).toBe("CDC_TASK_NOT_OFFLINE")
  expect((await execute("task cdc offline 123")).exitCode).toBe(0)
  expect((await execute("task delete 123 -y")).exitCode).toBe(0)
  expect(requests.map((request) => request.path)).toEqual([
    "/ide-admin/v1/dataFile/getDetail",
    "/ide-admin/v1/dataFile/getDetail",
    "/ide-admin/v1/timelyTask/pipeline/offline",
    "/ide-admin/v1/dataFile/getDetail",
    "/ide-admin/v1/dataFile/deleteFile",
  ])
})

test("merge dry-run performs real preview and never persists content/config/slots", async () => {
  const r = await execute(`task cdc merge save 123 --file ${temp("merge.json", mergeInput())} --dry-run`)
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data).toMatchObject({ saved: false, status: "DRY_RUN", content: { pipelineType: 2 } })
  expect(writes).toHaveLength(0)
  expect(requests.some((r) => r.path.endsWith("/pipeline/check/async"))).toBe(true)
  expect(
    requests.some(
      (r) => r.path.includes("createSlot") || r.path.includes("/change/tmp") || r.path.includes("/start/edit"),
    ),
  ).toBe(false)
})
test("save writes config before content with one isolated session and verifies latest snapshot", async () => {
  const r = await execute(`task cdc merge save 123 --file ${temp("merge.json", mergeInput())}`)
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data).toMatchObject({ saved: true, snapshot_verified: true })
  expect(writes.map((w) => w.body.onlySaveContent)).toEqual([0, 1])
  expect(writes[0]?.body).toMatchObject({
    scheduleCreatedType: "1",
    retryCount: 5,
    cronExpress: "0 0 2 * * ?",
    schemaName: "public",
    etlVcCode: "SYNC",
  })
  const sessions = requests.filter((r) => /pipeline\/check|ruleContent|saveDataFile/.test(r.path)).map((r) => r.session)
  expect(new Set(sessions).size).toBe(1)
  expect(sessions[0]).toMatch(/^cz_cli_/)
  expect(requests.find((r) => r.path.endsWith("/change/tmp"))?.body).toMatchObject({
    uuid: "preview-uuid",
    templateType: 2,
  })
})
test("save does not report success if latest mapping snapshot is missing", async () => {
  snapshot = false
  const r = await execute(`task cdc merge save 123 --file ${temp("merge.json", mergeInput())}`)
  expect(r.exitCode).not.toBe(0)
  expect(r.output).toContain("CDC_MAPPING_SNAPSHOT_MISSING")
  expect(output(r.output).error.code).toBe("CDC_MAPPING_SNAPSHOT_MISSING")
  expect(writes.map((w) => w.body.onlySaveContent)).toEqual([0, 1])
})
test("PG preview verifies db and does not create replication slots", async () => {
  sourceType = 7
  const r = await execute(
    `task cdc merge save 123 --file ${temp("pg.json", { ...mergeInput(), source_ds_type: "postgresql" })} --dry-run`,
  )
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data.content.sourceConnection.params.readMode).toBe("WALs")
  expect(requests.some((r) => r.path.endsWith("/createSlot"))).toBe(false)
})
test("PG preview rejects source object without independent physical database", async () => {
  sourceType = 7
  extraPreviewData = { previewObjectVos: [{ sourceDatasourceId: 10, namespace: "app", dataObject: "orders_1" }] }
  const r = await execute(`task cdc merge save 123 --file ${temp("pg.json", mergeInput())} --dry-run`)
  expect(r.exitCode).not.toBe(0)
  expect(r.output).toContain("incomplete")
  expect(writes).toHaveLength(0)
})
test("failed platform metadata blocks save", async () => {
  extraPreviewData = { valid: false }
  const r = await execute(`task cdc merge save 123 --file ${temp("bad.json", mergeInput())}`)
  expect(r.exitCode).not.toBe(0)
  expect(writes).toHaveLength(0)
})
test("mirror flags build additions from existing datasource and target naming", async () => {
  useExisting()
  const r = await execute("task cdc mirror add-tables 123 --table app.new_orders --table app.new_users")
  expect(r.exitCode).toBe(0)
  const sent = requests.find((r) => r.path.endsWith("/addCdcRealtimeTables"))!.body
  expect(sent).toMatchObject({
    dryRun: true,
    jobs: [
      {
        source: { datasourceId: 10, namespace: "app", dataObject: "new_orders" },
        sink: { namespace: "app", dataObject: "new_orders" },
      },
      { source: { dataObject: "new_users" } },
    ],
  })
  expect(writes).toHaveLength(0)
})
test("merge additions use friendly rules without raw jobs JSON", async () => {
  stored = compileCdc(
    parseCdcInput("merge", mergeInput()),
    { id: 10, name: "source", dsType: 5 },
    { id: 20, name: "lakehouse", dsType: 1 },
    undefined,
    [
      {
        target_schema: "public",
        target_table: "merged",
        uuid: "x",
        sources: [{ namespace: "app", dataObject: "orders_1" }],
        columns: [{ index: 0, inputType: "default", name: "id", type: "INT", primary: true }],
      },
    ],
  )
  const r = await execute(
    "task cdc merge add-tables 123 --target public.payments --source-schema app --table-regex '^payments_'",
  )
  expect(r.exitCode).toBe(0)
  expect(requests.find((r) => r.path.endsWith("/addCdcRealtimeTables"))?.body).toMatchObject({
    pipelineRule: [
      { virtualSchema: "public", virtualTable: "payments", rule: [{ tableExpression: { match: ["^payments_"] } }] },
    ],
  })
})
test("formal additions require revision and request identity before network", async () => {
  const r = await execute("task cdc mirror add-tables 123 --table app.new --dry-run false")
  expect(r.exitCode).not.toBe(0)
  expect(requests).toHaveLength(0)
})
test("formal pending retries keep exact request identity, payload and revision", async () => {
  useExisting()
  addition = { ...addition, status: "SNAPSHOT_PENDING", saved: true }
  const command =
    "task cdc mirror add-tables 123 --table app.new --dry-run false --expected-revision r1 --request-id stable"
  for (let i = 0; i < 2; i++) {
    const r = await execute(command)
    expect(r.exitCode).toBe(0)
    expect(output(r.output).data.saved).toBe(false)
    expect(output(r.output).data.status).toBe("SNAPSHOT_PENDING")
  }
  const calls = requests.filter((r) => r.path.endsWith("/addCdcRealtimeTables"))
  expect(calls[0]?.body).toEqual(calls[1]?.body)
  expect(calls[0]?.body).toMatchObject({ requestId: "stable", expectedRevision: "r1", dryRun: false })
})
test("scheduler operations use resolved scheduler ID, never file ID", async () => {
  useExisting()
  const r = await execute("task cdc schedule pause 123")
  expect(r.exitCode).toBe(0)
  expect(requests.find((r) => r.path.endsWith("/offlineTask"))?.body).toMatchObject({ scheduleTaskId: 9001 })
})
test("a failed runtime query reports unknown, not stopped", async () => {
  useExisting()
  runtimeFailure = true
  const r = await execute("task cdc status 123")
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data.cdc_status).toBe("unknown")
  expect(output(r.output).data.needs_publish).toBe(true)
})
test("new groups render help, legacy commands are removed", async () => {
  for (const command of ["task cdc", "task cdc mirror", "task cdc merge", "task cdc table", "task cdc schedule"]) {
    const r = await execute(`${command} --help`)
    expect(r.exitCode).toBe(0)
  }
  for (const command of [
    "task create-realtime-sync x",
    "task save-realtime-sync 123",
    "task cdc merge objects 123",
    "task cdc tables 123",
  ]) {
    const r = await execute(command)
    expect(r.exitCode).not.toBe(0)
  }
})

test("completed additions without a redundant valid field report saved and valid", async () => {
  useExisting()
  addition = { ...addition, status: "COMPLETED", saved: true }
  const r = await execute(
    "task cdc mirror add-tables 123 --table app.new --dry-run false --expected-revision r1 --request-id stable",
  )
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data).toMatchObject({ saved: true, valid: true, content_saved: true })
})
test("mirror save accepts flags and persists a typed full configuration", async () => {
  const r = await execute(
    "task cdc mirror save 123 --source-datasource source --sink-datasource lakehouse --source-schema app --table orders --vc SYNC",
  )
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data.content).toMatchObject({
    pipelineType: 1,
    jobs: [{ source: { datasourceId: 10, namespace: "app", dataObject: "orders" } }],
  })
  expect(writes.map((w) => w.body.onlySaveContent)).toEqual([0, 1])
})
test("creation supports the existing root-folder identity and leaves no content", async () => {
  const r = await execute("task cdc mirror create cdc --folder 0")
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data.configuration_state).toBe("unconfigured")
  expect(requests.find((r) => r.path.endsWith("/dataFile/addAndReturnId"))?.body).toMatchObject({
    dataFolderId: 0,
    fileType: "281",
  })
  expect(writes).toHaveLength(0)
})
for (const command of [
  "task cdc start 123 --startup-mode 0",
  "task cdc start 123 --startup-mode 1 --full-sync true",
  "task cdc start 123 --startup-mode 4",
  "task cdc table pause 123 --table-ids 1,-1",
  "task cdc list --page 0",
])
  test(`invalid operation stops before HTTP: ${command}`, async () => {
    const r = await execute(command)
    expect(r.exitCode).not.toBe(0)
    expect(requests).toHaveLength(0)
  })

for (const kind of ["mirror", "merge"] as const) {
  test(`${kind} resave normalizes date-only configuration readback`, async () => {
    settings = { ...settings, activeStartTime: "2026-11-30", activeEndTime: "2099-01-01" }
    strictSaveDates = true
    const input =
      kind === "merge"
        ? mergeInput()
        : {
            source_datasource_name: "source",
            sink_datasource_name: "lakehouse",
            vc: "SYNC",
            jobs: [{ source_schema: "app", source_table: "orders" }],
          }
    const command = `task cdc ${kind} save 123 --file ${temp("resave.json", input)}`
    for (let i = 0; i < 2; i++) {
      const result = await execute(command)
      expect(result.exitCode).toBe(0)
      expect(output(result.output).data.saved).toBe(true)
    }
    const configs = writes.filter((w) => w.body.onlySaveContent === 0)
    expect(configs.length).toBeGreaterThan(0)
    expect(
      configs.every(
        (w) =>
          w.body.activeStartTime === "2026-11-30T00:00:00.000Z" && w.body.activeEndTime === "2099-01-01T00:00:00.000Z",
      ),
    ).toBe(true)
  })
}

test("resave preserves the time in full ISO timestamps", async () => {
  settings = { ...settings, activeStartTime: "2026-11-30T12:34:56.789Z", activeEndTime: "2099-01-01T23:59:59.999Z" }
  const result = await execute(`task cdc merge save 123 --file ${temp("time.json", mergeInput())}`)
  expect(result.exitCode).toBe(0)
  expect(writes.find((w) => w.body.onlySaveContent === 0)?.body).toMatchObject({
    activeStartTime: "2026-11-30T12:34:56.789Z",
    activeEndTime: "2099-01-01T23:59:59.999Z",
  })
})

for (const selection of [
  "--whole-db app --table app.orders",
  "--table app.orders --whole-db app",
  "--whole-db app --source-schema app",
]) {
  test(`rejects conflicting mirror selection before HTTP: ${selection}`, async () => {
    const result = await execute(
      `task cdc mirror save 123 --source-datasource source --sink-datasource lakehouse --vc SYNC ${selection} --dry-run`,
    )
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toContain("--whole-db")
    expect(requests).toHaveLength(0)
  })
}

for (const active of ["t", "true", "TRUE", true, 1, "1", "unknown", null]) {
  test(`rejects occupied or unknown PG slot state ${JSON.stringify(active)} without writes`, async () => {
    sourceType = 7
    pgSlots = [{ slotName: "occupied", active }]
    const input = { ...mergeInput(), slot_configs: [{ slotName: "occupied", db: "db", logicPlugin: "pgoutput" }] }
    const result = await execute(`task cdc merge save 123 --file ${temp("slot.json", input)} --dry-run`)
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toMatch(/active|state/i)
    expect(writes).toHaveLength(0)
    expect(requests.some((r) => r.path.endsWith("/createSlot"))).toBe(false)
  })
}

for (const active of ["f", "false", false, 0, "0"]) {
  test(`accepts inactive PG slot state ${JSON.stringify(active)}`, async () => {
    sourceType = 7
    pgSlots = [{ slotName: "inactive", active }]
    const input = { ...mergeInput(), slot_configs: [{ slotName: "inactive", db: "db", logicPlugin: "pgoutput" }] }
    const result = await execute(`task cdc merge save 123 --file ${temp("slot.json", input)} --dry-run`)
    expect(result.exitCode).toBe(0)
    expect(writes).toHaveLength(0)
  })
}

for (const kind of ["mirror", "merge"] as const) {
  test(`${kind} rejects explicit PG database contradicting the datasource`, async () => {
    sourceType = 7
    const input =
      kind === "merge"
        ? { ...mergeInput(), source_database: "wrong" }
        : {
            source_datasource_name: "source",
            sink_datasource_name: "lakehouse",
            vc: "SYNC",
            source_database: "wrong",
            jobs: [{ source_schema: "public", source_table: "orders" }],
          }
    const result = await execute(`task cdc ${kind} save 123 --file ${temp("database.json", input)} --dry-run`)
    expect(result.exitCode).not.toBe(0)
    expect(result.output).toMatch(/database.*mismatch/i)
    expect(writes).toHaveLength(0)
    expect(requests.some((r) => r.path.endsWith("/pipeline/check/async"))).toBe(false)
  })
}

test("merge validates every preview source's physical database", async () => {
  sourceType = 7
  extraPreviewData = {
    previewObjectVos: [
      { sourceDatasourceId: 10, namespace: "app", dataObject: "orders_1", db: "db" },
      { sourceDatasourceId: 10, namespace: "app", dataObject: "orders_2", db: "different" },
    ],
  }
  const result = await execute(`task cdc merge save 123 --file ${temp("preview-db.json", mergeInput())} --dry-run`)
  expect(result.exitCode).not.toBe(0)
  expect(result.output).toMatch(/database.*mismatch/i)
  expect(writes).toHaveLength(0)
})

for (const whole of [false, true]) {
  test(`PG ${whole ? "whole-db" : "mirror"} previews and content share physical-db naming`, async () => {
    sourceType = 7
    const input = {
      source_datasource_name: "source",
      sink_datasource_name: "lakehouse",
      vc: "SYNC",
      ...(whole
        ? { sync_type: "whole_db", source_dbs: ["public"] }
        : { jobs: [{ source_schema: "public", source_table: "orders" }] }),
      naming: {
        schema_mode: "custom",
        schema_template: "{SOURCE_DATABASE}_review",
        table_mode: "custom",
        table_template: "{SOURCE_SCHEMA}_{SOURCE_TABLE}",
      },
    }
    const result = await execute(`task cdc mirror save 123 --file ${temp("naming.json", input)} --dry-run`)
    expect(result.exitCode).toBe(0)
    const data = output(result.output).data
    expect(data.previews[0]).toMatchObject({
      target_schema: "db_review",
      target_table: "public_orders",
      sources: [{ db: "db" }],
    })
    if (!whole) expect(data.content.jobs[0].sink).toMatchObject({ namespace: "db_review", dataObject: "public_orders" })
    expect(writes).toHaveLength(0)
  })
}

test("whole-db default naming is also shared by the preview", async () => {
  const input = {
    source_datasource_name: "source",
    sink_datasource_name: "lakehouse",
    vc: "SYNC",
    sync_type: "whole_db",
    source_dbs: ["app"],
  }
  const result = await execute(`task cdc mirror save 123 --file ${temp("whole.json", input)} --dry-run`)
  expect(result.exitCode).toBe(0)
  expect(output(result.output).data.previews[0]).toMatchObject({ target_schema: "app", target_table: "app_orders" })
})

test("unchanged merge save verifies the existing snapshot without duplicate writes", async () => {
  duplicateSnapshotFails = true
  const command = `task cdc merge save 123 --file ${temp("same.json", mergeInput())}`
  expect((await execute(command)).exitCode).toBe(0)
  const writeCount = writes.length
  const repeat = await execute(command)
  expect(repeat.exitCode).toBe(0)
  expect(output(repeat.output).data).toMatchObject({ changed: false, snapshot_verified: true })
  expect(writes).toHaveLength(writeCount)
})

test("no-op merge save still fails if the latest snapshot has disappeared", async () => {
  const command = `task cdc merge save 123 --file ${temp("missing.json", mergeInput())}`
  expect((await execute(command)).exitCode).toBe(0)
  snapshot = false
  const writeCount = writes.length
  const repeat = await execute(command)
  expect(repeat.exitCode).not.toBe(0)
  expect(output(repeat.output).error.code).toBe("CDC_MAPPING_SNAPSHOT_MISSING")
  expect(writes).toHaveLength(writeCount)
})

test("changed merge definition still writes a new snapshot after a no-op", async () => {
  duplicateSnapshotFails = true
  const input = mergeInput()
  expect((await execute(`task cdc merge save 123 --file ${temp("before.json", input)}`)).exitCode).toBe(0)
  const changed = { ...input, dirtyDataEnabled: true }
  const result = await execute(`task cdc merge save 123 --file ${temp("after.json", changed)}`)
  expect(result.exitCode).toBe(0)
  expect(output(result.output).data).toMatchObject({
    changed: true,
    content: { dirtyDataEnabled: true },
    snapshot_verified: true,
  })
  expect(writes.filter((w) => w.body.onlySaveContent === 1)).toHaveLength(2)
})

test("unchanged rule text cannot silently reuse a different saved source set", async () => {
  const command = `task cdc merge save 123 --file ${temp("drift.json", mergeInput())}`
  expect((await execute(command)).exitCode).toBe(0)
  savedSources = [{ sourceDatasourceId: 10, namespace: "app", dataObject: "orders_replaced" }]
  const writeCount = writes.length
  const result = await execute(command)
  expect(result.exitCode).not.toBe(0)
  expect(output(result.output).error.code).toBe("CDC_MAPPING_CHANGED")
  expect(writes).toHaveLength(writeCount)
})

for (const invalid of ["2026-02-30", "2026-13-01", "not-a-date"]) {
  test(`rejects invalid saved schedule date before writes: ${invalid}`, async () => {
    settings.activeStartTime = invalid
    const result = await execute(`task cdc merge save 123 --file ${temp("invalid-date.json", mergeInput())}`)
    expect(result.exitCode).not.toBe(0)
    expect(output(result.output).error.code).toBe("CDC_INVALID_SAVED_DATE")
    expect(writes).toHaveLength(0)
  })
}

test("editing an already saved merge normalizes the backend's date-only values", async () => {
  strictSaveDates = true
  duplicateSnapshotFails = true
  expect((await execute(`task cdc merge save 123 --file ${temp("first-save.json", mergeInput())}`)).exitCode).toBe(0)
  settings.activeStartTime = "2026-11-30"
  settings.activeEndTime = "2099-01-01"
  const edited = { ...mergeInput(), dirtyDataEnabled: true }
  const result = await execute(`task cdc merge save 123 --file ${temp("edit-save.json", edited)}`)
  expect(result.exitCode).toBe(0)
  const lastConfig = writes.filter((w) => w.body.onlySaveContent === 0).at(-1)!.body
  expect(lastConfig.activeStartTime).toBe("2026-11-30T00:00:00.000Z")
  expect(lastConfig.activeEndTime).toBe("2099-01-01T00:00:00.000Z")
  expect(output(result.output).data).toMatchObject({ changed: true, snapshot_verified: true })
})

test("save merges task, workspace and task-group params and preserves existing entries", async () => {
  const input = { ...mergeInput(), params: { task: { batch: "7" }, workspace: ["ws_date"], task_group: ["g1"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("params.json", input)}`)
  expect(r.exitCode).toBe(0)
  const contentWrite = writes.find((w) => w.body.onlySaveContent === 1)!
  const list = contentWrite.body.paramValueList as Record<string, unknown>[]
  expect(list).toHaveLength(4)
  expect(list[0]).toMatchObject({ paramKey: "sys_task_id", paramValue: "bizdate", ref: 0, paramType: "auto", id: "1" })
  expect(list[1]).toMatchObject({ paramKey: "batch", paramValue: "7", ref: 0, paramType: "manual", encrypt: false })
  expect(list[2]).toMatchObject({ paramKey: "ws_date", ref: 3, paramType: "manual" })
  expect(list[2]).not.toHaveProperty("paramValue")
  expect(list[3]).toMatchObject({ paramKey: "g1", ref: 1, paramType: "manual" })
  expect(list[3]).not.toHaveProperty("paramValue")
  const data = output(r.output).data
  expect(data.params).toHaveLength(3)
  expect(data.params).toContainEqual(expect.objectContaining({ key: "ws_date", ref: 3, ref_name: "workspace" }))
  expect(data.params).toContainEqual(expect.objectContaining({ key: "g1", ref: 1, ref_name: "task_group" }))
})

test("params-only change on merge opens an edit session and stages mapping snapshot without rewriting config", async () => {
  expect((await execute(`task cdc merge save 123 --file ${temp("plain.json", mergeInput())}`)).exitCode).toBe(0)
  writes = []
  requests = []
  const withParams = { ...mergeInput(), params: { task: { batch: "7" } } }
  const r = await execute(`task cdc merge save 123 --file ${temp("params-only.json", withParams)}`)
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data).toMatchObject({ changed: true, snapshot_verified: true })
  expect(writes).toHaveLength(1)
  expect(writes[0]?.body).toMatchObject({ onlySaveContent: 1, dataFileContent: JSON.stringify(stored) })
  expect(writes[0]?.body.paramValueList as unknown[]).toHaveLength(2)
  const startEdit = requests.filter((x) => x.path.includes("ruleContent/start/edit"))
  const stageTmp = requests.filter((x) => x.path.includes("change/tmp"))
  expect(startEdit).toHaveLength(1)
  expect(stageTmp).toHaveLength(1)
  expect(stageTmp[0]?.session).toBe(writes[0]?.session)
  expect(writes[0]?.body.adhocConfigs).toBeUndefined()
})

test("identical params on an unchanged definition perform no writes", async () => {
  const input = { ...mergeInput(), params: { task: { batch: "7" }, workspace: ["ws_date"], task_group: ["g1"] } }
  const command = `task cdc merge save 123 --file ${temp("same-params.json", input)}`
  expect((await execute(command)).exitCode).toBe(0)
  writes = []
  const repeat = await execute(command)
  expect(repeat.exitCode).toBe(0)
  expect(output(repeat.output).data).toMatchObject({ changed: false, snapshot_verified: true })
  expect(writes).toHaveLength(0)
})

test("missing workspace parameter fails before any write", async () => {
  const input = { ...mergeInput(), params: { workspace: ["missing"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("missing-ws.json", input)}`)
  expect(r.exitCode).not.toBe(0)
  expect(output(r.output).error.code).toBe("CDC_PARAM_SOURCE_MISSING")
  expect(r.output).toContain("missing")
  expect(writes).toHaveLength(0)
})

test("task-group params require the task to be in a group", async () => {
  taskGroupId = undefined
  const input = { ...mergeInput(), params: { task_group: ["g1"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("no-group.json", input)}`)
  expect(r.exitCode).not.toBe(0)
  expect(output(r.output).error.code).toBe("CDC_PARAM_SOURCE_MISSING")
  expect(writes).toHaveLength(0)
})

test("unknown task-group parameter fails before any write", async () => {
  const input = { ...mergeInput(), params: { task_group: ["nope"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("no-group-key.json", input)}`)
  expect(r.exitCode).not.toBe(0)
  expect(output(r.output).error.code).toBe("CDC_PARAM_SOURCE_MISSING")
  expect(r.output).toContain("nope")
  expect(writes).toHaveLength(0)
})

test("flow params are rejected for standalone CDC tasks", async () => {
  const input = { ...mergeInput(), params: { flow: ["x"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("flow-params.json", input)}`)
  expect(r.exitCode).not.toBe(0)
  expect(output(r.output).error.code).toBe("CDC_PARAM_SOURCE_UNSUPPORTED")
  expect(writes).toHaveLength(0)
})

test("group parameter referencing a workspace parameter resolves the chain", async () => {
  workspaceParams = [{ paramKey: "g1", paramValue: "$[yyyyMMdd, -1d]", sourceType: 0, encrypt: 0 }]
  groupParams = JSON.stringify([{ paramKey: "g1", paramValue: "", ref: 3, taskRef: 1 }])
  const input = { ...mergeInput(), params: { task_group: ["g1"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("chain.json", input)}`)
  expect(r.exitCode).toBe(0)
  const contentWrite = writes.find((w) => w.body.onlySaveContent === 1)!
  const list = contentWrite.body.paramValueList as Record<string, unknown>[]
  expect(list.at(-1)).toMatchObject({ paramKey: "g1", ref: 1, paramType: "manual" })
  expect(list.at(-1)).not.toHaveProperty("paramValue")
  expect(output(r.output).data.params).toContainEqual(
    expect.objectContaining({ key: "g1", ref: 1, value: "$[yyyyMMdd, -1d]" }),
  )
})

test("saving config/content without params preserves existing paramValueList, input and output params", async () => {
  existingInputParams = [{ paramKey: "in_p", paramValue: "1", ref: 0, paramType: "manual" }]
  existingOutputParams = [{ paramKey: "out_p", paramValue: "2", ref: 0, paramType: "manual" }]
  const first = { ...mergeInput(), params: { task: { keep_me: "v1" }, workspace: ["ws_date"] } }
  expect((await execute(`task cdc merge save 123 --file ${temp("keep-first.json", first)}`)).exitCode).toBe(0)
  writes = []
  const withoutParams = { ...mergeInput(), dirtyDataEnabled: true }
  const r = await execute(`task cdc merge save 123 --file ${temp("keep-second.json", withoutParams)}`)
  expect(r.exitCode).toBe(0)
  const contentWrite = writes.find((w) => w.body.onlySaveContent === 1)!
  expect(contentWrite.body.paramValueList).toHaveLength(3)
  expect(contentWrite.body.inputParamValueList).toEqual(existingInputParams)
  expect(contentWrite.body.outputParamValueList).toEqual(existingOutputParams)
  expect(existingParams.map((p) => p.paramKey)).toEqual(["sys_task_id", "keep_me", "ws_date"])
})

test("manual date expression task param defaults to paramType manual", async () => {
  const input = { ...mergeInput(), params: { task: { biz_dt: "$[yyyyMMdd, -1d]" } } }
  const r = await execute(`task cdc merge save 123 --file ${temp("manual-date.json", input)}`)
  expect(r.exitCode).toBe(0)
  const contentWrite = writes.find((w) => w.body.onlySaveContent === 1)!
  const list = contentWrite.body.paramValueList as Record<string, unknown>[]
  expect(list.find((p) => p.paramKey === "biz_dt")).toMatchObject({
    paramKey: "biz_dt",
    paramValue: "$[yyyyMMdd, -1d]",
    ref: 0,
    paramType: "manual",
  })
})

test("empty task param value is rejected during dry-run before any network write", async () => {
  const input = { ...mergeInput(), params: { task: { empty_key: "" } } }
  const r = await execute(`task cdc merge save 123 --file ${temp("empty-param.json", input)} --dry-run`)
  expect(r.exitCode).not.toBe(0)
  expect(writes).toHaveLength(0)
})

test("task-group param dry-run works with --debug (GET without body)", async () => {
  const input = { ...mergeInput(), params: { task_group: ["g1"] } }
  const r = await execute(`task cdc merge save 123 --file ${temp("group-debug.json", input)} --dry-run --debug`)
  expect(r.exitCode).toBe(0)
  expect(output(r.output).data).toMatchObject({ saved: false, status: "DRY_RUN" })
})

test("sends baseVersion and expectedDraftRevision and refreshes revision between config and content writes", async () => {
  const input = { ...mergeInput(), params: { task: { batch: "7" } } }
  const r = await execute(`task cdc merge save 123 --file ${temp("guarded.json", input)}`)
  expect(r.exitCode).toBe(0)
  expect(writes).toHaveLength(2)
  expect(writes[0]?.body).toMatchObject({ onlySaveContent: 0, baseVersion: 1, expectedDraftRevision: "rev-1" })
  expect(writes[1]?.body).toMatchObject({ onlySaveContent: 1, baseVersion: 1, expectedDraftRevision: "rev-2" })
})

test("changing an encrypted parameter value is rejected before writes", async () => {
  existingParams = [
    { paramKey: "sec", paramValue: "cipher-text", paramType: "manual", encrypt: true, ignore: false, ref: 0 },
  ]
  const input = { ...mergeInput(), params: { task: { sec: "new-value" } } }
  const r = await execute(`task cdc merge save 123 --file ${temp("encrypted.json", input)}`)
  expect(r.exitCode).not.toBe(0)
  expect(output(r.output).error.code).toBe("CDC_PARAM_ENCRYPTED")
  expect(writes).toHaveLength(0)
})

test("unchanged encrypted parameter value is kept without rewrite", async () => {
  existingParams = [
    { paramKey: "sec", paramValue: "cipher-text", paramType: "manual", encrypt: true, ignore: false, ref: 0 },
  ]
  const input = { ...mergeInput(), params: { task: { sec: "cipher-text" } } }
  expect((await execute(`task cdc merge save 123 --file ${temp("encrypted-same.json", input)}`)).exitCode).toBe(0)
  writes = []
  const repeat = await execute(`task cdc merge save 123 --file ${temp("encrypted-same2.json", input)}`)
  expect(repeat.exitCode).toBe(0)
  expect(output(repeat.output).data).toMatchObject({ changed: false })
  expect(writes).toHaveLength(0)
  expect(existingParams[0]).toMatchObject({ paramKey: "sec", paramValue: "cipher-text", encrypt: true })
})

test("show lists parameters grouped by ref source", async () => {
  existingParams = [
    { paramKey: "sys_task_id", paramValue: "bizdate", paramType: "auto", encrypt: false, ignore: false, ref: 0 },
    { paramKey: "g1", paramValue: "gv", paramType: "manual", encrypt: false, ignore: false, ref: 1 },
    { paramKey: "sec", paramValue: "cipher", paramType: "manual", encrypt: true, ignore: false, ref: 3 },
  ]
  const r = await execute("task cdc show 123")
  expect(r.exitCode).toBe(0)
  const params = output(r.output).data.params
  expect(params).toContainEqual(expect.objectContaining({ key: "sys_task_id", ref: 0, ref_name: "task" }))
  expect(params).toContainEqual(expect.objectContaining({ key: "g1", ref: 1, ref_name: "task_group", value: "gv" }))
  expect(params).toContainEqual(expect.objectContaining({ key: "sec", ref: 3, ref_name: "workspace", value: "******" }))
})
