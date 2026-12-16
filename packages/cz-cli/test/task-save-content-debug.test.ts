import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "cz-task-save-content-debug-"))
const detailPath = "/ide-admin/v1/dataFile/getDetail"
const configPath = "/ide-admin/v1/dataFileConfiguration/getFileConfigurationDetail"
const savePath = "/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration"
const executePath = "/ide-admin/v1/adhoc/execute"
const runDetailPath = "/ide-admin/v1/taskInst/getDetail"
const storedValue = "synthetic-stored-param-value"
const savedScript = "# original saved script\n"
const parameters = [
  { id: "1001", paramKey: "secret_ref", encrypt: true, ref: 3, extraMetadata: "synthetic-ref-metadata" },
  { id: "1002", paramKey: "bizdate", paramType: "system", paramValue: "bizdate" },
  { id: "1003", paramKey: "example", paramType: "manual", paramValue: storedValue },
]
const saves: unknown[] = []
const requests: string[] = []
const createPath = "/ide-admin/v1/dataFile/addAndReturnId"
const deletePath = "/ide-admin/v1/dataFile/deleteFile"
const responses = new Map<string, () => Response>([
  ["/clickzetta-portal/user/loginSingle", () => ok({ token: "test-token", instanceId: 11, userId: 7, expireTime: 3_600_000 })],
  ["/clickzetta-portal/user/getCurrentUser", () => ok({ id: 7, accountId: 5, name: "test-user" })],
  ["/clickzetta-portal/service/serviceInstanceList", () => ok([{ id: 11, name: "inst", serviceId: 1 }])],
  ["/ide-authority/v1/workspace/listUserWorkspaces", () => ok([{ workspaceId: 8, workspaceName: "ws", projectId: 9 }])],
  ["/ide-admin/v1/ai/mcp/listFiles", () => ok({ list: [] })],
  [createPath, () => ok(123)],
  [deletePath, () => ok(null)],
  [detailPath, () => ok({ id: 123, fileType: 4, fileContent: savedScript, paramValueList: parameters, scheduleConfig: { retryCount: 3 } })],
  [configPath, () => ok({ etlVcId: 3 })],
  [savePath, () => ok({ message: "Draft saved" })],
  [executePath, () => ok({ scheduleInstanceId: 456 })],
  [runDetailPath, () => ok({ instanceStatus: 1 })],
])

function ok(data: unknown) {
  return Response.json({ code: 0, data })
}

await Bun.write(join(home, ".clickzetta", "profiles.toml"), `
[profiles.test]
service = "http://studio.test"
protocol = "http"
instance = "inst"
workspace = "ws"
pat = "test-pat"
`)

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

async function runTask(args: string[], debug = true, telemetry = false, responseOverrides: Record<string, Response | Response[]> = {}) {
  requests.length = 0
  saves.length = 0
  const requestFile = join(home, "requests.jsonl")
  await Bun.write(requestFile, "")
  const fixtures = Object.fromEntries(
    await Promise.all(Array.from(responses, async ([path, respond]) => {
      const response = respond()
      return [path, { status: response.status, body: await response.text() }]
    })),
  )
  for (const [path, response] of Object.entries(responseOverrides)) {
    fixtures[path] = Array.isArray(response)
      ? await Promise.all(response.map(async (item) => ({ status: item.status, body: await item.text() })))
      : { status: response.status, body: await response.text() }
  }
  await Bun.write(join(home, "responses.json"), JSON.stringify(fixtures))
  const child = Bun.spawn([
    process.execPath, "--preload", "./test/fixtures/studio-cli-transport.ts", "src/main.ts", ...(debug ? ["--debug"] : []), "task", ...args, "--profile", "test", "--format", "json",
  ], {
    cwd: join(import.meta.dir, ".."),
    env: {
      HOME: home,
      CLICKZETTA_TEST_HOME: home,
      CLICKZETTA_DISABLE_AUTOUPDATE: "1",
      ...(telemetry && { CLICKZETTA_TEST_TELEMETRY: "1" }),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const commandLogs: string[] = []
  const adhoc: unknown[] = []
  for (const line of (await Bun.file(requestFile).text()).trim().split("\n").filter(Boolean)) {
    const request = JSON.parse(line)
    requests.push(request.path)
    if (request.path === savePath) saves.push(JSON.parse(request.body))
    if (request.path === executePath) adhoc.push(JSON.parse(request.body))
    if (request.path === "/v1/logs") commandLogs.push(request.body)
  }
  return { stdout, stderr, code, commandLogs, adhoc }
}

test.each([false, true])("task execute reports both outcomes and preserves parameters (save failure=%s)", async (saveFails) => {
  const scriptPath = String.raw`C:\Users\synthetic\job.py`
  const label = `synthetic "double" and 'single' quotes`
  const respond = responses.get(savePath)!
  if (saveFails) responses.set(savePath, () => Response.json({ code: 4001, message: label }))
  try {
    const result = await runTask([
      "execute", "123", "--content", "SELECT 1", "--vc", "test-vc",
      "--param", `script_path=${scriptPath}`, `example=${label}`, "--save-params",
    ], true, true)
    expect(result.adhoc).toEqual([expect.objectContaining({
      params: { example: label, script_path: scriptPath },
    })])
    expect(saves).toEqual([expect.objectContaining({
      dataFileId: 123,
      onlySaveContent: 1,
      dataFileContent: savedScript,
      paramValueList: [
        parameters[0],
        parameters[1],
        { ...parameters[2], paramValue: label },
        expect.objectContaining({ paramKey: "script_path", paramValue: scriptPath, paramType: "manual" }),
      ],
    })])
    expect(result.code === 0).toBe(!saveFails)
    const output = JSON.parse(result.stdout)
    expect(output.data).toEqual({
      task_id: 123, run_id: 456, submission_status: "submitted", execution_status: "SUCCESS", params_saved: !saveFails,
    })
    if (saveFails) expect(output.error.code).toBe("SAVE_PARAMS_FAILED")
    expect(result.commandLogs).toHaveLength(1)
    const record = JSON.parse(result.commandLogs[0]).resourceLogs[0].scopeLogs[0].logRecords[0]
    expect(record.attributes).toEqual(expect.arrayContaining([
      { key: "cz_cli.command.arg.param", value: { stringValue: "<redacted>" } },
      { key: "cz_cli.command.arg.vc", value: { stringValue: "test-vc" } },
    ]))
    for (const value of [storedValue, "synthetic-ref-metadata", "script_path", "job.py", "single' quotes", "secret_ref"]) {
      expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(value)
    }
  } finally {
    responses.set(savePath, respond)
  }
})

test.each([undefined, 4])("task execute waits for success after an end timestamp with status %s and saves into the refreshed draft", async (instanceStatus) => {
  const latestScript = "# café\r\n" + String.raw`print("C:\draft\script.py")` + "\r\n"
  const latestParams = [
    { ...parameters[0], id: "2001", ref: 8, extraMetadata: "updated-ref-metadata" },
    { ...parameters[1], paramValue: "$[yyyyMMdd,-1d]" },
    { ...parameters[2], id: "2003" },
    { id: "2004", paramKey: "new_entry", paramValue: "latest-unrelated-value", ignore: false },
  ]
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc",
    "--param", "example=override", "--save-params", "--poll-interval", "0",
  ], true, true, {
    [detailPath]: [
      responses.get(detailPath)!(),
      ok({ taskDetail: { fileContent: latestScript, paramValueList: latestParams } }),
    ],
    [runDetailPath]: [ok({ instanceStatus, executeEndTime: "2026-11-27T00:00:00Z" }), ok({ instanceStatus: 1 })],
  })
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).data).toEqual({ task_id: 123, run_id: 456, submission_status: "submitted", execution_status: "SUCCESS", params_saved: true })
  expect(result.adhoc).toEqual([expect.objectContaining({ dataFileContent: "SELECT 1" })])
  expect(requests.filter((path) => [detailPath, executePath, runDetailPath, savePath].includes(path)))
    .toEqual([detailPath, executePath, runDetailPath, runDetailPath, detailPath, savePath])
  expect(saves).toEqual([expect.objectContaining({
    dataFileContent: latestScript,
    replace_escaped_chars: false,
    paramValueList: [latestParams[0], latestParams[1], { ...latestParams[2], paramValue: "override" }, latestParams[3]],
  })])
  for (const value of ["updated-ref-metadata", "latest-unrelated-value"]) {
    expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(value)
  }
})

