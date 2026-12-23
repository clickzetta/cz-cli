import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const cwd = new URL("..", import.meta.url).pathname
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cz-register-"))
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

function cliEnv(overrides: Record<string, string> = {}) {
  return { ...process.env, CLICKZETTA_TEST_HOME: home, CZ_PROFILE: "", DISPLAY: "", WAYLAND_DISPLAY: "", ...overrides }
}

function cli(args: string[], env?: Record<string, string>) {
  const result = Bun.spawnSync([process.execPath, "./src/main.ts", ...args], {
    cwd, env: cliEnv(env), stdin: "ignore", timeout: 7000,
  })
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

async function terminalCli(args: string[], inputs: { prompt: string; value: string }[]) {
  let output = ""
  let index = 0
  const decoder = new TextDecoder()
  const child = Bun.spawn([process.execPath, "./src/main.ts", ...args], {
    cwd,
    env: cliEnv(),
    timeout: 8000,
    terminal: {
      data(terminal, bytes) {
        output += decoder.decode(bytes, { stream: true })
        const input = inputs[index]
        if (input && output.includes(input.prompt)) {
          index++
          terminal.write(`${input.value}\r`)
        }
      },
    },
  })
  try {
    return { exitCode: await child.exited, output, promptsAnswered: index }
  } finally {
    child.terminal?.close()
  }
}

describe("auth register with no profiles", () => {
  test("returns a public sign-up URL and the documented credential command provisions the first profile", () => {
    const profileFile = join(home, ".clickzetta", "profiles.toml")
    const registration = cli(["auth", "register", "trial", "--partition", "cn", "--no-open"])
    expect(registration.exitCode).toBe(0)
    const payload = JSON.parse(registration.stdout)
    expect(payload.data).toMatchObject({
      registered_flow: "browser",
      register_url: "https://accounts.clickzetta.com/register?ref=cz-cli",
      partition: "cn",
      browser_opened: false,
      next_steps: [
        "cz-cli auth login trial --credential <base64_string>",
        "cz-cli auth login trial --partition cn",
      ],
    })
    expect(payload.ai_message).toContain("own terminal")
    expect(existsSync(profileFile)).toBe(false)

    const secret = "synthetic-quickstart-secret"
    const credential = Buffer.from(JSON.stringify({ instanceName: "trial-instance", workspaceName: "quick_start", accessToken: secret })).toString("base64")
    const login = cli(["auth", "login", "trial", "--credential", credential])
    expect(login.exitCode).toBe(0)
    expect(JSON.parse(login.stdout).data).toMatchObject({ logged_in: true, profile_name: "trial", workspace: "quick_start" })
    expect(login.stdout + login.stderr).not.toContain(secret)
    expect(login.stdout + login.stderr).not.toContain(credential)
    expect(readFileSync(profileFile, "utf8")).toContain('[profiles.trial]')
    expect(existsSync(`${profileFile}.lock`)).toBe(false)
  })

  test("preserves custom endpoints and query parameters and scopes OAuth to an explicitly selected partition", () => {
    const custom = cli(["auth", "register", "--register-url", "accounts.example.test:8443?ref=one&ref=two", "--no-open"])
    expect(custom.exitCode).toBe(0)
    expect(JSON.parse(custom.stdout).data).toMatchObject({
      register_url: "https://accounts.example.test:8443/register?ref=one&ref=two",
      partition: null,
      next_steps: expect.arrayContaining(["cz-cli auth login default --oauth-url <oauth-issuer>"]),
    })

    const url = "http://accounts.example.test/en/join/?from=a%20b&next=%2Fworkspace#start"
    const explicit = cli(["auth", "register", "trial", "--register-url", url, "--partition", "intl", "--no-open"])
    expect(explicit.exitCode).toBe(0)
    expect(JSON.parse(explicit.stdout).data).toMatchObject({
      register_url: url,
      partition: "intl",
      next_steps: expect.arrayContaining(["cz-cli auth login trial --partition intl"]),
    })
  })

  test.each(["file:///tmp/register", "https://name:placeholder@accounts.example.test/register", "https://", "javascript:123"])(
    "rejects invalid or credential-bearing registration targets",
    (url) => {
      const result = cli(["auth", "register", "--register-url", url, "--no-open"])
      expect(result.exitCode).toBe(1)
      expect(JSON.parse(result.stdout).error.code).toBe("INVALID_REGISTER_URL")
      expect(result.stdout + result.stderr).not.toContain(url)
    },
  )

  test("returns structured guidance for a missing target without waiting for input", () => {
    const result = cli(["auth", "register"])
    expect(result.exitCode).toBe(1)
    const payload = JSON.parse(result.stdout)
    expect(payload.error.code).toBe("PARTITION_REQUIRED")
    expect(payload.ai_message).toContain("browser")
    expect(payload.next_steps).toContain("cz-cli auth register --partition intl --no-open")
  })

  test("keeps NO_PROFILE JSON and gives useful login commands in text output", () => {
    const noProfile = cli(["workspace", "list", "--format", "text"])
    expect(noProfile.exitCode).toBe(1)
    const payload = JSON.parse(noProfile.stdout)
    expect(payload.error).toMatchObject({
      code: "NO_PROFILE",
      next_step: "cz-cli auth login prod --partition cn",
      next_steps: expect.arrayContaining([
        "cz-cli auth login prod --partition cn",
        "cz-cli auth login prod --partition intl",
        "cz-cli auth register --partition cn --no-open",
      ]),
      register_urls: expect.arrayContaining(["https://accounts.clickzetta.com/register?ref=cz-cli"]),
      llm_help: "cz-cli agent llm --help",
    })
    expect(payload.ai_message).toContain("which site they use")

    const noName = cli(["auth", "login", "--format", "text"])
    expect(noName.exitCode).toBe(1)
    expect(noName.stdout).toContain("ERROR SESSION_NAME_REQUIRED")
    expect(noName.stdout).toContain("cz-cli auth login company-prod --partition cn")

    const noTarget = cli(["auth", "login", "trial"])
    expect(noTarget.exitCode).toBe(1)
    expect(JSON.parse(noTarget.stdout)).toMatchObject({
      error: { code: "LOGIN_TARGET_REQUIRED", message: expect.stringContaining("--oauth-url <oauth-issuer>") },
      ai_message: expect.stringContaining("--credential <base64_string>"),
    })
  })

  test.skipIf(process.platform === "win32").each([
    ["CLI", ["./src/main.ts", "workspace", "list", "--format", "text"]],
    ["runtime", ["-e", 'import { main } from "./src/bootstrap/runtime.ts"; process.exit(await main(["workspace", "list"], true))']],
  ])("writes %s NO_PROFILE recovery to stdout with redirected stdin and terminal stderr", async (_label, args) => {
    const stdout = join(home, "stdout")
    const child = Bun.spawn([
      "/bin/sh", "-c",
      'exec </dev/null > "$CZ_REGISTER_STDOUT"; test ! -t 0 && test -t 2 || exit 99; exec "$@"',
      "sh", process.execPath, ...args,
    ], {
      cwd,
      env: cliEnv({ CZ_REGISTER_STDOUT: stdout }),
      timeout: 8000,
      terminal: { data() {} },
    })
    try {
      expect(await child.exited).toBe(1)
      expect(await Bun.file(stdout).json()).toMatchObject({
        error: { code: "NO_PROFILE", next_step: "cz-cli auth login prod --partition cn" },
      })
    } finally {
      child.terminal?.close()
    }
  }, 12000)

  test.skipIf(process.platform === "win32")("lets a terminal user pick a partition and enter a masked credential", async () => {
    const credential = Buffer.from(JSON.stringify({ instanceName: "trial-instance", accessToken: "synthetic-terminal-secret" })).toString("base64")
    const result = await terminalCli(["auth", "register", "terminal-trial", "--no-open"], [
      { prompt: "Where do you want to register?", value: "" },
      { prompt: "paste your quickstart credential here", value: credential },
    ])
    expect(result.exitCode).toBe(0)
    expect(result.promptsAnswered).toBe(2)
    expect(result.output).toContain("https://accounts.clickzetta.com/register?ref=cz-cli")
    expect(result.output).not.toContain(credential)
    expect(result.output).not.toContain("synthetic-terminal-secret")
    expect(readFileSync(join(home, ".clickzetta", "profiles.toml"), "utf8")).toContain("[profiles.terminal-trial]")
  }, 12000)

  test.skipIf(process.platform === "win32")("uses the origin of a custom OAuth URL entered after sign-up", async () => {
    const result = await terminalCli([
      "auth", "register", "terminal-trial", "--register-url", "https://accounts.example.test/join", "--no-open",
    ], [
      { prompt: "paste your quickstart credential here", value: "" },
      // OAuth rejects plaintext discovery before making any request.
      { prompt: "OAuth issuer for this deployment", value: "http://localhost:9/api" },
    ])
    expect(result.exitCode).toBe(1)
    expect(result.promptsAnswered).toBe(2)
    expect(result.output).toContain("https://accounts.example.test/join")
    expect(result.output).toContain("OAUTH_HTTP_REQUEST_FORBIDDEN")
    expect(existsSync(join(home, ".clickzetta", "profiles.toml"))).toBe(false)
  }, 12000)

  test.skipIf(process.platform !== "linux")("reports skipped, successful, failed and slow browser launches within the CLI call", () => {
    const opener = join(home, "xdg-open")
    const opened = join(home, "opened-url")
    writeFileSync(opener, '#!/bin/sh\nprintf "%s\\n" "$@" > "$CZ_REGISTER_OPENED"\n', { mode: 0o700 })
    const env = { PATH: home, DISPLAY: ":99", CZ_REGISTER_OPENED: opened }
    const args = ["auth", "register", "--partition", "intl"]
    const expectedUrl = "https://accounts.singdata.com/register?ref=cz-cli"
    for (const result of [cli([...args, "--no-open"], env), cli(args, { ...env, DISPLAY: "" })]) {
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout).data).toMatchObject({ browser_opened: false, register_url: expectedUrl })
      expect(existsSync(opened)).toBe(false)
    }

    const url = "https://accounts.example.test/register?a=1&b=2"
    const success = cli(["auth", "register", "--register-url", url], env)
    expect(success.exitCode).toBe(0)
    expect(JSON.parse(success.stdout).data.browser_opened).toBe(true)
    expect(readFileSync(opened, "utf8")).toBe(`${url}&ref=cz-cli\n`)

    for (const command of ["exit 1", "exec /bin/sleep 3"]) {
      writeFileSync(opener, `#!/bin/sh\n${command}\n`)
      const result = cli(args, env)
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout).data).toMatchObject({ browser_opened: false, register_url: expectedUrl })
    }
    unlinkSync(opener)
    const missing = cli(args, env)
    expect(missing.exitCode).toBe(0)
    expect(JSON.parse(missing.stdout).data).toMatchObject({ browser_opened: false, register_url: expectedUrl })
  }, 15000)

  test("MCP guides a zero-profile caller without starting an agent session", async () => {
    const client = new Client({ name: "registration-test", version: "1.0.0" })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["./src/main.ts", "mcp", "serve"],
      cwd,
      env: cliEnv(),
      stderr: "pipe",
    })
    try {
      await client.connect(transport, { timeout: 8000 })
      const result = await client.callTool({ name: "cz", arguments: { prompt: "List workspaces" } }, undefined, { timeout: 8000 })
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{
        type: "text",
        text: expect.stringContaining("NOT_CONFIGURED (no_profile)"),
      }])
      expect(JSON.stringify(result.content)).toContain("cz-cli auth register --partition cn --no-open")
      expect(JSON.stringify(result.content)).toContain("--credential <base64_string>")
    } finally {
      await client.close()
    }
  }, 20000)
})
