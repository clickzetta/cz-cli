import type { Argv } from "yargs"
import * as p from "@clack/prompts"
import { toServiceUrl } from "@clickzetta/sdk"
import type { GlobalArgs } from "../cli.js"
import { CREDENTIAL_LOGIN_COMMAND, REGISTRATION_GUIDANCE } from "../auth-onboarding.js"
import { error, success } from "../output/index.js"
import { patRefusedOrNoted } from "./pat-guard.js"
import { resolveLoginTarget, type LoginTarget } from "../connection/login-target.js"
import { decodeCredential, provisionProfileFromCredential, provisionProfilesFromOAuthCombos, ProvisionError } from "../connection/provision.js"
import { enumerateOAuthCombos, type OAuthConnCombo } from "../connection/oauth-enumerate.js"
import { getDefaultProfileName, readSessionIssuer, sanitizeOAuthId } from "../connection/profile-store.js"
import { readLlmEntries } from "../llm/native-config.js"
import { runAuthConfigure, SETUP_LOGIN_METHODS, type AuthConfigureArgs } from "./setup.js"
import { loginWithBrowser, type BrowserLoginResult } from "./login-browser.js"

export interface LoginArgs extends GlobalArgs {
  // Kept as a hidden no-op for backward compatibility: browser OAuth is now the
  // default entry point, so passing --browser changes nothing.
  browser?: boolean
  credential?: string
  name?: string
  "oauth-url"?: string
  partition?: string
  "login-method"?: string
  login?: string
  "account-name"?: string
  "skip-verify"?: boolean
  "refresh-llm"?: boolean
}

// Dependency seam for tests: the yargs handler always uses the real imports,
// while unit tests inject fakes (a fake browser login) to exercise the
// orchestration without real network/browser. Note: NO resolveConnectionConfig
// seam — the browser-OAuth path deliberately never reads a profile.
export interface RunLoginDeps {
  loginWithBrowser?: (opts: { baseUrl: string }) => Promise<BrowserLoginResult>
  resolveLoginTarget?: (args: { oauthUrl?: string; partition?: string; recordedIssuer?: string }) => Promise<LoginTarget>
  runAuthConfigure?: (argv: AuthConfigureArgs) => Promise<void>
  // Injectable enumerator (tests avoid real listUserWorkspaces network calls).
  enumerateOAuthCombos?: (input: {
    token: BrowserLoginResult["token"]
    userId: number
    tenantId: number
    instances: NonNullable<BrowserLoginResult["instances"]>
  }) => Promise<OAuthConnCombo[]>
  // Injectable session-name prompt (TTY). Returns the entered name, or undefined
  // if cancelled / non-interactive. Tests inject a fake; default uses @clack.
  promptSessionName?: () => Promise<string | undefined>
}

/** Default TTY prompt for the session name. Non-TTY → undefined (caller errors). */
async function defaultPromptSessionName(): Promise<string | undefined> {
  if (!process.stdin.isTTY) return undefined
  const result = await p.text({
    message: "Session name (names your OAuth login + its profiles, e.g. company-prod):",
    placeholder: "company-prod",
    validate: (v) => (v && v.trim().length > 0 ? undefined : "A session name is required"),
  })
  if (p.isCancel(result)) return undefined
  return String(result).trim()
}

/**
 * `cz-cli login` is the adaptive front door for authentication, dispatching by
 * argv:
 *   --credential <b64>       → new-user credential provisioning
 *   --username+password      → non-interactive setup flow (CI/agents)
 *   --login-method / --login → portal-discovery setup flow
 *   --pat (alone)            → refused: a PAT is a profile credential, not a
 *                              sign-in, and no flow here consumes it
 *   (default, no credential) → browser OAuth: first login provisions profiles +
 *                              token + LLM; a re-login refreshes only the token
 *                              (see {@link OAuthProvisionInput.relogin})
 *
 * The non-OAuth branches delegate to the shared {@link runAuthConfigure} so
 * `login` and the deprecated `setup` alias run one implementation. Browser
 * OAuth never echoes the access_token / refresh_token, and on failure persists
 * nothing (requirement 11.3/11.4).
 */
