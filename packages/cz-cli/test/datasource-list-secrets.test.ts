import { beforeEach, describe, expect, test } from "bun:test"
import { onStudio, stubStudioContext, studioOk } from "./support/cz-fixtures.js"
import { clearTokenCache } from "@clickzetta/sdk"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

// Network-boundary test: no mock.module of our own src or of @clickzetta/sdk. The real
// cz-cli path runs (execute → datasource list → studio-context → SDK) and only the
// network boundary (globalThis.fetch, intercepted in preload) is stubbed via onStudio()
// fixtures. HOME/profile are isolated by test/preload.ts.
//
// `datasource list` must not echo credential material by default: OSS/S3 access keys
// and database passwords in connectionParams are masked with '********' in every
// output format; --show-secrets is the only path to plaintext.
const { execute } = await import("../src/execute.ts")

const OSS_AK = "{{SECRET_y0dzc8o5}}"
const OSS_SK = "{{SECRET_r9i0yaj2}}"
const MYSQL_PW = "{{SECRET_qptpg0qa}}"
const JSON_PW = "{{SECRET_m4k7qz2p}}"
const ARRAY_PW = "{{SECRET_w9e5rt8u}}"
const HOST_USERINFO_PW = "synthetic-userinfo-password"
const HOST_QUERY_PW = "synthetic-query-password"
const HOSTS = [
  `redis://user:${HOST_USERINFO_PW}@cache-a.example.com:6379`,
  `redis://cache-b.example.com:6379?password=${HOST_QUERY_PW}`,
  "cache-c.example.com:6379",
]

beforeEach(() => {
  clearTokenCache()
  writeFileSync(
    join(process.env.CLICKZETTA_TEST_HOME!, ".clickzetta", "profiles.toml"),
    "[profiles.test]\npat = 'pat'\nworkspace = 'wanxin_test_04'\ninstance = 'tmwmzxzs'\n",
  )
  stubStudioContext()
  onStudio("/ide-authority/v1/projectDataSources/list", () =>
    studioOk({
      list: [
        { id: 901, dsName: "oss_src", dsType: 9, status: 1, connectionParams: {
          access_key_id: OSS_AK, access_key_secret: OSS_SK,
          endpoint: "oss-cn-hangzhou.example.com", bucket: "my-bucket",
        } },
        { id: 902, dsName: "mysql_src", dsType: 5, status: 1, connectionParams: {
          username: "dbuser", password: MYSQL_PW,
          jdbcUrl: "jdbc:mysql://rm-bp.example.com:3306/db?password=" + MYSQL_PW + "&useSSL=false",
        } },
        // connectionParams arrive as JSON strings too — with leading whitespace
        // or as a top-level array
        { id: 903, dsName: "params_str", dsType: 5, status: 1,
          connectionParams: '  {"username":"u","password":"' + JSON_PW + '"}' },
        { id: 904, dsName: "params_arr", dsType: 5, status: 1,
          connectionParams: '[{"token":"' + ARRAY_PW + '"},{"host":"h.example.com"}]' },
        { id: 905, dsName: "mongo_rs", dsType: 12, status: 1, connectionParams: {
          password: "{{SECRET_qptpg0qa}}",
          uri: "mongodb://u:{{SECRET_r9i0yaj2}}@h1:27017,h2:27017/db?replicaSet=rs0",
        } },
        { id: 906, dsName: "cache_hosts", status: 1, connectionParams: {
          hosts: HOSTS,
          endpoint: "fallback.example.com",
        } },
      ],
      total: 6,
    }))
})

function json(r: { output: string }) {
  return JSON.parse(r.output.trim().split("\n")[0]) as Record<string, unknown>
}

