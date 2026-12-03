import { beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import { onPath, requireTestHome, sqlSuccess, stubStudioContext } from "./support/cz-fixtures.js"

const { execute } = await import("../src/execute.ts")
const email = "alice@example.invalid"
const maskedEmail = "a***@example.invalid"

beforeEach(async () => {
  stubStudioContext()
  await Bun.write(join(requireTestHome(), ".clickzetta", "profiles.toml"), [
    'default_profile = "test"',
    "[profiles.test]",
    'pat = "pat"',
    'service = "uat-api.clickzetta.com"',
    'instance = "inst"',
    'workspace = "ws0"',
  ].join("\n"))
  onPath("/lh/submitJob", () => sqlSuccess(["email", "label"], [[email, "sample"]]))
})

test("SQL result masking defaults on for each invocation", async () => {
  const raw = await execute("sql", ["--no-mask", "SELECT 1"])
  expect(raw.exitCode).toBe(0)
  expect(JSON.parse(raw.output).rows).toEqual([[email, "sample"]])

  const masked = await execute("sql", ["SELECT 1"])
  expect(masked.exitCode).toBe(0)
  expect(JSON.parse(masked.output).rows).toEqual([[maskedEmail, "sample"]])
})

test("SQL field selection reads the rendered result value", async () => {
  const masked = await execute("sql", ["SELECT 1", "--field", "email"])
  expect(masked.exitCode).toBe(0)
  expect(masked.output.trim()).toBe(maskedEmail)

  const raw = await execute("sql", ["SELECT 1", "--field", "email", "--no-mask"])
  expect(raw.exitCode).toBe(0)
  expect(raw.output.trim()).toBe(email)
})

test("SQL batch applies the masking choice to every result", async () => {
  for (const [flags, value] of [[[], maskedEmail], [["--no-mask"], email]] as const) {
    const result = await execute("sql --batch", ["SELECT 1; SELECT 2", ...flags])
    expect(result.exitCode).toBe(0)
    expect(result.output.trim().split("\n").map((line) => JSON.parse(line).rows)).toEqual([
      [[value, "sample"]],
      [[value, "sample"]],
    ])
  }
})

test("SQL batch with masking disabled emits only the selected field", async () => {
  const result = await execute("sql --batch --no-mask --field label", ["SELECT 1; SELECT 2"])
  expect(result.exitCode).toBe(0)
  expect(result.output.trim().split("\n")).toEqual(["sample", "sample"])
})

test("SQL CSV output honors the masking choice", async () => {
  const result = await execute("sql --format csv", ["SELECT 1", "--no-mask"])
  expect(result.exitCode).toBe(0)
  expect(result.output.trim().split("\n")).toEqual(["email,label", `${email},sample`])
})

test("job result rejects the SQL-only opt-out and keeps masking", async () => {
  const rejected = await execute("job result synthetic-job --no-mask")
  expect(rejected.exitCode).toBe(2)
  expect(JSON.parse(rejected.output).error).toMatchObject({ code: "USAGE_ERROR", message: expect.stringContaining("mask") })

  onPath("/lh/getJob", () => sqlSuccess(["email"], [[email]]))
  const masked = await execute("job result synthetic-job")
  expect(masked.exitCode).toBe(0)
  expect(JSON.parse(masked.output).rows).toEqual([[maskedEmail]])
})