export async function runLogin(argv: LoginArgs, deps: RunLoginDeps = {}): Promise<void> {
  const authConfigure = deps.runAuthConfigure ?? runAuthConfigure

  // The two --pat checks come FIRST so every branch below is covered by one of them:
  // --credential returns without reaching the dispatch, so a `--credential … --pat …`
  // used to drop the PAT with neither the refusal nor the notice.
  if (patRefusedOrNoted(argv)) return

  // --credential: new-user credential path (equivalent to old setup --credential).
  if (argv.credential) {
    let cred: Record<string, unknown>
    try {
      cred = decodeCredential(argv.credential)
    } catch {
      // JSON parser errors can quote the decoded credential.
      error("INVALID_CREDENTIAL", "Invalid base64 or JSON in the quickstart credential.", { format: argv.format })
      return
    }
    if (!cred || typeof cred !== "object" || Array.isArray(cred)) {
      error("INVALID_CREDENTIAL", "The quickstart credential must decode to a JSON object.", { format: argv.format })
      return
    }
    const profileName = argv.name ?? "default"
    try {
      provisionProfileFromCredential(profileName, cred)
    } catch (e) {
      const code = e instanceof ProvisionError ? e.code : "PROFILE_EXISTS"
      error(code, e instanceof Error ? e.message : String(e), { format: argv.format })
      return
    }
    success(
      {
        logged_in: true,
        profile_name: profileName,
        instance: typeof cred.instanceName === "string" ? cred.instanceName : null,
        workspace: typeof cred.workspaceName === "string" ? cred.workspaceName : null,
      },
      { format: argv.format },
    )
    return
  }

  // Explicit non-interactive credentials or a portal-discovery signal: reuse the
  // shared setup flow (covers --username/--password, --login-method, --login,
  // and the non-TTY step protocol).
  if (argv.username || argv.password || argv["login-method"] || argv.login) {
    // Default the profile name like the deprecated `setup` alias does (its --name
    // carries `default: "default"`). Without this the setup flow keys the profile
    // by `undefined`, writing a literal "undefined" profile and making it the
    // default_profile — the credential branch above already defaults the same way.
    // Applies to every flag in the condition above, not just --username/--password: with
    // `--login-method`/`--login` and no [name], the profile used to be keyed by the literal
    // string "undefined" (the bug) and now resolves to `default`. Consequence worth naming:
    // on a machine that already has a `default` profile, such a run now fails at the end of
    // the step protocol with PROFILE_EXISTS from saveProfile, where before it "succeeded"
    // by writing the garbage-named row. The fast-fail in runAuthConfigure deliberately does
    // not cover this shape — an incomplete credential set is mid-protocol and must keep
    // getting its SETUP_INPUT_REQUIRED steps — so the failure stays at the end.
    const name = argv.name ?? "default"
    // The collision this name can hit (a `default` profile already existing) is checked
    // inside runAuthConfigure, which both this command and the `setup` alias reach — see
    // the non-TTY fast-fail there. Duplicating it here would have covered only one of the
    // two entry points and keyed it on the literal "default" rather than on the name the
    // flow actually uses.
    await authConfigure({ ...argv, name } as AuthConfigureArgs)
    return
  }

  // Default: browser OAuth.
  await runBrowserLogin(argv, deps)
}


/**
 * Default browser-OAuth path. The login target (which central OAuth entry to
 * hit) is resolved WITHOUT reading any profile — see {@link resolveLoginTarget}.
 * OAuth runs against the region-independent central host; the region-specific
 * business `service` is then read back from userinfo (gatewayMapping) and
 * written into the profile, so the profile reflects what was actually
 * authenticated rather than driving where login went. The success payload never
 * echoes tokens; on failure nothing is persisted and a non-zero exit code is set.
 */
