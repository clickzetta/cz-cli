import type { Argv } from "yargs"
import { commandGroup } from "../command-group.js"
import { studioRequest, listPgSlots, type StudioConfig } from "@clickzetta/sdk"
import type { GlobalArgs } from "../cli.js"
import { success, error, handledError, isHandledCliError } from "../output/index.js"
import { logOperation } from "../logger.js"
import { getStudioContext } from "./studio-context.js"
import { confirm } from "../confirm.js"
import { basename } from "node:path"

// ---------------------------------------------------------------------------
// Type mapping: user-friendly string → numeric code
// ---------------------------------------------------------------------------
const DS_TYPE_MAP: Record<string, number> = {
  lakehouse: 1, kafka: 2, hive: 3, clickhouse: 4, mysql: 5,
  postgresql: 7, sqlserver: 8, oss: 9, hbase: 10, odps: 11,
  mongodb: 12, elasticsearch: 13, doris: 14, starrocks: 15,
  selectdb: 16, tidb: 17, mariadb: 18, polardb: 19, hologres: 20,
  db2: 21, greenplum: 22, oracle: 25, dm: 26, cos: 27, redis: 43,
  databricks: 44, automq: 45, redshift: 46, s3: 38, dynamodb: 51,
  aurora_mysql: 39, aurora_postgresql: 40, polardb_postgresql: 48,
}

export const DS_TYPE_NAMES: Record<number, string> = {
  1: "LakeHouse", 2: "Kafka", 3: "Hive", 4: "ClickHouse", 5: "MySQL",
  7: "PostgreSQL", 8: "SqlServer", 9: "Oss", 10: "Hbase", 11: "Odps",
  12: "MongoDB", 13: "ElasticSearch7", 14: "Doris", 15: "StarRocks",
  16: "SelectDB", 17: "TiDB", 18: "MariaDB", 19: "PolarDB MySQL", 20: "Hologres",
  21: "DB2", 22: "Greenplum", 25: "Oracle", 26: "DM", 27: "COS",
  38: "S3", 39: "Aurora MySQL", 40: "Aurora PostgreSQL", 43: "Redis",
  44: "Databricks", 45: "AutoMQ", 46: "Redshift", 48: "PolarDB PostgreSQL",
  51: "DynamoDB",
}

/**
 * One read-only statement (SELECT / SHOW / DESC / EXPLAIN). EXPLAIN ANALYZE is rejected:
 * PostgreSQL and MySQL run the explained statement, so it would execute writes.
 * Any backslash is rejected: MySQL treats \' as an escaped quote but PostgreSQL standard strings
 * do not, so the dialects disagree on where a literal ends and a second statement could hide.
 */
export function isReadOnlySql(sql: string): boolean {
  if (sql.includes("\\")) return false
  // Blank out string literals, quoted identifiers and comments so a ';' or keyword inside them is ignored.
  const code = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\//g, (m) =>
    m.startsWith("--") || m.startsWith("/*") ? " " : "''",
  ).trim()
  if (code.replace(/;\s*$/, "").includes(";")) return false
  if (!/^(select|show|desc|describe|explain)\b/i.test(code)) return false
  return !/^explain\b[\s\S]*\banaly[sz]e\b/i.test(code)
}

export function parseDsType(value: string): number | undefined {
  const n = Number(value)
  if (Number.isFinite(n)) return n
  return DS_TYPE_MAP[value.toLowerCase()]
}

function dsTypeLabel(dsType: number | undefined): string {
  if (dsType == null) return "unknown"
  return DS_TYPE_NAMES[dsType] ?? String(dsType)
}

// ---------------------------------------------------------------------------
// Studio API helpers
// ---------------------------------------------------------------------------
const API = {
  LIST: "/ide-authority/v1/projectDataSources/list",
  NAMESPACES: "/ide-authority/v1/projectDataSources/listNamespaces",
  OBJECTS: "/ide-authority/v1/projectDataSources/listDataObjects",
  META_DETAIL: "/ide-authority/v1/projectDataSources/getDataObjectMeta",
  TEST: "/ide-authority/v1/projectDataSources/testDatasource",
  SAMPLE: "/ide-authority/v1/projectDataSources/getSampleData",
  CREATE: "/ide-authority/v1/projectDataSources/create",
  DELETE: "/ide-authority/v1/projectDataSources/delete",
  UPLOAD: "/clickzetta-groot/api/v1/storage/uploadFile",
}

/**
 * Connection param keys that hold an address, in priority order. A JDBC-style URL wins over
 * host lists; types without any of them (HBase, DynamoDB, SharePoint) have no URL.
 */
const URL_KEYS = ["jdbcUrl", "url", "uri", "bootstrapServers", "hosts", "hostPortList", "hostAndPorts", "endpoint", "metaStoreSlbUrl", "metaStoreUrl"]

/** Address of a datasource: the first address-like connection param, host lists joined by ",". */
export function datasourceUrl(connectionParams: unknown, options?: { maskSecrets: boolean }): string | undefined {
  const parsed = typeof connectionParams === "string" ? tryParseJson(connectionParams) : connectionParams
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const params = parsed as Record<string, unknown>
  for (const key of URL_KEYS) {
    const value = params[key]
    if (typeof value === "string" && value) return options?.maskSecrets ? maskSecretString(value) : value
    if (!Array.isArray(value)) continue
    const addresses = value.filter((item): item is string => typeof item === "string" && item !== "")
    // The string masker treats its input as one address, which may contain commas of its own.
    if (addresses.length) return (options?.maskSecrets ? addresses.map(maskSecretString) : addresses).join(",")
  }
  if (typeof params.host !== "string" || !params.host) return undefined
  const address = params.port ? `${params.host}:${params.port}` : params.host
  return options?.maskSecrets ? maskSecretString(address) : address
}

/**
 * Whether a datasource is usable from the project: shared with every workspace ("*") or bound
 * to it. The backend matches the project id as a substring, so project 3360001 also matches
 * 60001; this exact check removes those rows.
 */
export function datasourceScope(relatedProjectIds: unknown, projectId: number): "shared" | "workspace" | "other" | "unknown" {
  if (typeof relatedProjectIds !== "string" || relatedProjectIds === "") return "unknown"
  if (relatedProjectIds.trim() === "*") return "shared"
  return relatedProjectIds.split(",").some((id) => id.trim() === String(projectId)) ? "workspace" : "other"
}

