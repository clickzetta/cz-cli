import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "cz-datasource-manage-"))
const listPath = "/ide-authority/v1/projectDataSources/list"
const createPath = "/ide-authority/v1/projectDataSources/create"
const deletePath = "/ide-authority/v1/projectDataSources/delete"
const sibling = { id: 43, dsName: "orders_archive" }

afterAll(() => rmSync(home, { recursive: true, force: true }))

await Bun.write(join(home, ".clickzetta", "profiles.toml"), `
[profiles.test]
service = "http://studio.test"
protocol = "http"
instance = "inst"
workspace = "ws"
pat = "test-pat"
`)

async function runDatasource(args: string[], list: { id: number; dsName: string }[] = [], stdin = "") {
  const responses = {
    "/clickzetta-portal/user/loginSingle": { token: "test-token", instanceId: 11, userId: 7, expireTime: 3_600_000 },
    "/clickzetta-portal/user/getCurrentUser": { id: 7, accountId: 5, name: "test-user" },
    "/ide-authority/v1/workspace/listUserWorkspaces": [{ workspaceId: 8, workspaceName: "ws", projectId: 9 }],
    [listPath]: { list, total: list.length },
    [createPath]: { id: 42 },
    [deletePath]: true,
  }
  const requestFile = join(home, "requests.jsonl")
  await Bun.write(requestFile, "")
  await Bun.write(join(home, "responses.json"), JSON.stringify(Object.fromEntries(
    Object.entries(responses).map(([path, data]) => [path, { status: 200, body: JSON.stringify({ code: 0, data }) }]),
  )))
  const child = Bun.spawn([
    process.execPath, "--preload", "./test/fixtures/studio-cli-transport.ts", "src/main.ts",
    "--profile", "test", "datasource", ...args, "--format", "json",
  ], {
    cwd: join(import.meta.dir, ".."),
    env: { HOME: home, CLICKZETTA_TEST_HOME: home, CLICKZETTA_DISABLE_AUTOUPDATE: "1" },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const requests = (await Bun.file(requestFile).text()).trim().split("\n").filter(Boolean).map((line) => {
    const request: { path: string; body: string } = JSON.parse(line)
    return request
  })
  return { stdout, stderr, code, requests }
}

test.each(["space", "space before name", "equals", "file"])("datasource create sends JSON from %s form", async (source) => {
  const params = { jdbcUrl: "jdbc:mysql://example.invalid:3306", username: "test-user" }
  const file = join(home, "params.json")
  const json = JSON.stringify(params)
  if (source === "file") await Bun.write(file, json)
  const option = source === "equals" ? ["--params-file=-"] : ["--params-file", source === "file" ? file : "-"]
  const args = source === "space before name" ? [...option, "orders"] : ["orders", ...option]
  const r = await runDatasource(["create", ...args, "--type", "mysql", "--description", "Test orders"], [], source === "file" ? "" : json)

  expect(r.code, r.stdout + r.stderr).toBe(0)
  const requests = r.requests.filter((request) => request.path === createPath)
  expect(requests).toHaveLength(1)
  const body = JSON.parse(requests[0]!.body)
  expect(body).toMatchObject({ projectIds: "9", dsName: "orders", dsDesc: "Test orders", dsType: 5 })
  expect(JSON.parse(body.connectionParamsList[0].connectionParam)).toEqual({ ...params, dsName: "orders", dsDesc: "Test orders" })
})

test("datasource delete targets the exact name and refuses a retry when only a partial match remains", async () => {
  const args = ["delete", "orders", "-y"]
  const first = await runDatasource(args, [sibling, { id: 42, dsName: "orders" }])
  expect(first.code, first.stdout + first.stderr).toBe(0)
  expect(first.requests.filter((request) => request.path === deletePath).map((request) => JSON.parse(request.body))).toEqual([{ id: 42 }])

  const retry = await runDatasource(args, [sibling])
  expect(retry.code, retry.stdout + retry.stderr).toBe(1)
  expect(JSON.parse(retry.stdout).error.code).toBe("DATASOURCE_NOT_FOUND")
  expect(retry.requests.filter((request) => request.path === deletePath)).toEqual([])
})

test("datasource delete refuses a name that matches multiple siblings only partially", async () => {
  const r = await runDatasource(["delete", "orders", "--yes"], [sibling, { id: 44, dsName: "orders_daily" }])
  expect(r.code, r.stdout + r.stderr).toBe(1)
  expect(JSON.parse(r.stdout).error.code).toBe("DATASOURCE_NOT_FOUND")
  expect(r.requests.filter((request) => request.path === deletePath)).toEqual([])
})

test("datasource delete still accepts an unlisted numeric ID", async () => {
  const r = await runDatasource(["delete", "42", "--yes"], [sibling])
  expect(r.code, r.stdout + r.stderr).toBe(0)
  expect(r.requests.filter((request) => request.path === deletePath).map((request) => JSON.parse(request.body))).toEqual([{ id: 42 }])
})

test("datasource delete still requires confirmation for an exact name", async () => {
  const r = await runDatasource(["delete", "orders"], [{ id: 42, dsName: "orders" }])
  expect(r.code, r.stdout + r.stderr).toBe(0)
  expect(JSON.parse(r.stdout).data).toMatchObject({ executed: false })
  expect(r.requests.filter((request) => request.path === deletePath)).toEqual([])
})
