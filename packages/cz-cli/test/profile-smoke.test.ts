import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execute } from "../src/execute.ts"

function firstJson(output: string) {
  return JSON.parse(output.trim().split("\n")[0] ?? "{}") as Record<string, any>
}

test("profile commands do not emit success after PROFILE_NOT_FOUND", async () => {
  const previousHome = process.env.HOME
  const previousTestHome = process.env.CLICKZETTA_TEST_HOME
  const home = mkdtempSync(join(tmpdir(), "cz-profile-smoke-"))
  mkdirSync(join(home, ".clickzetta"), { recursive: true })
  process.env.HOME = home
  process.env.CLICKZETTA_TEST_HOME = home
  try {
    const detail = await execute("profile detail foo")
    const use = await execute("profile use foo")
    const remove = await execute("profile delete foo")
    const update = await execute("profile update foo workspace w2")

    expect(detail.exitCode).toBe(1)
    expect(firstJson(detail.output).error.code).toBe("PROFILE_NOT_FOUND")
    expect(detail.output).not.toContain("\"is_default\"")

    expect(use.exitCode).toBe(1)
    expect(firstJson(use.output).error.code).toBe("PROFILE_NOT_FOUND")
    expect(use.output).not.toContain("set as default")

    expect(remove.exitCode).toBe(1)
    expect(firstJson(remove.output).error.code).toBe("PROFILE_NOT_FOUND")
    expect(remove.output).not.toContain("deleted successfully")

    expect(update.exitCode).toBe(1)
    expect(firstJson(update.output).error.code).toBe("PROFILE_NOT_FOUND")
    expect(update.output).not.toContain("INTERNAL_ERROR")
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousTestHome === undefined) delete process.env.CLICKZETTA_TEST_HOME
    else process.env.CLICKZETTA_TEST_HOME = previousTestHome
    await Bun.$`rm -rf ${home}`
  }
})

test.skipIf(process.platform === "win32")("profile login-url --open reports the opener status and always prints the URL", () => {
  const home = mkdtempSync(join(tmpdir(), "cz-profile-browser-"))
  const configDir = join(home, ".clickzetta")
  const argsFile = join(home, "browser-args")
  const opener = process.platform === "darwin" ? "open" : "xdg-open"
  const url = "https://example.uat-accounts.clickzetta.com"
  try {
    mkdirSync(configDir)
    writeFileSync(join(configDir, "profiles.toml"), '[profiles.test]\nservice = "uat-api.clickzetta.com"\n')
    writeFileSync(
      join(home, opener),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$CZ_TEST_BROWSER_ARGS"\nexit "$CZ_TEST_BROWSER_EXIT"\n',
      { mode: 0o755 },
    )

    for (const status of [0, 1]) {
      const result = Bun.spawnSync(
        [process.execPath, "./src/main.ts", "profile", "login-url", "test", "--tenant-name", "example", "--open", "--format", "json"],
        {
          cwd: join(import.meta.dir, ".."),
          env: {
            ...process.env,
            HOME: home,
            CLICKZETTA_TEST_HOME: home,
            PATH: home,
            CZ_TEST_BROWSER_ARGS: argsFile,
            CZ_TEST_BROWSER_EXIT: String(status),
          },
        },
      )
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(firstJson(result.stdout.toString())).toMatchObject({ data: { web_login_url: url, opened: status === 0 } })
      expect(readFileSync(argsFile, "utf-8")).toBe(`${url}\n`)
      rmSync(argsFile)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