async function apiList(
  sc: StudioConfig,
  opts: { dsName?: string; dsType?: number; page?: number; pageSize?: number; scoped?: boolean },
) {
  return studioRequest<{ list?: unknown[]; total?: number }>(sc, API.LIST, {
    current: opts.page ?? 1,
    pageSize: opts.pageSize ?? 20,
    status: 1,
    pageIndex: opts.page ?? 1,
    dsName: opts.dsName,
    dsType: opts.dsType,
    // Without projectId the backend lists every datasource of the tenant. Only `datasource list`
    // asks for the workspace scope; name resolution for other commands keeps its tenant-wide search.
    ...(opts.scoped && { projectId: sc.projectId, workspace: sc.workspaceName }),
    projectName: sc.workspaceName
  })
}

/**
 * Create a datasource bound to the current workspace, the same request the
 * Studio page sends. `params` is the connection JSON of the datasource type
 * (hosts, username, password, SSL fields ...). Secrets go as given: the page
 * encrypts them first, and the backend falls back to the plain value when it
 * cannot decrypt one.
 */
export async function createDatasource(
  sc: StudioConfig,
  opts: { name: string; dsType: number; params: Record<string, unknown>; description?: string },
) {
  // The command's name and description are the source of truth. A dsName or dsDesc in the params
  // file would otherwise end up different from the top-level fields of the same request.
  const params = { ...opts.params }
  delete params.dsName
  delete params.dsDesc
  return studioRequest<{ id?: number; dsName?: string; dsType?: number }>(sc, API.CREATE, {
    projectIds: String(sc.projectId),
    relatedProjectId: sc.projectId,
    dsName: opts.name,
    dsType: opts.dsType,
    dsDesc: opts.description ?? "",
    modelType: 1,
    // The Studio edit page fills its form from the connection params, so the description goes in
    // there next to dsName; the dsDesc field above only reaches the list and detail views.
    connectionParamsList: [{
      env: "prod",
      connectionParam: JSON.stringify({ dsName: opts.name, ...(opts.description && { dsDesc: opts.description }), ...params }),
    }],
  }, undefined, "POST", { redactBody: true })
}

export async function deleteDatasource(sc: StudioConfig, id: number) {
  return studioRequest<boolean>(sc, API.DELETE, { id })
}

/**
 * Upload a file such as a CA certificate to Studio storage. Returns the download
 * URL that file fields of a datasource (truststorePath, sslTruststoreLocation ...)
 * take, like the upload button on the datasource page.
 */
export async function uploadDatasourceFile(sc: StudioConfig, path: string, expireSeconds?: number) {
  const file = Bun.file(path)
  if (!(await file.exists())) handledError("FILE_NOT_FOUND", `File not found: ${path}`)
  const form = new FormData()
  // Copying the bytes matters: a File wrapped around the BunFile still goes out under the full
  // local path on the wire, and only the base name should reach storage.
  form.append("file", new File([await file.arrayBuffer()], basename(path)))
  const query = expireSeconds ? `?expireTimeSeconds=${expireSeconds}` : ""
  return studioRequest<string>(sc, `${API.UPLOAD}${query}`, form)
}

/** Connection JSON from a file, or from stdin with "-", so secrets stay out of argv and shell history. */
export async function readParamsFile(path: string): Promise<Record<string, unknown>> {
  if (path !== "-" && !(await Bun.file(path).exists())) handledError("FILE_NOT_FOUND", `File not found: ${path}`)
  const text = path === "-" ? await Bun.stdin.text() : await Bun.file(path).text()
  // The parser's own error can quote the value it stopped at, which is a credential here, so the
  // message is fixed and says nothing about the content.
  const parsed = tryParseJson(text)
  if (!parsed || Array.isArray(parsed)) {
    handledError("INVALID_PARAMS", "Connection params must be a valid JSON object. The file content is not shown.")
  }
  return parsed as Record<string, unknown>
}

async function apiNamespaces(sc: StudioConfig, datasourceId: number) {
  return studioRequest<{ list?: string[] }>(sc, API.NAMESPACES, { id: datasourceId })
}

async function apiObjects(sc: StudioConfig, datasourceId: number, namespace: string) {
  return studioRequest<{ list?: unknown[] }>(sc, API.OBJECTS, { id: datasourceId, nameSpace: namespace })
}

async function apiMetaDetail(sc: StudioConfig, datasourceId: number, namespace: string, tableName: string) {
  return studioRequest<unknown>(sc, API.META_DETAIL, { id: datasourceId, nameSpace: namespace, dataObjectName:tableName })
}

async function apiTestDatasource(sc: StudioConfig, ds: { id: number; dsType?: number; connectionParams?: unknown }) {
  try {
    const resp = await studioRequest<unknown>(sc, API.TEST, { id: ds.id, dsType: ds.dsType, env:"prod", connectionParams: ds.connectionParams })
    return { connected: resp.data === true, message: null }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { connected: false, message: msg }
  }
}

function reportDatasourceError(err: unknown, format: string | undefined): void {
  if (isHandledCliError(err)) return
  error("DATASOURCE_ERROR", err instanceof Error ? err.message : String(err), { format })
}

async function apiSampleData(sc: StudioConfig, params: { id: number; nameSpace: string; dataObjectName: string; dsType?: number; partitions?: string; where?: string }) {
  return studioRequest<{ fieldNames?: string[]; rows?: unknown[][] }>(sc, API.SAMPLE, {
    id: params.id,
    nameSpace: params.nameSpace,
    dataObjectName: params.dataObjectName,
    options: { dsType: params.dsType, ...(params.where && { where: params.where }) },
  })
}

// ---------------------------------------------------------------------------
// Resolve datasource by name or id
// ---------------------------------------------------------------------------
export interface ResolvedDatasource {
  id: number
  name: string
  dsType?: number
  connectionParams?: unknown
}

const DS_LIST_PAGE_SIZE = 100

/** Page through the datasource list until fewer than a full page is returned. */
async function listAllDatasources(
  sc: StudioConfig,
  opts: { dsName?: string; dsType?: number } = {},
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = []
  for (let page = 1; ; page++) {
    const resp = await apiList(sc, { ...opts, page, pageSize: DS_LIST_PAGE_SIZE })
    const list = (resp.data as Record<string, unknown>)?.list as Record<string, unknown>[] | undefined
      ?? (Array.isArray(resp.data) ? resp.data as Record<string, unknown>[] : [])
    all.push(...list)
    if (list.length < DS_LIST_PAGE_SIZE) break
  }
  return all
}

function toResolved(ds: Record<string, unknown>, fallbackName: string): ResolvedDatasource {
  return {
    id: Number(ds.id ?? ds.dsId),
    name: String(ds.dsName ?? ds.name ?? fallbackName),
    dsType: ds.dsType as number | undefined,
    connectionParams: ds.connectionParams,
  }
}

