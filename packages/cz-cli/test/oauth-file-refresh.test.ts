import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connectionTokenSource, DEFAULT_CONNECTION, forceRefreshToken, getToken, request, type AuthToken } from "@clickzetta/sdk"
import { parse } from "smol-toml"
import { withRefreshLock } from "../src/connection/file-lock.js"
import { migrateProfilesLlmToJson } from "../src/llm/native-config.js"
import { provisionProfileFromCredential } from "../src/connection/provision.js"
import {
  loadProfiles,
  makeProfileTokenStore,
  mutateProfilesFile,
  saveProfiles,
  saveSharedOAuthToken,
  tokenToEntry,
} from "../src/connection/profile-store.js"

const originalHome = process.env.CLICKZETTA_TEST_HOME
let home: string
let handler: (request: Request) => Response | Promise<Response>
let server: ReturnType<typeof Bun.serve>
const children: ReturnType<typeof Bun.spawn>[] = []
const sent: string[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cz-oauth-files-"))
  process.env.CLICKZETTA_TEST_HOME = home
  sent.length = 0
  handler = () => Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      sent.push(new URLSearchParams(await request.clone().text()).get("refresh_token") ?? "")
      return handler(request)
    },
  })
  saveProfiles({
    first: { oauth: "session", service: `127.0.0.1:${server.port}`, protocol: "http", instance: "i" },
    second: { oauth: "session", service: `127.0.0.1:${server.port}`, protocol: "http", instance: "i" },
  })
})

afterEach(() => {
  for (const child of children.splice(0)) child.kill()
  server.stop(true)
  if (originalHome === undefined) delete process.env.CLICKZETTA_TEST_HOME
  else process.env.CLICKZETTA_TEST_HOME = originalHome
  rmSync(home, { recursive: true, force: true })
})

function seed(overrides: Partial<AuthToken> = {}) {
  const token = {
    token: "access-0",
    refreshToken: "refresh-0",
    userId: 7,
    obtainedAt: 0,
    expireTimeMs: 1000,
    issuer: `127.0.0.1:${server.port}`,
    ...overrides,
  }
  saveSharedOAuthToken("session", token)
  return token
}

type Reply = { ready?: boolean; token?: AuthToken; error?: string }
async function worker(profile = "first", unlocked = false) {
  const ready = Promise.withResolvers<void>()
  const replies: ((reply: Reply) => void)[] = []
  const args = [process.execPath, join(import.meta.dir, "fixtures/oauth-file-worker.ts"), profile]
  if (unlocked) args.push("unlocked")
  const child = Bun.spawn(args, {
    env: { ...process.env, CLICKZETTA_TEST_HOME: home },
    stdout: "ignore",
    stderr: "inherit",
    ipc(reply: Reply) {
      if (reply.ready) ready.resolve()
      else replies.shift()?.(reply)
    },
  })
  children.push(child)
  await ready.promise
  return async (command: { force?: boolean; rejected?: string } = {}) => {
    const result = new Promise<Reply>((resolve) => replies.push(resolve))
    child.send(command)
    const reply = await result
    if (reply.error) throw new Error(reply.error)
    if (!reply.token) throw new Error("Worker returned no token")
    return reply.token
  }
}

test("B reloads A's replacement after its in-memory access token reaches the refresh threshold", async () => {
  const token = seed({ obtainedAt: Date.now(), expireTimeMs: 5000 })
  const a = await worker()
  const b = await worker("second")
  expect((await b()).token).toBe("access-0")
  expect((await a({ force: true, rejected: "access-0" })).token).toBe("access-1")
  await Bun.sleep(Math.max(0, token.obtainedAt + token.expireTimeMs * 0.8 + 20 - Date.now()))
  expect((await b()).token).toBe("access-1")
  expect(sent).toEqual(["refresh-0"])
}, 10000)

test("every shared-token use reloads a peer's replacement before using memory", async () => {
  seed({ obtainedAt: Date.now(), expireTimeMs: 3600_000 })
  const b = await worker("second")
  expect((await b()).token).toBe("access-0")
  makeProfileTokenStore("first").save({
    token: "access-1",
    refreshToken: "refresh-1",
    userId: 7,
    obtainedAt: Date.now(),
    expireTimeMs: 3600_000,
    issuer: `127.0.0.1:${server.port}`,
  })
  expect((await b()).token).toBe("access-1")
  expect(sent).toEqual([])
}, 10000)

