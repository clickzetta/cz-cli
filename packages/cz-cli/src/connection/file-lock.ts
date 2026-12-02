import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"

const SYNC_STALE_MS = 15 * 60_000
const SYNC_TIMEOUT_MS = 10_000
const ASYNC_STALE_MS = 15 * 60_000
const ASYNC_TIMEOUT_MS = 11 * 60_000
const DEFAULT_HEARTBEAT_MS = 2_000
const UNREADABLE_GRACE_MS = 2_000
const DEAD_PID_GRACE_MS = 100

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))
const heldSyncLocks = new Set<string>()
const asyncQueues = new Map<string, Promise<void>>()

interface LockRecord {
  pid: number
  token: string
}

export interface RefreshLockOptions {
  staleMs?: number
  timeoutMs?: number
  heartbeatMs?: number
  onUnwritable?: (err: unknown) => never
}

/**
 * Synchronous cross-process mutex for short atomic file read-modify-write
 * operations on ~/.clickzetta/profiles.toml.
 *
 * Uses a lock directory (`mkdirSync`) containing `<token>.lease` so stale-lock
 * reclamation only unlinks a specific dead owner's lease file and uses `rmdir`
 * (which fails atomically with ENOTEMPTY if a new owner already placed its
 * lease), eliminating TOCTOU unlink races across concurrent reclaimers.
 */
export function withFileLockSync<T>(lockDir: string, fn: () => T): T {
  if (heldSyncLocks.has(lockDir)) return fn()
  mkdirSync(dirname(lockDir), { recursive: true })
  const token = acquireLockSync(lockDir, SYNC_STALE_MS, SYNC_TIMEOUT_MS)
  heldSyncLocks.add(lockDir)
  try {
    return fn()
  } finally {
    heldSyncLocks.delete(lockDir)
    releaseLock(lockDir, token)
  }
}

/**
 * Asynchronous cross-process mutex for serializing OAuth refresh-token
 * exchanges across concurrent CLI processes sharing one session.
 *
 * Renews `<token>.lease` mtime via a periodic heartbeat while held so a live
 * slow exchange (up to 10 minutes in `oauth.ts`) never loses ownership, while
 * dead owners (`ESRCH`) are reclaimed within ~100ms.
 */
export async function withRefreshLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  options?: RefreshLockOptions,
): Promise<T> {
  return enqueueInProcess(lockDir, async () => {
    const token = await acquireLockAsync(lockDir, options)
    const stopHeartbeat = startHeartbeat(
      join(lockDir, `${token}.lease`),
      options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    )
    try {
      return await fn()
    } finally {
      stopHeartbeat()
      releaseLock(lockDir, token)
    }
  })
}

function acquireLockSync(lockDir: string, staleMs: number, timeoutMs: number): string {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const attempt = tryOpenLock(lockDir)
    if (attempt.status === "acquired") return attempt.token
    if (attempt.status === "unwritable") throw attempt.error
    evictIfStale(lockDir, staleMs)
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockDir}`)
    Atomics.wait(sleepBuffer, 0, 0, jitterMs())
  }
}

async function acquireLockAsync(lockDir: string, options?: RefreshLockOptions): Promise<string> {
  const staleMs = options?.staleMs ?? ASYNC_STALE_MS
  const timeoutMs = options?.timeoutMs ?? ASYNC_TIMEOUT_MS
  try {
    mkdirSync(dirname(lockDir), { recursive: true })
  } catch (err) {
    if (isUnwritableError(err) && options?.onUnwritable) options.onUnwritable(err)
    throw err
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const attempt = tryOpenLock(lockDir)
    if (attempt.status === "acquired") return attempt.token
    if (attempt.status === "unwritable") {
      if (options?.onUnwritable) options.onUnwritable(attempt.error)
      throw attempt.error
    }
    evictIfStale(lockDir, staleMs)
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockDir}`)
    await new Promise((resolve) => setTimeout(resolve, jitterMs()))
  }
}