/**
 * Resolve a datasource by numeric id or name.
 *
 * When `expectedType` is given, only datasources of that dsType are considered — this
 * disambiguates same/similar-named datasources across types (e.g. a Lakehouse and a
 * MySQL both matching a fuzzy name). When resolving by name and no exact-name match
 * exists among the candidates, we do NOT silently pick the first fuzzy hit: if more
 * than one candidate remains, we throw an ambiguity error listing name/id/type so the
 * caller can pick precisely (mirrors resolveTaskId's TASK_AMBIGUOUS behavior).
 */
export async function resolveDatasource(
  sc: StudioConfig,
  nameOrId: string,
  expectedType?: number,
  options?: { exactName: boolean },
): Promise<ResolvedDatasource> {
  const typeMatches = (ds: Record<string, unknown>) =>
    expectedType === undefined || Number(ds.dsType) === expectedType

  const n = Number(nameOrId)
  if (Number.isFinite(n) && n > 0) {
    const list = await listAllDatasources(sc)
    const match = list.find((ds) => Number(ds.id ?? ds.dsId) === n)
    if (match) {
      if (!typeMatches(match)) {
        handledError(
          "DATASOURCE_TYPE_MISMATCH",
          `Datasource id ${n} ('${match.dsName ?? match.name}') is type ${dsTypeLabel(match.dsType as number)}, but ${dsTypeLabel(expectedType)} was expected.`,
        )
      }
      return toResolved(match, nameOrId)
    }
    // Id not found in listing (e.g. large/filtered account); trust the id as given.
    return { id: n, name: nameOrId }
  }

  // Search by name. Constrain to expectedType when provided.
  const list = (await listAllDatasources(sc, { dsName: nameOrId, dsType: expectedType }))
    .filter(typeMatches)

  const exactMatches = list.filter((ds) => String(ds.dsName ?? ds.name ?? "") === nameOrId)
  if (exactMatches.length === 1) return toResolved(exactMatches[0]!, nameOrId)
  if (exactMatches.length > 1) {
    handledError("DATASOURCE_AMBIGUOUS", ambiguityMessage(nameOrId, exactMatches, expectedType))
  }

  // No exact name match.
  if (options?.exactName || list.length === 0) {
    const typeNote = expectedType !== undefined ? ` of type ${dsTypeLabel(expectedType)}` : ""
    handledError("DATASOURCE_NOT_FOUND", `Datasource '${nameOrId}'${typeNote} not found.`)
  }
  if (list.length === 1) return toResolved(list[0]!, nameOrId)
  // Multiple fuzzy candidates, none exact — refuse to guess.
  handledError("DATASOURCE_AMBIGUOUS", ambiguityMessage(nameOrId, list, expectedType))
}

function ambiguityMessage(
  nameOrId: string,
  candidates: Record<string, unknown>[],
  expectedType?: number,
): string {
  const shown = candidates.slice(0, 10).map((ds) =>
    `${ds.dsName ?? ds.name} (id=${ds.id ?? ds.dsId}, type=${dsTypeLabel(ds.dsType as number)})`,
  ).join(", ")
  const more = candidates.length > 10 ? ` (+${candidates.length - 10} more)` : ""
  const typeNote = expectedType !== undefined ? ` of type ${dsTypeLabel(expectedType)}` : ""
  return `Multiple datasources${typeNote} match '${nameOrId}': ${shown}${more}. Pass the exact numeric id, or narrow by --source-type/--sink-type.`
}

// ---------------------------------------------------------------------------
// CDC prerequisite check — shared helper used by check-cdc command and task commands
// ---------------------------------------------------------------------------
export interface CdcPrereqCheck {
  name: string
  required: string
  actual: string
  pass: boolean
}

export interface CdcPrereqResult {
  ok: boolean
  message: string
  checks: CdcPrereqCheck[]
}

