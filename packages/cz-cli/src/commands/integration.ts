import type { Argv } from "yargs"
import { commandGroup } from "../command-group.js"
import {
  studioRequest,
  getTaskDetail,
  getTaskConfigDetail,
  saveTaskContent,
  listVclusters,
  resolveVclusterId,
  type StudioConfig,
} from "@clickzetta/sdk"
import type { GlobalArgs } from "../cli.js"
import { success, error, handledError, isHandledCliError } from "../output/index.js"
import { logOperation } from "../logger.js"
import { getStudioContext } from "./studio-context.js"
import { resolveTaskId } from "../resolver.js"
import { studioUrl } from "./studio-url.js"
import { resolveDatasource, parseDsType } from "./datasource.js"
import { resolveConnectionConfig } from "../connection/config.js"

// ---------------------------------------------------------------------------
// Studio API endpoints used for integration sync (ported from
// clickzetta-studio-ai-agent agent/tools/infra/config/api_properties.ini).
// ---------------------------------------------------------------------------
const API = {
  COLUMN_MAP_META: "/ide-authority/v1/projectDataSources/getColumnMapMeta",
  GET_DDL: "/ide-authority/v1/projectDataSources/getDdl",
  EXECUTE_SQL: "/ide-authority/v1/ai/mcp/execute",
  PIPELINE_CHECK_TABLES: "/ide-admin/v1/timelyTask/pipeline/checkTables",
}

// offline multi-table / whole-db sync: readMode is ignored, hard-code it.
const OFFLINE_READ_MODE = "BINLOG"

type Json = Record<string, unknown>
interface ColumnMeta { name?: string; columnName?: string; column?: string; type?: string; inputType?: string; partitionColumn?: boolean; [k: string]: unknown }
interface MappingRow { source?: string; sink?: string }
interface KvRow { key?: string; value?: unknown }

function reportError(err: unknown, format: string | undefined): void {
  if (isHandledCliError(err)) return
  error("INTEGRATION_ERROR", err instanceof Error ? err.message : String(err), { format })
}

function parseJsonArg<T>(raw: string | undefined, label: string, format: string | undefined): T | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.replace(/^'|'$/g, "").trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed) as T
  } catch {
    handledError("INVALID_ARGUMENTS", `--${label} is not valid JSON: ${raw}`, { format, exitCode: 2 })
  }
}

function splitCsv(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

// ---------------------------------------------------------------------------
// Inline API helpers (studioRequest, same pattern as datasource.ts).
// ---------------------------------------------------------------------------

/** Fetch source/sink column metadata in one call. Returns {source, sink} column lists. */
async function getColumnMapMeta(
  sc: StudioConfig,
  src: { dsType?: number; id: number; schema: string; table: string },
  snk: { dsType?: number; id: number; schema: string; table: string },
): Promise<{ source: ColumnMeta[]; sink: ColumnMeta[] }> {
  const resp = await studioRequest<Json>(
    sc,
    `${API.COLUMN_MAP_META}?instanceId=${sc.instanceId}`,
    {
      sourceReq: {
        options: { dsType: src.dsType, operatorType: "source", table: src.table, database: src.schema },
        id: src.id,
        dataObjectName: src.table,
        nameSpace: src.schema,
      },
      sinkReq: {
        options: { dsType: snk.dsType, operatorType: "sink", table: snk.table },
        id: snk.id,
        dataObjectName: snk.table,
        nameSpace: snk.schema,
        __id__: [snk.dsType, snk.id],
        __partitions__: { open: false },
      },
    },
  )
  const data = (resp.data && typeof resp.data === "object" ? resp.data : {}) as Json
  const source = ((data.sourceMeta as Json | undefined)?.columns as ColumnMeta[]) ?? []
  const sink = ((data.sinkMeta as Json | undefined)?.columns as ColumnMeta[]) ?? []
  return { source, sink }
}

/** Get the CREATE TABLE DDL for a source table (used to mirror it on the sink). */
async function getDatasourceDdl(
  sc: StudioConfig,
  src: { dsType?: number; id: number; schema: string; table: string },
  sink: { dsType?: number; schema: string },
): Promise<string> {
  const resp = await studioRequest<unknown>(
    sc,
    `${API.GET_DDL}?instanceId=${sc.instanceId}`,
    {
      options: { dsType: src.dsType, sinkNameSpace: sink.schema, sinkDsType: sink.dsType, operatorType: "source" },
      __id__: [src.dsType, src.id],
      id: src.id,
      nameSpace: src.schema,
      dataObjectName: src.table,
      workspace: "",
    },
  )
  return typeof resp.data === "string" ? resp.data : ""
}

/** Execute a SQL statement directly against an external datasource. */
async function executeDatasourceSql(
  sc: StudioConfig,
  datasourceId: number,
  sql: string,
  options: Json = {},
): Promise<{ ok: boolean; data: unknown }> {
  const resp = await studioRequest<unknown>(
    sc,
    `${API.EXECUTE_SQL}?instanceId=${sc.instanceId}`,
    { id: datasourceId, sql, options },
  )
  return { ok: true, data: resp.data }
}

/** Pre-save validation for multi-table / whole-db sync (Studio checkVirtualTables). Non-blocking. */
async function pipelineCheckTables(
  sc: StudioConfig,
  pipelineId: number,
  tableInfoList: { schema?: string; table?: string }[],
  pipelineType: number,
): Promise<string | null> {
  try {
    const resp = await studioRequest<unknown>(sc, API.PIPELINE_CHECK_TABLES, {
      pipelineId,
      workspace: sc.workspaceName,
      tableInfoVoList: tableInfoList,
      pipelineType,
    })
    const data = resp.data
    if (data === false) return resp.message ?? "table validation failed"
    if (data && typeof data === "object") {
      const d = data as Json
      if (d.checkResult === false) {
        return `table validation: duplicates=${JSON.stringify(d.duplicateMatchedTables)}, unmatched=${JSON.stringify(d.noneMatchedTables)}`
      }
    }
    return null
  } catch {
    // Non-blocking: a failed validation call must not block save.
    return null
  }
}

// ---------------------------------------------------------------------------
// Datasource-type-specific SQL generation (ported from datasource_utils.py).
// ---------------------------------------------------------------------------
function checkTableSql(dsType: number, schema: string, table: string): string | null {
  if ([5, 21, 22, 23, 24].includes(dsType)) return `SHOW TABLES FROM \`${schema}\` LIKE '${table}'`
  if ([7, 18, 19, 25, 26].includes(dsType))
    return `SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = '${schema}' AND table_name = '${table}')`
  if (dsType === 12) return `db.getCollectionNames().indexOf('${table}') !== -1`
  if (dsType === 17) return `SELECT COUNT(*) FROM all_tables WHERE owner = UPPER('${schema}') AND table_name = UPPER('${table}')`
  if (dsType === 8) return `SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${schema}' AND TABLE_NAME = '${table}'`
  if (dsType === 27) return `EXISTS TABLE \`${schema}\`.\`${table}\``
  if ([3, 4, 1].includes(dsType)) return `SHOW TABLES IN \`${schema}\` LIKE '${table}'`
  return null
}

function checkSchemaSql(dsType: number, schema: string): string | null {
  if ([5, 21, 22, 23, 24].includes(dsType)) return `SHOW DATABASES LIKE '${schema}'`
  if ([7, 18, 19, 25, 26].includes(dsType))
    return `SELECT EXISTS (SELECT FROM information_schema.schemata WHERE schema_name = '${schema}')`
  if (dsType === 17) return `SELECT COUNT(*) FROM all_users WHERE username = UPPER('${schema}')`
  if (dsType === 8) return `SELECT COUNT(*) FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${schema}'`
  if (dsType === 27) return `EXISTS DATABASE \`${schema}\``
  if ([3, 4].includes(dsType)) return `SHOW DATABASES LIKE '${schema}'`
  if (dsType === 1) return `SHOW SCHEMAS LIKE '${schema}'`
  return null
}

function createSchemaSql(dsType: number, schema: string): string | null {
  if ([5, 21, 22, 23, 24, 3, 4, 27].includes(dsType)) return `CREATE DATABASE IF NOT EXISTS \`${schema}\``
  if ([7, 18, 19, 25, 26].includes(dsType)) return `CREATE SCHEMA IF NOT EXISTS "${schema}"`
  if (dsType === 8)
    return `IF NOT EXISTS (SELECT * FROM sys.schemas WHERE name = '${schema}') EXEC('CREATE SCHEMA [${schema}]')`
  if (dsType === 1) return `CREATE SCHEMA IF NOT EXISTS ${schema}`
  return null
}

/** Recursively unwrap nested single-element arrays and pull the first row value. */
function firstScalar(data: unknown): unknown {
  let cur = data
  if (cur && typeof cur === "object" && !Array.isArray(cur)) {
    const rows = (cur as Json).rows
    if (Array.isArray(rows)) cur = rows[0]
    else return undefined
  }
  while (Array.isArray(cur) && cur.length > 0) cur = cur[0]
  return cur
}

function interpretExists(dsType: number, sql: string, raw: unknown): boolean {
  if (sql.startsWith("SHOW ")) {
    const rows = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Json).rows : raw
    return Array.isArray(rows) && rows.length > 0
  }
  const value = firstScalar(raw)
  if (value === undefined || value === null) return false
  // PostgreSQL family: EXISTS → boolean / "t" / "true"
  if ([7, 18, 19, 25, 26].includes(dsType)) {
    const s = String(value).toLowerCase().trim()
    return s.includes("true") || s === "t"
  }
  if (dsType === 12) {
    const s = String(value).toLowerCase()
    return s.includes("true") || !s.includes("-1")
  }
  // COUNT (Oracle/SQL Server) and EXISTS (ClickHouse) return scalar values.
  if (typeof value === "number") return value > 0
  if (typeof value === "boolean") return value
  if (typeof value === "string") {
    const nums = value.match(/\d+/)
    if ([17, 8].includes(dsType) && nums) return parseInt(nums[0], 10) > 0
    return value.trim().length > 0
  }
  return Boolean(value)
}

