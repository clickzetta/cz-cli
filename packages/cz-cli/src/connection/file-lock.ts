import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"

const SYNC_STALE_MS = 15_000
const SYNC_TIMEOUT_MS = 10_000
const ASYNC_STALE_MS = 90_000
const ASYNC_TIMEOUT_MS = 60_000
const UNREADABLE_GRACE_MS = 1_000
const DEAD_PID_GRACE_MS = 100

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))
const heldSyncLocks = new Set<string>()
const asyncQueues = new Map<string, Promise<void>>()

interface LockRecord {
  pid: number
  token: string
  createdAt: number
}

/**
 * Synchronous cross-process mutex for short atomic file read-modify-write
 * operations on ~/.clickzetta/profiles.toml.
 */
export function withFileLockSync<T>(lockPath: string, fn: () => T): T {
  if (heldSyncLocks.has(lockPath)) return fn()
  mkdirSync(dirname(lockPath), { recursive: true })
  const token = acquireLockSync(lockPath, SYNC_STALE_MS, SYNC_TIMEOUT_MS)
  heldSyncLocks.add(lockPath)
  try {
    return fn()
  } finally {
    heldSyncLocks.delete(lockPath)
    releaseLock(lockPath, token)
  }
}

/**
 * Asynchronous cross-process mutex for serializing OAuth refresh-token
 * exchanges across concurrent CLI processes sharing one session.
 *
 * When the lock directory is non-writable (EACCES/EPERM/EROFS), runs `fn()`
 * directly so downstream token persistence still surfaces its explicit
 * `OAUTH_PERSIST_FAILED` error rather than failing before the refresh attempt.
 */
export async function withRefreshLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  return enqueueInProcess(lockPath, async () => {
    const acquired = await acquireLockAsync(lockPath, ASYNC_STALE_MS, ASYNC_TIMEOUT_MS)
    if (acquired === undefined) return fn()
    try {
      return await fn()
    } finally {
      releaseLock(lockPath, acquired)
    }
  })
}

function acquireLockSync(lockPath: string, staleMs: number, timeoutMs: number): string {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const attempt = tryOpenLock(lockPath)
    if (attempt.status === "acquired") return attempt.token
    if (attempt.status === "unwritable") throw attempt.error
    evictIfStale(lockPath, staleMs)
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockPath}`)
    Atomics.wait(sleepBuffer, 0, 0, jitterMs())
  }
}

async function acquireLockAsync(lockPath: string, staleMs: number, timeoutMs: number): Promise<string | undefined> {
  try {
    mkdirSync(dirname(lockPath), { recursive: true })
  } catch (err) {
    if (isUnwritableError(err)) return undefined
    throw err
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const attempt = tryOpenLock(lockPath)
    if (attempt.status === "acquired") return attempt.token
    if (attempt.status === "unwritable") return undefined
    evictIfStale(lockPath, staleMs)
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockPath}`)
    await new Promise((resolve) => setTimeout(resolve, jitterMs()))
  }
}

function tryOpenLock(
  lockPath: string,
):
  | { status: "acquired"; token: string }
  | { status: "contended" }
  | { status: "unwritable"; error: unknown } {
  const token = randomUUID()
  try {
    const fd = openSync(lockPath, "wx", 0o600)
    try {
      const record: LockRecord = { pid: process.pid, token, createdAt: Date.now() }
      writeFileSync(fd, JSON.stringify(record), "utf-8")
    } finally {
      closeSync(fd)
    }
    return { status: "acquired", token }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "EEXIST") return { status: "contended" }
    if (isUnwritableError(err)) return { status: "unwritable", error: err }
    throw err
  }
}

function evictIfStale(lockPath: string, staleMs: number): void {
  try {
    const stat = statSync(lockPath)
    const raw = readFileSync(lockPath, "utf-8")
    const now = Date.now()
    const parsed = parseLockRecord(raw)
    if (!parsed) {
      if (now - stat.mtimeMs <= UNREADABLE_GRACE_MS) return
      if (readFileSync(lockPath, "utf-8") === raw) unlinkSync(lockPath)
      return
    }
    const age = now - parsed.createdAt
    const deadOwner = age > DEAD_PID_GRACE_MS && !isProcessAlive(parsed.pid)
    if (!deadOwner && age <= staleMs) return
    if (readFileSync(lockPath, "utf-8") === raw) unlinkSync(lockPath)
  } catch {
    // Another process already released or rotated the lockfile.
  }
}

function releaseLock(lockPath: string, ownerToken: string): void {
  try {
    const parsed = parseLockRecord(readFileSync(lockPath, "utf-8"))
    if (parsed?.token === ownerToken) unlinkSync(lockPath)
  } catch {
    // Already removed.
  }
}

function parseLockRecord(raw: string): LockRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<LockRecord>
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.token === "string" &&
      typeof parsed.createdAt === "number"
    ) {
      return { pid: parsed.pid, token: parsed.token, createdAt: parsed.createdAt }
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
