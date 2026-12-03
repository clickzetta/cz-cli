import type { Argv } from "yargs"
import { z } from "zod"
import {
  addCdcTables,
  cdcSavedVersions,
  cdcScheduleDetail,
  setCdcSchedule,
  previewCdcMerge,
  getCdcMergePreview,
  getSavedCdcMergeObjects,
  startCdcEdit,
  stageCdcPreview,
  getTaskDetail,
  getTaskConfigDetail,
  createTask,
  listTasks,
  listPgSlots,
  listVclusters,
  saveTaskConfig,
  saveTaskContent,
  startCdcTask,
  stopCdcTask,
  offlineCdcTask,
  listRealtimeTasks,
  listPipelineTables,
  queryTasksByTable,
  type TableMatchType,
  listWorkspaceParams,
  getTaskGroupDetail,
  startCdcTables,
  stopCdcTables,
  resyncCdcTables,
  pauseCdcTables,
  recoverCdcTables,
  studioRequest,
  type StudioConfig,
  type CdcTableAddition,
} from "@clickzetta/sdk"
import { commandGroup } from "../command-group.js"
import type { GlobalArgs } from "../cli.js"
import { error, success, isHandledCliError } from "../output/index.js"
import { logOperation } from "../logger.js"
import { resolveTaskId, resolveFolderIdByName } from "../resolver.js"
import { getStudioContext } from "./studio-context.js"
import { resolveDatasource, parseDsType } from "./datasource.js"
import { studioUrl } from "./studio-url.js"
import {
  parseCdcInput,
  compileCdc,
  compileRules,
  mirrorJobs,
  mirrorTarget,
  mirrorNameRule,
  mirrorSource,
  virtualTableSchema,
  type CdcInput,
  type CdcParamsInput,
  type CdcContent,
  type MergePreview,
  type VirtualTable,
  type CdcJob,
} from "./cdc-config.js"

