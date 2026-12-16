import { beforeEach, describe, expect, test } from "bun:test"
import { onFetch, onStudio, stubStudioContext } from "./support/cz-fixtures.js"
import { clearTokenCache } from "@clickzetta/sdk"
import type { MergeRuleCheckResult } from "@clickzetta/sdk"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const TASK_ID = 13536001
const command = "task create-merge-sync merge_sync --folder 1001 --source 1555 --source-db db1 " +
  "--tables t1 --target 14000 --target-schema public --target-table merged"
const operations: string[] = []
const saveConfigCalls: Array<Record<string, unknown>> = []
const contentSaves: Array<{ body: Record<string, unknown>; session: string | undefined }> = []
const editSessions: Array<string | undefined> = []
const reads: string[] = []
const primaryTable = { sourceDatasourceId: 1555, namespace: "db1", dataObject: "t1" }
const extraTable = { sourceDatasourceId: 1666, namespace: "db2", dataObject: "t2" }
const columns = [{ columnName: "id", columnType: "INT", primary: true }]
const validCheck = {
  finish: true,
  valid: true,
  tableListStr: '{0:{1555:[{"name":"t1","namespace":"db1"}]}}',
  tableSchemaStr: JSON.stringify(columns),
  previewObjectVos: [primaryTable],
  objectMessages: columns,
}
const rejectedCheck = { finish: true, valid: false }
let check: (MergeRuleCheckResult & { finish: boolean }) | null
let vcResponse: { code: number; data?: { id: string; name: string; type: string }[]; message?: string }
let savedConfig: Record<string, unknown>
let savedParams: Record<string, unknown>

const { execute } = await import("../src/execute.ts")

beforeEach(() => {
  clearTokenCache()
  operations.length = 0
  saveConfigCalls.length = 0
  contentSaves.length = 0
  editSessions.length = 0
  reads.length = 0
  check = validCheck
  vcResponse = { code: 0, data: [
    { id: "vc-new-id", name: "NEW_VC", type: "INTEGRATION" },
    { id: "vc-old-id", name: "OLD_VC", type: "INTEGRATION" },
    { id: "vc-general-id", name: "GENERAL_VC", type: "GENERAL" },
  ] }
  savedConfig = {
    cronExpress: "0 30 02 * * ? *",
    activeStartTime: "2026-01-15T09:30:00.000Z",
    activeEndTime: "2030-12-31",
    schemaName: "ods",
    etlVcCode: "OLD_VC",
    etlVcId: "vc-old-id",
    retryCount: 3,
    retryIntervalTime: 5,
    retryIntervalTimeUnit: "m",
    rerunProperty: "1",
    selfDependsJob: 1,
    taskPriority: "5",
    scheduleRateType: 1,
    scheduleCreatedType: 1,
    triggerType: 2,
    fileOutputTableDTOS: [{ tableName: "ods.merged" }],
  }
  savedParams = {}
  writeFileSync(
    join(process.env.CLICKZETTA_TEST_HOME!, ".clickzetta", "profiles.toml"),
    "[profiles.test]\npat = 'pat'\nworkspace = 'quick_start'\ninstance = 'tmwmzxzs'\n",
  )
  stubStudioContext({ userId: 777, projectId: 1417759, workspaceName: "quick_start" })

  onStudio("/ide-authority/v1/projectDataSources/list", () => {
    reads.push("datasources")
    return {
      code: 0,
      data: { list: [
        { id: 1555, dsName: "mysql_src", dsType: 5 },
        { id: 1666, dsName: "mysql_extra", dsType: 5 },
        { id: 14000, dsName: "LAKEHOUSE_quick_start", dsType: 1 },
      ] },
    }
  })
  onStudio("/ide-admin/v1/dataFile/getDetail", () => ({
    code: 0,
    data: { taskDetail: { id: TASK_ID, projectId: 1417759, dataFileName: "merge_sync", fileType: 281, ...savedParams } },
  }))
  onStudio("/ide-admin/v1/ai/mcp/listFiles", () => ({ code: 0, data: { list: [] } }))
  onStudio("/ide-admin/v1/dataFile/addAndReturnId", () => {
    operations.push("create")
    return { code: 0, data: TASK_ID }
  })
  onFetch({
    match: (url) => url.includes("/ide-admin/v1/timelyTask/ruleContent/start/edit"),
    respond: (_url, _method, _body, headers) => {
      operations.push("start edit")
      editSessions.push(headers.czclientsessionuid)
      return { code: 0, data: true }
    },
  })
  onFetch({
    match: (url) => url.includes("/ide-admin/v1/timelyTask/pipeline/check/async/result"),
    respond: () => check ? { code: 0, data: check } : { code: 500, message: "Preview service failed" },
  })
  onStudio("/ide-admin/v1/timelyTask/pipeline/check/async", () => {
    operations.push("check rule")
    return { code: 0, data: "uuid-1" }
  })
  onFetch({
    match: (url) => url.includes("/ide-admin/v1/timelyTask/ruleContent/change/tmp"),
    respond: (_url, _method, _body, headers) => {
      operations.push("cache rule")
      editSessions.push(headers.czclientsessionuid)
      return { code: 0, data: true }
    },
  })
  onStudio("/clickzetta-lakeconsole/api/v1/vcluster/list", () => {
    reads.push("clusters")
    return vcResponse
  })
  onStudio("/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail", () => {
    reads.push("schedule")
    return { code: 0, data: savedConfig }
  })
  onFetch({
    match: (url) => url.includes("/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration"),
    respond: (_url, _method, body, headers) => {
      const b = (body ?? {}) as Record<string, unknown>
      if (Number(b.onlySaveContent) === 1) {
        operations.push("save content")
        contentSaves.push({ body: b, session: headers.czclientsessionuid })
      } else {
        operations.push("save schedule")
        saveConfigCalls.push(b)
        if (!b.activeStartTime || !b.activeEndTime) return { code: 400, message: "Missing schedule dates" }
      }
      return { code: 0, data: true }
    },
  })
})

