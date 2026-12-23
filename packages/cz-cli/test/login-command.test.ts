import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AuthToken } from "@clickzetta/sdk"
import { runLogin } from "../src/commands/login"
import type { LoginTarget } from "../src/connection/login-target"
import type { BrowserLoginResult } from "../src/commands/login-browser"
import { configureClickzettaLlm, provisionProfileFromOAuth } from "../src/connection/provision"
import { runAuthConfigure } from "../src/commands/setup"
import { getDefaultProfileName, loadProfiles, makeProfileTokenStore, saveProfiles } from "../src/connection/profile-store"
import { readLlmEntries, setActiveModel, writeLlmEntries } from "../src/llm/native-config"
import { GlobalArgs } from "../src/cli"

const PAT = "pat-secret-123"
const PROFILE = "czcli"

// Token returned by the fake browser login, already backfilled (as the real
// loginWithBrowser would after userinfo) with the userinfo instance identity.
const KNOWN_TOKEN: AuthToken = {
  token: "access-secret-xyz",
  refreshToken: "refresh-secret-xyz",
  expireTimeMs: 3600 * 1000,
  obtainedAt: Date.now(),
  instanceId: 159973,
  userId: 110000011361,
}

// After login, provisioning stamps the OAuth issuer (the login entry host,
// api.example.com per makeTarget) onto the persisted token so refresh can
// target /oauth2/token there. That's what load() returns.
//
// Without instanceId, though KNOWN_TOKEN has one: a browser login does learn an instance
// id, but `[oauth.<id>]` is SHARED by every profile the login provisions — one section
// cannot hold a per-profile fact — so it is not persisted there. It goes on each profile
// instead (see the instance_id assertions below).
const { instanceId: _loginInstanceId, ...KNOWN_TOKEN_WITHOUT_INSTANCE } = KNOWN_TOKEN
const PERSISTED_TOKEN: AuthToken = { ...KNOWN_TOKEN_WITHOUT_INSTANCE, issuer: "api.example.com" }

const KNOWN_RESULT: BrowserLoginResult = {
  token: KNOWN_TOKEN,
  userInfo: {
    instanceName: "89b94150",
    workspace: "quick_start",
    schema: "public",
    vcluster: "DEFAULT_AP",
    accountName: "wynptmks",
    accountId: 112407,
    tenantId: 112407,
    userId: 110000011361,
    instanceId: 159973,
    apiKey: "secret-api-key",
    aimeshEndpointBaseUrl: "https://dev-aimesh.clickzetta.com/",
    // Region service the real parseUserInfo derives from gatewayMapping["1-1"].
    service: "dev-api.clickzetta.com",
  },
  raw: {
    userId: 110000011361,
    accountName: "wynptmks",
    gatewayMapping: '{"1-1":"https://dev-api.clickzetta.com","1-2":"https://dev-api.clickzetta.com"}',
    instanceList: [{ cspId: 1, regionId: 1, serviceId: 1, id: 159973, name: "89b94150" }],
    instanceName: "89b94150",
    workspaceName: "quick_start",
    schema: "public",
    virtualCluster: "DEFAULT_AP",
    aimeshEndpointBaseUrl: "https://dev-aimesh.clickzetta.com/",
    apiKey: "secret-api-key",
    sub: "110000011361",
    preferred_username: "weiliu",
    name: "weiliu",
    account_id: 112407,
  },
}

const ORIGINAL_CALLBACK = process.env.CZ_OAUTH_LOCAL_CALLBACK
const previousTestHome = process.env.CLICKZETTA_TEST_HOME
let home: string

// Capture stdout so we can assert the success payload never echoes secrets.
function captureStdout(): { restore: () => void; text: () => string } {
  const original = process.stdout.write.bind(process.stdout)
  let buffer = ""
  process.stdout.write = ((chunk: unknown) => {
    buffer += String(chunk)
    return true
  }) as typeof process.stdout.write
  return { restore: () => (process.stdout.write = original), text: () => buffer }
}

// login writes the profile named by --name (not the global --profile, which
// only selects which profile to READ). So the target profile is set via `name`.
function makeArgs(overrides: Partial<GlobalArgs> & { browser?: boolean; name?: string } = {}) {
  return { format: "json", debug: false, name: PROFILE, ...overrides } as GlobalArgs & { browser?: boolean }
}

// Login target the resolver would produce — deliberately profile-free. The
// central host is only where OAuth runs; the persisted service comes from
// userinfo (gatewayMapping), not from here.
function makeTarget(): LoginTarget {
  return { entryHost: "api.example.com", protocol: "https" }
}

