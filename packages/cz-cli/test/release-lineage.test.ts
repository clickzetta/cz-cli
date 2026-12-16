import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { latestPublishedRelease, publishedVersion } from "../../../scripts/check-release-lineage.mjs"

const root = path.resolve(import.meta.dirname, "../../..")
const releases = [
  { tag_name: "v2.0.13", draft: false },
  { tag_name: "v2.0.14", draft: false },
  { tag_name: "v2.0.12", draft: true },
  { tag_name: "dev-v2.0.12.20261209000000", draft: false },
  { tag_name: "v2.0.11", draft: false },
  { tag_name: "unrelated", draft: false },
  { tag_name: "v2.0.10", draft: false },
]

describe("release lineage fallback", () => {
  test("selects a prior published stable release, excluding the candidate, newer versions and drafts", () => {
    expect(latestPublishedRelease(releases, "stable", "2.0.13")?.version).toBe("2.0.11")
    expect(latestPublishedRelease(releases, "stable", "v2.0.13")?.version).toBe("2.0.11")
  })

  test("nightly selection compares suffixes and excludes stable releases", () => {
    expect(
      latestPublishedRelease(
        [
          { tag_name: "dev-v2.0.13.20261209000000" },
          { tag_name: "dev-v2.0.13.20261210000000" },
          { tag_name: "dev-v2.0.13.20261208000000", draft: true },
          { tag_name: "v2.0.12" },
          { tag_name: "dev-v2.0.13.20261207000000" },
          { tag_name: "dev-v2.0.12.20261211000000" },
        ],
        "nightly",
        "dev-v2.0.13.20261209000000",
      )?.version,
    ).toBe("dev-v2.0.13.20261207000000")
  })

  test("uses the channel API result when available", async () => {
    const requests: string[] = []
    const version = await publishedVersion("stable", "2.0.13", async (url: string) => {
      requests.push(url)
      return Response.json({ version: "2.0.12" })
    })
    expect(version).toBe("2.0.12")
    expect(requests).toEqual(["https://cz-cli.ai/api/stable"])
  })

  test("an explicit channel 404 means an empty channel", async () => {
    const requests: string[] = []
    expect(
      await publishedVersion("stable", "2.0.13", async (url: string) => {
        requests.push(url)
        return new Response(null, { status: 404 })
      }),
    ).toBeUndefined()
    expect(requests).toHaveLength(1)
  })

  test("a failed channel reads every GitHub result page before selecting the highest prior release", async () => {
    const requests: string[] = []
    const version = await publishedVersion("stable", "2.0.13", async (url: string) => {
      requests.push(url)
      if (url === "https://cz-cli.ai/api/stable") throw new Error("certificate has expired")
      if (new URL(url).searchParams.get("page") === "1")
        return Response.json(Array.from({ length: 100 }, () => ({ tag_name: "dev-v2.0.12.old" })))
      return Response.json([
        { tag_name: "v2.0.13" },
        { tag_name: "v2.0.14" },
        { tag_name: "v2.0.12" },
        { tag_name: "v2.0.11" },
      ])
    })
    expect(version).toBe("2.0.12")
    expect(requests.slice(1).map((url) => new URL(url).searchParams.get("page"))).toEqual(["1", "2"])
  })

  test("a channel HTTP error uses the release fallback", async () => {
    expect(
      await publishedVersion("stable", "2.0.13", async (url: string) => {
        if (url === "https://cz-cli.ai/api/stable") return new Response(null, { status: 503 })
        return Response.json([{ tag_name: "v2.0.12" }])
      }),
    ).toBe("2.0.12")
  })

  test("fails when GitHub cannot be read", async () => {
    await expect(
      publishedVersion("stable", "2.0.13", async (url: string) => {
        if (url === "https://cz-cli.ai/api/stable") throw new Error("certificate has expired")
        return new Response(null, { status: 403 })
      }),
    ).rejects.toThrow("Failed to read GitHub releases (403)")
  })

  test("fails when only candidate, future or draft releases exist", async () => {
    await expect(
      publishedVersion("stable", "2.0.13", async (url: string) => {
        if (url === "https://cz-cli.ai/api/stable") throw new Error("certificate has expired")
        return Response.json([
          { tag_name: "v2.0.13" },
          { tag_name: "v2.0.14" },
          { tag_name: "v2.0.12", draft: true },
        ])
      }),
    ).rejects.toThrow("certificate has expired")
  })

  test("the selected prior release still blocks an opencode baseline regression", async () => {
    const version = await publishedVersion("stable", "2.0.13", async (url: string) => {
      if (url === "https://cz-cli.ai/api/stable") throw new Error("certificate has expired")
      return Response.json([{ tag_name: "v2.0.13" }, { tag_name: "v2.0.12" }])
    })
    expect(version).toBe("2.0.12")
    const directory = mkdtempSync(path.join(tmpdir(), "cz-release-lineage-"))
    try {
      mkdirSync(path.join(directory, "scripts"))
      mkdirSync(path.join(directory, "packages/opencode"), { recursive: true })
      const script = path.join(directory, "scripts/check-release-lineage.mjs")
      copyFileSync(path.join(root, "scripts/check-release-lineage.mjs"), script)
      const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "pipe" })
      git("init")
      writeFileSync(path.join(directory, "packages/opencode/package.json"), JSON.stringify({ version: "1.17.11" }))
      git("add", ".")
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Published release")
      git("tag", "v2.0.12")
      writeFileSync(path.join(directory, "packages/opencode/package.json"), JSON.stringify({ version: "1.4.7" }))
      git("add", ".")
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Incoming release")
      git("tag", "v2.0.13")
      const child = Bun.spawn(
        [process.execPath, script, "--version", "2.0.13", "--published", version!, "--json"],
        { cwd: directory, stdout: "pipe", stderr: "pipe" },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(stderr).toBe("")
      expect(code).toBe(1)
      expect(JSON.parse(stdout)).toMatchObject({
        incoming: { version: "2.0.13", opencode: "1.4.7" },
        published: { tag: "v2.0.12", opencode: "1.17.11" },
        baseline_regresses: true,
        result: "blocked",
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
