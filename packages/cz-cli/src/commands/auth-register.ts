import { spawn } from "node:child_process"
import { isCancel, password, select, text } from "@clack/prompts"
import type { Argv } from "yargs"
import { CREDENTIAL_LOGIN_COMMAND, REGISTRATION_STEPS, REGISTRATION_URLS } from "../auth-onboarding.js"
import type { GlobalArgs } from "../cli.js"
import type { Partition } from "../connection/login-target.js"
import { error, success } from "../output/index.js"
import { browserOpenCommandForPlatform } from "../util/browser.js"
import { runLogin } from "./login.js"

export function buildRegisterCommand<T>(cli: Argv<T>): Argv<T> {
  return cli.command(
    "register [name]",
    "Open sign-up for a new account and continue to login",
    (y) => y
      .positional("name", { type: "string", describe: "Name for the profile or OAuth session created after sign-up" })
      .option("partition", { choices: ["cn", "intl"] as const, describe: "Public registration partition or OAuth partition for a custom site" })
      .option("register-url", { type: "string", requiresArg: true, describe: "Custom registration URL or account console origin" })
      .option("open", { type: "boolean", default: true, describe: "Open the sign-up page. Use --no-open to print the URL without opening it." }),
    (argv) => runRegister(argv as unknown as RegisterArgs),
  )
}

interface RegisterArgs extends GlobalArgs {
  name?: string
  partition?: Partition
  "register-url"?: string
  open: boolean
}

async function runRegister(argv: RegisterArgs): Promise<void> {
  const options = { format: argv.format }
  const interactive = Boolean(process.stdin.isTTY)
  let partition = argv.partition
  let customUrl = argv["register-url"]

  if (interactive && !partition && customUrl === undefined) {
    const target = await select({
      output: process.stderr,
      message: "Where do you want to register?",
      options: [
        { label: "China (clickzetta.com)", value: "cn" },
        { label: "International (singdata.com)", value: "intl" },
        { label: "Custom registration URL", value: "custom" },
      ],
    })
    if (isCancel(target)) return error("REGISTRATION_CANCELLED", "Registration cancelled.", options)
    if (target === "custom") {
      const url = await text({
        output: process.stderr,
        message: "Registration URL",
        placeholder: "https://accounts.example.com/register",
        validate: (value) => parseWebUrl(value ?? "") ? undefined : "Enter an HTTP(S) registration URL without embedded credentials.",
      })
      if (isCancel(url)) return error("REGISTRATION_CANCELLED", "Registration cancelled.", options)
      customUrl = url
    }
    if (target !== "custom") partition = target
  }

  const parsed = customUrl === undefined ? undefined : parseWebUrl(customUrl)
  if (customUrl !== undefined && !parsed)
    return error("INVALID_REGISTER_URL", "Pass a valid HTTP(S) registration URL without embedded credentials.", options)
  // An origin points to the standard route. A supplied path is the deployment's endpoint.
  if (parsed?.pathname === "/") parsed.pathname = "/register"
  if (parsed && /\/register\/?$/i.test(parsed.pathname) && !parsed.searchParams.has("ref")) {
    parsed.search = parsed.search ? `${parsed.search}&ref=cz-cli` : "?ref=cz-cli"
  }
  const registerUrl = parsed?.href ?? (partition && REGISTRATION_URLS[partition])
  if (!registerUrl) {
    return error("PARTITION_REQUIRED", "Choose --partition cn or --partition intl, or pass --register-url <registration-url>.", {
      ...options,
      extra: { next_steps: REGISTRATION_STEPS },
      aiMessage: "Ask the user which public site or custom registration URL they want, then run the matching command. Share the returned URL so they can complete sign-up in a browser.",
    })
  }

  if (interactive) process.stderr.write(`\nRegister at ${registerUrl}\n`)
  const browserOpened = argv.open && await openRegistrationPage(registerUrl)
  const name = argv.name?.trim() || "default"
  const commandName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) ? name : "<name>"
  const nextSteps = [
    CREDENTIAL_LOGIN_COMMAND.replace("<name>", commandName),
    `cz-cli auth login ${commandName} ${partition ? `--partition ${partition}` : "--oauth-url <oauth-issuer>"}`,
  ]

  if (interactive) {
    if (!browserOpened) process.stderr.write("Open the registration URL in your browser to complete sign-up.\n")
    const credential = await password({
      output: process.stderr,
      message: "After sign-up, paste your quickstart credential here or press Enter for browser sign-in",
    })
    if (!isCancel(credential)) {
      const login = { ...options, debug: argv.debug, name }
      const quickstart = credential?.trim()
      if (quickstart) return runLogin({ ...login, credential: quickstart })
      if (partition) return runLogin({ ...login, partition })

      const issuer = await text({
        output: process.stderr,
        message: "OAuth issuer for this deployment (ask your administrator for the issuer)",
        placeholder: "https://oauth.example.com",
        validate: (value) => {
          const url = parseWebUrl(value ?? "")
          if (!url || url.href !== `${url.origin}/`) return "Enter an HTTP(S) OAuth issuer origin without credentials, path, or query."
        },
      })
      const oauthUrl = isCancel(issuer) ? undefined : parseWebUrl(issuer)?.origin
      if (oauthUrl) return runLogin({ ...login, "oauth-url": oauthUrl })
    }
  }

  success(
    {
      registered_flow: "browser",
      register_url: registerUrl,
      partition: partition ?? null,
      browser_opened: browserOpened,
      next_steps: nextSteps,
    },
    {
      ...options,
      aiMessage: "Share the registration URL if the browser did not open. Wait for the user to confirm sign-up and workspace creation, then use the browser sign-in command or have the user run the quickstart credential command in their own terminal." +
        (partition ? "" : " For a custom site, obtain the OAuth issuer from the deployment administrator."),
    },
  )
}

function parseWebUrl(value: string): URL | null {
  const input = value.trim()
  if (!input || /[\s\u0000-\u001f\u007f\\]/.test(input) || input.startsWith("/")) return null
  const explicit = /^https?:\/\//i.test(input)
  // A dotted hostname or localhost may include a port without an explicit scheme.
  if (!explicit && /^[a-z][a-z\d+.-]*:/i.test(input) && !/^(?:localhost|[a-z\d.-]+\.[a-z\d.-]+):\d+(?:[/?#]|$)/i.test(input)) return null
  const authority = (explicit ? input.slice(input.indexOf("//") + 2) : input).split(/[/?#]/)[0]
  if (!authority || authority.includes("@")) return null
  return URL.parse(explicit ? input : `https://${input}`)
}

async function openRegistrationPage(url: string): Promise<boolean> {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false
  const opener = browserOpenCommandForPlatform(process.platform, url)
  try {
    const child = spawn(opener.command, opener.args, { ...opener.options, stdio: "ignore", detached: true })
    child.unref()
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1000)
      child.once("error", () => {
        clearTimeout(timer)
        resolve(false)
      })
      child.once("exit", (code) => {
        clearTimeout(timer)
        resolve(code === 0)
      })
    })
  } catch {
    return false
  }
}