export async function checkCdcPrereqs(
  sc: StudioConfig,
  ds: { id: number; name: string; dsType: number },
  sourceArg: string,
): Promise<CdcPrereqResult> {
  const MYSQL_LIKE = new Set([5, 17, 18, 19, 39])
  const PG_LIKE    = new Set([7, 22, 40, 46, 48])
  const SS_LIKE    = new Set([8])
  const DM_LIKE    = new Set([26])
  const dsType = ds.dsType

  if (MYSQL_LIKE.has(dsType)) {
    const resp = await apiSampleData(sc, {
      id: ds.id, nameSpace: "performance_schema", dataObjectName: "global_variables", dsType,
      where: "VARIABLE_NAME IN ('log_bin','binlog_format','binlog_row_image')",
    }).catch(() => null)
    const data = resp?.data as { fieldNames?: string[]; rows?: unknown[][] } | undefined
    const nameIdx = data?.fieldNames?.findIndex(f => f.toUpperCase() === "VARIABLE_NAME") ?? 0
    const valIdx  = data?.fieldNames?.findIndex(f => f.toUpperCase() === "VARIABLE_VALUE") ?? 1
    const varMap: Record<string, string> = {}
    for (const row of data?.rows ?? []) {
      varMap[String((row as unknown[])[nameIdx] ?? "").toLowerCase()] = String((row as unknown[])[valIdx] ?? "")
    }
    const checks: CdcPrereqCheck[] = [
      { name: "log_bin",          required: "ON",   actual: varMap["log_bin"]          ?? "UNKNOWN" },
      { name: "binlog_format",    required: "ROW",  actual: varMap["binlog_format"]    ?? "UNKNOWN" },
      { name: "binlog_row_image", required: "FULL", actual: varMap["binlog_row_image"] ?? "UNKNOWN" },
    ].map(c => ({ ...c, pass: c.actual.toUpperCase() === c.required }))
    const ready = checks.every(c => c.pass)
    const failed = checks.filter(c => !c.pass)
    const fixHints = failed.map(c =>
      c.name === "log_bin"          ? "Enable binary logging: add `log_bin=ON` to my.cnf and restart MySQL" :
      c.name === "binlog_format"    ? `SET GLOBAL binlog_format = 'ROW';` :
      c.name === "binlog_row_image" ? `SET GLOBAL binlog_row_image = 'FULL';` : ""
    ).filter(Boolean)
    return { ok: ready, checks, message: ready ? "" : `MySQL CDC prerequisites not met for '${ds.name}':\n${fixHints.join("\n")}\n\nRun 'cz-cli datasource check-cdc ${sourceArg}' for details. Use --skip-check to bypass.` }
  }

  if (PG_LIKE.has(dsType)) {
    const checks: CdcPrereqCheck[] = []
    const walResp = await apiSampleData(sc, {
      id: ds.id, nameSpace: "pg_catalog", dataObjectName: "pg_settings", dsType,
      where: "name = 'wal_level'",
    }).catch(() => null)
    const walData = walResp?.data as { fieldNames?: string[]; rows?: unknown[][] } | undefined
    const settingIdx = walData?.fieldNames?.findIndex(f => f.toLowerCase() === "setting") ?? 1
    const walLevel = walData?.rows?.[0] ? String((walData.rows[0] as unknown[])[settingIdx]) : "UNKNOWN"
    checks.push({ name: "wal_level", required: "logical", actual: walLevel, pass: walLevel === "logical" })
    const slotResp = await listPgSlots(sc, [ds.id]).catch(() => null)
    const slots = slotResp?.data?.find(s => s.datasourceId === ds.id)?.pipelineSlotMetaVos ?? []
    checks.push({ name: "replication_slot", required: ">= 1 slot", actual: slots.length > 0 ? slots.map(s => s.slotName).join(", ") : "none", pass: slots.length > 0 })
    const ready = checks.every(c => c.pass)
    const failed = checks.filter(c => !c.pass)
    const fixHints = failed.map(c =>
      c.name === "wal_level"
        ? "Set wal_level=logical in postgresql.conf and restart PostgreSQL"
        : "Create a replication slot: SELECT pg_create_logical_replication_slot('slot_name', 'pgoutput');"
    )
    return { ok: ready, checks, message: ready ? "" : `PostgreSQL CDC prerequisites not met for '${ds.name}':\n${fixHints.join("\n")}\n\nRun 'cz-cli datasource check-cdc ${sourceArg}' for details. Use --skip-check to bypass.` }
  }

  if (SS_LIKE.has(dsType)) {
    const checks: CdcPrereqCheck[] = []
    // Check CDC enabled: query INFORMATION_SCHEMA.TABLES for cdc schema tables
    // (sys.databases is not accessible via getSampleData API — uses schema prefix internally)
    const cdcTablesResp = await apiSampleData(sc, { id: ds.id, nameSpace: "INFORMATION_SCHEMA", dataObjectName: "TABLES", dsType }).catch(() => null)
    const cdcTablesData = cdcTablesResp?.data as { fieldNames?: string[]; rows?: unknown[][] } | undefined
    const schemaIdx = cdcTablesData?.fieldNames?.findIndex(f => f.toUpperCase() === "TABLE_SCHEMA") ?? -1
    const cdcRows = (cdcTablesData?.rows ?? []).filter(row => String((row as unknown[])[schemaIdx] ?? "").toLowerCase() === "cdc")
    const isCdcEnabled = cdcRows.length > 0
    checks.push({ name: "cdc_enabled", required: "1 (enabled)", actual: isCdcEnabled ? "1 (cdc schema found)" : "0 (no cdc schema)", pass: isCdcEnabled })
    // Check SQL Server Agent: try msdb.dbo.sysjobs (Agent jobs table) — accessible if Agent is configured
    const agentResp = await apiSampleData(sc, { id: ds.id, nameSpace: "INFORMATION_SCHEMA", dataObjectName: "SCHEMATA", dsType }).catch(() => null)
    const agentData = agentResp?.data as { fieldNames?: string[]; rows?: unknown[][] } | undefined
    const schemaNameIdx = agentData?.fieldNames?.findIndex(f => f.toUpperCase() === "SCHEMA_NAME") ?? -1
    const hasCdcSchema = (agentData?.rows ?? []).some(row => String((row as unknown[])[schemaNameIdx] ?? "").toLowerCase() === "cdc")
    // If CDC schema exists, SQL Server Agent must be running (CDC requires it)
    const agentStatus = isCdcEnabled ? "Running (inferred from active CDC)" : "UNKNOWN (enable CDC first)"
    checks.push({ name: "sql_server_agent", required: "Running", actual: agentStatus, pass: isCdcEnabled })
    const ready = checks.every(c => c.pass)
    const failed = checks.filter(c => !c.pass)
    const fixHints = failed.map(c => c.name === "cdc_enabled"
      ? "Enable CDC on the database: EXEC sys.sp_cdc_enable_db\nThen enable CDC on each table: EXEC sys.sp_cdc_enable_table @source_schema='dbo', @source_name='<table>', @role_name=NULL"
      : "Start SQL Server Agent service (required for CDC capture jobs)")
    return { ok: ready, checks, message: ready ? "" : `SQL Server CDC prerequisites not met for '${ds.name}':\n${fixHints.join("\n")}\n\nRun 'cz-cli datasource check-cdc ${sourceArg}' for details. Use --skip-check to bypass.` }
  }

  if (DM_LIKE.has(dsType)) {
    const checks: CdcPrereqCheck[] = []
    const archResp = await apiSampleData(sc, { id: ds.id, nameSpace: "SYS", dataObjectName: "V$DATABASE", dsType }).catch(() => null)
    const archData = archResp?.data as { fieldNames?: string[]; rows?: unknown[][] } | undefined
    const archIdx = archData?.fieldNames?.findIndex(f => f.toUpperCase() === "ARCH_MODE") ?? -1
    const archMode = archIdx >= 0 && archData?.rows?.[0] ? String((archData.rows[0] as unknown[])[archIdx]) : "UNKNOWN"
    checks.push({ name: "arch_mode", required: "1 (archiving enabled)", actual: archMode, pass: archMode === "1" })
    const suppIdx = archData?.fieldNames?.findIndex(f => f.toUpperCase() === "SUPPLEMENTAL_LOG_DATA_MIN") ?? -1
    const suppLog = suppIdx >= 0 && archData?.rows?.[0] ? String((archData.rows[0] as unknown[])[suppIdx]) : "UNKNOWN"
    checks.push({ name: "supplemental_log", required: "YES", actual: suppLog, pass: suppLog.toUpperCase() === "YES" })
    const ready = checks.every(c => c.pass)
    const failed = checks.filter(c => !c.pass)
    const fixHints = failed.map(c => c.name === "arch_mode" ? "Enable archive log mode in DM: ALTER DATABASE MOUNT; ALTER DATABASE ARCHIVELOG; ALTER DATABASE OPEN;" : "Enable supplemental logging: ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;")
    return { ok: ready, checks, message: ready ? "" : `DM CDC prerequisites not met for '${ds.name}':\n${fixHints.join("\n")}\n\nRun 'cz-cli datasource check-cdc ${sourceArg}' for details. Use --skip-check to bypass.` }
  }

  // Oracle (dsType=25) is not supported for CDC multi-table sync
  const ORACLE_LIKE = new Set([25])
  if (ORACLE_LIKE.has(dsType)) {
    return {
      ok: false,
      checks: [{ name: "cdc_support", required: "supported", actual: "not supported", pass: false }],
      message: `Oracle is not supported as a CDC source for multi-table real-time sync. Supported sources: MySQL, PostgreSQL, SQL Server, DM.`,
    }
  }

  return { ok: true, message: "", checks: [] }
}

