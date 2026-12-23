export const REGISTRATION_URLS = {
  cn: "https://accounts.clickzetta.com/register?ref=cz-cli",
  intl: "https://accounts.singdata.com/register?ref=cz-cli",
}

export const REGISTRATION_STEPS = [
  "cz-cli auth register --partition cn --no-open",
  "cz-cli auth register --partition intl --no-open",
  "cz-cli auth register --register-url <registration-url> --no-open",
]

export const CREDENTIAL_LOGIN_COMMAND = "cz-cli auth login <name> --credential <base64_string>"
export const REGISTRATION_GUIDANCE = "For a new account, run `cz-cli auth register --partition cn` or `cz-cli auth register --partition intl`."
const CHINA_LOGIN_COMMAND = "cz-cli auth login prod --partition cn"
const PASSWORD_LOGIN_COMMAND = "cz-cli auth login <name> --username <username> --password <password> --account-name <account_name>"

export function noProfilePayload() {
  return {
    error: {
      code: "NO_PROFILE",
      message: "No ClickZetta profile configured.",
      next_step: CHINA_LOGIN_COMMAND,
      next_steps: [
        CHINA_LOGIN_COMMAND,
        "cz-cli auth login prod --partition intl",
        "cz-cli auth login default --credential <base64_string>",
        ...REGISTRATION_STEPS,
        PASSWORD_LOGIN_COMMAND,
        "cz-cli auth login <name> --oauth-url <oauth-issuer>",
      ],
      register_urls: Object.values(REGISTRATION_URLS),
      llm_help: "cz-cli agent llm --help",
    },
    ai_message: "Ask whether the user already has an account and which site they use. For a new account, run the matching registration command, share the returned URL, and wait for the user to confirm sign-up and workspace creation. Use the explicit browser sign-in command or have the user run the quickstart credential command in their own terminal.",
  }
}

export function noProfileTtyMessage() {
  return (
    "\n  No ClickZetta profile configured.\n\n" +
    "  New account:\n" +
    "    cz-cli auth register\n" +
    `    ${REGISTRATION_STEPS.join("\n    ")}\n\n` +
    "  Existing account:\n" +
    "    cz-cli auth login <name>\n" +
    "      Browser sign-in; <name> labels this login (e.g. company-prod).\n" +
    "      Discovers your instances/workspaces and creates a profile for each.\n\n" +
    `    ${CREDENTIAL_LOGIN_COMMAND}\n` +
    "      Use your quickstart credential in your own terminal.\n\n" +
    `    ${PASSWORD_LOGIN_COMMAND}\n` +
    "      Non-TTY login; cz-cli will tell you the next required step.\n\n" +
    "  Register at:\n" +
    `    ${REGISTRATION_URLS.cn} (China)\n` +
    `    ${REGISTRATION_URLS.intl} (International)\n\n` +
    "  LLM configuration is separate:\n" +
    "    cz-cli agent llm --help\n\n"
  )
}