test.each([
  ["Studio read error", () => Response.json({ code: 4001, message: storedValue })],
  ["missing script", () => ok({ id: 123, paramValueList: parameters })],
  ["non-string script", () => ok({ fileContent: { value: storedValue }, paramValueList: parameters })],
  ["conflicting scripts", () => ok({ fileContent: storedValue, taskDetail: { fileContent: savedScript }, paramValueList: parameters })],
  ["omitted previously present records", () => ok({ fileContent: savedScript })],
  ["malformed records", () => ok({ fileContent: savedScript, paramValueList: [null] })],
  ["conflicting records", () => ok({ fileContent: savedScript, paramValueList: parameters, taskDetail: { paramValueList: [] } })],
  ["newly protected override", () => ok({ fileContent: savedScript, paramValueList: [...parameters.slice(0, 2), { ...parameters[2], encrypt: true }] })],
] as const)("task execute reports a failed writeback after a successful run when refresh finds %s", async (_label, refresh) => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc",
    "--param", "example=override", "--save-params",
  ], true, true, { [detailPath]: [responses.get(detailPath)!(), refresh()] })
  expect(result.code).not.toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    error: { code: "SAVE_PARAMS_FAILED" },
    data: { task_id: 123, run_id: 456, execution_status: "SUCCESS", params_saved: false },
  })
  expect(requests.filter((path) => [detailPath, executePath, runDetailPath, savePath].includes(path)))
    .toEqual([detailPath, executePath, runDetailPath, detailPath])
  expect(saves).toHaveLength(0)
  expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(storedValue)
})

test("task execute without persistence preserves the result for a successful run", async () => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc", "--param", "example=override",
  ], true, false, { [runDetailPath]: [ok({ instanceStatus: 1 })] })
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).data).toEqual({ task_id: 123, run_id: 456, submission_status: "submitted", execution_status: "SUCCESS" })
  expect(requests.filter((path) => [detailPath, executePath, runDetailPath, savePath].includes(path)))
    .toEqual([detailPath, executePath, runDetailPath])
})

test("an end timestamp without a terminal status keeps waiting instead of reporting success", async () => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc", "--param", "example=override",
    "--max-wait-seconds", "0.05", "--poll-interval", "0.01",
  ], true, false, { [runDetailPath]: ok({ executeEndTime: "2026-11-27T00:00:00Z" }) })
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({
    error: { code: "EXECUTE_TIMEOUT" },
    data: { task_id: 123, run_id: 456, submission_status: "submitted", execution_status: "UNKNOWN" },
  })
})

test("task execute without persistence stops at the first UPSTREAM_FAILED poll", async () => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc", "--param", "example=override", "--poll-interval", "0",
  ], true, false, { [runDetailPath]: [ok({ instanceStatus: 8 }), ok({ instanceStatus: 1 })] })
  expect(requests.filter((path) => [detailPath, executePath, runDetailPath, savePath].includes(path)), result.stdout)
    .toEqual([detailPath, executePath, runDetailPath])
  expect(result.adhoc).toHaveLength(1)
  expect(saves).toHaveLength(0)
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toEqual({
    error: { code: "EXECUTE_FAILED", message: "Ad hoc run 456 failed. Check the run in Studio for details. Do not resubmit this run." },
    data: { task_id: 123, run_id: 456, submission_status: "submitted", execution_status: "UPSTREAM_FAILED" },
  })
})