describe("task create-merge-sync", () => {
  test("keeps the existing schedule when updating the VC and saves the snapshot last", async () => {
    const result = await execute(`${command} --task-id ${TASK_ID} --vc NEW_VC`)
    if (result.exitCode !== 0) console.log(result.output)
    expect(result.exitCode).toBe(0)
    expect(saveConfigCalls).toHaveLength(1)
    const saved = saveConfigCalls[0]
    expect(saved.etlVcCode).toBe("NEW_VC")
    expect(saved.etlVcId).toBe("vc-new-id")
    expect(saved.dataFileId).toBe(TASK_ID)
    expect(saved.cronExpress).toBe("0 30 02 * * ? *")
    expect(saved.activeStartTime).toBe("2026-01-15T09:30:00.000Z")
    expect(saved.activeEndTime).toBe("2030-12-31T00:00:00.000Z")
    expect(saved.schemaName).toBe("ods")
    expect(Number(saved.retryCount)).toBe(3)
    expect(String(saved.rerunProperty)).toBe("1")
    expect(Number(saved.selfDependsJob)).toBe(1)
    expect(String(saved.taskPriority)).toBe("5")
    expect(Number(saved.scheduleRateType)).toBe(1)
    expect(String(saved.scheduleCreatedType)).toBe("1")
    expect(Number(saved.triggerType)).toBe(2)
    expect(saved.dataFileOutputListReqs).toEqual([{ tableName: "ods.merged" }])
    expect(operations).toEqual(["check rule", "save schedule", "start edit", "cache rule", "save content"])
  })

  test("uses the cluster name and ID together when creating a task", async () => {
    const result = await execute(`${command} --vc vc-new-id`)

    expect(result.exitCode).toBe(0)
    expect(saveConfigCalls).toHaveLength(1)
    expect(saveConfigCalls[0]).toMatchObject({ etlVcCode: "NEW_VC", etlVcId: "vc-new-id" })
    expect(operations).toEqual(["create", "check rule", "save schedule", "start edit", "cache rule", "save content"])
  })

  test("requires an execution VC before doing work for a new draft", async () => {
    const result = await execute(`${command} --format json`)

    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.output).error.message).toContain("--vc")
    expect(reads).toEqual([])
    expect(operations).toEqual([])
  })

  test.each([
    ["new task", ""],
    ["existing task", `--task-id ${TASK_ID}`],
  ])("rejects an unknown VC before task changes (%s)", async (_label, task) => {
    const result = await execute(`${command} ${task} --vc MISSING --format json`)

    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.output).error.message).toContain("MISSING")
    expect(operations).toEqual([])
  })

  test("stops an existing task update when the VC lookup fails", async () => {
    vcResponse = { code: 500, message: "VC lookup failed" }
    const result = await execute(`${command} --task-id ${TASK_ID} --vc NEW_VC --format json`)

    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.output).error.message).toContain("VC lookup failed")
    expect(operations).toEqual([])
  })

  test("rejects a cluster that cannot run CDC", async () => {
    const result = await execute(`${command} --vc GENERAL_VC --format json`)

    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.output).error.message).toContain("INTEGRATION")
    expect(operations).toEqual([])
  })

  test("rejects a saved cluster that can no longer run CDC", async () => {
    savedConfig = { ...savedConfig, etlVcCode: "GENERAL_VC", etlVcId: "vc-general-id" }
    const result = await execute(`${command} --task-id ${TASK_ID} --format json`)

    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.output).error.message).toContain("INTEGRATION")
    expect(operations).toEqual([])
  })

  test("reuses a valid saved execution cluster without rewriting its schedule", async () => {
    const result = await execute(`${command} --task-id ${TASK_ID}`)

    expect(result.exitCode).toBe(0)
    expect(reads).toContain("clusters")
    expect(operations).toEqual(["check rule", "start edit", "cache rule", "save content"])
  })

  test("requires --vc for a draft without an execution schedule", async () => {
    savedConfig = { dataFileId: TASK_ID }
    const result = await execute(`${command} --task-id ${TASK_ID} --format json`)

    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.output).error.message).toContain("--vc")
    expect(reads).toEqual(["schedule"])
    expect(operations).toEqual([])
  })

  test("configures an existing draft with missing schedule dates", async () => {
    savedConfig = { dataFileId: TASK_ID, activeStartTime: null, activeEndTime: "" }
    const result = await execute(`${command} --task-id ${TASK_ID} --vc NEW_VC`)

    expect(result.exitCode).toBe(0)
    expect(saveConfigCalls[0]).toMatchObject({
      dataFileId: TASK_ID,
      activeStartTime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/),
      activeEndTime: "2099-01-01T00:00:00.000Z",
    })
    expect(operations).toEqual(["check rule", "save schedule", "start edit", "cache rule", "save content"])
  })

  test("keeps all three parameter lists and uses the same edit session for content and snapshot", async () => {
    savedParams = {
      paramValueList: [{ paramKey: "task_param", paramValue: "value", ref: 0 }],
      inputParamValueList: [{ paramKey: "input_param", dependencyId: "901", paramValue: "upstream_param" }],
      outputParamValueList: [{ paramKey: "output_param", paramValue: "result" }],
    }
    const result = await execute(`${command} --task-id ${TASK_ID} --vc NEW_VC`)

    expect(result.exitCode).toBe(0)
    expect(contentSaves[0]?.body).toMatchObject(savedParams)
    expect(contentSaves[0]?.session).toBeTruthy()
    expect(editSessions).toEqual([contentSaves[0]?.session, contentSaves[0]?.session])
    expect(operations).toEqual(["check rule", "save schedule", "start edit", "cache rule", "save content"])
  })

  test("validates a preview covering both datasources and counts source objects", async () => {
    check = {
      ...validCheck,
      tableListStr: '{0:{1555:[{"name":"t1","namespace":"db1"}]},1:{1666:[{"name":"t2","namespace":"db2"}]}}',
      previewObjectVos: [primaryTable, extraTable],
    }
    const result = await execute(`${command} --extra-source 1666:db2:t2 --vc NEW_VC --format json`)

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.output).data.matched_source_tables).toBe(2)
    expect(JSON.parse(String(contentSaves[0]?.body.dataFileContent)).pipelineRule[0].tc).toBe(2)
    expect(operations).toEqual(["create", "check rule", "save schedule", "start edit", "cache rule", "save content"])
  })

  test.each([
    ["missing table", "--tables t1,t2", [primaryTable], "mysql_src:db1.t2"],
    ["missing extra datasource", "--extra-source 1666:db2:t2", [primaryTable], "mysql_extra:db2.t2"],
    ["wrong datasource", "--extra-source 1666:db2:t2", [primaryTable, { ...extraTable, sourceDatasourceId: 1555 }], "mysql_extra:db2.t2"],
    ["wrong database", "--extra-source 1666:db2:t2", [primaryTable, { ...extraTable, namespace: "wrong_db" }], "mysql_extra:db2.t2"],
  ] as const)("rejects a partial preview before schedule or content writes (%s)", async (_name, args, preview, missing) => {
    check = { ...validCheck, previewObjectVos: [...preview] }
    const result = await execute(`${command} ${args} --vc NEW_VC --format json`)

    expect(result.exitCode).toBe(2)
    expect(JSON.parse(result.output).error.message).toContain(missing)
    expect(JSON.parse(result.output).error.message).toContain(`--task-id ${TASK_ID}`)
    expect(operations).toEqual(["create", "check rule"])
  })

  test.each(["json", "text"])("puts recovery in the rendered backend error message in %s output", async (format) => {
    check = null
    const result = await execute(`${command} --vc NEW_VC --format ${format}`)

    expect(result.exitCode).toBe(1)
    const message = format === "json" ? JSON.parse(result.output).error.message : result.output
    expect(message).toContain("Preview service failed")
    expect(message).toContain(`--task-id ${TASK_ID}`)
    expect(operations).toEqual(["create", "check rule"])
  })

  test.each(["json", "text"])("reports draft recovery after rule rejection in %s output", async (format) => {
    check = rejectedCheck
    const result = await execute(`${command} --vc NEW_VC --format ${format}`)

    expect(result.exitCode).toBe(2)
    expect(result.output).toContain("MERGE_RULE_INVALID")
    expect(result.output).toContain(`--task-id ${TASK_ID}`)
    if (format === "json") expect(JSON.parse(result.output)).toMatchObject({ task_id: TASK_ID, check: rejectedCheck })
    expect(operations).toEqual(["create", "check rule"])
  })
})
