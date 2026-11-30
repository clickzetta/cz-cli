import { requireWriteApproval } from "./write-approval.js"
import type { Argv } from "yargs"
import { readFileSync, openSync, readSync, closeSync } from "node:fs"
import { analyzeSql, isLexicalSqlSetting, isReadonlySqlSetting, splitSql, JobStatus, requestRaw, getCurrentUser, type JobID, type QueryResult } from "@clickzetta/sdk"
import type { GlobalArgs } from "../cli.js"
import { success, successRows, error, handledError, parseOutputArgs, renderOutput, renderErrorOutput, EXIT_BIZ_ERROR } from "../output/index.js"
import { maskRows } from "../output/masking.js"
import { logOperation } from "../logger.js"
import { type ExecContext, classifyExecError, execSql, execSqlWithRetry, getExecContext, isQueryResult, validateIdentifier } from "./exec.js"
import { formatBillingError } from "./billing-error.js"
import { findTopLevelLimit } from "../sql/limit-probe.js"
import { isUnrestrictedWrite } from "../sql/write-guard.js"
import { czConfigBool, CZ_CONFIG_FILE } from "../config/cz-config.js"

const SELECT_RE = /^\s*(SELECT\b|WITH\b[\s\S]*?\bSELECT\b|SHOW\b)/i
const SHOW_RE = /^\s*SHOW\b/i
const TABLE_NOT_FOUND_RE = /Table.*?not found/i
const COLUMN_NOT_FOUND_RE = /(Unknown column|Column.*?not found)/i
const TABLE_FROM_SQL_RE = /\b(?:FROM|INTO|UPDATE|TABLE)\s+(?:[\w.]+\.)?(\w+)/i
const SQL_DIALECT_ERROR_RE = /\b(?:syntax error|parse error|parser error|unexpected token)\b/i
const COPY_FILE_FORMAT_ERROR_RE = /\bfile format not specified\b/i

const DEFAULT_FIELD_MAX = 3000

interface SqlArgs extends GlobalArgs {
  statement?: string
  /** yargs' operand list: the command word, then anything after `--`. */
  _?: unknown[]
  write: boolean
  "with-schema": boolean
  "truncate": boolean
  mask: boolean
  file?: string
  execute?: string
  stdin: boolean
  sync: boolean
  async: boolean
  timeout: number
  /** --timeout as given; undefined when the 300s default applies. */
  explicitTimeout?: number
  variable?: string[]
  set?: string[]
  "job-profile"?: string
  "header": boolean
  N?: boolean
  "limit": number
  batch: boolean
  "dry-run": boolean
}

/** Config key that turns `;` statement splitting off. */
export const SQL_SPLIT_CONFIG_KEY = "sql_split"

/**
 * cz_change (temporary): whether to split the input into `;`-separated statements.
 *
 * ClickZetta has server-side syntax that carries a `;` INSIDE a single statement,
 * outside any string literal, quoted identifier, or comment. splitSql only knows
 * those three shelters, so it chops such a statement into fragments and submits
 * each half on its own — which the server rejects. Until the splitter understands
 * that grammar, `"sql_split": false` in the config file submits the text verbatim.
 *
 * Config-file only, deliberately: the statements that need it are written by the
 * agent and by scripts that build their own `cz-cli sql` command line, so a
 * per-invocation flag would have to be threaded through every one of those call
 * sites. Setting it once covers them all.
 *
 * Splitting stays ON when unset: multi-statement input is the common case and
 * every existing caller depends on it.
 */
export async function isSplitEnabled(): Promise<boolean> {
  return await czConfigBool(SQL_SPLIT_CONFIG_KEY) ?? true
}

/**
 * The statements to execute, in submission order.
 *
 * With splitting off this is the whole input as ONE statement. The single trailing
 * `;` is dropped because splitSql drops it too and execSql appends its own `\n;`
 * terminator — keeping it would submit `…;\n;`, i.e. a trailing empty statement
 * that the split path never produces. Comment-only input is filtered out either
 * way so the caller still gets "No SQL statements found." rather than a job.
 */
export function resolveStatements(sql: string, splitEnabled: boolean): string[] {
  const raw = splitEnabled ? splitSql(sql) : [sql.replace(/\s*;\s*$/, "")]
  return raw.map((s) => s.trim()).filter((s) => s && analyzeSql(s).statements.length > 0)
}

interface TruncateResult {
  rows: unknown[][]
  truncated: { col: string; originalLength: number }[]
}

function truncateLargeFields(rows: unknown[][], columns: string[], maxLen: number, forTable: boolean): TruncateResult {
  const truncated: { col: string; originalLength: number }[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const val = row[i]
      const col = columns[i] ?? String(i)
      let str: string | undefined
      let originalLength: number | undefined
      if (typeof val === "string" && val.length > maxLen) {
        str = val
        originalLength = val.length
      } else if (val instanceof Buffer || val instanceof Uint8Array) {
        const s = Buffer.from(val).toString("utf-8")
        row[i] = s
        if (s.length > maxLen) {
          str = s
          originalLength = s.length
        }
      }
      if (str !== undefined && originalLength !== undefined) {
        if (forTable) {
          const suffix = `...(${originalLength} chars)`
          row[i] = str.slice(0, maxLen - suffix.length) + suffix
        } else {
          row[i] = str.slice(0, maxLen)
        }
        if (!seen.has(col)) {
          seen.add(col)
          truncated.push({ col, originalLength })
        }
      }
    }
  }
  return { rows, truncated }
}

