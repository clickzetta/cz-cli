import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const regionPath = "/clickzetta-portal/service/serviceRegionList"
const vclusterPath = "/clickzetta-lakeconsole/api/v1/vcluster/centre/list"
const instanceRows = [
  { instanceName: "instance-a", instanceId: 11, cspId: 1, regionId: 1 },
  { instanceName: "instance-b", instanceId: 12, cspId: 2, regionId: 1 },
  { instanceName: "instance-c", instanceId: 13, cspId: 1, regionId: 99 },
  { instanceName: "instance-d", instanceId: 14, cspId: 3, regionId: 1 },
  { instanceName: "instance-e", instanceId: 15, cspId: 4, regionId: 1 },
  { instanceName: "instance-f", instanceId: 16, cspId: 1, regionId: 2 },
  { instanceName: "instance-g", instanceId: 17, cspId: 5 },
]
let home: string

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "cz-login-picker-")) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

async function loginCommand(args: string[], instances = instanceRows) {
  const token = `header.${Buffer.from(JSON.stringify({ userId: 1, accountId: 3 })).toString("base64url")}.signature`
  const response = (data: unknown, code: number | string = 0, status = 200) => ({ status, body: JSON.stringify({ code, data }) })
  await Bun.write(join(home, "responses.json"), JSON.stringify({
    "/accounts/one-combo-api/configCenter/script/getApolloConfig": {
      status: 200, body: 'window.__clickzettaFeConsoleMeta__ = {"apiGateway":"studio.test"}',
    },
    "/accounts/login": response({ token }),
    "/clickzetta-portal/service/serviceInstanceList?accountId=3": response(instances.map((row) => ({ ...row, serviceId: 1 }))),
    [`${regionPath}?cspId=1`]: response([{ id: 1, name: "Shanghai" }, { id: 2, name: " " }]),
    [`${regionPath}?cspId=2`]: response([{ id: "1", name: "Singapore" }], "200"),
    [`${regionPath}?cspId=3`]: response(null, 503, 503),
    [`${regionPath}?cspId=4`]: response([{ id: 1, name: "Untrusted region" }], 403),
    "/ide-authority/v1/workspace/listUserWorkspaces": response([{ workspaceName: "ws", workspaceId: "9", projectId: 10 }]),
    "/clickzetta-groot/api/v1/entity/centre/schema/list": response([{ entityName: "public" }]),
    [vclusterPath]: response([{ code: "DEFAULT" }]),
  }))
  return [
    process.execPath, "--preload", "./test/fixtures/studio-cli-transport.ts", "./src/main.ts", "login", "picker",
    "--username", "u", "--service", "http://studio.test/accounts", "--format", "json", ...args,
  ]
}

function loginOptions() {
  return {
    cwd: join(import.meta.dir, ".."),
    env: { HOME: home, CLICKZETTA_TEST_HOME: home, CLICKZETTA_DISABLE_AUTOUPDATE: "1" },
    timeout: 8_000,
  }
}

async function requests() {
  return (await Bun.file(join(home, "requests.jsonl")).text()).trim().split("\n").map((line) => JSON.parse(line) as {
    path: string
    search: string
    method: string
    body: string
  })
}

test.skipIf(process.platform === "win32").each([
  { label: "picker", args: ["--account-name", "acct"], instances: instanceRows },
  { label: "explicit instance", args: ["--account-name", "acct", "--instance", "instance-b"], instances: instanceRows },
  { label: "account-name match", args: ["--account-name", "instance-b"], instances: instanceRows },
  { label: "single instance", args: ["--account-name", "acct"], instances: instanceRows.filter((row) => row.instanceId === 12) },
])("interactive password login preserves the instance identity via $label", async ({ label, args, instances }) => {
  const inputs = [
    { prompt: "Password:", value: "p\r" },
    ...(label === "picker" ? [{ prompt: "Choose instance", value: "\x1b[B\r" }] : []),
    { prompt: "Record LLM inputs/outputs", value: "\x1b[C\r" },
  ]
  const decoder = new TextDecoder()
  let output = ""
  let index = 0
  const child = Bun.spawn(await loginCommand(args, instances), {
    ...loginOptions(),
    terminal: {
      data(terminal, bytes) {
        output += decoder.decode(bytes, { stream: true })
        const input = inputs[index]
        if (!input || !output.includes(input.prompt)) return
        index++
        terminal.write(input.value)
      },
    },
  })

  try {
    expect(await child.exited, Bun.stripANSI(output)).toBe(0)
    expect(index).toBe(inputs.length)
    const sent = await requests()
    const catalogs = sent.filter((request) => request.path === regionPath)
    if (label === "picker") {
      expect(output).toContain("instance-a (Shanghai)")
      expect(output).toContain("instance-b (Singapore)")
      for (const name of ["instance-c", "instance-d", "instance-e", "instance-f", "instance-g"]) {
        expect(output).toContain(name)
        expect(output).not.toContain(`${name} (`)
      }
      expect(catalogs.map((request) => `${request.method} ${request.search}`).toSorted()).toEqual(
        [1, 2, 3, 4].map((id) => `GET ?cspId=${id}`),
      )
    }
    if (label !== "picker") {
      expect(output).not.toContain("Choose instance")
      expect(catalogs).toEqual([])
    }
    expect(JSON.parse(sent.find((request) => request.path === vclusterPath)!.body)).toMatchObject({ instanceId: 12 })
    expect(await Bun.file(join(home, ".clickzetta", "profiles.toml")).text()).toContain('instance = "instance-b"')
  } finally {
    child.terminal?.close()
  }
}, 12_000)

test("non-interactive password login keeps raw instance choices and skips the region catalog", async () => {
  const child = Bun.spawn(await loginCommand(["--password", "p", "--account-name", "acct"]), {
    ...loginOptions(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  expect(exitCode, stdout + stderr).toBe(1)
  expect(JSON.parse(stdout).options).toMatchObject(instanceRows.map((row) => ({ label: row.instanceName, value: row.instanceName })))
  expect((await requests()).some((request) => request.path === regionPath)).toBe(false)
})
