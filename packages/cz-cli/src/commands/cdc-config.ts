import { z } from "zod"

const text = z.string().trim().min(1)
const positive = z.number().int().positive().safe()
const filterValues = z.array(text).min(1)
const wireFilter = z
  .object({
    exact: filterValues.optional(),
    contain: filterValues.optional(),
    startWith: filterValues.optional(),
    match: filterValues.optional(),
    nonMatch: filterValues.optional(),
    exclude: filterValues.optional(),
  })
  .strict()
const friendlyFilter = z
  .object({
    condition: z.enum(["equals", "contains", "regex", "starts_with", "not_regex", "exclude"]),
    value: z.union([text, filterValues]),
  })
  .strict()
const filter = z.union([friendlyFilter, wireFilter])
const rule = z.object({ schema_filter: filter.optional(), table_filter: filter, db_filter: filter.optional() }).strict()
const extra = z
  .object({
    name: text,
    type: z.enum(["String", "int", "Bigint"]).default("String"),
    value: z.string().default(""),
    primary: z.boolean().default(false),
    nullable: z.boolean().default(false),
    fieldType: z.enum(["static", "system_param", "datasource_param"]).optional(),
  })
  .strict()
const extraInput = z.union([text, extra])
const scopes = z
  .object({ type: z.enum(["all", "source", "sink"]), tables: z.array(text).min(1).optional() })
  .strict()
  .refine(
    (x) => (x.type === "all" ? !x.tables : !!x.tables),
    "Non-all scopes require tables; all scopes cannot name tables",
  )
const transfer = z
  .object({ format: text, timeUnit: z.enum(["year", "month", "day", "hour", "minute"]), interval: positive.optional() })
  .strict()
const derived = z
  .object({
    mode: z.literal("derived").default("derived"),
    sourceCol: text,
    dataType: z.enum(["dateTime", "timestamp", "string", "originValue"]),
    partitionCol: text,
    unit: z.enum(["seconds", "millisecond"]).optional(),
    timeFormat: z.enum(["default", "custom"]).optional(),
    formatValue: text.optional(),
    timeZone: text.optional(),
    transfer: transfer.optional(),
    defaultValue: z.enum(["event_ts", "server_ts", "custom"]),
    nullValue: z.string().optional(),
  })
  .strict()
  .superRefine((x, c) => {
    const fail = (message: string) => c.addIssue({ code: "custom", message })
    if (x.dataType === "timestamp" && !x.unit) fail("Timestamp partitions require unit")
    if (x.dataType === "string" && (!x.timeFormat || (x.timeFormat === "custom" && !x.formatValue)))
      fail("String partitions require timeFormat and custom formatValue")
    if (x.dataType !== "originValue" && !x.transfer) fail("Time partitions require transfer")
    if (x.defaultValue === "custom" && x.nullValue === undefined) fail("Custom partition fallback requires nullValue")
    if (x.transfer) {
      const formats = {
        year: ["yyyy"],
        month: ["yyyyMM", "yyyy-MM"],
        day: ["yyyyMMdd", "yyyy-MM-dd"],
        hour: ["yyyyMMddHH", "yyyy-MM-dd HH"],
        minute: ["yyyyMMddHHmm", "yyyy-MM-dd HH:mm"],
      }
      if (!formats[x.transfer.timeUnit].includes(x.transfer.format)) fail("Partition format does not match timeUnit")
      if (
        x.transfer.interval !== undefined &&
        (x.transfer.timeUnit !== "minute" || ![1, 5, 10, 15, 20, 25, 30].includes(x.transfer.interval))
      )
        fail("Invalid minute interval")
    }
  })
const native = z
  .object({
    mode: z.literal("native"),
    sourceCol: text,
    configType: z.enum(["quick", "expression"]),
    partitionFunc: z.enum(["YEARS", "MONTHS", "DAYS", "HOURS"]).optional(),
    expression: text.optional(),
  })
  .strict()
  .refine(
    (x) => (x.configType === "quick" ? !!x.partitionFunc : !!x.expression),
    "Native partitions require a function or expression",
  )
  .transform((rule) => ({
    ...rule,
    expression: rule.expression ?? `${rule.partitionFunc}(\`${rule.sourceCol.replace(/`/g, "``")}\`)`,
  }))
export const partitionTemplateSchema = z
  .object({
    partitionName: text.max(200),
    partitionPkPosition: z.enum(["before", "after"]).default("after"),
    scopes,
    partitionRules: z.array(z.union([derived, native])).min(1),
  })
  .strict()
