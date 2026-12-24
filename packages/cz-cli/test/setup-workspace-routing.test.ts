import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const account = "acct.accounts.clickzetta.com"
const central = "api.clickzetta.com"
const regional = "ap-shanghai-tencentcloud.api.clickzetta.com"
const studio = "https://selected.ap-shanghai-tencentcloud.app.clickzetta.com/ide"
const catalog = "/clickzetta-portal/account/getAccountInstanceList"
const workspaces = "/ide-authority/v1/workspace/listUserWorkspaces"
const token = `header.${Buffer.from(JSON.stringify({ userId: 7, accountId: 9 })).toString("base64url")}.signature`
const instance = { id: 42, name: "selected", serviceId: 1, cspId: 5, regionId: 6 }
const catalogRow = { name: instance.name, cspId: instance.cspId, regionId: instance.regionId, url: studio }
const workspaceRows = [
  { workspaceName: "alpha", workspaceId: 123, projectId: 8 },
  { workspaceName: "beta", workspaceId: 456, projectId: 9, defaultSchemaName: "workspace_default" },
]

async function signIn(options: {
  service?: string
  gateway?: string
  rows?: unknown[]
  centralWorkspaces?: boolean
  redirect?: "gateway-workspace" | "catalog" | "workspace"
  workspace?: string
  emptySchemas?: boolean
} = {}) {
  const home = mkdtempSync(join(tmpdir(), "cz-setup-workspace-routing-"))
  const requestFile = join(home, "requests.jsonl")
  try {
    const gateway = options.gateway ?? central
    const responses = {
      "GET /one-combo-api/configCenter/script/getApolloConfig": {
        meta: `__clickzettaFeConsoleMeta__ = ${JSON.stringify({ apiGateway: `https://${gateway}` })}`,
      },
      "POST /login": { data: { token, instanceId: instance.id } },
      "POST /clickzetta-portal/user/loginSingle": { data: { token, instanceId: instance.id } },
      "GET /clickzetta-portal/service/serviceInstanceList": {
        data: [instance, { ...instance, id: 43, name: "other" }],
      },
      [`GET ${gateway}${catalog}`]: { data: options.rows ?? [catalogRow], redirect: options.redirect === "catalog" },
      [`POST ${workspaces}`]: {
        data: options.centralWorkspaces ? workspaceRows : [],
        redirect: options.redirect === "gateway-workspace",
      },
      [`POST ${regional}${workspaces}`]: { data: workspaceRows, redirect: options.redirect === "workspace" },
      "POST /clickzetta-groot/api/v1/entity/centre/schema/list": { data: options.emptySchemas ? [] : [{ name: "public" }] },
      "POST /clickzetta-lakeconsole/api/v1/vcluster/centre/list": { data: [{ name: "DEFAULT" }] },
    }
    // Exercise the CLI and SDK up to fetch without opening a socket or contacting a public host.
    const program = `
      import { appendFileSync } from "node:fs"
      const responses = ${JSON.stringify(responses)}
      globalThis.fetch = Object.assign(async (input, init) => {
        const request = new Request(input, init)
        const url = new URL(request.url)
        const path = url.pathname.replace(/^\\/accounts\\/acct(?=\\/)/, "")
        const response = responses[request.method + " " + url.host + path] ?? responses[request.method + " " + path]
        appendFileSync(${JSON.stringify(requestFile)}, JSON.stringify({
          host: url.host, path, token: request.headers.get("x-clickzetta-token"), redirect: request.redirect,
          body: path === ${JSON.stringify(workspaces)} ? await request.json() : undefined,
        }) + "\\n")
        if (!response) return new Response(null, { status: 404 })
        if (response.redirect) {
          if (request.redirect === "error") throw new TypeError("Unexpected redirect")
          return Response.redirect("https://unexpected.test/redirected", 307)
        }
        if (response.meta) return new Response(response.meta)
        return Response.json({ code: 0, data: response.data })
      }, { preconnect: () => {} })
      process.argv.splice(1, 0, "src/main.ts")
      await import("./src/main.ts")
    `
    const child = Bun.spawn([
      process.execPath, "--eval", program, "--", "auth", "login", "test", "--format", "json",
      "--username", "user", "--password", "test-password", "--account-name", "acct",
      "--service", options.service ?? account, "--instance", instance.name,
      ...(options.workspace ? ["--workspace", options.workspace] : []),
    ], {
      cwd: join(import.meta.dir, ".."),
      env: { HOME: home, CLICKZETTA_TEST_HOME: home, CLICKZETTA_DISABLE_AUTOUPDATE: "1", OTEL_SDK_DISABLED: "true" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect(stdout, stderr).not.toBe("")
    const requests = (await Bun.file(requestFile).text()).trim().split("\n").map((line) => JSON.parse(line) as {
      host: string; path: string; token: string | null; redirect: string; body?: unknown
    })
    const profile = Bun.file(join(home, ".clickzetta", "profiles.toml"))
    return { result: JSON.parse(stdout.trim()), code, requests, profile: await profile.exists() ? await profile.text() : undefined }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test("discovers workspaces on the selected instance's known regional API after an empty central result", async () => {
  const result = await signIn({ rows: [{ ...catalogRow, name: "other" }, catalogRow] })
  expect(result.result).toMatchObject({ step: "workspace", options: [{ value: "alpha" }, { value: "beta" }] })
  expect(result.requests.filter((request) => request.path === catalog || request.path === workspaces)).toMatchObject([
    { host: central, path: workspaces, token, body: { forWrite: "true", tenantId: 9, userId: 7 } },
    { host: central, path: catalog, token },
    { host: regional, path: workspaces, token, body: { forWrite: "true", tenantId: 9, userId: 7 } },
  ])
  expect(result.requests.filter((request) => request.host === regional)).toHaveLength(1)
})

test("saves the regional API in the completed profile and uses the workspace schema as a fallback", async () => {
  const result = await signIn({ workspace: "beta", emptySchemas: true })
  expect(result.code).toBe(0)
  expect(result.result.data).toMatchObject({ step: "complete", instance: "selected", workspace: "beta", schema: "workspace_default" })
  expect(result.profile).toContain(`service = "${regional}"`)
  expect(result.requests.filter((request) => request.path === "/login" || request.path === "/clickzetta-portal/user/loginSingle"))
    .toMatchObject([{ host: account, path: "/login" }])
})

test.each([
  { url: "https://selected.ap-shanghai-tencentcloud.app.clickzetta.com.example.org/ide" },
  { url: "https://selected.ap-shanghai-tencentcloud.app.clickzetta.com@evil.example/ide" },
  { url: "http://selected.ap-shanghai-tencentcloud.app.clickzetta.com/ide" },
  { url: "https://selected.ap-shanghai-tencentcloud.app.clickzetta.com:9443/ide" },
  { url: "https://other.ap-shanghai-tencentcloud.app.clickzetta.com/ide" },
  { url: "https://selected.unknown-region.app.clickzetta.com/ide" },
  { url: "https://selected.ap-southeast-1-aws.app.singdata.com/ide" },
  { regionId: 123 },
  { cspId: 123 },
])("ignores catalog entries that do not establish a trusted route %j", async (row) => {
  const result = await signIn({ rows: [{ ...catalogRow, ...row }] })
  expect(result.result.error.code).toBe("SETUP_DISCOVERY_FAILED")
  expect(result.requests.filter((request) => request.path === workspaces || request.path === catalog)
    .map((request) => request.host)).toEqual([central, central])
})

test.each([
  [{ service: account, centralWorkspaces: true }, central],
  [{ service: central }, central],
  [{ service: regional }, regional],
  [{ service: "acct.uat-accounts.clickzetta.com", gateway: "uat-api.clickzetta.com" }, "uat-api.clickzetta.com"],
  [{ service: "https://studio.example/accounts/acct", gateway: "studio.example" }, "studio.example"],
] as const)("keeps workspace discovery on the original endpoint %j", async (options, expected) => {
  const result = await signIn(options)
  expect(result.requests.filter((request) => request.path === catalog)).toHaveLength(0)
  expect(result.requests.filter((request) => request.path === workspaces).map((request) => request.host)).toEqual([expected])
})

test("rejects an initial Accounts gateway workspace redirect before fallback or profile creation", async () => {
  const result = await signIn({ redirect: "gateway-workspace", workspace: "beta" })
  expect(result.code).toBe(1)
  expect(result.requests.find((request) => request.path === workspaces)).toMatchObject({
    host: central, redirect: "error", token,
  })
  expect(result.requests.some((request) => request.path === catalog || request.host === regional)).toBe(false)
  expect(result.profile).toBeUndefined()
}, 15_000)

test.each(["catalog", "workspace"] as const)("rejects an authenticated %s redirect", async (redirect) => {
  const result = await signIn({ redirect })
  expect(result.code).toBe(1)
  const request = redirect === "catalog" ? { host: central, path: catalog } : { host: regional, path: workspaces }
  expect(result.requests).toContainEqual(expect.objectContaining({ ...request, redirect: "error", token }))
}, 15_000)