async function tableExists(
  sc: StudioConfig,
  datasourceId: number,
  dsType: number,
  schema: string,
  table: string,
): Promise<boolean> {
  const sql = checkTableSql(dsType, schema, table)
  if (!sql) return false
  const resp = await executeDatasourceSql(sc, datasourceId, sql)
  return interpretExists(dsType, sql, resp.data)
}

async function schemaExists(
  sc: StudioConfig,
  datasourceId: number,
  dsType: number,
  schema: string,
): Promise<boolean> {
  const sql = checkSchemaSql(dsType, schema)
  if (!sql) return true // unsupported probe → assume present, don't block
  const resp = await executeDatasourceSql(sc, datasourceId, sql)
  return interpretExists(dsType, sql, resp.data)
}

async function ensureSchema(
  sc: StudioConfig,
  datasourceId: number,
  dsType: number,
  schema: string,
  execOptions: Json,
): Promise<void> {
  if (await schemaExists(sc, datasourceId, dsType, schema)) return
  const sql = createSchemaSql(dsType, schema)
  if (!sql) return
  await executeDatasourceSql(sc, datasourceId, sql, execOptions)
}

/** Rewrite the CREATE TABLE target identifier in a source DDL to the sink schema.table. */
function rewriteDdlTarget(ddl: string, sinkSchema: string, sinkTable: string): string {
  const m = ddl.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)/i)
  if (!m) return ddl
  const original = m[1]
  const replacement = original.includes("`")
    ? `\`${sinkSchema}\`.\`${sinkTable}\``
    : original.includes('"')
      ? `"${sinkSchema}"."${sinkTable}"`
      : `${sinkSchema}.${sinkTable}`
  const escaped = original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return ddl.replace(
    new RegExp(`(CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${escaped}`, "i"),
    `$1${replacement}`,
  )
}

/** Create the sink table by mirroring the source table's DDL. No-op if it already exists.
 *  Returns "exists" if the sink table was already present, "created" otherwise.
 *  When partitionColumn is given and the table is created, append PARTITIONED BY (col STRING). */
const LAKEHOUSE_DS_TYPE = 1
const ES_DS_TYPE = 13
// Elasticsearch has no schema/database; Studio uses this placeholder in source namespace/params.
const ES_NAMESPACE_PLACEHOLDER = "--"
const ES_DEFAULT_BATCH_SIZE = 10
// ES sink writes in bulk batches with a document-id rule instead of a SQL write mode.
const ES_SINK_DEFAULT_BATCH_SIZE = 10000
const ES_SINK_DEFAULT_ID_RULE = "NONE"
// Kafka sink: messages are encoded with a codec; topic has no schema (uses "--" placeholder).
const KAFKA_DS_TYPE = 2
const KAFKA_SINK_DEFAULT_CODEC = "json"
// Kafka source: consume by offset mode (with a groupId for group-offsets) and a codec.
const KAFKA_SOURCE_DEFAULT_MODE = "group-offsets"
const KAFKA_SOURCE_MODES = ["group-offsets", "earliest-offset", "latest-offset"] as const
// Offline Kafka reads are bounded; endMode is the task-end strategy (e.g. "period").
const KAFKA_SOURCE_DEFAULT_END_MODE = "period"
// Sinks whose target (ES index / Kafka topic) is managed externally and cannot be
// auto-created from here — setup only reads column metadata for these.
const METADATA_ONLY_SINK_TYPES = new Set([ES_DS_TYPE, KAFKA_DS_TYPE])

async function createSinkTableFromSource(
  sc: StudioConfig,
  source: { id: number; dsType: number; schema: string; table: string },
  sink: { id: number; dsType: number; schema: string; table: string },
  execOptions: Json,
  partitionColumn?: string,
  format?: string,
): Promise<"exists" | "created"> {
  if (await tableExists(sc, sink.id, sink.dsType, sink.schema, sink.table)) return "exists"
  // Only Lakehouse sinks can be auto-created by mirroring the source DDL. Other targets
  // (MySQL, PostgreSQL, …) don't support server-side DDL generation, so instead of hitting
  // an opaque backend error ("... doesn't support generate ddl"), tell the user to create
  // the target table first.
  if (sink.dsType !== LAKEHOUSE_DS_TYPE) {
    handledError(
      "SINK_TABLE_REQUIRED",
      `Sink table ${sink.schema}.${sink.table} does not exist, and non-Lakehouse targets (dsType=${sink.dsType}) cannot be auto-created. ` +
        `Create it in the target datasource first (matching the source columns), then re-run setup.`,
      { format, exitCode: 2 },
    )
  }
  const ddl = await getDatasourceDdl(sc, source, sink)
  if (!ddl) throw new Error(`Could not fetch DDL for source table ${source.schema}.${source.table}`)
  const rewritten = rewriteDdlTarget(ddl, sink.schema, sink.table)
  // Partitioned: strip PRIMARY KEY first (Lakehouse requires the partition column to be a PK
  // subset; the mirrored source PK conflicts with the appended partition column), then append.
  const finalDdl = partitionColumn ? appendPartitionedBy(stripPrimaryKey(rewritten), partitionColumn) : rewritten
  await executeDatasourceSql(sc, sink.id, finalDdl, execOptions)
  return "created"
}

/** Create a Lakehouse sink table for a Kafka source from typed column metadata.
 *  No-op if the table already exists.
 *  `columns` come from getColumnMapMeta's sinkMeta — each has a `name` and a Lakehouse `type`. */
async function createLakehouseSinkFromColumns(
  sc: StudioConfig,
  sink: { id: number; dsType: number; schema: string; table: string },
  columns: ColumnMeta[],
  execOptions: Json,
  partitionColumn?: string,
): Promise<"exists" | "created" | "missing-columns"> {
  if (await tableExists(sc, sink.id, sink.dsType, sink.schema, sink.table)) return "exists"
  const defs = columns
    .filter((c) => c && typeof c === "object" && colName(c) && !(c.partitionColumn === true))
    .map((c) => `\`${colName(c)}\` ${c.type ?? "string"}`)
  if (!defs.length) return "missing-columns"
  let ddl = `CREATE TABLE IF NOT EXISTS \`${sink.schema}\`.\`${sink.table}\` (\n  ${defs.join(",\n  ")}\n)`
  if (partitionColumn) ddl = appendPartitionedBy(ddl, partitionColumn)
  await executeDatasourceSql(sc, sink.id, ddl, execOptions)
  return "created"
}

// ---------------------------------------------------------------------------
// Column mapping / table mapping helpers (ported from task_handlers.py).
// ---------------------------------------------------------------------------
function colName(c: ColumnMeta | string): string | undefined {
  if (typeof c === "string") return c || undefined
  return c.name || c.columnName || c.column
}

/** Normalize submitted mapping into {sinkCol: sourceCol}. Accepts rows [{source,sink}] or a dict. */
function normalizeColumnMapping(value: MappingRow[] | Record<string, string> | undefined): Record<string, string> | undefined {
  if (!value) return undefined
  if (Array.isArray(value)) {
    const mapping: Record<string, string> = {}
    for (const row of value) {
      if (row && row.source && row.sink) mapping[row.sink] = row.source
    }
    return Object.keys(mapping).length ? mapping : undefined
  }
  if (typeof value === "object") {
    const mapping: Record<string, string> = {}
    for (const [k, v] of Object.entries(value)) if (k && v) mapping[k] = v
    return Object.keys(mapping).length ? mapping : undefined
  }
  return undefined
}

/** {sink: source} → rows [{source, sink}] for display. */
function mappingToRows(mapping: Record<string, string> | undefined): MappingRow[] {
  if (!mapping || typeof mapping !== "object") return []
  return Object.entries(mapping).map(([sink, source]) => ({ source, sink }))
}

/** jobs[] → table rows [{source:'ns.table', sink:'ns.table'}]. */
function jobsToTableRows(content: Json): MappingRow[] {
  const rows: MappingRow[] = []
  for (const job of (content.jobs as Json[]) ?? []) {
    if (!job || typeof job !== "object") continue
    const src = (job.source as Json) ?? {}
    const snk = (job.sink as Json) ?? {}
    const s = [src.namespace, src.dataObject].filter(Boolean).join(".")
    const t = [snk.namespace, snk.dataObject].filter(Boolean).join(".")
    if (s) rows.push({ source: s, sink: t })
  }
  return rows
}

function splitQualified(x: string | undefined): [string, string] {
  const v = (x ?? "").trim()
  if (v.includes(".")) {
    const idx = v.indexOf(".")
    return [v.slice(0, idx).trim(), v.slice(idx + 1).trim()]
  }
  return ["", v]
}

/** table rows → jobs[] (empty columns/mapping; the running task creates tables). */
function rebuildJobsFromTableRows(content: Json, rows: MappingRow[]): Json[] {
  const srcConn = (content.sourceConnection as Json) ?? {}
  const dsArr = (srcConn.datasource as Json[]) ?? []
  const srcDsId = (dsArr[0] ?? {}).datasourceId
  const jobs: Json[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const [sNs, sTbl] = splitQualified(row.source)
    if (!sTbl) continue
    const [tNs, tTbl] = splitQualified(row.sink)
    jobs.push({
      source: { dataObject: sTbl, namespace: sNs, columns: [], datasourceId: srcDsId },
      sink: { dataObject: tTbl || sTbl, namespace: tNs || sNs, columns: [] },
      columnMapping: {},
    })
  }
  return jobs
}

function toInt(v: unknown): number | undefined {
  if (v === undefined || v === null || String(v).trim() === "") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : undefined
}

/** Wrap sink partition expressions to the Studio shape: ["dt=${bizdate}"] -> [["dt=${bizdate}"]]. */
function wrapPartitions(partitions: unknown[]): unknown[] {
  if (partitions.length && typeof partitions[0] === "string") return [partitions]
  return partitions
}

// ---------------------------------------------------------------------------
// Partition support (single-table sink). Two mutually exclusive modes:
//   static  : --partitions 'dt=${bizdate}'    → whole batch written to one partition value
//   dynamic : --dynamic-partition 'dt:src_col' → each row routed by a source column's value
// Both require --partitioned (the user explicitly declaring the sink is a partition table).
// Partition column type is always STRING (matches Studio content + create-table DDL).
// ---------------------------------------------------------------------------
const DEFAULT_PARTITION_COLUMN = "dt"