const blacklist = z
  .object({
    type: z.enum(["all", "table"]),
    columns: z.array(text).min(1),
    workspace: text.optional(),
    schema: text.optional(),
    table: text.optional(),
    datasourceId: positive.optional(),
    sourceSchema: text.optional(),
    sourceTable: text.optional(),
  })
  .strict()
  .refine((x) => x.type === "all" || (!!x.schema && !!x.table), "Table exclusions require schema and table")
const grouping = z.union([
  z.object({ strategy: z.literal("SIZE"), batchSize: positive.default(10), connections: positive.default(4) }).strict(),
  z
    .object({ strategy: z.literal("COUNT"), batchSize: positive.default(5000000), countThreshold: positive.default(4) })
    .strict(),
])
const naming = z
  .object({
    schema_mode: z.enum(["mirror", "specified", "custom"]).default("mirror"),
    schema_template: text.optional(),
    table_mode: z.enum(["mirror", "custom"]).default("mirror"),
    table_template: text.optional(),
  })
  .strict()
  .superRefine((x, c) => {
    for (const side of ["schema", "table"] as const) {
      if (x[`${side}_mode`] === "custom" && !x[`${side}_template`])
        c.addIssue({ code: "custom", message: `Custom ${side} naming requires a template` })
      if (x[`${side}_template`]) validateTemplate(x[`${side}_template`]!)
    }
  })
const slot = z
  .object({
    slotName: text,
    logicPlugin: z.enum(["pgoutput", "decoderbufs"]).default("pgoutput"),
    db: text,
    publicationName: text.optional(),
  })
  .strict()
const paramsSchema = z
  .object({
    task: z.record(text, text).optional(),
    workspace: z.array(text).min(1).optional(),
    task_group: z.array(text).min(1).optional(),
    flow: z.array(text).min(1).optional(),
  })
  .strict()
const common = {
  source_datasource_name: text,
  source_ds_type: z.union([z.enum(["mysql", "postgresql"]), z.literal(5), z.literal(7)]).optional(),
  sink_datasource_name: text,
  sink_schema: text.default("public"),
  vc: text.optional(),
  source_database: text.optional(),
  source_event_types: z
    .array(z.enum(["c", "u", "d", "t"]))
    .min(1)
    .default(["c", "u", "d"]),
  dirtyDataEnabled: z.boolean().default(false),
  sync_all_at_first: z.boolean().default(true),
  column: z
    .object({ extraCol: z.array(extraInput) })
    .strict()
    .optional(),
  partitionTemplate: z.array(partitionTemplateSchema).optional(),
  setting: z
    .object({ groupingStrategy: grouping.optional(), colBlackList: z.array(blacklist).optional() })
    .strict()
    .optional(),
  slot_configs: z.array(slot).min(1).optional(),
  params: paramsSchema.optional(),
}
const mirrorJob = z.object({ source_schema: text, source_table: text }).strict()
export const virtualTableSchema = z
  .object({
    target_schema: text.default("public"),
    target_table: text,
    rules: z.array(rule).min(1),
    extension_fields: z.array(extraInput).optional(),
  })
  .strict()
const mirror = z
  .object({
    ...common,
    sync_type: z.enum(["multi", "whole_db"]).default("multi"),
    source_schema: text.optional(),
    source_tables: z.array(text).min(1).optional(),
    source_dbs: z.array(text).min(1).optional(),
    jobs: z.array(mirrorJob).min(1).optional(),
    naming: naming.optional(),
  })
  .strict()
