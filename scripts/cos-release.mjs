#!/usr/bin/env node
/**
 * Bundle dist artifacts and publish a release to Tencent COS.
 *
 * Usage:
 *   bun run scripts/cos-release.mjs \
 *     --version 0.3.62 \
 *     --dist packages/opencode/dist \
 *     --git-sha $GITHUB_SHA \
 *     --build-date 2026-05-27T10:00:00Z \
 *     [--no-promote-nightly] [--promote-stable] [--retain 10] [--dry-run]
 *
 * Env: COS_SECRET_ID, COS_SECRET_KEY, COS_BUCKET, COS_REGION
 *      COS_PATH_PREFIX (optional, default "cz-cli-releases")
 */

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import {
  Cache,
  createClient,
  presignGetObjectUrl,
  formatBytes,
  deleteObjects,
  getJson,
  listPrefix,
  putJson,
  putText,
  statFileWithSha256,
  uploadFile,
  withRetry,
} from "./cos-upload.mjs"
// Single source of truth for the files that must sit beside the installed binary.
// Imported (not re-listed) so the generated PowerShell installer cannot drift from
// scripts/setup.sh — that drift is exactly what shipped a Windows installer with
// zero runtime assets. This script runs under bun in CI, so importing .ts is fine.
import { CLICKZETTA_RUNTIME_ASSETS } from "../packages/cz-cli/src/bootstrap/runtime-assets.ts"

const PATH_PREFIX = process.env.COS_PATH_PREFIX ?? "cz-cli-releases"
const META_INF_PREFIX = "META-INF"
const PRESIGN_EXPIRES_SECONDS = Number(process.env.COS_PRESIGN_EXPIRES_SECONDS ?? 60 * 60 * 24 * 365 * 5)

const VERSION_RE = /^(?:\d+\.\d+\.\d+([-+][\w.-]+)?|dev-v\d+\.\d+\.\d+\.[\w.-]+)$/
const VERSION_DIR_RE = /^(?:\d+\.\d+\.\d+([-+][\w.-]+)?|dev-v\d+\.\d+\.\d+\.[\w.-]+)\/$/

/** Compare release versions. Returns <0 if a<b, 0 if equal, >0 if a>b. */
export function compareReleaseVersions(a, b) {
  const pa = a
    .replace(/^dev-v/, "")
    .replace(/[-+].*$/, "")
    .split(".")
  const pb = b
    .replace(/^dev-v/, "")
    .replace(/[-+].*$/, "")
    .split(".")
  for (let i = 0; i < 3; i++) {
    const left = Number(pa[i] ?? 0)
    const right = Number(pb[i] ?? 0)
    if (left !== right) return left - right
  }
  if (a.startsWith("dev-v") && b.startsWith("dev-v")) return pa.slice(3).join(".").localeCompare(pb.slice(3).join("."))
  return 0
}

const DIST_PREFIX = "cz-cli-"

// dist subdir name → COS platform name
function distToPlatform(distName) {
  if (!distName.startsWith(DIST_PREFIX)) return null
  return distName.slice(DIST_PREFIX.length).replace(/^windows-/, "win32-")
}

function platformBinary(platform) {
  return platform.startsWith("win32") ? "cz-cli.exe" : "cz-cli"
}

function platformArchiveExt(platform) {
  if (platform.startsWith("linux")) return "tar.gz"
  return "zip"
}

function archiveName(version, platform) {
  return `cz-cli-${version}-${platform}.${platformArchiveExt(platform)}`
}

function parseArgs(argv) {
  const args = {
    version: undefined,
    dist: undefined,
    gitSha: undefined,
    buildDate: undefined,
    promoteNightly: true,
    promoteStable: false,
    retain: 10,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const next = () => argv[++i]
    switch (flag) {
      case "--version":
        args.version = next()
        break
      case "--dist":
        args.dist = next()
        break
      case "--git-sha":
        args.gitSha = next()
        break
      case "--build-date":
        args.buildDate = next()
        break
      case "--retain":
        args.retain = Number(next())
        break
      case "--promote-nightly":
        args.promoteNightly = true
        break
      case "--no-promote-nightly":
        args.promoteNightly = false
        break
      case "--promote-stable":
        args.promoteStable = true
        break
      case "--dry-run":
        args.dryRun = true
        break
      default:
        throw new Error(`Unknown flag: ${flag}`)
    }
  }
  return args
}

function validateArgs(args) {
  if (!args.version) throw new Error("--version is required")
  if (!VERSION_RE.test(args.version)) {
    throw new Error(`Invalid version: ${args.version}`)
  }
  if (!args.dist) throw new Error("--dist is required")
  if (!fs.existsSync(args.dist)) throw new Error(`dist not found: ${args.dist}`)
  if (!args.gitSha) args.gitSha = "unknown"
  if (!args.buildDate) args.buildDate = new Date().toISOString()
  if (!Number.isInteger(args.retain) || args.retain < 1) {
    throw new Error("--retain must be a positive integer")
  }
}

function detectPlatforms(distDir) {
  const subdirs = fs
    .readdirSync(distDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(DIST_PREFIX))
    .map((d) => d.name)
  return subdirs
    .map((name) => {
      const platform = distToPlatform(name)
      if (!platform) return null
      return { distName: name, platform, distPath: path.join(distDir, name) }
    })
    .filter(Boolean)
}

function ensureBinary(distPath, platform) {
  const binary = platformBinary(platform)
  const binaryPath = path.join(distPath, "bin", binary)
  if (!fs.existsSync(binaryPath)) {
    throw new Error(`Missing binary: ${binaryPath}`)
  }
  return binaryPath
}