test("refresh uses the latest stored RT even while the cached access token is valid", async () => {
  seed({ obtainedAt: Date.now(), expireTimeMs: 3600_000 })
  const a = await worker()
  expect((await a()).token).toBe("access-0")
  seed({ token: "expired-peer", refreshToken: "refresh-peer" })
  expect((await a()).token).toBe("access-1")
  expect(sent).toEqual(["refresh-peer"])
}, 10000)

test("an unlocked peer's rejected overlapping refresh adopts the successor saved by its peer", async () => {
  seed()
  const firstArrived = Promise.withResolvers<void>()
  const failureArrived = Promise.withResolvers<void>()
  const releaseFailure = Promise.withResolvers<void>()
  let requests = 0
  handler = async () => {
    requests += 1
    if (requests === 1) {
      firstArrived.resolve()
      await failureArrived.promise
      return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
    }
    failureArrived.resolve()
    await releaseFailure.promise
    return Response.json({ error: "invalid_grant" }, { status: 400 })
  }
  const a = await worker("first", true)
  const b = await worker("second", true)
  const winner = a()
  await firstArrived.promise
  const loser = b()
  await failureArrived.promise
  await winner
  expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-1")
  const published = statSync(join(home, ".clickzetta/profiles.toml")).ino
  releaseFailure.resolve()
  expect((await loser).token).toBe("access-1")
  expect(statSync(join(home, ".clickzetta/profiles.toml")).ino).toBe(published)
  expect((await b()).token).toBe("access-1")
  expect(sent).toEqual(["refresh-0", "refresh-0"])
}, 10000)

test("a slightly delayed peer write after invalid_grant still recovers within the reread window", async () => {
  seed()
  handler = () => {
    setTimeout(() => {
      makeProfileTokenStore("first").save({
        token: "access-delayed",
        refreshToken: "refresh-delayed",
        userId: 7,
        obtainedAt: Date.now(),
        expireTimeMs: 3600_000,
        issuer: `127.0.0.1:${server.port}`,
      })
    }, 80)
    return Response.json({ error: "invalid_grant" }, { status: 400 })
  }
  const b = await worker("second", true)
  expect((await b()).token).toBe("access-delayed")
  expect(sent).toEqual(["refresh-0"])
}, 10000)

test("a rejected refresh with no usable peer replacement reports login once", async () => {
  seed()
  handler = () => Response.json({ error: "invalid_grant" }, { status: 400 })
  const a = await worker()
  await expect(a()).rejects.toThrow("OAuth session expired")
  expect(sent).toEqual(["refresh-0"])
  expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-0")
}, 10000)

test("an expired peer replacement does not recover a rejected refresh", async () => {
  seed()
  handler = () => {
    seed({ token: "expired-peer", refreshToken: "peer-refresh" })
    return Response.json({ error: "invalid_grant" }, { status: 400 })
  }
  const a = await worker()
  await expect(a()).rejects.toThrow("OAuth session expired")
  expect(sent).toEqual(["refresh-0"])
}, 10000)

test("refresh recovery never reuses the access token rejected by the business request", async () => {
  seed({ token: "candidate" })
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  handler = async () => {
    arrived.resolve()
    await release.promise
    return Response.json({ error: "invalid_grant" }, { status: 400 })
  }
  const a = await worker()
  const pending = a({ force: true, rejected: "rejected-access" })
  await arrived.promise
  seed({ token: "rejected-access", refreshToken: "peer-refresh", obtainedAt: Date.now(), expireTimeMs: 3600_000 })
  release.resolve()
  await expect(pending).rejects.toThrow("OAuth session expired")
  expect(sent).toEqual(["refresh-0"])
}, 10000)

test("a removed shared session cannot be served from the process cache", async () => {
  seed({ obtainedAt: Date.now(), expireTimeMs: 3600_000 })
  const a = await worker()
  expect((await a()).token).toBe("access-0")
  mutateProfilesFile((data) => {
    delete (data.oauth as Record<string, unknown>).session
    return data
  })
  await expect(a()).rejects.toThrow("OAuth session expired")
  expect(sent).toEqual([])
}, 10000)

test("legacy inline OAuth refreshes are saved before the next acquisition", async () => {
  const token = seed()
  saveProfiles({
    first: { service: `127.0.0.1:${server.port}`, protocol: "http", oauth: { legacy: tokenToEntry(token) } },
  })
  const a = await worker()
  expect((await a()).refreshToken).toBe("refresh-1")
  expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-1")
  expect((await a()).token).toBe("access-1")
  expect(sent).toEqual(["refresh-0"])
}, 10000)