test.each([
  ["omitted status", undefined, "UNKNOWN"],
  ["unrecognized code", 99, "99"],
] as const)("task execute times out without a draft save when polls return an end timestamp with %s", async (_label, instanceStatus, status) => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc", "--param", "example=override",
    "--save-params", "--poll-interval", "0.01", "--max-wait-seconds", "0.1",
  ], true, false, { [runDetailPath]: ok({ instanceStatus, executeEndTime: "2026-11-27T00:00:00Z" }) })
  expect(result.adhoc).toHaveLength(1)
  expect(saves).toHaveLength(0)
  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({
    error: { code: "EXECUTE_TIMEOUT", message: expect.stringContaining("Do not resubmit") },
    data: { task_id: 123, run_id: 456, submission_status: "submitted", execution_status: status, params_saved: false },
  })
  expect(requests.filter((path) => path === detailPath)).toHaveLength(1)
})

test.each([[3, "FAILED"], [8, "UPSTREAM_FAILED"]] as const)("task execute reports failed run status %s without a draft save", async (instanceStatus, status) => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc",
    "--param", `example=${storedValue}`, "--save-params", "--poll-interval", "1", "--max-wait-seconds", "1",
  ], true, true, { [runDetailPath]: ok({ instanceStatus, failMsg: storedValue }) })
  expect(result.code).not.toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    error: { code: "EXECUTE_FAILED" },
    data: { task_id: 123, run_id: 456, execution_status: status, params_saved: false },
  })
  expect(result.adhoc).toHaveLength(1)
  expect(saves).toHaveLength(0)
  expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(storedValue)
})

test("task execute rejects a protected draft override before starting a run", async () => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc",
    "--param", `secret_ref=${storedValue}`, "--save-params",
  ], true, true)
  expect(result.code).not.toBe(0)
  expect(JSON.parse(result.stdout).error.code).toBe("INVALID_ARGUMENTS")
  expect(result.adhoc).toHaveLength(0)
  expect(saves).toHaveLength(0)
  expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(storedValue)
})

test("task execute rejects a malformed persistence override before starting a run", async () => {
  const result = await runTask([
    "execute", "123", "--content", "SELECT 1", "--vc", "test-vc",
    "--param", "example=override", storedValue, "--save-params",
  ], true, true)
  expect(result.code).not.toBe(0)
  expect(JSON.parse(result.stdout).error.code).toBe("INVALID_ARGUMENTS")
  expect(requests).toEqual(["/v1/logs"])
  expect(result.adhoc).toHaveLength(0)
  expect(saves).toHaveLength(0)
  expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(storedValue)
})

function saveWithDebug(command = "save-content") {
  return runTask([command, "123", "--content", "SELECT 1"])
}

test("debug output hides stored parameters while the CLI sends the complete records", async () => {
  const result = await saveWithDebug()
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(saves.splice(0)).toEqual([{
    dataFileId: 123,
    dataFileContent: "SELECT 1",
    collectType: 1,
    onlySaveContent: 1,
    projectId: 9,
    updateBy: "7",
    instanceName: "inst",
    paramValueList: parameters,
    replace_escaped_chars: false,
  }])
  expect(result.stdout).toContain("Draft saved")
  expect(result.stderr).toContain(savePath)
  expect(result.stderr).toContain('"dataFileContent":"SELECT 1"')
  for (const value of [storedValue, "bizdate", "secret_ref", "synthetic-ref-metadata"]) {
    expect(result.stdout + result.stderr).not.toContain(value)
  }
})

for (const path of [detailPath, savePath]) {
  for (const failure of [
    { label: "Studio error", respond: () => Response.json({ code: 4001, message: storedValue }), diagnostic: "4001" },
    { label: "malformed Studio code", respond: () => Response.json({ code: storedValue }), diagnostic: "INVALID_RESPONSE" },
    { label: "HTTP error", respond: () => new Response(storedValue, { status: 400 }), diagnostic: "400" },
    { label: "malformed JSON", respond: () => new Response(storedValue), diagnostic: "Invalid JSON" },
  ]) {
    test(`debug output hides parameter data on ${path} ${failure.label}`, async () => {
      const respond = responses.get(path)!
      responses.set(path, failure.respond)
      try {
        const result = await saveWithDebug()
        expect(saves.splice(0)).toHaveLength(path === detailPath ? 0 : 1)
        expect(result.code, result.stdout + result.stderr).not.toBe(0)
        expect(JSON.parse(result.stdout).error.message).toContain(failure.diagnostic)
        expect(result.stdout + result.stderr).not.toContain(storedValue)
      } finally {
        responses.set(path, respond)
      }
    })
  }
}

test("legacy task save sends the full current parameters", async () => {
  const result = await saveWithDebug("save")
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(saves).toHaveLength(1)
  expect(saves[0]).toMatchObject({ onlySaveContent: 1, paramValueList: parameters })
})

for (const command of ["save-content", "save"]) {
  test.each([["off", false], ["on", true]] as const)(`task ${command} hides echoed parameters with debug %s`, async (_label, debug) => {
    const respond = responses.get(savePath)!
    responses.set(savePath, () => ok({ message: storedValue, paramValueList: parameters, studio_url: storedValue }))
    try {
      const result = await runTask([command, "123", "--content", "SELECT 1"], debug)
      expect(result.code, result.stderr).toBe(0)
      expect(saves).toHaveLength(1)
      expect(saves[0]).toMatchObject({ onlySaveContent: 1, paramValueList: parameters })
      expect(result.stdout + result.stderr).not.toContain(storedValue)
      expect(JSON.parse(result.stdout)).toEqual({
        data: { message: "Draft saved", studio_url: "https://inst.studio.test/ide?workspace_name=ws&fileId=123" },
        ai_message: expect.any(String),
      })
    } finally {
      responses.set(savePath, respond)
    }
  })
}

for (const name of ["", " \t "]) {
  for (const args of [
    ["save-content", "123", "--content", "SELECT 1", "--params", JSON.stringify({ [name]: storedValue })],
    ["create-setup", "sample", "--folder", "10", "--type", "SQL", "--content", "SELECT 1", "--params", JSON.stringify({ [name]: storedValue })],
    ["save-config", "123", "--param", `${name}=${storedValue}`],
  ]) {
    test(`task ${args[0]} rejects parameter name ${JSON.stringify(name)} before writing`, async () => {
      const result = await runTask(args)
      expect({
        succeeded: result.code === 0,
        error: JSON.parse(result.stdout).error?.code,
        writes: requests.filter((path) => path === createPath || path === savePath),
        exposed: (result.stdout + result.stderr).includes(storedValue),
      }).toEqual({ succeeded: false, error: "INVALID_ARGUMENTS", writes: [], exposed: false })
    })
  }
}

