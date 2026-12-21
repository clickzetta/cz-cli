import { beforeEach, describe, expect, test } from "bun:test"
import { onStudio, onFetch, stubStudioContext } from "./support/cz-fixtures.js"
import { clearTokenCache } from "@clickzetta/sdk"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const saveCalls: Array<Record<string, unknown>> = []
let detailOwnerFields: Record<string, unknown> = {}
let configOwnerFields: Record<string, unknown> = {}

const { execute } = await import("../src/execute.ts")

beforeEach(() => {
  clearTokenCache()
  saveCalls.length = 0
  detailOwnerFields = {}
  configOwnerFields = {}
  writeFileSync(
    join(process.env.CLICKZETTA_TEST_HOME!, ".clickzetta", "profiles.toml"),
    "[profiles.test]\npat = 'pat'\nworkspace = 'ws'\ninstance = 'inst'\n",
  )
  stubStudioContext({ userId: 20042, projectId: 9, workspaceId: "wid-1" as unknown as number, workspaceName: "ws" })

  onFetch({
    match: (url) => url.includes("/ide-admin/v1/ai/mcp/listFiles"),
    respond: (_url, _method, body) => {
      const b = (body ?? {}) as Record<string, unknown>
      const name = String(b.fileName ?? "")
      if (name === "select_3") return { code: 0, data: { list: [{ dataFileName: name, id: 13533003 }] } }
      if (name === "merge_task") return { code: 0, data: { list: [{ dataFileName: name, id: 13535004 }] } }
      return { code: 0, data: { list: [] } }
    },
  })

  onStudio("/ide-admin/v1/dataFile/getDetail", (body) => {
    const id = Number((body as Record<string, unknown>).id)
    if (id === 13533003) {
      return {
        code: 0,
        data: { id, projectId: 9, dataFileName: "select_3", fileType: 19 },
      }
    }
    return {
      code: 0,
      data: {
        id,
        projectId: 9,
        dataFileName: id === 13535004 ? "merge_task" : "sql_task",
        fileType: id === 13535004 ? 20 : 4,
        fileContent: "select 1;",
        ...detailOwnerFields,
      },
    }
  })

  onStudio("/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail", () => ({
    code: 0,
    data: {
      scheduleCreatedType: "1",
      cronExpress: "0 00 00 * * ? *",
      activeStartTime: "2026-01-01T00:00:00.000Z",
      activeEndTime: "2099-01-01T00:00:00.000Z",
      schemaName: "public",
      etlVcCode: "DEFAULT",
      retryCount: 1,
      retryIntervalTime: 1,
      retryIntervalTimeUnit: "m",
      rerunProperty: 3,
      selfDependsJob: 0,
      executeTimeout: 0,
      executeTimeoutUnit: "m",
      dataFileDependencyDTOS: [],
      fileOutputTableDTOS: [],
      configProperties: "{}",
      ...configOwnerFields,
    },
  }))

  onStudio("/clickzetta-lakeconsole/api/v1/vcluster/list", () => ({
    code: 0,
    data: [{ id: "vc-default-id", name: "DEFAULT", type: "GENERAL" }],
  }))

  onStudio("/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration", (body) => {
    const payload = body as Record<string, unknown>
    if (payload.onlySaveContent === 0) saveCalls.push(payload)
    return { code: 0, data: { ok: true } }
  })
})

describe("ownerCnName handling on schedule saves", () => {
  const cases = [
    ["save-config", "task save-config 123 --retry-count 2"],
    ["save-cron", 'task save-cron 123 --cron "0 30 2 * * ? *"'],
    ["save-merge", "task save-merge merge_task --dependency select_3 --status SUCCESS"],
  ] as const

  for (const [name, cmd] of cases) {
    test(`${name} omits ownerCnName instead of falling back to userId`, async () => {
      const result = await execute(cmd)
      expect(result.exitCode).toBe(0)
      expect(saveCalls).toHaveLength(1)
      expect("ownerCnName" in saveCalls[0]!).toBe(false)
      expect(saveCalls[0]?.ownerEnName).toBe("20042")
    })

    test(`${name} omits blank ownerCnName instead of sending empty or userId`, async () => {
      detailOwnerFields = { ownerCnName: "   " }
      const result = await execute(cmd)
      expect(result.exitCode).toBe(0)
      expect(saveCalls).toHaveLength(1)
      expect("ownerCnName" in saveCalls[0]!).toBe(false)
    })

    test(`${name} falls back to saved config ownerCnName when detail omits it`, async () => {
      configOwnerFields = { ownerCnName: "config-owner", ownerEnName: "20042" }
      const result = await execute(cmd)
      expect(result.exitCode).toBe(0)
      expect(saveCalls).toHaveLength(1)
      expect(saveCalls[0]?.ownerCnName).toBe("config-owner")
      expect(saveCalls[0]?.ownerEnName).toBe("20042")
    })

    test(`${name} preserves detail ownerCnName when present`, async () => {
      detailOwnerFields = { ownerCnName: "detail-owner", ownerEnName: "20042" }
      configOwnerFields = { ownerCnName: "config-owner", ownerEnName: "999" }
      const result = await execute(cmd)
      expect(result.exitCode).toBe(0)
      expect(saveCalls).toHaveLength(1)
      expect(saveCalls[0]?.ownerCnName).toBe("detail-owner")
      expect(saveCalls[0]?.ownerEnName).toBe("20042")
    })
  }
})