// ---------------------------------------------------------------------------
// Secret masking
// ---------------------------------------------------------------------------
// `datasource list` echoes connectionParams, which carries credential material
// (OSS/S3 access keys, database passwords, tokens) — sometimes as a JSON-encoded
// string, sometimes with credentials inline in a JDBC URL. Values are masked by
// default; --show-secrets is the only path to plaintext.
// Key spellings cover snake_case, kebab-case, dotted and camelCase forms
// (`api_key`, `api-key`, `apiKey`). A JAAS config counts too: its single value
// embeds credentials (`... username="u" password="x";`), so the whole
// value is credential material and gets masked.
const SECRET_KEY_PATTERN = /(password|passwd|pwd|secret|token|credential|passphrase|jaas|authorization|keytab|api[_\-.]?key|access[_\-.]?key|private[_\-.]?key|account[_\-.]?key)/i
// ak/sk only count as a standalone segment (`ak`, `oss_sk`, `ak-id`, `ossAk`, `akId`) so
// words that merely contain the letters (`task`, `disk`, `skip`) stay readable.
const AK_SK_PATTERN = /(^|[_\-.])(ak|sk|AK|SK)([_\-.]|$)|[a-z0-9](Ak|AK|Sk|SK)([A-Z_\-.]|$)|^(ak|sk)[A-Z]/

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key) || AK_SK_PATTERN.test(key)
}

/**
 * Replace credential values with '********' while keeping every field visible.
 * Empty/null values stay as-is so a real empty credential remains
 * distinguishable from NULL in text output.
 */
export function maskSecrets(value: unknown): unknown {
  if (typeof value === "string") return maskSecretString(value)
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(maskSecrets)
  const masked: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    masked[key] = isSecretKey(key) && val !== null && val !== undefined && val !== ""
      ? "********"
      : maskSecrets(val)
  }
  return masked
}

/**
 * Mask credentials inside connection strings: URL userinfo passwords
 * (`postgresql://user:x@host`), query params (`jdbc:...?password=x&useSSL=true`) and
 * SQL Server-style `;`-separated properties (`jdbc:sqlserver://h;user=u;password=x`).
 */
function maskSecretString(value: string): string {
  // JSON-encoded params parse and mask recursively; leading whitespace and a
  // top-level array count too. Secret-free strings are returned byte-for-byte
  // so whitespace and big-number precision survive the default output.
  const trimmed = value.trimStart()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = tryParseJson(trimmed)
    if (parsed !== undefined) {
      const masked = JSON.stringify(maskSecrets(parsed))
      return masked === JSON.stringify(parsed) ? value : masked
    }
  }
  return maskConnectionParams(maskUrlUserinfo(maskOracleThinUserinfo(value)))
}

/**
 * Mask the password in Oracle thin URLs, which carry credentials as
 * `jdbc:oracle:thin:user/pw@…` (followed by `//host:port/service` or the legacy
 * `host:port:sid` form) instead of `scheme://user:pw@` userinfo. The username
 * stays readable; property-form passwords are handled by the param scanner.
 */
const ORACLE_THIN_CREDENTIALS = /(jdbc:oracle:thin:)([^:@/?\s;]+)\/(\S*)/gi