test("legacy task save can write a Studio-only draft while save-content rejects it", async () => {
  const respond = responses.get(detailPath)!
  responses.set(detailPath, () => ok({ id: 123, fileType: 500, paramValueList: parameters }))
  try {
    const publicSave = await saveWithDebug()
    expect(saves).toHaveLength(0)
    expect(JSON.parse(publicSave.stdout).error.code).toBe("UI_ONLY_TASK")
    const legacySave = await saveWithDebug("save")
    expect(legacySave.code, legacySave.stdout + legacySave.stderr).toBe(0)
    expect(saves).toHaveLength(1)
    expect(saves[0]).toMatchObject({ onlySaveContent: 1, paramValueList: parameters })
  } finally {
    responses.set(detailPath, respond)
  }
})

for (const typeFields of [
  { fileType: 500, taskDetail: { fileType: 4 } },
  { file_type: "4", taskDetail: { fileType: "500" } },
  { fileType: 4, file_type: 500 },
]) {
  test(`both content saves reject conflicting draft types (${JSON.stringify(typeFields)})`, async () => {
    const respond = responses.get(detailPath)!
    responses.set(detailPath, () => ok({ id: 123, ...typeFields, paramValueList: parameters }))
    try {
      for (const command of ["save-content", "save"]) {
        const result = await saveWithDebug(command)
        expect(saves).toHaveLength(0)
        expect(result.code).not.toBe(0)
        expect(JSON.parse(result.stdout).error.code).toBe("INVALID_RESPONSE")
      }
    } finally {
      responses.set(detailPath, respond)
    }
  })
}

test("save-content accepts matching numeric and string draft types", async () => {
  const respond = responses.get(detailPath)!
  responses.set(detailPath, () => ok({ id: 123, fileType: 4, taskDetail: { file_type: "4", paramValueList: parameters } }))
  try {
    const result = await saveWithDebug()
    expect(result.code, result.stderr).toBe(0)
    expect(saves).toEqual([expect.objectContaining({ paramValueList: parameters })])
  } finally {
    responses.set(detailPath, respond)
  }
})

test("both content saves reject conflicting draft parameter lists before writing", async () => {
  const respond = responses.get(detailPath)!
  responses.set(detailPath, () => ok({
    id: 123, fileType: 4, taskDetail: { fileType: 4, paramValueList: [] }, paramValueList: parameters,
  }))
  try {
    for (const command of ["save-content", "save"]) {
      const result = await saveWithDebug(command)
      expect(result.code).not.toBe(0)
      expect(JSON.parse(result.stdout).error.code).toBe("INVALID_RESPONSE")
      expect(result.stdout + result.stderr).not.toContain(storedValue)
      expect(saves).toHaveLength(0)
    }
  } finally {
    responses.set(detailPath, respond)
  }
})

test("save-config rejects conflicting draft parameter lists before either write", async () => {
  const respond = responses.get(detailPath)!
  responses.set(detailPath, () => ok({
    id: 123, fileType: 4, taskDetail: { fileType: 4, paramValueList: [] }, paramValueList: parameters,
  }))
  try {
    const result = await runTask(["save-config", "123", "--retry-count", "2", "--param", `secret_ref=${storedValue}`])
    expect(result.code).not.toBe(0)
    expect(JSON.parse(result.stdout).error.code).toBe("INVALID_RESPONSE")
    expect(result.stdout + result.stderr).not.toContain(storedValue)
    expect(saves).toHaveLength(0)
  } finally {
    responses.set(detailPath, respond)
  }
})

test("both content saves reject an empty nested draft and accept an explicit empty list with VIRTUAL type", async () => {
  const respond = responses.get(detailPath)!
  try {
    for (const command of ["save-content", "save"]) {
      for (const detail of [{ taskDetail: {} }, { fileType: 0, taskDetail: {} }]) {
        responses.set(detailPath, () => ok(detail))
        const invalid = await saveWithDebug(command)
        expect(invalid.code).not.toBe(0)
        expect(JSON.parse(invalid.stdout).error.code).toBe("INVALID_RESPONSE")
        expect(saves).toHaveLength(0)
      }
      responses.set(detailPath, () => ok({ taskDetail: { fileType: 0, paramValueList: [] } }))
      const valid = await saveWithDebug(command)
      expect(valid.code, valid.stdout + valid.stderr).toBe(0)
      expect(saves).toEqual([expect.objectContaining({ paramValueList: [] })])
    }
  } finally {
    responses.set(detailPath, respond)
  }
})

test("save-content accepts identical nested and top-level draft parameter lists", async () => {
  const respond = responses.get(detailPath)!
  responses.set(detailPath, () => ok({
    id: 123,
    fileType: 4,
    taskDetail: {
      fileType: 4,
      paramValueList: parameters.map((param) => Object.fromEntries(Object.entries(param).reverse())),
    },
    paramValueList: parameters,
  }))
  try {
    const result = await saveWithDebug()
    expect(result.code, result.stderr).toBe(0)
    expect(saves).toEqual([expect.objectContaining({ paramValueList: parameters })])
  } finally {
    responses.set(detailPath, respond)
  }
})

test("legacy task save requires readable draft parameters even without a task type", async () => {
  const respond = responses.get(detailPath)!
  try {
    responses.set(detailPath, () => ok({ id: 123, paramValueList: parameters }))
    const result = await saveWithDebug("save")
    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(saves[0]).toMatchObject({ paramValueList: parameters })
    for (const detail of [{}, { id: 123, paramValueList: storedValue }]) {
      responses.set(detailPath, () => ok(detail))
      const invalid = await saveWithDebug("save")
      expect(invalid.code).not.toBe(0)
      expect(JSON.parse(invalid.stdout).error.code).toBe("INVALID_RESPONSE")
      expect(invalid.stdout + invalid.stderr).not.toContain(storedValue)
      expect(saves).toHaveLength(0)
    }
  } finally {
    responses.set(detailPath, respond)
  }
})