async function archivePlatform({ distPath, platform, version, archivesDir }) {
  const ext = platformArchiveExt(platform)
  const name = archiveName(version, platform)
  const archivePath = path.join(archivesDir, name)
  const binDir = path.join(distPath, "bin")

  ensureBinary(distPath, platform)
  fs.mkdirSync(archivesDir, { recursive: true })

  if (ext === "tar.gz") {
    execFileSync("tar", ["-czf", path.resolve(archivePath), "."], {
      cwd: binDir,
      stdio: "inherit",
    })
  } else {
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath)
    execFileSync("zip", ["-rq", path.resolve(archivePath), "."], {
      cwd: binDir,
      stdio: "inherit",
    })
  }

  return { archivePath, archiveName: name, format: ext, ...(await statFileWithSha256(archivePath)) }
}

function key(...parts) {
  return [PATH_PREFIX, ...parts].join("/")
}

function metaRootKey(...parts) {
  return key(META_INF_PREFIX, ...parts)
}

function metaKey(channel, ...parts) {
  return metaRootKey("channels", channel, ...parts)
}

function releaseMetaKey(version, ...parts) {
  return metaRootKey("releases", version, ...parts)
}

// `dev-v*` versions belong to nightly and plain semver to stable; the two
// streams never mix. Clients rely on this: a nightly install refuses a version
// that does not carry the nightly shape rather than crossing channels, so a
// pointer published to the wrong stream would strand every client on it.
// `promoteNightly` defaults to true, so without this guard a manual
// `cos-release.mjs --version 2.0.4` would put a stable version on nightly.
function channelForVersion(version) {
  return version.startsWith("dev-v") ? "nightly" : "stable"
}

function requestedChannels(ctx) {
  const channels = []
  if (ctx.promoteNightly) channels.push("nightly")
  if (ctx.promoteStable) channels.push("stable")
  const own = channelForVersion(ctx.version)
  const crossed = channels.filter((channel) => channel !== own)
  if (crossed.length > 0) {
    throw new Error(
      `Refusing to promote ${ctx.version} to ${crossed.join(", ")}: it belongs to the ${own} channel. ` +
        (own === "stable"
          ? "Pass --no-promote-nightly --promote-stable for a stable release."
          : "dev-v* releases only ever promote to nightly."),
    )
  }
  return channels
}