function applyVariables(sql: string, vars: Record<string, string>): string {
  const missing: string[] = []
  const result = sql.replace(/\$\{([^}]+)\}/g, (match, key) => {
    if (key in vars) return vars[key]
    missing.push(key)
    return match
  })
  if (missing.length > 0) {
    error("MISSING_VARIABLE", `Undefined variable(s): ${missing.join(", ")}. Provide them via --variable KEY=VALUE.`, { exitCode: 2 }); return ""
  }
  return result
}

function parseKvPairs(pairs: string[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=")
    if (eqIdx > 0) {
      result[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim()
    }
  }
  return result
}

function extractSchema(raw: string): string {
  let schema = raw.split(".").pop() ?? raw
  if (schema.startsWith("`") && schema.endsWith("`")) schema = schema.slice(1, -1)
  return schema
}

type UseStatement = {
  kind: "schema" | "vcluster" | "workspace"
  normalized: string
  raw: string
  target: string
}

function trimStatementTarget(raw: string): string {
  return raw.replace(/;+$/, "").trim()
}

function parseUseStatement(sql: string): UseStatement | undefined {
  const normalized = sql.replace(/\s+/g, " ").trim()
  const lower = normalized.toLowerCase()
  if (!lower.startsWith("use ")) return undefined
  if (lower.startsWith("use vcluster ")) {
    const target = trimStatementTarget(normalized.slice("use vcluster ".length))
    return { kind: "vcluster", normalized, raw: target, target }
  }
  if (lower.startsWith("use workspace ")) {
    const target = trimStatementTarget(normalized.slice("use workspace ".length))
    return { kind: "workspace", normalized, raw: target, target }
  }
  const raw = trimStatementTarget(normalized.slice(lower.startsWith("use schema ") ? "use schema ".length : "use ".length))
  return { kind: "schema", normalized, raw, target: extractSchema(raw) }
}

function useTargetExists(rows: unknown[][], target: string): boolean {
  const normalizedTarget = target.trim().toLowerCase()
  return rows.some((row) => Object.values(row).some((value) => String(value ?? "").trim().toLowerCase() === normalizedTarget))
}

async function applyUseStatement(
  ctx: ExecContext,
  use: UseStatement,
  format: string,
  hints?: Record<string, string>,
  configStatements?: string[],
  timeoutMs?: number,
  profileName?: string,
): Promise<boolean> {
  if (use.kind === "workspace") {
    ctx.config.workspace = use.target
    return true
  }

  if (use.kind === "schema") {
    const result = await execSqlWithRetry(ctx, `DESC SCHEMA ${use.raw}`, { hints, configStatements, timeoutMs })
    if (!isQueryResult(result)) {
      error("UNEXPECTED_RESULT", "Expected query result but got async marker.", { format })
      return false
    }
    if (result.status === JobStatus.FAILED) {
      logOperation("sql", { sql: use.normalized, ok: false, errorCode: result.errorCode })
      error(result.errorCode ?? "SCHEMA_NOT_FOUND", await formatQueryError(result, ctx, profileName, `Schema '${use.target}' does not exist.`), { format })
      return false
    }
    ctx.config.schema = extractSchema(use.raw)
    return true
  }

  const result = await execSqlWithRetry(ctx, "SHOW VCLUSTERS", { hints, configStatements, timeoutMs })
  if (!isQueryResult(result)) {
    error("UNEXPECTED_RESULT", "Expected query result but got async marker.", { format })
    return false
  }
  if (result.status === JobStatus.FAILED) {
    logOperation("sql", { sql: use.normalized, ok: false, errorCode: result.errorCode })
    error(result.errorCode ?? "SQL_ERROR", await formatQueryError(result, ctx, profileName), { format })
    return false
  }
  if (!useTargetExists(result.rows, use.target)) {
    logOperation("sql", { sql: use.normalized, ok: false, errorCode: "VCLUSTER_NOT_FOUND" })
    error("VCLUSTER_NOT_FOUND", `Vcluster '${use.target}' does not exist.`, { format })
    return false
  }
  ctx.config.vcluster = use.target
  return true
}

function resolveSql(argv: SqlArgs): string {
  // Priority is the one this command's own --help documents:
  //   positional > -e/--execute > -f/--file > --stdin
  // It used to read --file first, so `cz-cli sql "select 1" -f other.sql` silently
  // ran the file and ignored the statement the user typed.
  // Operands after `--`: the escape hatch for a statement that starts with `-`.
  // yargs appends them to `_` after the command word, where no declared positional
  // picks them up — hence reading them here. Deliberately NOT via yargs'
  // `populate--`, which diverts them into `argv["--"]` for the WHOLE tree and would
  // stop `cz-cli profile create -- myname` from binding its positional.
  const operands = Array.isArray(argv._) ? argv._.slice(1).map(String) : []
  // Both at once is contradictory input, and returning the positional silently threw
  // the operands away: `cz-cli sql "SELECT 1 AS a" -- FROM t` submitted
  // `SELECT 1 AS a` and exited 0, and `cz-cli sql SELECT -- 1 AS x FROM t` submitted
  // bare `SELECT`. Either way the user got results for a statement they never wrote,
  // with nothing on stdout to say so. `--` exists for a statement that STARTS with
  // `-`, so it is the whole statement or none of it.
  if (argv.statement && operands.length > 0) {
    // handledError, not error(): error() only writes the envelope and sets exitCode,
    // so execution would fall through and run the truncated statement anyway.
    handledError(
      "AMBIGUOUS_SQL",
      `Got a SQL positional ("${argv.statement}") and operands after '--' ("${
        operands.join(" ")
      }"). Pass the statement once: quote it as a single argument, or put everything after '--'.`,
      {
        format: argv.format,
        exitCode: 2,
        aiMessage:
          "The statement arrived in two pieces, so cz-cli cannot tell which one to run. Send the complete SQL as one quoted positional argument, or via -f/--stdin. Use '--' only for a statement that starts with '-', and then put the whole statement after it.",
      },
    )
  }
  if (argv.statement) return argv.statement
  if (operands.length > 0) return operands.join(" ")
  if (argv.execute) return argv.execute
  if (argv.file) {
    try {
      return readFileSync(argv.file, "utf-8")
    } catch (err) {
      // An unreadable path is a user error with a name, not an ENOENT stack: this
      // read sits outside the handler's try, so the exception used to escape and
      // print nothing on stdout at all.
      handledError(
        "FILE_READ_ERROR",
        `Cannot read SQL from --file '${argv.file}': ${err instanceof Error ? err.message : String(err)}`,
        { format: argv.format },
      )
    }
  }
  if (argv.stdin || !process.stdin.isTTY) {
    const chunks: Buffer[] = []
    const fd = openSync("/dev/stdin", "r")
    const buf = Buffer.alloc(4096)
    let n: number
    while ((n = readSync(fd, buf)) > 0) {
      chunks.push(buf.subarray(0, n))
    }
    closeSync(fd)
    return Buffer.concat(chunks).toString("utf-8")
  }
  error("MISSING_SQL", "No SQL provided. Use positional arg, -e, -f, or pipe via stdin.", {
    exitCode: 2,
    aiMessage: 'Provide SQL as a positional argument: cz-cli sql "SELECT ..."',
  })
  return "" // unreachable after error
}

async function fetchSchemaHint(ctx: ExecContext, sql: string, errMsg: string): Promise<Record<string, unknown> | undefined> {
  try {
    if (TABLE_NOT_FOUND_RE.test(errMsg)) {
      const r = await execSql(ctx, "SHOW TABLES")
      if (isQueryResult(r) && r.status === JobStatus.SUCCEEDED && r.rows.length > 0) {
        const nameIdx = r.columns.findIndex((c) => c.name?.toLowerCase() === "table_name")
        const tables = r.rows.map((row) => String(row[nameIdx !== -1 ? nameIdx : 1] ?? row[0] ?? ""))
        return { tables: tables.slice(0, 100) }
      }
    }
    if (COLUMN_NOT_FOUND_RE.test(errMsg)) {
      const m = TABLE_FROM_SQL_RE.exec(sql)
      if (m) {
        const table = validateIdentifier(m[1], "table name")
        const r = await execSql(ctx, `DESC TABLE ${table}`)
        if (isQueryResult(r) && r.status === JobStatus.SUCCEEDED && r.rows.length > 0) {
          const cols = r.rows.map((row) => row[0])
          return { table, columns: cols }
        }
      }
    }
  } catch {
    // schema hint is best-effort
  }
  return undefined
}


async function executeSingle(
  ctx: ExecContext,
  sql: string,
  argv: SqlArgs,
  hints: Record<string, string>,
  configStatements?: string[],
  onJobId?: (id: string) => void,
  opts: { verbatim?: boolean } = {},
): Promise<void> {
  const format = argv.format
  const analysis = analyzeSql(sql)
  const text = analysis.statements.at(-1)?.text ?? ""
  const command = analysis.statements.length === 1 ? analysis.statements[0].command : sql

  // Both interceptions below assume `sql` is ONE statement, which is what the splitter
  // guarantees. With splitting off it is the whole input, so a text that merely STARTS
  // with `USE …` / `SET …` and continues past a `;` would be reported as a successful
  // context switch while everything after the first `;` was silently dropped. Skip the
  // interception for exactly that shape — an embedded `;` — and let the server read the
  // whole script and say what it makes of it. A plain `USE …` / `SET …` still gets the
  // client-side handling either way (resolveStatements already dropped its trailing `;`).
  if (!opts.verbatim || !sql.includes(";")) {
    // Intercept SET statements — these are client-side session directives, not executable SQL
    const setMatch = command.match(/^\s*SET\s+([^=\s]+)\s*=\s*([\s\S]+)/i)
    if (setMatch) {
      success({ set: `${setMatch[1]}=${setMatch[2].replace(/;$/, "").trim()}` }, { format, timeMs: 0 })
      return
    }

    // Intercept USE statements — client-side context switch
    const use = parseUseStatement(command)
    if (use) {
      if (!await applyUseStatement(ctx, use, format, hints, configStatements, argv.timeout * 1000, argv.profile)) return
      success({ use: use.normalized }, { format, timeMs: 0 })
      return
    }
  }

  const isSelect = /^\s*(SELECT|SHOW)\b/i.test(text) || (analysis.kind === "readonly" && SELECT_RE.test(text))
  const canRewrite = analysis.kind === "readonly" && analysis.statements.length === 1 && Object.keys(hints).every(isReadonlySqlSetting)
  const isShow = SHOW_RE.test(text)
  const topLimit = findTopLevelLimit(text)
  const hasLimit = !!topLimit
  const rowLimit = argv.limit === 0 ? Infinity : argv.limit
  const t0 = Date.now()

  if (!argv.sync || argv.async) {
    const asyncHints = { ...hints }
    // The default 300s bounds waiting, not a detached job: only an explicit value is sent.
    if (argv.explicitTimeout !== undefined) asyncHints["sdk.job.timeout"] = String(argv.explicitTimeout)
    const r = await execSqlWithRetry(ctx, sql, { hints: asyncHints, asynchronous: true, configStatements, onJobId })
    logOperation("sql", { sql, ok: true, timeMs: Date.now() - t0 })
    if (isQueryResult(r)) {
      await emitResult(r, sql, argv, ctx, t0)
    } else {
      const jobId = (r as { jobId?: string }).jobId ?? ""
      success({ job_id: jobId, status: "RUNNING" }, {
        format,
        aiMessage: `Job submitted. Check status: cz-cli job status ${jobId} | Fetch results: cz-cli job result ${jobId}`,
      }); return
    }
    return
  }

  // Sync mode: SELECT/SHOW without user LIMIT → inject LIMIT probe when supported
  if (isSelect && canRewrite && !hasLimit && rowLimit !== Infinity) {
    // SHOW supports LIMIT, but server-side partial row hints are only for SELECT-like queries.
    const probeHints = isShow ? hints : { ...hints, "cz.sql.result.row.partial.limit": String(rowLimit) }
    const probeLimit = rowLimit + 1
    // A trailing line comment must not swallow the injected LIMIT.
    const probeSql = sql.replace(/\s*;?\s*$/, `${sql.includes("--") ? "\n" : " "}LIMIT ${probeLimit}`)
    let r = await execSqlWithRetry(ctx, probeSql, { hints: probeHints, timeoutMs: argv.timeout * 1000, configStatements, onJobId })
    // Retry without LIMIT if injection caused syntax error
    if (isQueryResult(r) && r.status === JobStatus.FAILED && /syntax/i.test(r.errorMessage ?? "") && /LIMIT/i.test(r.errorMessage ?? "")) {
      r = await execSqlWithRetry(ctx, sql, { hints: probeHints, timeoutMs: argv.timeout * 1000, configStatements, onJobId })
      if (!isQueryResult(r)) { error("UNEXPECTED_RESULT", "Expected query result but got async marker.", { format }); return }
      if (r.status === JobStatus.FAILED) {
        await handleFailure(r, sql, ctx, format, t0, argv.profile)
        return
      }
      await emitResult(r, sql, argv, ctx, t0)
      return
    }
    if (!isQueryResult(r)) { error("UNEXPECTED_RESULT", "Expected query result but got async marker.", { format }); return }
    if (r.status === JobStatus.FAILED) {
      await handleFailure(r, sql, ctx, format, t0, argv.profile)
      return
    }
    if (r.rowCount > rowLimit) {
      if (isShow) {
        await emitResult(
          { ...r, rows: r.rows.slice(0, rowLimit) },
          sql,
          argv,
          ctx,
          t0,
          `SHOW results truncated to ${rowLimit} rows (more available). Use --no-limit to fetch all.`,
        )
        return
      }
      const schemaExtra = r.columns
      logOperation("sql", { sql, ok: false, errorCode: "LIMIT_REQUIRED", timeMs: Date.now() - t0 })
      error("LIMIT_REQUIRED", `Query returned more than ${rowLimit} rows. Add a LIMIT clause or pass --no-limit.`, {
        format,
        extra: { schema: schemaExtra },
        aiMessage: `Too many rows. Add LIMIT to your query, e.g.: cz-cli sql "SELECT ... LIMIT 10" --sync, or use --no-limit to fetch all.`,
      }); return
    }
    await emitResult(r, sql, argv, ctx, t0)
    return
  }

  // Sync mode: SELECT with user LIMIT N → probe with N+1 to detect truncation
  if (isSelect && canRewrite && hasLimit && !isShow && !!argv.limit) {
    if (topLimit) {
      const userLimit = topLimit.value
      const offset = analysis.statements[0].start + topLimit.index
      const probeSql = sql.slice(0, offset) + `LIMIT ${userLimit + 1}` + sql.slice(offset + topLimit.length)
      const r = await execSqlWithRetry(ctx, probeSql, { hints, timeoutMs: argv.timeout * 1000, configStatements, onJobId })
      if (!isQueryResult(r)) { error("UNEXPECTED_RESULT", "Expected query result but got async marker.", { format }); return }
      if (r.status === JobStatus.FAILED) {
        await handleFailure(r, sql, ctx, format, t0, argv.profile)
        return
      }
      let aiMessage: string | undefined
      let rows = r.rows
      if (rows.length > userLimit) {
        rows = rows.slice(0, userLimit)
        aiMessage = `Results truncated to ${userLimit} rows (more available).`
      }
      await emitResult({ ...r, rows }, sql, argv, ctx, t0, aiMessage)
      return
    }
  }

  // Bound SELECT result transfer even when SQL text cannot be safely rewritten.
  const resultHints = isSelect && !isShow && !hasLimit && rowLimit !== Infinity
    ? { ...hints, "cz.sql.result.row.partial.limit": String(rowLimit + 1) }
    : hints
  const r = await execSqlWithRetry(ctx, sql, { hints: resultHints, timeoutMs: argv.timeout * 1000, configStatements, onJobId })
  if (!isQueryResult(r)) { error("UNEXPECTED_RESULT", "Expected query result but got async marker.", { format }); return }
  if (r.status === JobStatus.FAILED) {
    await handleFailure(r, sql, ctx, format, t0, argv.profile)
    return
  }

  if (isSelect && !canRewrite && !hasLimit && r.rowCount > rowLimit) {
    if (isShow) {
      await emitResult({ ...r, rows: r.rows.slice(0, rowLimit) }, sql, argv, ctx, t0,
        `SHOW results truncated to ${rowLimit} rows (more available). Use --no-limit to fetch all.`)
      return
    }
    logOperation("sql", { sql, ok: false, errorCode: "LIMIT_REQUIRED", timeMs: Date.now() - t0 })
    error("LIMIT_REQUIRED", `Query returned more than ${rowLimit} rows. Add a LIMIT clause or pass --no-limit.`, {
      format,
      extra: { schema: r.columns },
      aiMessage: "Add LIMIT to your query or use --no-limit to fetch all.",
    })
    return
  }
  await emitResult(r, sql, argv, ctx, t0)
}

async function resolveAccountDisplayName(ctx: ExecContext) {
  try {
    return (await getCurrentUser(ctx.clientOpts.baseUrl, { tokens: ctx.clientOpts.tokens, customHeaders: ctx.clientOpts.customHeaders })).accountDisplayName
  } catch {
    return undefined
  }
}

// Per-statement failures are already rendered inline, so error() would print a
// second envelope; set the exit code and telemetry error it would have set.
function markStatementFailure(message: string) {
  process.exitCode = EXIT_BIZ_ERROR
  ;(process as unknown as Record<string, unknown>).lastError = message
}

async function formatQueryError(r: QueryResult, ctx: ExecContext, profileName?: string, fallback = "Query failed") {
  return formatBillingError({
    code: r.errorCode,
    message: r.errorMessage ?? fallback,
    profileName,
    service: ctx.config.service,
    accountDisplayName: await resolveAccountDisplayName(ctx),
  })
}

async function formatClassifiedError(input: {
  code?: string
  message: string
  ctx?: ExecContext
  profileName?: string
}) {
  return formatBillingError({
    code: input.code,
    message: input.message,
    profileName: input.profileName,
    service: input.ctx?.config.service,
    accountDisplayName: input.ctx ? await resolveAccountDisplayName(input.ctx) : undefined,
  })
}

function sqlDialectHint(sql: string, errorMessage: string): string | undefined {
  const copyInto = /\bCOPY\s+(?:INTO|OVERWRITE)\b/i.test(sql)
  if (!SQL_DIALECT_ERROR_RE.test(errorMessage) && !(copyInto && COPY_FILE_FORMAT_ERROR_RE.test(errorMessage))) return undefined
  const reference = copyInto ? " For COPY INTO, read the lakehouse-doc-en skill's references/copy-into-table.md." : ""
  return `If this is a SQL syntax or dialect issue, consider loading the lakehouse-doc-en skill and reading the relevant reference before retrying.${reference} This match is heuristic, not an engine classification.`
}

async function handleFailure(r: QueryResult, sql: string, ctx: ExecContext, format: string, t0: number, profileName?: string): Promise<void> {
  const hint = await fetchSchemaHint(ctx, sql, r.errorMessage ?? "")
  logOperation("sql", { sql, ok: false, errorCode: r.errorCode, timeMs: Date.now() - t0 })
  const messages = [
    ...(hint ? [`SQL failed. Available schema info attached in the 'schema' field — check table/column names and retry.`] : []),
    sqlDialectHint(sql, r.errorMessage ?? ""),
  ].filter((message): message is string => message !== undefined)
  const aiMessage = messages.length > 0 ? messages.join(" ") : undefined
  // job_id travels on failures too, so a failed query can still be traced via
  // `cz-cli job profile <id>` the same way a successful one can.
  const extra = { ...(hint ? { schema: hint } : {}), ...(r.jobId ? { job_id: r.jobId } : {}) }
  error(r.errorCode ?? "SQL_ERROR", await formatQueryError(r, ctx, profileName), {
    format,
    extra: Object.keys(extra).length > 0 ? extra : undefined,
    ...(aiMessage && { aiMessage }),
  })
}

async function emitResult(
  r: QueryResult,
  sql: string,
  argv: SqlArgs,
  ctx: ExecContext,
  t0: number,
  aiMessage?: string,
): Promise<void> {
  const format = argv.format
  const fieldMax = !argv.truncate ? Infinity : DEFAULT_FIELD_MAX

  let extra: Record<string, unknown> | undefined

  if (argv["with-schema"]) {
    extra = { schema: r.columns }
  }

  if (r.columns.length === 0 && r.rows.length === 0 && analyzeSql(sql).kind === "write") {
    logOperation("sql", { sql, ok: true, timeMs: Date.now() - t0 })
    const writeExtra = { ...extra, ...(r.jobId ? { job_id: r.jobId } : {}) }
    success({}, { format, timeMs: Date.now() - t0, aiMessage, extra: Object.keys(writeExtra).length > 0 ? writeExtra : undefined })
    return
  }

  const columns = r.columns.map((c) => c.name)
  let rows = r.rows
  if (fieldMax !== Infinity) {
    const forTable = format === "table"
    const tr = truncateLargeFields(rows, columns, fieldMax, forTable)
    rows = tr.rows
    if (tr.truncated.length > 0) {
      const detail = tr.truncated.map((t) => `'${t.col}' (${t.originalLength} chars)`).join(", ")
      const truncMsg = `Field(s) truncated to ${fieldMax} chars: ${detail}. To get full values, re-run with --no-truncate and redirect to a file, e.g.: cz-cli sql "<SQL>" --no-truncate > output.json`
      aiMessage = aiMessage ? `${aiMessage} | ${truncMsg}` : truncMsg
    }
  }
  if (argv.mask !== false) rows = maskRows(columns, rows)
  logOperation("sql", { sql, ok: true, rows: rows.length, timeMs: Date.now() - t0 })
  successRows(columns, rows, { format, timeMs: Date.now() - t0, aiMessage, noHeader: !argv.header || argv.N, extra: extra ? { ...extra, ...(r.jobId ? { job_id: r.jobId } : {}) } : (r.jobId ? { job_id: r.jobId } : undefined) })
}

async function handler(argv: SqlArgs): Promise<void> {
  const format = argv.format

  if (argv["job-profile"]) {
    const ctx = await getExecContext(argv)
    const jobId: JobID = {
      id: argv["job-profile"],
      workspace: ctx.config.workspace,
      instanceId: ctx.instanceId(),
    }
    const body = {
      get_result_request: {
        account: { user_id: 0 },
        job_id: { id: jobId.id, workspace: jobId.workspace, instance_id: jobId.instanceId },
        offset: 0,
        user_agent: "",
      },
      user_agent: "",
    }
    try {
      const resp = await requestRaw<Record<string, unknown>>(ctx.clientOpts, "/lh/getJob", body)
      logOperation("sql job-profile", { ok: true })
      success(resp, { format })
    } catch (err) {
      logOperation("sql job-profile", { ok: false, errorCode: "JOB_PROFILE_ERROR" })
      error("JOB_PROFILE_ERROR", err instanceof Error ? err.message : String(err), { format })
    }
    return
  }
  if (!Number.isFinite(argv.timeout) || argv.timeout <= 0) {
    error("USAGE_ERROR", "--timeout must be a positive, finite number of seconds (0 is not supported).", { format, exitCode: 2 })
    return
  }

  let sql = resolveSql(argv)
  if (argv.variable && argv.variable.length > 0) {
    sql = applyVariables(sql, parseKvPairs(argv.variable))
  }
  const hints = argv.set ? parseKvPairs(argv.set) : undefined
  let ctx: ExecContext | undefined

  try {
    const splitEnabled = await isSplitEnabled()
    // Check the entire substituted input before USE validation, EXPLAIN, async,
    // batch, or intermediate statements can submit a job. Splitting is transport
    // behavior and must never disable the guard.
    if (!validateSqlInput(sql, argv, hints, splitEnabled)) return
    const statements = resolveStatements(sql, splitEnabled)
    if (statements.length === 0) {
      error("USAGE_ERROR", "No SQL statements found.", { format, exitCode: 2 }); return
    }
    if (argv["dry-run"]) {
      const dryRunCtx = await getExecContext(argv)
      ctx = dryRunCtx
      const results = await Promise.all(statements.map(async (stmt) => {
        try {
          const r = await execSql(dryRunCtx, `EXPLAIN ${stmt}`, { hints, timeoutMs: argv.timeout * 1000 })
          if (isQueryResult(r)) {
            if (r.status === JobStatus.FAILED)
              return { sql: stmt, status: "error", job_id: r.jobId, error: await formatQueryError(r, dryRunCtx, argv.profile, "EXPLAIN failed") }
            return { sql: stmt, status: "ok", job_id: r.jobId }
          }
          return { sql: stmt, status: "ok", job_id: (r as { jobId?: string }).jobId }
        } catch (err) {
          const { code, message } = classifyExecError(err)
          return { sql: stmt, status: "error", error: await formatClassifiedError({ code, message, ctx: dryRunCtx, profileName: argv.profile }) }
        }
      }))
      success({ statements: results, count: statements.length }, { format, rowsKey: "statements" })
      const failed = results.find((r) => r.status === "error")
      if (failed) markStatementFailure(String(failed.error))
      return
    }
    ctx = await getExecContext(argv)
    // Multi-statement: execute all, return all results in batch mode or last result otherwise
    if (statements.length > 1) {
      const accumulatedHints = { ...hints }
      const configStatements: string[] = []
      for (let i = 0; i < statements.length; i++) {
        const stmt = statements[i]
        const analysis = analyzeSql(stmt)
        const command = analysis.statements[0]?.command ?? stmt
        // Extract SET statements as hints for subsequent statements
        const setMatch = command.match(/^\s*SET\s+([^=\s]+)\s*=\s*([\s\S]+)/i)
        if (setMatch) {
          accumulatedHints[setMatch[1]] = setMatch[2].replace(/;$/, "").trim()
          configStatements.push(stmt)
          continue
        }
        // Extract USE statements to update session context client-side
        const use = parseUseStatement(command)
        if (use) {
          if (!await applyUseStatement(ctx, use, format, accumulatedHints, configStatements, argv.timeout * 1000, argv.profile)) return
          configStatements.push(stmt)
          continue
        }
        if (argv.batch) {
          // Batch mode: emit per-statement result with index and sql.
          // Route through renderOutput so --format and --field are honored the
          // same way as the single-statement path (sql.ts ~522). Default json
          // stays compact (one line per statement = JSONL stream).
          const batchField = parseOutputArgs(process.argv.slice(2)).field
          const t0 = Date.now()
          try {
            const r = await execSqlWithRetry(ctx, stmt, { hints: accumulatedHints, timeoutMs: argv.timeout * 1000, configStatements })
            if (isQueryResult(r) && r.status === JobStatus.FAILED) {
              const line = { index: i, sql: stmt, error: { code: r.errorCode ?? "SQL_ERROR", message: await formatQueryError(r, ctx, argv.profile) }, time_ms: Date.now() - t0, ...(r.jobId ? { job_id: r.jobId } : {}) }
              markStatementFailure(line.error.message)
              process.stdout.write(renderOutput(line, format, batchField) + "\n")
              logOperation("sql", { sql: stmt, ok: false, errorCode: r.errorCode })
            } else if (isQueryResult(r)) {
              const columns = r.columns.map((c) => c.name)
              const rows = argv.mask === false ? r.rows : maskRows(columns, r.rows)
              const line = { index: i, sql: stmt, columns, rows, count: rows.length, time_ms: Date.now() - t0, ...(r.jobId ? { job_id: r.jobId } : {}) }
              process.stdout.write(renderOutput(line, format, batchField) + "\n")
              logOperation("sql", { sql: stmt, ok: true, rows: rows.length, timeMs: Date.now() - t0 })
            }
          } catch (err) {
            const { code, message } = classifyExecError(err)
            const line = { index: i, sql: stmt, error: { code, message: await formatClassifiedError({ code, message, ctx, profileName: argv.profile }) }, time_ms: Date.now() - t0 }
            markStatementFailure(line.error.message)
            process.stdout.write(renderOutput(line, format, batchField) + "\n")
            logOperation("sql", { sql: stmt, ok: false, errorCode: code })
          }
        } else if (i < statements.length - 1) {
          // Non-batch: silently execute intermediate statements
          const started = Date.now()
          const r = await execSqlWithRetry(ctx, stmt, { hints: accumulatedHints, timeoutMs: argv.timeout * 1000, configStatements })
          if (isQueryResult(r) && r.status === JobStatus.FAILED) {
            // Through the shared helper, like every other failure path. Adding job_id
            // inline here is what the single-statement branch used to do, and folding that
            // one in is the reason this file has one failure reporter: an inline copy gets
            // job_id but not the schema hint, the ai_message or the timing, so the two
            // paths drift apart again the moment either gains something.
            await handleFailure(r, stmt, ctx, format, started, argv.profile)
            return
          }
        } else {
          await executeSingle(ctx, stmt, argv, accumulatedHints, configStatements, undefined)
        }
      }
    } else {
      await executeSingle(ctx, statements[0], argv, hints ?? {}, undefined, undefined, { verbatim: !splitEnabled })
    }
  } catch (err) {
    const { code, message, aiMessage, jobId } = classifyExecError(err)
    logOperation("sql", { sql, ok: false, errorCode: code })
    error(code, await formatClassifiedError({ code, message, ctx, profileName: argv.profile }), { format, debug: argv.debug, ...(aiMessage && { aiMessage }), ...(jobId && { extra: { job_id: jobId } }) })
  }
}

function validateSqlInput(sql: string, argv: SqlArgs, hints: Record<string, string> | undefined, splitEnabled: boolean): boolean {
  const analysis = analyzeSql(sql)
  if (analysis.reason === "No SQL statements found") return true
  // The local scan assumes the default lexer. A lexical setting from --set or a
  // script SET can make the server see statements the scan hid inside a string,
  // so neither the write check nor an EXPLAIN prefix can be trusted under it.
  // Read the whole SET target up to "=", as execution forwards it verbatim, and
  // fail closed on any target that does not normalize to one plain dotted key.
  const setting = [
    ...Object.keys(hints ?? {}),
    ...analysis.statements.flatMap((item) => item.command.match(/^\s*SET\b([^=]*)/i)?.[1] ?? []),
  ].find((raw) => {
    const target = raw.replace(/[`'"]/g, "")
    const key = target.replace(/\s/g, "")
    return /\w\s+\w/.test(target) || !/^[A-Za-z_][\w.]*$/.test(key) || isLexicalSqlSetting(key)
  })
  // Dollar quotes, "#" and stray "\" or "*/" are tokens the scan does not model;
  // it still splits by the default lexer, so its statement boundaries, and any
  // SET or write hidden behind them, cannot be trusted either.
  const lexical = setting !== undefined ? `Lexical setting: ${setting}` : analysis.unmodeled
  if (lexical && argv["dry-run"]) {
    error("SQL_NOT_READONLY", "Dry-run does not support SQL whose lexing the local check cannot follow.", {
      format: argv.format,
      extra: { reason: lexical },
    })
    return false
  }
  if (lexical && !argv.write) {
    requireWriteApproval(argv, {
      code: "SQL_READONLY_UNKNOWN",
      message: "SQL whose lexing the local check cannot follow cannot be checked for writes and requires explicit user approval.",
      query_kind: "unknown",
      reason: lexical,
    })
    return false
  }
  if (argv["dry-run"]) {
    if (!splitEnabled && analysis.statements.length > 1) {
      error("SQL_NOT_READONLY", "Dry-run of multiple statements requires sql_split to be enabled.", { format: argv.format })
      return false
    }
    // EXPLAIN is not a safe wrapper for arbitrary scripts. In particular, never
    // prefix just the first statement of an unsplit input and execute the rest.
    if (analysis.kind !== "readonly") {
      error("SQL_NOT_READONLY", "Dry-run supports recognized readonly queries only.", {
        format: argv.format,
        extra: { reason: analysis.reason ?? analysis.kind },
      })
      return false
    }
    return true
  }
  if (!argv.write && analysis.kind === "write") {
    const issue = analysis.statements.findIndex((item) => item.kind === "write")
    requireWriteApproval(argv, {
      code: "WRITE_NOT_ALLOWED",
      message: "Write SQL requires explicit user approval.",
      query_kind: "write",
      reason: analysis.reason,
      ...(issue >= 0 && { statement_index: issue }),
    })
    return false
  }
  const dangerous = analysis.unmodeled && /\b(?:DELETE|UPDATE)\b/i.test(sql)
    ? // The scan cannot see WHERE boundaries past tokens it does not model, so fail closed.
      Math.max(0, analysis.statements.findIndex((item) => /\b(?:DELETE|UPDATE)\b/i.test(item.text)))
    : analysis.statements.findIndex((item) => isUnrestrictedWrite(item.text))
  if (dangerous >= 0) {
    error("DANGEROUS_WRITE", "DELETE/UPDATE without WHERE clause. Add a WHERE clause or use a more specific statement.", {
      format: argv.format,
      extra: { statement_index: dangerous },
    })
    return false
  }
  return true
}

export function registerSqlCommand(cli: Argv<GlobalArgs>): void {
  cli.command(
    "sql",
    "Execute SQL against ClickZetta",
    (yargs) =>
      yargs
        .command(
          "status <job-id>",
          "Check async job status",
          (y) => y.positional("job-id", { type: "string", demandOption: true }),
          async (argv) => {
            const format = (argv as unknown as SqlArgs).format
            try {
              const ctx = await getExecContext(argv as unknown as SqlArgs)
              const jobId: JobID = {
                id: argv["job-id"] as string,
                workspace: ctx.config.workspace,
                instanceId: ctx.instanceId(),
              }
              const body = {
                get_result_request: {
                  account: { user_id: 0 },
                  job_id: { id: jobId.id, workspace: jobId.workspace, instance_id: jobId.instanceId },
                  offset: 0,
                  user_agent: "",
                },
                user_agent: "",
              }
              const resp = await requestRaw<Record<string, unknown>>(ctx.clientOpts, "/lh/getJob", body)
              const status = resp.status as Record<string, unknown> | undefined
              logOperation("sql status", { ok: true })
              success({
                job_id: argv["job-id"],
                state: status?.state ?? "UNKNOWN",
                error_code: status?.errorCode || undefined,
                error_message: status?.errorMessage || undefined,
              }, { format })
            } catch (err) {
              error("JOB_STATUS_ERROR", err instanceof Error ? err.message : String(err), { format })
            }
          },
        )
        .command(
          "$0 [statement]",
          "Execute SQL statement",
          (y) =>
            y
              .positional("statement", { type: "string", describe: "SQL statement to execute" })
              .option("write", { type: "boolean", default: false, describe: "Explicitly allow SQL writes, settings that change SQL lexing, and tokens the local check cannot follow ($$ quotes, #, stray \\ or */). Queries, optimizer hints, and other query settings do not require this flag. Does not bypass the DELETE/UPDATE without WHERE guard." })
              .option("with-schema", { type: "boolean", default: false, describe: "Attach table schema (columns) to the response for context" })
              .option("truncate", { type: "boolean", default: true, describe: "Truncate field values longer than 3000 chars. Use --no-truncate to disable." })
              .option("mask", { type: "boolean", default: true, describe: "Mask sensitive values in SQL result rows. Use --no-mask to show them for this invocation." })
              .option("file", { alias: "f", type: "string", describe: "Read SQL from a file path" })
              .option("execute", { alias: "e", type: "string", describe: "SQL string (alternative to positional argument)" })
              .option("stdin", { type: "boolean", default: false, describe: "Read SQL from stdin" })
              .option("sync", { type: "boolean", default: true, describe: "Wait for query result before returning (default). Use --no-sync or --async for large queries that may take a long time." })
              .option("async", { type: "boolean", default: false, describe: "Return job_id immediately without waiting for results. Use for large/long-running queries." })
              .option("timeout", { type: "number", describe: "Positive job timeout in seconds (default: 300; 0 is not supported)" })
              .option("variable", { type: "string", array: true, nargs: 1, describe: "Variable substitution: --variable KEY=VALUE. Use ${KEY} in SQL." })
              .option("set", { type: "string", array: true, nargs: 1, describe: "Query hint: --set KEY=VALUE (e.g. --set cz.sql.timezone=UTC)" })
              .option("job-profile", { type: "string", describe: "Fetch execution profile for a completed job ID (separate from running SQL)" })
              .option("header", { type: "boolean", default: true, describe: "Include column names in output. Use --no-header or -N to suppress." })
              .option("N", { type: "boolean", hidden: true })
              .option("limit", { type: "number", default: 100, describe: "Max rows to return (0 for unlimited)" })
              .option("batch", { alias: "B", type: "boolean", default: false, describe: "Batch mode: execute all statements sequentially; exit non-zero if any fails" })
              .option("dry-run", { type: "boolean", default: false, describe: "EXPLAIN recognized readonly queries; exit non-zero if any fails. Multiple queries require sql_split=true; writes, session commands and unknown syntax are rejected." })
              .epilogue([
                "Examples:",
                "  cz-cli sql \"SELECT * FROM orders LIMIT 10\"",
                "  cz-cli sql \"INSERT INTO t VALUES(1)\"",
                "  cz-cli sql \"SELECT ${col} FROM t\" --variable col=id",
                "  cz-cli sql -f query.sql --no-limit",
                "  cz-cli sql \"SELECT * FROM huge_table\" --async",
                "",
                "SQL input priority: positional > `--` operands > -e/--execute > -f/--file > --stdin",
                "  Use `--` when the statement itself starts with a dash: cz-cli sql -- \"-- note\\nSELECT 1\"",
                "Default mode is sync (waits for results). Use --async for large/long-running queries.",
                "",
                "Statement splitting is on by default. To submit SQL verbatim when a single",
                `statement itself contains ';', put this in ${CZ_CONFIG_FILE}:`,
                `  { "${SQL_SPLIT_CONFIG_KEY}": false }`,
              ].join("\n")),
          (argv) => {
            const args = argv as unknown as SqlArgs
            return handler({ ...args, timeout: args.timeout ?? 300, explicitTimeout: args.timeout })
          },
        ),
  )
}