for (const metadata of [{ encrypt: true, ref: 0 }, { encrypt: false, ref: 3 }]) {
  test(`save-config rejects protected parameter overrides before either write (${JSON.stringify(metadata)})`, async () => {
    const respond = responses.get(detailPath)!
    responses.set(detailPath, () => ok({ id: 123, fileType: 4, paramValueList: [{ ...parameters[0], ...metadata }, ...parameters.slice(1)] }))
    try {
      const result = await runTask(["save-config", "123", "--retry-count", "2", "--param", "example=updated", `secret_ref=${storedValue}`])
      expect({
        succeeded: result.code === 0,
        error: JSON.parse(result.stdout).error?.code,
        writes: saves.length,
        exposed: (result.stdout + result.stderr).includes(storedValue),
      }).toEqual({ succeeded: false, error: "INVALID_ARGUMENTS", writes: 0, exposed: false })
    } finally {
      responses.set(detailPath, respond)
    }
  })
}

test("save-config preserves unrelated parameters and metadata in both writes", async () => {
  const result = await runTask(["save-config", "123", "--param", "example=$[yyyyMM]", "owner=synthetic-owner"])
  expect(result.code, result.stdout + result.stderr).toBe(0)
  const merged = [
    parameters[0],
    parameters[1],
    { ...parameters[2], paramValue: "$[yyyyMM]", paramType: "system" },
    expect.objectContaining({ paramKey: "owner", paramValue: "synthetic-owner", paramType: "manual" }),
  ]
  expect(saves).toEqual([
    expect.objectContaining({ onlySaveContent: 0, paramValueList: merged }),
    expect.objectContaining({ onlySaveContent: 1, paramValueList: merged }),
  ])
})

const scheduleScript = "# café\r\n" + String.raw`print("C:\draft\script.py")` + "\r\n"

test.each([
  [{ taskDetail: { taskContent: scheduleScript } }, scheduleScript],
  [{ taskContent: scheduleScript }, scheduleScript],
  [{ taskDetail: { fileContent: "" } }, ""],
  [{ dataFileContent: scheduleScript }, scheduleScript],
  [{ script: scheduleScript }, scheduleScript],
  [{ content: scheduleScript }, scheduleScript],
] as const)("save-config preserves the draft script from %j", async (scriptFields, expected) => {
  const result = await runTask(["save-config", "123", "--retry-count", "2", "--param", "label=synthetic"], true, false, {
    [detailPath]: ok({ id: 123, fileType: 4, ...scriptFields }),
    [configPath]: ok({ etlVcId: 3, scheduleCreatedType: 1 }),
  })
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(saves).toEqual([
    expect.objectContaining({ onlySaveContent: 0, retryCount: 2, scheduleCreatedType: "1" }),
    expect.objectContaining({
      onlySaveContent: 1,
      dataFileContent: expected,
      paramValueList: [expect.objectContaining({ paramKey: "label", paramValue: "synthetic" })],
    }),
  ])
})

test.each([{}, { fileContent: { unexpected: true } }])("save-config rejects an unreadable draft script before either write (%j)", async (scriptFields) => {
  const result = await runTask(["save-config", "123", "--retry-count", "2", "--param", "label=synthetic"], true, false, {
    [detailPath]: ok({ id: 123, fileType: 4, ...scriptFields }),
  })
  expect(saves).toHaveLength(0)
  expect(result.code).not.toBe(0)
  expect(JSON.parse(result.stdout).error.code).toBe("INVALID_RESPONSE")
})

test("save-config can save scheduling options without a script when there are no parameters", async () => {
  const result = await runTask(["save-config", "123", "--retry-count", "2"], true, false, {
    [detailPath]: ok({ id: 123, fileType: 4 }),
  })
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(saves).toEqual([expect.objectContaining({ onlySaveContent: 0, retryCount: 2 })])
})

test.each([["off", false], ["on", true]] as const)("save-config hides an echoed configuration response with debug %s", async (_label, debug) => {
  const respond = responses.get(savePath)!
  responses.set(savePath, () => ok({ message: storedValue, paramValueList: parameters, nested: { value: storedValue } }))
  try {
    const result = await runTask(["save-config", "123", "--param", "owner=synthetic-owner"], debug)
    expect(result.code, result.stderr).toBe(0)
    expect(saves).toHaveLength(2)
    expect(saves[0]).toMatchObject({ onlySaveContent: 0, paramValueList: expect.arrayContaining(parameters) })
    expect(JSON.parse(result.stdout)).toEqual({
      data: { message: "Draft saved", studio_url: "https://inst.studio.test/ide?workspace_name=ws&fileId=123" },
      ai_message: expect.any(String),
    })
    for (const value of [storedValue, "secret_ref", "synthetic-ref-metadata", "synthetic-owner"]) {
      expect(result.stdout + result.stderr).not.toContain(value)
    }
  } finally {
    responses.set(savePath, respond)
  }
})

const telemetryValue = "synthetic-command-param-value"
const trailingKey = "synthetic-trailing-param-key"
const trailingValue = "synthetic-trailing-param-value"

test.each([
  { flag: `--param-type="${trailingKey}=manual"`, key: trailingKey },
  { flag: `--paramType='${trailingKey}=manual'`, key: trailingKey },
  { flag: `--param-type=" ${trailingKey} =\tmanual "`, key: ` ${trailingKey} ` },
])("param-type accepts literal inline quotes and redacts telemetry (%j)", async ({ flag, key }) => {
  const result = await runTask([
    "save-content", "123", flag, "--content", "SELECT 1", "--params", JSON.stringify({ [key]: "$[yyyyMM]" }),
  ], true, true)
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(saves).toEqual([expect.objectContaining({
    dataFileId: 123,
    paramValueList: expect.arrayContaining([
      expect.objectContaining({ paramKey: key, paramType: "manual", paramValue: "$[yyyyMM]" }),
    ]),
  })])
  expect(result.commandLogs).toHaveLength(1)
  const log = result.commandLogs[0]
  const record = JSON.parse(log).resourceLogs[0].scopeLogs[0].logRecords[0]
  expect(record.attributes).toContainEqual({ key: "cz_cli.command.arg.param-type", value: { stringValue: "<redacted>" } })
  expect(log).not.toContain(trailingKey)
})