describe("datasource list secret masking", () => {
  test("masks connection params in the default json output", async () => {
    const r = await execute("datasource list")
    expect(r.exitCode).toBe(0)
    const data = json(r).data as Record<string, unknown>[]

    const oss = data[0]!.connectionParams as Record<string, unknown>
    expect(oss.access_key_id).toBe("********")
    expect(oss.access_key_secret).toBe("********")
    expect(oss.endpoint).toBe("oss-cn-hangzhou.example.com")
    expect(oss.bucket).toBe("my-bucket")

    const mysql = data[1]!.connectionParams as Record<string, unknown>
    expect(mysql.password).toBe("********")
    expect((mysql.jdbcUrl as string)).not.toContain(MYSQL_PW)
    expect(mysql.username).toBe("dbuser")

    expect(r.output).not.toContain(OSS_AK)
    expect(r.output).not.toContain(OSS_SK)
    expect(r.output).not.toContain(MYSQL_PW)
  })

  test("masks connection params in --format text", async () => {
    const r = await execute("datasource list --format text")
    expect(r.exitCode).toBe(0)
    expect(r.output).toContain("********")
    expect(r.output).not.toContain(OSS_AK)
    expect(r.output).not.toContain(OSS_SK)
    expect(r.output).not.toContain(MYSQL_PW)
  })

  test("masks JSON-string params with leading whitespace or array form", async () => {
    const r = await execute("datasource list")
    expect(r.exitCode).toBe(0)
    expect(r.output).not.toContain(JSON_PW)
    expect(r.output).not.toContain(ARRAY_PW)
    const data = json(r).data as Record<string, unknown>[]
    expect(data[2]!.connectionParams).toBe('{"username":"u","password":"********"}')
    expect(data[3]!.connectionParams).toBe('[{"token":"********"},{"host":"h.example.com"}]')
  })

  test("masks connection params in --format csv", async () => {
    const r = await execute("datasource list --format csv")
    expect(r.exitCode).toBe(0)
    // connectionParams render as a JSON cell in csv (with csv quote-doubling);
    // it must carry the mask, never the plaintext
    expect(r.output).toContain('""access_key_id"":""********""')
    expect(r.output).not.toContain(OSS_AK)
    expect(r.output).not.toContain(OSS_SK)
    expect(r.output).not.toContain(MYSQL_PW)
    expect(r.output).not.toContain(JSON_PW)
    expect(r.output).not.toContain(ARRAY_PW)
  })

  test("masks multi-host replica-set URIs in default json output", async () => {
    const r = await execute("datasource list")
    expect(r.exitCode).toBe(0)
    const data = json(r).data as Record<string, unknown>[]
    const params = data[4]!.connectionParams as Record<string, unknown>
    expect(params.uri).toBe("mongodb://u:********@h1:27017,h2:27017/db?replicaSet=rs0")
    expect(r.output).not.toContain("{{SECRET_r9i0yaj2}}")
  })

  test("masks each address before joining the derived url", async () => {
    const r = await execute("datasource list")
    expect(r.exitCode).toBe(0)
    const data = json(r).data as Record<string, unknown>[]
    const row = data.find((row) => row.name === "cache_hosts")
    const masked = [
      "redis://user:********@cache-a.example.com:6379",
      "redis://cache-b.example.com:6379?password=********",
      "cache-c.example.com:6379",
    ]
    expect(row?.connectionParams).toEqual({ hosts: masked, endpoint: "fallback.example.com" })
    expect(row?.url).toBe(masked.join(","))
    expect(r.output).not.toContain(HOST_USERINFO_PW)
    expect(r.output).not.toContain(HOST_QUERY_PW)
  })

  test("--show-secrets reveals plaintext without confirmation", async () => {
    const r = await execute("datasource list --show-secrets")
    expect(r.exitCode).toBe(0)
    const data = json(r).data as Record<string, unknown>[]
    const oss = data[0]!.connectionParams as Record<string, unknown>
    expect(oss.access_key_id).toBe(OSS_AK)
    expect(oss.access_key_secret).toBe(OSS_SK)
    expect(oss.endpoint).toBe("oss-cn-hangzhou.example.com")

    const row = data.find((row) => row.name === "cache_hosts")
    expect(row?.connectionParams).toEqual({ hosts: HOSTS, endpoint: "fallback.example.com" })
    expect(row?.url).toBe(HOSTS.join(","))
  })

  test("--show-secrets works with --format text", async () => {
    const r = await execute("datasource list --format text --show-secrets")
    expect(r.exitCode).toBe(0)
    expect(r.output).toContain(OSS_SK)
    expect(r.output).not.toContain("********")
  })
})