function profilesPath() {
  return join(home, ".clickzetta", "profiles.toml")
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cz-login-cmd-"))
  process.env.CLICKZETTA_TEST_HOME = home
  delete process.env.CZ_OAUTH_LOCAL_CALLBACK
  process.exitCode = 0
})

afterEach(() => {
  if (previousTestHome === undefined) delete process.env.CLICKZETTA_TEST_HOME
  else process.env.CLICKZETTA_TEST_HOME = previousTestHome
  if (ORIGINAL_CALLBACK === undefined) delete process.env.CZ_OAUTH_LOCAL_CALLBACK
  else process.env.CZ_OAUTH_LOCAL_CALLBACK = ORIGINAL_CALLBACK
  process.exitCode = 0
  rmSync(home, { recursive: true, force: true })
})

describe("runLogin", () => {
  // Requirement 11.3/11.6/11.7: --browser drives the browser flow, persists the
  // token under the FINAL cacheKey, and writes the logged-in connection context
  // into the profile — without echoing secrets.
  test("--browser: persists token + connection context to the real profile", async () => {
    saveProfiles({ [PROFILE]: { pat: PAT, instance: "old-instance", service: "https://api.example.com" } })

    let browserCalls = 0
    const out = captureStdout()
    try {
      await runLogin(makeArgs({ browser: true }), {
        loginWithBrowser: async () => {
          browserCalls++
          return KNOWN_RESULT
        },
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(browserCalls).toBe(1)

    const text = readFileSync(profilesPath(), "utf-8")
    // Connection context flattened onto the top-level profile entry.
    expect(text).toContain('instance = "89b94150"')
    expect(text).toContain('workspace = "quick_start"')
    expect(text).toContain('vcluster = "DEFAULT_AP"')
    expect(text).toContain("account_id = 112407")
    expect(text).toContain('account_name = "wynptmks"')
    // aimeshEndpointBaseUrl flattens to the top-level profile field of the same
    // name (also what the credential path writes), NOT a separate userinfo subtable.
    expect(text).toContain('aimeshEndpointBaseUrl = "https://dev-aimesh.clickzetta.com/"')
    expect(text).not.toContain("[profiles.czcli.userinfo]")

    // Token persisted in the shared [oauth.<id>] section; loadable via the
    // profile's oauth pointer (no explicit id).
    const loaded = makeProfileTokenStore(PROFILE).load()
    expect(loaded).toEqual(PERSISTED_TOKEN)

    // LLM provisioned from userinfo apiKey/aimeshEndpointBaseUrl under the profile name.
    const llm = readLlmEntries()
    expect(llm.llm[PROFILE]).toEqual({
      provider: "clickzetta",
      api_key: "secret-api-key",
      base_url: "https://dev-aimesh.clickzetta.com/",
    })

    // Requirement 11.3: success output MUST NOT include token/refresh values.
    expect(out.text()).not.toContain("access-secret-xyz")
    expect(out.text()).not.toContain("refresh-secret-xyz")
    expect(JSON.parse(out.text()).data).toMatchObject({ logged_in: true, workspace_ready: true })
    expect(process.exitCode).toBe(0)
  })

  test.each([
    ["region service", { ...KNOWN_RESULT.userInfo, service: undefined }],
    ["instance", { ...KNOWN_RESULT.userInfo, instanceName: undefined }],
    ["workspace", { ...KNOWN_RESULT.userInfo, workspace: undefined }],
    ["userinfo", undefined],
  ] as const)("keeps the OAuth session when %s is missing", async (_missing, userInfo) => {
    const out = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => ({ token: KNOWN_TOKEN, userInfo }),
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(JSON.parse(out.text()).data).toMatchObject({
      logged_in: true,
      workspace_ready: false,
      profiles: [PROFILE],
      warnings: expect.arrayContaining([expect.stringContaining("Create or request access to a Lakehouse instance and workspace")]),
    })
    expect(loadProfiles()[PROFILE].service).toBe(userInfo?.service ?? makeTarget().entryHost)
    expect(makeProfileTokenStore(PROFILE).load()).toEqual(PERSISTED_TOKEN)
    expect(process.exitCode).toBe(0)
  })

  // Browser OAuth is now the DEFAULT entry point: running `login` with no
  // credential flag drives the browser flow and provisions the profile, even
  // without --browser (the old LOGIN_MODE_REQUIRED gate is gone).
  test("default (no flags): runs browser login and provisions the profile", async () => {
    saveProfiles({ [PROFILE]: { pat: PAT, instance: "old-instance", service: "https://api.example.com" } })

    let browserCalls = 0
    const out = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => {
          browserCalls++
          return KNOWN_RESULT
        },
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(browserCalls).toBe(1)
    // Token persisted in the shared section; loadable via the profile pointer.
    expect(makeProfileTokenStore(PROFILE).load()).toEqual(PERSISTED_TOKEN)
    expect(readFileSync(profilesPath(), "utf-8")).toContain('instance = "89b94150"')
    expect(out.text()).toContain("logged_in")
    expect(process.exitCode).toBe(0)
  })

  test("re-login fills an initially missing workspace from userinfo for the same instance", async () => {
    const out = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => ({
          ...KNOWN_RESULT,
          userInfo: { ...KNOWN_RESULT.userInfo, workspace: undefined },
        }),
        resolveLoginTarget: async () => makeTarget(),
      })
      expect(loadProfiles()[PROFILE]?.workspace).toBeUndefined()
      expect(JSON.parse(out.text())).toMatchObject({
        data: { logged_in: true, workspace_ready: false },
        ai_message: expect.stringContaining("workspace in the web console"),
      })
    } finally {
      out.restore()
    }

    const retry = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
      expect(JSON.parse(retry.text()).data).toMatchObject({ logged_in: true, workspace_ready: true, relogin: true })
      expect(loadProfiles()[PROFILE]?.workspace).toBe("quick_start")
    } finally {
      retry.restore()
    }
  })

  test("re-login selects the preferred catalog workspace when the default fallback has only an instance", async () => {
    const first = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => ({
          ...KNOWN_RESULT,
          userInfo: { ...KNOWN_RESULT.userInfo, workspace: undefined },
        }),
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      first.restore()
    }
    expect(JSON.parse(first.text()).data).toMatchObject({
      workspace_ready: false,
      default_profile: PROFILE,
      session_default_profile: PROFILE,
    })
    expect(getDefaultProfileName()).toBe(PROFILE)
    expect(loadProfiles()[PROFILE]?.instance).toBe("89b94150")
    expect(loadProfiles()[PROFILE]?.workspace).toBeUndefined()

    const instance = { instanceId: 159973, instanceName: "89b94150", service: "dev-api.clickzetta.com" }
    const second = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => ({ ...KNOWN_RESULT, instances: [instance] }),
        resolveLoginTarget: async () => makeTarget(),
        enumerateOAuthCombos: async () =>
          ["analytics", "quick_start"].map((workspace) => ({
            service: instance.service,
            instance: instance.instanceName,
            instanceId: instance.instanceId,
            workspace,
          })),
      })
    } finally {
      second.restore()
    }
    const preferred = `${PROFILE}_quick_start_89b94150`
    expect(JSON.parse(second.text()).data).toMatchObject({
      relogin: true,
      workspace_ready: true,
      default_profile: preferred,
      session_default_profile: preferred,
    })
    expect(getDefaultProfileName()).toBe(preferred)
    expect(loadProfiles()[preferred]?.workspace).toBe("quick_start")
    expect(loadProfiles()[PROFILE]?.workspace).toBeUndefined()
  })

  test("enumeration: writes one profile per combo sharing a single oauth token", async () => {
    configureClickzettaLlm(`${PROFILE}_0`, {
      apiKey: "legacy-api-key",
      baseURL: "https://legacy-aimesh.clickzetta.com/",
    })
    setActiveModel(`${PROFILE}_0/qwen/qwen3-coder-plus`)
    const resultWithInstances: BrowserLoginResult = {
      ...KNOWN_RESULT,
      userInfo: { ...KNOWN_RESULT.userInfo, service: undefined },
      instances: [
        { instanceId: 159973, instanceName: "89b94150", service: "cn-shanghai-alicloud.api.clickzetta.com" },
        { instanceId: 271876, instanceName: "453c81e6", service: "cn-shanghai-alicloud.api.clickzetta.com" },
      ],
    }
    const out = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => resultWithInstances,
        resolveLoginTarget: async () => makeTarget(),
        // Fake enumerator: 2 instances × workspaces → 3 combos.
        enumerateOAuthCombos: async () => [
          { service: "cn-shanghai-alicloud.api.clickzetta.com", instance: "89b94150", instanceId: 159973, workspace: "quick_start" },
          { service: "cn-shanghai-alicloud.api.clickzetta.com", instance: "89b94150", instanceId: 159973, workspace: "analytics" },
          { service: "cn-shanghai-alicloud.api.clickzetta.com", instance: "453c81e6", instanceId: 271876, workspace: "quick_start" },
        ],
      })
    } finally {
      out.restore()
    }

    const text = readFileSync(profilesPath(), "utf-8")
    // One profile per combo, each named `<session>_<workspace>_<instance>` — readable on its
    // own, where the old `_0/_1/_2` meant opening this file to find out which was which.
    expect(text).toContain(`[profiles.${PROFILE}_quick_start_89b94150]`)
    expect(text).toContain(`[profiles.${PROFILE}_analytics_89b94150]`)
    expect(text).toContain(`[profiles.${PROFILE}_quick_start_453c81e6]`)
    // Each combo's workspace landed on its profile.
    expect(text).toContain('workspace = "analytics"')
    // Each profile carries its OWN instance_id, from the combo — the whole point of moving
    // it off the shared token. Two of these combos are one instance, the third another.
    expect(text.match(/^instance_id = 159973$/gm)?.length).toBe(2)
    expect(text.match(/^instance_id = 271876$/gm)?.length).toBe(1)
    // A single shared section named after the session, and every profile points at it.
    expect(text).toContain(`[oauth.${PROFILE}]`)
    const oauthSections = text.match(/\[oauth\.[^\]]+\]/g) ?? []
    expect(oauthSections.length).toBe(1)
    const pointers = text.match(/^oauth = "[^"]+"$/gm) ?? []
    expect(pointers.length).toBe(3)
    expect(new Set(pointers)).toEqual(new Set([`oauth = "${PROFILE}"`])) // all point at [oauth.czcli]

    // The default is the connection userinfo names (instance 89b94150 / quick_start), NOT
    // whichever name sorts first — `analytics` would win alphabetically. Report order is
    // alphabetical so two logins can be diffed; it has no opinion on which connection the
    // user wants, and userinfo does.
    expect(readFileSync(profilesPath(), "utf-8")).toContain(
      `default_profile = "${PROFILE}_quick_start_89b94150"`,
    )
    // Token loadable via its pointer.
    expect(makeProfileTokenStore(`${PROFILE}_quick_start_89b94150`).load()).toEqual(PERSISTED_TOKEN)
    // Sibling profile shares the same token.
    expect(makeProfileTokenStore(`${PROFILE}_quick_start_453c81e6`).load()).toEqual(PERSISTED_TOKEN)

    // The LLM belongs to the shared OAuth login, not the arbitrary first profile.
    const llm = readLlmEntries()
    expect(llm.llm[PROFILE]).toEqual({
      provider: "clickzetta",
      api_key: "secret-api-key",
      base_url: "https://dev-aimesh.clickzetta.com/",
    })
    // `czcli_0` here is an llm.json KEY, not a profile name: it is what the entry was called
    // back when it was keyed by the session's first profile. Profile naming changed; this
    // migration anchor deliberately did not, so the absorb-and-delete still has to fire.
    expect(llm.llm[`${PROFILE}_0`]).toBeUndefined()
    expect(llm.model).toBe(`${PROFILE}/qwen/qwen3-coder-plus`)

    expect(JSON.parse(out.text()).data).toMatchObject({ logged_in: true, workspace_ready: true })
    expect(out.text()).not.toContain("falls back to the login entry host")
    expect(out.text()).toContain(`${PROFILE}_quick_start_89b94150`)
    expect(process.exitCode).toBe(0)
  })

  // Session name is required: no --name and the prompt yields nothing
  // (non-interactive / cancelled) → SESSION_NAME_REQUIRED, browser never runs.
  test("requires a session name → SESSION_NAME_REQUIRED when none provided or prompted", async () => {
    let browserCalls = 0
    const out = captureStdout()
    try {
      await runLogin({ format: "json", debug: false } as GlobalArgs & { browser?: boolean }, {
        loginWithBrowser: async () => {
          browserCalls++
          return KNOWN_RESULT
        },
        resolveLoginTarget: async () => makeTarget(),
        promptSessionName: async () => undefined, // non-TTY / cancelled
      })
    } finally {
      out.restore()
    }
    expect(browserCalls).toBe(0)
    expect(out.text()).toContain("SESSION_NAME_REQUIRED")
    expect(process.exitCode).not.toBe(0)
  })

  // TTY: no --name → prompt supplies the session name, and login proceeds using it.
  test("prompts for the session name interactively when omitted", async () => {
    const out = captureStdout()
    try {
      await runLogin({ format: "json", debug: false } as GlobalArgs & { browser?: boolean }, {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
        promptSessionName: async () => "prompted-sess",
      })
    } finally {
      out.restore()
    }
    // The prompted name became the oauth session id (single-profile fallback,
    // since KNOWN_RESULT has no instances to enumerate).
    const text = readFileSync(profilesPath(), "utf-8")
    expect(text).toContain("[oauth.prompted-sess]")
    expect(text).toContain('oauth = "prompted-sess"')
    expect(out.text()).toContain("logged_in")
    expect(process.exitCode).toBe(0)
  })

  // Requirement 11.4: a failed login persists nothing and surfaces an error.
  test("failure: does not persist token when browser login throws", async () => {
    saveProfiles({ [PROFILE]: { pat: PAT, instance: "old-instance", service: "https://api.example.com" } })

    const out = captureStdout()
    try {
      await runLogin(makeArgs({ browser: true }), {
        loginWithBrowser: async () => {
          throw new Error("state mismatch")
        },
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(makeProfileTokenStore(PROFILE, "89b94150").load()).toBeUndefined()
    // Profile context unchanged on failure.
    expect(readFileSync(profilesPath(), "utf-8")).toContain('instance = "old-instance"')
    expect(out.text()).toContain("LOGIN_FAILED")
    expect(process.exitCode).not.toBe(0)
  })

  // Adaptive dispatch: --credential provisions a profile via the shared
  // credential path and never touches the browser flow.
  test("--credential: provisions from credential without browser login", async () => {
    const cred = Buffer.from(
      JSON.stringify({
        instanceName: "credinst",
        workspaceName: "credws",
        accessToken: "czt_cred",
        apiKey: "ck_cred",
        aimeshEndpointBaseUrl: "https://gw.example.com/",
      }),
      "utf-8",
    ).toString("base64")

    let browserCalls = 0
    const out = captureStdout()
    try {
      await runLogin(makeArgs({ credential: cred, name: "credprofile" }), {
        loginWithBrowser: async () => {
          browserCalls++
          return KNOWN_RESULT
        },
      })
    } finally {
      out.restore()
    }

    expect(browserCalls).toBe(0)
    const text = readFileSync(profilesPath(), "utf-8")
    expect(text).toContain('instance = "credinst"')
    expect(text).toContain("[profiles.credprofile]")
    expect(out.text()).toContain("logged_in")
    expect(process.exitCode).toBe(0)
  })

  // A second login under the SAME session name is a re-login: the only thing it
  // owns is the token. The signal is [oauth.<name>] already existing — see
  // oauthSectionExists — and llm.json in particular must survive untouched,
  // because its api_key may be the gateway virtual key the quota flow swapped in.
  test("re-login: refreshes the token, reports relogin, and does not rewrite llm.json", async () => {
    const first = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      first.restore()
    }
    expect(first.text()).toContain('"relogin":false')
    // default_profile keeps its old meaning (what profiles.toml says); the
    // session-scoped answer has its own key.
    expect(first.text()).toContain('"default_profile":"czcli"')
    expect(first.text()).toContain('"session_default_profile":"czcli"')
    expect(first.text()).toContain('"llm_configured":true')
    expect(first.text()).toContain('"llm_configuration":"written"')

    // Stand in for llm/key-provision.ts swapping in a virtual key after the
    // complimentary quota ran out.
    const llm = readLlmEntries()
    llm.llm[PROFILE] = { ...llm.llm[PROFILE]!, api_key: "virtual-key-after-quota" }
    writeLlmEntries({ llm: llm.llm })

    const second = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => ({ ...KNOWN_RESULT, token: { ...KNOWN_RESULT.token, token: "access-secret-2" } }),
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      second.restore()
    }

    expect(second.text()).toContain('"relogin":true')
    // Stays boolean AND falsy: a consumer doing `if (payload.llm_configured)` must
    // not be told the LLM is ready by a run that never wrote it. The nuance lives in
    // its own key.
    expect(second.text()).toContain('"llm_configured":false')
    expect(second.text()).toContain('"llm_configuration":"skipped_relogin"')
    expect(makeProfileTokenStore(PROFILE).load()?.token).toBe("access-secret-2")
    expect(readLlmEntries().llm[PROFILE]?.api_key).toBe("virtual-key-after-quota")
    expect(process.exitCode).toBe(0)
  })

  test("a peer completing login while the browser is open makes this a re-login", async () => {
    const out = captureStdout()
    try {
      await runLogin(makeArgs(), {
        resolveLoginTarget: async () => makeTarget(),
        loginWithBrowser: async () => {
          provisionProfileFromOAuth(PROFILE, {
            token: KNOWN_TOKEN,
            userInfo: KNOWN_RESULT.userInfo,
            service: "dev-api.clickzetta.com",
            protocol: "https",
          })
          configureClickzettaLlm(PROFILE, { apiKey: "peer-virtual-key" })
          return { ...KNOWN_RESULT, token: { ...KNOWN_TOKEN, token: "second-access", refreshToken: "second-refresh" } }
        },
      })
    } finally {
      out.restore()
    }
    expect(out.text()).toContain('"relogin":true')
    expect(readLlmEntries().llm[PROFILE]?.api_key).toBe("peer-virtual-key")
    expect(makeProfileTokenStore(PROFILE).load()?.token).toBe("second-access")
    expect(process.exitCode).toBe(0)
  })

  // --pat is not a login: no flow behind `login` consumes it (the setup flow only
  // accepts --credential or username+password+account-name), so it must be
  // rejected with a pointer to `profile create` instead of being handed to a flow
  // that would silently drop it and then demand a username.
  // The region prompt on a re-login was the bug: the session name the user typed already
  // names the issuer it was minted against, so asking again asks a question we hold the
  // answer to. These tests assert on the ARGS login.ts passes the resolver, not on the host
  // it comes back with — every other test here stubs resolveLoginTarget with a zero-arg
  // fake, which cannot tell a wired-up recordedIssuer from a dropped one.
  test("re-login hands the resolver the issuer this session recorded, so it never prompts", async () => {
    const seen: Array<{ oauthUrl?: string; partition?: string; recordedIssuer?: string }> = []
    const spyResolve = async (args: { oauthUrl?: string; partition?: string; recordedIssuer?: string }) => {
      seen.push(args)
      return makeTarget()
    }

    const first = captureStdout()
    try {
      await runLogin(makeArgs(), { loginWithBrowser: async () => KNOWN_RESULT, resolveLoginTarget: spyResolve })
    } finally {
      first.restore()
    }
    expect(first.text()).toContain('"relogin":false')
    // Nothing on disk yet, so there is nothing to reuse and the prompt tier is correct.
    expect(seen[0]?.recordedIssuer).toBeUndefined()
    // The first login is what puts the issuer on record (provisioning stamps it onto the
    // shared token) — if it stopped doing that, the re-login below would silently go back
    // to prompting.
    expect(readFileSync(profilesPath(), "utf-8")).toContain('issuer = "api.example.com"')

    const second = captureStdout()
    try {
      await runLogin(makeArgs(), { loginWithBrowser: async () => KNOWN_RESULT, resolveLoginTarget: spyResolve })
    } finally {
      second.restore()
    }
    expect(second.text()).toContain('"relogin":true')
    expect(seen).toHaveLength(2)
    expect(seen[1]?.recordedIssuer).toBe("api.example.com")
    expect(process.exitCode).toBe(0)
  })

  // `logout --keep-profiles` drops the token section and keeps the rows, so this login is
  // classified a re-login (profiles still point at the session) with no issuer on record.
  // Passing something made up would be worse than asking: fall through to the prompt.
  test("re-login after `logout --keep-profiles` has no recorded issuer to reuse", async () => {
    let lastArgs: { recordedIssuer?: string } | undefined
    const spyResolve = async (args: { oauthUrl?: string; partition?: string; recordedIssuer?: string }) => {
      lastArgs = args
      return makeTarget()
    }

    const out1 = captureStdout()
    try {
      await runLogin(makeArgs(), { loginWithBrowser: async () => KNOWN_RESULT, resolveLoginTarget: spyResolve })
    } finally {
      out1.restore()
    }

    const raw = readFileSync(profilesPath(), "utf-8").replace(/\[oauth\.czcli\][\s\S]*?(?=\n\[|$)/, "")
    writeFileSync(profilesPath(), raw)
    expect(readFileSync(profilesPath(), "utf-8")).toContain('oauth = "czcli"')

    const out2 = captureStdout()
    try {
      await runLogin(makeArgs(), { loginWithBrowser: async () => KNOWN_RESULT, resolveLoginTarget: spyResolve })
    } finally {
      out2.restore()
    }
    expect(out2.text()).toContain('"relogin":true')
    expect(lastArgs?.recordedIssuer).toBeUndefined()
  })

  // One session name, two environments. The flag wins, but the fallout is not local to the
  // token: [oauth.<id>] is a single section, so every row under this session now carries a
  // token minted somewhere other than where its `service` points.
  test("a login that moves a session to another issuer warns instead of switching silently", async () => {
    const out1 = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out1.restore()
    }
    expect(out1.text()).not.toContain("was last signed in to")

    const out2 = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        // What resolveLoginTarget returns when --partition/--oauth-url names a different
        // host than the record.
        resolveLoginTarget: async () => ({ ...makeTarget(), supersededIssuer: "uat-api.clickzetta.com" }),
      })
    } finally {
      out2.restore()
    }
    expect(out2.text()).toContain("was last signed in to")
    expect(out2.text()).toContain("uat-api.clickzetta.com")
    expect(process.exitCode).toBe(0)
  })

  test("--pat: rejected with a pointer to `profile create`, no browser, no setup flow", async () => {
    let browserCalls = 0
    let authConfigureCalls = 0
    const out = captureStdout()
    try {
      await runLogin(makeArgs({ name: "myprof", pat: "czt_explicit" }), {
        loginWithBrowser: async () => {
          browserCalls++
          return KNOWN_RESULT
        },
        runAuthConfigure: async () => {
          authConfigureCalls++
        },
      })
    } finally {
      out.restore()
    }

    expect(browserCalls).toBe(0)
    expect(authConfigureCalls).toBe(0)
    expect(out.text()).toContain("PAT_NOT_A_LOGIN")
    expect(out.text()).toContain("profile create myprof --pat")
    // Never echo the secret back.
    expect(out.text()).not.toContain("czt_explicit")
    expect(process.exitCode).toBe(2)
  })

  // `auth logout <name> --keep-profiles` deletes [oauth.<name>] and keeps the rows.
  // If the next login read only the section it would call itself a FIRST login and
  // rewrite exactly what --keep-profiles asked to preserve.
  test("login after `logout --keep-profiles` is still a re-login", async () => {
    const out1 = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out1.restore()
    }
    const llm = readLlmEntries()
    llm.llm[PROFILE] = { ...llm.llm[PROFILE]!, api_key: "virtual-key-after-quota" }
    writeLlmEntries({ llm: llm.llm })

    // What runLogout does with --keep-profiles: drop the token section, keep the
    // profiles (pointer and all).
    const raw = readFileSync(profilesPath(), "utf-8").replace(/\[oauth\.czcli\][\s\S]*?(?=\n\[|$)/, "")
    writeFileSync(profilesPath(), raw)
    expect(readFileSync(profilesPath(), "utf-8")).toContain('oauth = "czcli"')

    const out2 = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out2.restore()
    }

    expect(out2.text()).toContain('"relogin":true')
    expect(readLlmEntries().llm[PROFILE]?.api_key).toBe("virtual-key-after-quota")
  })

  // Zero llm.json writes on a re-login is deliberate, but a session that never got
  // an entry (its first login carried no apiKey) would otherwise stay entry-less
  // with nothing in the output saying so — `llm_configured` is a bare `false` there.
  test("re-login warns when this session has no llm entry, without writing one", async () => {
    const first = captureStdout()
    try {
      await runLogin(makeArgs(), {
        // userInfo without an apiKey: nothing to configure on the first login.
        loginWithBrowser: async () => ({ ...KNOWN_RESULT, userInfo: { ...KNOWN_RESULT.userInfo!, apiKey: undefined } }),
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      first.restore()
    }
    expect(readLlmEntries().llm[PROFILE]).toBeUndefined()

    const second = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => ({ ...KNOWN_RESULT, userInfo: { ...KNOWN_RESULT.userInfo!, apiKey: undefined } }),
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      second.restore()
    }

    expect(second.text()).toContain("No LLM entry named")
    expect(second.text()).toContain("agent llm add")
    // Still no write — the warning replaces the write, it does not precede one.
    expect(readLlmEntries().llm[PROFILE]).toBeUndefined()
  })

  // A defaulted name must not silently replace an existing `default` profile: the
  // setup flow's non-TTY branch calls saveProfile unconditionally, and --credential
  // refuses the same collision.
  // The dispatcher only supplies the default name; the collision itself is the shared
  // flow's call (see the runAuthConfigure test below).
  test("--username/--password with no name delegates with name 'default'", async () => {
    saveProfiles({ default: { pat: "existing-pat", instance: "keep" } })
    let seen: unknown
    await runLogin({ ...makeArgs({ username: "u", password: "p", "account-name": "acct" } as never), name: undefined }, {
      loginWithBrowser: async () => KNOWN_RESULT,
      runAuthConfigure: async (argv) => {
        seen = argv
      },
    })

    expect((seen as { name?: string }).name).toBe("default")
    expect(loadProfiles().default).toEqual({ pat: "existing-pat", instance: "keep" })
  })

  // The collision check lives in the shared flow (runAuthConfigure), not in this
  // dispatcher, so both `login` and the `setup` alias fast-fail before the portal round
  // trip. Driven through the real flow rather than a stub, since the stub is what would
  // hide a check that moved.
  test("a complete credential set with no name refuses before any network call", async () => {
    saveProfiles({ default: { pat: "existing-pat", instance: "keep" } })

    const out = captureStdout()
    try {
      await runAuthConfigure({
        format: "json",
        debug: false,
        name: "default",
        username: "u",
        password: "p",
        "account-name": "acct",
      } as never)
    } finally {
      out.restore()
    }

    expect(out.text()).toContain("PROFILE_EXISTS")
    expect(loadProfiles().default).toEqual({ pat: "existing-pat", instance: "keep" })
  })

  // An incomplete credential set is mid-protocol: runExistingAccountFlowNonTTY answers
  // SETUP_INPUT_REQUIRED and the wrapper re-invokes with more flags. Pre-empting that with
  // PROFILE_EXISTS would stop it at step one, and neither protocol has a name step.
  test("an incomplete credential set still reaches the flow even when 'default' exists", async () => {
    saveProfiles({ default: { pat: "existing-pat" } })
    let authConfigureCalls = 0
    await runLogin({ ...makeArgs({ username: "u" }), name: undefined }, {
      loginWithBrowser: async () => KNOWN_RESULT,
      runAuthConfigure: async () => {
        authConfigureCalls++
      },
    })

    expect(authConfigureCalls).toBe(1)
  })

  // Three keys a working entry can sit under; the raw one is what the zero-combos
  // fallback wrote before this branch sanitized it. A name that sanitizes differently
  // is the only way to tell them apart.
  test("re-login does not warn when the llm entry sits under the raw session name", async () => {
    const raw = "my.prod"
    saveProfiles({ [raw]: { oauth: "my_prod", instance: "i1" } })
    writeLlmEntries({ llm: { [raw]: { provider: "clickzetta", api_key: "still-working" } } })

    const out = captureStdout()
    try {
      await runLogin(makeArgs({ name: raw }), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(out.text()).toContain('"relogin":true')
    expect(out.text()).not.toContain("No LLM entry named")
  })

  // A cookie-pinned row ignores the refreshed token, so the login must say it was a
  // no-op for that profile rather than reporting a plain success.
  test("re-login warns about profiles pinned to cookie auth", async () => {
    saveProfiles({ [PROFILE]: { oauth: PROFILE, instance: "89b94150", auth_type: "cookie", header: { Cookie: "stale" } } })

    const out = captureStdout()
    try {
      await runLogin(makeArgs(), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(out.text()).toContain('auth_type = \\"cookie\\"')
    expect(out.text()).toContain(PROFILE)
    expect(loadProfiles()[PROFILE]?.auth_type).toBe("cookie")
  })

  // A session name that needs sanitizing shares its token section with any name that
  // sanitizes the same way, so the user is told rather than silently sharing.
  test("a session name that needs sanitizing is called out", async () => {
    const out = captureStdout()
    try {
      await runLogin(makeArgs({ name: "my.prod" }), {
        loginWithBrowser: async () => KNOWN_RESULT,
        resolveLoginTarget: async () => makeTarget(),
      })
    } finally {
      out.restore()
    }

    expect(out.text()).toContain("my_prod")
    expect(out.text()).toContain("warnings")
  })

  // A wrapper that forwards --pat alongside the credentials it actually uses had a
  // working invocation; the redirect must not turn that into a hard failure. The PAT
  // is still ignored by the flow, so say so on stderr rather than silently.
  test("--pat alongside --username/--password: proceeds, warns on stderr", async () => {
    let authConfigureCalls = 0
    const errs: string[] = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    // @ts-expect-error - narrow stub for the single call shape used here
    process.stderr.write = (chunk: string) => {
      errs.push(String(chunk))
      return true
    }
    try {
      await runLogin(makeArgs({ pat: "czt_x", username: "u", password: "p" }), {
        loginWithBrowser: async () => KNOWN_RESULT,
        runAuthConfigure: async () => {
          authConfigureCalls++
        },
      })
    } finally {
      process.stderr.write = originalWrite
    }

    expect(authConfigureCalls).toBe(1)
    expect(errs.join("")).toContain("--pat is ignored")
    expect(process.exitCode).toBe(0)
  })

  // The suggestion is copy-pasted and read by agents, so a name with shell
  // metacharacters must not be interpolated into it verbatim.
  test("--pat: a session name that is not shell-safe falls back to <name> in the hint", async () => {
    const out = captureStdout()
    try {
      await runLogin(makeArgs({ name: "my prod; rm -rf x", pat: "czt_x" }), {
        loginWithBrowser: async () => KNOWN_RESULT,
      })
    } finally {
      out.restore()
    }

    expect(out.text()).toContain("profile create <name> --pat")
    expect(out.text()).not.toContain("rm -rf")
  })

  // The non-OAuth setup flow keys the profile by --name; `login` must default it
  // like the deprecated `setup` alias does, or the flow writes a profile literally
  // named "undefined" and makes it default_profile.
  test("--username/--password without a name: profile name defaults to 'default'", async () => {
    let seen: unknown
    await runLogin({ ...makeArgs({ username: "u", password: "p" }), name: undefined }, {
      loginWithBrowser: async () => KNOWN_RESULT,
      runAuthConfigure: async (argv) => {
        seen = argv
      },
    })

    expect((seen as { name?: string }).name).toBe("default")
  })
})