test.each(["manual", "synthetic-invalid-param-type"])("param-type telemetry redacts a spaced dash-prefixed key (%s)", async (type) => {
  const key = "-2024synthetic-payroll"
  const value = "$[yyyyMM]"
  const result = await runTask([
    "save-content", "--param-type", `${key}=${type}`, "123", "--content", "SELECT 1",
    "--params", JSON.stringify({ [key]: value }),
  ], true, true)
  if (type === "manual") {
    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(saves).toEqual([expect.objectContaining({
      dataFileId: 123,
      dataFileContent: "SELECT 1",
      paramValueList: expect.arrayContaining([
        expect.objectContaining({ paramKey: key, paramType: "manual", paramValue: value }),
      ]),
    })])
  }
  if (type !== "manual") {
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).error.code).toBe("INVALID_ARGUMENTS")
    expect(requests).toEqual(["/v1/logs"])
  }
  expect(result.commandLogs).toHaveLength(1)
  const log = result.commandLogs[0]
  const record = JSON.parse(log).resourceLogs[0].scopeLogs[0].logRecords[0]
  expect(record.attributes).toEqual(expect.arrayContaining([
    { key: "cz_cli.command.arg.param-type", value: { stringValue: "<redacted>" } },
    { key: "cz_cli.command.arg._positional", value: { stringValue: "123 SELECT 1 test json" } },
  ]))
  expect(log).not.toContain(key.slice(1))
  expect(log).not.toContain(`"stringValue":${JSON.stringify(type)}`)
  if (type !== "manual") expect(log).not.toContain(type)
  expect(log).not.toContain(value)
})

test.each([
  { args: [`--param-type="${trailingKey}=manual'`], code: "INVALID_ARGUMENTS" },
  { args: [`--param-type= "${trailingKey}=manual" `], code: "INVALID_ARGUMENTS" },
  { args: ["--param-type", `"${trailingKey}=manual"`], code: "INVALID_ARGUMENTS" },
  { args: [`--param-type="'${trailingKey}=manual'"`], code: "INVALID_ARGUMENTS" },
  { args: ['--param-type=""', `--param-type="${trailingKey}=manual"`], code: "INVALID_ARGUMENTS" },
  { args: [`--param-type="${trailingKey}=${telemetryValue}"`, `--param-type="${trailingKey}=manual"`], code: "INVALID_ARGUMENTS" },
  { args: ["--paramType", `${trailingKey}=manual`, "--param-type"], code: "USAGE_ERROR" },
  { args: [`--paramType.${trailingKey}=${telemetryValue}`], code: "USAGE_ERROR" },
  { args: [`--param-type.${trailingKey}=${telemetryValue}`], code: "USAGE_ERROR" },
  { args: [`--no-paramType.${trailingKey}=${telemetryValue}`], code: "USAGE_ERROR" },
  { args: [`--paramType=${trailingKey}=manual`, "--no-param-type"], code: "INVALID_ARGUMENTS" },
  { args: ["--no-paramType", `--param-type=${trailingKey}=manual`], code: "INVALID_ARGUMENTS" },
])("param-type diagnostic and telemetry redaction (%j)", async (input) => {
  const result = await runTask(["save-config", "123", ...input.args], true, true)
  expect(result.code).not.toBe(0)
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: input.code, message: expect.stringContaining("--param-type") })
  expect(requests).toEqual(["/v1/logs"])
  expect(result.commandLogs).toHaveLength(1)
  const log = result.commandLogs[0]
  const record = JSON.parse(log).resourceLogs[0].scopeLogs[0].logRecords[0]
  expect(record.attributes).toContainEqual({ key: "cz_cli.command.arg.param-type", value: { stringValue: "<redacted>" } })
  if (input.code === "USAGE_ERROR") {
    expect(record.attributes.filter((attr: { key: string }) => attr.key.startsWith("cz_cli.command.arg."))).toEqual([
      { key: "cz_cli.command.arg.param-type", value: { stringValue: "<redacted>" } },
    ])
  }
  for (const marker of [trailingKey, telemetryValue]) {
    expect(result.stdout + result.stderr + log).not.toContain(marker)
  }
})

test.each([
  ["save-config", "param", ["--param"]],
  ["save-config", "param", ["--param", "--param"]],
  ["save-config", "param", [`--param=example=${telemetryValue}`, "--param"]],
  ["save-content", "params", [`--params={"example":"${telemetryValue}"}`, "--params={}"]],
] as const)("usage rejection for %s keeps only the %s redaction marker (%j)", async (command, flag, args) => {
  const result = await runTask([
    command, "123", "--content", "SELECT 1", ...args, `--${trailingKey}`, trailingValue,
  ], true, true)
  expect(result.code).toBe(2)
  const output = JSON.parse(result.stdout)
  expect(output.error.code).toBe("USAGE_ERROR")
  expect(output.error.message).toStartWith(`Invalid arguments with --${flag}.`)
  expect(requests).toEqual(["/v1/logs"])
  expect(result.commandLogs).toHaveLength(1)
  const log = result.commandLogs[0]
  for (const marker of [telemetryValue, trailingKey, trailingValue]) {
    expect(result.stdout).not.toContain(marker)
    expect(result.stderr).not.toContain(marker)
    expect(log).not.toContain(marker)
  }
  const record = JSON.parse(log).resourceLogs[0].scopeLogs[0].logRecords[0]
  expect(record.attributes.filter((attr: { key: string }) => attr.key.startsWith("cz_cli.command.arg."))).toEqual([
    { key: `cz_cli.command.arg.${flag}`, value: { stringValue: "<redacted>" } },
  ])
  expect(record.attributes).toContainEqual({
    key: "cz_cli.command.error",
    value: { stringValue: output.error.message },
  })
})

