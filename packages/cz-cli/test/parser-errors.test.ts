import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCli } from "../src/cli"
import { commandGroup } from "../src/command-group"
import { isParserError } from "../src/usage-error"

test("runtime errors named YError are not parser diagnostics", async () => {
  const error = new Error("Not enough arguments following: join")
  error.name = "YError"
  expect(isParserError(error, undefined)).toBe(false)
  for (const grouped of [false, true]) {
    const cli = createCli(["probe"])
    const target = grouped ? commandGroup(cli, "probe") : cli
    target.command("probe", "", () => {}, async () => { throw error })
    await expect(target.parseAsync()).rejects.toBe(error)
  }
})

test("top-level arity errors use the usage envelope and exit code", async () => {
  const child = Bun.spawn([process.execPath, "src/main.ts", "sql", "SELECT 1", "--variable"], {
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "pipe", stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  expect(code, stdout + stderr).toBe(2)
  expect(JSON.parse(stdout).error.code).toBe("USAGE_ERROR")
})

const validJoin = "101:orders.user_id=202:users.id@n:1"
test.each([
  { label: "empty join value", args: ["--domain-id", "55", "--join", ""], message: "--join item 1" },
  { label: "empty second join value", args: ["--domain-id", "55", "--join", validJoin, "--join", ""], message: "--join item 2" },
  { label: "missing join value", args: ["--domain-id", "55", "--join"], message: "Not enough arguments following: join" },
  { label: "invalid relation", args: ["--domain-id", "55", "--join", "101:orders.user_id=202:users.id@n:n"], message: "relation must be one of" },
  { label: "invalid left dataset ID", args: ["--domain-id", "55", "--join", "0:orders.user_id=202:users.id@n:1"], message: "left datasetId must be a positive integer" },
  { label: "invalid right dataset ID", args: ["--domain-id", "55", "--join", "101:orders.user_id=2.5:users.id@n:1"], message: "right datasetId must be a positive integer" },
  { label: "invalid domain ID", args: ["--domain-id", "0", "--join", validJoin], message: "--domain-id must be a positive integer" },
  { label: "valid join", args: ["--domain-id", "55", "--join", validJoin], message: undefined },
])("domain joins apply with no profile handles $label", async ({ args, message }) => {
  const home = mkdtempSync(join(tmpdir(), "cz-join-no-profile-"))
  try {
    const child = Bun.spawn([
      process.execPath, "src/main.ts", "analytics-agent", "domain", "joins", "apply", "--format", "json", ...args,
    ], {
      cwd: join(import.meta.dir, ".."),
      env: { HOME: home, CLICKZETTA_TEST_HOME: home, CLICKZETTA_DISABLE_AUTOUPDATE: "1" },
      stdout: "pipe", stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect(code, stdout + stderr).toBe(message ? 2 : 1)
    const output = JSON.parse(stdout)
    expect(output.error.code).toBe(message ? "USAGE_ERROR" : "NO_PROFILE")
    if (message) expect(output.error.message).toContain(message)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test.each([
  { args: ["sql", "SELECT 1"], flag: "params", missing: "--variable" },
  { args: ["analytics-agent", "domain", "joins", "apply", "--domain-id", "55"], flag: "param", missing: "--join" },
])("arity errors with --$flag redact diagnostics and telemetry", async ({ args, flag, missing }) => {
  const home = mkdtempSync(join(tmpdir(), "cz-parser-errors-"))
  const marker = "synthetic-param-value"
  const fragment = "synthetic-param-fragment"
  try {
    await Bun.write(join(home, "responses.json"), "{}")
    const child = Bun.spawn([
      process.execPath, "--preload", "./test/fixtures/studio-cli-transport.ts", "src/main.ts",
      ...args, `--${flag}=${marker}`, `--${fragment}=value`, missing,
    ], {
      cwd: join(import.meta.dir, ".."),
      env: {
        HOME: home,
        CLICKZETTA_TEST_HOME: home,
        CLICKZETTA_DISABLE_AUTOUPDATE: "1",
        CLICKZETTA_TEST_TELEMETRY: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect(code, stdout + stderr).toBe(2)
    const output = JSON.parse(stdout)
    expect(output.error.code).toBe("USAGE_ERROR")
    expect(output.error.message).toStartWith(`Invalid arguments with --${flag}.`)
    const log = await Bun.file(join(home, "requests.jsonl")).text()
    expect(log.trim().split("\n").map((line) => JSON.parse(line).path)).toEqual(["/v1/logs"])
    const record = JSON.parse(JSON.parse(log).body).resourceLogs[0].scopeLogs[0].logRecords[0]
    expect(record.attributes).toContainEqual({
      key: "cz_cli.command.error", value: { stringValue: output.error.message },
    })
    expect(record.attributes.filter((attr: { key: string }) => attr.key.startsWith("cz_cli.command.arg."))).toEqual([
      { key: `cz_cli.command.arg.${flag}`, value: { stringValue: "<redacted>" } },
    ])
    for (const value of [marker, fragment]) expect(stdout + stderr + log).not.toContain(value)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