type Args = Record<string, unknown> & { format?: GlobalArgs["format"] }
type RecordValue = Record<string, unknown>
const TABLE_MATCH_TYPES: Record<string, TableMatchType> = {
  exact: "MATCH",
  like: "LIKE",
  prefix: "START_WITH",
  suffix: "END_WITH",
}
const PIPELINE_TYPE_NAMES: Record<number, string> = {
  1: "MULTI_TABLE_MIRROR",
  2: "MULTI_TABLE_MERGE",
  3: "DATABASE_MIRROR",
}
class CdcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
export function record(value: unknown): RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {}
}
function taskContent(detail: RecordValue): CdcContent | undefined {
  const raw = detail.fileContent ?? detail.dataFileContent ?? detail.content
  if (raw == null || (typeof raw === "string" && !raw.trim())) return undefined
  const content = typeof raw === "string" ? JSON.parse(raw) : raw
  return record(content).pipelineType ? (content as CdcContent) : undefined
}
function configDetail(data: unknown): RecordValue {
  const r = record(data)
  return record(r.taskConfigurationDetail ?? r.scheduleConfig ?? r)
}
export async function cdcTask(sc: StudioConfig, task: string, format: Args["format"]) {
  const id = await resolveTaskId(sc, task, format ?? "json")
  const response = await getTaskDetail(sc, id)
  const outer = record(response.data),
    detail = record(outer.taskDetail ?? outer)
  if (Number(detail.fileType ?? outer.fileType) !== 281 || detail.nodeId)
    throw new Error("CDC commands require a standalone MULTI_REALTIME task (fileType 281)")
  return { id, detail, content: taskContent(detail) }
}
function handle(fn: (args: Args) => Promise<void>) {
  return async (args: Args) => {
    try {
      await fn(args)
    } catch (e) {
      if (isHandledCliError(e)) return
      const cause = e as Error & { code?: string; requestId?: string }
      error(cause.code ?? "CDC_ERROR", cause.message ?? String(e), {
        format: args.format,
        extra: cause.requestId ? { request_id: cause.requestId } : undefined,
      })
    }
  }
}
const requiredText = (name: string, value: unknown) => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`)
  return value.trim()
}
function readFileValue(file: unknown) {
  return Bun.file(requiredText("--file", file)).json() as Promise<unknown>
}
function tablesFromFlags(args: Args) {
  const values = Array.isArray(args.table) ? args.table : args.table ? [args.table] : []
  return values.map((v) => {
    const table = requiredText("--table", v),
      parts = table.split(".")
    if (parts.length === 2 && parts.every(Boolean)) return { source_schema: parts[0]!, source_table: parts[1]! }
    if (parts.length !== 1) throw new Error("Use --file for source identifiers containing dots")
    return {
      source_schema: requiredText("--source-schema for unqualified tables", args["source-schema"]),
      source_table: table,
    }
  })
}
function virtualFromFlags(args: Args): VirtualTable {
  const target = requiredText("--target schema.table", args.target).split(".")
  if (target.length !== 2 || target.some((v) => !v))
    throw new Error("--target must be schema.table; use --file for identifiers containing dots")
  const tables = Array.isArray(args.table) ? args.table : args.table ? [args.table] : []
  if (!!tables.length === !!args["table-regex"])
    throw new Error("Select source tables with either --table or --table-regex")
  return virtualTableSchema.parse({
    target_schema: target[0],
    target_table: target[1],
    rules: [
      {
        schema_filter: { condition: "equals", value: requiredText("--source-schema", args["source-schema"]) },
        table_filter: args["table-regex"]
          ? { condition: "regex", value: args["table-regex"] }
          : { condition: "equals", value: tables },
        ...(args["source-db"] ? { db_filter: { condition: "equals", value: args["source-db"] } } : {}),
      },
    ],
    ...(args["extension-field"] ? { extension_fields: args["extension-field"] } : {}),
  })
}
export async function inputFromArgs(kind: "mirror" | "merge", args: Args): Promise<CdcInput> {
  if (
    kind === "mirror" &&
    args["whole-db"] !== undefined &&
    ["table", "source-schema"].some((key) => args[key] !== undefined)
  )
    throw new CdcError("CDC_SELECTION_CONFLICT", "--whole-db cannot be combined with --table or --source-schema")
  if (args.file) {
    const semantic = [
      "source-datasource",
      "sink-datasource",
      "source-type",
      "source-schema",
      "source-db",
      "table",
      "target",
      "table-regex",
      "whole-db",
      "extension-field",
      "sink-schema",
      "vc",
    ]
    if (semantic.some((k) => args[k] !== undefined))
      throw new Error("Use either --file or configuration flags, not both")
    return parseCdcInput(kind, await readFileValue(args.file))
  }
  const base = {
    source_datasource_name: requiredText("--source-datasource", args["source-datasource"]),
    sink_datasource_name: requiredText("--sink-datasource", args["sink-datasource"]),
    ...(args["source-type"] ? { source_ds_type: args["source-type"] } : {}),
    ...(args["sink-schema"] ? { sink_schema: args["sink-schema"] } : {}),
    ...(args["source-db"] ? { source_database: args["source-db"] } : {}),
    ...(args.vc ? { vc: args.vc } : {}),
  }
  return parseCdcInput(
    kind,
    kind === "merge"
      ? { ...base, virtual_tables: [virtualFromFlags(args)] }
      : args["whole-db"]
        ? { ...base, sync_type: "whole_db", source_dbs: args["whole-db"] }
        : { ...base, jobs: tablesFromFlags(args) },
  )
}
async function mergePreview(
  sc: StudioConfig,
  id: number,
  t: VirtualTable,
  sourceId: number,
  database?: string,
): Promise<MergePreview> {
  const started = await previewCdcMerge(sc, id, t.target_schema, t.target_table, compileRules(t, sourceId))
  if (typeof started.data !== "string" || !started.data) throw new Error("Platform preview returned no UUID")
  const until = Date.now() + 60000
  while (Date.now() < until) {
    const res = await getCdcMergePreview(sc, started.data)
    if (typeof res.data?.finish !== "boolean") throw new Error("Malformed platform preview progress")
    if (!res.data.finish) {
      await Bun.sleep(500)
      continue
    }
    if (res.data.valid !== true) throw new Error(`Platform preview rejected ${t.target_schema}.${t.target_table}`)
    const sources = res.data.previewObjectVos
    const fields =
      res.data.objectMessages ?? (res.data.tableSchemaStr ? JSON.parse(res.data.tableSchemaStr) : undefined)
    if (!Array.isArray(sources) || !sources.length || !Array.isArray(fields) || !fields.length)
      throw new Error("Platform preview matched no source tables or returned no columns")
    if (
      sources.some(
        (s) => !s.namespace || !s.dataObject || Number(s.sourceDatasourceId) !== sourceId || (database && !s.db),
      )
    )
      throw new Error("Platform returned an incomplete or mismatched source object")
    if (database && sources.some((source) => source.db !== database))
      throw new CdcError(
        "CDC_DATABASE_MISMATCH",
        `PostgreSQL database mismatch: previewed tables must belong to '${database}'`,
      )
    if (fields.some((f) => !f.columnName || !f.columnType))
      throw new Error("Platform returned incomplete source columns")
    const columns = fields.map((f, i) => ({
      index: i,
      inputType: "default",
      name: String(f.columnName),
      type: String(f.columnType),
      primary: f.primary === true,
    }))
    if (!columns.some((c) => c.primary)) throw new Error("Merge requires source primary keys")
    return {
      target_schema: t.target_schema,
      target_table: t.target_table,
      uuid: started.data,
      sources: sources.map((s) => ({
        namespace: s.namespace,
        dataObject: s.dataObject,
        ...(s.db ? { db: s.db } : {}),
      })),
      columns,
    }
  }
  throw new Error("Platform merge preview timed out; task content was not saved")
}
async function mirrorPreview(
  sc: StudioConfig,
  input: CdcInput,
  sourceId: number,
  database?: string,
): Promise<MergePreview[]> {
  const targets = mirrorJobs(input)
  const nameRule = mirrorNameRule(input)
  if ("sync_type" in input && input.sync_type === "whole_db") {
    for (const namespace of input.source_dbs ?? []) {
      const response = await studioRequest<unknown>(sc, "/ide-authority/v1/projectDataSources/listDataObjects", {
        id: sourceId,
        nameSpace: namespace,
      })
      const data = response.data
      const objects = Array.isArray(data) ? data : record(data).list
      if (!Array.isArray(objects)) throw new Error(`Cannot enumerate source tables in ${namespace}`)
      const total = record(data).total
      if (typeof total === "number" && total > objects.length)
        throw new Error("Source table enumeration is truncated; use an explicit mirror before saving partition rules")
      targets.push(
        ...objects.map((v) => ({
          source_schema: namespace,
          source_table: requiredText(
            "Source table name",
            typeof v === "string" ? v : (record(v).name ?? record(v).dataObject),
          ),
        })),
      )
    }
  }
  return Promise.all(
    targets.map(async (t) => {
      const response = await studioRequest<RecordValue>(sc, "/ide-authority/v1/projectDataSources/getDataObjectMeta", {
        id: sourceId,
        nameSpace: t.source_schema,
        dataObjectName: t.source_table,
      })
      const fields = response.data?.columns
      if (database && response.data.workspaceName && response.data.workspaceName !== database)
        throw new CdcError(
          "CDC_DATABASE_MISMATCH",
          `PostgreSQL database mismatch: source metadata belongs to '${response.data.workspaceName}', not '${database}'`,
        )
      if (!Array.isArray(fields) || !fields.length)
        throw new Error(`Missing source metadata: ${t.source_schema}.${t.source_table}`)
      const columns = fields.map((field, i) => {
        const f = record(field)
        if (!f.name || !(f.type || f.physicalType)) throw new Error("Source metadata has incomplete columns")
        return {
          index: i,
          inputType: "default",
          name: String(f.name),
          type: String(f.physicalType ?? f.type),
          primary: f.primary === true,
        }
      })
      const source = mirrorSource(t, sourceId, database)
      const target = mirrorTarget({ nameRule }, source)
      return {
        target_schema: target.namespace,
        target_table: target.dataObject,
        uuid: "",
        sources: [
          { namespace: source.namespace, dataObject: source.dataObject, ...(source.db ? { db: source.db } : {}) },
        ],
        columns,
      }
    }),
  )
}
function scopedConfig(sc: StudioConfig): StudioConfig {
  return {
    ...sc,
    customHeaders: {
      ...Object.fromEntries(
        Object.entries(sc.customHeaders ?? {}).filter(([k]) => k.toLowerCase() !== "czclientsessionuid"),
      ),
      czClientSessionUid: `cz_cli_${crypto.randomUUID()}`,
    },
  }
}
function equivalent(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => equivalent(v, b[i]))
  if (a !== null && typeof a === "object" && b !== null && typeof b === "object") {
    const x = record(a),
      y = record(b),
      keys = Object.keys(x).sort()
    return equivalent(keys, Object.keys(y).sort()) && keys.every((k) => equivalent(x[k], y[k]))
  }
  return a === b
}
function savedDate(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
  )
    throw new CdcError("CDC_INVALID_SAVED_DATE", "Saved schedule date is not a date or ISO timestamp")
  const datePart = value.slice(0, 10)
  const day = new Date(`${datePart}T00:00:00.000Z`)
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== datePart)
    throw new CdcError("CDC_INVALID_SAVED_DATE", "Saved schedule date contains an invalid calendar day")
  const timestamp = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value)
  if (!Number.isFinite(timestamp.getTime()))
    throw new CdcError("CDC_INVALID_SAVED_DATE", "Saved schedule timestamp is invalid")
  return timestamp.toISOString()
}
function slotActive(value: unknown, name: string): boolean {
  if (value === true || value === 1) return true
  if (value === false || value === 0) return false
  if (typeof value === "string") {
    if (["t", "true", "1"].includes(value.trim().toLowerCase())) return true
    if (["f", "false", "0"].includes(value.trim().toLowerCase())) return false
  }
  throw new CdcError("CDC_SLOT_STATE_UNKNOWN", `Replication slot '${name}' has an unknown active state`)
}
// Task parameters follow the Studio param panel (ExecuteContainer/NavBar/ExecuteParams):
// ref 0 task, ref 1 task group, ref 2 flow, ref 3 workspace. Only ref 0 carries paramValue;
// ref 1/3 store key + ref without copying the referenced value, and explicit CLI-created
// entries default to paramType "manual" to match Studio.
const PARAM_REF_NAMES: Record<number, string> = { 0: "task", 1: "task_group", 2: "flow", 3: "workspace" }
interface WorkspaceParamEntry {
  paramKey?: string
  paramValue?: string | null
  encrypt?: number | boolean
  sourceType?: number
}
interface ManagedParam {
  key: string
  ref: number
  value: string | null | undefined
  displayValue: string | null
  encrypt: boolean
  note?: string
}
interface ResolvedCdcParams {
  list: RecordValue[]
  changed: boolean
  summary: RecordValue[]
}
async function workspaceParamMap(sc: StudioConfig): Promise<Map<string, WorkspaceParamEntry>> {
  const map = new Map<string, WorkspaceParamEntry>()
  for (let page = 1; ; page++) {
    const res = await listWorkspaceParams(sc, { projectId: sc.projectId, pageIndex: page, pageSize: 200 })
    const data = record(res.data)
    const list = Array.isArray(res.data) ? res.data : (((data.params ?? data.list) as WorkspaceParamEntry[]) ?? [])
    for (const p of list) if (p?.paramKey) map.set(String(p.paramKey), p)
    const total = Number(data.total ?? map.size)
    if (list.length === 0 || page * 200 >= total) break
  }
  return map
}
function detailParamList(
  detail: RecordValue,
  field: "paramValueList" | "inputParamValueList" | "outputParamValueList",
) {
  const raw = detail[field]
  return Array.isArray(raw)
    ? raw.filter((p): p is RecordValue => p !== null && typeof p === "object" && !Array.isArray(p))
    : []
}
function draftGuard(
  detail: RecordValue,
  config?: RecordValue,
): { baseVersion?: number; expectedDraftRevision?: string } {
  const rev =
    typeof detail.draftRevision === "string" && detail.draftRevision
      ? detail.draftRevision
      : typeof config?.draftRevision === "string" && config.draftRevision
        ? config.draftRevision
        : undefined
  const ver = detail.currentVersion
  const baseVersion = typeof ver === "number" && Number.isFinite(ver) ? ver : undefined
  return rev && baseVersion !== undefined ? { baseVersion, expectedDraftRevision: rev } : {}
}
async function resolveManagedParams(
  sc: StudioConfig,
  task: { id: number; detail: RecordValue },
  params: CdcParamsInput,
): Promise<ManagedParam[]> {
  if (params.flow?.length)
    throw new CdcError(
      "CDC_PARAM_SOURCE_UNSUPPORTED",
      "Flow parameters (ref 2) only exist on flow child nodes; standalone CDC tasks cannot reference them",
    )
  const managed: ManagedParam[] = []
  for (const [key, value] of Object.entries(params.task ?? {}))
    managed.push({ key, ref: 0, value, displayValue: value, encrypt: false })
  let workspace: Map<string, WorkspaceParamEntry> | undefined
  const workspaceParams = async () => (workspace ??= await workspaceParamMap(sc))
  for (const key of params.workspace ?? []) {
    const found = (await workspaceParams()).get(key)
    if (!found)
      throw new CdcError(
        "CDC_PARAM_SOURCE_MISSING",
        `Workspace parameter '${key}' does not exist; create it in Studio first`,
      )
    managed.push({
      key,
      ref: 3,
      value: undefined,
      displayValue: found.paramValue ?? null,
      encrypt: found.encrypt === 1 || found.encrypt === true,
      ...(found.sourceType === 1
        ? { note: "value comes from an upstream task output; saved as a workspace reference" }
        : {}),
    })
  }
  if (params.task_group?.length) {
    const groupId = Number(task.detail.groupId ?? 0)
    if (!groupId)
      throw new CdcError(
        "CDC_PARAM_SOURCE_MISSING",
        "This CDC task does not belong to a task group; add it to a group in Studio before using task_group parameters",
      )
    const group = record((await getTaskGroupDetail(sc, groupId)).data)
    let groupParams: RecordValue[] = []
    try {
      const parsed: unknown = JSON.parse(typeof group.params === "string" ? group.params : "[]")
      if (Array.isArray(parsed)) groupParams = parsed.filter((p): p is RecordValue => record(p).paramKey !== undefined)
    } catch {
      throw new CdcError("CDC_PARAM_SOURCE_INVALID", `Task group ${groupId} returned unreadable parameters`)
    }
    const byKey = new Map(groupParams.map((p) => [String(p.paramKey), p]))
    for (const key of params.task_group) {
      const found = byKey.get(key)
      if (!found)
        throw new CdcError(
          "CDC_PARAM_SOURCE_MISSING",
          `Task group '${String(group.name ?? groupId)}' has no parameter '${key}'; define it on the group first`,
        )
      let value = (found.paramValue as string | null | undefined) ?? null
      let encrypt = found.encrypt === true || found.encrypt === 1
      if (Number(found.ref) === 3) {
        const upstream = (await workspaceParams()).get(key)
        if (!upstream)
          throw new CdcError(
            "CDC_PARAM_SOURCE_MISSING",
            `Task group parameter '${key}' references a workspace parameter that does not exist`,
          )
        value = upstream.paramValue ?? null
        encrypt = upstream.encrypt === 1 || upstream.encrypt === true
      }
      managed.push({ key, ref: 1, value: undefined, displayValue: value, encrypt })
    }
  }
  return managed
}
function mergeCdcParams(existing: RecordValue[], managed: ManagedParam[]): ResolvedCdcParams {
  const byKey = new Map<string, number>()
  existing.forEach((entry, index) => {
    const key = String(entry.paramKey ?? "")
    if (key && !byKey.has(key)) byKey.set(key, index)
  })
  const list = existing.map((entry) => ({ ...entry }))
  const summary: RecordValue[] = []
  for (const m of managed) {
    const index = byKey.get(m.key)
    const base = index === undefined ? undefined : existing[index]
    const encrypted = base?.encrypt === true || base?.encrypt === 1
    if (encrypted && m.ref === 0) {
      if (base!.paramValue !== m.value)
        throw new CdcError(
          "CDC_PARAM_ENCRYPTED",
          `Parameter '${m.key}' is encrypted; change its value in Studio because the CLI cannot encrypt values`,
        )
      summary.push({
        key: m.key,
        ref: 0,
        ref_name: "task",
        value: "******",
        encrypt: true,
        note: "encrypted value kept",
      })
      continue
    }
    const refChanged = base !== undefined && Number(base.ref ?? 0) !== m.ref
    const paramType =
      base?.paramType !== undefined ? (base.paramType === "auto" && refChanged ? "manual" : base.paramType) : "manual"
    const next: RecordValue = {
      ...(base ?? {}),
      paramKey: m.key,
      ref: m.ref,
      encrypt: m.encrypt,
      ignore: base?.ignore ?? false,
      paramType,
    }
    if (m.ref === 0) next.paramValue = m.value
    else delete next.paramValue
    delete next.source
    if (index === undefined) {
      byKey.set(m.key, list.length)
      list.push(next)
    } else list[index] = next
    summary.push({
      key: m.key,
      ref: m.ref,
      ref_name: PARAM_REF_NAMES[m.ref] ?? String(m.ref),
      value: m.encrypt ? "******" : m.displayValue,
      encrypt: m.encrypt,
      paramType,
      ...(m.note ? { note: m.note } : {}),
    })
  }
  return { list, changed: !equivalent(normParams(existing), normParams(list)), summary }
}
function normParams(entries: RecordValue[]) {
  return entries.map((e) =>
    JSON.stringify({
      k: String(e.paramKey ?? ""),
      v: Number(e.ref ?? 0) === 0 ? (e.paramValue ?? null) : null,
      r: Number(e.ref ?? 0),
      t: e.paramType ?? "manual",
      e: e.encrypt === true || e.encrypt === 1,
      i: e.ignore === true || e.ignore === 1,
    }),
  )
}
export async function saveCdcConfiguration(kind: "mirror" | "merge", args: Args) {
  const input = await inputFromArgs(kind, args)
  const sc = scopedConfig(await getStudioContext(args))
  const task = await cdcTask(sc, requiredText("task", args.task), args.format)
  const managedParams = input.params ? await resolveManagedParams(sc, task, input.params) : undefined
  const initialExistingParams = detailParamList(task.detail, "paramValueList")
  let paramsPlan = managedParams ? mergeCdcParams(initialExistingParams, managedParams) : undefined
  if (task.content && (task.content.pipelineType === 2) !== (kind === "merge"))
    throw new Error("Cannot change the task between mirror and merge")
  const source = await resolveDatasource(
    sc,
    input.source_datasource_name,
    input.source_ds_type === undefined ? undefined : parseDsType(String(input.source_ds_type)),
  )
  const sink = await resolveDatasource(sc, input.sink_datasource_name, 1)
  if (![5, 7].includes(source.dsType ?? 0)) throw new Error("Only MySQL and PostgreSQL are supported")
  const pg = source.dsType === 7
  const slotList = pg ? await listPgSlots(sc, [source.id]) : undefined
  const slotInfo = slotList?.data.find((s) => Number(s.datasourceId) === source.id)
  const database = input.source_database ?? input.slot_configs?.[0]?.db ?? slotInfo?.db
  if (pg && !database)
    throw new Error("Cannot resolve PostgreSQL physical database; provide source_database / --source-db")
  if (
    pg &&
    [slotInfo?.db, ...(input.slot_configs ?? []).map((slot) => slot.db)].some(
      (db) => db !== undefined && db !== database,
    )
  )
    throw new CdcError(
      "CDC_DATABASE_MISMATCH",
      `PostgreSQL database mismatch: requested '${database}', datasource uses '${slotInfo?.db ?? "a different slot database"}'`,
    )
  if (pg && !input.slot_configs)
    input.slot_configs = [{ slotName: `cdc_${task.id}_${database}`, logicPlugin: "pgoutput", db: database! }]
  const previews =
    "virtual_tables" in input
      ? await Promise.all(
          input.virtual_tables.map((t) => mergePreview(sc, task.id, t, source.id, pg ? database : undefined)),
        )
      : await mirrorPreview(sc, input, source.id, pg ? database : undefined)
  const content = compileCdc(input, { ...source, dsType: source.dsType! }, { ...sink, dsType: 1 }, database, previews)
  if (content.pipelineType === 2) {
    const checked = await studioRequest<RecordValue>(sc, "/ide-admin/v1/timelyTask/pipeline/checkTables/v2", {
      pipelineId: task.id,
      workspace: sc.workspaceName,
      heterogeneous: false,
      tableInfoVoList: content.pipelineRule!.map((r) => ({
        schema: r.virtualSchema,
        table: r.virtualTable,
        ruleVos: r.rule,
      })),
      extraCol: content.column.extraCol,
      fileContent: JSON.stringify(content),
    })
    if (checked.data.checkResult !== true)
      throw new Error("Combined merge validation failed: check overlapping rules and extension columns")
  }
  const oldResponse = await getTaskConfigDetail(sc, {
    projectId: sc.projectId,
    workspaceId: sc.workspaceId,
    dataFileId: task.id,
  })
  const old = configDetail(oldResponse.data)
  const activeStartTime = savedDate(old.activeStartTime, new Date().toISOString().slice(0, 10) + "T00:00:00.000Z")
  const activeEndTime = savedDate(old.activeEndTime, "2099-01-01T00:00:00.000Z")
  const vc =
    input.vc ??
    (typeof old.etlVcCode === "string" ? old.etlVcCode : undefined) ??
    (typeof args.vcluster === "string" ? args.vcluster : undefined)
  if (!vc) throw new Error("An INTEGRATION virtual cluster is required (--vc or saved task configuration)")
  const clusters = await listVclusters(sc)
  const cluster = clusters.find((c) => c.name === vc || c.id === vc)
  if (!cluster || !String(cluster.type).toUpperCase().includes("INTEGRATION"))
    throw new Error(`Virtual cluster '${vc}' is missing or is not INTEGRATION`)
  const contentUnchanged =
    equivalent(task.content, content) &&
    old.etlVcCode === cluster.name &&
    String(old.etlVcId) === String(cluster.id) &&
    old.schemaName === input.sink_schema
  const unchanged = contentUnchanged && !paramsPlan?.changed
  const result = {
    task_id: task.id,
    kind,
    pipeline_type: content.pipelineType,
    content,
    previews,
    vc: cluster.name,
    execution_schema: input.sink_schema,
    ...(paramsPlan ? { params: paramsPlan.summary } : {}),
    studio_url: studioUrl(sc, task.id),
  }
  if (!contentUnchanged && pg) {
    for (const slot of input.slot_configs ?? []) {
      if (!/^[a-z0-9_]{1,63}$/.test(slot.slotName))
        throw new Error("PostgreSQL slot names must use 1..63 lowercase letters, digits or underscores")
      const existing = slotInfo?.pipelineSlotMetaVos.find((p) => p.slotName === slot.slotName)
      if (existing && slotActive(existing.active, slot.slotName))
        throw new Error(`Replication slot '${slot.slotName}' is active`)
    }
  }
  if (args["dry-run"] === true) {
    success({ ...result, saved: false, status: "DRY_RUN" }, { format: args.format })
    return
  }
  if (!contentUnchanged && pg) {
    for (const s of input.slot_configs ?? []) {
      const existing = slotInfo?.pipelineSlotMetaVos.find((p) => p.slotName === s.slotName)
      if (!existing)
        await studioRequest(sc, "/ide-admin/v1/timelyTask/pipeline/createSlot", {
          datasourceIds: [source.id],
          db: s.db,
          sql: `SELECT * FROM pg_create_logical_replication_slot('${s.slotName}', '${s.logicPlugin}');`,
        })
    }
  }
  // Rewriting unchanged content can insert the same snapshot relation twice.
  // Read back a no-op instead; actual changes still save configuration first.
  let expectedParams = paramsPlan ? paramsPlan.list : initialExistingParams
  let expectedInputParams = detailParamList(task.detail, "inputParamValueList")
  let expectedOutputParams = detailParamList(task.detail, "outputParamValueList")
  if (!contentUnchanged) {
    await saveTaskConfig(sc, {
      ...old,
      dataFileId: task.id,
      projectId: sc.projectId,
      instanceName: sc.instanceName,
      updateBy: String(sc.userId),
      etlVcCode: cluster.name,
      etlVcId: cluster.id,
      schemaName: input.sink_schema,
      activeStartTime,
      activeEndTime,
      ...draftGuard(task.detail, old),
    })
    // Refresh after config save so the content step uses the updated draftRevision and latest params.
    const refreshed = await cdcTask(sc, String(task.id), args.format)
    const refreshedExisting = detailParamList(refreshed.detail, "paramValueList")
    paramsPlan = managedParams ? mergeCdcParams(refreshedExisting, managedParams) : undefined
    expectedParams = paramsPlan ? paramsPlan.list : refreshedExisting
    expectedInputParams = detailParamList(refreshed.detail, "inputParamValueList")
    expectedOutputParams = detailParamList(refreshed.detail, "outputParamValueList")
    if (kind === "merge") {
      await startCdcEdit(sc, task.id)
      for (const preview of previews) await stageCdcPreview(sc, task.id, preview.uuid)
    }
    await saveTaskContent(sc, {
      dataFileId: task.id,
      projectId: sc.projectId,
      instanceName: sc.instanceName,
      updateBy: String(sc.userId),
      dataFileContent: content,
      replaceEscapedChars: false,
      paramValueList: expectedParams,
      ...(expectedInputParams.length ? { inputParamValueList: expectedInputParams } : {}),
      ...(expectedOutputParams.length ? { outputParamValueList: expectedOutputParams } : {}),
      adhocConfigs: JSON.stringify({
        multiDataSource: [],
        schema: input.sink_schema,
        adhocVcCode: cluster.name,
        adhocVcId: cluster.id,
      }),
      ...draftGuard(refreshed.detail),
    })
  } else if (paramsPlan?.changed) {
    // Params live on the content row. For merge tasks, saving content creates a new version
    // whose mapping/schema snapshot must also be staged in the same session, otherwise later
    // add-tables dry-run fails with missing snapshot.
    await startCdcEdit(sc, task.id)
    if (kind === "merge") {
      for (const preview of previews) await stageCdcPreview(sc, task.id, preview.uuid)
    }
    await saveTaskContent(sc, {
      dataFileId: task.id,
      projectId: sc.projectId,
      instanceName: sc.instanceName,
      updateBy: String(sc.userId),
      dataFileContent:
        typeof task.detail.fileContent === "string" && task.detail.fileContent
          ? task.detail.fileContent
          : JSON.stringify(task.content ?? {}),
      replaceEscapedChars: false,
      paramValueList: expectedParams,
      ...(expectedInputParams.length ? { inputParamValueList: expectedInputParams } : {}),
      ...(expectedOutputParams.length ? { outputParamValueList: expectedOutputParams } : {}),
      ...draftGuard(task.detail, old),
    })
  }
  const [readback, config, versions] = await Promise.all([
    getTaskDetail(sc, task.id),
    getTaskConfigDetail(sc, { projectId: sc.projectId, workspaceId: sc.workspaceId, dataFileId: task.id }),
    kind === "merge" ? cdcSavedVersions(sc, task.id) : Promise.resolve(undefined),
  ])
  const outer = record(readback.data),
    savedDetail = record(outer.taskDetail ?? outer),
    actual = taskContent(record(outer.taskDetail ?? outer)),
    savedConfig = configDetail(config.data)
  const savedParams = detailParamList(savedDetail, "paramValueList")
  if (!equivalent(normParams(savedParams), normParams(expectedParams))) {
    throw new Error("CDC parameter readback did not match the expected parameters; do not publish")
  }
  if (
    !equivalent(actual, content) ||
    String(savedConfig.etlVcCode) !== cluster.name ||
    savedConfig.schemaName !== input.sink_schema
  )
    throw new Error("CDC save readback did not match the requested configuration; do not publish")
  if (
    versions &&
    (!versions.data[0]?.cdcTaskRollbackAble || !equivalent(JSON.parse(versions.data[0].fileContent), content))
  )
    throw new CdcError(
      "CDC_MAPPING_SNAPSHOT_MISSING",
      "Content was saved but its latest mapping snapshot is missing; do not publish or add tables",
    )
  if (contentUnchanged && kind === "merge") {
    for (const preview of previews) {
      const saved = await getSavedCdcMergeObjects(sc, task.id, preview.target_schema, preview.target_table)
      const identity = (value: { namespace: string; dataObject: string; db?: string; sourceDatasourceId?: number }) =>
        JSON.stringify([
          value.sourceDatasourceId ?? source.id,
          value.db ?? value.namespace,
          value.namespace,
          value.dataObject,
        ])
      if (
        !Array.isArray(saved.data) ||
        !equivalent(saved.data.map(identity).sort(), preview.sources.map(identity).sort())
      )
        throw new CdcError(
          "CDC_MAPPING_CHANGED",
          "The rules now match different source tables than the saved snapshot. Adjust the rules and save a new definition; unchanged content cannot replace this snapshot safely.",
        )
    }
  }
  success(
    { ...result, saved: true, changed: !unchanged, status: "SAVED", snapshot_verified: kind === "merge" },
    {
      format: args.format,
      aiMessage: `Configuration saved and read back. Publish separately with cz-cli task cdc deploy ${task.id}.`,
    },
  )
}

export async function addTables(kind: "mirror" | "merge", args: Args) {
  if (args["dry-run"] === false) {
    requiredText("--expected-revision", args["expected-revision"])
    requiredText("--request-id", args["request-id"])
  }
  if (args["request-id"] !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(String(args["request-id"])))
    throw new Error("Invalid --request-id")
  if (
    args.file &&
    ["table", "target", "table-regex", "source-schema", "source-db", "extension-field"].some(
      (k) => args[k] !== undefined,
    )
  )
    throw new Error("Use either --file or table flags")
  const file = args.file ? record(await readFileValue(args.file)) : undefined
  const virtual =
    kind === "merge"
      ? file
        ? z
            .object({ virtual_tables: z.array(virtualTableSchema).min(1).max(100) })
            .strict()
            .parse(file).virtual_tables
        : [virtualFromFlags(args)]
      : undefined
  const mirrorInputs =
    kind === "mirror"
      ? file
        ? z
            .object({
              tables: z
                .array(z.object({ source_schema: z.string().min(1), source_table: z.string().min(1) }).strict())
                .min(1)
                .max(100),
            })
            .strict()
            .parse(file).tables
        : tablesFromFlags(args)
      : undefined
  if (mirrorInputs && !mirrorInputs.length) throw new Error("At least one --table is required")
  const sc = await getStudioContext(args)
  const task = await cdcTask(sc, requiredText("task", args.task), args.format),
    content = task.content
  if (!content || content.pipelineType === (kind === "mirror" ? 2 : 1) || content.pipelineType === 3)
    throw new Error("add-tables requires a configured task of the same kind; whole-db adds sources automatically")
  if (content.sourceConnection.datasource.length !== 1)
    throw new Error(
      "Multiple source connections require explicit source selection; this CLI supports one source connection",
    )
  const ds = content.sourceConnection.datasource[0]!
  if (virtual?.some((v) => v.extension_fields?.length))
    throw new Error("add-tables inherits task-global extension fields; change global settings with save")
  const jobs: CdcJob[] = virtual
    ? virtual.map((t) => ({
        source: { namespace: t.target_schema, dataObject: t.target_table, columns: [] },
        sink: { namespace: t.target_schema, dataObject: t.target_table, columns: [] },
        columnMapping: {},
      }))
    : mirrorInputs!.map((t) => {
        const db =
          args["source-db"] ??
          record((content.sourceConnection.params.slots as unknown[] | undefined)?.[0]).db ??
          content.jobs[0]?.source.db
        if (ds.type === 7 && !db) throw new Error("PostgreSQL source database is missing")
        const source = {
          namespace: t.source_schema,
          dataObject: t.source_table,
          datasourceId: ds.datasourceId,
          columns: [],
          ...(ds.type === 7 ? { db: String(db) } : {}),
        }
        return { source, sink: mirrorTarget(content, source), columnMapping: {} }
      })
  if (jobs.length > 100) throw new Error("add-tables accepts at most 100 tables per operation")
  const requestId = typeof args["request-id"] === "string" ? args["request-id"] : `cdc-${crypto.randomUUID()}`
  const payload: CdcTableAddition = {
    dataFileId: task.id,
    dryRun: args["dry-run"] !== false,
    requestId,
    jobs,
    ...(virtual
      ? {
          pipelineRule: virtual.map((t) => ({
            virtualSchema: t.target_schema,
            virtualTable: t.target_table,
            rule: compileRules(t, ds.datasourceId),
          })),
        }
      : {}),
    ...(args["expected-revision"] ? { expectedRevision: String(args["expected-revision"]) } : {}),
  }
  if (virtual && payload.dryRun) {
    const version = await cdcSavedVersions(sc, task.id)
    if (!version.data[0]?.cdcTaskRollbackAble)
      throw new CdcError(
        "CDC_MAPPING_SNAPSHOT_MISSING",
        "Latest saved version has no merge mapping snapshot. Save the complete task with cdc merge save first.",
      )
  }
  const response = await addCdcTables(sc, payload),
    data = response.data
  if (!data || typeof data.status !== "string" || typeof data.baseRevision !== "string")
    throw new Error("Malformed add-tables response; outcome is unconfirmed, retry the same request ID and input")
  const saved = data.status === "COMPLETED" && data.saved === true && data.valid !== false
  success(
    {
      ...data,
      task_id: task.id,
      request_id: requestId,
      valid: data.valid ?? (data.status === "DRY_RUN" || saved),
      content_saved: data.saved === true,
      saved,
    },
    {
      format: args.format,
      aiMessage: payload.dryRun
        ? `Preview only. After confirmation, repeat the same input with --dry-run false --expected-revision ${data.baseRevision} --request-id ${requestId}.`
        : saved
          ? "Tables saved. Publish and activate separately; running data flow is not verified."
          : "Save is pending. Retry the identical request ID, revision and input; do not publish yet.",
    },
  )
}

function taskArg(y: Argv<GlobalArgs>) {
  return y.positional("task", { type: "string", demandOption: true })
}
function sourceFlags(y: Argv<GlobalArgs>) {
  return y
    .option("file", { type: "string", describe: "Complete configuration JSON" })
    .option("source-datasource", { type: "string" })
    .option("source-type", { type: "string", choices: ["mysql", "postgresql"] })
    .option("sink-datasource", { type: "string" })
    .option("sink-schema", { type: "string" })
    .option("vc", { type: "string" })
    .option("source-schema", { type: "string" })
    .option("source-db", { type: "string" })
    .option("table", { type: "array", string: true, describe: "Source table; repeat for multiple tables" })
}
function mergeFlags(y: Argv<GlobalArgs>) {
  return y
    .option("target", { type: "string", describe: "New virtual/target table as schema.table" })
    .option("table-regex", { type: "string" })
    .option("extension-field", { type: "array", string: true })
}
const positivePage = (value: unknown) => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error("Page values must be positive integers")
  return Number(value)
}
export function registerCdcCommands(
  y: Argv<GlobalArgs>,
  shared: { status: (args: Args) => Promise<void>; deploy: (args: Args) => Promise<void> },
) {
  for (const kind of ["mirror", "merge"] as const) {
    y = y.command(
      kind,
      kind === "mirror" ? "Multi-table and whole-database mirrors" : "MySQL/PostgreSQL table merge",
      (group) =>
        commandGroup(
          group
            .command(
              "create <name>",
              "Create an unconfigured CDC draft",
              (b) =>
                b
                  .positional("name", { type: "string", demandOption: true })
                  .option("folder", { type: "string", demandOption: true })
                  .option("description", { type: "string" }),
              handle(async (args) => {
                const sc = await getStudioContext(args),
                  folder = requiredText("--folder", args.folder)
                const folderId = /^\d+$/.test(folder)
                  ? z.number().int().nonnegative().safe().parse(Number(folder))
                  : await resolveFolderIdByName(sc, folder, args.format ?? "json")
                const name = requiredText("name", args.name)
                const existing = await listTasks(sc, {
                  projectId: sc.projectId,
                  page: 1,
                  pageSize: 100,
                  folderId,
                  fileName: name,
                })
                const data = record(existing.data),
                  rows = Array.isArray(data.list) ? data.list : []
                if (rows.some((r) => record(r).dataFileName === name || record(r).fileName === name))
                  throw new Error(`Task '${name}' already exists`)
                const made = await createTask(sc, {
                  fileType: "281",
                  createdBy: String(sc.userId),
                  projectId: sc.projectId,
                  dataFileName: name,
                  dataFolderId: folderId,
                  workspaceName: sc.workspaceName,
                  ...(args.description ? { fileDescription: String(args.description) } : {}),
                })
                const id = Number(made.data)
                if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Task creation did not return an ID")
                success(
                  {
                    task_id: id,
                    task_name: name,
                    configuration_state: "unconfigured",
                    requested_kind: kind,
                    studio_url: studioUrl(sc, id),
                  },
                  { format: args.format },
                )
              }),
            )
            .command(
              "save <task>",
              "Validate and save full configuration; --dry-run previews only",
              (b) => {
                const flags = sourceFlags(taskArg(b)).option("dry-run", { type: "boolean", default: false })
                return kind === "merge"
                  ? mergeFlags(flags)
                  : flags.option("whole-db", {
                      type: "array",
                      string: true,
                      describe: "Source schemas/databases for whole-db mirror",
                    })
              },
              handle((args) => saveCdcConfiguration(kind, args)),
            )
            .command(
              "add-tables <task>",
              "Add new source/virtual tables; defaults to preview",
              (b) => {
                const flags = taskArg(b)
                  .option("file", { type: "string" })
                  .option("table", { type: "array", string: true })
                  .option("source-schema", { type: "string" })
                  .option("source-db", { type: "string" })
                  .option("dry-run", { type: "boolean", default: true })
                  .option("expected-revision", { type: "string" })
                  .option("request-id", { type: "string" })
                return kind === "merge" ? mergeFlags(flags) : flags
              },
              handle((args) => addTables(kind, args)),
            ),
          `task cdc ${kind}`,
        ),
    )
  }
  y = y
    .command(
      "show <task>",
      "Read CDC configuration",
      taskArg,
      handle(async (args) => {
        const sc = await getStudioContext(args),
          task = await cdcTask(sc, String(args.task), args.format)
        const paramList = (Array.isArray(task.detail.paramValueList) ? task.detail.paramValueList : []).map(record)
        success(
          {
            task_id: task.id,
            task_name: task.detail.dataFileName,
            configuration_state: task.content ? "configured" : "unconfigured",
            content: task.content ?? null,
            params: paramList.map((p) => ({
              key: p.paramKey,
              value: p.encrypt === true || p.encrypt === 1 ? "******" : (p.paramValue ?? null),
              ref: Number(p.ref ?? 0),
              ref_name: PARAM_REF_NAMES[Number(p.ref ?? 0)] ?? String(p.ref),
              paramType: p.paramType ?? "manual",
            })),
            studio_url: studioUrl(sc, task.id),
          },
          { format: args.format },
        )
      }),
    )
    .command(
      "status <task>",
      "Read saved, deployed and running state",
      taskArg,
      handle(async (args) => {
        const sc = await getStudioContext(args)
        await cdcTask(sc, String(args.task), args.format)
        await shared.status(args)
      }),
    )
    .command(
      "deploy <task>",
      "Publish the saved CDC definition",
      (b) => taskArg(b).option("yes", { alias: "y", type: "boolean", default: false }),
      handle(async (args) => {
        const sc = await getStudioContext(args)
        await cdcTask(sc, String(args.task), args.format)
        await shared.deploy(args)
      }),
    )
    .command(
      "start <task>",
      "Start CDC; choose startup mode and initial full-sync explicitly",
      (b) =>
        taskArg(b)
          .option("startup-mode", { type: "number", choices: [0, 1, 4], demandOption: true })
          .option("full-sync", { type: "boolean" })
          .option("config", { type: "string", describe: "Custom source positions JSON for startup-mode 4" })
          .option("snapshot-pool-size", { type: "number", default: 1 }),
      handle(async (args) => {
        const mode = Number(args["startup-mode"])
        if (mode === 0 && typeof args["full-sync"] !== "boolean")
          throw new Error("startup-mode 0 requires explicit --full-sync true|false")
        if (mode === 1 && args["full-sync"] !== undefined) throw new Error("Resume mode 1 must omit --full-sync")
        const positions = args.config
          ? z
              .array(
                z
                  .object({
                    datasourceId: z.union([z.string().min(1), z.number().int().positive()]),
                    startupMode: z.union([z.literal(2), z.literal(3)]),
                    startTimestamp: z.string().optional(),
                    file: z.string().optional(),
                    pos: z.string().optional(),
                  })
                  .strict()
                  .refine(
                    (x) => (x.startupMode === 2 ? !!x.startTimestamp : !!x.file && !!x.pos),
                    "Custom position is incomplete",
                  ),
              )
              .min(1)
              .parse(JSON.parse(String(args.config)))
          : undefined
        if ((mode === 4) !== !!positions) throw new Error("Only startup-mode 4 accepts and requires --config")
        const sc = await getStudioContext(args),
          task = await cdcTask(sc, String(args.task), args.format)
        if (!task.content) throw new Error("Save the CDC configuration first")
        if (!task.detail.cdcTaskId) throw new Error("Publish the task before starting")
        const res = await startCdcTask(sc, {
          fileId: task.id,
          updateBy: String(sc.userId),
          workspace: sc.workspaceName,
          startupMode: mode,
          snapshotTaskSwitch: args["full-sync"] === true ? 1 : 0,
          snapshotTaskPoolSize: positivePage(args["snapshot-pool-size"]),
          config: positions,
        })
        success({ task_id: task.id, action: "start", result: res.data }, { format: args.format })
      }),
    )
    .command(
      "stop <task>",
      "Stop the CDC process",
      taskArg,
      handle(async (args) => {
        const sc = await getStudioContext(args),
          t = await cdcTask(sc, String(args.task), args.format)
        const res = await stopCdcTask(sc, t.id, String(sc.userId), sc.workspaceName)
        success({ task_id: t.id, action: "stop", result: res.data }, { format: args.format })
      }),
    )
    .command(
      "offline <task>",
      "Take a pipeline offline to draft",
      taskArg,
      handle(async (args) => {
        const sc = await getStudioContext(args),
          t = await cdcTask(sc, String(args.task), args.format)
        const res = await offlineCdcTask(sc, t.id, String(sc.userId))
        success({ task_id: t.id, action: "offline", result: res.data }, { format: args.format })
      }),
    )
    .command(
      "list",
      "List CDC tasks",
      (b) =>
        b
          .option("name", { type: "string" })
          .option("status", { type: "number" })
          .option("page", { type: "number", default: 1 })
          .option("page-size", { type: "number", default: 20 }),
      handle(async (args) => {
        const page = positivePage(args.page),
          pageSize = positivePage(args["page-size"]),
          sc = await getStudioContext(args)
        const r = await listRealtimeTasks(sc, {
          projectId: sc.projectId,
          taskNameLike: args.name as string | undefined,
          taskStatus: args.status as number | undefined,
          page,
          pageSize,
        })
        success({ tasks: r.data }, { format: args.format, rowsKey: "tasks" })
      }),
    )
    .command(
      "lookup",
      "Find which realtime pipelines sync a source table, by datasource, database and table, across all tasks. One row per source table and pipeline; no rows means no task syncs it.",
      (b) =>
        b
          .option("datasource", { type: "string", demandOption: true, describe: "Source datasource name or ID" })
          .option("db", { type: "string", describe: "Source database (exact match)" })
          .option("schema", { type: "string", describe: "Source schema, PostgreSQL only (exact match)" })
          .option("table", { type: "string", demandOption: true, describe: "Source table name" })
          .option("match", {
            type: "string",
            choices: Object.keys(TABLE_MATCH_TYPES),
            default: "exact",
            describe: "How --table is matched: exact, like (contains), prefix or suffix",
          })
          .option("page", { type: "number", default: 1, describe: "Page index (default: 1)" })
          .option("page-size", { type: "number", default: 20, describe: "Page size (default: 20, max: 200)" }),
      handle(async (args) => {
        const format = args.format
        const page = args.page as number
        if (!Number.isSafeInteger(page) || page < 1) {
          error("INVALID_ARGUMENTS", "--page must be a positive integer", { format, exitCode: 2 })
          return
        }
        const pageSize = args["page-size"] as number
        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
          error("INVALID_ARGUMENTS", "--page-size must be between 1 and 200", { format, exitCode: 2 })
          return
        }
        const sc = await getStudioContext(args)
        const ds = await resolveDatasource(sc, String(args.datasource))
        const exact = (value: unknown) => (value ? { type: "MATCH" as const, value: String(value) } : undefined)
        const resp = await queryTasksByTable(sc, {
          datasourceId: ds.id,
          sourceDb: exact(args.db),
          sourceSchema: exact(args.schema),
          sourceTable: { type: TABLE_MATCH_TYPES[args.match as string]!, value: String(args.table) },
          page,
          pageSize,
        })
        const data = resp.data ?? {}
        const rows = (data.list ?? []).map((row) => ({
          task_id: row.taskPipelineId,
          task_name: row.taskName,
          pipeline_type: PIPELINE_TYPE_NAMES[Number(row.pipelineType)] ?? row.pipelineType,
          pipeline_status: row.pipelineStatus,
          datasource_id: row.datasourceId,
          source_db: row.sourceDb,
          source_schema: row.sourceSchema,
          source_table: row.sourceTable,
          target_db: row.targetDb,
          target_schema: row.targetSchema,
          target_table: row.targetTable,
          snapshot_task_status: row.snapshotTaskStatus,
        }))
        logOperation("task cdc lookup", { ok: true, rows: rows.length })
        success(rows, {
          format,
          aiMessage:
            rows.length === 0 && (data.total ?? 0) === 0
              ? `No pipeline syncs ${args.table} of datasource '${ds.name}' (id ${ds.id}).`
              : `Page ${args.page}, showing ${rows.length} of ${data.total ?? rows.length} rows (one per source table and pipeline) for datasource '${ds.name}' (id ${ds.id}).`,
        })
      }),
    )
  y = y.command("schedule", "Inspect or pause/resume scheduled launches", (g) => {
    for (const action of ["status", "pause", "resume"] as const)
      g = g.command(
        `${action} <task>`,
        `${action} CDC schedule`,
        taskArg,
        handle(async (args) => {
          const sc = await getStudioContext(args),
            task = await cdcTask(sc, String(args.task), args.format),
            r = await cdcScheduleDetail(sc, task.id)
          const schedulerId = Number(r.data.scheduleTaskId ?? r.data.taskId)
          if (!Number.isSafeInteger(schedulerId) || schedulerId <= 0)
            throw new Error("Scheduler ID is unavailable; schedule state is unknown")
          const res = action === "status" ? r : await setCdcSchedule(sc, schedulerId, action === "resume")
          success({ task_id: task.id, scheduler_id: schedulerId, action, result: res.data }, { format: args.format })
        }),
      )
    return commandGroup(g, "task cdc schedule")
  })
  y = y.command("table", "Inspect/control tables inside a pipeline", (g) => {
    g = g.command(
      "list <task>",
      "Read pipeline table IDs and states",
      (b) =>
        taskArg(b)
          .option("table", { type: "string" })
          .option("page", { type: "number", default: 1 })
          .option("page-size", { type: "number", default: 50 }),
      handle(async (args) => {
        const page = positivePage(args.page),
          pageSize = positivePage(args["page-size"]),
          sc = await getStudioContext(args),
          t = await cdcTask(sc, String(args.task), args.format),
          r = await listPipelineTables(sc, {
            fileId: t.id,
            table: args.table as string | undefined,
            schema: args.schema as string | undefined,
            page,
            pageSize,
          })
        success({ task_id: t.id, tables: r.data }, { format: args.format, rowsKey: "tables" })
      }),
    )
    for (const [action, fn] of Object.entries({
      start: startCdcTables,
      stop: stopCdcTables,
      resync: resyncCdcTables,
      pause: pauseCdcTables,
      recover: recoverCdcTables,
    }))
      g = g.command(
        `${action} <task>`,
        `${action} selected pipeline tables`,
        (b) => taskArg(b).option("table-ids", { type: "string", demandOption: true }),
        handle(async (args) => {
          const ids = requiredText("--table-ids", args["table-ids"])
            .split(",")
            .map((x) => {
              if (!/^\d+$/.test(x.trim())) throw new Error("Table IDs must be positive integers")
              return positivePage(Number(x))
            })
          const sc = await getStudioContext(args),
            t = await cdcTask(sc, String(args.task), args.format),
            r = await fn(sc, t.id, ids, sc.workspaceName)
          success({ task_id: t.id, action, table_ids: ids, result: r.data }, { format: args.format })
        }),
      )
    return commandGroup(g, "task cdc table")
  })
  return commandGroup(y, "task cdc")
}