/** Parse the partition column name from a static expr 'dt=${bizdate}' (first expr's left side). */
export function staticPartitionColumn(exprs: string[]): string | undefined {
  const first = exprs[0]
  if (!first) return undefined
  const eq = first.indexOf("=")
  const name = (eq >= 0 ? first.slice(0, eq) : first).trim()
  return name || undefined
}

/** Parse --dynamic-partition 'col:src_col' or 'src_col' → {column, sourceColumn}. Column defaults to dt. */
export function parseDynamicPartition(raw: string): { column: string; sourceColumn: string } {
  const colon = raw.indexOf(":")
  if (colon >= 0) {
    const column = raw.slice(0, colon).trim() || DEFAULT_PARTITION_COLUMN
    const sourceColumn = raw.slice(colon + 1).trim()
    return { column, sourceColumn }
  }
  return { column: DEFAULT_PARTITION_COLUMN, sourceColumn: raw.trim() }
}

/** Append PARTITIONED BY (col STRING) to a mirrored CREATE TABLE DDL (write-form-two, no column-list edit). */
export function appendPartitionedBy(ddl: string, partitionColumn: string): string {
  return `${ddl.trimEnd().replace(/;\s*$/, "")}\nPARTITIONED BY (${partitionColumn} STRING)`
}

/** Strip PRIMARY KEY from a CREATE TABLE DDL. Lakehouse requires the partition column to be a
 *  subset of the PK; the mirrored source PK conflicts with the appended partition column, so drop it.
 *  Handles: ', PRIMARY KEY (...)' clause, leading 'PRIMARY KEY (...),' clause, and inline 'col TYPE PRIMARY KEY'. */
export function stripPrimaryKey(ddl: string): string {
  return ddl
    .replace(/,\s*PRIMARY\s+KEY\s*\([^)]*\)/gi, "")
    .replace(/PRIMARY\s+KEY\s*\([^)]*\)\s*,/gi, "")
    .replace(/\s+PRIMARY\s+KEY\b/gi, "")
}

/** A dynamic-partition sink column: partitionColumn:true, string type, NO inputType. */
function dynamicPartitionSinkColumn(column: string): ColumnMeta {
  return {
    name: column,
    physicalType: null,
    type: "string",
    comment: "",
    nullable: false,
    supportAsSplitKey: false,
    properties: null,
    sorted: false,
    primary: false,
    cluster: false,
    partitionColumn: true,
  }
}

// ---------------------------------------------------------------------------
// Content generators (ported from datasource_utils.py).
// ---------------------------------------------------------------------------
function generatePipelineContent(opts: {
  pipelineType: number
  source: { id: number; name: string; dsType: number }
  sink: { id: number; name: string; dsType: number; schema: string }
  jobsSpec: [string, string][] // [sourceNamespace, table]
  dbNamespaces?: string[]
}): Json {
  const { pipelineType, source, sink, jobsSpec, dbNamespaces } = opts
  const content: Json = {
    templateKey: 1,
    userParams: {},
    pipelineType,
    heterogeneous: false,
    sourceConnection: {
      datasource: [{ datasourceId: source.id, datasourceName: source.name, type: source.dsType }],
      params: { readMode: OFFLINE_READ_MODE, dsType: source.dsType, operatorType: "source", heterogeneous: false },
    },
    sinkConnection: {
      datasourceId: sink.id,
      datasourceName: sink.name,
      type: sink.dsType,
      syncMode: 1,
      params: { dsType: sink.dsType, operatorType: "sink" },
    },
    setting: {
      groupingStrategy: { strategy: "SIZE", batchSize: 4, connections: 4, parallelism: 4 },
      pkWriteMode: "OVERWRITE",
      nonPkWriteMode: "OVERWRITE",
    },
    sourceEventTypes: ["c", "u", "d"],
    dataFilterSwitch: false,
    syncAllAtFirst: true,
    jobs: [],
  }
  if (pipelineType === 3) {
    content.dynamicFlag = true
    content.nameRule = {
      schema: { mode: "3", rule: "{SOURCE_DATABASE}" },
      table: { mode: "2", rule: "{SOURCE_DATABASE}_{SOURCE_TABLE}" },
    }
    if (dbNamespaces && dbNamespaces.length) {
      content.dbMirror = { dbs: dbNamespaces.map((ns) => ({ namespace: ns, datasourceId: source.id })) }
    }
  } else {
    content.nameRule = { schema: { mode: "2" }, table: { mode: "1" } }
  }
  const jobs = content.jobs as Json[]
  for (const [ns, tbl] of jobsSpec) {
    jobs.push({
      source: { dataObject: tbl, namespace: ns, columns: [], datasourceId: source.id },
      sink: { dataObject: tbl, namespace: sink.schema, columns: [] },
      columnMapping: {},
    })
  }
  return content
}

