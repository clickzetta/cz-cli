import { beforeEach, describe, expect, test } from "bun:test"
import { onFetch, onStudio, stubStudioContext } from "./support/cz-fixtures.js"
import { clearTokenCache } from "@clickzetta/sdk"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const TASK_ID = 13536001
const command = "task create-merge-sync merge_sync --folder 1001 --source 1555 --source-db db1 " +
  "--tables t1 --target 14000 --target-schema public --target-table merged"
const operations: string[] = []
const saveConfigCalls: Array<Record<string, unknown>> = []
const validCheck = { finish: true, valid: true, tableListStr: '{0:{1555:[{"name":"t1"}]}}', tableSchemaStr: "[]" }
const rejectedCheck = { finish: true, valid: false }
let check: typeof validCheck | typeof rejectedCheck
let vcResponse: { code: number; data?: { id: string; name: string; type: string }[]; message?: string }

const { execute } = await import("../src/execute.ts")

beforeEach(() => {
  clearTokenCache()
  operations.length = 0
  saveConfigCalls.length = 0
  check = validCheck
  vcResponse = { code: 0, data: [{ id: "vc-new-id", name: "NEW_VC", type: "GENERAL" }] }
  writeFileSync(
    join(process.env.CLICKZETTA_TEST_HOME!, ".clickzetta", "profiles.toml"),
    "[profiles.test]\npat = 'pat'\nworkspace = 'quick_start'\ninstance = 'tmwmzxzs'\n",
  )
  stubStudioContext({ userId: 777, projectId: 1417759, workspaceName: "quick_start" })

  onStudio("/ide-authority/v1/projectDataSources/list", () => ({
    code: 0,
    data: { list: [
      { id: 1555, dsName: "mysql_src", dsType: 5 },
      { id: 14000, dsName: "LAKEHOUSE_quick_start", dsType: 1 },
    ] },
  }))
  onStudio("/ide-admin/v1/dataFile/getDetail", () => ({
    code: 0,
    data: { id: TASK_ID, projectId: 1417759, dataFileName: "merge_sync", fileType: 281 },
  }))
  onStudio("/ide-admin/v1/ai/mcp/listFiles", () => ({ code: 0, data: { list: [] } }))
  onStudio("/ide-admin/v1/dataFile/addAndReturnId", () => {
    operations.push("create")
    return { code: 0, data: TASK_ID }
  })
  onStudio("/ide-admin/v1/timelyTask/ruleContent/start/edit", () => {
    operations.push("start edit")
    return { code: 0, data: true }
  })
  onFetch({
    match: (url) => url.includes("/ide-admin/v1/timelyTask/pipeline/check/async/result"),
    respond: () => ({ code: 0, data: check }),
  })
  onStudio("/ide-admin/v1/timelyTask/pipeline/check/async", () => {
    operations.push("check rule")
    return { code: 0, data: "uuid-1" }
  })
  onStudio("/ide-admin/v1/timelyTask/ruleContent/change/tmp", () => {
    operations.push("cache rule")
    return { code: 0, data: true }
  })
  onStudio("/clickzetta-lakeconsole/api/v1/vcluster/list", () => vcResponse)
  // Existing config with non-default values that must survive the VC change.
  onStudio("/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail", () => ({
    code: 0,
    data: {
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
    },
  }))
  onFetch({
    match: (url) => url.includes("/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration"),
    respond: (_url, _method, body) => {
      const b = (body ?? {}) as Record<string, unknown>
      if (Number(b.onlySaveContent) === 1) {
        operations.push("save content")
      } else {
        operations.push("save schedule")
        saveConfigCalls.push(b)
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

  test("leaves the schedule alone when no execution VC is requested", async () => {
    vcResponse = { code: 500, message: "VC lookup failed" }
    const result = await execute(`${command} --task-id ${TASK_ID}`)

    expect(result.exitCode).toBe(0)
    expect(operations).toEqual(["check rule", "start edit", "cache rule", "save content"])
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
