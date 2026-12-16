import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sqlSuccess, studioOk } from "./support/cz-fixtures.js"

const home = mkdtempSync(join(tmpdir(), "cz-sql-stdin-"))
const sqlFile = join(home, "input.sql")
const requestFile = join(home, "requests.jsonl")
const submitPath = "/lh/submitJob"
const literalContent = Array.from({ length: 512 }, (_, index) => `item-${index} `).join("")

await Bun.write(join(home, ".clickzetta", "profiles.toml"), `
[profiles.test]
service = "http://studio.test"
protocol = "http"
instance = "inst"
workspace = "ws"
pat = "test-pat"
`)
await Bun.write(join(home, "responses.json"), JSON.stringify({
  "/clickzetta-portal/user/loginSingle": {
    status: 200,
    body: JSON.stringify(studioOk({ token: "test-token", instanceId: 11, userId: 7, expireTime: 3_600_000 })),
  },
  [submitPath]: { status: 200, body: JSON.stringify(sqlSuccess(["value"], [[1]])) },
}))

afterAll(() => rmSync(home, { recursive: true, force: true }))

async function runSql(args: string[], input = "") {
  await Bun.write(requestFile, "")
  const child = Bun.spawn([
    process.execPath, "--preload", "./test/fixtures/studio-cli-transport.ts", "src/main.ts",
    "sql", "--profile", "test", "--format", "json", "--sync", "--no-limit", ...args,
  ], {
    cwd: join(import.meta.dir, ".."),
    env: { HOME: home, CLICKZETTA_TEST_HOME: home, CLICKZETTA_DISABLE_AUTOUPDATE: "1" },
    stdin: Buffer.from(input, "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const queries = (await Bun.file(requestFile).text()).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { path: string; body: string })
    .filter((request) => request.path === submitPath)
    .map((request) => (JSON.parse(request.body) as { jobDesc: { sqlJob: { query: string[] } } }).jobDesc.sqlJob.query)
  return { code, stdout, stderr, queries }
}

for (const statement of ["SELECT", "CREATE TASK"] as const) {
  for (const length of [4095, 4096, 4097]) {
    test(`${statement} submits the same ${length}-byte literal from positional, -f, and --stdin input`, async () => {
      const literal = literalContent.slice(0, length - 3) + "END"
      const sql = `${statement === "SELECT" ? "SELECT" : "CREATE TASK cz_e2e_sql_stdin AS SELECT"} '${literal}' AS value`
      const flags = statement === "SELECT" ? [] : ["--write"]
      await Bun.write(sqlFile, sql)

      for (const [args, input] of [
        [[sql, "--stdin"], "SELECT 2"],
        [["-f", sqlFile, "--stdin"], "SELECT 3"],
        [["--stdin"], sql],
      ] as const) {
        const result = await runSql([...flags, ...args], input)
        expect(result.code, result.stdout + result.stderr).toBe(0)
        expect(result.queries).toEqual([[sql + "\n;"]])
      }
    })
  }
}

test("implicit piped input preserves a UTF-8 character across the 4096-byte boundary", async () => {
  const prefix = "SELECT '"
  const sql = prefix + literalContent.slice(0, 4095 - prefix.length) + "界 and the end' AS value"
  const result = await runSql([], sql)
  expect(result.code, result.stdout + result.stderr).toBe(0)
  expect(result.queries).toEqual([[sql + "\n;"]])
})

test("empty stdin reaches EOF and reports that there are no statements", async () => {
  const result = await runSql(["--stdin"])
  expect(result.code, result.stdout + result.stderr).toBe(2)
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: "USAGE_ERROR", message: "No SQL statements found." })
  expect(result.queries).toEqual([])
})
