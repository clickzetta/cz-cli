import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CLICKZETTA_RUNTIME_ASSETS } from "../src/bootstrap/runtime-assets"

/**
 * Locks the runtime-asset shipping surface: every file the compiled binary
 * resolves from `dirname(process.execPath)` must be copied by BOTH installers and
 * emitted by build.ts.
 *
 * Why this test exists. The TUI quota indicator added `tui-quota.tsx` +
 * `tui-quota-runtime.js` and taught build.ts to emit them, but the two installer
 * copy loops each carried their own hand-written filename list and were not
 * updated. `tui-brand.tsx` imports `./tui-quota`, so on an installed binary that
 * import threw and the ENTIRE brand plugin was dropped — silently, because
 * resolveClickzettaTuiPluginSpecifier is best-effort and degrades to the upstream
 * logo. Observed on a real install: upstream opencode logo, terminal title stuck
 * at "OpenCode", no quota indicator. The commit that added the indicator thereby
 * regressed the logo and title that already worked.
 *
 * The failure mode is what makes a test worth having: `dist/` looked complete
 * (build:local globs `clickzetta-*` plus the extra names), so verifying the build
 * output proved nothing. Only the installed binary showed it.
 *
 * These assertions read the scripts as TEXT rather than executing them — they are
 * shell, and the point is to catch a list that fell behind, which is a source-level
 * property. Adding an entry to CLICKZETTA_RUNTIME_ASSETS fails here until every
 * shipper is updated too.
 */

const ROOT = join(import.meta.dir, "..", "..", "..")
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf-8")

const SHIPPERS = [
  // Tarball/curl installer: copies from the archive's bin/ into ~/.local/bin.
  // Reached by BOTH install paths — cos-release.mjs's generated install.sh just
  // downloads, extracts, and delegates to this script.
  "scripts/setup.sh",
  // npm platform packages: copies from the artifact into the published bin/.
  "scripts/npm-publish.sh",
  // `build:local`'s cp list — the dev-loop binary tested by test:ci. It globs
  // clickzetta-* but names the others one by one, so it drifts the same way and
  // for the same reason. A stale list here means test:ci exercises a binary
  // missing an asset that a real install would have.
  "packages/cz-cli/package.json",
] as const