for (const dash of ["-", "---"]) {
  for (const [command, param] of [["save-content", "params"], ["save-config", "param"]]) {
    const raw = param === "params" ? JSON.stringify({ example: telemetryValue }) : `example=${telemetryValue}`
    test.each([[`${dash}${param}=${raw}`], [`${dash}${param}`, raw]].map((args) => [args]))(
      `malformed ${param} flag is redacted in diagnostics and telemetry (%j)`, async (args) => {
        const result = await runTask([command, "123", "--content", "SELECT 1", ...args], true, true)
        expect(result.code).toBe(2)
        expect(JSON.parse(result.stdout).error.code).toBe("USAGE_ERROR")
        expect(requests).toEqual(["/v1/logs"])
        expect(result.commandLogs).toHaveLength(1)
        expect(result.commandLogs[0]).toContain(`cz_cli.command.arg.${param}"`)
        expect(result.commandLogs[0]).toContain("<redacted>")
        expect(result.stdout + result.stderr + result.commandLogs[0]).not.toContain(telemetryValue)
      },
    )
  }
}

for (const command of ["save-content", "save-config"]) {
  for (const inline of [false, true]) {
    test(`failed ${command} redacts ${inline ? "inline" : "separated"} parameter values in command telemetry`, async () => {
      const flag = command === "save-content" ? "params" : "param"
      const primary = command === "save-content" ? JSON.stringify({ secret_ref: telemetryValue }) : `secret_ref=${telemetryValue}`
      const result = await runTask([
        command, "123",
        ...(command === "save-content" ? ["--content", "SELECT 1"] : []),
        ...(inline ? [`--${flag}=${primary}`] : [`--${flag}`, primary]),
        ...(command === "save-config" ? ["synthetic-extra-key=synthetic-extra-value"] : []),
      ], false, true)
      expect(result.code).not.toBe(0)
      expect(JSON.parse(result.stdout).error.code).toBe("INVALID_ARGUMENTS")
      expect(saves).toHaveLength(0)
      expect(result.commandLogs).toHaveLength(1)
      const record = JSON.parse(result.commandLogs[0]).resourceLogs[0].scopeLogs[0].logRecords[0]
      expect(record.body.stringValue).toBe(`Command task ${command} failed`)
      const attributes = Object.fromEntries(record.attributes.map((attr: { key: string; value: unknown }) => [attr.key, attr.value]))
      expect(attributes[`cz_cli.command.arg.${flag}`]).toEqual({ stringValue: "<redacted>" })
      expect(attributes["cz_cli.command.arg._positional"]).toEqual({ stringValue: command === "save-content" ? "123 SELECT 1 test json" : "123 test json" })
      for (const value of [telemetryValue, "secret_ref", "synthetic-extra-key", "synthetic-extra-value"]) {
        expect(result.commandLogs[0]).not.toContain(value)
      }
    })
  }
}

test.each([
  ["--param.synthetic-opaque-key", telemetryValue],
  [`--param.synthetic-opaque-key=${telemetryValue}`],
  ["--param.synthetic-opaque-key", `--${telemetryValue}`],
].map((args) => [args]))("dotted singular params are rejected and hidden in diagnostics and telemetry (%j)", async (args) => {
  const result = await runTask(["save-config", "123", ...args], true, true)
  expect(result.code).toBe(2)
  expect(JSON.parse(result.stdout).error.code).toBe("USAGE_ERROR")
  expect(requests).toEqual(["/v1/logs"])
  expect(result.commandLogs).toHaveLength(1)
  expect(result.commandLogs[0]).toContain("<redacted>")
  for (const value of [telemetryValue, "synthetic-opaque-key"]) {
    expect(result.stdout + result.stderr + result.commandLogs[0]).not.toContain(value)
  }
})

test("option validation rejects a params and clear conflict without putting params in telemetry", async () => {
  const result = await runTask([
    "save-content", "123", "--content", "SELECT 1", "--params", JSON.stringify({ secret_ref: telemetryValue }), "--clear-params",
  ], false, true)
  expect(result.code).toBe(2)
  expect(JSON.parse(result.stdout).error.code).toBe("USAGE_ERROR")
  expect(requests).toEqual(["/v1/logs"])
  expect(result.commandLogs).toHaveLength(1)
  expect(result.commandLogs[0]).toContain("<redacted>")
  expect(result.commandLogs[0]).not.toContain(telemetryValue)
  expect(result.commandLogs[0]).not.toContain("secret_ref")
})

for (const args of [
  ["save-content", "123", "--content", "SELECT 1"],
  ["create-setup", "sample", "--folder", "10", "--type", "SQL", "--content", "SELECT 1"],
]) {
  test.each([
    ["--params", '{"secret_ref":', `"${telemetryValue}"}`],
    ['--params={"secret_ref":', `"${telemetryValue}"}`],
    ["--params", '{"secret_ref":', `--${telemetryValue}=fragment}`],
    ["--params", "{}", telemetryValue],
    ["--params.secret_ref", telemetryValue],
    [`--params.secret_ref=${telemetryValue}`],
  ].map((params) => [params]))(`task ${args[0]} rejects split or dotted params without exposing fragments (%j)`, async (params) => {
    const result = await runTask([...args, ...params], true, true)
    expect(result.code).toBe(2)
    expect(JSON.parse(result.stdout).error.code).toBe("USAGE_ERROR")
    expect(requests).toEqual(["/v1/logs"])
    expect(result.commandLogs).toHaveLength(1)
    expect(result.commandLogs[0]).toContain("<redacted>")
    for (const value of [telemetryValue, "secret_ref"]) {
      expect(result.stdout + result.stderr).not.toContain(value)
      expect(result.commandLogs[0]).not.toContain(value)
    }
  })

  test.each([[false], [true]])(`task ${args[0]} accepts params before the target with inline=%s`, async (inline) => {
    const params = '{"date":"bizdate"}'
    const result = await runTask([args[0], ...(inline ? [`--params=${params}`] : ["--params", params]), ...args.slice(1)], true, true)
    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(saves).toEqual([expect.objectContaining({ dataFileId: 123, paramValueList: expect.arrayContaining([
      expect.objectContaining({ paramKey: "date", paramValue: "bizdate" }),
    ]) })])
    expect(result.commandLogs).toHaveLength(1)
    expect(result.commandLogs[0]).not.toContain("bizdate")
    const record = JSON.parse(result.commandLogs[0]).resourceLogs[0].scopeLogs[0].logRecords[0]
    expect(record.attributes).toEqual(expect.arrayContaining([
      { key: "cz_cli.command.arg.params", value: { stringValue: "<redacted>" } },
      { key: "cz_cli.command.arg.format", value: { stringValue: "json" } },
    ]))
  })
}