test("an expired OAuth token without a refresh token requests login without an empty password exchange", async () => {
  seed({ refreshToken: undefined })
  const a = await worker()
  await expect(a()).rejects.toThrow("OAuth session expired")
  expect(sent).toEqual([])
}, 10000)

test("a rejected OAuth token without a refresh token requests login without an empty password exchange", async () => {
  seed({ refreshToken: undefined, obtainedAt: Date.now(), expireTimeMs: 3600_000 })
  const a = await worker()
  await expect(a({ force: true, rejected: "access-0" })).rejects.toThrow("OAuth session expired")
  expect(sent).toEqual([])
}, 10000)

test.skipIf(process.platform === "win32")(
  "refresh with an unwritable profile directory fails before consuming the single-use refresh token",
  async () => {
    seed()
    const a = await worker()
    chmodSync(join(home, ".clickzetta"), 0o500)
    try {
      await expect(a()).rejects.toThrow("Could not save the refreshed OAuth credentials")
      expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-0")
      expect(sent).toEqual([])
    } finally {
      chmodSync(join(home, ".clickzetta"), 0o700)
    }
    expect((await a()).refreshToken).toBe("refresh-1")
    expect(sent).toEqual(["refresh-0"])
  },
  10000,
)

test("a refresh save does not replace an unreadable profile document with an empty one", async () => {
  seed()
  handler = () => {
    writeFileSync(join(home, ".clickzetta/profiles.toml"), "[broken")
    return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
  }
  const a = await worker()
  await expect(a()).rejects.toThrow("Could not save the refreshed OAuth credentials")
  expect(readFileSync(join(home, ".clickzetta/profiles.toml"), "utf8")).toBe("[broken")
  expect(sent).toEqual(["refresh-0"])
}, 10000)

test.skipIf(process.platform === "win32")(
  "a 401 recovery stops before consuming the refresh token when the profile directory is unwritable",
  async () => {
    seed({ obtainedAt: Date.now(), expireTimeMs: 3600_000 })
    handler = (incoming) =>
      new URL(incoming.url).pathname === "/business"
        ? Response.json({ error: "expired" }, { status: 401 })
        : Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
    const config = {
      ...DEFAULT_CONNECTION,
      protocol: "http",
      service: `127.0.0.1:${server.port}`,
      tokenStore: makeProfileTokenStore("first"),
      cacheKey: "session",
    }
    chmodSync(join(home, ".clickzetta"), 0o500)
    try {
      await expect(
        request(
          {
            baseUrl: `http://127.0.0.1:${server.port}`,
            tokens: connectionTokenSource(config),
          },
          "/business",
        ),
      ).rejects.toMatchObject({ code: "OAUTH_PERSIST_FAILED" })
      expect(sent).toEqual([""])
      expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-0")
    } finally {
      chmodSync(join(home, ".clickzetta"), 0o700)
    }
  },
  10000,
)

test("simultaneous processes serialize refresh via lock and send a single rotation request", async () => {
  seed()
  const consumed = new Set<string>()
  let familyRevoked = false
  let step = 0
  handler = async (incoming) => {
    const rt = new URLSearchParams(await incoming.text()).get("refresh_token") ?? ""
    if (familyRevoked || consumed.has(rt)) {
      familyRevoked = true
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    consumed.add(rt)
    await Bun.sleep(40)
    step += 1
    return Response.json({ access_token: `access-${step}`, refresh_token: `refresh-${step}`, expires_in: 3600 })
  }
  const before = parse(readFileSync(join(home, ".clickzetta/profiles.toml"), "utf8"))
  const workers = await Promise.all([
    worker("first"),
    worker("second"),
    worker("first"),
    worker("second"),
    worker("first"),
    worker("second"),
  ])
  const results = await Promise.all(workers.map((w) => w()))
  expect(familyRevoked).toBe(false)
  expect(sent).toEqual(["refresh-0"])
  expect(results.every((token) => token.token === "access-1" && token.refreshToken === "refresh-1")).toBe(true)
  expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-1")

  // Simultaneous 401 forced refreshes across processes also coalesce to one rotation.
  const forced = await Promise.all(workers.map((w) => w({ force: true, rejected: "access-1" })))
  expect(familyRevoked).toBe(false)
  expect(sent).toEqual(["refresh-0", "refresh-1"])
  expect(forced.every((token) => token.token === "access-2" && token.refreshToken === "refresh-2")).toBe(true)

  const file = join(home, ".clickzetta/profiles.toml")
  const after = parse(readFileSync(file, "utf8"))
  expect(after.profiles).toEqual(before.profiles)
  expect(after.oauth).toMatchObject({ session: { access_token: "access-2", refresh_token: "refresh-2" } })
  expect(readdirSync(join(home, ".clickzetta"))).toEqual(["profiles.toml"])
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)
}, 15000)