const merge = z.object({ ...common, virtual_tables: z.array(virtualTableSchema).min(1) }).strict()
export type CdcInput = z.infer<typeof mirror> | z.infer<typeof merge>
export type CdcParamsInput = z.infer<typeof paramsSchema>
export type VirtualTable = z.infer<typeof virtualTableSchema>
export type ExtraColumn = z.infer<typeof extra>
export interface Datasource {
  id: number
  name: string
  dsType: number
}
export interface CdcObject {
  namespace: string
  dataObject: string
  db?: string
  datasourceId?: number
  columns: unknown[]
}
export interface CdcJob {
  source: CdcObject
  sink: CdcObject
  columnMapping?: Record<string, string>
}
export interface PreviewColumn {
  name: string
  type: string
  primary: boolean
  index: number
  inputType: string
}
export interface MergePreview {
  target_schema: string
  target_table: string
  uuid: string
  sources: { namespace: string; dataObject: string; db?: string }[]
  columns: PreviewColumn[]
}
export interface CdcContent {
  templateKey: number
  userParams: Record<string, unknown>
  pipelineType: 1 | 2 | 3
  heterogeneous: boolean
  sourceConnection: {
    datasource: (Record<string, unknown> & { datasourceId: number; datasourceName: string; type: number })[]
    params: Record<string, unknown>
  }
  sinkConnection: {
    datasourceId: number
    datasourceName: string
    type: number
    syncMode: number
    params: Record<string, unknown>
  }
  sourceEventTypes: string[]
  jobs: CdcJob[]
  nameRule: { schema: Record<string, string>; table: Record<string, string> }
  setting: { groupingStrategy: z.infer<typeof grouping>; colBlackList?: z.infer<typeof blacklist>[] }
  column: { extraCol: ExtraColumn[] }
  dirtyDataEnabled: boolean
  syncAllAtFirst: boolean
  pipelineRule?: {
    virtualSchema: string
    virtualTable: string
    rule: ReturnType<typeof compileRules>
    tc: number
    columns: PreviewColumn[]
  }[]
  dbMirror?: { dbs: Record<string, unknown>[] }
  dynamicFlag?: boolean
  supportNoPK?: boolean
  partitionTemplate?: z.infer<typeof partitionTemplateSchema>[]
}

export function parseCdcInput(kind: "mirror" | "merge", value: unknown): CdcInput {
  const result = (kind === "mirror" ? mirror : merge).parse(value)
  if ("sync_type" in result) {
    if (result.sync_type === "whole_db") {
      if (!result.source_dbs?.length || result.jobs || result.source_tables || result.source_schema)
        throw new Error("whole_db requires source_dbs and cannot select individual tables")
    } else if (
      result.source_dbs ||
      !!result.jobs === !!result.source_tables ||
      (result.source_tables && !result.source_schema)
    )
      throw new Error("multi requires either jobs or source_schema plus source_tables")
  }
  const templates = result.partitionTemplate ?? []
  if (templates.some((t) => t.scopes.type === "all") && templates.length !== 1)
    throw new Error("An all-scope partition template cannot coexist with other templates")
  unique(
    templates.map((t) => t.partitionName),
    "partition names",
  )
  unique(
    templates.flatMap((t) => (t.scopes.tables ?? []).map((v) => `${t.scopes.type}:${v}`)),
    "partition scopes",
  )
  const paramSources = result.params
    ? ([
        ["task", Object.keys(result.params.task ?? {})],
        ["workspace", result.params.workspace ?? []],
        ["task_group", result.params.task_group ?? []],
        ["flow", result.params.flow ?? []],
      ] as const)
    : []
  const keySources = new Map<string, string[]>()
  for (const [source, keys] of paramSources)
    for (const key of keys) keySources.set(key, [...(keySources.get(key) ?? []), source])
  const conflicts = [...keySources].filter(([, sources]) => sources.length > 1)
  if (conflicts.length)
    throw new Error(
      `Parameter keys declared in multiple sources: ${conflicts
        .map(([key, sources]) => `'${key}' (${sources.join(", ")})`)
        .join("; ")}. Rename the keys so each parameter has exactly one source`,
    )
  return result
}