function maskOracleThinUserinfo(value: string): string {
  return value.replace(ORACLE_THIN_CREDENTIALS, (match, prefix: string, user: string, tail: string) => {
    // Thin syntax separates credentials at the LAST @ (a `@` inside the
    // password is legal), bounded by any `?`/`#` property tail.
    const at = tail.split(/[?#]/)[0]!.lastIndexOf("@")
    if (at === -1) return match
    return `${prefix}${user}/********${tail.slice(at)}`
  })
}

/**
 * Mask `key=value` params in connection strings (`?`/`&`/`;`-separated), keeping
 * non-secret params verbatim. SQL Server JDBC braces values that contain `;`
 * (`password={a;b}`), so values are scanned rather than split on separators.
 */
function maskConnectionParams(value: string): string {
  let out = ""
  let i = 0
  while (i < value.length) {
    const sep = value[i]
    if (sep !== "?" && sep !== "&" && sep !== ";") {
      out += sep
      i++
      continue
    }
    let keyEnd = i + 1
    while (keyEnd < value.length && value[keyEnd] !== "=" && value[keyEnd] !== "&" && value[keyEnd] !== ";" && value[keyEnd] !== "?") keyEnd++
    if (value[keyEnd] !== "=") {
      out += value.slice(i, keyEnd)
      i = keyEnd
      continue
    }
    const key = value.slice(i + 1, keyEnd)
    const valueEnd = connectionParamValueEnd(value, keyEnd + 1, isSecretKey(key))
    const raw = value.slice(keyEnd + 1, valueEnd)
    out += isSecretKey(key) && raw !== "" ? `${sep}${key}=********` : value.slice(i, valueEnd)
    i = valueEnd
  }
  return out
}

/**
 * End index of a `key=value` param value. A value opening with `{` (SQL Server
 * JDBC brace escaping, where `}}` is an escaped `}` and `;` is a legal value
 * char) ends after its last `}` before the next `&`/`;`. A brace that never
 * closes — an `&` (param boundary) or the end of the string arrives before any
 * `}` — is not a braced value: secret values mask to end-of-string, non-secret
 * values fall back to the plain rule (end at the next `&`/`;`) so the params
 * after them are still scanned. Plain values end at the next `&`/`;`.
 */
function connectionParamValueEnd(value: string, start: number, secret: boolean): number {
  let plainEnd = start
  while (plainEnd < value.length && value[plainEnd] !== "&" && value[plainEnd] !== ";") plainEnd++
  if (value[start] !== "{") return plainEnd
  let i = start + 1
  while (i < value.length) {
    if (value[i] === "&") break
    if (value[i] !== "}") {
      i++
      continue
    }
    const pairEnd = value[i + 1] === "}" ? i + 2 : i + 1
    const nextSep = value.slice(pairEnd).search(/[&;]/)
    const sepAt = nextSep === -1 ? value.length : pairEnd + nextSep
    // This `}` (or `}}` pair) closes the value unless another `}` follows before
    // the next separator — that would make this one an interior escaped brace.
    const laterBrace = value.indexOf("}", pairEnd)
    if (laterBrace === -1 || laterBrace >= sepAt) return pairEnd
    i = pairEnd
  }
  return secret ? value.length : plainEnd
}

// A single host entry: a host name, `:port`, or bracketed IPv6. A host list
// (comma-separated for replica sets / failover) is validated one token at a
// time rather than with a repeated-group regex — a `(?:...(?:...)*)*` shape
// backtracks exponentially on adversarial commas (CodeQL ReDoS).
const HOST_ENTRY = /^(?:\[[^\]/]+\]|[^:/?#@;,\s]+)(?::\d+)?$/

/**
 * Mask the password in `scheme://user:password@host` userinfo, keeping the username.
 * The split uses the LAST `@` before any `?`/`#`/whitespace so passwords that
 * contain `@` or `/` (common unencoded in connection strings) are covered; a
 * password with an unencoded `?` or `#` is a known gap — the scan stops at the
 * first one and the userinfo is left unmasked. The text after the `@` must
 * look like a host list (names, `:port`s, bracketed
 * IPv6, comma-separated, optional `;`-property tail) so SQL Server property
 * strings and credential-free `host:port` URLs are left alone.
 */
function maskUrlUserinfo(value: string): string {
  return value.replace(/([a-z][\w+.-]*:\/\/)([^\s?#]+)/gi, (match, scheme: string, rest: string) => {
    const at = rest.lastIndexOf("@")
    const userinfo = rest.slice(0, at)
    // a real userinfo never contains param separators — an `@` inside a `;`/`?`
    // property value (SQL Server braces, JAAS configs) is not a userinfo `@`
    if (at < 0 || /[;&?]/.test(userinfo)) return match
    const colon = userinfo.indexOf(":")
    if (colon < 1) return match
    const host = rest.slice(at + 1).split("/")[0]!.split(";")[0]!
    if (!host.split(",").every((entry) => HOST_ENTRY.test(entry))) return match
    return scheme + userinfo.slice(0, colon + 1) + "********" + rest.slice(at)
  })
}

function tryParseJson(value: string): unknown {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------
export function registerDatasourceCommand(cli: Argv<GlobalArgs>): void {
  cli.command("datasource", "Manage external data sources", (yargs) => {
    yargs
      // ── list ──────────────────────────────────────────────────────────
      .command(
        "list",
        "List all data sources. Use --name to filter, --type to filter by db type. After listing, use 'datasource test <name>' to verify connectivity.",
        (y) =>
          y
            .option("name", { type: "string", describe: "Filter by name (fuzzy)" })
            .option("type", { type: "string", describe: `Filter by type: ${Object.keys(DS_TYPE_MAP).join(", ")}` })
            .option("page", { type: "number", default: 1, describe: "Page number" })
            .option("page-size", { type: "number", default: 20, describe: "Items per page" })
            .option("tenant-id", {
              type: "number",
              describe: "Expected tenant id. The tenant comes from the login and cannot be switched; the command fails with SCOPE_MISMATCH when it differs",
            })
            .option("instance-id", {
              type: "number",
              describe: "Expected instance id. Select the instance with --instance (name); the command fails with SCOPE_MISMATCH when its id differs",
            })
            .option("show-secrets", {
              type: "boolean",
              default: false,
              describe: "Show plaintext values of sensitive fields (access keys, passwords, tokens) in connection params. Applies to this invocation only; it is never persisted. The output may contain credentials — do not share it.",
            }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const dsType = argv.type ? parseDsType(argv.type) : undefined
            if (argv.type && dsType === undefined) {
              error("INVALID_TYPE", `Unknown datasource type '${argv.type}'. Valid: ${Object.keys(DS_TYPE_MAP).join(", ")}`, { format }); return
            }
            if (argv["tenant-id"] !== undefined && argv["tenant-id"] !== sc.tenantId) {
              error("SCOPE_MISMATCH", `--tenant-id ${argv["tenant-id"]} does not match the logged-in tenant ${sc.tenantId}. The tenant is fixed by the login; use another profile to query another tenant.`, { format }); return
            }
            if (argv["instance-id"] !== undefined && argv["instance-id"] !== sc.instanceId) {
              error("SCOPE_MISMATCH", `--instance-id ${argv["instance-id"]} does not match instance '${sc.instanceName}' (id ${sc.instanceId}). Select the instance with --instance <name>.`, { format }); return
            }
            const resp = await apiList(sc, { dsName: argv.name, dsType, page: argv.page, pageSize: argv["page-size"], scoped: true })
            const data = (resp.data && typeof resp.data === "object" ? resp.data : {}) as Record<string, unknown>
            const fetched = (Array.isArray(data.list) ? data.list : Array.isArray(resp.data) ? resp.data : []) as Record<string, unknown>[]
            const list = fetched.filter((ds) => datasourceScope(ds.relatedProjectIds, sc.projectId) !== "other")
            const outOfScope = fetched.length - list.length
            const unknownScope = list.filter((ds) => datasourceScope(ds.relatedProjectIds, sc.projectId) === "unknown").length
            const total = (data.total as number | undefined) ?? list.length
            const rows = list.map((ds) => {
              return {
                id: ds.id ?? ds.dsId,
                name: ds.dsName ?? ds.name,
                type: DS_TYPE_NAMES[Number(ds.dsType)] ?? ds.dsType,
                status: ds.status,
                url: datasourceUrl(ds.connectionParams, { maskSecrets: !argv["show-secrets"] }),
                // Rows of other workspaces are filtered out above, so this is shared, workspace or unknown.
                scope: datasourceScope(ds.relatedProjectIds, sc.projectId),
                tenantId: ds.tenantId ?? sc.tenantId,
                instanceId: ds.instanceId ?? sc.instanceId,
                connectionParams: argv["show-secrets"] ? ds.connectionParams : maskSecrets(ds.connectionParams),
                testFailedReason: ds.testFailedReason,
              }
            })
            logOperation("datasource list", { ok: true, rows: rows.length, timeMs: Date.now() - t0 })
            success(rows, {
              format, timeMs: Date.now() - t0,
              aiMessage: `Tenant ${sc.tenantId}, instance ${sc.instanceName} (${sc.instanceId}), workspace ${sc.workspaceName} (project ${sc.projectId}). `
                + `Page ${argv.page}, showing ${rows.length} of ${total} datasources; scope 'shared' means usable from every workspace, 'unknown' means the backend gave no membership.`
                + (outOfScope > 0 ? ` Dropped ${outOfScope} row(s) the backend matched by id substring but that belong to other workspaces; the total may count them.` : "")
                + (unknownScope > 0 ? ` ${unknownScope} row(s) carry no workspace membership from the backend; their scope is 'unknown'.` : ""),
            })
          } catch (err) {
            logOperation("datasource list", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── catalogs ──────────────────────────────────────────────────────
      .command(
        "catalogs <datasource>",
        "List catalogs (namespaces/databases/topics) in a data source",
        (y) =>
          y
            .positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" })
            .option("filter", { type: "string", describe: "Filter by name (fuzzy)" })
            .option("limit", { type: "number", default: 50, describe: "Max results to return" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const resp = await apiNamespaces(sc, ds.id)
            const data = (resp.data && typeof resp.data === "object" ? resp.data : {}) as Record<string, unknown>
            let list = (data.list as string[]) ?? []
            if (argv.filter) {
              const f = argv.filter.toLowerCase()
              list = list.filter((ns) => String(ns).toLowerCase().includes(f))
            }
            const total = list.length
            const limit = argv.limit as number
            const limited = list.slice(0, limit)
            logOperation("datasource catalogs", { ok: true, rows: limited.length, timeMs: Date.now() - t0 })
            success(limited, {
              format, timeMs: Date.now() - t0,
              aiMessage: total > limited.length
                ? `Showing ${limited.length} of ${total} catalogs. Use --filter to narrow or --limit to raise the cap. Use one of these catalog names with: cz-cli datasource objects <datasource> <catalog>`
                : `Use one of these catalog names with: cz-cli datasource objects ${argv.datasource} <catalog>`,
            })
          } catch (err) {
            logOperation("datasource catalogs", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── objects ───────────────────────────────────────────────────────
      .command(
        "objects <datasource> <catalog>",
        "List objects (tables/topics/collections) in a catalog",
        (y) =>
          y
            .positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" })
            .positional("catalog", { type: "string", demandOption: true, describe: "Catalog (namespace/database)" })
            .option("filter", { type: "string", describe: "Filter by name (fuzzy)" })
            .option("limit", { type: "number", default: 50, describe: "Max results to return" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const resp = await apiObjects(sc, ds.id, argv.catalog as string)
            const data = (resp.data && typeof resp.data === "object" ? resp.data : {}) as Record<string, unknown>
            let list = (data.list as unknown[]) ?? []
            if (argv.filter) {
              const f = argv.filter.toLowerCase()
              list = list.filter((obj) => {
                const name = typeof obj === "string" ? obj : String((obj as Record<string, unknown>).name ?? (obj as Record<string, unknown>).tableName ?? obj)
                return name.toLowerCase().includes(f)
              })
            }
            const names = list.map((obj) =>
              typeof obj === "string" ? obj : String((obj as Record<string, unknown>).name ?? (obj as Record<string, unknown>).tableName ?? obj)
            )
            const total = names.length
            const limited = names.slice(0, argv.limit as number)
            logOperation("datasource objects", { ok: true, rows: limited.length, timeMs: Date.now() - t0 })
            success(limited, {
              format, timeMs: Date.now() - t0,
              aiMessage: total > limited.length
                ? `Showing ${limited.length} of ${total} objects. Use --filter to narrow or --limit to raise the cap. Use a table name with: cz-cli datasource describe <datasource> ${argv.catalog} <table>`
                : `Use a table name with: cz-cli datasource describe ${argv.datasource} ${argv.catalog} <table>`,
            })
          } catch (err) {
            logOperation("datasource objects", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── describe ──────────────────────────────────────────────────────
      .command(
        "describe <datasource> <catalog> <object>",
        "Show metadata detail for an object",
        (y) =>
          y
            .positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" })
            .positional("catalog", { type: "string", demandOption: true, describe: "Catalog (namespace/database)" })
            .positional("object", { type: "string", demandOption: true, describe: "Object name (table/topic)" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const resp = await apiMetaDetail(sc, ds.id, argv.catalog as string, argv.object as string)
            logOperation("datasource describe", { ok: true, timeMs: Date.now() - t0 })
            success(resp.data, { format, timeMs: Date.now() - t0, aiMessage: `Column metadata retrieved. Use source_columns to generate DDL for target Lakehouse table, or proceed to: cz-cli task create-offline-sync <name> --folder <folder> --source ${argv.datasource} --source-db ${argv.catalog} --source-table ${argv.object}` })
          } catch (err) {
            logOperation("datasource describe", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── test ──────────────────────────────────────────────────────────
      .command(
        "test <datasource>",
        "Test data source connectivity. Returns {connected: true/false} with latency. Use before creating sync tasks to verify the datasource is reachable.",
        (y) =>
          y.positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const result = await apiTestDatasource(sc, ds)
            logOperation("datasource test", { ok: result.connected, timeMs: Date.now() - t0 })
            if (result.connected) {
              success({ datasource: ds.name, id: ds.id, connected: true }, { format, timeMs: Date.now() - t0 })
            } else {
              error("CONNECTION_FAILED", result.message ?? "Datasource connectivity test failed", {
                format,
                aiMessage: `Datasource '${ds.name}' (id=${ds.id}) is not reachable. Check network and connection parameters.`,
              })
            }
          } catch (err) {
            logOperation("datasource test", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── create ────────────────────────────────────────────────────────
      .command(
        "create <name>",
        "Create a data source in the current workspace from a connection-params JSON file. Run 'datasource test <name>' afterwards to check connectivity.",
        (y) =>
          y
            .positional("name", { type: "string", demandOption: true, describe: "Datasource name" })
            .option("type", { type: "string", demandOption: true, describe: `Datasource type: ${Object.keys(DS_TYPE_MAP).join(", ")}, or the numeric code` })
            // A plain string option leaves a separate "-" token as a positional in yargs.
            .option("params-file", { type: "string", nargs: 1, demandOption: true, describe: "JSON object of connection params (hosts, username, password, SSL fields ...); '-' reads stdin. Kept out of argv so secrets do not reach shell history" })
            .option("description", { type: "string", describe: "Datasource description" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const dsType = parseDsType(argv.type as string)
            if (dsType === undefined) {
              error("INVALID_TYPE", `Unknown datasource type '${argv.type}'. Valid: ${Object.keys(DS_TYPE_MAP).join(", ")}`, { format }); return
            }
            const params = await readParamsFile(argv["params-file"] as string)
            if (JSON.stringify(maskSecrets(params)) !== JSON.stringify(params)) {
              process.stderr.write("Warning: the credentials in the params file are sent as given and stored unencrypted by the backend. The Studio web page encrypts them before saving.\n")
            }
            const sc = await getStudioContext(argv)
            const resp = await createDatasource(sc, { name: argv.name as string, dsType, params, description: argv.description })
            const id = resp.data?.id
            logOperation("datasource create", { ok: true, timeMs: Date.now() - t0 })
            success({ id, name: argv.name, type: dsTypeLabel(dsType) }, {
              format, timeMs: Date.now() - t0,
              aiMessage: `Datasource '${argv.name}' created (id=${id}). Check it with: cz-cli datasource test ${id ?? argv.name}`,
            })
          } catch (err) {
            logOperation("datasource create", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── delete ────────────────────────────────────────────────────────
      .command(
        "delete <datasource>",
        "[🔴 DESTRUCTIVE] Delete a data source by exact name or numeric ID. Requires confirmation. The backend refuses when tasks still use it.",
        (y) =>
          y
            .positional("datasource", { type: "string", demandOption: true, describe: "Exact datasource name or numeric ID" })
            .option("yes", { alias: "y", type: "boolean", default: false, describe: "Skip confirmation" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string, undefined, { exactName: true })
            if (!argv.yes) {
              const ok = await confirm(`Delete datasource '${ds.name}' (id=${ds.id})? This is irreversible.`)
              if (!ok) {
                success({ message: "Cancelled by user.", action: "datasource.delete", executed: false }, { format })
                return
              }
            }
            await deleteDatasource(sc, ds.id)
            logOperation("datasource delete", { ok: true, timeMs: Date.now() - t0 })
            success({ id: ds.id, name: ds.name, deleted: true }, { format, timeMs: Date.now() - t0, aiMessage: `Datasource '${ds.name}' deleted.` })
          } catch (err) {
            logOperation("datasource delete", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── upload-file ───────────────────────────────────────────────────
      .command(
        "upload-file <path>",
        "Upload a file (e.g. a CA certificate) to Studio storage and print its URL, for file fields in 'datasource create' params such as truststorePath.",
        (y) =>
          y
            .positional("path", { type: "string", demandOption: true, describe: "Local file path" })
            .option("expire-seconds", { type: "number", describe: "Lifetime of the returned URL in seconds (server default: one year)" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const resp = await uploadDatasourceFile(sc, argv.path as string, argv["expire-seconds"])
            logOperation("datasource upload-file", { ok: true, timeMs: Date.now() - t0 })
            success({ url: resp.data }, { format, timeMs: Date.now() - t0, aiMessage: "Put this URL into the file field of the datasource params." })
          } catch (err) {
            logOperation("datasource upload-file", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── sample ────────────────────────────────────────────────────────
      .command(
        "sample <datasource> <catalog> <object>",
        "Get sample data from an object",
        (y) =>
          y
            .positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" })
            .positional("catalog", { type: "string", demandOption: true, describe: "Catalog (namespace/database)" })
            .positional("object", { type: "string", demandOption: true, describe: "Object name (table/topic)" })
            .option("limit", { type: "number", default: 50, describe: "Max rows to return" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const resp = await apiSampleData(sc, {
              id: ds.id,
              nameSpace: argv.catalog as string,
              dataObjectName: argv.object as string,
              dsType: ds.dsType,
            })
            const data = resp.data as { fieldNames?: string[]; rows?: unknown[][] } | undefined
            if (!data?.fieldNames || !data?.rows) {
              success(data ?? {}, { format, timeMs: Date.now() - t0 }); return
            }
            const rows = data.rows.slice(0, argv.limit as number).map((row) =>
              Object.fromEntries(data.fieldNames!.map((col, i) => [col, row[i]]))
            )
            logOperation("datasource sample", { ok: true, rows: rows.length, timeMs: Date.now() - t0 })
            success(rows, { format, timeMs: Date.now() - t0 })
          } catch (err) {
            logOperation("datasource sample", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── exec ──────────────────────────────────────────────────────────────
      .command(
        "exec <datasource>",
        "Run one read-only query (SELECT/SHOW/DESC/EXPLAIN) on an external datasource. To write to a datasource, run a JDBC task: task create-setup --type JDBC --datasource <ds>, then task execute.",
        (y) =>
          y
            .positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" })
            .option("sql", { type: "string", demandOption: true, describe: "Read-only SQL statement to run on the datasource" }),
        async (argv) => {
          const format = argv.format
          const t0 = Date.now()
          try {
            const sql = String(argv.sql).trim()
            // The authority endpoint runs statements with JDBC executeQuery, which rejects DDL/DML.
            if (!isReadOnlySql(sql)) {
              error("INVALID_ARGUMENTS", "datasource exec only runs one read-only statement. Use a JDBC task (task create-setup --type JDBC --datasource <ds>; task execute) to write.", { format, exitCode: 2 })
              return
            }
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const resp = await studioRequest<unknown>(
              sc,
              `/ide-authority/v1/ai/mcp/execute?instanceId=${sc.instanceId}`,
              { id: ds.id, sql, options: {} },
            )
            logOperation("datasource exec", { ok: true, timeMs: Date.now() - t0 })
            success({ datasource: ds.name, result: resp.data ?? null }, { format, timeMs: Date.now() - t0 })
          } catch (err) {
            logOperation("datasource exec", { ok: false, timeMs: Date.now() - t0 })
            reportDatasourceError(err, format)
          }
        },
      )
      // ── check-cdc ─────────────────────────────────────────────────────────
      .command(
        "check-cdc <datasource>",
        "Check if a datasource meets CDC prerequisites (binlog/WAL config, replication slots)",
        (y) =>
          y.positional("datasource", { type: "string", demandOption: true, describe: "Datasource name or ID" }),
        async (argv) => {
          const format = argv.format
          try {
            const sc = await getStudioContext(argv)
            const ds = await resolveDatasource(sc, argv.datasource as string)
            const dsType = ds.dsType ?? 0
            const result = await checkCdcPrereqs(sc, { id: ds.id, name: ds.name, dsType }, ds.name)
            logOperation("datasource check-cdc", { ok: result.ok })
            const aiMsg = result.ok
              ? (dsType === 0
                  ? `Datasource type ${dsType} does not require CDC prerequisite checks.`
                  : result.checks.length === 0
                    ? `Datasource type ${dsType} does not require CDC prerequisite checks.`
                    : `${ds.name} CDC prerequisites met. Proceed to: cz-cli task create-realtime-sync <name> --folder <folder> --source ${ds.name} --database <db> --target <lakehouse_ds>`)
              : result.message
            // No rowsKey: `ready` is the verdict this command exists to deliver, and a
            // projected list drops its scalar siblings. One row carrying the verdict
            // beats a table of checks with no overall answer.
            success({ datasource: ds.name, ds_type: dsType, checks: result.checks, ready: result.ok }, {
              format, aiMessage: aiMsg,
            })
          } catch (err) {
            reportDatasourceError(err, format)
          }
        },
      )
    return commandGroup(yargs, "datasource")
  })
}