function defaultManifestChannel(version, channels) {
  if (channels.includes("stable")) return "stable"
  if (channels.includes("nightly")) return "nightly"
  return version.startsWith("dev-v") ? "nightly" : "stable"
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

export async function uploadAllArchives(ctx, builds, options = {}) {
  const log = options.log ?? console.log
  const uploadFn = options.uploadFn ?? uploadFile
  const platforms = {}
  if (ctx.dryRun) {
    for (const b of builds) {
      log(`[dry-run] upload ${b.archivePath} -> ${b.targetKey}`)
      platforms[b.platform] = {
        archive: b.archiveName,
        format: b.format,
        binary: platformBinary(b.platform),
        checksum: b.sha256,
        size: b.size,
      }
    }
    return platforms
  }

  const results = await Promise.all(
    builds.map(async (b) => {
      log(`uploading ${b.platform}: ${b.archiveName} -> ${b.targetKey}`)
      const logFn = (msg) => log(`[${b.platform}] ${msg}`)
      const result = await withRetry(
        () =>
          uploadFn({
            client: ctx.client,
            Bucket: ctx.Bucket,
            Region: ctx.Region,
            filePath: b.archivePath,
            key: b.targetKey,
            contentType: "application/octet-stream",
            cacheControl: Cache.immutable,
            acl: "private",
            size: b.size,
            sha256: b.sha256,
            log: logFn,
          }),
        { retries: 3, delayMs: 10000, log: logFn },
      )
      return { platform: b.platform, archiveName: b.archiveName, result }
    }),
  )

  for (const r of results) {
    log(`  ✓ ${r.platform} (${(r.result.size / 1024 / 1024).toFixed(1)} MB)`)
    platforms[r.platform] = {
      archive: r.archiveName,
      format: r.result.format ?? platformArchiveExt(r.platform),
      binary: platformBinary(r.platform),
      checksum: r.result.sha256,
      size: r.result.size,
    }
  }
  return platforms
}

function logPreparedArchives(builds) {
  console.log("Prepared archives:")
  for (const build of builds) {
    console.log(
      `  - platform=${build.platform} archive=${build.archiveName} size=${formatBytes(build.size)} sha256=${build.sha256.slice(0, 12)} path=${build.archivePath} target=${build.targetKey}`,
    )
  }
}

function signReleaseObjectUrl(ctx, targetKey) {
  if (ctx.dryRun) {
    return {
      objectKey: targetKey,
      url: `https://example.invalid/${targetKey}?sign=dry-run`,
      expiresAt: new Date(Date.parse(ctx.buildDate) + PRESIGN_EXPIRES_SECONDS * 1000).toISOString(),
    }
  }
  const presigned = presignGetObjectUrl({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    key: targetKey,
    expiresIn: PRESIGN_EXPIRES_SECONDS,
  })
  return {
    objectKey: targetKey,
    url: presigned.url,
    expiresAt: presigned.expiresAt,
  }
}

function signArchiveUrls(ctx, builds, platforms) {
  return Object.fromEntries(
    builds.map((build) => {
      const presigned = signReleaseObjectUrl(ctx, build.targetKey)
      return [
        build.platform,
        {
          ...platforms[build.platform],
          objectKey: presigned.objectKey,
          url: presigned.url,
          expiresAt: presigned.expiresAt,
        },
      ]
    }),
  )
}

function buildManifest(ctx, platforms, channel) {
  return {
    version: ctx.version,
    channel,
    commit: ctx.gitSha,
    buildDate: ctx.buildDate,
    generatedAt: new Date().toISOString(),
    bootstrap: {
      sh: releaseMetaKey(ctx.version, "bootstrap.sh"),
      ps1: releaseMetaKey(ctx.version, "bootstrap.ps1"),
      manifest: releaseMetaKey(ctx.version, "manifest.json"),
    },
    platforms,
  }
}

function renderShellPlatformCase(platforms) {
  return Object.entries(platforms)
    .map(
      ([platform, info]) => `    "${platform}")
      ARCHIVE_URL=${shellQuote(info.url)}
      ARCHIVE_NAME=${shellQuote(info.archive)}
      ARCHIVE_FORMAT=${shellQuote(info.format)}
      ARCHIVE_CHECKSUM=${shellQuote(info.checksum)}
      DEFAULT_BINARY_NAME=${shellQuote(info.binary ?? platformBinary(platform))}
      ;;`,
    )
    .join("\n")
}

export function renderBootstrapSh({ version, channel, platforms }) {
  return `#!/bin/sh
set -e

VERSION="${version}"
CHANNEL="${channel}"
INSTALL_DIR="\${INSTALL_DIR:-\${HOME}/.local/bin}"
TEMP_DIR=$(mktemp -d)

cleanup() {
  [ -d "$TEMP_DIR" ] && rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

print_error() {
  echo "Error: $1" >&2
}

download() {
  if command -v curl > /dev/null 2>&1; then
    curl -fL --progress-bar "$1" -o "$2"
    return
  fi
  if command -v wget > /dev/null 2>&1; then
    wget -O "$2" "$1"
    return
  fi
  print_error "curl or wget is required"
  exit 1
}

# Git Bash ships no \`unzip\`, and the win32 archives are zips — so the one tool the old
# precheck demanded is the one a Windows user is least likely to have. Try, in order:
# unzip; bsdtar, which Windows 10 1803+ ships as tar.exe and which reads zip (GNU tar
# does not, hence discard-on-failure rather than a version test); PowerShell's
# Expand-Archive, whose arguments must be Windows paths, so cygpath does the translating.
extract_zip() {
  if command -v unzip > /dev/null 2>&1; then
    unzip -qo "$1" -d "$2"
    return
  fi
  if tar -xf "$1" -C "$2" 2>/dev/null; then
    return
  fi
  # \`powershell\` is the 5.1 stub; PowerShell 7 installs as \`pwsh\` and provides NO
  # \`powershell\` alias, so probing only the old name made a pwsh-only host fall through to
  # the error below even though Expand-Archive was right there.
  PS_EXE=""
  for candidate in powershell pwsh; do
    if command -v "$candidate" > /dev/null 2>&1; then PS_EXE="$candidate"; break; fi
  done
  if [ -n "$PS_EXE" ] && command -v cygpath > /dev/null 2>&1; then
    # Both paths come from mktemp, which honours \$TMPDIR — so they are environment-supplied,
    # and a \`'\` in one would close the PowerShell single-quoted string early and let the
    # rest parse as commands. PowerShell escapes a literal quote by doubling it.
    PS_SRC=$(cygpath -w "$1" | sed "s/'/''/g")
    PS_DST=$(cygpath -w "$2" | sed "s/'/''/g")
    "$PS_EXE" -NoProfile -NonInteractive -Command "Expand-Archive -LiteralPath '$PS_SRC' -DestinationPath '$PS_DST' -Force" && return
  fi
  print_error "extracting $1 needs one of: unzip, a tar that reads zip (Windows 10+ tar.exe), or powershell/pwsh"
  exit 1
}

verify_checksum() {
  if command -v shasum > /dev/null 2>&1; then
    ACTUAL=$(shasum -a 256 "$1" | awk '{print $1}')
  elif command -v sha256sum > /dev/null 2>&1; then
    ACTUAL=$(sha256sum "$1" | awk '{print $1}')
  else
    echo "Warning: no SHA256 verifier found, skipping checksum verification"
    return
  fi

  if [ "$ACTUAL" != "$2" ]; then
    print_error "checksum mismatch for $1"
    exit 1
  fi
}

resolve_executable() (
  EXECUTABLE="$1"
  LINKS=0
  # The runtime uses dirname(process.execPath). Follow the PATH entry's symlinks
  # with plain readlink so this also works without GNU readlink -f.
  while [ -L "$EXECUTABLE" ]; do
    [ "$LINKS" -lt 40 ] || return 1
    TARGET=$(readlink -- "$EXECUTABLE" 2>/dev/null) || return 1
    case "$TARGET" in
      /*) EXECUTABLE="$TARGET" ;;
      *) EXECUTABLE="$(dirname -- "$EXECUTABLE")/$TARGET" ;;
    esac
    LINKS=$((LINKS + 1))
  done
  [ -f "$EXECUTABLE" ] && [ -x "$EXECUTABLE" ] || return 1
  EXECUTABLE_DIR=$(CDPATH= cd -P -- "$(dirname -- "$EXECUTABLE")" 2>/dev/null && pwd -P) || return 1
  printf '%s/%s\\n' "$EXECUTABLE_DIR" "\${EXECUTABLE##*/}"
)

npm_shim_target() {
  # Match the two node exec lines emitted by npm cmd-shim. Only the global and
  # local npm layouts are accepted, and the shim is read as text.
  awk '
    { sub(/\\r$/, "") }
    NR == 1 && $0 != "#!/bin/sh" { exit }
    NR > 16 { exit }
    /^  exec "\\$basedir\\/node" +/ { bundled = $0 }
    /^  exec node +"\\$basedir\\/(node_modules|\\.\\.)\\/@clickzetta\\/cz-cli\\/bin\\/run\\.js" "\\$@"$/ {
      sub(/^  exec node +/, "")
      sub(/^  exec "\\$basedir\\/node" +/, "", bundled)
      if ($0 != bundled) exit
      sub(/^"\\$basedir\\//, "")
      sub(/" "\\$@"$/, "")
      print
      exit
    }
  ' "$1"
}

has_runtime_assets() (
  EXECUTABLE=$(resolve_executable "$1") || return 1
  NODE=node
  SHIM_TARGET=
  case "$EXECUTABLE" in
    */@clickzetta/cz-cli/bin/run.js) ;;
    *)
      case "$(uname -s)" in
        *CYGWIN*|*MINGW*|*MSYS*)
          SHIM_TARGET=$(npm_shim_target "$EXECUTABLE" 2>/dev/null) || SHIM_TARGET=
          if [ -n "$SHIM_TARGET" ]; then
            SHIM_DIR=$(dirname -- "$EXECUTABLE")
            EXECUTABLE=$(resolve_executable "$SHIM_DIR/$SHIM_TARGET") || return 1
            if [ -x "$SHIM_DIR/node" ]; then NODE="$SHIM_DIR/node"; fi
          fi
          ;;
      esac
      ;;
  esac

  NPM_LAUNCHER=0
  case "$EXECUTABLE" in
    */@clickzetta/cz-cli/bin/run.js)
      NPM_LAUNCHER=1
      LAUNCHER_PATH="$EXECUTABLE"
      if [ -n "$SHIM_TARGET" ] && command -v cygpath > /dev/null 2>&1; then
        LAUNCHER_PATH=$(cygpath -w "$EXECUTABLE") || return 1
      fi
      # Use the installed npm resolver without invoking its download path.
      NATIVE=$("$NODE" -e '
        const path = require("node:path")
        const binDir = path.dirname(process.argv[1])
        const pkg = require(path.join(binDir, "..", "package.json"))
        if (pkg.name !== "@clickzetta/cz-cli" || pkg.bin?.["cz-cli"] !== "bin/run.js") process.exit(1)
        if (pkg.version !== "0.1.0" && !process.argv[2].includes(pkg.version)) process.exit(1)
        const installed = require(path.join(binDir, "platform.js")).resolveInstalledBinary()
        if (!installed) process.exit(1)
        process.stdout.write(installed.binPath)
      ' -- "$LAUNCHER_PATH" "$VERSION" 2>/dev/null) || return 1
      case "$NATIVE" in
        [A-Za-z]:*|\\\\\\\\*)
          if command -v cygpath > /dev/null 2>&1; then
            NATIVE=$(cygpath -u "$NATIVE") || return 1
          fi
          ;;
      esac
      EXECUTABLE=$(resolve_executable "$NATIVE") || return 1
      ;;
  esac

  EXECUTABLE_DIR=$(dirname -- "$EXECUTABLE")
  for ASSET in ${CLICKZETTA_RUNTIME_ASSETS.map(shellQuote).join(" ")}; do
    [ -f "$EXECUTABLE_DIR/$ASSET" ] || return 1
  done
  if [ "$NPM_LAUNCHER" = 1 ]; then
    # A version mismatch can make run.js select a different binary on its retry.
    NATIVE_VERSION=$("$EXECUTABLE" --version 2>/dev/null) || return 1
    [ "$NATIVE_VERSION" = "$VERSION" ] || return 1
  fi
)

check_version() {
  EXISTING_PATH=$(command -v cz-cli 2>/dev/null || true)
  if [ -z "$EXISTING_PATH" ]; then
    return
  fi

  INSTALLED_VERSION=$("$EXISTING_PATH" --version 2>/dev/null || echo "")
  if [ -z "$INSTALLED_VERSION" ]; then
    print_error "PATH contains a cz-cli entry that cannot run --version: $EXISTING_PATH"
    print_error "Remove this stale entry from PATH or delete the broken file, then run the installer again."
    exit 1
  fi
  if [ "$INSTALLED_VERSION" = "$VERSION" ]; then
    if has_runtime_assets "$EXISTING_PATH"; then
      echo "Version $VERSION already installed"
      exit 0
    fi
    REPAIR_RUNTIME_ASSETS=1
    echo "Reinstalling version $VERSION to restore runtime assets"
  fi
}

platform() {
  OS=$(uname -s | tr '[:upper:]' '[:lower:]')
  ARCH=$(uname -m | tr '[:upper:]' '[:lower:]')

  case "$ARCH" in
    x86_64|amd64) ARCH="x64" ;;
    aarch64|arm64) ARCH="arm64" ;;
  esac

  # Git Bash / MSYS2 / Cygwin answer \`uname -s\` with MINGW64_NT-10.0-26200, MSYS_NT-…
  # or CYGWIN_NT-… — a POSIX shell on a Windows host, which is exactly what this script
  # runs in when a Windows user pipes it to bash. The win32 archives are built and
  # published like every other platform, so map onto them instead of letting the raw
  # uname string fall through to "unsupported platform", which read as "no Windows build
  # exists". This matches install.ps1's \`win32-$Arch\` platform key.
  case "$OS" in
    mingw*|msys*|cygwin*) OS="win32" ;;
  esac

  SUFFIX=""
  if [ "$OS" = "linux" ]; then
    # All x64 release artifacts use Bun's baseline runtime, including the
    # unsuffixed package. No AVX2 detection or separate download is needed.
    # libc: use the statically-linked musl build on musl distros, when forced
    # via CZ_LIBC=musl, or when the host glibc is older than the glibc binary's
    # minimum (GLIBC_2.25, e.g. CentOS/RHEL 7 at 2.17).
    CZ_LIBC="\${CZ_LIBC:-auto}"
    if [ "$CZ_LIBC" = "musl" ]; then
      SUFFIX="$SUFFIX-musl"
    elif [ "$CZ_LIBC" = "auto" ]; then
      if [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then
        SUFFIX="$SUFFIX-musl"
      else
        # \`|| true\`: a failing pipeline (ldd absent / no match) must not abort
        # under set -e; leave GLIBC empty and keep the glibc build.
        GLIBC=$(ldd --version 2>&1 | grep -oE '[0-9]+\\.[0-9]+' | tail -n1 || true)
        GMAJ=\${GLIBC%%.*}; GMIN=\${GLIBC##*.}
        if [ -n "$GLIBC" ] && { [ "$GMAJ" -lt 2 ] || { [ "$GMAJ" -eq 2 ] && [ "$GMIN" -lt 25 ]; }; }; then
          SUFFIX="$SUFFIX-musl"
        fi
      fi
    fi
  fi

  echo "$OS-$ARCH$SUFFIX"
}

main() {
  PLATFORM=$(platform)
  REPAIR_RUNTIME_ASSETS=0
  check_version

  case "$PLATFORM" in
${renderShellPlatformCase(platforms)}
    *)
      print_error "unsupported platform: $PLATFORM"
      exit 1
      ;;
  esac

  case "$ARCHIVE_FORMAT" in
    tar.gz)
      command -v tar > /dev/null 2>&1 || {
        print_error "tar is required"
        exit 1
      }
      ;;
    zip)
      # extract_zip picks between unzip / bsdtar / powershell, so nothing to require here.
      ;;
  esac

  ARCHIVE_PATH="$TEMP_DIR/$ARCHIVE_NAME"
  EXTRACT_DIR="$TEMP_DIR/extracted"
  mkdir -p "$EXTRACT_DIR"

  echo "Installing cz-cli v$VERSION for $PLATFORM ($CHANNEL)"
  echo "Downloading $ARCHIVE_NAME..."
  download "$ARCHIVE_URL" "$ARCHIVE_PATH"
  verify_checksum "$ARCHIVE_PATH" "$ARCHIVE_CHECKSUM"

  echo "Extracting..."
  case "$ARCHIVE_FORMAT" in
    tar.gz) tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR" ;;
    zip) extract_zip "$ARCHIVE_PATH" "$EXTRACT_DIR" ;;
  esac

  if [ ! -f "$EXTRACT_DIR/setup.sh" ]; then
    print_error "archive does not contain setup.sh"
    exit 1
  fi

  chmod +x "$EXTRACT_DIR/setup.sh"
  # The win32 archives carry cz-cli.exe. setup.sh already takes the name as an env
  # var, so this is the whole of what it needs to install a Windows build.
  #
  # Keyed off $PLATFORM, not $OS: platform() runs inside a command substitution, so the
  # OS it assigns lives and dies in that subshell and reads empty here.
  # DEFAULT_BINARY_NAME comes from the per-platform case above, which the generator writes
  # from platformBinary() — the same function that decided what to put IN the archive. A
  # second copy of the win32→.exe rule in shell could disagree with it.
  # \${BINARY_NAME:-…}: setup.sh reads BINARY_NAME as an override, so an environment that
  # already set it keeps winning. For every POSIX platform the default below is the same
  # name setup.sh would have chosen on its own, which makes this line a no-op there.
  BINARY_NAME="\${BINARY_NAME:-$DEFAULT_BINARY_NAME}"
  BINARY_NAME="$BINARY_NAME" \
  INSTALL_DIR="$INSTALL_DIR" \
  CZ_VERSION="$VERSION" \
  CZ_CHANNEL="$CHANNEL" \
  CZ_REPAIR_RUNTIME_ASSETS="$REPAIR_RUNTIME_ASSETS" \
  NON_INTERACTIVE="\${NON_INTERACTIVE:-}" \
  SKIP_PATH_PROMPT="\${SKIP_PATH_PROMPT:-}" \
  sh "$EXTRACT_DIR/setup.sh"

  if [ "$REPAIR_RUNTIME_ASSETS" = 1 ]; then
    if ! has_runtime_assets "$INSTALL_DIR/$BINARY_NAME"; then
      print_error "repair did not install a complete cz-cli at $INSTALL_DIR/$BINARY_NAME"
      exit 1
    fi
    TARGET_BINARY=$(resolve_executable "$INSTALL_DIR/$BINARY_NAME")
    PATH_BINARY=$(resolve_executable "$(command -v cz-cli 2>/dev/null)" || true)
    if [ -n "$PATH_BINARY" ] && [ "$PATH_BINARY" != "$TARGET_BINARY" ]; then
      echo "Warning: PATH still selects $PATH_BINARY. Use $TARGET_BINARY or put $INSTALL_DIR first on PATH." >&2
    fi
  fi
}

main
`
}

function renderPowerShellPlatformCase(platforms) {
  return Object.entries(platforms)
    .map(
      ([platform, info]) => `  ${psQuote(platform)} {
    $ArchiveUrl = ${psQuote(info.url)}
    $ArchiveName = ${psQuote(info.archive)}
    $ArchiveChecksum = ${psQuote(info.checksum)}
  }`,
    )
    .join("\n")
}

export function renderBootstrapPs1({ version, channel, platforms }) {
  const RUNTIME_ASSETS_PS = CLICKZETTA_RUNTIME_ASSETS.map(psQuote).join(", ")
  return `#!/usr/bin/env pwsh
$ErrorActionPreference = "Stop"
$Version = '${version}'
$Channel = '${channel}'
$InstallDir = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { Join-Path (Join-Path $HOME ".local") "bin" }
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cz-cli-" + [System.Guid]::NewGuid().ToString("n"))

New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

function Normalize-PathEntry($PathEntry) {
  if ([string]::IsNullOrWhiteSpace($PathEntry)) { return "" }
  return $PathEntry.Trim().TrimEnd("\\", "/").ToLowerInvariant()
}

function Test-PathEntry($PathValue, $Entry) {
  $NormalizedEntry = Normalize-PathEntry $Entry
  if ([string]::IsNullOrEmpty($NormalizedEntry)) { return $false }
  foreach ($Item in ($PathValue -split ";")) {
    if ((Normalize-PathEntry $Item) -eq $NormalizedEntry) { return $true }
  }
  return $false
}

function Resolve-InstallDir($InstallDir) {
  return [System.IO.Path]::GetFullPath($InstallDir)
}

function Add-InstallDirToPath($InstallDir) {
  $InstallDir = Resolve-InstallDir $InstallDir
  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not (Test-PathEntry $UserPath $InstallDir)) {
    $NewUserPath = if ([string]::IsNullOrEmpty($UserPath)) { $InstallDir } else { "$UserPath;$InstallDir" }
    [Environment]::SetEnvironmentVariable("Path", $NewUserPath, [EnvironmentVariableTarget]::User)
  }
  if (-not (Test-PathEntry $env:Path $InstallDir)) {
    $env:Path = if ([string]::IsNullOrEmpty($env:Path)) { $InstallDir } else { "$env:Path;$InstallDir" }
  }
}

function Repair-InstallDirPath($InstallDir) {
  try {
    Add-InstallDirToPath $InstallDir
    Write-Host "Current shell PATH updated. You can run: cz-cli --version"
  } catch {
    Write-Host "Could not add $InstallDir to User PATH automatically." -ForegroundColor Yellow
    Write-Host "Run this PowerShell command manually:"
    Write-Host "[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';$InstallDir', [EnvironmentVariableTarget]::User)"
  }
}

function Copy-RuntimeAssets($ExtractDir, $InstallDir) {
  # The compiled cz-cli resolves these from dirname(process.execPath) at runtime
  # (runtime-assets.ts resolveRuntimeModulePath). Two of them are REQUIRED and
  # throw "Missing ClickZetta runtime asset" when absent, which kills every
  # \`cz-cli agent\` / \`agent llm\` invocation — so a Windows install that copied
  # only the .exe had a working \`--version\` and a dead agent. The list is
  # generated from CLICKZETTA_RUNTIME_ASSETS so it cannot drift from the sh
  # installer's. .tsx/.ts ship as raw source on purpose (pre-bundling would embed
  # a second @opentui/core).
  foreach ($Asset in @(${RUNTIME_ASSETS_PS})) {
    $Source = Join-Path $ExtractDir $Asset
    if (Test-Path -LiteralPath $Source) {
      Copy-Item -LiteralPath $Source -Destination (Join-Path $InstallDir $Asset) -Force
    }
  }
}

function Copy-BundledSkills($SkillsSource) {
  $BuiltinDest = Join-Path (Join-Path (Join-Path $HOME ".clickzetta") "skills") ".builtin"
  Remove-Item -LiteralPath $BuiltinDest -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $BuiltinDest | Out-Null

  if (Test-Path -LiteralPath $SkillsSource) {
    Get-ChildItem -LiteralPath $SkillsSource -Directory | ForEach-Object {
      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $BuiltinDest $_.Name) -Recurse -Force
    }
  }
}

function Cleanup-ExternalAgentSkill() {
  # External AI clients (Claude Code / Cursor / Codex) are no longer wired up by
  # auto-installing a skill. They now integrate via MCP — run \`cz-cli mcp init\`.
  # Remove any skill (current or deprecated aliases) left by older installers so
  # an upgrade doesn't leave a stale cz-cli skill behind.
  $AgentDirs = @(
    @(".claude", "skills"),
    @(".agents", "skills"),
    @(".kiro", "skills"),
    @(".cursor", "skills"),
    @(".codex", "skills"),
    @(".openclaw", "workspace", "skills"),
    @(".singclaw", "workspace", "skills")
  )
  $LegacySkills = @("cz-cli", "czagent", "czcli", "cz-cli-v2")

  foreach ($Segments in $AgentDirs) {
    try {
      $AgentDir = $HOME
      foreach ($Segment in $Segments) {
        $AgentDir = Join-Path $AgentDir $Segment
      }
      foreach ($Legacy in $LegacySkills) {
        Remove-Item -LiteralPath (Join-Path $AgentDir $Legacy) -Recurse -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
}

$InstallDir = Resolve-InstallDir $InstallDir

try {
  $BinaryTarget = Join-Path $InstallDir "cz-cli.exe"
  if (Test-Path -LiteralPath $BinaryTarget) {
    $InstalledTargetVersion = (& $BinaryTarget --version 2>$null).Trim()
    if ($InstalledTargetVersion -eq $Version) {
      Repair-InstallDirPath $InstallDir
      Write-Host "Version $Version is present; refreshing installation files"
    }
  }

  $InstalledCommand = Get-Command cz-cli -ErrorAction SilentlyContinue
  if ($InstalledCommand) {
    $InstalledVersion = (& cz-cli --version 2>$null).Trim()
    if ($InstalledVersion -eq $Version) {
      Repair-InstallDirPath $InstallDir
      Write-Host "Version $Version is present; refreshing installation files"
    }
  }

  $Arch = switch ($env:PROCESSOR_ARCHITECTURE) {
    "AMD64" { "x64" }
    "ARM64" { "arm64" }
    default { $env:PROCESSOR_ARCHITECTURE.ToLowerInvariant() }
  }
  $Platform = "win32-$Arch"

  switch ($Platform) {
${renderPowerShellPlatformCase(platforms)}
    default { throw "unsupported platform: $Platform" }
  }

  Write-Host "Installing cz-cli v$Version for $Platform ($Channel)"
  $ArchivePath = Join-Path $TempDir $ArchiveName
  $ExtractDir = Join-Path $TempDir "extracted"

  Write-Host "Downloading $ArchiveName..."
  Invoke-WebRequest -Uri $ArchiveUrl -OutFile $ArchivePath

  $ActualChecksum = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualChecksum -ne $ArchiveChecksum.ToLowerInvariant()) {
    throw "checksum mismatch for $ArchiveName"
  }

  Write-Host "Extracting..."
  Expand-Archive -LiteralPath $ArchivePath -DestinationPath $ExtractDir -Force

  $BinarySource = Join-Path $ExtractDir "cz-cli.exe"
  if (-not (Test-Path $BinarySource)) {
    throw "archive does not contain cz-cli.exe"
  }

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Copy-Item -LiteralPath $BinarySource -Destination $BinaryTarget -Force
  $AgentTarget = Join-Path $InstallDir "cz-agent.cmd"
  Set-Content -LiteralPath $AgentTarget -Value @(
    "@echo off"
    '"%~dp0cz-cli.exe" agent %*'
  )
  Copy-RuntimeAssets $ExtractDir $InstallDir
  $SkillsSource = Join-Path $ExtractDir "skills"
  Copy-BundledSkills $SkillsSource
  Cleanup-ExternalAgentSkill

  $MetadataDir = Join-Path $HOME ".clickzetta"
  New-Item -ItemType Directory -Force -Path $MetadataDir | Out-Null
  $Metadata = @{
    version = 1
    method = "curl"
    installed_path = $BinaryTarget
    channel = $Channel
    binary_version = $Version
    updated_at = [DateTime]::UtcNow.ToString("o")
  } | ConvertTo-Json -Depth 4
  Set-Content -LiteralPath (Join-Path $MetadataDir "install.json") -Value $Metadata

  Write-Host "Installed to $BinaryTarget"
  Repair-InstallDirPath $InstallDir
} finally {
  if (Test-Path $TempDir) {
    Remove-Item -LiteralPath $TempDir -Recurse -Force
  }
}
`
}

async function writeManifest(ctx, manifest) {
  if (ctx.dryRun) {
    console.log(`[dry-run] write manifest -> ${releaseMetaKey(manifest.version, "manifest.json")}`)
    console.log(JSON.stringify(manifest, null, 2))
    return
  }
  await putJson({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    body: manifest,
    key: releaseMetaKey(manifest.version, "manifest.json"),
    cacheControl: Cache.bootstrap,
    acl: "public-read",
  })
  console.log(`  ✓ manifest -> ${releaseMetaKey(manifest.version, "manifest.json")}`)
}

async function writeBootstrap(ctx, name, body, contentType) {
  if (ctx.dryRun) {
    console.log(`[dry-run] write ${name} -> ${releaseMetaKey(ctx.version, name)}`)
    return
  }
  await putText({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    body,
    key: releaseMetaKey(ctx.version, name),
    contentType,
    cacheControl: Cache.bootstrap,
    acl: "public-read",
  })
  console.log(`  ✓ ${name} -> ${releaseMetaKey(ctx.version, name)}`)
}

async function writeChannelManifest(ctx, channel, manifest) {
  if (ctx.dryRun) {
    console.log(`[dry-run] write manifest -> ${metaKey(channel, "manifest.json")}`)
    return
  }
  await putJson({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    body: { ...manifest, channel },
    key: metaKey(channel, "manifest.json"),
    cacheControl: Cache.bootstrap,
    acl: "public-read",
  })
  console.log(`  ✓ manifest -> ${metaKey(channel, "manifest.json")}`)
}

async function writeChannelBootstrap(ctx, channel, name, body, contentType) {
  const target = metaKey(channel, name)
  if (ctx.dryRun) {
    console.log(`[dry-run] write ${name} -> ${target}`)
    return
  }
  await putText({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    body,
    key: target,
    contentType,
    cacheControl: Cache.bootstrap,
    acl: "public-read",
  })
  console.log(`  ✓ ${name} -> ${target}`)
}

async function resolveChannelPromotions(ctx) {
  const channels = requestedChannels(ctx)
  if (ctx.dryRun) {
    return { existing: undefined, channels }
  }

  const existing = await getJson({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    key: metaRootKey("versions.json"),
  })
  return {
    existing,
    channels: channels.filter((channel) => {
      const current = typeof existing?.[channel] === "string" ? existing[channel].trim() : undefined
      if (current && compareReleaseVersions(ctx.version, current) < 0) {
        console.log(`  ⚠ skipping ${channel}: current ${current} > ${ctx.version}`)
        return false
      }
      return true
    }),
  }
}

export function retainedVersionHistory(ctx, channels, existingDoc) {
  const existing = existingDoc?.versions ?? []
  const own = channelForVersion(ctx.version)
  const current = {
    version: ctx.version,
    released_at: ctx.buildDate,
    channel_tags: [...channels],
  }
  const previous = existing
    .filter((entry) => entry.version !== ctx.version && channelForVersion(entry.version) === own)
    .map((entry) => ({
      ...entry,
      channel_tags: entry.channel_tags?.filter((tag) => !channels.includes(tag)) ?? [],
    }))
  // Each stream owns its retention window; publishing one cannot evict the other.
  return [
    ...[current, ...previous].slice(0, ctx.retain),
    ...existing.filter((entry) => channelForVersion(entry.version) !== own),
  ]
}

async function updateVersions(ctx, channels, existingDoc) {
  const target = metaRootKey("versions.json")
  const existing = existingDoc ?? null
  const next = retainedVersionHistory(ctx, channels, existing)

  const doc = {
    updated_at: ctx.buildDate,
    stable: existing?.stable,
    nightly: existing?.nightly,
    versions: next,
  }
  if (channels.includes("nightly")) doc.nightly = ctx.version
  if (channels.includes("stable")) doc.stable = ctx.version

  if (ctx.dryRun) {
    console.log(`[dry-run] write ${target}`)
    console.log(JSON.stringify(doc, null, 2))
    return doc
  }
  await putJson({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    body: doc,
    key: target,
    cacheControl: Cache.short,
  })
  console.log(`  ✓ versions.json (kept ${next.length})`)
  return doc
}

export async function retentionCleanup(ctx, versionsDoc) {
  // Nightly publication must never evict historical stable artifacts.
  if (ctx.version.startsWith("dev-v")) return

  const keep = new Set(versionsDoc.versions.map((v) => v.version))
  if (versionsDoc.stable) keep.add(versionsDoc.stable)
  if (versionsDoc.nightly) keep.add(versionsDoc.nightly)
  keep.add(ctx.version)

  if (ctx.dryRun) {
    console.log(`[dry-run] retention keep set: ${[...keep].join(", ")}`)
    return
  }

  const allKeys = await listPrefix({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    prefix: `${PATH_PREFIX}/`,
  })

  const versionDirs = new Map()
  for (const k of allKeys) {
    const rel = k.slice(PATH_PREFIX.length + 1)
    const m = rel.match(/^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\//)
    if (!m) continue
    const ver = m[1]
    if (!versionDirs.has(ver)) versionDirs.set(ver, [])
    versionDirs.get(ver).push(k)
  }

  const toDelete = []
  for (const [ver, keys] of versionDirs) {
    if (!keep.has(ver)) toDelete.push(...keys)
  }

  if (toDelete.length === 0) {
    console.log(`  ✓ retention: nothing to delete (${versionDirs.size} versions on COS)`)
    return
  }

  await deleteObjects({
    client: ctx.client,
    Bucket: ctx.Bucket,
    Region: ctx.Region,
    keys: toDelete,
  })
  const evicted = [...versionDirs.keys()].filter((v) => !keep.has(v))
  console.log(
    `  ✓ retention: deleted ${toDelete.length} keys across ${evicted.length} version(s): ${evicted.join(", ")}`,
  )
}

function writeJobSummary(builds, manifest, versionsDoc) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (!summaryPath) return
  const lines = []
  lines.push(`## cz-cli release ${manifest.version}`)
  lines.push("")
  lines.push(`- commit: \`${manifest.commit}\``)
  lines.push(`- buildDate: \`${manifest.buildDate}\``)
  lines.push(`- versions kept: ${versionsDoc.versions.length}`)
  lines.push(`- channel pointers: stable=\`${versionsDoc.stable ?? "-"}\` nightly=\`${versionsDoc.nightly ?? "-"}\``)
  lines.push("")
  lines.push("| Platform | Archive | Size | SHA256 |")
  lines.push("|---|---|---:|---|")
  for (const [platform, p] of Object.entries(manifest.platforms)) {
    const sizeMb = p.size === 0 ? "-" : `${(p.size / 1024 / 1024).toFixed(1)} MB`
    lines.push(`| \`${platform}\` | \`${p.archive}\` | ${sizeMb} | \`${p.checksum.slice(0, 12)}…\` |`)
  }
  fs.appendFileSync(summaryPath, lines.join("\n") + "\n")
}

async function main() {
  const _log = console.log
  console.log = (...args) => _log(`[${new Date().toISOString()}]`, ...args)

  const args = parseArgs(process.argv.slice(2))
  validateArgs(args)

  console.log(`cz-cli COS release ${args.version} (dry-run=${args.dryRun})`)
  const platforms = detectPlatforms(args.dist)
  if (platforms.length === 0) {
    throw new Error(`No dist platforms found under ${args.dist}`)
  }
  console.log(`Detected ${platforms.length} platform(s): ${platforms.map((p) => p.platform).join(", ")}`)

  const archivesDir = path.join(args.dist, "archives")
  const builds = []
  for (const p of platforms) {
    const t0 = Date.now()
    const built = await archivePlatform({
      distPath: p.distPath,
      platform: p.platform,
      version: args.version,
      archivesDir,
    })
    console.log(`  ✓ Archived ${p.platform} (${formatBytes(built.size)}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`)
    builds.push({ platform: p.platform, targetKey: key(args.version, p.platform, built.archiveName), ...built })
  }
  logPreparedArchives(builds)

  const cos = args.dryRun
    ? {
        client: null,
        Bucket: process.env.COS_BUCKET ?? "DRY",
        Region: process.env.COS_REGION ?? "DRY",
        accelerate: false,
      }
    : createClient()
  const ctx = { ...args, ...cos }

  console.log(`Uploading archives... (accelerate=${cos.accelerate ?? false})`)
  const uploadedPlatforms = await uploadAllArchives(ctx, builds)
  const manifestPlatforms = signArchiveUrls(ctx, builds, uploadedPlatforms)
  const promotionPlan = await resolveChannelPromotions(ctx)
  const manifest = buildManifest(ctx, manifestPlatforms, defaultManifestChannel(ctx.version, promotionPlan.channels))

  console.log("Writing META-INF assets...")
  await writeManifest(ctx, manifest)
  await writeBootstrap(
    ctx,
    "bootstrap.sh",
    renderBootstrapSh({
      version: manifest.version,
      channel: manifest.channel,
      platforms: manifest.platforms,
    }),
    "text/x-shellscript; charset=utf-8",
  )
  await writeBootstrap(
    ctx,
    "bootstrap.ps1",
    renderBootstrapPs1({
      version: manifest.version,
      channel: manifest.channel,
      platforms: manifest.platforms,
    }),
    "text/plain; charset=utf-8",
  )

  for (const channel of promotionPlan.channels) {
    console.log(`Updating /${channel} assets...`)
    await writeChannelManifest(ctx, channel, manifest)
    await writeChannelBootstrap(
      ctx,
      channel,
      "bootstrap.sh",
      renderBootstrapSh({
        version: manifest.version,
        channel,
        platforms: manifest.platforms,
      }),
      "text/x-shellscript; charset=utf-8",
    )
    await writeChannelBootstrap(
      ctx,
      channel,
      "bootstrap.ps1",
      renderBootstrapPs1({
        version: manifest.version,
        channel,
        platforms: manifest.platforms,
      }),
      "text/plain; charset=utf-8",
    )
  }

  console.log("Updating versions.json...")
  const versionsDoc = await updateVersions(ctx, promotionPlan.channels, promotionPlan.existing)

  console.log("Retention cleanup...")
  await retentionCleanup(ctx, versionsDoc)

  writeJobSummary(builds, manifest, versionsDoc)
  console.log("Done.")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.stack ?? err.message ?? err)
    process.exit(1)
  })
}