function unique(values: string[], label: string) {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`)
}
function validateTemplate(value: string) {
  if (value.replace(/\{(SOURCE_DATABASE|SOURCE_SCHEMA|SOURCE_TABLE)\}/g, "").match(/[{}]/))
    throw new Error("Unknown naming placeholder; use {SOURCE_DATABASE}, {SOURCE_SCHEMA}, or {SOURCE_TABLE}")
}
export function compileFilter(value: z.infer<typeof filter> | undefined): Record<string, string[]> {
  if (!value) return {}
  if ("condition" in value) {
    const key = {
      equals: "exact",
      contains: "contain",
      regex: "match",
      starts_with: "startWith",
      not_regex: "nonMatch",
      exclude: "exclude",
    }[value.condition]
    return { [key]: Array.isArray(value.value) ? value.value : [value.value] }
  }
  if (value.exact && value.exclude) throw new Error("exact and exclude cannot be combined")
  return value as Record<string, string[]>
}
export function compileRules(table: VirtualTable, sourceId: number) {
  return table.rules.map((r) => ({
    datasourceExpression: { exact: [sourceId] },
    dbExpression: compileFilter(r.db_filter),
    schemaExpression: compileFilter(r.schema_filter),
    tableExpression: compileFilter(r.table_filter),
  }))
}
const presets: Record<string, [string, string, string]> = {
  source_datasource: ["__datasourcename__", "DATASOURCE_NAME", "String"],
  source_server: ["__server__", "SERVER", "String"],
  source_database: ["__databasename__", "DATABASE_NAME", "String"],
  source_schema: ["__schemaname__", "SCHEMA_NAME", "String"],
  source_table: ["__tablename__", "TABLE_NAME", "String"],
  event_time: ["__eventts__", "EVENT_TS", "Bigint"],
  operation_type: ["__optype__", "OP_TYPE", "String"],
  server_sequence: ["__serverseq__", "SERVER_SEQ", "Bigint"],
}
export function compileExtras(values: z.infer<typeof extraInput>[]): ExtraColumn[] {
  const all = new Map<string, ExtraColumn>()
  for (const v of values) {
    const preset = typeof v === "string" ? (presets[v] ?? Object.values(presets).find((p) => p[0] === v)) : undefined
    if (typeof v === "string" && !preset) throw new Error(`Unknown extension preset: ${v}`)
    const x = extra.parse(
      typeof v === "string" ? { name: preset![0], type: preset![2], value: `{{${preset![1]}}}` } : v,
    )
    if (x.fieldType === "system_param" && !x.value.startsWith("${")) x.value = "${" + x.value + "}"
    const key = x.name.toLowerCase()
    const prior = all.get(key)
    if (prior) {
      if (JSON.stringify({ ...prior, name: key }) !== JSON.stringify({ ...x, name: key }))
        throw new Error(
          `Conflicting extension field '${x.name}': type, value, primary, nullable or fieldType differ. Rename the field.`,
        )
      continue
    }
    all.set(key, x)
  }
  return [...all.values()]
}
export function mirrorJobs(input: CdcInput): z.infer<typeof mirrorJob>[] {
  if (!("sync_type" in input) || input.sync_type === "whole_db") return []
  const jobs =
    input.jobs ?? input.source_tables!.map((source_table) => ({ source_schema: input.source_schema!, source_table }))
  unique(
    jobs.map((j) => `${j.source_schema}.${j.source_table}`),
    "source tables",
  )
  return jobs
}
export function mirrorTarget(content: Pick<CdcContent, "nameRule">, source: CdcObject): CdcObject {
  const render = (v: string) =>
    v
      .replace(/\{SOURCE_DATABASE\}/g, source.db ?? source.namespace)
      .replace(/\{SOURCE_SCHEMA\}/g, source.namespace)
      .replace(/\{SOURCE_TABLE\}/g, source.dataObject)
  const { schema, table } = content.nameRule
  return {
    namespace: schema.mode === "1" ? schema.nameSpace! : schema.mode === "3" ? render(schema.rule!) : source.namespace,
    dataObject: table.mode === "2" ? render(table.rule!) : source.dataObject,
    columns: [],
  }
}
export function mirrorNameRule(input: CdcInput): CdcContent["nameRule"] {
  if (!("sync_type" in input)) return { schema: { mode: "2" }, table: { mode: "1" } }
  const naming = input.naming
  if (!naming)
    return input.sync_type === "whole_db"
      ? {
          schema: { mode: "3", rule: "{SOURCE_DATABASE}" },
          table: { mode: "2", rule: "{SOURCE_DATABASE}_{SOURCE_TABLE}" },
        }
      : { schema: { mode: "2" }, table: { mode: "1" } }
  return {
    schema:
      naming.schema_mode === "specified"
        ? { mode: "1", nameSpace: input.sink_schema }
        : naming.schema_mode === "custom"
          ? { mode: "3", rule: naming.schema_template! }
          : { mode: "2" },
    table: naming.table_mode === "custom" ? { mode: "2", rule: naming.table_template! } : { mode: "1" },
  }
}
export function mirrorSource(
  job: { source_schema: string; source_table: string },
  sourceId: number,
  database?: string,
): CdcObject {
  return {
    namespace: job.source_schema,
    dataObject: job.source_table,
    datasourceId: sourceId,
    columns: [],
    ...(database ? { db: database } : {}),
  }
}
export function compileCdc(
  input: CdcInput,
  source: Datasource,
  sink: Datasource,
  database?: string,
  previews: MergePreview[] = [],
): CdcContent {
  if (![5, 7].includes(source.dsType) || sink.dsType !== 1)
    throw new Error("CDC supports MySQL/PostgreSQL sources and a Lakehouse target")
  if (source.dsType === 7 && !database) throw new Error("PostgreSQL physical database is required")
  if (source.dsType !== 7 && input.slot_configs) throw new Error("Replication slots only apply to PostgreSQL")
  const isMerge = "virtual_tables" in input
  const type = isMerge ? 2 : input.sync_type === "whole_db" ? 3 : 1
  const slots = input.slot_configs?.map((s) => ({ ...s, datasourceId: source.id, datasourceName: source.name }))
  if (slots?.some((s) => s.db !== database))
    throw new Error("Replication slot database differs from the source database")
  const content: CdcContent = {
    templateKey: 1,
    userParams: {},
    pipelineType: type,
    heterogeneous: false,
    sourceConnection: {
      datasource: [
        {
          datasourceId: source.id,
          datasourceName: source.name,
          type: source.dsType,
          ...(slots?.[0]
            ? {
                slotName: slots[0].slotName,
                logicPlugin: slots[0].logicPlugin,
                ...(slots[0].publicationName ? { publicationName: slots[0].publicationName } : {}),
              }
            : {}),
        },
      ],
      params: {
        readMode: source.dsType === 7 ? "WALs" : "BINLOG",
        dsType: source.dsType,
        operatorType: "source",
        heterogeneous: false,
        ...(slots ? { slots } : {}),
      },
    },
    sinkConnection: {
      datasourceId: sink.id,
      datasourceName: sink.name,
      type: 1,
      syncMode: 1,
      params: { dsType: 1, operatorType: "sink" },
    },
    sourceEventTypes: input.source_event_types,
    jobs: [],
    nameRule: mirrorNameRule(input),
    setting: {
      groupingStrategy: input.setting?.groupingStrategy ?? { strategy: "SIZE", batchSize: 10, connections: 4 },
      ...(input.setting?.colBlackList
        ? {
            colBlackList: input.setting.colBlackList.map((x) => ({
              ...x,
              columns: x.columns.map((c) => c.toLowerCase()),
            })),
          }
        : {}),
    },
    column: {
      extraCol: compileExtras([
        ...(input.column?.extraCol ?? []),
        ...(isMerge ? input.virtual_tables.flatMap((t) => t.extension_fields ?? []) : []),
      ]),
    },
    dirtyDataEnabled: input.dirtyDataEnabled,
    syncAllAtFirst: input.sync_all_at_first,
    ...(input.partitionTemplate ? { partitionTemplate: input.partitionTemplate } : {}),
  }
  if (isMerge) {
    unique(
      input.virtual_tables.map((t) => `${t.target_schema}.${t.target_table}`),
      "virtual tables",
    )
    content.supportNoPK = false
    content.dynamicFlag = false
    content.pipelineRule = input.virtual_tables.map((t) => {
      const p = previews.find((p) => p.target_schema === t.target_schema && p.target_table === t.target_table)
      if (!p || !p.sources.length || !p.columns.some((c) => c.primary))
        throw new Error(
          `A successful platform preview with primary keys is required for ${t.target_schema}.${t.target_table}`,
        )
      return {
        virtualSchema: t.target_schema,
        virtualTable: t.target_table,
        rule: compileRules(t, source.id),
        tc: p.sources.length,
        columns: p.columns,
      }
    })
    content.jobs = input.virtual_tables.map((t) => ({
      source: { namespace: t.target_schema, dataObject: t.target_table, columns: [] },
      sink: { namespace: t.target_schema, dataObject: t.target_table, columns: [] },
    }))
  } else {
    content.jobs = mirrorJobs(input).map((t) => {
      const s = mirrorSource(t, source.id, source.dsType === 7 ? database : undefined)
      return { source: s, sink: mirrorTarget(content, s), columnMapping: {} }
    })
    if (type === 3) {
      content.dynamicFlag = true
      content.dbMirror = {
        dbs: input.source_dbs!.map((namespace) => ({
          namespace,
          datasourceId: source.id,
          ...(source.dsType === 7 ? { db: database } : {}),
        })),
      }
    }
  }
  unique(
    content.jobs.map((j) => `${j.sink.namespace}.${j.sink.dataObject}`),
    "target tables",
  )
  for (const p of previews)
    for (const col of content.column.extraCol)
      if (p.columns.some((c) => c.name.toLowerCase() === col.name.toLowerCase()))
        throw new Error(`Extension '${col.name}' conflicts with a source column`)
  return content
}