function tryOpenLock(
  lockDir: string,
):
  | { status: "acquired"; token: string }
  | { status: "contended" }
  | { status: "unwritable"; error: unknown } {
  const token = randomUUID()
  try {
    mkdirSync(lockDir, { mode: 0o700 })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EEXIST") return { status: "contended" }
    if (isUnwritableError(err)) return { status: "unwritable", error: err }
    throw err
  }
  const leasePath = join(lockDir, `${token}.lease`)
  try {
    const fd = openSync(leasePath, "wx", 0o600)
    try {
      const record: LockRecord = { pid: process.pid, token }
      writeFileSync(fd, JSON.stringify(record), "utf-8")
    } finally {
      closeSync(fd)
    }
    return { status: "acquired", token }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // An empty-directory cleanup may remove lockDir in the microsecond before
    // lease creation; retry acquisition cleanly rather than entering unlocked.
    if (code === "ENOENT") return { status: "contended" }
    try {
      rmdirSync(lockDir)
    } catch {
      // Best-effort cleanup on unexpected write failure.
    }
    if (isUnwritableError(err)) return { status: "unwritable", error: err }
    throw err
  }
}

function evictIfStale(lockDir: string, staleMs: number): void {
  let entries: string[]
  try {
    entries = readdirSync(lockDir)
  } catch {
    return
  }
  const now = Date.now()
  if (entries.length === 0) {
    try {
      if (now - statSync(lockDir).mtimeMs > UNREADABLE_GRACE_MS) rmdirSync(lockDir)
    } catch {
      // Concurrent owner populated or removed lockDir.
    }
    return
  }
  let removedAny = false
  for (const entry of entries) {
    const entryPath = join(lockDir, entry)
    try {
      const stat = statSync(entryPath)
      const parsed = parseLockRecord(readFileSync(entryPath, "utf-8"))
      const age = now - stat.mtimeMs
      if (!parsed) {
        if (age <= UNREADABLE_GRACE_MS) continue
        unlinkSync(entryPath)
        removedAny = true
        continue
      }
      const deadOwner = age > DEAD_PID_GRACE_MS && !isProcessAlive(parsed.pid)
      if (!deadOwner && age <= staleMs) continue
      unlinkSync(entryPath)
      removedAny = true
    } catch {
      // Another reclaimer or the owner already removed this specific lease file.
    }
  }
  if (!removedAny) return
  try {
    rmdirSync(lockDir)
  } catch {
    // ENOTEMPTY if a new owner already placed a fresh lease inside lockDir.
  }
}

function startHeartbeat(leasePath: string, intervalMs: number): () => void {
  const timer = setInterval(() => {
    try {
      const now = new Date()
      utimesSync(leasePath, now, now)
    } catch {
      // Lease already released.
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

function releaseLock(lockDir: string, ownerToken: string): void {
  try {
    unlinkSync(join(lockDir, `${ownerToken}.lease`))
  } catch {
    return
  }
  try {
    rmdirSync(lockDir)
  } catch {
    // Another lease present or directory already removed.
  }
}

function parseLockRecord(raw: string): LockRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord>
    if (typeof parsed.pid === "number" && typeof parsed.token === "string") {
      return { pid: parsed.pid, token: parsed.token }
    }
    return undefined
  } catch {
    return undefined
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

function isUnwritableError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === "EACCES" || code === "EPERM" || code === "EROFS"
}

function jitterMs(): number {
  return 5 + Math.floor(Math.random() * 20)
}

async function enqueueInProcess<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = asyncQueues.get(key) ?? Promise.resolve()
  const release = Promise.withResolvers<void>()
  const current = previous.then(() => release.promise)
  asyncQueues.set(key, current)
  await previous
  try {
    return await fn()
  } finally {
    release.resolve()
    if (asyncQueues.get(key) === current) asyncQueues.delete(key)
  }
}