test("concurrent profile, setup, and migration mutations during an in-flight OAuth refresh preserve all updates", async () => {
  seed()
  mutateProfilesFile((data) => {
    data.llm = { legacy_entry: { provider: "openai", api_key: "sk-test", model: "gpt-4o" } }
    return data
  })
  const refreshEntered = Promise.withResolvers<void>()
  const releaseRefresh = Promise.withResolvers<void>()
  handler = async () => {
    refreshEntered.resolve()
    await releaseRefresh.promise
    return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
  }
  const a = await worker("first")
  const pendingRefresh = a()
  await refreshEntered.promise

  const { execute } = await import("../src/execute.js")
  expect((await execute("profile use second")).exitCode).toBe(0)
  expect((await execute("profile update second schema analytics")).exitCode).toBe(0)
  expect((await execute("workspace use analytics_ws --profile second")).exitCode).toBe(0)
  provisionProfileFromCredential("cred_prof", { instanceName: "inst_c", accessToken: "pat_c" })
  expect(migrateProfilesLlmToJson()).toEqual(["legacy_entry"])

  releaseRefresh.resolve()
  expect((await pendingRefresh).refreshToken).toBe("refresh-1")

  const file = join(home, ".clickzetta/profiles.toml")
  const doc = parse(readFileSync(file, "utf8")) as Record<string, unknown>
  expect(doc.default_profile).toBe("cred_prof")
  expect(doc.llm).toBeUndefined()
  const profiles = doc.profiles as Record<string, Record<string, unknown>>
  expect(profiles.second.schema).toBe("analytics")
  expect(profiles.second.workspace).toBe("analytics_ws")
  expect(profiles.cred_prof.instance).toBe("inst_c")
  expect((doc.oauth as Record<string, Record<string, unknown>>).session.refresh_token).toBe("refresh-1")
  expect(readdirSync(join(home, ".clickzetta")).sort()).toEqual(["llm.json", "profiles.toml"])
}, 10000)