async function runBrowserLogin(argv: LoginArgs, deps: RunLoginDeps): Promise<void> {
  const resolveTarget = deps.resolveLoginTarget ?? resolveLoginTarget
  const doBrowserLogin = deps.loginWithBrowser ?? loginWithBrowser
  const enumerate = deps.enumerateOAuthCombos ?? enumerateOAuthCombos

  // Session name is required — it names the shared [oauth.<name>] token and the
  // <name>_<workspace>_<instance> profile prefix, so multiple accounts don't overwrite
  // each other.
  // If not supplied on the command line, prompt for it interactively (TTY);
  // non-interactive with no name is a hard error.
  const promptName = deps.promptSessionName ?? defaultPromptSessionName
  let sessionName = argv.name?.trim()
  if (!sessionName) {
    sessionName = (await promptName())?.trim()
  }
  if (!sessionName) {
    error(
      "SESSION_NAME_REQUIRED",
      `A session name is required. Run \`cz-cli auth login company-prod --partition cn\` (use intl or --oauth-url <oauth-issuer> for your deployment). For quickstart login, run \`${CREDENTIAL_LOGIN_COMMAND}\` in your own terminal.`,
      {
        format: argv.format,
        aiMessage: `Pick a short session label and supply the partition or deployment issuer for browser sign-in, for example \`cz-cli auth login company-prod --partition cn\`. ${REGISTRATION_GUIDANCE} For quickstart login, have the user run \`${CREDENTIAL_LOGIN_COMMAND}\` in their own terminal.`,
      },
    )
    return
  }

  const oauthId = sanitizeOAuthId(sessionName)

  try {
    const target = await resolveTarget({
      oauthUrl: argv["oauth-url"],
      partition: argv.partition,
      // A re-login signs back in where this session already lives, so it asks no region
      // question. Keyed by the session name the user typed, and read from the session's
      // own token section — not from a profile's `service`, which login-target.ts refuses
      // for good reason (readSessionIssuer spells out why they are different facts).
      // undefined on a first login, and also when `logout --keep-profiles` removed the
      // section while leaving the rows: `relogin` is true there but there is no recorded
      // issuer, and falling back to the prompt is the honest answer.
      recordedIssuer: readSessionIssuer(oauthId),
    })

    // The resolved entry host IS the OAuth issuer: every endpoint (authorize,
    // token, userinfo) is discovered from it, so no accounts/sign-in host is
    // derived here — the server's own metadata decides where the browser goes.
    // This is why `--partition` resolves to a REGION host: only those declare a
    // self-referential issuer, which RFC 8414 requires (login-target.ts).
    const { token, userInfo, instances } = await doBrowserLogin({
      baseUrl: toServiceUrl(target.entryHost, target.protocol),
    })

    // Prefer the region-specific business service userinfo reports (via
    // gatewayMapping). Fall back to the login entry host ONLY so a profile is
    // still written, and flag it: the fallback means the account has no resolved
    // region, so the profile is not known to be able to run SQL even though the
    // entry host is itself a region host. We surface this at login rather than
    // let it manifest as an opaque runtime error.
    const regionService = userInfo?.service?.trim() || undefined
    const finalService = regionService ?? target.entryHost
    const serviceIsEntryFallback = !regionService

    // Enumerate every (instance × workspace) combination so each becomes its own
    // profile, all sharing one OAuth token. userinfo alone only knows the
    // default instance's single workspace, so this fans out listUserWorkspaces
    // per instance (best-effort: failing instances are skipped).
    let combos: OAuthConnCombo[] = []
    if (instances && instances.length > 0 && userInfo?.userId && userInfo?.tenantId) {
      combos = await enumerate({
        token,
        userId: userInfo.userId,
        tenantId: userInfo.tenantId,
        instances,
      })
    }
    const workspaceReady = combos.length > 0 || Boolean(
      regionService && userInfo?.instanceName?.trim() && userInfo?.workspace?.trim(),
    )

    // Profiles are named `<sessionName>_<workspace>_<instance>` and all share the
    // [oauth.<sessionName>] token. The global --profile selects which profile to READ and
    // must not name what login WRITES. When enumeration yields nothing, provisioning falls
    // back to a single profile from userinfo alone.
    const { profiles, cookiePinned, defaultProfile, relogin, llmConfigured, llmAction, created, renamed, stale } = provisionProfilesFromOAuthCombos(
      sessionName,
      combos,
      {
        refreshLlm: Boolean(argv["refresh-llm"]),
        serviceIsEntryFallback,
        token,
        userInfo,
        service: finalService,
        protocol: target.protocol,
        instance: userInfo?.instanceName,
        // The login entry host IS the OAuth issuer — persist it so the refresh
        // path targets `/oauth2/token` there, not the region service.
        issuer: target.entryHost,
      },
    )

    // Warn when the provisioned profile may not be able to run SQL, so success
    // isn't silently misleading (login reported OK but the profile is unusable).
    const warnings: string[] = []
    // The same session name was pointed at a different OAuth host than the one it was last
    // minted against. The flag wins — it is the more explicit intent — but the consequence
    // is not local to the token: `[oauth.<id>]` is ONE section, so the new token replaces
    // the old one under every `<name>_*` profile row, whose `service`/instance/workspace
    // still describe the old environment. Rows this login's enumeration does not reach keep
    // pointing at the old region with a token minted by the new one.
    if (target.supersededIssuer) {
      warnings.push(
        `Session '${sessionName}' was last signed in to '${target.supersededIssuer}', but this login went to '${target.entryHost}'. They share one token section, so the profiles under this session now carry a token from a different environment than the one their 'service' names. Use a separate session name per environment (\`cz-cli auth login <name-for-this-env>\`), or \`cz-cli auth logout ${sessionName}\` first to start clean.`,
      )
    }
    if (serviceIsEntryFallback && combos.length === 0) {
      warnings.push(
        `Could not resolve a region service host from your account (no gatewayMapping); the profile's service falls back to the login entry host '${finalService}'. That entry serves OAuth, but it is not confirmed to be your account's data region, so queries may fail. Re-run login after your account has a provisioned instance.`,
      )
    }
    if (!userInfo?.instanceName?.trim() && combos.length === 0) {
      warnings.push(
        "Your account has no accessible instance yet, so the profile has no instance set. Provision an instance, then re-run `cz-cli auth login`.",
      )
    }
    const workspaceGuidance = workspaceReady
      ? undefined
      : "Signed in, but no usable workspace connection was discovered. Create or request access to a Lakehouse instance and workspace in the web console, then re-run `cz-cli auth login <name>` with the same session name."
    if (workspaceGuidance) warnings.push(workspaceGuidance)
    // A re-login writes no llm.json — that is the point (its api_key may be a
    // gateway virtual key the quota flow swapped in). But then a session whose
    // FIRST login had no apiKey to write, or that predates LLM auto-config, would
    // silently stay without an entry forever, and the omitted `llm_configured`
    // hides it. Say so instead: the write is skipped by design, the missing entry
    // is not.
    // A row pinned to cookie auth ignores the token this login just minted: the pin keeps
    // the Cookie header and withholds the OAuth token store. Both fields are the user's,
    // so say the login was a no-op for those rows instead of overwriting either.
    // A rename is silent from the user's side otherwise: `default_profile` follows the row
    // (provisioning carries it), but a `--profile <old>` in their own script or shell alias
    // does not, and it will fail with a name that simply no longer exists.
    if (renamed.length > 0) {
      warnings.push(
        `Renamed ${renamed.length === 1 ? "a profile" : `${renamed.length} profiles`} to follow a workspace or instance renamed on the server: ${renamed
          .map((r) => `${r.from} → ${r.to}`)
          .join(", ")}. Profile names are derived from the connection, so the old names are gone; default_profile was updated for you, but update any script or alias that passes --profile.`,
      )
    }
    // Not deleted, because "the server did not list it" cannot be told apart from "that
    // instance's workspace listing failed this time" — oauth-enumerate.ts swallows the
    // latter per instance. Saying nothing was the old behavior, and it meant a renamed
    // workspace quietly left a second row behind forever.
    if (stale.length > 0) {
      warnings.push(
        `These profiles belong to this session but describe no connection this login found: ${stale.join(", ")}. A workspace or instance may have been renamed or removed, that instance may simply have failed to list this time, or the row may be the instance-less '${sessionName}' one written back when the account had no instance yet. They are left untouched — a transient listing failure looks identical from here — so remove one with \`cz-cli profile delete <name>\` once you know it is really gone.`,
      )
    }
    if (cookiePinned.length > 0) {
      warnings.push(
        `These profiles pin auth_type = "cookie", so they keep authenticating with their stored cookie and will not use the token this login refreshed: ${cookiePinned.join(", ")}. Clear the pin (\`cz-cli profile set <name> auth_type ""\`) or remove their header.Cookie to switch them to OAuth.`,
      )
    }
    // The session name is stored sanitized ([A-Za-z0-9_-]), so two names differing only in
    // punctuation share one token section while keeping separate profile prefixes — and
    // the second one is then classified as a re-login of the first. Say so rather than
    // silently treating a new session as an old one.
    if (sanitizeOAuthId(sessionName) !== sessionName) {
      warnings.push(
        `Session name '${sessionName}' is stored as '${sanitizeOAuthId(sessionName)}' in the token section (only letters, digits, _ and - are kept), so a name differing from it only in punctuation would share this login's token and be treated as the same session. Prefer a name that needs no rewriting.`,
      )
    }
    const llmEntryId = sanitizeOAuthId(sessionName)
    const llmEntries = readLlmEntries().llm
    // The legacy key too: `configureClickzettaLlm`'s legacyName migration renames a
    // `<base>_0`-keyed entry to the session id, and it only runs on a first login —
    // so a user still holding the pre-rename entry has a working LLM and must not be
    // told otherwise on every future re-login. A warning that cannot be acted on
    // teaches people to ignore warnings.
    // Three keys a working entry can sit under: this session's id, the `<base>_0`
    // key the combos path renamed from, and the RAW session name the zero-combos
    // fallback used before it was sanitized (`my.prod`, not `my_prod`). Both legacy
    // shapes only migrate inside configureClickzettaLlm, which a re-login skips, so
    // checking just the current key would warn forever at a user whose LLM works.
    const llmEntryExists = Boolean(llmEntries[llmEntryId] ?? llmEntries[`${sessionName}_0`] ?? llmEntries[sessionName])
    // Gated on what the provisioner DID, not on `relogin`: with --refresh-llm and no
    // apiKey in userinfo the write was attempted at the user's request and failed for
    // an unrelated reason, and this message's "a re-login deliberately does not write
    // it" would contradict the `no_api_key` in the same payload.
    if (llmAction === "skipped_relogin" && !llmEntryExists) {
      warnings.push(
        `No LLM entry named '${llmEntryId}' in llm.json, and a re-login deliberately does not write it (an existing api_key may be a gateway key you provisioned). If the agent reports NO_LLM_CONFIGURED, add one with \`cz-cli agent llm add\` or \`cz-cli ai-gateway key create\`, or re-run this login with --refresh-llm to write it from the account's key.`,
      )
    }

    success(
      {
        logged_in: true,
        workspace_ready: workspaceReady,
        relogin,
        // Unchanged meaning: what profiles.toml says, i.e. the profile bare commands
        // will use. A re-login normally does not write it, so it can name another
        // session's profile — which is why the session-scoped answer is a separate key
        // rather than a redefinition of this one.
        default_profile: getDefaultProfileName() ?? defaultProfile,
        session_default_profile: defaultProfile,
        profiles,
        profile_count: profiles.length,
        // Which profiles this run actually created — on a re-login the interesting
        // number, since the rest were left as the user had them.
        profiles_created: created,
        // Old → new for every row this login moved. A caller that stored a profile name
        // (or a human with an alias) needs the mapping, not just the new list.
        profiles_renamed: renamed,
        // Owned rows this run's enumeration did not reach. Reported, never auto-deleted.
        profiles_stale: stale,
        user_id: token.userId || null,
        // Stays a plain boolean: a truthy third value ("not_attempted") would make
        // every `jq -e .llm_configured` / `if payload["llm_configured"]` written
        // against the old shape answer "LLM ready" for a run that never looked, and
        // omitting the key moves the ambiguity onto the parser. `false` at least
        // fails safe. Which KIND of false it is goes in its own key, so no existing
        // reader changes answer.
        llm_configured: llmConfigured,
        // Reported by the provisioner, not re-derived here: the same rule expressed
        // twice drifted the moment a provisioning path (the zero-combos early return)
        // answered differently from what argv alone predicts.
        llm_configuration: llmAction,

        expires_in_ms: token.expireTimeMs,
        ...(warnings.length ? { warnings } : {}),
      },
      { format: argv.format, aiMessage: workspaceGuidance },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Preserve the structured intent of expected input errors instead of
    // flattening everything to LOGIN_FAILED: an agent must distinguish "user
    // needs to supply something" (fixable) from "the browser/network failed"
    // (retry). resolveLoginTarget throws Errors prefixed with their own code.
    const { code, aiMessage } = classifyLoginError(msg)
    error(code, msg, { format: argv.format, debug: argv.debug, aiMessage })
  }
}

/**
 * Map a login failure message to a precise error code + an agent-actionable
 * `aiMessage`. Expected input errors (target/cancel) keep their own code so
 * callers don't have to string-match; genuine runtime failures fall through to
 * LOGIN_FAILED with retry guidance.
 */
function classifyLoginError(msg: string): { code: string; aiMessage: string } {
  if (msg.startsWith("LOGIN_TARGET_REQUIRED")) {
    return {
      code: "LOGIN_TARGET_REQUIRED",
      aiMessage: `For browser sign-in, run \`cz-cli auth login <name> --partition cn\` (or use intl) or \`cz-cli auth login <name> --oauth-url <oauth-issuer>\` for a custom deployment. ${REGISTRATION_GUIDANCE} For quickstart login, have the user run \`${CREDENTIAL_LOGIN_COMMAND}\` in their own terminal.`,
    }
  }
  if (msg.startsWith("LOGIN_CANCELLED")) {
    return {
      code: "LOGIN_CANCELLED",
      aiMessage: "Sign-in was cancelled before completing. Re-run `cz-cli auth login <name>` to try again.",
    }
  }
  // A callback timeout is not a generic failure: the browser could not reach our
  // loopback listener, which in practice means something is intercepting local
  // traffic. Naming the usual culprits saves the user a blind retry loop.
  if (msg.includes("timed out waiting for authorization callback")) {
    return {
      code: "LOGIN_CALLBACK_TIMEOUT",
      aiMessage:
        "The browser never delivered the redirect to the local callback. Common causes: a proxy in TUN/enhanced mode (Clash, Surge, sing-box), a VPN, or a firewall intercepting 127.0.0.1. Add 127.0.0.1 to the proxy's bypass rules or disable the proxy, then re-run `cz-cli auth login <name>`. If you completed sign-in in the browser, re-run and paste the address-bar URL when prompted.",
    }
  }
  // Discovery/transport failures are NOT "the user didn't finish signing in", and
  // telling them to retry is actively wrong — a host that doesn't resolve, or a
  // metadata document that names someone else as issuer, will fail identically
  // forever. These reach us as `oauth_error` with the reason pulled out of the
  // error's cause chain (oauth-error.ts:causeDetail).
  if (msg.includes("ENOTFOUND") || msg.includes("EAI_AGAIN")) {
    return {
      code: "LOGIN_ENTRY_UNREACHABLE",
      aiMessage:
        "The OAuth host could not be resolved by DNS, so no sign-in request was made. Retrying will not help. Check network/DNS, or pass a reachable host with `--oauth-url <host>`.",
    }
  }
  if (msg.includes("ECONNREFUSED") || msg.includes("UND_ERR_CONNECT_TIMEOUT") || msg.includes("ECONNRESET")) {
    return {
      code: "LOGIN_ENTRY_UNREACHABLE",
      aiMessage:
        "The OAuth host resolved but the connection failed (refused, reset, or timed out) — often a proxy or firewall. Verify the host is reachable, then re-run; for internal environments pass `--oauth-url <host>`.",
    }
  }
  if (msg.includes("issuer mismatch")) {
    return {
      code: "LOGIN_ISSUER_MISMATCH",
      aiMessage:
        "The host served an OAuth metadata document that declares a DIFFERENT issuer, which RFC 8414 forbids and the client rejects. This host cannot be used as a sign-in entry — use the issuer the document names (or `--partition cn|intl`, which pins hosts known to be valid).",
    }
  }
  return {
    code: "LOGIN_FAILED",
    aiMessage: "Browser sign-in did not complete (network, timeout, or the authorization was not finished). Re-run `cz-cli auth login <name>`; for internal environments pass `--oauth-url <host>`. See `cz-cli auth login --help`.",
  }
}

/**
 * Help text for the session name, shared by the `[name]` positional and its
 * `--name` flag spelling — see the comment at the `.option("name")` call below
 * for why they cannot differ.
 */
const SESSION_NAME_DESCRIBE =
  "Session name — required for browser OAuth (prompted in a TTY if omitted), and 'default' when omitted with --credential/--username. Labels this login: names the shared OAuth token [oauth.<name>] and the profile prefix <name>_<workspace>_<instance>, like an AWS SSO session name. Accepted as the positional or as --name."

/**
 * Register the `login [name]` command (builder + handler) onto the given yargs.
 * Shared by the `auth` group (`cz-cli auth login`) and the top-level back-compat
 * alias (`cz-cli login`), so both paths run one implementation.
 */
export function buildLoginCommand<T>(y: Argv<T>): Argv<T> {
  return y.command(
    "login [name]",
    "Sign in (browser OAuth by default) and provision the profile + token + LLM",
    (b) =>
      b
        .positional("name", { type: "string", describe: SESSION_NAME_DESCRIBE })
        .option("browser", {
          // Browser OAuth is now the default; kept as a hidden no-op so existing
          // `login --browser` scripts keep working.
          type: "boolean",
          hidden: true,
          describe: "Deprecated no-op: browser OAuth is the default",
        })
        .option("credential", { type: "string", describe: "Base64-encoded registration credential (new-user path)" })
        // `--name` is the flag spelling of the positional. It MUST share the
        // positional's describe: yargs keys help text by name, so whichever of the
        // two is registered last wins the Positionals entry, and a hidden option
        // here would hide the positional as well. Same string on both = no drift.
        .option("name", { type: "string", describe: SESSION_NAME_DESCRIBE })
        .option("oauth-url", { type: "string", describe: "OAuth issuer host (internal envs / custom domains), e.g. uat-api.clickzetta.com, used verbatim. Endpoints are discovered from it; distinct from the business --service. Alternative to --partition." })
        .option("partition", { type: "string", choices: ["cn", "intl"], describe: "Region to sign in to: cn (clickzetta.com) or intl (singdata.com). Prompted in a TTY; non-interactively either this or --oauth-url is required" })
        .option("login-method", {
          type: "string",
          choices: SETUP_LOGIN_METHODS.map((option) => option.value),
          describe: "Non-OAuth flow: choose ClickZetta, Singdata, or a custom setup",
        })
        .option("login", { type: "string", describe: "Non-OAuth flow: custom login page URL or JDBC connection string" })
        .option("account-name", { type: "string", describe: "Account name for existing ClickZetta users" })
        .option("refresh-llm", {
          type: "boolean",
          default: false,
          describe: "On a re-login, also rewrite this session's llm.json entry from the account's key. Off by default: an existing api_key may be a gateway key you provisioned (`ai-gateway key create`), which login must not overwrite",
        })
        // Accepted for compatibility (real scripts pass it) but there is nothing to
        // skip: every non-OAuth flow here authenticates against the server to get a
        // token, and OAuth is a sign-in by definition. Only `profile create` has a
        // separate verification step that this flag can turn off.
        .option("skip-verify", { type: "boolean", default: false, describe: "Accepted for compatibility, ignored: these flows always authenticate. See `profile create --skip-verify`" })
        // These inherited globals are meaningless for `login` (it CREATES the
        // profile/connection, it doesn't read one), so hide them from help.
        // --profile selects which profile to READ; login writes <name>. The
        // connection-context flags are auto-discovered from userinfo.
        .option("profile", { hidden: true })
        .option("jdbc", { hidden: true })
        .option("service", { hidden: true })
        .option("protocol", { hidden: true })
        .option("instance", { hidden: true })
        .option("workspace", { hidden: true })
        .option("schema", { hidden: true })
        .option("vcluster", { hidden: true })
        // username/password ARE login inputs — re-show them (the auth group hides
        // them by default). --pat stays hidden: no login flow consumes it, and
        // passing it is answered by an explicit PAT_NOT_A_LOGIN redirect to
        // `profile create`, so advertising it here would promise a flow we do
        // not have.
        .option("pat", { type: "string", hidden: true })
        .option("username", { type: "string", hidden: false, describe: "Non-OAuth flow: username (with --password)" })
        .option("password", { type: "string", hidden: false, describe: "Non-OAuth flow: password (with --username)" })
        .example("cz-cli auth login company-prod", "Browser OAuth (recommended), interactive: prompts for the region. 'company-prod' names the session; creates a profile per instance×workspace")
        .example("cz-cli auth login company-prod --partition cn", "Same, non-interactive: OAuth against China (clickzetta.com), no region prompt")
        .example("cz-cli auth login internal --oauth-url uat-api.clickzetta.com", "OAuth against an internal/self-hosted entry")
        .example("cz-cli auth login my-profile --credential <base64>", "New user: provision a single profile from a registration credential")
        .example("cz-cli auth login my-profile --username <u> --password <p> --account-name <acct>", "Existing account, non-interactive (CI/scripts)")
        .epilogue(
          "Three ways to sign in, each independent:\n" +
          "  OAuth (default):      opens a browser. <name> is the SESSION name — cz-cli\n" +
          "    discovers your instances/workspaces and creates one profile per\n" +
          "    combination (<name>_<workspace>_<instance>), all sharing the [oauth.<name>] token.\n" +
          "    Needs a region: prompted in a TTY, else pass --partition or --oauth-url.\n" +
          "  --credential <b64>:   provision a single profile named <name> from a\n" +
          "    registration token. Without <name> the profile is named 'default'.\n" +
          "  --username/--password: existing account (also needs --account-name),\n" +
          "    single profile named <name>; cz-cli prompts for any missing step.\n" +
          "    Without <name> the profile is named 'default' here too.\n" +
          "  Neither non-OAuth flow sends OAuth parameters or mints a refresh\n" +
          "  token; only browser OAuth does.\n\n" +
          "Note: <name> is a session name only for OAuth (it backs multiple profiles).\n" +
          "For --credential / --username it is just the single profile name.\n\n" +
          "Not logins, they write a profile credential directly:\n" +
          "  PAT:    cz-cli profile create <name> --pat <token> --service <host> …\n" +
          "  Cookie: set header.Cookie in a profile (profile create --header Cookie=…).\n\n" +
          "Re-login (same name) refreshes the token and adds newly-appeared workspaces; it\n" +
          "leaves your llm.json, edited profile fields and default_profile alone. Use\n" +
          "--refresh-llm if this account's LLM key itself needs rewriting. The JSON output\n" +
          "reports default_profile (what profiles.toml says) and session_default_profile\n" +
          "(this session's) separately — a re-login does not change the former.",
        ),
    async (argv) => {
      await runLogin(argv as unknown as LoginArgs)
    },
  )
}