async function withPosixInstaller(
  check: (fixture: {
    work: string
    staging: string
    pathDir: string
    installDir: string
    marker: string
    version: string
    run: (dir?: string) => ReturnType<typeof Bun.spawnSync>
    installedVersion: () => string
  }) => void,
  shimTarget?: "node_modules" | "..",
) {
  const { renderBootstrapSh } = await import("../../../scripts/cos-release.mjs")
  const work = mkdtempSync(join(tmpdir(), "cz-posix-repair-"))
  try {
    const staging = join(work, "archive contents")
    const installDir = join(work, "cz-cli's bin")
    const pathDir = shimTarget === ".." ? join(work, "node_modules", ".bin") : join(work, "PATH bin")
    const archive = join(work, "release.tar.gz")
    const marker = join(work, "downloads")
    const version = "2.0.4"
    for (const dir of [staging, installDir, pathDir]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(staging, "setup.sh"), read("scripts/setup.sh"))
    writeFileSync(join(staging, "cz-cli"), `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 })
    for (const asset of CLICKZETTA_RUNTIME_ASSETS) {
      writeFileSync(join(staging, asset), asset)
    }
    const packed = Bun.spawnSync(["tar", "-czf", archive, "-C", staging, "."])
    expect(packed.exitCode, packed.stderr.toString()).toBe(0)
    writeFileSync(join(pathDir, "uname"), `#!/bin/sh\ncase "$1" in -m) echo x86_64 ;; *) echo ${shimTarget ? "MINGW64_NT-10.0" : "Linux"} ;; esac\n`, { mode: 0o755 })
    writeFileSync(
      join(pathDir, "curl"),
      '#!/bin/sh\nprintf "download\\n" >> "$DOWNLOADS"\n[ "$3" = https://example.invalid/release.tar.gz ] && [ "$4" = -o ] && cp "$FIXTURE_ARCHIVE" "$5"\n',
      { mode: 0o755 },
    )
    const script = join(work, "bootstrap.sh")
    writeFileSync(script, renderBootstrapSh({
      version,
      channel: "stable",
      platforms: {
        [shimTarget ? "win32-x64" : "linux-x64-musl"]: {
          url: "https://example.invalid/release.tar.gz",
          archive: "release.tar.gz",
          format: "tar.gz",
          binary: "cz-cli",
          checksum: createHash("sha256").update(readFileSync(archive)).digest("hex"),
        },
      },
    }))
    const env = {
      PATH: `${pathDir}:${process.env.PATH}`,
      HOME: join(work, "home"),
      NON_INTERACTIVE: "1",
      CZ_LIBC: "musl",
      DOWNLOADS: marker,
      FIXTURE_ARCHIVE: archive,
    }
    const run = (dir = installDir) => Bun.spawnSync(["sh", script], { env: { ...env, INSTALL_DIR: dir } })
    const installedVersion = () => Bun.spawnSync(["cz-cli", "--version"], { env }).stdout.toString().trim()
    check({ work, staging, pathDir, installDir, marker, version, run, installedVersion })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

describe("runtime assets reach the installed binary", () => {
  test("the asset list is non-empty and free of duplicates", () => {
    // A silently-emptied list would make every assertion below vacuous.
    expect(CLICKZETTA_RUNTIME_ASSETS.length).toBeGreaterThan(0)
    expect(new Set(CLICKZETTA_RUNTIME_ASSETS).size).toBe(CLICKZETTA_RUNTIME_ASSETS.length)
  })

  for (const shipper of SHIPPERS) {
    test(`${shipper} copies every runtime asset`, () => {
      const src = read(shipper)
      const missing = CLICKZETTA_RUNTIME_ASSETS.filter((asset) => {
        if (src.includes(asset)) return false
        // Some shippers glob the clickzetta-prefixed assets rather than naming
        // them; that is still coverage. Everything else must appear verbatim.
        return !(asset.startsWith("clickzetta-") && src.includes("clickzetta-*"))
      })
      expect(missing).toEqual([])
    })
  }

  test("build.ts emits every runtime asset", () => {
    // build.ts references the assets via their exported constants, so assert on
    // the constant NAMES: a new asset added to the list without an emit site here
    // would ship from nowhere.
    const src = read("packages/cz-cli/script/build.ts")
    const constants = [
      "CLICKZETTA_PROVIDER_ASSET",
      "CLICKZETTA_PLUGIN_ASSET",
      "CLICKZETTA_TUI_PLUGIN_ASSET",
      "CLICKZETTA_TUI_TITLE_ASSET",
      "CLICKZETTA_TUI_QUOTA_ASSET",
      "CLICKZETTA_TUI_QUOTA_RUNTIME_ASSET",
      "CLICKZETTA_TUI_GATEWAY_PROMPT_ASSET",
    ]
    // Guards the mapping itself: if an asset joins the list, this arity check fails
    // until the constant is added above and its emit site verified.
    expect(constants.length).toBe(CLICKZETTA_RUNTIME_ASSETS.length)
    const missing = constants.filter((name) => !src.includes(name))
    expect(missing).toEqual([])
  })

  test("the generated PowerShell installer copies every runtime asset", async () => {
    // Windows has no setup.sh: cos-release.mjs emits a self-contained .ps1 that
    // installs directly. It shipped copying ONLY cz-cli.exe and skills, so a
    // Windows install had a working --version and an agent that died on the first
    // required asset. Assert on the RENDERED script, not the template, because the
    // asset list is interpolated.
    const { renderBootstrapPs1 } = await import("../../../scripts/cos-release.mjs")
    const ps1: string = renderBootstrapPs1({
      version: "1.0.0",
      channel: "stable",
      platforms: { "win32-x64": { archive: "a.zip", url: "https://example.invalid/a.zip", checksum: "0" } },
    })
    const missing = CLICKZETTA_RUNTIME_ASSETS.filter((asset) => !ps1.includes(`'${asset}'`))
    expect(missing).toEqual([])
    // A list with no caller ships nothing, which is the bug this replaces.
    expect(ps1).toContain("Copy-RuntimeAssets $ExtractDir $InstallDir")
  })

  test.skipIf(process.platform === "win32")("the POSIX installer repairs incomplete same-version PATH installs", async () => {
    await withPosixInstaller((fixture) => {
      const binary = join(fixture.installDir, "cz-cli")
      const alternateDir = join(fixture.work, "alternate bin")
      writeFileSync(binary, readFileSync(join(fixture.staging, "cz-cli")), { mode: 0o755 })
      symlinkSync("../cz-cli's bin/cz-cli", join(fixture.pathDir, "cz-cli"))
      for (const asset of CLICKZETTA_RUNTIME_ASSETS) {
        writeFileSync(join(fixture.installDir, asset), asset)
        writeFileSync(join(fixture.pathDir, asset), asset)
      }

      expect(fixture.installedVersion()).toBe(fixture.version)
      const complete = fixture.run(alternateDir)
      expect(complete.exitCode, complete.stderr.toString()).toBe(0)
      expect(complete.stdout.toString()).toContain(`Version ${fixture.version} already installed`)
      expect(existsSync(fixture.marker)).toBe(false)
      expect(existsSync(alternateDir)).toBe(false)

      rmSync(join(fixture.installDir, CLICKZETTA_RUNTIME_ASSETS[0]))
      const repaired = fixture.run()
      expect(repaired.exitCode, repaired.stderr.toString()).toBe(0)
      for (const asset of CLICKZETTA_RUNTIME_ASSETS) expect(readFileSync(join(fixture.installDir, asset), "utf-8")).toBe(asset)
      expect(fixture.installedVersion()).toBe(fixture.version)
      expect(existsSync(join(fixture.installDir, "cz-agent"))).toBe(true)
      expect(fixture.run().stdout.toString()).toContain(`Version ${fixture.version} already installed`)
      expect(readFileSync(fixture.marker, "utf-8")).toBe("download\n")
    })
  })

  test.skipIf(process.platform === "win32").each([
    ["symlink", undefined],
    ["global Git Bash shim", "node_modules"],
    ["local Git Bash shim", ".."],
  ] as const)("the POSIX installer checks the npm launcher's selected binary through a %s", async (_, shimTarget) => {
    await withPosixInstaller((fixture) => {
      const scope = shimTarget
        ? join(fixture.pathDir, shimTarget, "@clickzetta")
        : join(fixture.work, "npm's prefix", "lib", "node_modules", "@clickzetta")
      const launcher = join(scope, "cz-cli", "bin")
      const platform = join(scope, `cz-cli-${process.platform}-${process.arch}`)
      const platformBin = join(platform, "bin")
      const nativeDir = join(fixture.work, "real npm binary")
      mkdirSync(launcher, { recursive: true })
      mkdirSync(platformBin, { recursive: true })
      mkdirSync(nativeDir)
      for (const file of ["run.js", "platform.js"]) {
        writeFileSync(join(launcher, file), read(`packages/npm/cz-cli/bin/${file}`), { mode: 0o755 })
      }
      writeFileSync(join(launcher, "..", "package.json"), JSON.stringify({
        ...JSON.parse(read("packages/npm/cz-cli/package.json")),
        version: fixture.version,
      }))
      writeFileSync(join(platform, "package.json"), JSON.stringify({ version: fixture.version }))
      writeFileSync(join(nativeDir, "cz-cli"), readFileSync(join(fixture.staging, "cz-cli")), { mode: 0o755 })
      symlinkSync(join(nativeDir, "cz-cli"), join(platformBin, "cz-cli"))
      if (!shimTarget) {
        symlinkSync(join(launcher, "run.js"), join(fixture.pathDir, "cz-cli"))
      } else {
        const node = Bun.spawnSync(["sh", "-c", "command -v node"]).stdout.toString().trim()
        // The sh output of npm cmd-shim for the package's #!/usr/bin/env node entry.
        writeFileSync(join(fixture.pathDir, "cz-cli"), `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

case \`uname\` in
    *CYGWIN*|*MINGW*|*MSYS*)
        if command -v cygpath > /dev/null 2>&1; then
            basedir=\`cygpath -w "$basedir"\`
        fi
    ;;
esac

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/${shimTarget}/@clickzetta/cz-cli/bin/run.js" "$@"
else
  exec node  "$basedir/${shimTarget}/@clickzetta/cz-cli/bin/run.js" "$@"
fi
`, { mode: 0o755 })
        // Use the real launcher and resolver, with simulated Windows path translation.
        writeFileSync(join(fixture.pathDir, "cygpath"), `#!/bin/sh
case "$1" in
  -w) printf 'C:%s\\n' "$2" ;;
  -u) printf '%s\\n' "\${2#C:}" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
        writeFileSync(join(fixture.pathDir, "node"), `#!/bin/sh
if [ "$1" = -e ]; then
  native=$(${JSON.stringify(node)} "$1" "$2" "$3" "\${4#C:}" "$5") || exit 1
  printf 'C:%s\\n' "$native"
  exit
fi
exec ${JSON.stringify(node)} "\${1#C:}" "$2"
`, { mode: 0o755 })
      }
      writeFileSync(
        join(fixture.pathDir, "npm"),
        '#!/bin/sh\nprintf "unexpected npm\\n" >> "$DOWNLOADS"\nexit 1\n',
        { mode: 0o755 },
      )
      for (const asset of CLICKZETTA_RUNTIME_ASSETS) {
        writeFileSync(join(nativeDir, asset), asset)
        writeFileSync(join(platformBin, asset), asset)
      }

      expect(fixture.installedVersion()).toBe(fixture.version)
      const complete = fixture.run()
      expect(complete.exitCode, complete.stderr.toString()).toBe(0)
      expect(complete.stdout.toString()).toContain(`Version ${fixture.version} already installed`)
      expect(existsSync(fixture.marker)).toBe(false)

      rmSync(join(nativeDir, CLICKZETTA_RUNTIME_ASSETS[0]))
      const repaired = fixture.run()
      expect(repaired.exitCode, repaired.stderr.toString()).toBe(0)
      expect(repaired.stderr.toString()).toContain("PATH still selects")
      expect(readFileSync(fixture.marker, "utf-8")).toBe("download\n")
      expect(readFileSync(join(fixture.installDir, "cz-cli"))).toEqual(readFileSync(join(fixture.staging, "cz-cli")))
      for (const asset of CLICKZETTA_RUNTIME_ASSETS) expect(readFileSync(join(fixture.installDir, asset), "utf-8")).toBe(asset)
      expect(existsSync(join(nativeDir, CLICKZETTA_RUNTIME_ASSETS[0]))).toBe(false)
    }, shimTarget)
  })

  test.skipIf(process.platform === "win32")("the POSIX repair replaces an executable symlink in INSTALL_DIR", async () => {
    await withPosixInstaller((fixture) => {
      const external = join(fixture.work, "external binary")
      const original = `#!/bin/sh
# original executable
printf '%s\n' '${fixture.version}'
`
      const binary = join(fixture.installDir, "cz-cli")
      writeFileSync(external, original, { mode: 0o755 })
      symlinkSync(external, binary)
      symlinkSync(binary, join(fixture.pathDir, "cz-cli"))

      expect(fixture.installedVersion()).toBe(fixture.version)
      const repaired = fixture.run()
      expect(repaired.exitCode, repaired.stderr.toString()).toBe(0)
      expect(repaired.stderr.toString()).not.toContain("PATH still selects")
      expect(repaired.stdout.toString()).toContain(`Reinstalling version ${fixture.version} to restore runtime assets`)
      expect(lstatSync(binary).isFile()).toBe(true)
      expect(readFileSync(external, "utf-8")).toBe(original)
      expect(readFileSync(binary)).toEqual(readFileSync(join(fixture.staging, "cz-cli")))
      for (const asset of CLICKZETTA_RUNTIME_ASSETS) expect(readFileSync(join(fixture.installDir, asset), "utf-8")).toBe(asset)
      expect(fixture.installedVersion()).toBe(fixture.version)
      expect(fixture.run().stdout.toString()).toContain(`Version ${fixture.version} already installed`)
      expect(readFileSync(fixture.marker, "utf-8")).toBe("download\n")
    })
  })

  test.skipIf(process.platform === "win32")("the POSIX repair preserves destination links when staging fails or the target is a directory", async () => {
    await withPosixInstaller((fixture) => {
      const external = join(fixture.work, "external bin")
      const binary = join(fixture.installDir, "cz-cli")
      mkdirSync(external)
      writeFileSync(join(external, "cz-cli"), readFileSync(join(fixture.staging, "cz-cli")), { mode: 0o755 })
      symlinkSync(join(external, "cz-cli"), join(fixture.pathDir, "cz-cli"))
      symlinkSync(join(external, "cz-cli"), binary)
      writeFileSync(
        join(fixture.pathDir, "cp"),
        '#!/bin/sh\ncase "$2" in */.cz-cli-repair.*/binary) exit 42 ;; esac\nexec /bin/cp "$@"\n',
        { mode: 0o755 },
      )

      expect(fixture.run().exitCode).toBe(42)
      expect(lstatSync(binary).isSymbolicLink()).toBe(true)
      expect(readdirSync(fixture.installDir)).toEqual(["cz-cli"])
      expect(fixture.installedVersion()).toBe(fixture.version)

      rmSync(binary)
      symlinkSync(external, binary)
      const refused = fixture.run()
      expect(refused.exitCode).toBe(1)
      expect(refused.stderr.toString()).toContain("repair destination symlink does not point to a file")
      expect(lstatSync(binary).isSymbolicLink()).toBe(true)
      expect(readdirSync(external)).toEqual(["cz-cli"])
    })
  })

  test("the brand plugin's relative imports are all shipped assets", () => {
    // tui-brand.tsx is shipped as raw source, so each bare relative import must
    // resolve to a sibling file that the installers also copy. This is the exact
    // link that broke: the import existed, the sibling did not.
    const src = read("packages/cz-cli/src/opencode-plugin/tui-brand.tsx")
    const specifiers = [...src.matchAll(/from "\.\/([\w-]+)"/g)].map((m) => m[1]!)
    expect(specifiers.length).toBeGreaterThan(0)
    for (const specifier of specifiers) {
      const shipped = CLICKZETTA_RUNTIME_ASSETS.some(
        (asset) => asset === `${specifier}.ts` || asset === `${specifier}.tsx`,
      )
      expect(shipped, `tui-brand.tsx imports ./${specifier}, which no installer ships`).toBe(true)
    }
  })

  // Same invariant one level down: these render as raw source and pull in the
  // pre-bundled runtime next to them.
  for (const renderer of ["tui-quota.tsx", "gateway-prompt-view.tsx"] as const) {
    test(`${renderer}'s relative imports are all shipped assets`, () => {
      const src = read(`packages/cz-cli/src/opencode-plugin/${renderer}`)
      const specifiers = [...src.matchAll(/from "\.\/([\w-]+)\.js"/g)].map((m) => m[1]!)
      expect(specifiers.length).toBeGreaterThan(0)
      for (const specifier of specifiers) {
        const shipped = CLICKZETTA_RUNTIME_ASSETS.includes(`${specifier}.js` as never)
        expect(shipped, `${renderer} imports ./${specifier}.js, which no installer ships`).toBe(true)
      }
    })
  }

  test("legacy skills/cz-cli/SKILL.md is removed from packaged skills and purged on install", async () => {
    expect(existsSync(join(ROOT, "skills", "cz-cli", "SKILL.md"))).toBe(false)
    const skillsRoot = join(ROOT, "skills")
    const scanDirs = [skillsRoot, join(skillsRoot, "external")].filter((dir) => existsSync(dir))
    const bundledSkillNames = scanDirs.flatMap((base) =>
      readdirSync(base).filter((name) => {
        if (name === "external") return false
        const full = join(base, name)
        return statSync(full).isDirectory() && existsSync(join(full, "SKILL.md"))
      }),
    )
    expect(bundledSkillNames).not.toContain("cz-cli")

    const shBin = Bun.which("sh")
    if (process.platform !== "win32" || shBin) {
      const sandbox = mkdtempSync(join(tmpdir(), "cz-cli-skill-purge-"))
      try {
        const archiveBin = join(sandbox, "archive-bin")
        const homeDir = join(sandbox, "home")
        const installDir = join(homeDir, ".local", "bin")
        mkdirSync(archiveBin, { recursive: true })
        writeFileSync(join(archiveBin, "cz-cli"), "#!/bin/sh\nexit 0\n")
        chmodSync(join(archiveBin, "cz-cli"), 0o755)
        writeFileSync(join(archiveBin, "setup.sh"), read("scripts/setup.sh"))
        chmodSync(join(archiveBin, "setup.sh"), 0o755)

        // Pre-populate stale packaged and external cz-cli skills from an older install
        for (const staleDir of [
          join(homeDir, ".clickzetta", "skills", ".builtin", "cz-cli"),
          join(homeDir, ".claude", "skills", "cz-cli"),
          join(homeDir, ".codex", "skills", "cz-cli"),
        ]) {
          mkdirSync(staleDir, { recursive: true })
          writeFileSync(join(staleDir, "SKILL.md"), "# stale\n")
        }

        const proc = Bun.spawn([shBin ?? "/bin/sh", join(archiveBin, "setup.sh")], {
          env: { ...process.env, HOME: homeDir, INSTALL_DIR: installDir, NON_INTERACTIVE: "1" },
          stdout: "pipe",
          stderr: "pipe",
        })
        expect(await proc.exited).toBe(0)

        expect(existsSync(join(homeDir, ".clickzetta", "skills", ".builtin", "cz-cli"))).toBe(false)
        expect(existsSync(join(homeDir, ".claude", "skills", "cz-cli"))).toBe(false)
        expect(existsSync(join(homeDir, ".codex", "skills", "cz-cli"))).toBe(false)
      } finally {
        rmSync(sandbox, { recursive: true, force: true })
      }
    }

    const { renderBootstrapPs1 } = await import("../../../scripts/cos-release.mjs")
    const ps1: string = renderBootstrapPs1({
      version: "1.0.0",
      channel: "stable",
      platforms: { "win32-x64": { archive: "a.zip", url: "https://example.invalid/a.zip", checksum: "0" } },
    })
    expect(ps1).toContain(".builtin")
    expect(ps1).toContain("cz-cli mcp init")

    const integrationSrc = read("packages/cz-cli/src/commands/integration.ts")
    expect(integrationSrc).not.toContain("cz-cli ai-guide")
    expect(integrationSrc.match(/cz-cli task save-content --help/g)?.length ?? 0).toBeGreaterThanOrEqual(6)
  })
})