test("multiple simultaneous reclaimers recover dead lock directories without duplicate refreshes or lost updates", async () => {
  seed()
  const exited = Bun.spawn([process.execPath, "-e", "process.exit(0)"])
  await exited.exited
  const past = new Date(Date.now() - 1_000)
  for (const name of ["profiles.toml.lock", "profiles.toml.oauth-session.lock"]) {
    const dir = join(home, ".clickzetta", name)
    mkdirSync(dir, { recursive: true })
    const lease = join(dir, "dead-token.lease")
    writeFileSync(lease, JSON.stringify({ pid: exited.pid, token: "dead-token" }))
    utimesSync(lease, past, past)
  }

  const consumed = new Set<string>()
  let familyRevoked = false
  handler = async (incoming) => {
    const rt = new URLSearchParams(await incoming.text()).get("refresh_token") ?? ""
    if (familyRevoked || consumed.has(rt)) {
      familyRevoked = true
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    consumed.add(rt)
    await Bun.sleep(40)
    return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
  }

  const workers = await Promise.all([
    worker("first"),
    worker("second"),
    worker("first"),
    worker("second"),
    worker("first"),
    worker("second"),
    worker("first"),
    worker("second"),
  ])
  const results = await Promise.all(workers.map((w) => w()))
  expect(familyRevoked).toBe(false)
  expect(sent).toEqual(["refresh-0"])
  expect(results.every((t) => t.token === "access-1" && t.refreshToken === "refresh-1")).toBe(true)
  expect(readdirSync(join(home, ".clickzetta"))).toEqual(["profiles.toml"])
}, 15000)

test("a live slow owner renews its lock lease and is never evicted past staleMs", async () => {
  const lockDir = join(home, ".clickzetta", "slow-owner.lock")
  const events: string[] = []
  const entered = Promise.withResolvers<void>()

  const holder = withRefreshLock(
    lockDir,
    async () => {
      events.push("holder-enter")
      entered.resolve()
      // Hold 3.5x longer than staleMs (120ms); heartbeat (25ms) keeps lease alive.
      await Bun.sleep(420)
      events.push("holder-exit")
      return "first"
    },
    { staleMs: 120, heartbeatMs: 25, timeoutMs: 5_000 },
  )

  await entered.promise
  // Spawn a separate process contending on the same lockDir with the same short staleMs.
  const contenderScript = `
    import { withRefreshLock } from ${JSON.stringify(join(import.meta.dir, "../src/connection/file-lock.ts"))};
    await withRefreshLock(${JSON.stringify(lockDir)}, async () => {
      process.stdout.write("contender-enter");
    }, { staleMs: 120, heartbeatMs: 25, timeoutMs: 5000 });
  `
  const child = Bun.spawn([process.execPath, "-e", contenderScript], { stdout: "pipe", stderr: "inherit" })
  children.push(child)
  const [, childOut, childExit] = await Promise.all([
    holder,
    new Response(child.stdout).text(),
    child.exited,
  ])
  expect(childExit).toBe(0)
  expect(childOut).toBe("contender-enter")
  expect(events).toEqual(["holder-enter", "holder-exit"])
  expect(readdirSync(join(home, ".clickzetta"))).toEqual(["profiles.toml"])
}, 10000)

test("auth logout --keep-profiles during an in-flight refresh does not recreate the deleted session", async () => {
  seed()
  const refreshEntered = Promise.withResolvers<void>()
  const releaseRefresh = Promise.withResolvers<void>()
  handler = async () => {
    refreshEntered.resolve()
    await releaseRefresh.promise
    return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
  }
  const a = await worker("first")
  const pending = a()
  await refreshEntered.promise

  const { execute } = await import("../src/execute.js")
  expect((await execute("auth logout session --keep-profiles")).exitCode).toBe(0)
  releaseRefresh.resolve()

  await expect(pending).rejects.toThrow("OAuth session expired")
  const doc = parse(readFileSync(join(home, ".clickzetta/profiles.toml"), "utf8")) as Record<string, unknown>
  expect(doc.oauth ?? {}).not.toHaveProperty("session")
  expect(makeProfileTokenStore("first").load()).toBeUndefined()
  await expect(a()).rejects.toThrow("OAuth session expired")
}, 10000)

test("a 401 for the old access token adopts the peer's valid replacement", async () => {
  seed({ obtainedAt: Date.now(), expireTimeMs: 3600_000 })
  const a = await worker()
  const b = await worker("second")
  await b()
  await a({ force: true, rejected: "access-0" })
  expect((await b({ force: true, rejected: "access-0" })).token).toBe("access-1")
  expect(sent).toEqual(["refresh-0"])
})

test("a transient failure leaves the file usable for the next attempt", async () => {
  seed()
  const a = await worker()
  handler = () => Response.json({ error: "temporarily_unavailable" }, { status: 503 })
  await expect(a()).rejects.toThrow()
  expect(makeProfileTokenStore("first").load()?.refreshToken).toBe("refresh-0")
  handler = () => Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
  expect((await a()).refreshToken).toBe("refresh-1")
  expect(sent).toEqual(["refresh-0", "refresh-0"])
})

test("concurrent callers in one process share normal and forced refreshes", async () => {
  seed()
  const config = {
    ...DEFAULT_CONNECTION,
    protocol: "http",
    service: `127.0.0.1:${server.port}`,
    tokenStore: makeProfileTokenStore("first"),
    cacheKey: "session",
  }
  await Promise.all(Array.from({ length: 12 }, () => getToken(config)))
  expect(sent).toEqual(["refresh-0"])
  handler = () => Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 })
  const results = await Promise.all(Array.from({ length: 12 }, () => forceRefreshToken(config, "access-1")))
  expect(sent).toEqual(["refresh-0", "refresh-1"])
  expect(results.every((token) => token.token === "access-2")).toBe(true)
})

test("another session's refresh and logout leave this session's credentials alone", async () => {
  const token = seed()
  saveProfiles({ ...loadProfiles(), third: { oauth: "other", instance: "i", service: "s" } })
  saveSharedOAuthToken("other", { ...token, token: "other-access", refreshToken: "other-refresh" })
  makeProfileTokenStore("first").save({ ...token, token: "access-1", refreshToken: "refresh-1" })
  expect(makeProfileTokenStore("third").load()?.refreshToken).toBe("other-refresh")
  const { execute } = await import("../src/execute.js")
  const result = await execute("auth logout session --keep-profiles")
  expect(result.exitCode).toBe(0)
  expect(parse(readFileSync(join(home, ".clickzetta/profiles.toml"), "utf8")).oauth).not.toHaveProperty("session")
  expect(makeProfileTokenStore("first").load()).toBeUndefined()
  expect(makeProfileTokenStore("third").load()?.refreshToken).toBe("other-refresh")
})
