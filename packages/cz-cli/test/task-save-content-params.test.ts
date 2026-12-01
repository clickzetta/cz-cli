import { beforeEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { onFetch, onStudio, requireTestHome, stubStudioContext } from "./support/cz-fixtures.js"
import { execute } from "../src/execute.ts"

const saved: Record<string, unknown>[] = []
const requests: string[] = []
const parameters = [
  { encrypt: true, id: "1001", ignore: false, paramKey: "secret_ref", paramType: "manual", ref: 3, extraMetadata: "preserve" },
  { encrypt: false, id: "1002", ignore: true, paramKey: "month", paramType: "manual", paramValue: "$[yyyyMM, -1mon]", ref: 0, extraMetadata: { preserve: true } },
  { encrypt: false, id: "1003", ignore: false, paramKey: "toString", paramType: "manual", paramValue: "keep", ref: 0 },
  { encrypt: false, id: "1004", ignore: false, paramKey: "bizdate", paramType: "system", paramValue: "bizdate", ref: 0 },
]
const schedule = { cronExpression: "0 0 1 * * ? *", retryCount: 3 }
const draft: { data: unknown; code: number } = { data: {}, code: 0 }

beforeEach(() => {
  saved.length = 0
  requests.length = 0
  onFetch({
    match(url) {
      requests.push(new URL(url).pathname)
      return false
    },
    respond: () => undefined,
  })
  draft.code = 0
  draft.data = { fileType: 6, paramValueList: structuredClone(parameters), scheduleConfig: schedule }
  writeFileSync(join(requireTestHome(), ".clickzetta", "profiles.toml"), "[profiles.test]\npat = 'test-pat'\nworkspace = 'ws'\ninstance = 'inst'\n")
  stubStudioContext({ userId: 7, projectId: 9, workspaceName: "ws" })
  onStudio("/ide-admin/v1/dataFile/getDetail", () => ({ code: draft.code, data: draft.data }))
  onStudio("/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration", (body) => {
    const request = body as Record<string, unknown>
    saved.push(request)
    const prev = draft.data as Record<string, unknown> | null | undefined
    draft.data = {
      fileType: prev?.fileType ?? 6,
      ...(prev?.fileContent !== undefined && { fileContent: request.dataFileContent ?? prev.fileContent }),
      paramValueList: request.paramValueList ?? null,
      scheduleConfig: schedule,
    }
    return { code: 0, data: { message: "Draft saved" } }
  })
})

describe("task save-content parameter preservation", () => {
  test("preserves encrypted references without values, expressions, IDs and schedule on code-only save", async () => {
    const result = await execute("task save-content 123", ["--content", "SELECT 1"])
    expect(result.exitCode).toBe(0)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.paramValueList).toEqual(parameters)
    expect(saved[0]?.dataFileContent).toBe("SELECT 1")
    expect(saved[0]?.onlySaveContent).toBe(1)
    expect(saved[0]).not.toHaveProperty("scheduleConfig")
    expect(draft.data).toEqual({ fileType: 6, paramValueList: parameters, scheduleConfig: schedule })
    expect(parameters[0]).not.toHaveProperty("paramValue")
  })

  test("reads nested taskDetail and supports UTF-8 script files", async () => {
    draft.data = { taskDetail: { fileType: 6, paramValueList: parameters } }
    const file = join(requireTestHome(), "script.py")
    writeFileSync(file, "# café comment\n")
    expect((await execute("task save-content 123", ["-f", file])).exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual(parameters)
    expect(saved[0]?.dataFileContent).toBe("# café comment\n")
  })

  test("reads top-level parameters alongside nested task detail", async () => {
    draft.data = { taskDetail: { file_type: "6" }, paramValueList: parameters }
    expect((await execute("task save-content 123", ["--content", "SELECT 1"])).exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual(parameters)
  })

  test("merges ordinary overrides by name and preserves all existing metadata", async () => {
    const result = await execute("task save-content 123", ["--content", "# changed", "--params", '{"month":"$[yyyyMM]","owner":"test"}'])
    expect(result.exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual([
      parameters[0],
      { ...parameters[1], paramValue: "$[yyyyMM]", paramType: "system" },
      parameters[2],
      parameters[3],
      expect.objectContaining({ paramKey: "owner", paramValue: "test", encrypt: false, ref: 0 }),
    ])
  })

  test("empty overrides preserve rather than clear", async () => {
    expect((await execute("task save-content 123", ["--content", "# changed", "--params", "{}"])).exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual(parameters)
  })

  test("only explicitly clears runtime params", async () => {
    expect((await execute("task save-content 123", ["--content", "# changed", "--clear-params"])).exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual([])
  })

  test.each([[undefined], [null], [[]]])("sends an empty list for tasks without parameters: %j", async (params) => {
    draft.data = { fileType: 6, paramValueList: params }
    expect((await execute("task save-content 123", ["--content", "# changed"])).exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual([])
  })

  test("does not save when the draft read fails", async () => {
    draft.code = 500
    expect((await execute("task save-content 123", ["--content", "# changed"])).exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
  })

  test("rejects conflicting clear and override options", async () => {
    expect((await execute("task save-content 123", ["--content", "# changed", "--clear-params", "--params", "{}"])).exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
  })

  test("refuses encrypted overrides without leaking the supplied value", async () => {
    const result = await execute("task save-content 123", ["--debug", "--content", "# changed", "--params", '{"secret_ref":"test-sensitive-value"}'])
    expect(result.exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
    expect(result.output).not.toContain("test-sensitive-value")
  })

  test("refuses non-encrypted references too", async () => {
    draft.data = { fileType: 6, paramValueList: [{ ...parameters[0], encrypt: false }] }
    expect((await execute("task save-content 123", ["--content", "# changed", "--params", '{"secret_ref":"test"}'])).exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
  })

  test.each([null, {}, { taskDetail: [] }, { fileType: 6, paramValueList: "invalid" }, { fileType: 6, paramValueList: [null] }, { fileType: 6, paramValueList: [{}] }])("does not save an unreadable detail: %j", async (data) => {
    draft.data = data
    const result = await execute("task save-content 123", ["--content", "# changed"])
    expect(result.exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
  })

  test.each(["", "[]", '{"secret":"test-sensitive-value","bad":null}'])("rejects invalid override input without saving: %s", async (params) => {
    const result = await execute("task save-content 123", ["--content", "# changed", "--params", params])
    expect(result.exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
    expect(result.output).not.toContain("test-sensitive-value")
  })

  test("sets explicit paramType on $[yyyyMMdd, -2d] via --params object and --param-type in save-content", async () => {
    draft.data = {
      fileType: 6,
      fileContent: "SELECT '${bizdate}'",
      paramValueList: [
        { encrypt: false, id: "2001", ignore: false, paramKey: "bizdate", paramType: "system", paramValue: "$[yyyyMMdd, -2d]", ref: 0 },
      ],
      scheduleConfig: schedule,
    }

    const r1 = await execute("task save-content 123", ["--content", "SELECT '${bizdate}'", "--params", '{"bizdate":{"paramType":"manual"}}'])
    expect(r1.exitCode).toBe(0)
    expect(saved[0]?.paramValueList).toEqual([
      { encrypt: false, id: "2001", ignore: false, paramKey: "bizdate", paramType: "manual", paramValue: "$[yyyyMMdd, -2d]", ref: 0 },
    ])

    const r2 = await execute("task save-content 123", ["--content", "SELECT '${bizdate}'", "--params", '{"bizdate":"$[yyyyMMdd, -2d]"}', "--param-type", "bizdate=system"])
    expect(r2.exitCode).toBe(0)
    expect(saved[1]?.paramValueList).toEqual([
      { encrypt: false, id: "2001", ignore: false, paramKey: "bizdate", paramType: "system", paramValue: "$[yyyyMMdd, -2d]", ref: 0 },
    ])

    const r3 = await execute("task save-content 123", ["--content", "SELECT '${bizdate}'", "--param-type", "bizdate=manual"])
    expect(r3.exitCode).toBe(0)
    expect(saved[2]?.paramValueList).toEqual([
      { encrypt: false, id: "2001", ignore: false, paramKey: "bizdate", paramType: "manual", paramValue: "$[yyyyMMdd, -2d]", ref: 0 },
    ])
  })

  test("rejects --param-type for unknown or protected params and conflicting clear-params", async () => {
    expect((await execute("task save-content 123", ["--content", "SELECT 1", "--clear-params", "--param-type", "bizdate=manual"])).exitCode).not.toBe(0)
    expect((await execute("task save-content 123", ["--content", "SELECT 1", "--param-type", "bizdate=bogus"])).exitCode).not.toBe(0)
    expect((await execute("task save-content 123", ["--content", "SELECT 1", "--param-type", "missing=manual"])).exitCode).not.toBe(0)
    expect((await execute("task save-content 123", ["--content", "SELECT 1", "--param-type", "secret_ref=manual"])).exitCode).not.toBe(0)
    expect(saved).toHaveLength(0)
  })

  test("save-config --param-type flips system to manual while preserving $[yyyyMMdd, -2d]", async () => {
    draft.data = {
      fileType: 4,
      fileContent: "SELECT '${bizdate}'",
      paramValueList: [
        { encrypt: false, id: "3001", ignore: false, paramKey: "bizdate", paramType: "system", paramValue: "$[yyyyMMdd, -2d]", ref: 0 },
      ],
      scheduleConfig: schedule,
    }
    onStudio("/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail", () => ({
      code: 0,
      data: { schemaName: "public", etlVcCode: "DEFAULT", etlVcId: "1" },
    }))
    onStudio("/clickzetta-lakeconsole/api/v1/vcluster/list", () => ({
      code: 0,
      data: [{ id: "1", name: "DEFAULT", type: "GENERAL" }],
    }))

    const r1 = await execute("task save-config 123", ["--param-type", "bizdate=manual"])
    expect(r1.exitCode, r1.output).toBe(0)
    expect(saved).toHaveLength(2)
    expect(saved[0]).toMatchObject({
      onlySaveContent: 0,
      paramValueList: [{ encrypt: false, id: "3001", ignore: false, paramKey: "bizdate", paramType: "manual", paramValue: "$[yyyyMMdd, -2d]", ref: 0 }],
    })
    expect(saved[1]).toMatchObject({
      onlySaveContent: 1,
      dataFileContent: "SELECT '${bizdate}'",
      paramValueList: [{ encrypt: false, id: "3001", ignore: false, paramKey: "bizdate", paramType: "manual", paramValue: "$[yyyyMMdd, -2d]", ref: 0 }],
    })

    const r2 = await execute("task save-config 123", ["--param", "bizdate=$[yyyyMMdd, -1d]", "--param-type", "bizdate=manual"])
    expect(r2.exitCode, r2.output).toBe(0)
    expect(saved[3]).toMatchObject({
      onlySaveContent: 1,
      paramValueList: [{ encrypt: false, id: "3001", ignore: false, paramKey: "bizdate", paramType: "manual", paramValue: "$[yyyyMMdd, -1d]", ref: 0 }],
    })
  })

  test("create-setup and flow node-save honor explicit --param-type on $[...] expressions", async () => {
    onStudio("/ide-admin/v1/ai/mcp/listFiles", () => ({ code: 0, data: { list: [] } }))
    onStudio("/ide-admin/v1/dataFile/addAndReturnId", () => ({ code: 0, data: 456 }))

    const rCreate = await execute("task create-setup my_task", [
      "--folder", "10", "--type", "SQL", "--content", "SELECT '${bizdate}'",
      "--params", '{"bizdate":{"paramValue":"$[yyyyMMdd, -2d]","paramType":"manual"}}',
    ])
    expect(rCreate.exitCode, rCreate.output).toBe(0)
    expect(saved[0]).toMatchObject({
      dataFileId: 456,
      paramValueList: [expect.objectContaining({ paramKey: "bizdate", paramValue: "$[yyyyMMdd, -2d]", paramType: "manual" })],
    })

    draft.data = { fileType: 4, fileContent: "SELECT '${bizdate}'", paramValueList: [] }
    const rNode = await execute("task flow node-save 123", [
      "--node-id", "789", "--param", "bizdate=$[yyyyMMdd, -2d]", "--param-type", "bizdate=manual",
    ])
    expect(rNode.exitCode, rNode.output).toBe(0)
    expect(saved[1]).toMatchObject({
      dataFileId: 123,
      nodeId: 789,
      collectType: 2,
      paramValueList: [expect.objectContaining({ paramKey: "bizdate", paramValue: "$[yyyyMMdd, -2d]", paramType: "manual" })],
    })

    const rDotted = await execute("task save-config 123", ["--param-type.bizdate=manual"])
    expect(rDotted.exitCode).toBe(2)
    expect(rDotted.output).not.toContain("bizdate")
  })
})

describe("--param-type occurrence validation", () => {
  const content = "SELECT 1"
  const values = { month: "$[yyyyMM, -1mon]", bizdate: "$[yyyyMMdd, -2d]" }
  const paramArgs = ["--param", `month=${values.month}`, "--param", `bizdate=${values.bizdate}`]
  const targetName = "synthetic-task"
  const createRequests: unknown[] = []
  const runRequests: unknown[] = []

  beforeEach(() => {
    createRequests.length = 0
    runRequests.length = 0
    draft.data = { fileType: 4, fileContent: content, paramValueList: parameters }
    onStudio("/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail", () => ({
      code: 0,
      data: { schemaName: "public", etlVcCode: "DEFAULT", etlVcId: "1" },
    }))
    onStudio("/clickzetta-lakeconsole/api/v1/vcluster/list", () => ({
      code: 0,
      data: [{ id: "1", name: "DEFAULT", type: "GENERAL" }],
    }))
    onStudio("/ide-admin/v1/ai/mcp/listFiles", () => ({ code: 0, data: { list: [] } }))
    onStudio("/ide-admin/v1/dataFile/addAndReturnId", (body) => {
      createRequests.push(body)
      return { code: 0, data: 456 }
    })
    onStudio("/ide-admin/v1/adhoc/execute", (body) => {
      runRequests.push(body)
      return { code: 0, data: { scheduleInstanceId: 456 } }
    })
    onStudio("/ide-admin/v1/taskInst/getDetail", () => ({ code: 0, data: { instanceStatus: 1 } }))
  })

  for (const entry of [
    { command: "save-content", target: "123", options: ["--content", content, "--params", JSON.stringify(values)], writes: 1 },
    { command: "create-setup", target: targetName, options: ["--folder", "10", "--type", "SQL", "--content", content, "--params", JSON.stringify(values)], writes: 1 },
    { command: "save-config", target: "123", options: paramArgs, writes: 2 },
    { command: "execute", target: "123", options: ["--vc", "DEFAULT", "--save-params", "--poll-interval", "0", ...paramArgs], writes: 1 },
    { command: "flow node-save", target: "123", options: ["--node-id", "789", "--content", content, ...paramArgs], writes: 1 },
  ]) {
    test.each([
      { label: "equals before target", before: ["--param-type=month=manual"], after: [], repeated: false },
      { label: "space before target", before: ["--param-type", "month=manual"], after: [], repeated: false },
      { label: "equals after target", before: [], after: ["--param-type=month=manual"], repeated: false },
      { label: "space after target", before: [], after: ["--param-type", "month=manual"], repeated: false },
      { label: "distinct repeated keys", before: ["--param-type", "month=manual"], after: ["--param-type=bizdate=auto"], repeated: true },
    ])(`task ${entry.command} accepts $label`, async (input) => {
      const result = await execute(`task ${entry.command}`, [
        ...input.before, entry.target, ...input.after, ...entry.options, "--format", "json",
      ])
      expect(result.exitCode, result.output).toBe(0)
      expect(saved).toHaveLength(entry.writes)
      const create = entry.command === "create-setup"
      const node = entry.command === "flow node-save"
      if (create) {
        expect(createRequests).toEqual([expect.objectContaining({ dataFileName: targetName, dataFolderId: 10 })])
      }
      if (entry.command === "execute") {
        expect(runRequests).toEqual([expect.objectContaining({ dataFileId: 123, params: { ...values, toString: "keep" } })])
      }
      const month = { paramKey: "month", paramValue: values.month, paramType: "manual" }
      const bizdate = { paramKey: "bizdate", paramValue: values.bizdate, paramType: input.repeated ? "auto" : "system" }
      const expected = create || node
        ? [month, bizdate].map((param) => expect.objectContaining({
          ...param, id: expect.any(String), encrypt: false, ignore: false, ref: 0,
        }))
        : [parameters[0], { ...parameters[1], ...month }, parameters[2], { ...parameters[3], ...bizdate }]
      for (const request of saved) {
        expect(request).toMatchObject({
          dataFileId: create ? 456 : 123,
          ...(node && { nodeId: 789, collectType: 2 }),
          paramValueList: expected,
        })
      }
      expect(saved.at(-1)?.dataFileContent).toBe(content)
    })

    test.each([
      { label: "bare", args: ["--param-type"], code: "USAGE_ERROR" },
      { label: "bare after valid", args: ["--param-type=month=manual", "--param-type"], code: "USAGE_ERROR" },
      { label: "empty equals", args: ["--param-type="], code: "INVALID_ARGUMENTS" },
      { label: "empty token", args: ["--param-type", ""], code: "INVALID_ARGUMENTS" },
      { label: "whitespace", args: ["--param-type", " \t "], code: "INVALID_ARGUMENTS" },
      { label: "valid after empty", args: ["--param-type=", "--param-type", "month=manual"], code: "INVALID_ARGUMENTS" },
    ])(`task ${entry.command} rejects $label without HTTP`, async (input) => {
      const result = await execute(`task ${entry.command}`, [
        entry.target, ...entry.options, ...input.args, "--format", "json",
      ])
      expect(requests).toEqual([])
      expect(result.exitCode).not.toBe(0)
      if (input.code === "USAGE_ERROR") expect(result.exitCode).toBe(2)
      expect(JSON.parse(result.output).error).toMatchObject({
        code: input.code,
        message: expect.stringContaining("--param-type"),
      })
    })
  }
})