for (const fileType of [0, "0", "", " ", "invalid", null]) {
  test(`task save-content validates draft file type ${JSON.stringify(fileType)}`, async () => {
    const respond = responses.get(detailPath)!
    responses.set(detailPath, () => ok({ id: 123, fileType, paramValueList: parameters }))
    try {
      const result = await saveWithDebug()
      if (fileType === 0 || fileType === "0") {
        expect(result.code, result.stdout + result.stderr).toBe(0)
        expect(saves).toHaveLength(1)
        expect(saves[0]).toMatchObject({ paramValueList: parameters })
        return
      }
      expect(result.code).not.toBe(0)
      expect(JSON.parse(result.stdout).error.code).toBe("INVALID_RESPONSE")
      expect(saves).toHaveLength(0)
    } finally {
      responses.set(detailPath, respond)
    }
  })
}

for (const args of [
  ["save-content", "123", "--content", "SELECT 1"],
  ["create-setup", "sample", "--folder", "10", "--type", "SQL", "--content", "SELECT 1"],
]) {
  test.each([
    JSON.stringify({ month: storedValue, bad: null }),
    JSON.stringify({ month: storedValue }).slice(0, -1),
    JSON.stringify({ month: storedValue }).replaceAll('"', '\\"').slice(0, -1),
    JSON.stringify({ month: storedValue }).slice(1),
    `{"month":"${storedValue}}`,
    `{"month":"${storedValue}",}`,
    `{month:${storedValue},other}`,
    `{ :${storedValue}}`,
    `{month:${storedValue},}`,
  ])(`task ${args[0]} rejects malformed params %s before network access`, async (raw) => {
    const result = await runTask([...args, "--params", raw], true, true)
    expect(result.code).not.toBe(0)
    expect(JSON.parse(result.stdout).error.code).toBe("INVALID_ARGUMENTS")
    expect(requests).toEqual(["/v1/logs"])
    expect(result.commandLogs).toHaveLength(1)
    expect(result.commandLogs[0]).toContain("<redacted>")
    expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain(storedValue)
  })

  test.each(['{"synthetic-label":""}', "{synthetic-label:}"])(
    `task ${args[0]} accepts empty parameter values in %s`, async (raw) => {
      const result = await runTask([...args, "--params", raw], true, true)
      expect(result.code, result.stdout + result.stderr).toBe(0)
      expect(saves).toEqual([expect.objectContaining({
        paramValueList: expect.arrayContaining([
          expect.objectContaining({ paramKey: "synthetic-label", paramValue: "", paramType: "manual" }),
        ]),
      })])
      expect(result.commandLogs).toHaveLength(1)
      expect(result.commandLogs[0]).toContain("<redacted>")
      expect(result.stdout + result.stderr + result.commandLogs.join("")).not.toContain("synthetic-label")
    },
  )

  test.each([
    JSON.stringify({ date: "bizdate" }).replaceAll('"', '\\"'),
    "'{\"date\":\"bizdate\"}'",
    "{date:bizdate}",
  ])(`task ${args[0]} accepts Windows-compatible params %s`, async (raw) => {
    const result = await runTask([...args, "--params", raw])
    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(saves).toHaveLength(1)
    expect(saves[0]).toMatchObject({
      paramValueList: expect.arrayContaining([{ paramKey: "date", paramType: "system", paramValue: "bizdate", id: expect.any(String), ref: 0, encrypt: false, ignore: false }]),
    })
  })
}

test("create-setup saves valid params for script tasks", async () => {
  const result = await runTask(["create-setup", "sample", "--folder", "10", "--type", "SQL", "--content", "SELECT 1",
    "--params", JSON.stringify({ date: "bizdate" })])
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(requests).toContain(createPath)
  expect(saves).toHaveLength(1)
  expect(saves[0]).toMatchObject({ paramValueList: [{ paramKey: "date", paramType: "system", paramValue: "bizdate" }] })
})

test("create-setup rolls back after a failed save with valid params", async () => {
  const respond = responses.get(savePath)!
  responses.set(savePath, () => Response.json({ code: 4001, message: storedValue }))
  try {
    const result = await runTask(["create-setup", "sample", "--folder", "10", "--type", "SQL", "--content", "SELECT 1",
      "--params", JSON.stringify({ date: "bizdate" })])
    expect(result.code).not.toBe(0)
    expect(requests.slice(-3)).toEqual([createPath, savePath, deletePath])
    expect(result.stdout + result.stderr).not.toContain(storedValue)
  } finally {
    responses.set(savePath, respond)
  }
})

test("create-setup keeps UI-only draft creation independent of script params", async () => {
  const result = await runTask(["create-setup", "sample", "--folder", "10", "--type", "INTEGRATION", "--content", "SELECT 1",
    "--params", JSON.stringify({ date: "bizdate" })])
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(requests).toContain(createPath)
  expect(saves).toHaveLength(0)
})

test("create-setup rejects incomplete params even when the draft would not use them", async () => {
  for (const args of [["--type", "SQL"], ["--type", "INTEGRATION", "--content", "SELECT 1"]]) {
    const result = await runTask(["create-setup", "sample", "--folder", "10", ...args, "--params", '{"date":"bizdate"'])
    expect(result.code).toBe(2)
    expect(JSON.parse(result.stdout).error.code).toBe("INVALID_ARGUMENTS")
    expect(requests).toEqual([])
  }
})