export function generateSingleContent(opts: {
  source: { id: number; name: string; dsType: number; schema: string; table: string }
  sink: { id: number; name: string; dsType: number; schema: string; table: string }
  sourceColumns: ColumnMeta[]
  sinkColumns: ColumnMeta[]
  writeMode?: string
  outputMode?: string
  partitions?: string[]
  sourcePartitions?: string[]
  dynamicPartition?: { column: string; sourceColumn: string }
  esFilter?: string
  esBatchSize?: number
  esSinkBatchSize?: number
  esSinkIdRule?: string
  kafkaSourceMode?: string
  kafkaSourceGroupId?: string
  kafkaSourceEndMode?: string
}): Json {
  const { source, sink } = opts
  const isEsSource = source.dsType === ES_DS_TYPE
  const isKafkaSource = source.dsType === KAFKA_DS_TYPE
  const isEsSink = sink.dsType === ES_DS_TYPE
  const isKafkaSink = sink.dsType === KAFKA_DS_TYPE
  const writeMode = opts.writeMode || "OVERWRITE"
  const outputMode = opts.outputMode || opts.writeMode || "OVERWRITE"

  // Phase A — dirty-table idempotent cleanup. The sink may be an EXISTING table whose metadata
  // still carries a previous run's artifacts. Drop old partition columns; restore inputType copies.
  const stripInputType = (c: ColumnMeta): ColumnMeta => {
    if (!c || typeof c !== "object" || !c.inputType) return c
    const { inputType, ...rest } = c
    return rest
  }
  const sinkColumns = opts.sinkColumns
    .filter((c) => !(c && typeof c === "object" && c.partitionColumn === true))
    .map(stripInputType)
  const seen = new Set<string>()
  const sourceColumns = opts.sourceColumns
    .map(stripInputType)
    .filter((c) => {
      const n = colName(c)
      if (!n || seen.has(n)) return false
      seen.add(n)
      return true
    })

  // Phase B — columnMapping by NAME (prefer same-name pairing, positional fallback). {sink: source}
  const srcNames = new Set(sourceColumns.map((c) => colName(c)).filter(Boolean))
  const columnMapping: Record<string, string> = {}
  sinkColumns.forEach((sinkCol, i) => {
    const n = colName(sinkCol)
    if (!n) return
    if (srcNames.has(n)) columnMapping[n] = n
    else if (i < sourceColumns.length) {
      const s = colName(sourceColumns[i])
      if (s) columnMapping[n] = s
    }
  })

  // Phase C — dynamic partition "B semantics": preserve the original time column, replace the
  // sink column mapped from it IN-PLACE with the dt partition column, and append a duplicate copy
  // (inputType:default) on both sides so the raw value is still ingested. No sink.params.partitions.
  const finalSourceCols = [...sourceColumns]
  const finalSinkCols = [...sinkColumns]
  const dp = opts.dynamicPartition
  if (dp) {
    const srcMeta = sourceColumns.find((c) => colName(c) === dp.sourceColumn)
    if (!srcMeta) return { code: "400", message: `Dynamic-partition source column '${dp.sourceColumn}' not found in source table ${source.schema}.${source.table}. Confirm the correct source column and pass --dynamic-partition '${dp.column}:<source_col>'.` }
    const targetSinkName = Object.keys(columnMapping).find((sk) => columnMapping[sk] === dp.sourceColumn)
    const sinkIdx = finalSinkCols.findIndex((c) => colName(c) === targetSinkName)
    finalSourceCols.push({ ...srcMeta, inputType: "default" })
    if (sinkIdx >= 0) {
      const origSink = finalSinkCols[sinkIdx]
      const origSinkName = colName(origSink)
      finalSinkCols[sinkIdx] = dynamicPartitionSinkColumn(dp.column)
      finalSinkCols.push({ ...origSink, inputType: "default" })
      columnMapping[dp.column] = dp.sourceColumn
      if (origSinkName) columnMapping[origSinkName] = dp.sourceColumn
    } else {
      finalSinkCols.push(dynamicPartitionSinkColumn(dp.column))
      columnMapping[dp.column] = dp.sourceColumn
    }
  }
  // Source-side partitions: read only the given partition(s) from a partitioned source
  // (e.g. Lakehouse). Written to source.params.partitions as [["col=value", ...]]. The
  // partition columns are also flagged partitionColumn=true (the source metadata usually
  // already marks them; this is a fallback so the flag is present when it isn't).
  const sourcePartitions = opts.sourcePartitions ?? []
  if (sourcePartitions.length) {
    const partCols = new Set(sourcePartitions.map((e) => staticPartitionColumn([e])).filter(Boolean) as string[])
    for (const col of finalSourceCols) {
      if (col && typeof col === "object" && partCols.has(colName(col) ?? "")) col.partitionColumn = true
    }
  }
  // Elasticsearch and Kafka have no schema: namespace/database use the "--" placeholder.
  const schemaless = isEsSource || isKafkaSource
  const sourceNamespace = schemaless ? ES_NAMESPACE_PLACEHOLDER : source.schema
  const sourceDatabase = schemaless ? ES_NAMESPACE_PLACEHOLDER : source.schema
  let sourceParams: Json
  if (isKafkaSource) {
    // Kafka source consumes by offset mode; group-offsets also carries a consumer groupId.
    const mode = opts.kafkaSourceMode ?? KAFKA_SOURCE_DEFAULT_MODE
    // groupId is the Kafka consumer group; required for every offset mode.
    sourceParams = {
      dsType: source.dsType,
      mode,
      codec: KAFKA_SINK_DEFAULT_CODEC,
      ...(opts.kafkaSourceGroupId ? { groupId: opts.kafkaSourceGroupId } : {}),
      operatorType: "source",
      table: source.table,
      database: sourceDatabase,
      endMode: opts.kafkaSourceEndMode ?? KAFKA_SOURCE_DEFAULT_END_MODE,
    }
  } else {
    sourceParams = { dsType: source.dsType, operatorType: "source", table: source.table, database: sourceDatabase }
    if (isEsSource) {
      sourceParams.filter = opts.esFilter ?? ""
      sourceParams.batchSize = opts.esBatchSize ?? ES_DEFAULT_BATCH_SIZE
    }
    if (sourcePartitions.length) sourceParams.partitions = wrapPartitions(sourcePartitions)
  }

  // Sink shape varies by target type:
  //  - Elasticsearch: no namespace/database; bulk batchSize + idGenerateRule.
  //  - Kafka: namespace/database "--" placeholder; message codec.
  //  - relational/Lakehouse: schema-backed with writeMode/outputMode (+ optional partitions).
  let sinkObj: Json
  if (isEsSink) {
    sinkObj = {
      dataObject: sink.table,
      params: {
        dsType: sink.dsType,
        batchSize: opts.esSinkBatchSize ?? ES_SINK_DEFAULT_BATCH_SIZE,
        idGenerateRule: opts.esSinkIdRule ?? ES_SINK_DEFAULT_ID_RULE,
        operatorType: "sink",
        table: sink.table,
        is_partition: false,
      },
      columns: finalSinkCols,
    }
  } else if (isKafkaSink) {
    sinkObj = {
      dataObject: sink.table,
      namespace: ES_NAMESPACE_PLACEHOLDER,
      params: {
        dsType: sink.dsType,
        codec: KAFKA_SINK_DEFAULT_CODEC,
        operatorType: "sink",
        table: sink.table,
        database: ES_NAMESPACE_PLACEHOLDER,
        is_partition: false,
      },
      columns: finalSinkCols,
    }
  } else {
    sinkObj = {
      dataObject: sink.table,
      namespace: sink.schema,
      params: {
        dsType: sink.dsType,
        operatorType: "sink",
        table: sink.table,
        database: sink.schema,
        is_partition: false,
        writeMode,
        outputMode,
        ...(opts.partitions && opts.partitions.length ? { partitions: wrapPartitions(opts.partitions) } : {}),
      },
      columns: finalSinkCols,
    }
  }

  return {
    templateKey: 1,
    userParams: {},
    sourceConnection: { datasourceId: source.id, datasourceName: source.name, type: source.dsType },
    sinkConnection: { datasourceId: sink.id, datasourceName: sink.name, type: sink.dsType },
    jobs: [
      {
        source: {
          dataObject: source.table,
          namespace: sourceNamespace,
          params: sourceParams,
          columns: finalSourceCols,
        },
        sink: sinkObj,
        setting: { parallelism: 1, errorLimit: { maxCount: -1, collectDirtyData: true, record: -1 } },
        columnMapping,
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// Load existing integration content (probe content/dataFileContent/fileContent).
// ---------------------------------------------------------------------------
function coerceContent(obj: unknown): Json | null {
  let data = obj
  if (typeof data === "string") {
    const s = data.trim()
    if (!s) return null
    try {
      data = JSON.parse(s)
    } catch {
      return null
    }
  }
  if (data && typeof data === "object" && (data as Json).jobs) return data as Json
  return null
}

async function loadIntegrationContent(sc: StudioConfig, taskId: number): Promise<Json | null> {
  const probe = (data: Json | undefined): Json | null => {
    if (!data) return null
    for (const key of ["content", "dataFileContent", "fileContent"]) {
      const r = coerceContent(data[key])
      if (r) return r
    }
    return coerceContent(data)
  }
  const detail = await getTaskDetail(sc, taskId)
  const detailData = (detail.data && typeof detail.data === "object" ? detail.data : {}) as Json
  const fromDetail = probe(detailData)
  if (fromDetail) return fromDetail
  try {
    const cfg = await getTaskConfigDetail(sc, {
      projectId: sc.projectId,
      workspaceId: sc.workspaceId,
      dataFileId: taskId,
    })
    return probe((cfg.data && typeof cfg.data === "object" ? cfg.data : {}) as Json)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Save helpers
// ---------------------------------------------------------------------------
async function saveContent(sc: StudioConfig, taskId: number, content: Json, paramValueList: unknown[] = [], adhocConfigs?: string): Promise<void> {
  await saveTaskContent(sc, {
    dataFileId: taskId,
    dataFileContent: content,
    projectId: sc.projectId,
    updateBy: String(sc.userId),
    instanceName: sc.instanceName,
    replaceEscapedChars: false,
    paramValueList,
    ...(adhocConfigs !== undefined && { adhocConfigs }),
  })
}

function isIntegrationVc(v: { type?: string }): boolean {
  return String(v.type ?? "").toUpperCase() === "INTEGRATION"
}

// Integration tasks execute on a sync-type (INTEGRATION) VCluster. A GENERAL/ANALYTICS
// VC cannot run sync jobs, so binding one would only surface as a run-time failure later.
// When vcName is given, validate its type; when omitted, auto-pick the workspace's sole
// INTEGRATION VC (mirroring Studio, which binds an execution VC on save). Returns the
// adhocConfigs JSON string to persist alongside the pipeline content.
async function resolveSyncVcAdhocConfigs(
  sc: StudioConfig,
  vcName: string | undefined,
  sinkSchema: string,
  format: string | undefined,
): Promise<string> {
  const list = await listVclusters(sc).catch(() => [])
  const integrationVcs = list.filter(isIntegrationVc)

  let resolvedName = vcName
  let adhocVcId: string | undefined

  if (vcName) {
    const match = list.find((v) => v.name === vcName || v.id === vcName)
    if (match && !isIntegrationVc(match)) {
      const hint = integrationVcs.length
        ? `Available INTEGRATION VClusters: ${integrationVcs.map((v) => v.name).filter(Boolean).join(", ")}.`
        : "No INTEGRATION VCluster found in this workspace — create one or check permissions."
      handledError(
        "INVALID_VCLUSTER",
        `VCluster '${vcName}' is type ${match.type}, but offline sync tasks require an INTEGRATION (sync-type) VCluster. ${hint}`,
        { format, exitCode: 2 },
      )
    }
    adhocVcId = match?.id ?? (await resolveVclusterId(sc, vcName).catch(() => undefined))
  } else {
    // No VC given: auto-pick the workspace's INTEGRATION VC.
    if (integrationVcs.length === 0) {
      handledError(
        "SYNC_VC_REQUIRED",
        "Offline sync tasks require an INTEGRATION (sync-type) VCluster, but none was found in this workspace. Create one in Studio, or pass --vc <SYNC_VC>.",
        { format, exitCode: 2 },
      )
    }
    if (integrationVcs.length > 1) {
      handledError(
        "SYNC_VC_AMBIGUOUS",
        `Multiple INTEGRATION VClusters found: ${integrationVcs.map((v) => v.name).filter(Boolean).join(", ")}. Pass --vc <SYNC_VC> to choose one.`,
        { format, exitCode: 2 },
      )
    }
    resolvedName = integrationVcs[0]!.name
    adhocVcId = integrationVcs[0]!.id
  }

  return JSON.stringify({
    multiDataSource: [],
    schema: sinkSchema,
    adhocVcCode: resolvedName,
    ...(adhocVcId != null && { adhocVcId: String(adhocVcId) }),
  })
}

// Resolve the effective sync-VC name from --vc, falling back to the session
// --vcluster. A literal "default"/"DEFAULT" is the connection default, not a real
// sync VC, so it is treated as "not provided" (lets the INTEGRATION auto-pick run).
function effectiveVcName(argv: Record<string, unknown>, conn: { vcluster?: string }): string | undefined {
  const vcArg = (argv.vc as string | undefined) ?? conn.vcluster
  return vcArg && vcArg.toLowerCase() !== "default" ? vcArg : undefined
}

// Read the adhocConfigs JSON string already persisted on a task, if any, so an edit
// that doesn't touch the VC preserves it instead of letting the backend clear it.
async function existingAdhocConfigs(sc: StudioConfig, taskId: number): Promise<string | undefined> {
  try {
    const detail = await getTaskDetail(sc, taskId)
    const data = (detail.data && typeof detail.data === "object" ? detail.data : {}) as Json
    const raw = data.adhocConfigs
    return typeof raw === "string" && raw.trim() ? raw : undefined
  } catch {
    return undefined
  }
}

// Compute the adhocConfigs to persist on an edit save. When --vc is passed, resolve and
// validate it as an INTEGRATION VC; otherwise preserve whatever the task already has so
// the sync VC isn't dropped by a save that only touched mappings/params.
async function editAdhocConfigs(
  sc: StudioConfig,
  argv: Record<string, unknown>,
  conn: { vcluster?: string },
  taskId: number,
  content: Json,
  format: string | undefined,
): Promise<string | undefined> {
  const vcName = argv.vc !== undefined ? effectiveVcName(argv, conn) : undefined
  if (vcName) {
    const sinkSchema =
      (((content.jobs as Json[] | undefined)?.[0]?.sink as Json | undefined)?.namespace as string | undefined) ?? "public"
    return resolveSyncVcAdhocConfigs(sc, vcName, sinkSchema, format)
  }
  return existingAdhocConfigs(sc, taskId)
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------
export function registerTaskIntegrationCommands(taskYargs: Argv<GlobalArgs>): Argv<GlobalArgs> {
  return taskYargs.command("integration", "Configure data integration (offline sync) task content across Lakehouse, relational (MySQL/PostgreSQL/…), Elasticsearch, and Kafka datasources", (yargs) => {
    yargs
      // Treat -vc as the vc option; splitting it into -v/-c prints the version
      // and exits successfully without saving either datasource connection.
      .parserConfiguration({ "short-option-groups": false })
      // ── setup ─────────────────────────────────────────────────────────
      .command(
        "setup <task>",
        "Configure an integration sync task's content (single-table / multi-table / whole-db). " +
          "Single-table supports Lakehouse, relational (MySQL/PostgreSQL/…), Elasticsearch (--source-filter/--source-batch-size as source; --sink-batch-size/--sink-id-rule as sink), and Kafka (--source-mode/--source-group-id/--source-end-mode as source; codec-json as sink). " +
          "For single-table sync, missing Lakehouse sink tables are created from server-generated DDL for Elasticsearch sources, column metadata for Kafka sources, or mirrored DDL for other sources. " +
          "Relational tables, Elasticsearch indexes, and Kafka topics must be created before setup. " +
          "Create the task first with: cz-cli task create <name> --type INTEGRATION (single) or --type MULTI_DI (multi/whole_db).",
        (y) =>
          y
            .positional("task", { type: "string", demandOption: true, describe: "Task name or ID" })
            .option("sync-type", {
              type: "string",
              choices: ["single", "multi", "whole_db"],
              default: "single",
              describe: "single: one table (creates sink table + field mapping); multi: many tables; whole_db: whole database (no table creation)",
            })
            .option("vc", {
              type: "string",
              describe: "[multi/whole_db] Sync VCluster name (INTEGRATION type) to bind to the task. Falls back to the session --vcluster. Required for the task to run.",
            })
            .option("source-datasource", { type: "string", demandOption: true, describe: "Source datasource name or ID" })
            .option("source-type", { type: "string", describe: "Source datasource type (e.g. lakehouse, mysql, postgresql, elasticsearch) to disambiguate same-named datasources" })
            .option("source-schema", { type: "string", describe: "Source schema/database. Required for relational sources; ignored for Elasticsearch (no schema)." })
            .option("source-table", { type: "string", describe: "[single] Source table name (Elasticsearch index name)" })
            .option("source-filter", { type: "string", describe: "[single][Elasticsearch] Query filter applied when reading the ES index (default: none)" })
            .option("source-batch-size", { type: "number", describe: "[single][Elasticsearch] Scroll batch size when reading the ES index (default: 10)" })
            .option("source-mode", { type: "string", choices: ["group-offsets", "earliest-offset", "latest-offset"], describe: "[single][Kafka] Offset consume mode (default: group-offsets)" })
            .option("source-group-id", { type: "string", describe: "[single][Kafka] Consumer group id (required for a Kafka source, all offset modes)" })
            .option("source-end-mode", { type: "string", describe: "[single][Kafka] Task-end strategy for the bounded offline read (default: period)" })
            .option("source-tables", { type: "string", describe: "[multi] Comma-separated source table names within --source-schema" })
            .option("source-dbs", { type: "string", describe: "[whole_db] Comma-separated source schemas/databases to mirror" })
            .option("sink-datasource", { type: "string", demandOption: true, describe: "Sink datasource name or ID" })
            .option("sink-type", { type: "string", describe: "Sink datasource type (e.g. lakehouse, mysql, postgresql, elasticsearch) to disambiguate same-named datasources" })
            .option("sink-schema", { type: "string", default: "public", describe: "Sink schema (default: public). Ignored for Elasticsearch sinks." })
            .option("sink-table", { type: "string", describe: "[single] Sink table name / Elasticsearch index name (default: source table name)" })
            .option("write-mode", { type: "string", choices: ["OVERWRITE", "APPEND", "UPSERT"], default: "OVERWRITE", describe: "[single] Sink write mode (default: OVERWRITE). Ignored for Elasticsearch sinks." })
            .option("sink-batch-size", { type: "number", describe: "[single][Elasticsearch sink] Bulk write batch size (default: 10000)" })
            .option("sink-id-rule", { type: "string", describe: "[single][Elasticsearch sink] Document id generation rule (default: NONE)" })
            .option("partitions", { type: "string", describe: "[single] Comma-separated sink partition expressions, e.g. 'dt=${bizdate}'. When using scheduling date/time params, look up the correct Studio param syntax first (cz-cli task save-content --help)." })
            .option("source-partitions", { type: "string", describe: "[single] Read only these partitions from a partitioned SOURCE (e.g. Lakehouse). Comma-separated 'col=value', e.g. 'dt=${bizdate}' or 'dt=2026-08-04'. Values may use Studio scheduling params (declare them via --param-value-list). Look up the correct param syntax first (cz-cli task save-content --help) — do NOT invent formats." })
            .option("partitioned", { type: "boolean", describe: "[single] Declare the sink is a partition table. Required to auto-create a PARTITIONED BY sink table. Pair with --partitions (static) or --dynamic-partition." })
            .option("dynamic-partition", { type: "string", describe: "[single] Dynamic partition routing: 'col:source_col' (col defaults to dt). Each row is routed to a partition by the source column's value. Mutually exclusive with --partitions." })
            .option("param-value-list", { type: "string", describe: "Scheduling parameter declarations as JSON, e.g. '[{\"paramKey\":\"bizdate\",\"paramValue\":\"$[yyyyMMdd-1]\"}]' (needed by partition/where expressions). Look up the correct Studio scheduling-param syntax first (cz-cli task save-content --help) — do NOT invent formats." }),
        async (argv) => {
          const format = argv.format
          try {
            const sc = await ctx(argv)
            const conn = resolveConnectionConfig(argv as Record<string, unknown>)
            const execOptions: Json = {}
            if (conn.vcluster) execOptions.vclusterName = conn.vcluster

            const fileId = await resolveTaskId(sc, argv.task as string, format)
            const syncType = String(argv["sync-type"])

            const sourceTypeArg = argv["source-type"] as string | undefined
            const sinkTypeArg = argv["sink-type"] as string | undefined
            const sourceType = sourceTypeArg ? parseDsType(sourceTypeArg) : undefined
            const sinkType = sinkTypeArg ? parseDsType(sinkTypeArg) : undefined
            if (sourceTypeArg && sourceType === undefined) {
              error("INVALID_ARGUMENTS", `Unknown --source-type '${sourceTypeArg}'.`, { format, exitCode: 2 }); return
            }
            if (sinkTypeArg && sinkType === undefined) {
              error("INVALID_ARGUMENTS", `Unknown --sink-type '${sinkTypeArg}'.`, { format, exitCode: 2 }); return
            }
            const sourceDs = await resolveDatasource(sc, String(argv["source-datasource"]), sourceType)
            const sinkDs = await resolveDatasource(sc, String(argv["sink-datasource"]), sinkType)
            if (sourceDs.dsType === undefined || sinkDs.dsType === undefined) {
              error("INVALID_DATASOURCE", "Could not resolve datasource type. Verify the datasource names/IDs.", { format })
              return
            }
            const isEsSource = sourceDs.dsType === ES_DS_TYPE
            const isKafkaSource = sourceDs.dsType === KAFKA_DS_TYPE
            const schemalessSource = isEsSource || isKafkaSource
            const isKafkaSink = sinkDs.dsType === KAFKA_DS_TYPE
            const isMetadataOnlySink = sinkDs.dsType !== undefined && METADATA_ONLY_SINK_TYPES.has(sinkDs.dsType)
            const sourceSchemaArg = argv["source-schema"] as string | undefined
            if (!schemalessSource && !sourceSchemaArg) {
              error("INVALID_ARGUMENTS", "--source-schema is required for this source type.", { format, exitCode: 2 }); return
            }
            // Elasticsearch/Kafka have no schema; force the "--" placeholder regardless of input.
            const sourceSchema = schemalessSource ? ES_NAMESPACE_PLACEHOLDER : String(sourceSchemaArg)
            // A Kafka source always needs a consumer group id, regardless of offset mode.
            const kafkaSourceMode = (argv["source-mode"] as string | undefined) ?? (isKafkaSource ? KAFKA_SOURCE_DEFAULT_MODE : undefined)
            const kafkaSourceGroupId = argv["source-group-id"] as string | undefined
            if (isKafkaSource && !kafkaSourceGroupId) {
              error("INVALID_ARGUMENTS", "--source-group-id is required for a Kafka source (the consumer group id). Pass --source-group-id <group>.", { format, exitCode: 2 }); return
            }
            const sinkSchema = String(argv["sink-schema"])

            // ── multi-table / whole-db: build pipeline content, no table creation ──
            if (syncType === "multi" || syncType === "whole_db") {
              const pipelineType = syncType === "multi" ? 1 : 3
              const sourceTable = argv["source-table"] as string | undefined
              const tables =
                splitCsv(argv["source-tables"] as string | undefined).length > 0
                  ? splitCsv(argv["source-tables"] as string | undefined)
                  : sourceTable
                    ? [sourceTable]
                    : []
              const jobsSpec: [string, string][] = tables.map((t) => [sourceSchema, t])
              const dbNamespaces =
                splitCsv(argv["source-dbs"] as string | undefined).length > 0
                  ? splitCsv(argv["source-dbs"] as string | undefined)
                  : [sourceSchema]
              const content = generatePipelineContent({
                pipelineType,
                source: { id: sourceDs.id, name: sourceDs.name, dsType: sourceDs.dsType },
                sink: { id: sinkDs.id, name: sinkDs.name, dsType: sinkDs.dsType, schema: sinkSchema },
                jobsSpec,
                dbNamespaces,
              })
              const vcName = effectiveVcName(argv as Record<string, unknown>, conn)
              const adhocConfigs = await resolveSyncVcAdhocConfigs(sc, vcName, sinkSchema, format)
              const boundVc = (JSON.parse(adhocConfigs) as { adhocVcCode?: string }).adhocVcCode
              await saveContent(sc, fileId, content, [], adhocConfigs)
              logOperation("integration setup", { ok: true })
              const kind = pipelineType === 1 ? "multi-table" : "whole-db"
              success(
                { task_id: fileId, sync_type: syncType, tables, ...(boundVc ? { vc: boundVc } : {}), studio_url: studioUrl(sc, fileId) },
                {
                  format,
                  aiMessage: `已创建${kind === "multi-table" ? "多表" : "整库"}同步任务（${jobsSpec.length} 张表）。已绑定同步 VCluster：${boundVc}。`,
                },
              )
              return
            }

            // ── single-table: create sink table + generate field mapping ──
            const sourceTable = argv["source-table"] as string | undefined
            if (!sourceTable) {
              error("INVALID_ARGUMENTS", "--source-table is required for single-table sync.", { format, exitCode: 2 })
              return
            }
            const sinkTable = (argv["sink-table"] as string | undefined) || sourceTable

            // Partition declaration. Original behavior (no --partitioned / --dynamic-partition) is unchanged:
            // a plain mirror table is created and --partitions only fills sink.params.partitions.
            const dynamicPartitionArg = argv["dynamic-partition"] as string | undefined
            const partitionExprs = splitCsv(argv["partitions"] as string | undefined)
            const sourcePartitionExprs = splitCsv(argv["source-partitions"] as string | undefined)
            const partitioned = Boolean(argv.partitioned) || dynamicPartitionArg !== undefined
            if (dynamicPartitionArg !== undefined && partitionExprs.length) {
              error("INVALID_ARGUMENTS", "--partitions and --dynamic-partition are mutually exclusive. Use --partitions for a fixed partition value, --dynamic-partition for per-row routing.", { format, exitCode: 2 })
              return
            }
            const dynamicPartition = dynamicPartitionArg !== undefined ? parseDynamicPartition(dynamicPartitionArg) : undefined
            if (partitioned && !dynamicPartition && !partitionExprs.length) {
              error("INVALID_ARGUMENTS", "--partitioned requires a partition spec: pass --partitions 'dt=${bizdate}' (static) or --dynamic-partition 'dt:source_col' (dynamic).", { format, exitCode: 2 })
              return
            }
            const partitionColumn = partitioned
              ? (dynamicPartition?.column ?? staticPartitionColumn(partitionExprs) ?? DEFAULT_PARTITION_COLUMN)
              : undefined

            await ensureSchema(sc, sinkDs.id, sinkDs.dsType, sinkSchema, execOptions)

            let meta: { source: ColumnMeta[]; sink: ColumnMeta[] }
            if (isMetadataOnlySink) {
              // ES index / Kafka topic are managed externally and can't be created from here.
              // Only fetch column metadata; do NOT attempt to build the target.
              meta = await getColumnMapMeta(
                sc,
                { dsType: sourceDs.dsType, id: sourceDs.id, schema: sourceSchema, table: sourceTable },
                { dsType: sinkDs.dsType, id: sinkDs.id, schema: sinkSchema, table: sinkTable },
              )
              if (!meta.sink.length) {
                const { code, hint } = isKafkaSink
                  ? { code: "SINK_TOPIC_REQUIRED", hint: `Kafka topic '${sinkTable}' was not found (no column metadata). Create the topic first, then re-run setup.` }
                  : { code: "SINK_INDEX_REQUIRED", hint: `Elasticsearch index '${sinkTable}' was not found (no column metadata). Create the ES index with its mapping first, then re-run setup.` }
                error(code, hint, { format, exitCode: 2 })
                return
              }
            } else if (isEsSource) {
              // getDdl converts ES metadata to Lakehouse types on the server. Paired
              // metadata reads the sink table, so create it before requesting mapping.
              await createSinkTableFromSource(
                sc,
                { id: sourceDs.id, dsType: sourceDs.dsType, schema: sourceSchema, table: sourceTable },
                { id: sinkDs.id, dsType: sinkDs.dsType, schema: sinkSchema, table: sinkTable },
                execOptions,
                partitionColumn,
                format,
              )
              meta = await getColumnMapMeta(
                sc,
                { dsType: sourceDs.dsType, id: sourceDs.id, schema: sourceSchema, table: sourceTable },
                { dsType: sinkDs.dsType, id: sinkDs.id, schema: sinkSchema, table: sinkTable },
              )
            } else if (schemalessSource) {
              // Kafka sources can't produce a mirrorable DDL. Fetch column
              // metadata first (it returns the typed Lakehouse sink columns), then build the
              // Lakehouse sink table from those columns.
              meta = await getColumnMapMeta(
                sc,
                { dsType: sourceDs.dsType, id: sourceDs.id, schema: sourceSchema, table: sourceTable },
                { dsType: sinkDs.dsType, id: sinkDs.id, schema: sinkSchema, table: sinkTable },
              )
              const result = await createLakehouseSinkFromColumns(
                sc,
                { id: sinkDs.id, dsType: sinkDs.dsType, schema: sinkSchema, table: sinkTable },
                meta.sink,
                execOptions,
                partitionColumn,
              )
              if (result === "missing-columns") {
                error(
                  "SINK_TABLE_REQUIRED",
                  `Sink table ${sinkSchema}.${sinkTable} does not exist and no column metadata was returned for the ${isKafkaSource ? "Kafka" : "Elasticsearch"} source, so it cannot be auto-created. Create the Lakehouse table first, then re-run setup.`,
                  { format, exitCode: 2 },
                )
                return
              }
            } else {
              // Relational/Lakehouse source: mirror the source table's DDL onto the sink.
              await createSinkTableFromSource(
                sc,
                { id: sourceDs.id, dsType: sourceDs.dsType, schema: sourceSchema, table: sourceTable },
                { id: sinkDs.id, dsType: sinkDs.dsType, schema: sinkSchema, table: sinkTable },
                execOptions,
                partitionColumn,
                format,
              )
              meta = await getColumnMapMeta(
                sc,
                { dsType: sourceDs.dsType, id: sourceDs.id, schema: sourceSchema, table: sourceTable },
                { dsType: sinkDs.dsType, id: sinkDs.id, schema: sinkSchema, table: sinkTable },
              )
            }
            // Dynamic partition: the routing source column must exist; otherwise ask the user to confirm it.
            if (dynamicPartition && !meta.source.some((c) => colName(c) === dynamicPartition.sourceColumn)) {
              error(
                "INVALID_ARGUMENTS",
                `Dynamic-partition source column '${dynamicPartition.sourceColumn}' not found in source table ${sourceSchema}.${sourceTable}. Confirm the correct source column and pass --dynamic-partition '${dynamicPartition.column}:<source_col>'.`,
                { format, exitCode: 2 },
              )
              return
            }
            const content = generateSingleContent({
              source: { id: sourceDs.id, name: sourceDs.name, dsType: sourceDs.dsType, schema: sourceSchema, table: sourceTable },
              sink: { id: sinkDs.id, name: sinkDs.name, dsType: sinkDs.dsType, schema: sinkSchema, table: sinkTable },
              sourceColumns: meta.source,
              sinkColumns: meta.sink,
              writeMode: argv["write-mode"] as string | undefined,
              partitions: partitionExprs,
              sourcePartitions: sourcePartitionExprs,
              dynamicPartition,
              esFilter: argv["source-filter"] as string | undefined,
              esBatchSize: argv["source-batch-size"] as number | undefined,
              esSinkBatchSize: argv["sink-batch-size"] as number | undefined,
              esSinkIdRule: argv["sink-id-rule"] as string | undefined,
              kafkaSourceMode,
              kafkaSourceGroupId,
              kafkaSourceEndMode: argv["source-end-mode"] as string | undefined,
            })
            const paramValueList = parseJsonArg<unknown[]>(argv["param-value-list"] as string | undefined, "param-value-list", format) ?? []
            const singleVcName = effectiveVcName(argv as Record<string, unknown>, conn)
            const singleAdhocConfigs = await resolveSyncVcAdhocConfigs(sc, singleVcName, sinkSchema, format)
            const singleBoundVc = (JSON.parse(singleAdhocConfigs) as { adhocVcCode?: string }).adhocVcCode
            await saveContent(sc, fileId, content, paramValueList, singleAdhocConfigs)
            const rows = mappingToRows((content.jobs as Json[])[0].columnMapping as Record<string, string>)
            logOperation("integration setup", { ok: true })
            success(
              {
                task_id: fileId,
                sync_type: "single",
                source: `${sourceSchema}.${sourceTable}`,
                sink: `${sinkSchema}.${sinkTable}`,
                ...(singleBoundVc ? { vc: singleBoundVc } : {}),
                column_mapping: rows,
                ...(partitioned
                  ? {
                      partition_mode: dynamicPartition ? "dynamic" : "static",
                      partition_column: partitionColumn,
                      ...(dynamicPartition ? { partition_source_column: dynamicPartition.sourceColumn } : { partition_values: partitionExprs }),
                    }
                  : {}),
                studio_url: studioUrl(sc, fileId),
              },
              {
                format,
                aiMessage:
                  `已创建单表同步任务并生成默认字段映射。已绑定同步 VCluster：${singleBoundVc}。如需调整映射或同步参数，使用: cz-cli task integration edit <task>。`,
              },
            )
          } catch (err) {
            reportError(err, format)
          }
        },
      )
      // ── show ──────────────────────────────────────────────────────────
      .command(
        "show <task>",
        "Show an existing integration task's current field/table mapping and sync params",
        (y) => y.positional("task", { type: "string", demandOption: true, describe: "Task name or ID" }),
        async (argv) => {
          const format = argv.format
          try {
            const sc = await ctx(argv)
            const fileId = await resolveTaskId(sc, argv.task as string, format)
            const content = await loadIntegrationContent(sc, fileId)
            if (!content) {
              error("NO_CONTENT", "No integration content found for this task. Configure it first via: cz-cli task integration setup", { format })
              return
            }
            const pipelineType = content.pipelineType as number | undefined
            if (pipelineType === 1 || pipelineType === 3) {
              const setting = (content.setting as Json) ?? {}
              const grouping = (setting.groupingStrategy as Json) ?? {}
              const nameRule = (content.nameRule as Json) ?? {}
              const schemaNr = (nameRule.schema as Json) ?? {}
              const tableNr = (nameRule.table as Json) ?? {}
              logOperation("integration show", { ok: true })
              success(
                {
                  task_id: fileId,
                  sync_type: pipelineType === 1 ? "multi" : "whole_db",
                  pipeline_type: pipelineType,
                  table_mapping: jobsToTableRows(content),
                  pk_write_mode: setting.pkWriteMode ?? "OVERWRITE",
                  non_pk_write_mode: setting.nonPkWriteMode ?? "OVERWRITE",
                  schema_rule: schemaNr.rule ?? "",
                  table_rule: tableNr.rule ?? "",
                  parallelism: grouping.parallelism,
                  batch_size: grouping.batchSize,
                  connections: grouping.connections,
                  studio_url: studioUrl(sc, fileId),
                },
                { format },
              )
              return
            }
            // single-table
            const jobs = (content.jobs as Json[]) ?? []
            const job0 = (jobs[0] as Json) ?? {}
            const mapping = (job0.columnMapping as Record<string, string>) ?? {}
            const setting = (job0.setting as Json) ?? {}
            const el = (setting.errorLimit as Json) ?? {}
            const srcParams = ((job0.source as Json)?.params as Json) ?? {}
            const adv = (content.advancedParamStr as KvRow[]) ?? []
            logOperation("integration show", { ok: true })
            success(
              {
                task_id: fileId,
                sync_type: "single",
                column_mapping: mappingToRows(mapping),
                parallelism: setting.parallelism ?? 1,
                error_limit: el.maxCount ?? -1,
                m_bytes: setting.mBytes ?? 1,
                split_pk: srcParams.splitPk ?? "",
                where: srcParams.where ?? "",
                advanced_params: adv,
                studio_url: studioUrl(sc, fileId),
              },
              { format },
            )
          } catch (err) {
            reportError(err, format)
          }
        },
      )
      // ── edit ──────────────────────────────────────────────────────────
      .command(
        "edit <task>",
        "Edit an existing integration task's field/table mapping and sync params (applied and saved immediately). " +
          "Use 'cz-cli task integration show <task>' first to read the current config. Does NOT change source/sink tables (use setup for that).",
        (y) =>
          y
            .positional("task", { type: "string", demandOption: true, describe: "Task name or ID" })
            .option("vc", {
              type: "string",
              describe: "Sync VCluster name (INTEGRATION type) to (re)bind. When omitted, the task's existing bound VC is preserved.",
            })
            // single-table
            .option("column-mapping", {
              type: "string",
              describe:
                "[single] FULL field mapping as JSON rows [{\"source\":\"id\",\"sink\":\"id\"}] — REPLACES the entire current mapping (include every row to keep)",
            })
            .option("parallelism", { type: "number", describe: "Parallelism" })
            .option("error-limit", { type: "number", describe: "[single] Error tolerance count (-1 = unlimited)" })
            .option("m-bytes", { type: "number", describe: "[single] Sync rate (mBytes)" })
            .option("split-pk", { type: "string", describe: "[single] Source split primary key (empty string clears it)" })
            .option("where", {
              type: "string",
              describe:
                "[single] Source where filter (empty string clears it). IMPORTANT: when the filter involves scheduling date/time parameters (bizdate, yyyyMMdd, monthly partition, etc.), look up the correct Studio scheduling-parameter syntax first (cz-cli task save-content --help) — do NOT invent parameter formats.",
            })
            .option("advanced-params", { type: "string", describe: "[single] Advanced params as JSON rows [{\"key\":\"k\",\"value\":\"v\"}] (replaces existing)" })
            .option("write-mode", { type: "string", choices: ["OVERWRITE", "APPEND", "UPSERT"], describe: "[single] Sink write mode: OVERWRITE | APPEND | UPSERT" })
            .option("partitions", { type: "string", describe: "[single] Comma-separated sink partition expressions (empty string clears), e.g. 'dt=${bizdate}'" })
            .option("source-partitions", { type: "string", describe: "[single] Read only these partitions from a partitioned SOURCE (empty string clears). Comma-separated 'col=value', e.g. 'dt=${bizdate}'. Values may use Studio scheduling params (declare via --param-value-list). Look up the correct param syntax first (cz-cli task save-content --help)." })
            .option("dynamic-partition", { type: "string", describe: "[single] Dynamic partition routing: 'col:source_col' (col defaults to dt). Routes each row to a partition by the source column's value. Empty string clears it. Mutually exclusive with --partitions." })
            .option("param-value-list", { type: "string", describe: "Scheduling parameter declarations as JSON [{\"paramKey\":\"bizdate\",\"paramValue\":\"$[yyyyMMdd-1]\"}] (passed to save; needed by partition/where params). Look up the correct Studio scheduling-param syntax first (cz-cli task save-content --help) — do NOT invent formats." })
            // multi-table / whole-db
            .option("table-mapping", {
              type: "string",
              describe:
                "[multi/whole_db] FULL table mapping as JSON rows [{\"source\":\"schema.table\",\"sink\":\"schema.table\"}] — REPLACES the task's jobs",
            })
            .option("pk-write-mode", { type: "string", choices: ["OVERWRITE", "APPEND"], describe: "[multi/whole_db] PK write mode" })
            .option("non-pk-write-mode", { type: "string", choices: ["OVERWRITE", "APPEND"], describe: "[multi/whole_db] non-PK write mode" })
            .option("schema-rule", { type: "string", describe: "[multi/whole_db] sink schema naming rule, e.g. '{SOURCE_DATABASE}'" })
            .option("table-rule", { type: "string", describe: "[multi/whole_db] sink table naming rule, e.g. '{SOURCE_DATABASE}_{SOURCE_TABLE}'" })
            .option("batch-size", { type: "number", describe: "[multi/whole_db] groupingStrategy.batchSize" })
            .option("connections", { type: "number", describe: "[multi/whole_db] groupingStrategy.connections" }),
        async (argv) => {
          const format = argv.format
          try {
            const sc = await ctx(argv)
            const conn = resolveConnectionConfig(argv as Record<string, unknown>)
            const fileId = await resolveTaskId(sc, argv.task as string, format)
            const content = (await loadIntegrationContent(sc, fileId)) ?? { jobs: [{ columnMapping: {} }] }

            let jobs = content.jobs as Json[]
            if (!Array.isArray(jobs) || !jobs.length) {
              jobs = [{ columnMapping: {} }]
              content.jobs = jobs
            }
            if (!jobs[0] || typeof jobs[0] !== "object") jobs[0] = { columnMapping: {} }

            const pipelineType = content.pipelineType as number | undefined

            // ── multi-table (1) / whole-db (3) ──
            if (pipelineType === 1 || pipelineType === 3) {
              const tableMapping = parseJsonArg<MappingRow[]>(argv["table-mapping"] as string | undefined, "table-mapping", format)
              const pkWriteMode = argv["pk-write-mode"] as string | undefined
              const nonPkWriteMode = argv["non-pk-write-mode"] as string | undefined
              const schemaRule = argv["schema-rule"] as string | undefined
              const tableRule = argv["table-rule"] as string | undefined
              const parallelism = argv.parallelism as number | undefined
              const batchSize = argv["batch-size"] as number | undefined
              const connections = argv.connections as number | undefined

              const hasChange =
                tableMapping !== undefined ||
                argv.vc !== undefined ||
                [pkWriteMode, nonPkWriteMode, schemaRule, tableRule, parallelism, batchSize, connections].some(
                  (v) => v !== undefined,
                )
              if (!hasChange) {
                error("INVALID_ARGUMENTS", "Provide at least one field to change. See 'cz-cli task integration edit --help'.", { format, exitCode: 2 })
                return
              }

              const setting = (content.setting && typeof content.setting === "object" ? content.setting : {}) as Json
              content.setting = setting
              if (pkWriteMode === "OVERWRITE" || pkWriteMode === "APPEND") setting.pkWriteMode = pkWriteMode
              if (nonPkWriteMode === "OVERWRITE" || nonPkWriteMode === "APPEND") setting.nonPkWriteMode = nonPkWriteMode
              const gs = (setting.groupingStrategy && typeof setting.groupingStrategy === "object" ? setting.groupingStrategy : {}) as Json
              setting.groupingStrategy = gs
              for (const [key, val] of [["parallelism", parallelism], ["batchSize", batchSize], ["connections", connections]] as const) {
                const iv = toInt(val)
                if (iv !== undefined) gs[key] = iv
              }
              // Naming rules: empty values do not overwrite (rules are usually required).
              if (schemaRule || tableRule) {
                const nr = (content.nameRule && typeof content.nameRule === "object" ? content.nameRule : {}) as Json
                content.nameRule = nr
                if (schemaRule) {
                  const sn = (nr.schema && typeof nr.schema === "object" ? nr.schema : {}) as Json
                  nr.schema = sn
                  sn.rule = schemaRule
                }
                if (tableRule) {
                  const tn = (nr.table && typeof nr.table === "object" ? nr.table : {}) as Json
                  nr.table = tn
                  tn.rule = tableRule
                }
              }
              if (tableMapping && tableMapping.length) {
                const newJobs = rebuildJobsFromTableRows(content, tableMapping)
                if (newJobs.length) content.jobs = newJobs
              }

              // Pre-save validation (non-blocking).
              const jobsNow = (content.jobs as Json[]) ?? []
              const tableInfo = jobsNow
                .filter((j) => j && typeof j === "object" && (j.source as Json)?.dataObject)
                .map((j) => ({ schema: (j.source as Json).namespace as string, table: (j.source as Json).dataObject as string }))
              const warning = await pipelineCheckTables(sc, fileId, tableInfo, pipelineType)

              const multiAdhocConfigs = await editAdhocConfigs(sc, argv as Record<string, unknown>, conn, fileId, content, format)
              const multiBoundVc = multiAdhocConfigs ? (JSON.parse(multiAdhocConfigs) as { adhocVcCode?: string }).adhocVcCode : undefined
              await saveContent(sc, fileId, content, [], multiAdhocConfigs)
              logOperation("integration edit", { ok: true })
              success(
                {
                  task_id: fileId,
                  sync_type: pipelineType === 1 ? "multi" : "whole_db",
                  table_mapping: jobsToTableRows(content),
                  ...(multiBoundVc ? { vc: multiBoundVc } : {}),
                  studio_url: studioUrl(sc, fileId),
                  ...(warning ? { validation_warning: warning } : {}),
                },
                { format, aiMessage: warning ? `已更新（校验提示：${warning}）` : "已更新集成任务参数" },
              )
              return
            }

            // ── single-table ──
            const columnMapping = parseJsonArg<MappingRow[]>(argv["column-mapping"] as string | undefined, "column-mapping", format)
            const advancedParams = parseJsonArg<KvRow[]>(argv["advanced-params"] as string | undefined, "advanced-params", format)
            const parallelism = argv.parallelism as number | undefined
            const errorLimit = argv["error-limit"] as number | undefined
            const mBytes = argv["m-bytes"] as number | undefined
            const splitPk = argv["split-pk"] as string | undefined
            const where = argv.where as string | undefined
            const writeMode = argv["write-mode"] as string | undefined
            const partitionsArg = argv["partitions"] as string | undefined
            const sourcePartitionsArg = argv["source-partitions"] as string | undefined
            const dynamicPartitionArg = argv["dynamic-partition"] as string | undefined
            const paramValueList = parseJsonArg<unknown[]>(argv["param-value-list"] as string | undefined, "param-value-list", format)

            if (partitionsArg && dynamicPartitionArg) {
              error("INVALID_ARGUMENTS", "--partitions and --dynamic-partition are mutually exclusive. Use --partitions for a fixed partition value, --dynamic-partition for per-row routing.", { format, exitCode: 2 })
              return
            }

            const hasChange =
              columnMapping !== undefined ||
              advancedParams !== undefined ||
              partitionsArg !== undefined ||
              sourcePartitionsArg !== undefined ||
              dynamicPartitionArg !== undefined ||
              paramValueList !== undefined ||
              argv.vc !== undefined ||
              [parallelism, errorLimit, mBytes, splitPk, where, writeMode].some((v) => v !== undefined)
            if (!hasChange) {
              error("INVALID_ARGUMENTS", "Provide at least one field to change. See 'cz-cli task integration edit --help'.", { format, exitCode: 2 })
              return
            }

            const job0 = jobs[0] as Json
            const currentMapping = (job0.columnMapping as Record<string, string>) ?? {}
            const mapping = columnMapping !== undefined ? normalizeColumnMapping(columnMapping) ?? {} : { ...currentMapping }

            // Rebuild source/sink columns to match the mapping, preserving archived column metadata.
            const byName = (cols: ColumnMeta[] | undefined): Record<string, ColumnMeta> => {
              const out: Record<string, ColumnMeta> = {}
              for (const c of cols ?? []) {
                const n = colName(c)
                if (n) out[n] = c
              }
              return out
            }
            const origSource = byName((job0.source as Json)?.columns as ColumnMeta[])
            const origSink = byName((job0.sink as Json)?.columns as ColumnMeta[])
            const newSourceCols: ColumnMeta[] = []
            const newSinkCols: ColumnMeta[] = []
            for (const [sinkCol, sourceCol] of Object.entries(mapping)) {
              newSinkCols.push(origSink[sinkCol] ?? { name: sinkCol })
              newSourceCols.push(origSource[sourceCol] ?? { name: sourceCol })
            }
            const source = (job0.source && typeof job0.source === "object" ? job0.source : {}) as Json
            const sink = (job0.sink && typeof job0.sink === "object" ? job0.sink : {}) as Json
            job0.source = source
            job0.sink = sink
            source.columns = newSourceCols
            sink.columns = newSinkCols
            job0.columnMapping = mapping

            // Dynamic partition (B semantics): preserve the original time column, replace the sink
            // column mapped from it IN-PLACE with the dt partition column, and append a duplicate
            // (inputType:default) so the raw value is still ingested. Empty string clears + restores.
            if (dynamicPartitionArg !== undefined) {
              // Clear/restore any existing dynamic partition first.
              const prevPart = (sink.columns as ColumnMeta[]).find((c) => c.partitionColumn === true)
              if (prevPart) {
                const prevName = colName(prevPart)
                const prevSrc = prevName ? mapping[prevName] : undefined
                if (prevName) delete mapping[prevName]
                const dropInputType = (c: ColumnMeta): ColumnMeta => {
                  if (!c.inputType) return c
                  const { inputType, ...rest } = c
                  return rest
                }
                sink.columns = (sink.columns as ColumnMeta[]).filter((c) => c.partitionColumn !== true).map(dropInputType)
                source.columns = (source.columns as ColumnMeta[]).map(dropInputType)
                // Restore the original sink column (from the src it mapped) as a plain, non-partition column.
                if (prevSrc && origSink[prevSrc]) {
                  ;(sink.columns as ColumnMeta[]).push({ ...origSink[prevSrc], partitionColumn: false })
                  mapping[prevSrc] = prevSrc
                }
              }
              // Non-empty: apply the new dynamic partition (empty string = clear only, handled above).
              if (dynamicPartitionArg) {
                const dp = parseDynamicPartition(dynamicPartitionArg)
                if (!origSource[dp.sourceColumn]) {
                  error(
                    "INVALID_ARGUMENTS",
                    `Dynamic-partition source column '${dp.sourceColumn}' not found in the task's source columns. Confirm the correct source column and pass --dynamic-partition '${dp.column}:<source_col>'.`,
                    { format, exitCode: 2 },
                  )
                  return
                }
                const targetSinkName = Object.keys(mapping).find((sk) => mapping[sk] === dp.sourceColumn)
                const sinkCols = sink.columns as ColumnMeta[]
                const sinkIdx = sinkCols.findIndex((c) => colName(c) === targetSinkName)
                ;(source.columns as ColumnMeta[]).push({ ...origSource[dp.sourceColumn], inputType: "default" })
                if (sinkIdx >= 0) {
                  const origSinkCol = sinkCols[sinkIdx]
                  const origSinkName = colName(origSinkCol)
                  sinkCols[sinkIdx] = dynamicPartitionSinkColumn(dp.column)
                  sinkCols.push({ ...origSinkCol, inputType: "default" })
                  mapping[dp.column] = dp.sourceColumn
                  if (origSinkName) mapping[origSinkName] = dp.sourceColumn
                } else {
                  sinkCols.push(dynamicPartitionSinkColumn(dp.column))
                  mapping[dp.column] = dp.sourceColumn
                }
              }
              job0.columnMapping = mapping
            }

            // setting: parallelism / mBytes / errorLimit
            const setting = (job0.setting && typeof job0.setting === "object" ? job0.setting : {}) as Json
            job0.setting = setting
            const pv = toInt(parallelism)
            if (pv !== undefined) setting.parallelism = pv
            const mv = toInt(mBytes)
            if (mv !== undefined) setting.mBytes = mv
            const ev = toInt(errorLimit)
            if (ev !== undefined) {
              const elc = (setting.errorLimit && typeof setting.errorLimit === "object" ? setting.errorLimit : {}) as Json
              setting.errorLimit = elc
              elc.maxCount = ev
              elc.record = ev
              if (elc.collectDirtyData === undefined) elc.collectDirtyData = true
            }

            // source.params: splitPk / where
            const sp = (source.params && typeof source.params === "object" ? source.params : {}) as Json
            source.params = sp
            if (splitPk !== undefined) {
              if (splitPk) sp.splitPk = splitPk
              else delete sp.splitPk
            }
            if (where !== undefined) {
              if (where) sp.where = where
              else delete sp.where
            }
            // source.params: read-partition selection (empty string clears it).
            if (sourcePartitionsArg !== undefined) {
              const exprs = splitCsv(sourcePartitionsArg)
              const cols = (source.columns as ColumnMeta[] | undefined) ?? []
              if (exprs.length) {
                sp.partitions = wrapPartitions(exprs)
                const partCols = new Set(exprs.map((e) => staticPartitionColumn([e])).filter(Boolean) as string[])
                for (const c of cols) {
                  if (c && typeof c === "object" && partCols.has(colName(c) ?? "")) c.partitionColumn = true
                }
              } else {
                delete sp.partitions
                for (const c of cols) {
                  if (c && typeof c === "object" && c.partitionColumn === true) c.partitionColumn = false
                }
              }
            }

            // sink.params: write mode + partitions
            const sinkParams = (sink.params && typeof sink.params === "object" ? sink.params : {}) as Json
            sink.params = sinkParams
            if (writeMode) {
              sinkParams.writeMode = writeMode
              sinkParams.outputMode = writeMode
            }
            if (partitionsArg !== undefined) {
              const parts = splitCsv(partitionsArg)
              if (parts.length) sinkParams.partitions = wrapPartitions(parts)
              else delete sinkParams.partitions
            }
            // Static and dynamic partition are mutually exclusive in stored content:
            // switching to dynamic drops sink.params.partitions; switching to static drops the partition column.
            if (dynamicPartitionArg) delete sinkParams.partitions
            if (partitionsArg) {
              const partCol = (sink.columns as ColumnMeta[]).find((c) => c.partitionColumn === true)
              if (partCol) {
                const partName = colName(partCol)
                sink.columns = (sink.columns as ColumnMeta[]).filter((c) => c.partitionColumn !== true)
                source.columns = (source.columns as ColumnMeta[]).filter((c) => !c.inputType)
                if (partName) delete mapping[partName]
              }
            }

            // advanced params
            if (advancedParams !== undefined) {
              content.advancedParamStr = (advancedParams ?? [])
                .filter((r) => r && typeof r === "object" && (r.key ?? "").trim())
                .map((r) => ({ key: r.key, value: r.value }))
            }

            const singleEditAdhoc = await editAdhocConfigs(sc, argv as Record<string, unknown>, conn, fileId, content, format)
            const singleEditVc = singleEditAdhoc ? (JSON.parse(singleEditAdhoc) as { adhocVcCode?: string }).adhocVcCode : undefined
            await saveContent(sc, fileId, content, paramValueList ?? [], singleEditAdhoc)
            logOperation("integration edit", { ok: true })
            const finalPartCol = (sink.columns as ColumnMeta[]).find((c) => c.partitionColumn === true)
            const finalStatic = (sinkParams.partitions as unknown[] | undefined) ?? []
            success(
              {
                task_id: fileId,
                sync_type: "single",
                column_mapping: mappingToRows(mapping),
                ...(singleEditVc ? { vc: singleEditVc } : {}),
                ...(finalPartCol
                  ? { partition_mode: "dynamic", partition_column: colName(finalPartCol), partition_source_column: mapping[colName(finalPartCol) ?? ""] }
                  : finalStatic.length
                    ? { partition_mode: "static", partition_values: finalStatic }
                    : {}),
                studio_url: studioUrl(sc, fileId),
              },
              { format, aiMessage: "已更新集成任务" },
            )
          } catch (err) {
            reportError(err, format)
          }
        },
      )
    return commandGroup(yargs, "task integration")
  })
}

async function ctx(argv: Record<string, unknown>): Promise<StudioConfig> {
  return getStudioContext(argv)
}
