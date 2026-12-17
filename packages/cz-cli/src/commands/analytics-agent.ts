import { stat } from "node:fs/promises"
import { basename, posix, resolve } from "node:path"
import type { Argv } from "yargs"
import { createTraceparent, isRotatable, mergeHeaders } from "@clickzetta/sdk"
import type { GlobalArgs } from "../cli.js"
import { commandGroup } from "../command-group.js"
import { getProfileConfig, readAgentEndpoint } from "../connection/profile-store.js"
import { current } from "../connection/profile-context.js"
import { resolveConnectionConfig } from "../connection/config.js"
import { success, error, handledError, isHandledCliError, shouldColorize, renderOutput, EXIT_BIZ_ERROR, EXIT_USAGE_ERROR } from "../output/index.js"
import { formatMarkdown } from "../output/formatter.js"
import { getProfileAgentContext, getStudioContext, type StudioContext } from "./studio-context.js"
import { logOperation } from "../logger.js"

const ROUTES = {
  datasourceTypes: { method: "GET", path: "/open/api/v1/datasources/types" },
  datasourceSchema: { method: "GET", path: "/open/api/v1/datasources/schema" },
  datasourceList: { method: "GET", path: "/open/api/v1/datasources" },
  datasourceMeta: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}/meta` },
  datasourceBrowse: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}/browse` },
  datasourceSearchTables: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}/tables/search` },
  datasourceShowTable: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}/tables/${encodePath(argv["table-name"])}` },
  datasourceLoad: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}/load` },
  datasourceCreate: { method: "POST", path: "/open/api/v1/datasources" },
  datasourceUpdate: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}` },
  datasourceDelete: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/datasources/${encodePath(argv["datasource-id"])}` },
  simpleMetricList: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/list" },
  simpleMetricCreate: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/create" },
  simpleMetricPartialUpdate: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/partialUpdate" },
  simpleMetricUpdateDomains: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/updateDomains" },
  simpleMetricDelete: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/delete" },
  simpleMetricDetail: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/detail" },
  simpleMetricValidate: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/validate" },
  simpleMetricEnable: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/enable" },
  simpleMetricDisable: { method: "POST", path: "/open/api/v1/analytics-agent/metrics/disable" },
  answerBuilderCreate: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/create" },
  answerBuilderUpdate: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/update" },
  answerBuilderDelete: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/delete" },
  answerBuilderDetail: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/detail" },
  answerBuilderList: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/list" },
  answerBuilderValidate: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/validate" },
  answerBuilderEnable: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/enable" },
  answerBuilderDisable: { method: "POST", path: "/open/api/v1/analytics-agent/answer-builders/disable" },
  datagptEnabled: { method: "GET", path: "/open/api/v1/analytics-agent/datagpt/enabled" },
  domainList: { method: "GET", path: "/open/api/v1/analytics-agent/domains" },
  domainCreate: { method: "POST", path: "/open/api/v1/analytics-agent/domains" },
  domainUpdate: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}` },
  domainDetail: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}` },
  domainDelete: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}` },
  domainPromptGet: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/prompt` },
  domainPromptSet: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/prompt` },
  domainPromptClear: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/prompt` },
  domainTableAdd: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/tables` },
  domainTableRemove: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/tables/${encodePath(argv["table-id"])}` },
  domainJoinList: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/joins` },
  domainJoinApply: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/domains/${encodePath(argv["domain-id"])}/joins/apply` },
  tableSemanticsList: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/semantics` },
  tableSemanticsGet: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/semantics/${encodePath(argv["attr-id"])}` },
  tableSemanticsSet: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/semantics/${encodePath(argv["attr-id"])}` },
  tableSemanticsProp: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/semantics/${encodePath(argv["attr-id"])}/prop` },
  datasetDetail: { method: "GET", path: "/open/api/v1/analytics-agent/datasets/detail" },
  datasetList: { method: "POST", path: "/open/api/v1/analytics-agent/datasets/list" },
  datasetRefresh: { method: "POST", path: "/open/api/v1/analytics-agent/datasets/refresh", structuredHttpErrors: true },
  datasetUpdate: { method: "POST", path: "/open/api/v1/analytics-agent/datasets/update" },
  columnVirtualCompile: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/virtual-columns/compile` },
  columnVirtualSet: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/virtual-columns` },
  columnVirtualList: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/virtual-columns` },
  columnVirtualDelete: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/datasets/${encodePath(argv["dataset-id"])}/virtual-columns/${encodePath(argv["attr-id"])}` },
  knowledgeSpaceList: { method: "GET", path: "/open/api/v1/analytics-agent/knowledge/spaces" },
  knowledgeSpaceCreate: { method: "POST", path: "/open/api/v1/analytics-agent/knowledge/spaces" },
  knowledgeSpaceRename: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}` },
  knowledgeSpaceDelete: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}` },
  knowledgeFolderCreate: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/folders` },
  knowledgeNodeRename: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/${encodePath(argv["node-id"])}` },
  knowledgeNodeMove: { method: "PUT", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/${encodePath(argv["node-id"])}/move` },
  knowledgeNodeCopy: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/${encodePath(argv["node-id"])}/copy` },
  knowledgeNodeList: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes` },
  knowledgeNodeSearch: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/search` },
  knowledgeNodeSort: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/sort` },
  knowledgeNodeContent: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/${encodePath(argv["node-id"])}/content` },
  knowledgeNodeDelete: { method: "DELETE", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/${encodePath(argv["node-id"])}` },
  knowledgeNodeByPath: { method: "GET", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/by-path` },
  knowledgeUploadUrl: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/upload-url` },
  knowledgeUploadComplete: { method: "POST", path: (argv: Record<string, unknown>) => `/open/api/v1/analytics-agent/knowledge/spaces/${encodePath(argv["space-id"])}/nodes/${encodePath(argv["node-id"])}/upload-complete` },
  sessionList: { method: "POST", path: "/open/session/list" },
  sessionOpen: { method: "POST", path: "/open/session/open", openSessionAuth: true },
  sessionCreate: { method: "POST", path: "/open/session/safe_new", openSessionAuth: true },
  sessionDelete: { method: "POST", path: "/open/datagpt/deleteSession", openSessionAuth: true },
  sessionRun: { method: "POST", path: "/open/text2insight/query", openSessionAuth: true },
  sessionResult: { method: "POST", path: "/open/safe_question_poll", openSessionAuth: true },
  sessionStop: { method: "POST", path: "/open/text2insight/stop", openSessionAuth: true },
} as const

type AnalyticsRoute = {
  method: string
  path: string | ((argv: Record<string, unknown>) => string)
  tenantIdQuery?: boolean
  openSessionAuth?: boolean
  structuredHttpErrors?: boolean
}

interface AnalyticsRequestInfo {
  method: string
  path: string
  query: Record<string, string>
  tenantId: number | string
  status?: number
  requestId?: string
}

class AnalyticsHttpError extends Error {
  constructor(
    message: string,
    readonly request: AnalyticsRequestInfo,
    readonly businessError?: { code: string; data?: Record<string, unknown> },
  ) {
    super(message)
  }
}

class AnalyticsBusinessError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

function parseJsonObject(raw: string | undefined, fieldName: string, format?: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${fieldName} must be a JSON object`)
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    const message = `Invalid ${fieldName}: ${err instanceof Error ? err.message : String(err)}`
    if (format !== undefined) handledError("USAGE_ERROR", message, { format, exitCode: EXIT_USAGE_ERROR })
    throw new Error(message)
  }
}

function parseOptionalJsonObject(raw: string | undefined, fieldName: string): Record<string, unknown> | undefined {
  if (!raw) return undefined
  return parseJsonObject(raw, fieldName)
}

function validateAnswerBuilderMetricNames(dsl: Record<string, unknown>, format: string): void {
  const outputColumns = dsl.outputColumns
  if (!Array.isArray(outputColumns) || outputColumns.length === 0) {
    handledError("USAGE_ERROR", "--content outputColumns must include at least one non-empty metricName", { format, exitCode: EXIT_USAGE_ERROR })
  }
  const invalidIndex = (outputColumns as unknown[]).findIndex((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return true
    const metricName = (item as Record<string, unknown>).metricName
    return typeof metricName !== "string" || metricName.trim() === ""
  })
  if (invalidIndex >= 0) {
    handledError("USAGE_ERROR", `--content outputColumns[${invalidIndex}].metricName must be non-empty`, { format, exitCode: EXIT_USAGE_ERROR })
  }
}

async function readInlineOrFile(
  argv: Record<string, unknown>,
  key: "body" | "content" | "sql",
  format: string,
): Promise<string | undefined> {
  const inline = typeof argv[key] === "string" ? argv[key] : undefined
  const fileKey = `${key}-file`
  const file = typeof argv[fileKey] === "string" ? (argv[fileKey] as string).trim() : undefined
  if (inline !== undefined && file !== undefined) {
    return handledError("USAGE_ERROR", `Provide --${key} or --${fileKey}, not both`, { format })
  }
  if (file === "") return handledError("USAGE_ERROR", `--${fileKey} must be non-empty`, { format })
  if (!file) return inline
  if (!(await Bun.file(file).exists())) {
    return handledError("USAGE_ERROR", `--${fileKey} does not exist: ${file}`, { format })
  }
  return Bun.file(file).text()
}

// Resolve the answer-builder content DSL. File inputs avoid shell expansion of
// placeholders and preserve long JSON, SQL, quotes, and newlines verbatim.
async function resolveAnswerBuilderContent(argv: Record<string, unknown>, format: string, fallback?: unknown): Promise<string> {
  if (fallback !== undefined && typeof fallback !== "string") {
    return handledError("USAGE_ERROR", "body.content must be a JSON-encoded DSL string", { format, exitCode: EXIT_USAGE_ERROR })
  }
  const rawContent = await readInlineOrFile(argv, "content", format) ?? (typeof fallback === "string" ? fallback : undefined)
  const sql = await readInlineOrFile(argv, "sql", format)

  if (rawContent === undefined && sql === undefined) {
    handledError("USAGE_ERROR", "Provide --content (DSL JSON) or --sql.", { format, exitCode: EXIT_USAGE_ERROR })
  }

  let dsl: Record<string, unknown>
  try {
    dsl = rawContent ? parseJsonObject(rawContent, "--content") : {}
  } catch (err) {
    return handledError("USAGE_ERROR", err instanceof Error ? err.message : String(err), { format, exitCode: EXIT_USAGE_ERROR })
  }
  if (sql !== undefined) dsl.sql = sql
  validateAnswerBuilderMetricNames(dsl, format)
  return sql === undefined ? rawContent as string : JSON.stringify(dsl)
}

async function resolveAnswerBuilderBody(argv: Record<string, unknown>, format: string): Promise<Record<string, unknown>> {
  return parseJsonObject(await readInlineOrFile(argv, "body", format), argv["body-file"] === undefined ? "--body" : "--body-file", format)
}

// Syntax reference shown in the epilogue of answer-builder create/validate.
// Derived from hands-on authoring: the DSL shape, the ${placeholder} rule, the
// required+domain-unique metricName, and the window/CTE subquery-wrap trick.
const ANSWER_BUILDER_DSL_HELP = [
  "File input (recommended for long or structured values):",
  "  --content-file ./content.json --sql-file ./query.sql",
  "  --body-file ./request.json is also available for the base request object.",
  "  Do not combine an inline option with its matching file option.",
  "  File content is read verbatim, so SQL ${...} placeholders are not expanded by the shell.",
  "",
  "DSL (--content) structure:",
  "  {",
  '    "chartParams": [        // interactive inputs; reference in SQL as ${name}',
  '      {"name":"dims","type":"dimension","allowMulti":true,   // -> GROUP BY ${dims}',
  '       "fromTableRefs":[{"tableName":"cat.schema.table","columns":["region"]}]},',
  '      {"name":"filters","type":"filter","allowMulti":true,   // -> WHERE ${filters}',
  '       "fromTableRefs":[{"tableName":"cat.schema.table","columns":["channel"]}]}',
  "    ],",
  '    "outputColumns": [      // one per SELECT output column',
  '      {"name":"total_amt",           // MUST match the SQL AS alias',
  '       "metricName":"区域销售额",     // REQUIRED, and UNIQUE within the domain',
  '       "type":"decimal","stdTypeName":"double",  // type required; stdTypeName optional',
  '       "alias":["销售额"],            // optional display aliases',
  '       "description":"..."}           // optional',
  "    ],",
  '    "relatedTables": ["cat.schema.table", ...]   // every table the SQL touches',
  "  }",
  "  (Prefer --sql-file, or pass SQL via --sql instead of embedding it in --content.)",
  "",
  "Rules:",
  "  - Shell quoting: wrap --sql in single quotes so bash/zsh won't expand ${...} to empty",
  "    (an expanded placeholder yields `SELECT ,` -> CZLH-42000 at ','); or escape as \\${name}",
  "    inside double quotes. The ${...} must reach the CLI intact.",
  "  - Every ${name} in the SQL MUST have a matching chartParams entry, else CZLH-42000 syntax error.",
  "  - outputColumns[].metricName is REQUIRED and must be UNIQUE within the domain",
  "    (prefix generic names, e.g. 区域销售额 vs 行业销售额).",
  "  - Window/ROLLUP whose PARTITION BY / ORDER BY references a ${dims} column: compute in an",
  "    inner subquery with fixed column names, then `SELECT ${dims}, ...` in the outer query.",
  "  - Always run `answer-builder validate` (dry-run) before create.",
].join("\n")

const SESSION_SERIAL_CONCURRENCY_WARNING = [
  "同一个 session 内的问答必须串行：前一个问题完成后才能开始下一个。",
  "并行发问会报错：Analysis failed: Another question is currently being processed, please try again later。",
].join(" ")

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return value === undefined ? undefined : [String(value)]
  return value.map((item) => String(item))
}

function numberArray(value: unknown): number[] | undefined {
  const values = stringArray(value)
  if (!values) return undefined
  return values.map((item) => Number(item))
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function positiveIntegerValue(
  value: unknown,
  optionName: string,
  format: string,
): number | undefined {
  if (value === undefined) return undefined
  const parsed = numberValue(value)
  if (parsed !== undefined && Number.isInteger(parsed) && parsed > 0) return parsed
  handledError("USAGE_ERROR", `${optionName} must be a positive integer`, {
    format,
    exitCode: EXIT_USAGE_ERROR,
  })
}

function requiredPositiveIntegerValue(value: unknown, optionName: string, format: string): number {
  if (value === undefined) handledError("USAGE_ERROR", `${optionName} is required`, { format })
  return positiveIntegerValue(value, optionName, format) as number
}

function nonNegativeIntegerValue(
  value: unknown,
  optionName: string,
  format: string,
): number | undefined {
  if (value === undefined) return undefined
  const parsed = numberValue(value)
  if (parsed !== undefined && Number.isInteger(parsed) && parsed >= 0) return parsed
  handledError("USAGE_ERROR", `${optionName} must be a non-negative integer`, {
    format,
    exitCode: EXIT_USAGE_ERROR,
  })
}

function optionalPositiveIntegerArray(value: unknown, optionName: string, format: string): number[] | undefined {
  const values = numberArray(value)
  if (!values) return undefined
  if (values.length === 0) {
    handledError("USAGE_ERROR", `${optionName} must be followed by at least one positive integer`, {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  const invalidIndex = values.findIndex((item) => !Number.isInteger(item) || item <= 0)
  if (invalidIndex >= 0) {
    handledError("USAGE_ERROR", `${optionName}[${invalidIndex}] must be a positive integer`, {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  return values
}

function requiredPositiveIntegerArray(value: unknown, optionName: string, format: string): number[] {
  const values = optionalPositiveIntegerArray(value, optionName, format)
  if (!values) {
    handledError("USAGE_ERROR", `${optionName} is required and must be a positive integer`, {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  return values
}

function optionalPositiveIntegerJsonArray(raw: string | undefined, optionName: string, format: string): number[] | undefined {
  if (!raw) return undefined
  let parsed: unknown[] | undefined
  try {
    parsed = parseJsonArray(raw, optionName)
  } catch (err) {
    handledError("USAGE_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  return optionalPositiveIntegerArray(parsed, optionName, format)
}

// Resource bindings distinguish omission (retain/default) from [] (unbound).
function resourceDomainIds(value: unknown, format: string): number[] | null | undefined {
  if (value === undefined || value === null) return value
  const parsed = typeof value === "string" ? parseJsonArray(value, "--domain-ids", format) : value
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)) {
    return handledError("USAGE_ERROR", "--domain-ids (body.domainIds) must be a JSON array of positive integers", { format, exitCode: EXIT_USAGE_ERROR })
  }
  return parsed
}

function requiredPositiveIntegerJsonArray(raw: string | undefined, optionName: string, format: string): number[] {
  if (raw === undefined || raw.trim() === "") {
    handledError("USAGE_ERROR", `${optionName} is required and must be a JSON array of positive integers`, {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  const values = optionalPositiveIntegerJsonArray(raw, optionName, format)
  if (!values) {
    handledError("USAGE_ERROR", `${optionName} is required and must be a JSON array of positive integers`, {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  return values
}

const POSITIVE_ID_ARG_NAMES = new Set([
  "analysis-id",
  "attr-id",
  "dataset-id",
  "datasource-id",
  "domain-id",
  "metric-id",
  "node-id",
  "question-id",
  "session-id",
  "source-id",
  "space-id",
  "table-id",
])

const NON_NEGATIVE_ID_ARG_NAMES = new Set([
  "parent-id",
])

function validateAnalyticsIdArgs(argv: Record<string, unknown>, format: string): void {
  for (const [key, value] of Object.entries(argv)) {
    if (value === undefined || value === null) continue
    if (POSITIVE_ID_ARG_NAMES.has(key)) {
      if (Array.isArray(value)) {
        optionalPositiveIntegerArray(value, `--${key}`, format)
      } else {
        positiveIntegerValue(value, `--${key}`, format)
      }
      continue
    }
    if (NON_NEGATIVE_ID_ARG_NAMES.has(key)) {
      nonNegativeIntegerValue(value, `--${key}`, format)
    }
  }
}

function normalizeSessionTitle(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value.trim()
  return undefined
}

function resolveSessionCreateTitle(
  argv: Record<string, unknown>,
  body: Record<string, unknown>,
  format: string,
  fallbackTitle?: string,
  missingTitleMessage = "Session title is required when no question text is provided. Pass --title or --msg.",
): string {
  const title = normalizeSessionTitle(argv.title) ?? normalizeSessionTitle(body.title)
  if (title) return title

  const question = normalizeSessionTitle(argv.msg) ?? normalizeSessionTitle(body.msg) ?? normalizeSessionTitle(body.question)
  if (question) return question

  if (fallbackTitle) return fallbackTitle

  handledError(
    "USAGE_ERROR",
    missingTitleMessage,
    { format, exitCode: EXIT_USAGE_ERROR },
  )
}

function parseJsonArray(raw: string | undefined, fieldName: string, format?: string): unknown[] | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      throw new Error(`${fieldName} must be a JSON array`)
    }
    return parsed
  } catch (err) {
    const message = `Invalid ${fieldName}: ${err instanceof Error ? err.message : String(err)}`
    if (format !== undefined) handledError("USAGE_ERROR", message, { format, exitCode: EXIT_USAGE_ERROR })
    throw new Error(message)
  }
}

function parseStringList(raw: unknown, fieldName: string, allowEmpty = false): string[] | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined
  if (Array.isArray(raw)) {
    const values = raw.flatMap((item) => parseStringList(item, fieldName) ?? [])
    return values.length > 0 || (allowEmpty && raw.length === 0) ? values : undefined
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith("[")) {
      const parsed = parseJsonArray(trimmed, fieldName)
      const values = (parsed ?? []).map((item) => String(item).trim()).filter(Boolean)
      return values.length > 0 || (allowEmpty && parsed?.length === 0) ? values : undefined
    }
    const values = trimmed.split(",").map((item) => item.trim()).filter(Boolean)
    return values.length > 0 ? values : undefined
  }
  return [String(raw)]
}

function mergeBody(
  body: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return Object.entries(extra).reduce<Record<string, unknown>>(
    (result, [key, value]) => (value === undefined ? result : { ...result, [key]: value }),
    { ...body },
  )
}

function undefinedIfEmpty(value: Record<string, unknown>): Record<string, unknown> | undefined {
  return Object.keys(value).length === 0 ? undefined : value
}

function encodePath(value: unknown): string {
  return encodeURIComponent(String(value ?? ""))
}

function parseTablePath(path: string | undefined): { workspace?: string; schema?: string; tableName?: string } {
  if (!path) return {}
  const result: { workspace?: string; schema?: string; tableName?: string } = {}
  for (const segment of path.split("/")) {
    const colonIdx = segment.indexOf(":")
    if (colonIdx === -1) continue
    const key = segment.slice(0, colonIdx).toLowerCase()
    const value = segment.slice(colonIdx + 1)
    if (key === "workspace") result.workspace = value
    else if (key === "schema") result.schema = value
    else if (key === "table") result.tableName = value
  }
  return result
}

function requiredTableName(value: unknown, format: string): string {
  if (typeof value === "string" && value.trim() !== "") return value.trim()
  return handledError("USAGE_ERROR", "--table-name is required and must be non-empty; pass it directly or include table:<name> in --path", {
    format,
    exitCode: EXIT_USAGE_ERROR,
  })
}

function requiredName(value: unknown, optionName: string, format: string): string {
  if (typeof value === "string" && value.trim() !== "") return value.trim()
  return handledError("USAGE_ERROR", `${optionName} must be a non-empty string`, {
    format,
    exitCode: EXIT_USAGE_ERROR,
  })
}

// Validate the merged body so JSON inputs cannot bypass the name checks.
// Preserve omitted names on datasource/domain bodies, including partial updates.
function validateAnalyticsNames(route: AnalyticsRoute, body: Record<string, unknown>, format: string): void {
  if ([ROUTES.datasourceCreate, ROUTES.datasourceUpdate, ROUTES.domainCreate, ROUTES.domainUpdate].some((candidate) => candidate === route)) {
    if (Object.hasOwn(body, "name")) body.name = requiredName(body.name, "--name / body.name", format)
    return
  }
  if ([ROUTES.knowledgeSpaceCreate, ROUTES.knowledgeSpaceRename, ROUTES.knowledgeFolderCreate, ROUTES.knowledgeNodeRename,
    ROUTES.columnVirtualCompile, ROUTES.columnVirtualSet].some((candidate) => candidate === route)) {
    body.name = requiredName(body.name, "--name / body.name", format)
    return
  }
  if ([ROUTES.simpleMetricCreate, ROUTES.simpleMetricPartialUpdate, ROUTES.simpleMetricValidate].some((candidate) => candidate === route)) {
    if (route !== ROUTES.simpleMetricPartialUpdate || body.tableName != null) {
      body.tableName = requiredName(body.tableName, "--table-name / body.tableName", format)
    }
    if (route === ROUTES.simpleMetricPartialUpdate && body.names == null) return
    if (!Array.isArray(body.names) || body.names.length === 0) {
      handledError("USAGE_ERROR", "--name / body.names must contain at least one non-empty name", { format, exitCode: EXIT_USAGE_ERROR })
    }
    body.names = (body.names as unknown[]).map((name) => requiredName(name, "--name / body.names", format))
    return
  }
  if ([ROUTES.answerBuilderCreate, ROUTES.answerBuilderUpdate, ROUTES.answerBuilderValidate].some((candidate) => candidate === route)) {
    if (route !== ROUTES.answerBuilderUpdate || body.analysisName != null) {
      body.analysisName = requiredName(body.analysisName, "--analysis-name / body.analysisName", format)
    }
  }
  if (route === ROUTES.datasetUpdate && Object.hasOwn(body, "displayName")) {
    body.displayName = requiredName(body.displayName, "--name / body.displayName", format)
  }
}

/**
 * Parses a --join flag value into a DatasetJoinDTO-shaped object.
 * Format: <datasetId>:<tableName>.<attrCode>=<joinDatasetId>:<joinTableName>.<joinAttrCode>@<relation>
 * The dataset ID and table name on each side must be copied from the same API
 * record; table names must never be inferred from physical or display names.
 */
function parseJoinFlag(raw: string): Record<string, unknown> {
  const atIdx = raw.lastIndexOf("@")
  if (atIdx === -1) throw new Error(`Invalid --join value "${raw}": missing "@" before relation`)
  const relation = raw.slice(atIdx + 1)
  if (!["n:1", "1:1", "1:n"].includes(relation)) {
    throw new Error(`Invalid --join value "${raw}": relation must be one of n:1, 1:1, 1:n (got "${relation}")`)
  }
  const rest = raw.slice(0, atIdx)
  const eqIdx = rest.indexOf("=")
  if (eqIdx === -1) throw new Error(`Invalid --join value "${raw}": missing "=" between left and right side`)
  const left = rest.slice(0, eqIdx)
  const right = rest.slice(eqIdx + 1)

  function parseSide(side: string, label: string) {
    const colonIdx = side.indexOf(":")
    if (colonIdx === -1) throw new Error(`Invalid --join value "${raw}": ${label} missing ":"`)
    const datasetId = Number(side.slice(0, colonIdx))
    if (!Number.isInteger(datasetId) || datasetId <= 0) {
      throw new Error(`Invalid --join value "${raw}": ${label} datasetId must be a positive integer`)
    }
    const rest2 = side.slice(colonIdx + 1)
    const dotIdx = rest2.lastIndexOf(".")
    if (dotIdx === -1) throw new Error(`Invalid --join value "${raw}": ${label} missing "." between tableName and attrCode`)
    const tableName = rest2.slice(0, dotIdx)
    const attrCode = rest2.slice(dotIdx + 1)
    if (!tableName) throw new Error(`Invalid --join value "${raw}": ${label} tableName is empty`)
    if (!attrCode) throw new Error(`Invalid --join value "${raw}": ${label} attrCode is empty`)
    return { datasetId, tableName, attrCode }
  }

  const leftSide = parseSide(left, "left")
  const rightSide = parseSide(right, "right")
  return {
    datasetId: leftSide.datasetId,
    tableName: leftSide.tableName,
    attrCode: leftSide.attrCode,
    joinDatasetId: rightSide.datasetId,
    joinTableName: rightSide.tableName,
    joinAttrCode: rightSide.attrCode,
    relation,
  }
}

function reportJoinApply(response: unknown, requestedCount: number, format: string, timeMs: number) {
  const data = response && typeof response === "object" && !Array.isArray(response)
    ? response as Record<string, unknown>
    : {}
  const summary = { ...data, requestedCount }
  // Responses without per-item results cannot establish applied counts.
  if (data.results === undefined) {
    success({ ...summary, status: "unverified" }, {
      format, timeMs,
      aiMessage: "Server did not return per-item results. Verify with analytics-agent domain joins list --domain-id <id>.",
    })
    return
  }
  const results = Array.isArray(data.results) ? data.results : []
  const valid = Array.isArray(data.results) && results.length === requestedCount
    && results.every((result: unknown) => {
      if (!result || typeof result !== "object") return false
      const item = result as Record<string, unknown>
      return typeof item.index === "number" && Number.isInteger(item.index)
        && item.index >= 0 && item.index < requestedCount
        && typeof item.status === "string" && ["applied", "already_exists", "rejected"].includes(item.status)
    })
    && new Set(results.map((item) => item.index)).size === requestedCount
  if (!valid) {
    error("JOIN_APPLY_RESULT_MISMATCH", "Server results do not cover every submitted join exactly once with a recognized status. Verify with domain joins list before retrying.", {
      format, extra: { data: { ...summary, status: "unverified" }, time_ms: timeMs },
    })
    return
  }
  const appliedCount = results.filter((item) => item.status === "applied").length
  const alreadyExistsCount = results.filter((item) => item.status === "already_exists").length
  const rejectedCount = results.filter((item) => item.status === "rejected").length
  const counts = { ...summary, appliedCount, alreadyExistsCount, rejectedCount }
  if (data.submittedCount !== undefined && data.submittedCount !== appliedCount) {
    error("JOIN_APPLY_RESULT_MISMATCH", "Server submittedCount does not match the number of applied results. Verify with domain joins list before retrying.", {
      format, extra: { data: { ...counts, status: "unverified" }, time_ms: timeMs },
    })
    return
  }
  if (rejectedCount > 0) {
    error("JOIN_APPLY_REJECTED", `${rejectedCount} of ${requestedCount} joins rejected; ${appliedCount} applied, ${alreadyExistsCount} already existed. See data.results for indexes and reasons. The CLI does not send a rollback request.`, {
      format, extra: { data: { ...counts, status: "partial_failure" }, time_ms: timeMs },
    })
    return
  }
  success({ ...counts, status: "ok" }, { format, timeMs })
}

function parseLooseJsonValue(raw: string): unknown {
  const value = raw.trim()
  if (value === "true") return true
  if (value === "false") return false
  if (value === "null") return null
  if (value.startsWith("{") || value.startsWith("[") || value.startsWith("\"")) {
    try {
      return JSON.parse(value)
    } catch {
      return raw
    }
  }
  return raw
}

async function resolveTableSemanticsSetBody(argv: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body = typeof argv.body === "string" ? argv.body : undefined
  const bodyFile = typeof argv["body-file"] === "string" ? argv["body-file"].trim() : undefined
  if (body !== undefined && bodyFile !== undefined) throw new Error("Provide --body or --body-file, not both")
  if (bodyFile === "") throw new Error("--body-file must be non-empty")
  if (bodyFile && !(await Bun.file(bodyFile).exists())) throw new Error(`--body-file does not exist: ${bodyFile}`)

  return mergeBody(parseJsonObject(bodyFile ? await Bun.file(bodyFile).text() : body, bodyFile ? "--body-file" : "--body"), {
    alias: typeof argv.alias === "string" ? parseJsonArray(argv.alias, "--alias") : undefined,
    description: argv.description,
    semanticType: argv["semantic-type"],
    semanticTypeProperties: typeof argv["semantic-type-properties"] === "string"
      ? parseOptionalJsonObject(argv["semantic-type-properties"], "--semantic-type-properties")
      : undefined,
    intendedTypes: typeof argv["intended-types"] === "string" ? parseJsonArray(argv["intended-types"], "--intended-types") : undefined,
    hidden: argv.hidden,
    dimension: argv.dimension,
    index: argv.index,
    dictCode: argv["dict-code"],
  })
}

function pickTableSemanticsFields(value: unknown): Record<string, unknown> {
  const item = value && typeof value === "object" ? value as Record<string, unknown> : {}
  return {
    attrId: item.attrId,
    datasetId: item.datasetId,
    attrCode: item.attrCode,
    alias: item.alias,
    description: item.description,
    semanticType: item.semanticType,
    semanticTypeProperties: item.semanticTypeProperties,
    intendedTypes: item.intendedTypes,
    hidden: item.hidden,
    dimension: item.dimension,
    index: item.index,
    dictCode: item.dictCode,
  }
}

function resolveColumnVirtualBody(argv: Record<string, unknown>): Record<string, unknown> {
  return mergeBody(parseJsonObject(typeof argv.body === "string" ? argv.body : undefined, "--body"), {
    name: argv.name,
    type: argv.type,
    expression: argv.expression,
    logicRule: argv["logic-rule"],
  })
}

function resolveColumnVirtualDatasetId(argv: Record<string, unknown>): number | undefined {
  return typeof argv["dataset-id"] === "number" ? argv["dataset-id"] : undefined
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function requiredDatasourceConnectionOption(
  value: unknown,
  optionName: string,
  format: string,
): string {
  const result = trimmedString(value)
  if (!result) {
    handledError("USAGE_ERROR", `${optionName} is required`, {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  return result
}

function buildLakehouseJdbcUrl(
  service: string,
  instance: string,
  workspace: string,
  schema: string,
  vcluster: string,
  format: string,
): string {
  // Service profiles usually store a host, but accepting an optional protocol
  // and /api suffix makes the flag usable with values copied from connection
  // settings without duplicating that transport detail in the JDBC URL.
  const protocol = /^([a-z][a-z\d+.-]*):\/\//i.exec(service)?.[1]?.toLowerCase()
  if (protocol && protocol !== "http" && protocol !== "https") {
    handledError("USAGE_ERROR", "--connection-service may use only http:// or https://", {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  const withoutProtocol = service.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
  const slashIndex = withoutProtocol.indexOf("/")
  const host = slashIndex < 0 ? withoutProtocol : withoutProtocol.slice(0, slashIndex)
  const suffix = slashIndex < 0 ? "" : withoutProtocol.slice(slashIndex)
  if (!host) {
    handledError("USAGE_ERROR", "--connection-service must include a service host", {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }

  const query = new URLSearchParams({ schema, virtualCluster: vcluster })
  return `jdbc:clickzetta://${instance}.${host}${suffix}/${encodeURIComponent(workspace)}?${query.toString()}`
}

function resolveDatasourceConnectionFromProfile(
  argv: Record<string, unknown>,
  format: string,
): Record<string, unknown> {
  const profileName = typeof argv.profile === "string" ? argv.profile : current()
  const profile = getProfileConfig(profileName)
  if (!profile) {
    handledError(
      "USAGE_ERROR",
      profileName
        ? `Profile '${profileName}' was not found; configure it before using --connection-from-profile`
        : "No local profile is available; configure a profile or pass --profile before using --connection-from-profile",
      { format, exitCode: EXIT_USAGE_ERROR },
    )
  }

  const username = requiredDatasourceConnectionOption(profile?.username, "profile username", format)
  const password = requiredDatasourceConnectionOption(profile?.password, "profile password", format)
  const service = requiredDatasourceConnectionOption(profile?.service, "profile service", format)
  const instance = requiredDatasourceConnectionOption(profile?.instance, "profile instance", format)
  const workspace = requiredDatasourceConnectionOption(profile?.workspace, "profile workspace", format)
  const schema = requiredDatasourceConnectionOption(profile?.schema, "profile schema", format)
  const vcluster = requiredDatasourceConnectionOption(profile?.vcluster, "profile vcluster", format)
  const jdbcUrl = buildLakehouseJdbcUrl(service, instance, workspace, schema, vcluster, format)
  return { username, password, jdbcUrl, apVc: vcluster }
}

function resolveDatasourceCreateConnection(
  argv: Record<string, unknown>,
  format: string,
): Record<string, unknown> | undefined {
  const connection = parseOptionalJsonObject(
    typeof argv.connection === "string" ? argv.connection : undefined,
    "--connection",
  )
  const bodyProvided = typeof argv.body === "string" && argv.body.trim() !== ""
  const values = {
    jdbcUrl: trimmedString(argv["jdbc-url"]),
    username: trimmedString(argv["connection-username"]),
    password: trimmedString(argv["connection-password"]),
    apVc: trimmedString(argv["ap-vc"]),
    service: trimmedString(argv["connection-service"]),
    instance: trimmedString(argv["connection-instance"]),
    workspace: trimmedString(argv["connection-workspace"]),
    schema: trimmedString(argv["connection-schema"]),
    vcluster: trimmedString(argv["connection-vcluster"]),
  }
  const hasSimplifiedOptions = Object.values(values).some((value) => value !== undefined)
  const fromProfile = argv["connection-from-profile"] === true
  if (fromProfile) {
    if (connection !== undefined || bodyProvided || hasSimplifiedOptions) {
      handledError(
        "USAGE_ERROR",
        "Use --connection-from-profile by itself; do not combine it with --connection/--body or other datasource connection options",
        { format, exitCode: EXIT_USAGE_ERROR },
      )
    }
    return resolveDatasourceConnectionFromProfile(argv, format)
  }
  if (!hasSimplifiedOptions) return connection

  if (connection !== undefined || bodyProvided) {
    handledError(
      "USAGE_ERROR",
      "Use either --connection/--body or the simplified datasource connection options, not both",
      { format, exitCode: EXIT_USAGE_ERROR },
    )
  }

  const hasJdbcUrl = values.jdbcUrl !== undefined
  const splitValues = [values.service, values.instance, values.workspace, values.schema, values.vcluster]
  const hasSplitFields = splitValues.some((value) => value !== undefined)
  if (hasJdbcUrl && hasSplitFields) {
    handledError(
      "USAGE_ERROR",
      "--jdbc-url cannot be combined with --connection-service/--connection-instance/--connection-workspace/--connection-schema/--connection-vcluster",
      { format, exitCode: EXIT_USAGE_ERROR },
    )
  }
  if (!hasJdbcUrl && !hasSplitFields) {
    handledError(
      "USAGE_ERROR",
      "Provide --jdbc-url or all of --connection-service, --connection-instance, --connection-workspace, --connection-schema, and --connection-vcluster",
      { format, exitCode: EXIT_USAGE_ERROR },
    )
  }

  const username = requiredDatasourceConnectionOption(values.username, "--connection-username", format)
  const password = requiredDatasourceConnectionOption(values.password, "--connection-password", format)

  if (hasJdbcUrl) {
    const jdbcUrl = requiredDatasourceConnectionOption(values.jdbcUrl, "--jdbc-url", format)
    if (!/^jdbc:[^:]+:\/\//i.test(jdbcUrl)) {
      handledError("USAGE_ERROR", "--jdbc-url must be a JDBC URL such as jdbc:clickzetta://...", {
        format,
        exitCode: EXIT_USAGE_ERROR,
      })
    }
    return mergeBody({}, {
      username,
      password,
      jdbcUrl,
      apVc: values.apVc,
    })
  }

  if (values.apVc !== undefined) {
    handledError("USAGE_ERROR", "--ap-vc is only valid with --jdbc-url", {
      format,
      exitCode: EXIT_USAGE_ERROR,
    })
  }
  const service = requiredDatasourceConnectionOption(values.service, "--connection-service", format)
  const instance = requiredDatasourceConnectionOption(values.instance, "--connection-instance", format)
  const workspace = requiredDatasourceConnectionOption(values.workspace, "--connection-workspace", format)
  const schema = requiredDatasourceConnectionOption(values.schema, "--connection-schema", format)
  const vcluster = requiredDatasourceConnectionOption(values.vcluster, "--connection-vcluster", format)
  const jdbcUrl = buildLakehouseJdbcUrl(service, instance, workspace, schema, vcluster, format)
  return { username, password, jdbcUrl, apVc: vcluster }
}

function pickDomainPromptFields(value: unknown): Record<string, unknown> {
  const item = value && typeof value === "object" ? value as Record<string, unknown> : {}
  return {
    domainId: item.domainId,
    prompt: item.prompt ?? null,
  }
}

function normalizeEndpoint(value: string): string {
  return value.replace(/\/+$/, "")
}

function routePath(route: AnalyticsRoute, argv: Record<string, unknown>): string {
  return typeof route.path === "string" ? route.path : route.path(argv)
}

function buildUrl(
  endpoint: string,
  route: AnalyticsRoute,
  argv: Record<string, unknown>,
  query: Record<string, unknown>,
  tenantId: number | string,
): string {
  const url = new URL(normalizeEndpoint(endpoint) + routePath(route, argv))
  Object.entries({ ...(route.tenantIdQuery === false ? {} : { tenantId }), ...query }).forEach(([key, value]) => {
    if (value !== undefined) url.searchParams.set(key, String(value))
  })
  return url.toString()
}

function requestInfo(
  url: string,
  route: AnalyticsRoute,
  argv: Record<string, unknown>,
  tenantId: number | string,
  status?: number,
  requestId?: string,
): AnalyticsRequestInfo {
  return {
    method: route.method,
    path: routePath(route, argv),
    query: Object.fromEntries(new URL(url).searchParams.entries()),
    tenantId,
    ...(status !== undefined ? { status } : {}),
    ...(requestId ? { requestId } : {}),
  }
}

function responseRequestId(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    return typeof parsed.requestId === "string" ? parsed.requestId : undefined
  } catch {
    return undefined
  }
}

interface ResolvedContext {
  endpoint: string
  studio: StudioContext
  refresh?: () => Promise<void>
  /** One refresh per context, not per request: a context is shared by whole
   *  flows (poll loops, pagination, upload handshakes), and a per-request flag
   *  would let every 401 in a 360 s poll rotate the refresh token again. */
  refreshed?: boolean
  /** The tenant a request has already succeeded under. A refresh can swap
   *  identity (see `refresh` below), which moves the tenant — mid-flow that
   *  would silently retarget the rest of the flow at a different tenant. */
  committedTenantId?: number | string
  /** Set when a refresh moved this context to another tenant mid-flow. Every
   *  later request on the context fails with it, so a caller that catches
   *  per-item failures cannot finish the flow under the wrong identity. */
  abandoned?: AnalyticsHttpError
}

/**
 * Whether a refresh has anything to re-exchange: an OAuth token store, a PAT, or
 * username+password. Gating on "not a cookie" alone is not enough — a profile
 * carrying only an [agent] block reaches `fetchToken` with empty credentials and
 * spends ~6 s of login retries to arrive back at the same 401. Mirrors the SDK's
 * own `hasLoginCredentials` guard, which is private to auth/token.ts.
 */
/**
 * Whether the response says the credential was rejected. The gateway answers an
 * expired token with HTTP 401, but this backend also reports failures as HTTP 200
 * with `success: false` and a code in the envelope (see extractBusinessError), so
 * an envelope code of "401" counts too. Keyed on the structured code only — never
 * on message prose, which is localized.
 */
function authRejected(response: Response, text: string): boolean {
  if (response.status === 401) return true
  if (!response.ok || !text) return false
  try {
    return extractBusinessError(JSON.parse(text))?.code === "401"
  } catch {
    return false
  }
}

async function resolveAnalyticsContext(argv: Record<string, unknown>): Promise<ResolvedContext> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const endpoint = readAgentEndpoint(typeof argv.profile === "string" ? argv.profile : undefined)
  if (!endpoint) {
    handledError(
      "NO_ANALYSIS_AGENT_ENDPOINT",
      "No analysis agent endpoint can be resolved for the active profile. Configure profiles.<name>.service or set profiles.<name>.analysis_agent_endpoint explicitly.",
      {
        format,
        extra: {
          next_steps: [
            "cz-cli profile update <profile> service <service-host>",
            "cz-cli profile update <profile> analysis_agent_endpoint <URL>",
            "cz-cli profile create <name> ... --service <service-host>",
          ],
        },
      },
    )
  }
  const profileAgent = getProfileAgentContext(argv)
  const context: ResolvedContext = {
    endpoint: endpoint!,
    studio: profileAgent ?? (await getStudioContext(argv, { allowMissingWorkspace: true })),
  }
  // WHAT the server rejected decides the remedy, and the TokenSource already
  // encodes it: `rotate()` returns undefined for an identity with no rotation path
  // (a cookie-pinned profile) and rotates for OAuth/PAT/password. Asking the source
  // replaces a local copy of that policy — which re-implemented the SDK's private
  // `hasLoginCredentials` and was exactly the kind of second copy this seam exists
  // to remove.
  //
  // A [profiles.<n>.agent] token is hand-pasted into profiles.toml and is not the
  // profile's SDK credential at all, so its source reports "cannot rotate" and the
  // remedy is simply to authenticate the way the profile normally does — a
  // deliberate switch to the profile's own login, without spending a refresh-token
  // rotation on a token that was never the problem.
  //
  // Rebuilding the studio context stays either way: tenantId and workspace are
  // re-resolved by the login, not by the rotation.
  //
  // Both branches need the profile to be able to authenticate at all: the [agent]
  // remedy is "log in the way this profile normally does", which a profile carrying
  // no credential and no persisted token cannot do. `isRotatable` is the SDK's own
  // predicate — the same one `connectionTokenSource.rotate` consults — so this stays
  // one implementation rather than a local copy of it.
  const config = resolveConnectionConfig(argv)
  if (isRotatable(config)) {
    const tokens = context.studio.tokens
    context.refresh = async () => {
      if (profileAgent === undefined) {
        const rejected = await tokens.get()
        if (!(await tokens.rotate(rejected))) throw new Error("this profile's credential cannot be rotated")
      }
      context.studio = await getStudioContext(argv, { allowMissingWorkspace: true })
    }
  }
  return context
}

async function requestAnalytics(
  argv: Record<string, unknown>,
  route: AnalyticsRoute,
  body: Record<string, unknown>,
  query: Record<string, unknown> = {},
  ctx?: ResolvedContext,
): Promise<unknown> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  validateAnalyticsIdArgs(argv, format)
  validateAnalyticsNames(route, body, format)
  const context = ctx ?? await resolveAnalyticsContext(argv)
  const endpoint = context.endpoint
  if (context.abandoned) throw context.abandoned
  let refreshError: unknown
  // One budget for the whole call, not one per attempt: the point of the ceiling
  // is how long the caller waits. Rebuilding it after a refresh would hand a
  // single requestAnalytics up to 2x300 s, which session run's poll deadline —
  // checked only between requests — cannot claw back.
  const signal = AbortSignal.timeout(300_000)
  while (true) {
    const studio = context.studio
    // Rebuilt per attempt: a refresh replaces `studio` wholesale, tenantId
    // included, and buildUrl puts that tenant in the query string.
    const url = buildUrl(endpoint, route, argv, query, studio.tenantId)
    // AIGW is reached with its own fetch (different host and header shape), so the
    // credential is resolved from the context's source here rather than by the SDK
    // transport. Asking the source — not caching a token on the context — is what
    // keeps this path in step with the rest.
    const credential = await studio.tokens.get()
    const headers = mergeHeaders(
      {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-clickzetta-token": credential.token,
        Authorization: credential.token,
        traceparent: createTraceparent(),
        userId: String(studio.userId),
        instanceId: String(studio.instanceId),
        accountId: String(studio.tenantId),
        tenantId: String(studio.tenantId),
        instanceName: studio.instanceName,
        workspaceName: studio.workspaceName,
        workspaceId: String(studio.workspaceId),
        projectId: String(studio.projectId),
      },
      studio.customHeaders,
    )
    const requestBody = route.openSessionAuth
      ? mergeBody(body, { tenantId: studio.tenantId, userId: studio.userId, loginToken: credential.token })
      : body
    const response = await fetch(url, {
      method: route.method,
      headers,
      ...(route.method === "GET" ? {} : { body: JSON.stringify(requestBody) }),
      signal,
    })
    const text = await response.text()
    if (authRejected(response, text) && !context.refreshed && context.refresh) {
      context.refreshed = true
      try {
        await context.refresh()
      } catch (err) {
        // The refresh itself failed (network, revoked refresh token, workspace
        // lookup). The 401 stays the primary diagnosis, but the refresh error
        // carries the recovery step (`auth login`), so report both.
        refreshError = err
      }
      // A refresh that swaps identity mid-flow would send the remaining requests
      // to a different tenant than the ones already answered — the poll loop
      // would wait out its deadline on a questionId the new tenant never minted,
      // and a batch loop would apply writes to whatever holds those ids over
      // there. Abandoning the CONTEXT (not just this request) is what makes it
      // safe: callers like runBatchStatusChange catch per-target failures and
      // keep going, so a throw alone would not stop the flow.
      if (
        refreshError === undefined &&
        context.committedTenantId !== undefined &&
        context.studio.tenantId !== context.committedTenantId
      ) {
        context.abandoned = new AnalyticsHttpError(
          `HTTP 401: the credential expired mid-flow and the refreshed session belongs to tenant ${context.studio.tenantId}, not ${context.committedTenantId} which this command started under. Re-run the command to continue under the new session.`,
          requestInfo(url, route, argv, studio.tenantId, response.status, responseRequestId(text)),
        )
        context.refresh = undefined
        throw context.abandoned
      }
      if (refreshError === undefined) continue
    }
    if (!response.ok) {
      const detail = refreshError instanceof Error ? refreshError.message : refreshError ? String(refreshError) : undefined
      if (route.structuredHttpErrors) {
        const payload = parseLooseJsonValue(text)
        const businessError = extractBusinessError(payload)
        if (businessError) {
          const data = (payload as Record<string, unknown>).data
          const result = data && typeof data === "object" && !Array.isArray(data)
            ? data as Record<string, unknown>
            : undefined
          const requestId = typeof result?.requestId === "string" ? result.requestId : responseRequestId(text)
          throw new AnalyticsHttpError(
            `HTTP ${response.status}: ${businessError.message}${detail ? `\nToken refresh also failed: ${detail}` : ""}`,
            requestInfo(url, route, argv, studio.tenantId, response.status, requestId),
            { code: businessError.code, data: result },
          )
        }
      }
      throw new AnalyticsHttpError(
        `HTTP ${response.status}: ${text.slice(0, 500)}${detail ? `\nToken refresh also failed: ${detail}` : ""}`,
        requestInfo(url, route, argv, studio.tenantId, response.status, responseRequestId(text)),
      )
    }
    context.committedTenantId ??= studio.tenantId
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch (err) {
      throw new Error(`Invalid JSON response: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

async function requestAnalyticsData(
  argv: Record<string, unknown>,
  route: AnalyticsRoute,
  body: Record<string, unknown>,
  query: Record<string, unknown> = {},
  ctx?: ResolvedContext,
): Promise<unknown> {
  const payload = await requestAnalytics(argv, route, body, query, ctx)
  const bizErr = extractBusinessError(payload)
  if (bizErr) {
    throw new AnalyticsBusinessError(bizErr.code, bizErr.message)
  }
  return unwrapResponse(payload)
}

function unwrapResponse(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload
  const data = (payload as Record<string, unknown>).data
  return data ?? payload
}

interface PageInfo {
  total: number
  page_num: number
  page_size: number
  page_count: number
  has_more: boolean
}

// The backend list envelope carries total/pageNum/pageSize/pageCount alongside
// `data`. unwrapResponse() keeps only `data`, so `count` (= data.length) reflects
// the current page, not the total — hiding that more pages exist. Extract the
// pagination fields so list commands can surface them and warn on truncation.
function extractPageInfo(payload: unknown): PageInfo | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined
  const p = payload as Record<string, unknown>
  const total = numberValue(p.total)
  const pageNum = numberValue(p.pageNum)
  const pageSize = numberValue(p.pageSize)
  const pageCount = numberValue(p.pageCount)
  if (total === undefined || pageSize === undefined) return undefined
  const num = pageNum ?? 1
  const count = pageCount ?? (pageSize > 0 ? Math.ceil(total / pageSize) : 1)
  return { total, page_num: num, page_size: pageSize, page_count: count, has_more: num < count }
}

/**
 * Analytics Agent can use `success: false` inside an envelope to signal
 * business errors, including with HTTP 200.
 *
 * The response can be either:
 *   - `{data: {code, message, success: false, ...}}` (domain/datasource APIs)
 *   - `{code, message, success: false, ...}` (already unwrapped by some routes)
 */
function extractBusinessError(payload: unknown): { code: string; message: string } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>

  // Case 1: top-level envelope — {data: {success: false, code, message}}
  const inner = p.data
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    const d = inner as Record<string, unknown>
    if (d.success === false) {
      return {
        code: typeof d.code === "string" ? d.code : "ANALYTICS_AGENT_ERROR",
        message: typeof d.message === "string" ? d.message : "Unknown error",
      }
    }
  }

  // Case 2: already-unwrapped — {success: false, code, message}
  if (p.success === false) {
    return {
      code: typeof p.code === "string" ? p.code : "ANALYTICS_AGENT_ERROR",
      message: typeof p.message === "string" ? p.message : "Unknown error",
    }
  }

  return null
}

function latestResponseDataType(payload: unknown): string {
  const data = unwrapResponse(payload)
  if (!data || typeof data !== "object" || Array.isArray(data)) return ""
  const responses = (data as Record<string, unknown>).responses
  if (!Array.isArray(responses) || responses.length === 0) return ""
  const latest = responses.at(-1)
  if (!latest || typeof latest !== "object" || Array.isArray(latest)) return ""
  const dataType = (latest as Record<string, unknown>).dataType
  return typeof dataType === "string" ? dataType : ""
}

function isTerminalResponse(payload: unknown): boolean {
  return ["finish", "finish_stop", "error"].includes(latestResponseDataType(payload))
}

// A deadline that elapses before a finish/error response is a failure, not an answer.
// Only the last response's dataType is echoed; the payload itself may carry model output.
function pollTimeoutError(
  timeoutMs: number,
  payload: unknown,
  resume: Record<string, unknown>,
  format: string | undefined,
): [string, string, { format: string | undefined; extra: Record<string, unknown> }] {
  const lastDataType = latestResponseDataType(payload)
  return [
    "ANALYTICS_POLL_TIMEOUT",
    `Analytics Agent did not reach a terminal response within ${timeoutMs} ms`,
    {
      format,
      extra: {
        timeout_ms: timeoutMs,
        last_data_type: lastDataType || null,
        ...(resume.questionId !== undefined ? { questionId: resume.questionId } : {}),
      },
    },
  ]
}

function extractModelMessage(entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined
  const e = entry as Record<string, unknown>
  const modelRes = e.modelRes
  if (!modelRes || typeof modelRes !== "object" || Array.isArray(modelRes)) return undefined
  const data = (modelRes as Record<string, unknown>).data
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined
  const message = (data as Record<string, unknown>).message
  return typeof message === "string" ? message : undefined
}

/**
 * Extract the final text summary from a completed session run response.
 *
 * Strategy:
 * 1. Group responses by resGroupId, take the entries belonging to the latest group.
 * 2. Within that group, prefer the last entry whose dataType is "summary".
 *    Fall back to the last entry whose dataType is "message".
 * 3. Return the modelRes.data.message string from that entry.
 */
function extractFinalSummary(payload: unknown): string | undefined {
  const data = unwrapResponse(payload)
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined
  const responses = (data as Record<string, unknown>).responses
  if (!Array.isArray(responses) || responses.length === 0) return undefined

  // Find the latest resGroupId
  let latestGroupId: unknown
  for (const entry of responses) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      latestGroupId = (entry as Record<string, unknown>).resGroupId
    }
  }

  // Filter to only entries in the latest group
  const latestGroup = responses.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).resGroupId === latestGroupId,
  )

  // Prefer last "summary" entry, fall back to last "message" entry
  let summaryEntry: unknown
  let messageEntry: unknown
  for (const entry of latestGroup) {
    const dataType = (entry as Record<string, unknown>).dataType
    if (dataType === "summary") summaryEntry = entry
    if (dataType === "message") messageEntry = entry
  }

  const target = summaryEntry ?? messageEntry
  return extractModelMessage(target)
}

/** Extract summary when the payload is simply {data: "<string>"}. */
function extractSummaryString(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined
  const data = (payload as Record<string, unknown>).data
  return typeof data === "string" ? data : undefined
}

function renderSummary(summary: string): string {
  // The backend encodes newlines as literal "\n" (two chars) inside the JSON string.
  const text = summary.replace(/\\n/g, "\n")
  if (shouldColorize()) return formatMarkdown(text)
  // Non-TTY: strip markdown syntax, keep plain text
  return text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/^#{1,6}\s+/gm, "")
}

function writeRenderedPayload(payload: unknown, format: string | undefined, field: string | undefined): void {
  const output = renderOutput(payload, format, field)
  if (output !== "") process.stdout.write(output + "\n")
  ;(process as unknown as Record<string, unknown>).responseBytes = Buffer.byteLength(output, "utf-8")
  process.exitCode = 0
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

function startSpinner(label: string): { stop: () => void } {
  if (!process.stderr.isTTY) return { stop: () => {} }
  let frame = 0
  const t0 = Date.now()
  const write = (text: string) => process.stderr.write(text)
  const render = () => {
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1)
    const line = `\r${SPINNER_FRAMES[frame % SPINNER_FRAMES.length]} ${label} (${elapsed}s)`
    write(line)
    frame++
  }
  render()
  const id = setInterval(render, 100)
  return {
    stop: () => {
      clearInterval(id)
      write("\r\x1b[K") // clear the spinner line
    },
  }
}

async function executeSessionRunCommand(
  name: string,
  argv: Record<string, unknown>,
  body: Record<string, unknown>,
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : undefined
  const field = typeof argv.field === "string" ? argv.field : undefined
  const summaryOnly = argv.summary === true
  const timeoutMs = typeof argv["timeout-ms"] === "number" ? argv["timeout-ms"] : 360_000
  const intervalMs = typeof argv["interval-ms"] === "number" ? argv["interval-ms"] : 2_000
  const t0 = Date.now()
  try {
    const ctx = await resolveAnalyticsContext(argv)
    const runPayload = await requestAnalytics(argv, ROUTES.sessionRun, body, {}, ctx)
    const bizErr = extractBusinessError(runPayload)
    if (bizErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(bizErr.code, bizErr.message, { format })
      return
    }
    const runData = unwrapResponse(runPayload) as Record<string, unknown>
    const questionId = runData.questionId
    if (!questionId) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error("ANALYTICS_AGENT_ERROR", "session run did not return a questionId", { format, extra: { response: runData } })
      return
    }
    const pollBody = { questionId }
    const deadline = Date.now() + timeoutMs
    let payload: unknown
    const spinner = startSpinner("Agent 正在分析")
    try {
      do {
        payload = await requestAnalytics(argv, ROUTES.sessionResult, pollBody, {}, ctx)
        if (isTerminalResponse(payload) || Date.now() >= deadline) break
        await Bun.sleep(intervalMs)
      } while (true)
    } finally {
      spinner.stop()
    }
    const pollErr = extractBusinessError(payload)
    if (pollErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(pollErr.code, pollErr.message, { format })
      return
    }
    if (!isTerminalResponse(payload)) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(...pollTimeoutError(timeoutMs, payload, { questionId }, format))
      return
    }
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    const guidancePayload = payload && typeof payload === "object" && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), ai_message: SESSION_SERIAL_CONCURRENCY_WARNING }
      : payload
    if (!summaryOnly) {
      writeRenderedPayload(guidancePayload, format, field)
      return
    }
    const summary = extractSummaryString(payload) ?? extractFinalSummary(payload)
    if (summary) {
      if (format === "json") {
        success(summary, { format, timeMs: Date.now() - t0, aiMessage: SESSION_SERIAL_CONCURRENCY_WARNING })
      } else {
        process.stdout.write(renderSummary(summary) + "\n")
        process.stderr.write(SESSION_SERIAL_CONCURRENCY_WARNING + "\n")
      }
    } else {
      success(null, { format, timeMs: Date.now() - t0, aiMessage: SESSION_SERIAL_CONCURRENCY_WARNING })
    }
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

function shouldFallbackStatusCommand(err: { code: string; message: string }): boolean {
  return /not found/i.test(err.message) || /不存在/.test(err.message)
}

async function executeStatusCommandWithUpdateFallback(
  name: string,
  argv: Record<string, unknown>,
  primaryRoute: AnalyticsRoute,
  primaryBody: Record<string, unknown>,
  updateRoute: AnalyticsRoute,
  updateBody: Record<string, unknown>,
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  const ctx = await resolveAnalyticsContext(argv)
  try {
    try {
      const payload = await requestAnalytics(argv, primaryRoute, primaryBody, {}, ctx)
      const bizErr = extractBusinessError(payload)
      if (!bizErr) {
        logOperation(name, { ok: true, timeMs: Date.now() - t0 })
        success(unwrapResponse(payload), { format, timeMs: Date.now() - t0 })
        return
      }
      if (!shouldFallbackStatusCommand(bizErr)) {
        logOperation(name, { ok: false, timeMs: Date.now() - t0 })
        error(bizErr.code, bizErr.message, { format })
        return
      }
    } catch (err) {
      if (!(err instanceof AnalyticsHttpError)) throw err
      if ((err.request.status ?? 0) < 500 && ![404, 405].includes(err.request.status ?? 0)) throw err
    }

    const updatePayload = await requestAnalytics(argv, updateRoute, updateBody, {}, ctx)
    const updateErr = extractBusinessError(updatePayload)
    if (updateErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(updateErr.code, updateErr.message, { format })
      return
    }
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    success(unwrapResponse(updatePayload), { format, timeMs: Date.now() - t0 })
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

type StatusChangeMode =
  | { mode: "single"; id: number }
  | { mode: "batch"; domainId: number; datasourceId: number | undefined }

// Decide whether an enable/disable invocation targets one id (positional) or a
// whole domain (--all --domain-id). The two are mutually exclusive; one is
// required. Prints USAGE_ERROR and throws the handled sentinel on misuse.
function resolveStatusChangeMode(
  argv: Record<string, unknown>,
  positionalKey: string,
  format: string,
): StatusChangeMode {
  const rawId = argv[positionalKey]
  const hasId = rawId !== undefined
  const all = argv.all === true
  const domainIdRaw = argv["domain-id"]

  if (hasId && all) {
    handledError("USAGE_ERROR", `Pass either a single <${positionalKey}> or --all, not both.`, { format })
  }
  if (hasId) {
    return { mode: "single", id: positiveIntegerValue(rawId, `--${positionalKey}`, format) as number }
  }
  if (all) {
    if (domainIdRaw === undefined) {
      handledError("USAGE_ERROR", "--all requires --domain-id to scope the batch.", { format })
    }
    return {
      mode: "batch",
      domainId: requiredPositiveIntegerValue(domainIdRaw, "--domain-id", format),
      datasourceId: positiveIntegerValue(argv["datasource-id"], "--datasource-id", format),
    }
  }
  return handledError("USAGE_ERROR", `Provide a <${positionalKey}> or use --all --domain-id <id> for a batch.`, { format })
}

interface BatchTargetItem {
  id: number
  name: string
  status: string
}

function extractBatchTargets(data: unknown, nameKey: string): BatchTargetItem[] {
  if (!Array.isArray(data)) return []
  const targets: BatchTargetItem[] = []
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = numberValue(record.id)
    if (id === undefined) continue
    const rawName = record[nameKey]
    const name = typeof rawName === "string"
      ? rawName
      : Array.isArray(rawName) && typeof rawName[0] === "string"
        ? rawName[0]
        : String(id)
    const status = typeof record.status === "string" ? record.status : ""
    targets.push({ id, name, status })
  }
  return targets
}

// Partial updates preserve definitions and bindings, including unbound resources.
async function applyStatusChangeWithFallback(
  argv: Record<string, unknown>,
  id: number,
  status: "ENABLE" | "DISABLE",
  ctx: ResolvedContext,
  primaryRoute: AnalyticsRoute,
  updateRoute: AnalyticsRoute,
): Promise<void> {
  const body = { id }
  try {
    await requestAnalyticsData(argv, primaryRoute, body, {}, ctx)
    return
  } catch (err) {
    const isNotFound = err instanceof AnalyticsBusinessError && shouldFallbackStatusCommand(err)
    const isServerErr = err instanceof AnalyticsHttpError
      && ((err.request.status ?? 0) >= 500 || [404, 405].includes(err.request.status ?? 0))
    if (!isNotFound && !isServerErr) throw err
  }
  await requestAnalyticsData(argv, updateRoute, { id, status }, {}, ctx)
}

async function runBatchStatusChange(
  name: string,
  argv: Record<string, unknown>,
  targetStatus: "ENABLE" | "DISABLE",
  listRoute: AnalyticsRoute,
  listBody: Record<string, unknown>,
  nameKey: string,
  applyOne: (id: number, ctx: ResolvedContext) => Promise<void>,
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    const ctx = await resolveAnalyticsContext(argv)

    // Paginate the list so `--all` covers every item, not just the API's
    // default first page. Loop until a page returns fewer than pageSize rows.
    // Dedup by id and cap the page count so a backend that ignores pageNum
    // (returning the same page forever) can't cause an infinite loop.
    const pageSize = 200
    const maxPages = 1000
    const targets: BatchTargetItem[] = []
    const seen = new Set<number>()
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const pageData = await requestAnalyticsData(
        argv,
        listRoute,
        mergeBody({ ...listBody }, { pageNum, pageSize }),
        {},
        ctx,
      )
      const pageItems = extractBatchTargets(pageData, nameKey)
      let added = 0
      for (const item of pageItems) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        targets.push(item)
        added++
      }
      const pageLen = Array.isArray(pageData) ? pageData.length : pageItems.length
      // Stop on a short page (last page) or when a full page contributed no new
      // ids (backend ignored pageNum and returned a duplicate page).
      if (pageLen < pageSize || added === 0) break
    }

    const results: Array<Record<string, unknown>> = []
    let succeeded = 0
    let failed = 0
    let skipped = 0

    for (const target of targets) {
      if (target.status === targetStatus) {
        skipped++
        results.push({ id: target.id, name: target.name, result: "skipped", reason: `already ${targetStatus}` })
        continue
      }
      try {
        await applyOne(target.id, ctx)
        succeeded++
        results.push({ id: target.id, name: target.name, result: "succeeded" })
      } catch (err) {
        failed++
        const message = err instanceof AnalyticsBusinessError
          ? `${err.code}: ${err.message}`
          : err instanceof Error ? err.message : String(err)
        results.push({ id: target.id, name: target.name, result: "failed", error: message })
      }
    }

    logOperation(name, { ok: failed === 0, timeMs: Date.now() - t0 })
    success(
      { total: targets.length, succeeded, failed, skipped, results },
      // No rowsKey: total/succeeded/failed/skipped are the summary this command
      // reports, and a projected list drops its scalar siblings — same reasoning as
      // `datasource check`.
      { format, timeMs: Date.now() - t0 },
    )
    // success() resets exitCode to EXIT_OK; override AFTER it so a partial
    // failure surfaces as a non-zero exit for scripts.
    if (failed > 0) process.exitCode = EXIT_BIZ_ERROR
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    const message = err instanceof AnalyticsBusinessError ? err.message : err instanceof Error ? err.message : String(err)
    const code = err instanceof AnalyticsBusinessError ? err.code : "ANALYTICS_AGENT_ERROR"
    error(code, message, {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

// Read every dataset in a domain via `dataset/list`, paginating until exhausted.
// The list defaults to pageSize 10, so a single-page read misses datasets past
// the first page — the cause of spurious "not found in domain" on tables 11+.
// Dedup by datasetId and cap page count so a backend that ignores pageNum can't
// loop forever.
async function fetchAllDatasetsInDomain(
  argv: Record<string, unknown>,
  domainId: number,
  ctx: ResolvedContext,
): Promise<Record<string, unknown>[]> {
  const pageSize = 200
  const maxPages = 1000
  const all: Record<string, unknown>[] = []
  const seen = new Set<string>()
  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    const pageData = await requestAnalyticsData(argv, ROUTES.datasetList, { domainIds: [domainId], pageNum, pageSize }, {}, ctx)
    const pageItems = Array.isArray(pageData) ? pageData as Record<string, unknown>[] : []
    let added = 0
    for (const item of pageItems) {
      const key = String(item.datasetId)
      if (seen.has(key)) continue
      seen.add(key)
      all.push(item)
      added++
    }
    if (pageItems.length < pageSize || added === 0) break
  }
  return all
}

// Resolve against registered datasets, not a guessed view prefix: shared schemas
// use physical tables and system views can live in a different workspace.
async function resolveDatasetTable(
  argv: Record<string, unknown>,
  tableName: string,
  filters: Record<string, unknown>,
  ctx: ResolvedContext,
): Promise<Record<string, unknown>> {
  const normalize = (value: string) => value.replace(/`/g, "").trim().toLowerCase()
  const input = normalize(tableName)
  const config = resolveConnectionConfig(argv)
  const workspace = normalize(config.workspace || "")
  const schema = normalize(config.schema || "")
  const datasets = new Map<string, Record<string, unknown>>()
  const pageSize = 200
  for (let pageNum = 1; pageNum <= 1000; pageNum++) {
    const payload = await requestAnalytics(argv, ROUTES.datasetList, { ...filters, pageNum, pageSize }, {}, ctx)
    const bizErr = extractBusinessError(payload)
    if (bizErr) throw new AnalyticsBusinessError(bizErr.code, bizErr.message)
    const data = unwrapResponse(payload)
    if (!Array.isArray(data)) throw new Error("Invalid dataset list response while resolving --table-name")
    const before = datasets.size
    for (const item of data) {
      if (!item || typeof item !== "object" || typeof item.tableName !== "string") continue
      datasets.set(String(item.datasetId ?? item.id ?? `${item.sourceId}:${item.tableName}`), item)
    }
    const page = extractPageInfo(payload)
    if (page ? !page.has_more : data.length < pageSize) break
    if (datasets.size === before || pageNum === 1000) {
      throw new Error("Dataset pagination did not complete; use --dataset-id or narrow --datasource-id instead")
    }
  }
  const names = (dataset: Record<string, unknown>) => [dataset.tableName, dataset.physicalTable]
    .filter((name): name is string => typeof name === "string" && name.trim() !== "")
    .map(normalize)
  const all = [...datasets.values()].filter((dataset) => filters.sourceId === undefined
    || String(dataset.sourceId) === String(filters.sourceId))
  const inScope = (dataset: Record<string, unknown>) => {
    const qualified = names(dataset).find((name) => name.split(".").length === 3)
    const parts = qualified?.split(".")
    return (!workspace || !parts || parts[0] === workspace) && (!schema || !parts || parts[1] === schema)
  }
  const exact = input.split(".").length === 3
    ? all.filter((dataset) => normalize(String(dataset.tableName)) === input)
    : []
  if (exact.length === 1) return exact[0]!
  const requested = input.split(".")
  const matches = exact.length ? exact : all.filter((dataset) => names(dataset).some((name) => {
    if (name === input) return input.includes(".") || inScope(dataset)
    const parts = name.split(".")
    if (requested.length > 3) return false
    const leaf = parts.at(-1)!
    if (requested.at(-1) !== leaf && requested.at(-1) !== leaf.replace(/^v_gpt_/, "")) return false
    if (requested.length === 3) return parts.length === 3 && parts[0] === requested[0] && parts[1] === requested[1]
    if (requested.length === 2 && parts.at(-2) !== requested[0]) return false
    if (workspace && parts.length === 3 && parts[0] !== workspace) return false
    if (schema && requested.length === 1 && parts.length >= 2 && parts.at(-2) !== schema) return false
    return true
  }))
  if (matches.length === 1) return matches[0]!
  const candidates = matches.length ? matches : all.filter((dataset) => names(dataset).some((name) =>
    name.split(".").at(-1)!.replace(/^v_gpt_/, "") === input.split(".").at(-1)!.replace(/^v_gpt_/, ""),
  ))
  const paths = candidates.map((dataset) => `${dataset.tableName} (datasource ${dataset.sourceId ?? "unknown"}, dataset ${dataset.datasetId ?? dataset.id ?? "unknown"})`)
  throw new AnalyticsBusinessError(
    matches.length ? "AMBIGUOUS_DATASET" : "DATASET_NOT_FOUND",
    matches.length
      ? `Ambiguous --table-name '${tableName}'. Specify --datasource-id and/or a full table path. Candidates: ${paths.join(", ")}`
      : `Dataset not found for --table-name '${tableName}' in the selected datasource/workspace/schema.${paths.length ? ` Did you mean: ${paths.join(", ")}?` : " List datasets and use the registered tableName or check the active profile."}`,
  )
}

// Update a dataset's display name and/or description through the open dataset
// API. The list step verifies the dataset belongs to the requested domain; the
// open update endpoint supports partial updates, so only changed fields are sent.
async function runTableUpdate(argv: Record<string, unknown>): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  const datasetId = positiveIntegerValue(argv["dataset-id"], "--dataset-id", format)
  if (datasetId === undefined && !trimmedString(argv["table-name"])) {
    handledError("USAGE_ERROR", "Provide --dataset-id or --table-name", { format, exitCode: EXIT_USAGE_ERROR })
  }
  const domainId = requiredPositiveIntegerValue(argv["domain-id"], "--domain-id", format)
  const hasName = typeof argv.name === "string"
  const hasDesc = typeof argv.description === "string"
  if (!hasName && !hasDesc) {
    error("USAGE_ERROR", "Provide at least one of --name or --description", { format })
    return
  }
  if (hasName && (argv.name as string).trim() === "") {
    error("USAGE_ERROR", "--name must be non-empty", { format })
    return
  }
  try {
    const ctx = await resolveAnalyticsContext(argv)
    const current = datasetId === undefined
      ? await resolveDatasetTable(argv, String(argv["table-name"]), { domainIds: [domainId], sourceId: argv["datasource-id"] }, ctx)
      : (await fetchAllDatasetsInDomain(argv, domainId, ctx)).find((d) => String(d.datasetId) === String(datasetId))
    if (!current) {
      error("ANALYTICS_AGENT_ERROR", `dataset ${datasetId} not found in domain ${domainId}`, { format })
      return
    }
    const body: Record<string, unknown> = { datasetId: current.datasetId ?? current.id }
    if (hasName) body.displayName = (argv.name as string).trim()
    if (hasDesc) body.description = argv.description
    const updated = await requestAnalyticsData(argv, ROUTES.datasetUpdate, body, {}, ctx)
    logOperation("analytics-agent table update", { ok: true, timeMs: Date.now() - t0 })
    success(updated, { format, timeMs: Date.now() - t0 })
  } catch (err) {
    logOperation("analytics-agent table update", { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    const code = err instanceof AnalyticsBusinessError ? err.code : "ANALYTICS_AGENT_ERROR"
    error(code, err instanceof Error ? err.message : String(err), {
      format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

async function executeSessionQuestionsCommand(argv: Record<string, unknown>): Promise<void> {
  const name = "analytics-agent session questions"
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    const sessionId = requiredPositiveIntegerValue(argv["session-id"], "--session-id", format)
    // The full-session endpoint avoids relying on openPaged.hasMore, which is
    // not populated by the current backend. Do not silently return one page.
    const payload = await requestAnalytics(argv, ROUTES.sessionOpen, { sessionId })
    const bizErr = extractBusinessError(payload)
    if (bizErr) throw new AnalyticsBusinessError(bizErr.code, bizErr.message)
    const data = payload && typeof payload === "object" && !Array.isArray(payload)
      ? "data" in payload ? payload.data : "sessionId" in payload ? payload : undefined
      : payload
    // The backend also returns no data for another user's private session.
    // It cannot tell us whether that session is missing or inaccessible.
    if (data === undefined || data === null) {
      throw new AnalyticsBusinessError("SESSION_NOT_FOUND_OR_FORBIDDEN", `Session ${sessionId} does not exist or the current account cannot access it.`)
    }
    if (typeof data !== "object" || Array.isArray(data) || !("sessionId" in data) || String(data.sessionId) !== String(sessionId)) {
      throw new Error("Invalid session response: expected the requested session and its questions")
    }
    if ("deleted" in data && data.deleted === true) {
      throw new AnalyticsBusinessError("SESSION_DELETED", `Session ${sessionId} has been deleted.`)
    }
    if (!("questions" in data) || !Array.isArray(data.questions)) {
      throw new Error("Invalid session response: expected a questions array")
    }
    const questions = data.questions.map((question: unknown) => {
      if (!question || typeof question !== "object" || Array.isArray(question)
        || !("questionId" in question) || !("questionText" in question)) {
        throw new Error("Invalid session response: expected questionId and questionText for each question")
      }
      if (argv["include-answers"]) return question
      return {
        questionId: question.questionId,
        questionText: question.questionText,
        ...("createTime" in question ? { createTime: question.createTime } : {}),
      }
    })
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    success({ ...data, questions, totalCount: questions.length, hasMore: false }, {
      format,
      rowsKey: "questions",
      timeMs: Date.now() - t0,
      extra: { count: questions.length },
      aiMessage: questions.length === 0 ? `Session ${sessionId} has no questions.` : undefined,
    })
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error(err instanceof AnalyticsBusinessError ? err.code : "ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

async function executeAnalyticsCommand(
  name: string,
  argv: Record<string, unknown>,
  route: AnalyticsRoute,
  body: Record<string, unknown>,
  query: Record<string, unknown> = {},
  buildAiMessage?: (data: unknown) => string | undefined,
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    validateAnalyticsIdArgs(argv, format)
    validateAnalyticsNames(route, body, format)
    const resolvesTable = [ROUTES.simpleMetricCreate, ROUTES.simpleMetricPartialUpdate, ROUTES.simpleMetricValidate, ROUTES.simpleMetricList].some((item) => item === route)
      && typeof body.tableName === "string" && body.tableName.trim() !== ""
    const resolvesDataset = route === ROUTES.datasetDetail && query.datasetId === undefined && typeof query.tableName === "string"
    const ctx = resolvesTable || resolvesDataset ? await resolveAnalyticsContext(argv) : undefined
    const currentMetric = resolvesTable && route === ROUTES.simpleMetricPartialUpdate && (body.datasourceId === undefined || body.datasourceId === null)
      ? await requestAnalyticsData(argv, ROUTES.simpleMetricDetail, { id: body.id }, {}, ctx) as Record<string, unknown>
      : undefined
    const dataset = resolvesTable || resolvesDataset
      ? await resolveDatasetTable(argv, String(resolvesDataset ? query.tableName : body.tableName), {
        sourceId: resolvesDataset ? query.datasourceId : body.datasourceId ?? currentMetric?.datasourceId,
        domainIds: resolvesDataset ? query.domainIds : body.domainIds ?? currentMetric?.domainIds,
      }, ctx!)
      : undefined
    const payload = await requestAnalytics(argv, route, dataset && resolvesTable
      ? { ...body, tableName: dataset.tableName, datasourceId: body.datasourceId ?? currentMetric?.datasourceId ?? dataset.sourceId }
      : body, resolvesDataset && dataset ? { datasetId: dataset.datasetId ?? dataset.id } : query, ctx)
    const bizErr = extractBusinessError(payload)
    if (bizErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(bizErr.code, bizErr.message, { format })
      return
    }
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    const data = unwrapResponse(payload)
    const page = extractPageInfo(payload)
    const customAi = buildAiMessage?.(data)
    const pageAi = page?.has_more
      ? `Showing ${Array.isArray(data) ? data.length : 0} of ${page.total} (page ${page.page_num}/${page.page_count}). Pass --page-num/--page-size to fetch the rest.`
      : undefined
    success(data, {
      format,
      timeMs: Date.now() - t0,
      aiMessage: customAi ?? pageAi,
      ...(page ? { extra: { total: page.total, page_num: page.page_num, page_size: page.page_size, page_count: page.page_count, has_more: page.has_more } } : {}),
    })
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    if (err instanceof AnalyticsHttpError && err.businessError) {
      const data = err.businessError.data
      const summary = Object.entries({
        requestId: err.request.requestId,
        metadataStatus: data?.metadataStatus,
        viewStatus: data?.viewStatus,
        indexStatus: data?.indexStatus,
        recoveryStatus: data?.recoveryStatus,
      }).flatMap(([key, value]) => typeof value === "string" ? [`${key}=${value}`] : []).join(", ")
      error(err.businessError.code, summary ? `${err.message} (${summary})` : err.message, {
        format,
        extra: { request: err.request, ...(data ? { data } : {}) },
      })
      return
    }
    error(err instanceof AnalyticsBusinessError ? err.code : "ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

async function ensureAnalyticsDomainExists(argv: Record<string, unknown>): Promise<boolean> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  try {
    const payload = await requestAnalytics(argv, ROUTES.domainDetail, {}, {})
    const bizErr = extractBusinessError(payload)
    if (!bizErr) return true
    error(bizErr.code, bizErr.message, { format })
    return false
  } catch (err) {
    if (isHandledCliError(err)) return false
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
    return false
  }
}

async function executeKnowledgeNodeListCommand(
  name: string,
  argv: Record<string, unknown>,
  nodeTypeLabel: "file" | "folder" | undefined,
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    const payload = await requestAnalytics(argv, ROUTES.knowledgeNodeList, {}, {
      parentId: argv["parent-id"],
      domainId: argv["domain-id"],
    })
    const bizErr = extractBusinessError(payload)
    if (bizErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(bizErr.code, bizErr.message, { format })
      return
    }
    const data = unwrapResponse(payload)
    const filtered = Array.isArray(data) && nodeTypeLabel
      ? data.filter((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false
        return (item as Record<string, unknown>).nodeTypeLabel === nodeTypeLabel
      })
      : data
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    success(filtered, { format, timeMs: Date.now() - t0 })
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

async function executeKnowledgeNodeByPathCommand(
  name: string,
  argv: Record<string, unknown>,
  nodeTypeLabel: "file" | "folder" | undefined,
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    const pathValue = normalizedRemotePath(typeof argv.path === "string" ? argv.path : undefined)
    const payload = await requestAnalytics(argv, ROUTES.knowledgeNodeByPath, {}, {
      path: pathValue,
    })
    const bizErr = extractBusinessError(payload)
    if (bizErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(bizErr.code, bizErr.message, { format })
      return
    }
    const data = unwrapResponse(payload)
    let normalized = data
    if (nodeTypeLabel && data && typeof data === "object" && !Array.isArray(data)) {
      const lookup = data as Record<string, unknown>
      const found = lookup.found === true
      const node = lookup.node
      if (found && node && typeof node === "object" && !Array.isArray(node)) {
        const nodeRecord = node as Record<string, unknown>
        if (nodeRecord.nodeTypeLabel !== nodeTypeLabel) {
          normalized = { found: false, node: null }
        }
      }
    }
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    success(normalized, { format, timeMs: Date.now() - t0 })
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

async function executeKnowledgeNodeSearchCommand(
  name: string,
  argv: Record<string, unknown>,
  nodeTypeLabel: "file" | "folder",
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    const payload = await requestAnalytics(argv, ROUTES.knowledgeNodeSearch, {}, {
      keyword: argv.keyword,
      nodeType: nodeTypeLabel,
      pageNum: argv["page-num"],
      pageSize: argv["page-size"],
    })
    const bizErr = extractBusinessError(payload)
    if (bizErr) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(bizErr.code, bizErr.message, { format })
      return
    }
    const data = unwrapResponse(payload) as Record<string, unknown>
    const list = Array.isArray(data?.list) ? data.list : []
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    success(list, {
      format,
      timeMs: Date.now() - t0,
      extra: { count: typeof data?.total === "number" ? data.total : list.length },
    })
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

function resolveKnowledgeFolderSortNodeIds(argv: Record<string, unknown>, format: string): number[] {
  const rawNodeIds = typeof argv.nodeIds === "string" ? argv.nodeIds : undefined
  if (rawNodeIds !== undefined) {
    return requiredPositiveIntegerJsonArray(rawNodeIds, "--nodeIds", format)
  }
  handledError("USAGE_ERROR", "--nodeIds is required and must be a JSON array of positive integers", {
    format,
    exitCode: EXIT_USAGE_ERROR,
  })
}

function normalizedRemotePath(pathValue: string | undefined): string {
  if (!pathValue) return ""
  const normalized = pathValue.replaceAll("\\", "/").split("/").filter(Boolean).join("/")
  return normalized === "." ? "" : normalized
}

function joinRemotePath(...parts: Array<string | undefined>): string {
  return normalizedRemotePath(parts.filter(Boolean).join("/"))
}

async function collectKnowledgeLocalFile(localPath: string): Promise<{ absolutePath: string; filename: string }> {
  const absolutePath = resolve(localPath)
  let fileStat
  try {
    fileStat = await stat(absolutePath)
  } catch {
    throw new Error(`local path does not exist: ${localPath}`)
  }
  if (!fileStat.isFile()) {
    throw new Error(`local path must be a file: ${localPath}`)
  }
  return { absolutePath, filename: basename(absolutePath) }
}

async function lookupKnowledgeNode(
  argv: Record<string, unknown>,
  ctx: ResolvedContext,
  spaceId: number,
  pathValue: string,
): Promise<Record<string, unknown> | undefined> {
  if (!pathValue) return undefined
  const result = await requestAnalyticsData(
    { ...argv, "space-id": spaceId },
    ROUTES.knowledgeNodeByPath,
    {},
    { path: pathValue },
    ctx,
  ) as Record<string, unknown>
  return result.found ? result.node as Record<string, unknown> : undefined
}

async function ensureKnowledgeFolder(
  argv: Record<string, unknown>,
  ctx: ResolvedContext,
  spaceId: number,
  folderCache: Map<string, Record<string, unknown>>,
  createdFolders: string[],
  pathValue: string,
): Promise<number | undefined> {
  const normalized = normalizedRemotePath(pathValue)
  if (!normalized) return undefined
  const cached = folderCache.get(normalized)
  if (cached) return Number(cached.id)
  const existing = await lookupKnowledgeNode(argv, ctx, spaceId, normalized)
  if (existing) {
    if (existing.nodeTypeLabel !== "folder") {
      throw new Error(`target path is not a folder: ${normalized}`)
    }
    folderCache.set(normalized, existing)
    return Number(existing.id)
  }
  const parentPath = posix.dirname(normalized)
  const parentId = await ensureKnowledgeFolder(argv, ctx, spaceId, folderCache, createdFolders, parentPath === "." ? "" : parentPath)
  const created = await requestAnalyticsData(
    { ...argv, "space-id": spaceId },
    ROUTES.knowledgeFolderCreate,
    { parentId, name: basename(normalized) },
    {},
    ctx,
  ) as Record<string, unknown>
  folderCache.set(normalized, created)
  createdFolders.push(normalized)
  return Number(created.id)
}

async function uploadKnowledgeFile(
  argv: Record<string, unknown>,
  ctx: ResolvedContext,
  spaceId: number,
  folderCache: Map<string, Record<string, unknown>>,
  createdFolders: string[],
  absolutePath: string,
  remoteDir: string,
  remoteName: string,
  domainIds: number[] | undefined,
): Promise<{ remoteFilePath: string; overwritten: boolean; asyncTaskId?: number; nodeId: number }> {
  const parentId = await ensureKnowledgeFolder(argv, ctx, spaceId, folderCache, createdFolders, remoteDir)
  const remoteFilePath = joinRemotePath(remoteDir, remoteName)
  const existing = await lookupKnowledgeNode(argv, ctx, spaceId, remoteFilePath)
  if (existing && existing.nodeTypeLabel !== "file") {
    throw new Error(`remote path already exists as a folder: ${remoteFilePath}`)
  }

  const uploadUrl = await requestAnalyticsData(
    { ...argv, "space-id": spaceId },
    ROUTES.knowledgeUploadUrl,
    {
      parentId,
      filename: remoteName,
      domainIds,
      nodeId: existing?.id,
    },
    {},
    ctx,
  ) as Record<string, unknown>

  const uploadResponse = await fetch(String(uploadUrl.uploadUrl), {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: await Bun.file(absolutePath).arrayBuffer(),
  })
  if (!uploadResponse.ok) {
    throw new Error(`upload failed for ${remoteName}: HTTP ${uploadResponse.status}`)
  }

  const completed = await requestAnalyticsData(
    { ...argv, "space-id": spaceId, "node-id": uploadUrl.nodeId },
    ROUTES.knowledgeUploadComplete,
    {},
    {},
    ctx,
  ) as Record<string, unknown>

  return {
    remoteFilePath,
    overwritten: Boolean(existing),
    asyncTaskId: numberValue(completed.asyncTaskId),
    nodeId: Number(uploadUrl.nodeId),
  }
}

async function executeKnowledgeFileUploadCommand(argv: Record<string, unknown>): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : "json"
  const t0 = Date.now()
  try {
    validateAnalyticsIdArgs(argv, format)
    const spaceId = requiredPositiveIntegerValue(argv["space-id"], "--space-id", format)
    if (argv.name !== undefined) requiredName(argv.name, "--name", format)
    const localFile = String(argv["local-file"] ?? "")
    const file = await collectKnowledgeLocalFile(localFile)
    const targetPath = normalizedRemotePath(typeof argv["target-path"] === "string" ? argv["target-path"] : undefined)
    const remoteName = normalizedRemotePath(typeof argv.name === "string" ? argv.name : undefined) || file.filename
    const domainIds = optionalPositiveIntegerJsonArray(typeof argv["domain-ids"] === "string" ? argv["domain-ids"] : undefined, "--domain-ids", format)
    const ctx = await resolveAnalyticsContext(argv)
    const folderCache = new Map<string, Record<string, unknown>>()
    const createdFolders: string[] = []

    if (targetPath) {
      const targetNode = await lookupKnowledgeNode(argv, ctx, spaceId, targetPath)
      if (targetNode && targetNode.nodeTypeLabel !== "folder") {
        throw new Error(`target path must be a folder path: ${targetPath}`)
      }
    }

    const uploaded = await uploadKnowledgeFile(argv, ctx, spaceId, folderCache, createdFolders, file.absolutePath, targetPath, remoteName, domainIds)

    logOperation("analytics-agent knowledge file upload", { ok: true, timeMs: Date.now() - t0 })
    success({
      local_path: file.absolutePath,
      space_id: spaceId,
      target_path: targetPath,
      remote_name: remoteName,
      remote_file_path: uploaded.remoteFilePath,
      overwritten: uploaded.overwritten,
      created_folders: createdFolders,
      async_task_id: uploaded.asyncTaskId,
      node_id: uploaded.nodeId,
    }, { format, timeMs: Date.now() - t0 })
  } catch (err) {
    logOperation("analytics-agent knowledge file upload", { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    if (err instanceof AnalyticsBusinessError) {
      error(err.code, err.message, { format })
      return
    }
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), { format })
  }
}

async function executeAnalyticsPollCommand(
  name: string,
  argv: Record<string, unknown>,
  route: AnalyticsRoute,
  body: Record<string, unknown>,
  query: Record<string, unknown> = {},
): Promise<void> {
  const format = typeof argv.format === "string" ? argv.format : undefined
  const timeoutMs = typeof argv["timeout-ms"] === "number" ? argv["timeout-ms"] : 360_000
  const intervalMs = typeof argv["interval-ms"] === "number" ? argv["interval-ms"] : 2_000
  const t0 = Date.now()
  try {
    const ctx = await resolveAnalyticsContext(argv)
    const deadline = Date.now() + timeoutMs
    let payload: unknown
    do {
      payload = await requestAnalytics(argv, route, body, query, ctx)
      if (isTerminalResponse(payload) || Date.now() >= deadline) break
      await Bun.sleep(intervalMs)
    } while (true)
    if (!isTerminalResponse(payload)) {
      logOperation(name, { ok: false, timeMs: Date.now() - t0 })
      error(...pollTimeoutError(timeoutMs, payload, body, format))
      return
    }
    logOperation(name, { ok: true, timeMs: Date.now() - t0 })
    const summary = extractSummaryString(payload) ?? extractFinalSummary(payload)
    if (summary) {
      if (format === "json") {
        process.stdout.write(summary + "\n")
      } else {
        process.stdout.write(renderSummary(summary) + "\n")
      }
    } else {
      success(null, { format, timeMs: Date.now() - t0 })
    }
  } catch (err) {
    logOperation(name, { ok: false, timeMs: Date.now() - t0 })
    if (isHandledCliError(err)) return
    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
      format,
      ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
    })
  }
}

export function registerAnalyticsAgentCommand(cli: Argv<GlobalArgs>): void {
  cli.command("analytics-agent", "Analytics Agent APIs", (yargs) => {
    yargs
      .command("datasource", "Manage Analytics Agent datasources", (datasource) => {
        datasource
          .command(
            "types",
            "List supported datasource types",
            (y) => y,
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource types", argv as Record<string, unknown>, ROUTES.datasourceTypes, {})
            },
          )
          .command(
            "schema",
            "Show datasource connection schema",
            (y) =>
              y.option("type", { type: "string", demandOption: true, describe: "Datasource type" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource schema", argv as Record<string, unknown>, ROUTES.datasourceSchema, {}, {
                type: argv.type,
              })
            },
          )
          .command(
            "list",
            "List datasources",
            (y) =>
              y
                .option("name", { type: "string", describe: "Filter by datasource name" })
                .option("with-detail", { type: "boolean", describe: "Include datasource detail" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource list", argv as Record<string, unknown>, ROUTES.datasourceList, {}, {
                name: argv.name,
                withDetail: argv["with-detail"],
              })
            },
          )
          .command(
            "meta <datasource-id>",
            "Show datasource browse metadata",
            (y) => y.positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource meta", argv as Record<string, unknown>, ROUTES.datasourceMeta, {})
            },
          )
          .command(
            "browse <datasource-id>",
            "Browse datasource children",
            (y) =>
              y
                .positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .option("path", { type: "string", describe: "Browse path, for example workspace:default/schema:public" })
                .option("name", { type: "string", describe: "Filter child names" })
                .option("page-num", { type: "number", describe: "Page number" })
                .option("page-size", { type: "number", describe: "Page size" })
                .epilogue(
                  [
                    "Examples:",
                    "  cz-cli analytics-agent datasource browse 3",
                    "    --path workspace:default/schema:public",
                    "  如果当前工作区是 default、schema 是 public，就这样写。",
                  ].join("\n"),
                ),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource browse", argv as Record<string, unknown>, ROUTES.datasourceBrowse, {}, {
                path: argv.path,
                name: argv.name,
                pageNum: argv["page-num"],
                pageSize: argv["page-size"],
              })
            },
          )
          .command(
            "search-tables <datasource-id>",
            "Search tables in a datasource",
            (y) =>
              y
                .positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .option("keyword", { type: "string", demandOption: true, describe: "Table search keyword" })
                .option("path", { type: "string", describe: "Search path" })
                .option("page-num", { type: "number", describe: "Page number" })
                .option("page-size", { type: "number", describe: "Page size" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource search-tables", argv as Record<string, unknown>, ROUTES.datasourceSearchTables, {}, {
                keyword: argv.keyword,
                path: argv.path,
                pageNum: argv["page-num"],
                pageSize: argv["page-size"],
              })
            },
          )
          .command(
            "show-table <datasource-id> <table-name>",
            "Show datasource table metadata",
            (y) =>
              y
                .positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .positional("table-name", { type: "string", demandOption: true, describe: "Table name" })
                .option("path", { type: "string", describe: "Table path" })
                .option("include-columns", { type: "boolean", describe: "Include column metadata" })
                .option("include-preview", { type: "boolean", describe: "Include preview rows" })
                .option("preview-size", { type: "number", describe: "Preview row count" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource show-table", argv as Record<string, unknown>, ROUTES.datasourceShowTable, {}, {
                path: argv.path,
                includeColumns: argv["include-columns"],
                includePreview: argv["include-preview"],
                previewSize: argv["preview-size"],
              })
            },
          )
          .command(
            "create",
            "Create datasource",
            (y) =>
              y
                .option("name", { type: "string", describe: "Datasource name" })
                .option("type", { type: "string", describe: "Datasource type" })
                .option("connection", { type: "string", describe: "Datasource connection JSON object" })
                .option("jdbc-url", { type: "string", describe: "Lakehouse JDBC URL for the datasource connection" })
                .option("connection-username", { type: "string", describe: "Username for the datasource connection" })
                .option("connection-password", { type: "string", describe: "Password for the datasource connection" })
                .option("ap-vc", { type: "string", describe: "Optional AP virtual cluster used with --jdbc-url" })
                .option("connection-service", { type: "string", describe: "Lakehouse service host used to build the JDBC URL" })
                .option("connection-instance", { type: "string", describe: "Lakehouse instance used to build the JDBC URL" })
                .option("connection-workspace", { type: "string", describe: "Lakehouse workspace used to build the JDBC URL" })
                .option("connection-schema", { type: "string", describe: "Lakehouse schema used to build the JDBC URL" })
                .option("connection-vcluster", { type: "string", describe: "Lakehouse virtual cluster used to build the JDBC URL and apVc" })
                .option("connection-from-profile", { type: "boolean", describe: "Read the selected local profile and automatically build the datasource connection request body" })
                .option("validate-only", { type: "boolean", describe: "Validate connection without creating datasource" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .epilogue(
                  [
                    "Examples:",
                    "  cz-cli analytics-agent datasource create --name lakehouse_ds --type lakehouse",
                    "    --connection-username user --connection-password '<password>'",
                    "    --jdbc-url 'jdbc:clickzetta://instance.service/workspace?schema=public&virtualCluster=DEFAULT'",
                    "  cz-cli analytics-agent datasource create --name lakehouse_ds --type lakehouse",
                    "    --connection-username user --connection-password '<password>'",
                    "    --connection-service service --connection-instance instance",
                    "    --connection-workspace workspace --connection-schema public --connection-vcluster DEFAULT",
                    "  cz-cli analytics-agent datasource create --profile lakehouse-dev --name lakehouse_ds --type lakehouse --connection-from-profile",
                    "  --connection-from-profile reads the selected local profile (or the default profile), automatically assembles the datasource connection request body, and sends it to the backend.",
                    "  Use --connection-username/--connection-password for datasource credentials; global --username/--password authenticate the CLI.",
                    "  --connection and --body remain available for raw request JSON.",
                  ].join("\n"),
                ),
            async (argv) => {
              const argvRec = argv as Record<string, unknown>
              const format = typeof argv.format === "string" ? argv.format : "json"
              const body = mergeBody(parseJsonObject(argv.body, "--body"), {
                name: argv.name,
                type: argv.type,
                connection: resolveDatasourceCreateConnection(argvRec, format),
                validateOnly: argv["validate-only"],
              })
              await executeAnalyticsCommand("analytics-agent datasource create", argvRec, ROUTES.datasourceCreate, body)
            },
          )
          .command(
            "update <datasource-id>",
            "Partially update a datasource; omitted connection fields are retained",
            (y) =>
              y
                .positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .option("name", { type: "string", describe: "Datasource name" })
                .option("type", { type: "string", describe: "Datasource type" })
                .option("connection", { type: "string", describe: "Connection field patch; omitted connection fields and credentials are retained" })
                .option("validate-only", { type: "boolean", describe: "Validate connection without updating datasource" })
                .option("body", { type: "string", describe: "Patch request body as JSON object" })
                .example("cz-cli analytics-agent datasource update 8 --name renamed", "只改名称，保留连接和凭据。")
                .example("cz-cli analytics-agent datasource update 8 --connection '{\"host\":\"new-host\"}' --validate-only", "使用合并后的配置验证连接，不保存修改。"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const body = mergeBody(parseJsonObject(argv.body, "--body", format), {
                name: argv.name,
                type: argv.type,
                connection: argv.connection === undefined ? undefined : parseJsonObject(argv.connection, "--connection", format),
                validateOnly: argv["validate-only"],
              })
              await executeAnalyticsCommand("analytics-agent datasource update", argv as Record<string, unknown>, ROUTES.datasourceUpdate, body)
            },
          )
          .command(
            "delete <datasource-id>",
            "Delete datasource",
            (y) => y.positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent datasource delete", argv as Record<string, unknown>, ROUTES.datasourceDelete, {})
            },
          )
          .command(
            "load <datasource-id>",
            "Load datasource table into Analytics Agent",
            (y) =>
              y
                .positional("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .option("workspace", { type: "string", describe: "Workspace name (required for lakehouse type; also accepts -w from global options)" })
                .option("schema", { type: "string", describe: "Schema name (required for lakehouse type)" })
                .option("path", { type: "string", describe: "Table path shorthand: workspace:X/schema:Y/table:Z — workspace and schema extracted automatically; table-name must still be provided separately or included as table:Z" })
                .option("table-name", { alias: "table", type: "string", describe: "Table name (required; can be omitted when --path includes table:Z)" })
                .option("display-name", { type: "string", describe: "Non-empty dataset display name (defaults to table-name when omitted)" })
                .option("description", { type: "string", describe: "Dataset description" })
                .option("domain-ids", { type: "string", describe: "Domain IDs JSON array, e.g. '[5]' or '[5,6]'" })
                .option("mode", { type: "number", describe: "Dataset mode" })
                .option("body", { type: "string", describe: "Full request body as JSON object (overrides individual flags)" })
                .epilogue(
                  [
                    "Notes:",
                    "  --workspace, --schema, --table-name are required for lakehouse datasources.",
                    "  --display-name defaults to --table-name when not provided; explicit empty or whitespace-only names are rejected.",
                    "",
                    "Examples:",
                    "  cz-cli analytics-agent datasource load 603 --workspace datagpt_ws --schema retail --table-name orders --domain-ids '[5]'",
                    "  cz-cli analytics-agent datasource load 603 --workspace datagpt_ws --schema retail --table orders --domain-ids '[5]'",
                    "  cz-cli analytics-agent datasource load 603 --path workspace:datagpt_ws/schema:retail/table:orders --domain-ids '[5]'",
                    "  以上两种写法等效，--path 会自动解析 workspace/schema/table-name。",
                    "  cz-cli analytics-agent datasource load 603 --workspace datagpt_ws --schema retail --table-name orders --domain-ids '[5,6]'",
                    "  如果要导入多个域，就这样写。",
                  ].join("\n"),
                ),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const pathParsed = parseTablePath(argv.path as string | undefined)
              // Build path from --workspace/--schema if --path not given
              const ws = (argv.workspace as string | undefined)
              const sc = (argv.schema as string | undefined)
              const pathFromFlags = !argv.path && (ws || sc)
                ? [ws ? `workspace:${ws}` : null, sc ? `schema:${sc}` : null].filter(Boolean).join("/")
                : undefined
              const parsedBody = parseJsonObject(argv.body, "--body")
              const resolvedTableName = requiredTableName(argv["table-name"] ?? pathParsed.tableName ?? parsedBody.tableName, format)
              const body = mergeBody(parsedBody, {
                path: (argv.path as string | undefined) ?? pathFromFlags,
                tableName: resolvedTableName,
                displayName: requiredName(
                  argv["display-name"] !== undefined
                    ? argv["display-name"]
                    : Object.hasOwn(parsedBody, "displayName")
                      ? parsedBody.displayName
                      : resolvedTableName,
                  "--display-name / body.displayName",
                  format,
                ),
                description: argv.description,
                domainIds: optionalPositiveIntegerJsonArray(argv["domain-ids"], "--domain-ids", format),
                mode: argv.mode,
              })
              await executeAnalyticsCommand("analytics-agent datasource load", argv as Record<string, unknown>, ROUTES.datasourceLoad, body)
            },
          )
        return commandGroup(datasource, "analytics-agent datasource")
      })
      .command("domain", "Manage Analytics Agent domains", (domain) => {
        domain
          .command(
            "list",
            "List domains",
            (y) => y.option("with-tables", { type: "boolean", describe: "Include bound tables" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent domain list", argv as Record<string, unknown>, ROUTES.domainList, {}, {
                withTables: argv["with-tables"],
              })
            },
          )
          .command(
            "create",
            "Create domain",
            (y) =>
              y
                .option("name", { type: "string", describe: "Domain name" })
                .option("description", { type: "string", describe: "Domain description" })
                .option("datasource-id", { type: "number", describe: "Datasource ID" })
                .option("sample-questions", { type: "string", describe: "Sample questions JSON array" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent domain create --sample-questions '[\"Q1\"]'", "Create a domain with sample questions"),
            async (argv) => {
              const body = mergeBody(parseJsonObject(argv.body, "--body"), {
                name: argv.name,
                description: argv.description,
                datasourceId: argv["datasource-id"],
                sampleQuestions: parseJsonArray(argv["sample-questions"], "--sample-questions"),
              })
              await executeAnalyticsCommand("analytics-agent domain create", argv as Record<string, unknown>, ROUTES.domainCreate, body)
            },
          )
          .command(
            "update <domain-id>",
            "Partially update a domain; omitted fields retain their values",
            (y) =>
              y
                .positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                .option("name", { type: "string", describe: "Domain name" })
                .option("description", { type: "string", describe: "Domain description" })
                .option("datasource-id", { type: "number", describe: "Datasource ID" })
                .option("sample-questions", { type: "string", describe: "Sample questions JSON array" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent domain update 27 --sample-questions '[\"Q1\"]'", "Update a domain's sample questions"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const body = mergeBody(parseJsonObject(argv.body, "--body", format), {
                name: argv.name,
                description: argv.description,
                datasourceId: argv["datasource-id"],
                sampleQuestions: parseJsonArray(argv["sample-questions"], "--sample-questions", format),
              })
              await executeAnalyticsCommand("analytics-agent domain update", argv as Record<string, unknown>, ROUTES.domainUpdate, body)
            },
          )
          .command(
            "detail <domain-id>",
            "Show domain detail",
            (y) =>
              y
                .positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                .option("with-tables", { type: "boolean", describe: "Include bound tables" })
                .epilogue("Note: join relations are NOT included in this response. Use 'domain joins list --domain-id <id>' to view joins."),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent domain detail", argv as Record<string, unknown>, ROUTES.domainDetail, {}, {
                withTables: argv["with-tables"],
              })
            },
          )
          .command(
            "delete <domain-id>",
            "Delete domain",
            (y) => y.positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" }),
            async (argv) => {
              await executeAnalyticsCommand("analytics-agent domain delete", argv as Record<string, unknown>, ROUTES.domainDelete, {})
            },
          )
          .command(
            "prompt",
            "Manage domain custom prompt",
            (prompt) => {
              prompt.command(
                "get <domain-id>",
                "Get current domain prompt",
                (y) => y.positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" }),
                async (argv) => {
                  const format = typeof argv.format === "string" ? argv.format : "json"
                  const t0 = Date.now()
                  try {
                    const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.domainPromptGet, {})
                    const bizErr = extractBusinessError(payload)
                    if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                    success(pickDomainPromptFields(unwrapResponse(payload)), { format, timeMs: Date.now() - t0 })
                  } catch (err) {
                    if (isHandledCliError(err)) return
                    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                      format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                    })
                  }
                },
              )
              prompt.command(
                "set <domain-id>",
                "Set domain custom prompt",
                (y) =>
                  y
                    .positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                    .option("prompt", { type: "string", describe: "Domain custom prompt (quote values containing spaces)" })
                    .option("prompt-file", { type: "string", describe: "Read the domain custom prompt from a UTF-8 file (use for long or multiline prompts)" })
                    .conflicts("prompt", "prompt-file")
                    .example(
                      "cz-cli analytics-agent domain prompt set 27 --prompt \"Answer with concise, data-backed explanations.\"",
                      "Set a short domain prompt",
                    )
                    .example(
                      "cz-cli analytics-agent domain prompt set 27 --prompt-file ./domain-prompt.md",
                      "Set a long or multiline domain prompt from a file",
                    ),
                async (argv) => {
                  const format = typeof argv.format === "string" ? argv.format : "json"
                  const promptFile = typeof argv["prompt-file"] === "string" ? argv["prompt-file"] : undefined
                  let prompt: string | undefined
                  if (promptFile) {
                    try {
                      prompt = await Bun.file(promptFile).text()
                    } catch {
                      error("USAGE_ERROR", `cannot read prompt file: ${promptFile}`, { format })
                      return
                    }
                  } else if (typeof argv.prompt === "string") {
                    prompt = argv.prompt.trim()
                  }
                  if (!prompt || prompt.trim() === "") {
                    error("USAGE_ERROR", "prompt is required; use --prompt for short text or --prompt-file for long/multiline text", { format })
                    return
                  }
                  const t0 = Date.now()
                  try {
                    const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.domainPromptSet, {
                      prompt,
                    })
                    const bizErr = extractBusinessError(payload)
                    if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                    success(pickDomainPromptFields(unwrapResponse(payload)), { format, timeMs: Date.now() - t0 })
                  } catch (err) {
                    if (isHandledCliError(err)) return
                    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                      format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                    })
                  }
                },
              )
              prompt.command(
                "clear <domain-id>",
                "Clear domain custom prompt",
                (y) => y.positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" }),
                async (argv) => {
                  const format = typeof argv.format === "string" ? argv.format : "json"
                  const t0 = Date.now()
                  try {
                    const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.domainPromptClear, {})
                    const bizErr = extractBusinessError(payload)
                    if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                    success(pickDomainPromptFields(unwrapResponse(payload)), { format, timeMs: Date.now() - t0 })
                  } catch (err) {
                    if (isHandledCliError(err)) return
                    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                      format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                    })
                  }
                },
              )
              return commandGroup(prompt, "analytics-agent domain prompt")
            },
          )
          .command(
            "table",
            "Manage domain tables",
            (table) => {
              table.command(
                "add <domain-id>",
                "Add table to domain",
                (y) =>
                  y
                    .positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                    .option("datasource-id", { type: "number", describe: "Datasource ID (required for lakehouse type)" })
                    .option("workspace", { type: "string", describe: "Workspace name (required for lakehouse type; also accepts -w from global options)" })
                    .option("schema", { type: "string", describe: "Schema name (required for lakehouse type)" })
                    .option("path", { type: "string", describe: "Table path shorthand: workspace:X/schema:Y/table:Z — workspace, schema, and table-name are extracted automatically" })
                    .option("table-name", { alias: "table", type: "string", describe: "Table name (can be omitted when --path includes table:Z)" })
                    .option("display-name", { type: "string", describe: "Non-empty dataset display name (defaults to table-name when omitted)" })
                    .option("description", { type: "string", describe: "Dataset description" })
                    .option("body", { type: "string", describe: "Full request body as JSON object (overrides individual flags)" })
                    .epilogue(
                      [
                        "Notes:",
                        "  --workspace, --schema, --table-name are required for lakehouse datasources.",
                        "  --display-name defaults to --table-name when not provided; explicit empty or whitespace-only names are rejected.",
                        "",
                        "Examples:",
                        "  cz-cli analytics-agent domain table add 27 --datasource-id 603 --workspace datagpt_ws --schema retail --table orders",
                        "  cz-cli analytics-agent domain table add 27 --datasource-id 603 --path workspace:datagpt_ws/schema:retail/table:orders",
                        "  以上两种写法等效，--path 会自动解析 workspace/schema/table-name。",
                      ].join("\n"),
                    ),
                async (argv) => {
                  const format = typeof argv.format === "string" ? argv.format : "json"
                  const pathParsed = parseTablePath(argv.path as string | undefined)
                  const parsedBody = parseJsonObject(argv.body, "--body")
                  const resolvedTableName = requiredTableName(argv["table-name"] ?? pathParsed.tableName ?? parsedBody.tableName, format)
                  const body = mergeBody(parsedBody, {
                    datasourceId: argv["datasource-id"],
                    workspace: (argv.workspace as string | undefined) ?? pathParsed.workspace,
                    schema: (argv.schema as string | undefined) ?? pathParsed.schema,
                    tableName: resolvedTableName,
                    displayName: requiredName(
                      argv["display-name"] !== undefined
                        ? argv["display-name"]
                        : Object.hasOwn(parsedBody, "displayName")
                          ? parsedBody.displayName
                          : resolvedTableName,
                      "--display-name / body.displayName",
                      format,
                    ),
                    description: argv.description,
                  })
                  await executeAnalyticsCommand("analytics-agent domain table add", argv as Record<string, unknown>, ROUTES.domainTableAdd, body)
                },
              )
              table.command(
                "remove <domain-id> <table-id>",
                "Remove table from domain",
                (y) =>
                  y
                    .positional("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                    .positional("table-id", { type: "number", demandOption: true, describe: "Table ID" }),
                async (argv) => {
                  await executeAnalyticsCommand("analytics-agent domain table remove", argv as Record<string, unknown>, ROUTES.domainTableRemove, {})
                },
              )
              return commandGroup(table, "analytics-agent domain table")
            },
          )
          .command("joins", "Manage domain join relations", (joins) => {
            let joinRelations: Record<string, unknown>[]
            joins
              .wrap(100)
              .command(
                "list",
                "List join relations saved to a domain",
                (y) =>
                  y
                    .option("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                    .epilogue([
                      "Note: 'domain detail' does NOT return join relations. Use this command to verify joins after 'joins apply'.",
                      "",
                      "Example:",
                      "  cz-cli analytics-agent domain joins list --domain-id 27",
                    ].join("\n")),
                async (argv) => {
                  await executeAnalyticsCommand("analytics-agent domain joins list", argv as Record<string, unknown>, ROUTES.domainJoinList, {})
                },
              )
              .command(
                "apply",
                "Apply joins",
                (y) =>
                  y.option("join", {
                    type: "string",
                    array: true,
                    nargs: 1,
                    demandOption: true,
                    describe:
                      "Join format: ID:TABLE.COLUMN=JOIN_ID:JOIN_TABLE.JOIN_COLUMN@RELATION. Read ID/table pairs from 'domain detail <domainId> --with-tables'. Never infer table names. Relation: n:1, 1:1, or 1:n. May be repeated.",
                  })
                  .option("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                  .middleware((argv) => {
                    // Let the parser report arity, missing options, and nonnumeric IDs.
                    if (y.parsed && y.parsed.error) return
                    if (argv.join === undefined || argv["domain-id"] === undefined || Number.isNaN(argv["domain-id"])) return
                    const format = typeof argv.format === "string" ? argv.format : "json"
                    const rawJoins = Array.isArray(argv.join) ? argv.join : [argv.join]
                    if (rawJoins.length === 0) {
                      handledError("USAGE_ERROR", "At least one --join value is required", { format, exitCode: EXIT_USAGE_ERROR })
                    }
                    joinRelations = rawJoins.map((raw, index) => {
                      try {
                        return parseJoinFlag(String(raw))
                      } catch (err) {
                        handledError("USAGE_ERROR", `--join item ${index + 1}: ${err instanceof Error ? err.message : String(err)}`, {
                          format,
                          exitCode: EXIT_USAGE_ERROR,
                        })
                      }
                    })
                    positiveIntegerValue(argv["domain-id"], "--domain-id", format)
                  }, /* applyBeforeValidation */ true)
                  .epilogue([
                    "HARD RULES:",
                    "  1. Run 'domain detail <domainId> --with-tables' and verify both ID/name pairs:",
                    "       tables[datasetId].tableName === tableName",
                    "       tables[joinDatasetId].tableName === joinTableName",
                    "  2. Treat each datasetId/tableName pair as atomic; never mix values from different records.",
                    "  3. Copy tableName exactly. Never use physicalTable/displayName or reconstruct it.",
                    "     Never add v_gpt_.",
                    "  4. If either pair cannot be verified, do not apply and do not retry with guessed values.",
                    "Repeat --join for multiple relation strings; JSON values are not accepted.",
                    "CLI expectations: results use unique zero-based indexes and string statuses applied/already_exists/rejected.",
                    "When present, submittedCount must equal the number of applied results for CLI verification.",
                    "Backend response semantics and normalization are not independently verified.",
                    "",
                    "Example (replace every value with one verified table/column pair):",
                    "  cz-cli analytics-agent domain joins apply --domain-id 27 \\",
                    "    --join '990:ws.retail.v_gpt_table1.id=991:ws.retail.v_gpt_table2.order_id@n:1'",
                    "  # Verify with:",
                    "  cz-cli analytics-agent domain joins list --domain-id 27",
                  ].join("\n")),
                async (argv) => {
                  const format = typeof argv.format === "string" ? argv.format : "json"
                  const t0 = Date.now()
                  try {
                    const ctx = await resolveAnalyticsContext(argv as Record<string, unknown>)
                    const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.domainJoinApply, { joins: joinRelations }, {}, ctx)
                    const bizErr = extractBusinessError(payload)
                    if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                    const responseData = payload && typeof payload === "object" ? (payload as Record<string, unknown>).data : undefined
                    reportJoinApply(responseData, joinRelations.length, format, Date.now() - t0)
                  } catch (err) {
                    if (isHandledCliError(err)) return
                    error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                      format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                    })
                  }
                },
              )
            return commandGroup(joins, "analytics-agent domain joins")
          })
        return commandGroup(domain, "analytics-agent domain")
      })
      .command(["table", "dataset"], "Manage Analytics Agent datasets and table semantics", (table) => {
        table.command(
          "list",
          "List registered datasets with their canonical table names",
          (y) => y
            .option("datasource-id", { type: "number", describe: "Datasource ID" })
            .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array" })
            .option("page-num", { type: "number", describe: "Page number" })
            .option("page-size", { type: "number", describe: "Page size" }),
          async (argv) => {
            const format = typeof argv.format === "string" ? argv.format : "json"
            const domainIds = resourceDomainIds(argv["domain-ids"], format)
            await executeAnalyticsCommand("analytics-agent dataset list", argv as Record<string, unknown>, ROUTES.datasetList, {
              sourceId: argv["datasource-id"], domainIds, pageNum: argv["page-num"], pageSize: argv["page-size"],
            })
          },
        )
        table.command(
          "detail",
          "Show a dataset by ID or resolve its table name in the current workspace/schema",
          (y) => y
            .option("dataset-id", { type: "number", describe: "Dataset ID" })
            .option("table-name", { type: "string", describe: "Registered name or physical table name; short names are resolved from dataset metadata" })
            .option("datasource-id", { type: "number", describe: "Datasource ID to restrict name resolution" })
            .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array" })
            .conflicts("dataset-id", "table-name"),
          async (argv) => {
            const format = typeof argv.format === "string" ? argv.format : "json"
            const datasetId = positiveIntegerValue(argv["dataset-id"], "--dataset-id", format)
            const domainIds = resourceDomainIds(argv["domain-ids"], format)
            if (datasetId === undefined && !trimmedString(argv["table-name"])) {
              handledError("USAGE_ERROR", "Provide --dataset-id or --table-name", { format, exitCode: EXIT_USAGE_ERROR })
            }
            await executeAnalyticsCommand("analytics-agent dataset detail", argv as Record<string, unknown>, ROUTES.datasetDetail, {}, {
              datasetId,
              tableName: argv["table-name"],
              datasourceId: argv["datasource-id"],
              domainIds,
            })
          },
        )
        table.command(
          "refresh",
          "Refresh source columns and the managed view of a registered Lakehouse dataset",
          (y) => y
            .option("dataset-id", { type: "number", demandOption: true, describe: "Registered dataset ID" })
            .option("force", { type: "boolean", default: false, describe: "Invalidate the index timestamp for reindexing after sync. Manual view edits are still protected." }),
          async (argv) => {
            const format = typeof argv.format === "string" ? argv.format : "json"
            const datasetId = positiveIntegerValue(argv["dataset-id"], "--dataset-id", format)
            await executeAnalyticsCommand("analytics-agent dataset refresh", argv as Record<string, unknown>, ROUTES.datasetRefresh, {
              datasetId,
              force: argv.force,
            })
          },
        )
        table.command("semantics", "Manage dataset column semantics", (semantics) => {
          semantics
            .command(
              "list <dataset-id>",
              "List semantics for all columns in a dataset",
              (y) => y.positional("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.tableSemanticsList, {})
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  const data = unwrapResponse(payload)
                  const items = Array.isArray(data) ? data : []
                  success(items.map((item) => pickTableSemanticsFields(item)), { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
            .command(
              "get <dataset-id> <attr-id>",
              "Show semantics detail of one dataset column",
              (y) =>
                y
                  .positional("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" })
                  .positional("attr-id", { type: "number", demandOption: true, describe: "Column attribute ID" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.tableSemanticsGet, {})
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  success(pickTableSemanticsFields(unwrapResponse(payload)), { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
            .command(
              "set <dataset-id> <attr-id>",
              "Update semantics of one dataset column",
              (y) =>
                y
                  .positional("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" })
                  .positional("attr-id", { type: "number", demandOption: true, describe: "Column attribute ID" })
                  .option("alias", { type: "string", describe: "Alias JSON array" })
                  .option("description", { type: "string", describe: "Column description" })
                  .option("semantic-type", { type: "string", describe: "Semantic type" })
                  .option("semantic-type-properties", { type: "string", describe: "Semantic type properties JSON object" })
                  .option("intended-types", { type: "string", describe: "Intended types JSON array" })
                  .option("hidden", { type: "boolean", describe: "Whether the column is hidden" })
                  .option("dimension", { type: "boolean", describe: "Whether the column is a dimension" })
                  .option("index", { type: "boolean", describe: "Whether the column is indexed" })
                  .option("dict-code", { type: "string", describe: "Dictionary code" })
                  .option("body", { type: "string", describe: "Full request body as an inline JSON object; use only for short values" })
                  .option("body-file", { type: "string", describe: "Read the full request body from a UTF-8 JSON object file; recommended for long, multiline, quoted, or non-ASCII text" })
                  .epilogue([
                    "For long, multiline, quoted, or non-ASCII semantics, use --body-file instead of inline --alias, --description, or --body values.",
                    "The file must contain one JSON object. Individual field options override values from the file.",
                    "Do not pass both --body and --body-file.",
                    "",
                    "Example semantics.json:",
                    "  {",
                    "    \"alias\": [\"会员\", \"高价值客户\"],",
                    "    \"description\": \"具有较长业务定义的客户字段\",",
                    "    \"dimension\": true",
                    "  }",
                    "",
                    "Example:",
                    "  cz-cli analytics-agent table semantics set 180 12 --body-file ./semantics.json",
                  ].join("\n")),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                let body: Record<string, unknown>
                try {
                  body = await resolveTableSemanticsSetBody(argv as Record<string, unknown>)
                } catch (err) {
                  error("USAGE_ERROR", err instanceof Error ? err.message : String(err), { format })
                  return
                }
                if (Object.keys(body).length === 0) {
                  error("USAGE_ERROR", "At least one semantics field is required", { format })
                  return
                }
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.tableSemanticsSet, body)
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  success(pickTableSemanticsFields(unwrapResponse(payload)), { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
            .command(
              "prop <dataset-id> <attr-id>",
              "Update one semantics property of a dataset column",
              (y) =>
                y
                  .positional("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" })
                  .positional("attr-id", { type: "number", demandOption: true, describe: "Column attribute ID" })
                  .option("property", { type: "string", demandOption: true, describe: "Property name" })
                  .option("value", { type: "string", demandOption: true, describe: "Property value, JSON is accepted" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.tableSemanticsProp, {
                    property: argv.property,
                    value: parseLooseJsonValue(String(argv.value)),
                  })
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  success(pickTableSemanticsFields(unwrapResponse(payload)), { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
          return commandGroup(semantics, "analytics-agent table semantics")
        })
        table.command(
          "update",
          "Update a dataset in one domain (--dataset-id or --table-name, and --domain-id are required)",
          (y) =>
            y
              .option("dataset-id", { type: "number", describe: "Dataset ID (or use --table-name)" })
              .option("table-name", { type: "string", describe: "Registered or physical table name; resolves short names in the current workspace/schema" })
              .option("datasource-id", { type: "number", describe: "Datasource ID to restrict name resolution" })
              .conflicts("dataset-id", "table-name")
              .option("domain-id", { type: "number", demandOption: true, describe: "Required domain scope; never inferred from the dataset ID or table name" })
              .option("name", { type: "string", describe: "New display name" })
              .option("description", { type: "string", describe: "New description" })
              .epilogue([
                "IMPORTANT: pass a dataset ID or table name and its owning domain ID explicitly.",
                "Use 'domain detail <domainId> --with-tables' to verify that the dataset belongs to the domain.",
                "",
                "Example:",
                "  cz-cli analytics-agent table update --dataset-id 9 --domain-id 2 --name orders",
                "  cz-cli analytics-agent dataset update --table-name orders --domain-id 2 --description 'Order facts'",
              ].join("\n")),
          async (argv) => runTableUpdate(argv as Record<string, unknown>),
        )
        return commandGroup(table, "analytics-agent table")
      })

      .command("column", "Manage Analytics Agent columns", (column) => {
        column.command("virtual", "Manage dataset virtual columns", (virtual) => {
          virtual
            .command(
              "list [dataset-id]",
              "List virtual columns of a dataset",
              (y) =>
                y
                  .positional("dataset-id", { type: "number", describe: "Dataset ID" })
                  .option("dataset-id", { type: "number", describe: "Dataset ID" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                const datasetId = resolveColumnVirtualDatasetId(argv as Record<string, unknown>)
                if (datasetId === undefined) {
                  error("USAGE_ERROR", "dataset-id is required", { format })
                  return
                }
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(
                    { ...(argv as Record<string, unknown>), "dataset-id": datasetId },
                    ROUTES.columnVirtualList,
                    {},
                  )
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  const data = unwrapResponse(payload)
                  const items = Array.isArray(data) ? data as Record<string, unknown>[] : []
                  success(items.map((item) => ({
                    attrId: item.attrId,
                    datasetId: item.datasetId,
                    name: item.name,
                    type: item.type,
                    expression: item.expression,
                  })), { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
            .command(
              "compile",
              "Compile a virtual column expression without persisting it",
              (y) =>
                y
                  .option("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" })
                  .option("name", { type: "string", demandOption: true, describe: "Virtual column name" })
                  .option("type", { type: "string", demandOption: true, describe: "Virtual column type" })
                  .option("expression", { type: "string", describe: "Virtual column expression" })
                  .option("logic-rule", { type: "string", describe: "Raw logicRule JSON object" })
                  .option("body", { type: "string", describe: "Full request body as JSON object" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                let body: Record<string, unknown>
                try {
                  body = resolveColumnVirtualBody(argv as Record<string, unknown>)
                } catch (err) {
                  error("USAGE_ERROR", err instanceof Error ? err.message : String(err), { format })
                  return
                }
                if (body.expression === undefined && body.logicRule === undefined) {
                  error("USAGE_ERROR", "Either --expression or --logic-rule is required", { format })
                  return
                }
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.columnVirtualCompile, body)
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  const data = unwrapResponse(payload) as Record<string, unknown> | null
                  success(data ? {
                    datasetId: data.datasetId,
                    name: data.name,
                    type: data.type,
                    expression: data.expression,
                    sampleValues: data.sampleValues,
                  } : {}, { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
            .command(
              "set",
              "Create and persist a virtual column",
              (y) =>
                y
                  .option("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" })
                  .option("name", { type: "string", demandOption: true, describe: "Virtual column name" })
                  .option("type", { type: "string", demandOption: true, describe: "Virtual column type" })
                  .option("expression", { type: "string", describe: "Virtual column expression" })
                  .option("logic-rule", { type: "string", describe: "Raw logicRule JSON object" })
                  .option("body", { type: "string", describe: "Full request body as JSON object" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                let body: Record<string, unknown>
                try {
                  body = resolveColumnVirtualBody(argv as Record<string, unknown>)
                } catch (err) {
                  error("USAGE_ERROR", err instanceof Error ? err.message : String(err), { format })
                  return
                }
                if (body.expression === undefined && body.logicRule === undefined) {
                  error("USAGE_ERROR", "Either --expression or --logic-rule is required", { format })
                  return
                }
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.columnVirtualSet, body)
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  const data = unwrapResponse(payload) as Record<string, unknown> | null
                  success(data ? {
                    attrId: data.attrId,
                    datasetId: data.datasetId,
                    name: data.name,
                    type: data.type,
                    expression: data.expression,
                  } : {}, { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
            .command(
              "delete",
              "Delete a persisted virtual column",
              (y) =>
                y
                  .option("dataset-id", { type: "number", demandOption: true, describe: "Dataset ID" })
                  .option("attr-id", { type: "number", demandOption: true, describe: "Virtual column attribute ID" }),
              async (argv) => {
                const format = typeof argv.format === "string" ? argv.format : "json"
                const t0 = Date.now()
                try {
                  const payload = await requestAnalytics(argv as Record<string, unknown>, ROUTES.columnVirtualDelete, {})
                  const bizErr = extractBusinessError(payload)
                  if (bizErr) { error(bizErr.code, bizErr.message, { format }); return }
                  success({}, { format, timeMs: Date.now() - t0 })
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), {
                    format, ...(err instanceof AnalyticsHttpError ? { extra: { request: err.request } } : {}),
                  })
                }
              },
            )
          return commandGroup(virtual, "analytics-agent column virtual")
        })
        return commandGroup(column, "analytics-agent column")
      })

      .command("metric", "Manage Analytics Agent metrics", (metric) => {
        metric
          .command(
            "list",
            "List metrics with optional domain and datasource filters",
            (y) =>
              y
                .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array; omit or use [] for no domain filter" })
                .option("datasource-id", { type: "number", describe: "Datasource ID" })
                .option("table-name", { type: "string", describe: "Filter by registered or physical table name; short names resolve in the current workspace/schema" })
                .option("page-num", { type: "number", describe: "Page number" })
                .option("page-size", { type: "number", describe: "Page size" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent metric list --page-size 20", "不按分析域过滤，分页列出指标。")
                .example("cz-cli analytics-agent metric list --domain-ids '[5]'", "如果只查一个域，就这样写。")
                .example("cz-cli analytics-agent metric list --domain-ids '[5,6]'", "如果要同时查多个域，就这样写。"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = parseJsonObject(argv.body, "--body", format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const body = mergeBody(patch, {
                domainIds,
                datasourceId: argv["datasource-id"],
                tableName: argv["table-name"],
                pageNum: argv["page-num"],
                pageSize: argv["page-size"],
              })
              await executeAnalyticsCommand("analytics-agent metric list", argv as Record<string, unknown>, ROUTES.simpleMetricList, body)
            },
          )
          .command(
            "create",
            "Create a simple metric",
            (y) =>
              y
                .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array; omit or use [] for an unbound definition" })
                .option("datasource-id", { type: "number", describe: "Datasource ID; defaults to the system datasource when omitted" })
                .option("table-name", { type: "string", demandOption: true, describe: "Registered or physical table name; short names resolve in the current workspace/schema" })
                .option("name", { type: "string", demandOption: true, describe: "Metric name" })
                .option("expression", { type: "string", demandOption: true, describe: "Metric aggregate expression" })
                .option("alias", { type: "string", describe: "Metric alias list, JSON array or comma-separated list" })
                .option("description", { type: "string", describe: "Metric description" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent metric create --table-name orders --name total --expression 'count(*)'", "创建独立指标，使用系统默认数据源。")
                .example(
                  "cz-cli analytics-agent metric create --domain-ids '[5]' --datasource-id 824 --table-name orders --name total_amount --expression sum(amount)",
                  "如果只创建到一个域，就这样写。",
                )
                .example(
                  "cz-cli analytics-agent metric create --domain-ids '[5,6]' --datasource-id 824 --table-name orders --name total_amount --expression sum(amount)",
                  "如果要同时绑定多个域，就这样写。",
                ),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = parseJsonObject(argv.body, "--body", format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const body = mergeBody(patch, {
                datasourceId: argv["datasource-id"],
                tableName: argv["table-name"],
                names: [argv.name],
                aggExpr: argv.expression,
                alias: parseStringList(argv.alias, "--alias"),
                description: argv.description,
                domainIds,
              })
              await executeAnalyticsCommand("analytics-agent metric create", argv as Record<string, unknown>, ROUTES.simpleMetricCreate, body)
            },
          )
          .command(
            "update <metric-id>",
            "Partially update a metric definition, preserving all domain bindings",
            (y) =>
              y
                .positional("metric-id", { type: "number", demandOption: true, describe: "Metric ID" })
                .option("domain-ids", { type: "string", hidden: true, describe: "Use metric update-domains instead" })
                .option("datasource-id", { type: "number", describe: "Datasource ID" })
                .option("table-name", { type: "string", describe: "Registered or physical table name; short names resolve in the current workspace/schema" })
                .option("name", { type: "string", describe: "Metric name" })
                .option("expression", { type: "string", describe: "Metric aggregate expression" })
                .option("alias", { type: "string", describe: "Metric aliases, JSON array or comma-separated list; '[]' clears aliases" })
                .option("description", { type: "string", describe: "Metric description; an empty string clears it" })
                .option("base-version-id", { type: "number", describe: "Base version ID for optimistic concurrency" })
                .option("version-description", { type: "string", describe: "Description of the new version" })
                .option("status", { type: "string", choices: ["ENABLE", "DISABLE"], describe: "Metric status" })
                .option("body", { type: "string", describe: "Patch JSON object; domainIds is not supported. Omitted or null fields retain their values" })
                .example(
                  "cz-cli analytics-agent metric update 9 --alias '[\"净营收\"]'",
                  "只更新别名，保留现有定义和分析域绑定。",
                )
                .example(
                  "cz-cli analytics-agent metric update 9 --description '更新后的描述'",
                  "只更新描述；修改分析域绑定请使用 metric update-domains。",
                ),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const body = mergeBody(parseJsonObject(argv.body, "--body", format), {
                id: requiredPositiveIntegerValue(argv["metric-id"], "--metric-id", format),
                datasourceId: positiveIntegerValue(argv["datasource-id"], "--datasource-id", format),
                tableName: argv["table-name"],
                names: argv.name === undefined ? undefined : [argv.name],
                aggExpr: argv.expression,
                alias: parseStringList(argv.alias, "--alias", true),
                description: argv.description,
                baseVersionId: positiveIntegerValue(argv["base-version-id"], "--base-version-id", format),
                versionDescription: argv["version-description"],
                status: argv.status,
              })
              if (argv["domain-ids"] !== undefined || "domainIds" in body || "domains" in body) {
                handledError("USAGE_ERROR", "Use metric update-domains to change domain bindings; metric update only changes the definition", { format, exitCode: EXIT_USAGE_ERROR })
              }
              if (!["datasourceId", "tableName", "names", "description", "aggExpr", "aggFunction", "aggCol", "ext", "alias", "status"].some((key) => body[key] !== undefined && body[key] !== null)) {
                handledError("USAGE_ERROR", "At least one metric definition field is required", { format, exitCode: EXIT_USAGE_ERROR })
              }
              await executeAnalyticsCommand("analytics-agent metric update", argv as Record<string, unknown>, ROUTES.simpleMetricPartialUpdate, body)
            },
          )
          .command(
            "update-domains <metric-id>",
            "Replace a metric's domain bindings without changing its definition",
            (y) =>
              y
                .positional("metric-id", { type: "number", demandOption: true, describe: "Metric ID" })
                .option("domain-ids", { type: "string", demandOption: true, describe: "Complete domain IDs JSON array; '[]' clears all bindings" })
                .example("cz-cli analytics-agent metric update-domains 9 --domain-ids '[5,6]'", "替换全部分析域绑定为 5 和 6。")
                .example("cz-cli analytics-agent metric update-domains 9 --domain-ids '[]'", "清空全部分析域绑定，保留指标定义。"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const id = requiredPositiveIntegerValue(argv["metric-id"], "--metric-id", format)
              const domainIds = resourceDomainIds(argv["domain-ids"], format)
              if (!domainIds) {
                handledError("USAGE_ERROR", "--domain-ids must be a JSON array of positive integers; use [] to clear all bindings", { format, exitCode: EXIT_USAGE_ERROR })
              }
              await executeAnalyticsCommand("analytics-agent metric update-domains", argv as Record<string, unknown>, ROUTES.simpleMetricUpdateDomains, { id, domainIds })
            },
          )
          .command(
            "detail <metric-id>",
            "Show metric detail",
            (y) =>
              y.positional("metric-id", { type: "number", demandOption: true, describe: "Metric ID" }),
            async (argv) => {
              const body = mergeBody({}, { id: argv["metric-id"] })
              await executeAnalyticsCommand("analytics-agent metric detail", argv as Record<string, unknown>, ROUTES.simpleMetricDetail, body)
            },
          )
          .command(
            "validate",
            "Validate a metric definition",
            (y) =>
              y
                .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array; omit or use [] for an unbound definition" })
                .option("datasource-id", { type: "number", describe: "Datasource ID; defaults to the system datasource when omitted" })
                .option("table-name", { type: "string", demandOption: true, describe: "Registered or physical table name; short names resolve in the current workspace/schema" })
                .option("name", { type: "string", demandOption: true, describe: "Metric name" })
                .option("expression", { type: "string", demandOption: true, describe: "Metric aggregate expression" })
                .option("alias", { type: "string", describe: "Metric alias list, JSON array or comma-separated list" })
                .option("description", { type: "string", describe: "Metric description" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent metric validate --table-name orders --name total --expression 'count(*)'", "校验独立指标，使用系统默认数据源。")
                .example(
                  "cz-cli analytics-agent metric validate --domain-ids '[5]' --datasource-id 824 --table-name orders --name total_amount --expression sum(amount)",
                  "如果只校验一个域，就这样写。",
                )
                .example(
                  "cz-cli analytics-agent metric validate --domain-ids '[5,6]' --datasource-id 824 --table-name orders --name total_amount --expression sum(amount)",
                  "如果要同时校验多个域，就这样写。",
                ),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = parseJsonObject(argv.body, "--body", format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const body = mergeBody(patch, {
                datasourceId: argv["datasource-id"],
                tableName: argv["table-name"],
                names: [argv.name],
                aggExpr: argv.expression,
                alias: parseStringList(argv.alias, "--alias"),
                description: argv.description,
                domainIds,
              })
              await executeAnalyticsCommand("analytics-agent metric validate", argv as Record<string, unknown>, ROUTES.simpleMetricValidate, body)
            },
          )
          .command(
            "enable [metric-id]",
            "Enable one metric, or all metrics in a domain with --all --domain-id",
            (y) =>
              y
                .positional("metric-id", { type: "number", describe: "Metric ID (omit and use --all --domain-id for a batch)" })
                .option("all", { type: "boolean", describe: "Enable every metric in --domain-id" })
                .option("domain-id", { type: "number", describe: "Domain ID (required with --all)" })
                .option("datasource-id", { type: "number", describe: "Filter the batch to one datasource" })
                .example("cz-cli analytics-agent metric enable 197", "Enable a single metric")
                .example("cz-cli analytics-agent metric enable --all --domain-id 27", "Enable all metrics in a domain"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              let target: StatusChangeMode
              try {
                target = resolveStatusChangeMode(argv as Record<string, unknown>, "metric-id", format)
              } catch (err) {
                if (isHandledCliError(err)) return
                throw err
              }
              if (target.mode === "single") {
                const body = mergeBody({}, { id: target.id })
                await executeAnalyticsCommand("analytics-agent metric enable", argv as Record<string, unknown>, ROUTES.simpleMetricEnable, body)
                return
              }
              await runBatchStatusChange(
                "analytics-agent metric enable --all",
                argv as Record<string, unknown>,
                "ENABLE",
                ROUTES.simpleMetricList,
                mergeBody({}, { domainIds: [target.domainId], datasourceId: target.datasourceId }),
                "names",
                (id, ctx) => requestAnalyticsData(argv as Record<string, unknown>, ROUTES.simpleMetricEnable, { id }, {}, ctx).then(() => {}),
              )
            },
          )
          .command(
            "disable [metric-id]",
            "Disable one metric, or all metrics in a domain with --all --domain-id",
            (y) =>
              y
                .positional("metric-id", { type: "number", describe: "Metric ID (omit and use --all --domain-id for a batch)" })
                .option("all", { type: "boolean", describe: "Disable every metric in --domain-id" })
                .option("domain-id", { type: "number", describe: "Domain ID (required with --all)" })
                .option("datasource-id", { type: "number", describe: "Filter the batch to one datasource" })
                .example("cz-cli analytics-agent metric disable 197", "Disable a single metric")
                .example("cz-cli analytics-agent metric disable --all --domain-id 27", "Disable all metrics in a domain"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              let target: StatusChangeMode
              try {
                target = resolveStatusChangeMode(argv as Record<string, unknown>, "metric-id", format)
              } catch (err) {
                if (isHandledCliError(err)) return
                throw err
              }
              if (target.mode === "single") {
                const body = mergeBody({}, { id: target.id })
                await executeStatusCommandWithUpdateFallback(
                  "analytics-agent metric disable",
                  argv as Record<string, unknown>,
                  ROUTES.simpleMetricDisable,
                  body,
                  ROUTES.simpleMetricPartialUpdate,
                  { id: target.id, status: "DISABLE" },
                )
                return
              }
              await runBatchStatusChange(
                "analytics-agent metric disable --all",
                argv as Record<string, unknown>,
                "DISABLE",
                ROUTES.simpleMetricList,
                mergeBody({}, { domainIds: [target.domainId], datasourceId: target.datasourceId }),
                "names",
                (id, ctx) => applyStatusChangeWithFallback(
                  argv as Record<string, unknown>, id, "DISABLE", ctx,
                  ROUTES.simpleMetricDisable, ROUTES.simpleMetricPartialUpdate,
                ),
              )
            },
          )
          .command(
            "delete <metric-id>",
            "Delete a metric",
            (y) =>
              y.positional("metric-id", { type: "number", demandOption: true, describe: "Metric ID" }),
            async (argv) => {
              const body = mergeBody({}, { id: argv["metric-id"] })
              await executeAnalyticsCommand("analytics-agent metric delete", argv as Record<string, unknown>, ROUTES.simpleMetricDelete, body)
            },
          )
        return commandGroup(metric, "analytics-agent metric")
      })
      .command("answer-builder", "Manage Analytics Agent answer builders", (answerBuilder) => {
        answerBuilder
          .command(
            "create",
            "Create an answer builder",
            (y) =>
              y
                .option("analysis-name", { type: "string", demandOption: true, describe: "Answer builder name" })
                .option("analysis-desc", { type: "string", describe: "Answer builder description" })
                .option("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array; omit or use [] for an unbound definition" })
                .option("content", { type: "string", describe: "Analysis DSL JSON (chartParams/outputColumns/relatedTables/sql) — see the syntax reference below" })
                .option("content-file", { type: "string", describe: "Read Analysis DSL JSON from a UTF-8 file; recommended for long or non-ASCII content" })
                .option("sql", { type: "string", describe: "SQL body, injected into content.sql. Single-quote it so the shell keeps ${...} placeholders intact (see notes below)" })
                .option("sql-file", { type: "string", describe: "Read SQL verbatim from a UTF-8 file; recommended for multiline SQL or ${...} placeholders" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .option("body-file", { type: "string", describe: "Read the base request body from a UTF-8 JSON object file" })
                .example(
                  "cz-cli analytics-agent answer-builder create --analysis-name total-sales --datasource-id 824 --domain-ids '[5]' --content '{\"outputColumns\":[{\"name\":\"total_amount\",\"metricName\":\"total_amount\",\"type\":\"decimal\"}]}' --sql 'select sum(amount) as total_amount'",
                  "如果只创建到一个域，就这样写。",
                )
                .example(
                  "cz-cli analytics-agent answer-builder create --analysis-name total-sales --datasource-id 824 --domain-ids '[5,6]' --content '{\"outputColumns\":[{\"name\":\"total_amount\",\"metricName\":\"total_amount\",\"type\":\"decimal\"}]}' --sql 'select sum(amount) as total_amount'",
                  "如果要同时创建到多个域，就这样写。",
                )
                .epilogue(ANSWER_BUILDER_DSL_HELP),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = await resolveAnswerBuilderBody(argv as Record<string, unknown>, format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const content = await resolveAnswerBuilderContent(argv as Record<string, unknown>, format, patch.content)
              const body = mergeBody(patch, {
                analysisName: argv["analysis-name"],
                analysisDesc: argv["analysis-desc"],
                datasourceId: argv["datasource-id"],
                domainIds,
                content,
              })
              await executeAnalyticsCommand("analytics-agent answer-builder create", argv as Record<string, unknown>, ROUTES.answerBuilderCreate, body)
            },
          )
          .command(
            "update <analysis-id>",
            "Partially update an answer builder; omitted fields retain their values",
            (y) =>
              y
                .positional("analysis-id", { type: "number", demandOption: true, describe: "Answer builder ID" })
                .option("analysis-name", { type: "string", describe: "Answer builder name" })
                .option("analysis-desc", { type: "string", describe: "Answer builder description" })
                .option("datasource-id", { type: "number", describe: "Datasource ID" })
                .option("domain-ids", { type: "string", describe: "Domain IDs JSON array; omit to retain bindings, [] clears all bindings" })
                .option("content", { type: "string", describe: "Analysis DSL JSON (chartParams/outputColumns/relatedTables/sql) — see the syntax reference below" })
                .option("content-file", { type: "string", describe: "Read Analysis DSL JSON from a UTF-8 file; recommended for long or non-ASCII content" })
                .option("sql", { type: "string", describe: "SQL body, injected into content.sql. Single-quote it so the shell keeps ${...} placeholders intact (see notes below)" })
                .option("sql-file", { type: "string", describe: "Read SQL verbatim from a UTF-8 file; recommended for multiline SQL or ${...} placeholders" })
                .option("body-file", { type: "string", describe: "Read the base request body from a UTF-8 JSON object file" })
                .option("base-version-id", { type: "number", describe: "Base version ID for optimistic concurrency" })
                .option("version-description", { type: "string", describe: "Description of the new version" })
                .option("status", { type: "string", choices: ["ENABLE", "DISABLE"], describe: "Answer Builder status" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent answer-builder update 9 --analysis-desc '新的说明'", "只更新描述，保留 SQL/DSL、名称、数据源和域绑定。")
                .example("cz-cli analytics-agent answer-builder update 9 --domain-ids '[]'", "清空全部分析域绑定，保留定义。")
                .epilogue(ANSWER_BUILDER_DSL_HELP),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = await resolveAnswerBuilderBody(argv as Record<string, unknown>, format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const content = argv.content !== undefined || argv["content-file"] !== undefined || argv.sql !== undefined || argv["sql-file"] !== undefined || patch.content !== undefined
                ? await resolveAnswerBuilderContent(argv as Record<string, unknown>, format, patch.content)
                : undefined
              const body = mergeBody(patch, {
                id: requiredPositiveIntegerValue(argv["analysis-id"], "--analysis-id", format),
                analysisName: argv["analysis-name"],
                analysisDesc: argv["analysis-desc"],
                datasourceId: argv["datasource-id"],
                domainIds,
                content,
                baseVersionId: positiveIntegerValue(argv["base-version-id"], "--base-version-id", format),
                versionDescription: argv["version-description"],
                status: argv.status,
              })
              if (!["analysisName", "analysisDesc", "datasourceId", "domainIds", "content", "status", "extObj"].some((key) => body[key] !== undefined && body[key] !== null)) {
                handledError("USAGE_ERROR", "At least one answer builder field is required", { format, exitCode: EXIT_USAGE_ERROR })
              }
              await executeAnalyticsCommand("analytics-agent answer-builder update", argv as Record<string, unknown>, ROUTES.answerBuilderUpdate, body)
            },
          )
          .command(
            "enable [analysis-id]",
            "Enable one answer builder, or all in a domain with --all --domain-id",
            (y) =>
              y
                .positional("analysis-id", { type: "number", describe: "Answer builder ID (omit and use --all --domain-id for a batch)" })
                .option("all", { type: "boolean", describe: "Enable every answer builder in --domain-id" })
                .option("domain-id", { type: "number", describe: "Domain ID (required with --all)" })
                .option("datasource-id", { type: "number", describe: "Filter the batch to one datasource" })
                .example("cz-cli analytics-agent answer-builder enable 9", "Enable a single answer builder")
                .example("cz-cli analytics-agent answer-builder enable --all --domain-id 27", "Enable all answer builders in a domain"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              let target: StatusChangeMode
              try {
                target = resolveStatusChangeMode(argv as Record<string, unknown>, "analysis-id", format)
              } catch (err) {
                if (isHandledCliError(err)) return
                throw err
              }
              if (target.mode === "single") {
                const body = mergeBody({}, { id: target.id })
                await executeAnalyticsCommand("analytics-agent answer-builder enable", argv as Record<string, unknown>, ROUTES.answerBuilderEnable, body)
                return
              }
              await runBatchStatusChange(
                "analytics-agent answer-builder enable --all",
                argv as Record<string, unknown>,
                "ENABLE",
                ROUTES.answerBuilderList,
                mergeBody({}, { domainIds: [target.domainId], datasourceId: target.datasourceId }),
                "analysisName",
                (id, ctx) => requestAnalyticsData(argv as Record<string, unknown>, ROUTES.answerBuilderEnable, { id }, {}, ctx).then(() => {}),
              )
            },
          )
          .command(
            "disable [analysis-id]",
            "Disable one answer builder, or all in a domain with --all --domain-id",
            (y) =>
              y
                .positional("analysis-id", { type: "number", describe: "Answer builder ID (omit and use --all --domain-id for a batch)" })
                .option("all", { type: "boolean", describe: "Disable every answer builder in --domain-id" })
                .option("domain-id", { type: "number", describe: "Domain ID (required with --all)" })
                .option("datasource-id", { type: "number", describe: "Filter the batch to one datasource" })
                .example("cz-cli analytics-agent answer-builder disable 9", "Disable a single answer builder")
                .example("cz-cli analytics-agent answer-builder disable --all --domain-id 27", "Disable all answer builders in a domain"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              let target: StatusChangeMode
              try {
                target = resolveStatusChangeMode(argv as Record<string, unknown>, "analysis-id", format)
              } catch (err) {
                if (isHandledCliError(err)) return
                throw err
              }
              if (target.mode === "single") {
                const body = mergeBody({}, { id: target.id })
                await executeStatusCommandWithUpdateFallback(
                  "analytics-agent answer-builder disable",
                  argv as Record<string, unknown>,
                  ROUTES.answerBuilderDisable,
                  body,
                  ROUTES.answerBuilderUpdate,
                  { id: target.id, status: "DISABLE" },
                )
                return
              }
              await runBatchStatusChange(
                "analytics-agent answer-builder disable --all",
                argv as Record<string, unknown>,
                "DISABLE",
                ROUTES.answerBuilderList,
                mergeBody({}, { domainIds: [target.domainId], datasourceId: target.datasourceId }),
                "analysisName",
                (id, ctx) => applyStatusChangeWithFallback(
                  argv as Record<string, unknown>, id, "DISABLE", ctx,
                  ROUTES.answerBuilderDisable, ROUTES.answerBuilderUpdate,
                ),
              )
            },
          )
          .command(
            "delete <analysis-id>",
            "Delete an answer builder",
            (y) =>
              y.positional("analysis-id", { type: "number", demandOption: true, describe: "Answer builder ID" }),
            async (argv) => {
              const body = mergeBody({}, { id: argv["analysis-id"] })
              await executeAnalyticsCommand("analytics-agent answer-builder delete", argv as Record<string, unknown>, ROUTES.answerBuilderDelete, body)
            },
          )
          .command(
            "detail <analysis-id>",
            "Show answer builder detail",
            (y) =>
              y.positional("analysis-id", { type: "number", demandOption: true, describe: "Answer builder ID" }),
            async (argv) => {
              const body = mergeBody({}, { id: argv["analysis-id"] })
              await executeAnalyticsCommand("analytics-agent answer-builder detail", argv as Record<string, unknown>, ROUTES.answerBuilderDetail, body)
            },
          )
          .command(
            "list",
            "List answer builders",
            (y) =>
              y
                .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array; omit or use [] for no domain filter" })
                .option("datasource-id", { type: "number", describe: "Datasource ID" })
                .option("page-num", { type: "number", describe: "Page number" })
                .option("page-size", { type: "number", describe: "Page size" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent answer-builder list --domain-ids '[5]'", "如果只查一个域，就这样写。")
                .example("cz-cli analytics-agent answer-builder list --domain-ids '[5,6]'", "如果要同时查多个域，就这样写。"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = parseJsonObject(argv.body, "--body", format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const body = mergeBody(patch, {
                domainIds,
                datasourceId: argv["datasource-id"],
                pageNum: argv["page-num"],
                pageSize: argv["page-size"],
              })
              await executeAnalyticsCommand("analytics-agent answer-builder list", argv as Record<string, unknown>, ROUTES.answerBuilderList, body)
            },
          )
          .command(
            "validate",
            "Validate an answer builder definition",
            (y) =>
              y
                .option("analysis-name", { type: "string", demandOption: true, describe: "Answer builder name" })
                .option("analysis-desc", { type: "string", describe: "Answer builder description" })
                .option("datasource-id", { type: "number", demandOption: true, describe: "Datasource ID" })
                .option("domain-ids", { type: "string", describe: "Optional domain IDs JSON array; omit or use [] for an unbound definition" })
                .option("content", { type: "string", describe: "Analysis DSL JSON (chartParams/outputColumns/relatedTables/sql) — see the syntax reference below" })
                .option("content-file", { type: "string", describe: "Read Analysis DSL JSON from a UTF-8 file; recommended for long or non-ASCII content" })
                .option("sql", { type: "string", describe: "SQL body, injected into content.sql. Single-quote it so the shell keeps ${...} placeholders intact (see notes below)" })
                .option("sql-file", { type: "string", describe: "Read SQL verbatim from a UTF-8 file; recommended for multiline SQL or ${...} placeholders" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .option("body-file", { type: "string", describe: "Read the base request body from a UTF-8 JSON object file" })
                .example(
                  "cz-cli analytics-agent answer-builder validate --analysis-name total-sales --datasource-id 824 --domain-ids '[5]' --content '{\"outputColumns\":[{\"name\":\"total_amount\",\"metricName\":\"total_amount\",\"type\":\"decimal\"}]}' --sql 'select sum(amount) as total_amount'",
                  "如果只校验一个域，就这样写。",
                )
                .example(
                  "cz-cli analytics-agent answer-builder validate --analysis-name total-sales --datasource-id 824 --domain-ids '[5,6]' --content '{\"outputColumns\":[{\"name\":\"total_amount\",\"metricName\":\"total_amount\",\"type\":\"decimal\"}]}' --sql 'select sum(amount) as total_amount'",
                  "如果要同时校验多个域，就这样写。",
                )
                .epilogue(ANSWER_BUILDER_DSL_HELP),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const patch = await resolveAnswerBuilderBody(argv as Record<string, unknown>, format)
              const domainIds = resourceDomainIds(argv["domain-ids"] ?? patch.domainIds, format)
              const content = await resolveAnswerBuilderContent(argv as Record<string, unknown>, format, patch.content)
              const body = mergeBody(patch, {
                analysisName: argv["analysis-name"],
                analysisDesc: argv["analysis-desc"],
                datasourceId: argv["datasource-id"],
                domainIds,
                content,
              })
              await executeAnalyticsCommand("analytics-agent answer-builder validate", argv as Record<string, unknown>, ROUTES.answerBuilderValidate, body)
            },
          )
        return commandGroup(answerBuilder, "analytics-agent answer-builder")
      })
      .command("knowledge", "Manage Analytics Agent knowledge", (knowledge) => {
        knowledge
          .command(
            "space",
            "Manage document knowledge spaces (the knowledge-base mechanism; create a space, then upload files)",
            (space) => {
              space
                .command(
                  "list",
                  "List knowledge spaces",
                  (y) => y.option("domain-id", { type: "number", describe: "Bound domain ID" }),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge space list", argv as Record<string, unknown>, ROUTES.knowledgeSpaceList, {}, {
                      domainId: argv["domain-id"],
                    })
                  },
                )
                .command(
                  "create",
                  "Create a document knowledge space for files; use knowledge file upload to add documents",
                  (y) =>
                    y
                      .option("name", { type: "string", demandOption: true, describe: "Space name" })
                      .option("description", { type: "string", describe: "Space description" })
                      .option("ocr-model-identifier", { type: "string", describe: "OCR model identifier" })
                      .epilogue("Knowledge spaces cannot be bound to domains. Domain bindings belong to nodes. After creating the space, bind a file node while uploading it with knowledge file upload <space-id> <local-file> --domain-ids '[5]'."),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge space create", argv as Record<string, unknown>, ROUTES.knowledgeSpaceCreate, {
                      name: argv.name,
                      description: argv.description,
                      ocrModelIdentifier: argv["ocr-model-identifier"],
                    })
                  },
                )
                .command(
                  "rename <space-id>",
                  "Rename a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("name", { type: "string", demandOption: true, describe: "New space name" }),
                  async (argv) => {
                    const body = { name: argv.name }
                    await executeAnalyticsCommand("analytics-agent knowledge space rename", argv as Record<string, unknown>, ROUTES.knowledgeSpaceRename, body)
                  },
                )
                .command(
                  "delete <space-id>",
                  "Delete a knowledge space",
                  (y) => y.positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" }),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge space delete", argv as Record<string, unknown>, ROUTES.knowledgeSpaceDelete, {})
                  },
                )
              return commandGroup(space, "analytics-agent knowledge space")
            },
          )
          .command(
            "folder",
            "Manage knowledge folders",
            (folder) => {
              folder
                .command(
                  "list <space-id>",
                  "List folder children in a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("parent-id", { type: "number", describe: "Parent folder node ID" })
                      .option("domain-id", { type: "number", describe: "Bound domain ID filter" }),
                  async (argv) => {
                    await executeKnowledgeNodeListCommand("analytics-agent knowledge folder list", argv as Record<string, unknown>, undefined)
                  },
                )
                .command(
                  "create <space-id>",
                  "Create a folder in a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("parent-id", { type: "number", describe: "Parent folder node ID" })
                      .option("name", { type: "string", demandOption: true, describe: "Folder name" }),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge folder create", argv as Record<string, unknown>, ROUTES.knowledgeFolderCreate, {
                      parentId: argv["parent-id"],
                      name: argv.name,
                    })
                  },
                )
                .command(
                  "by-path <space-id>",
                  "Find a folder node by remote path",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("path", { type: "string", demandOption: true, describe: "Remote folder path" }),
                  async (argv) => {
                    await executeKnowledgeNodeByPathCommand("analytics-agent knowledge folder by-path", argv as Record<string, unknown>, "folder")
                  },
                )
                .command(
                  "search <space-id>",
                  "Search folder nodes by name in a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("keyword", { type: "string", demandOption: true, describe: "Search keyword" })
                      .option("page-num", { type: "number", describe: "Page number" })
                      .option("page-size", { type: "number", describe: "Page size" }),
                  async (argv) => {
                    await executeKnowledgeNodeSearchCommand("analytics-agent knowledge folder search", argv as Record<string, unknown>, "folder")
                  },
                )
                .command(
                  "sort <space-id>",
                  "Update folder child order in a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("parent-id", { type: "number", describe: "Parent folder node ID, use 0 for root" })
                      .option("nodeIds", { type: "string", demandOption: true, describe: "Ordered child node IDs JSON array, e.g. '[1,2]'" })
                      .example("cz-cli analytics-agent knowledge folder sort 1 --parent-id 0 --nodeIds '[1,2]'", "Reorder root children"),
                  async (argv) => {
                    const format = typeof argv.format === "string" ? argv.format : "json"
                    const body = {
                      parentId: argv["parent-id"],
                      nodeIds: resolveKnowledgeFolderSortNodeIds(argv as Record<string, unknown>, format),
                    }
                    await executeAnalyticsCommand("analytics-agent knowledge folder sort", argv as Record<string, unknown>, ROUTES.knowledgeNodeSort, body)
                  },
                )
                .command(
                  "delete <space-id> <node-id>",
                  "Delete one folder node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge folder node ID" }),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge folder delete", argv as Record<string, unknown>, ROUTES.knowledgeNodeDelete, {})
                  },
                )
                .command(
                  "rename <space-id> <node-id>",
                  "Rename one folder node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge folder node ID" })
                      .option("name", { type: "string", demandOption: true, describe: "New folder name" }),
                  async (argv) => {
                    const body = { name: argv.name }
                    await executeAnalyticsCommand("analytics-agent knowledge folder rename", argv as Record<string, unknown>, ROUTES.knowledgeNodeRename, body)
                  },
                )
                .command(
                  "move <space-id> <node-id>",
                  "Move one folder node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge folder node ID" })
                      .option("parent-id", { type: "number", demandOption: true, describe: "Target parent folder node ID, use 0 for root" }),
                  async (argv) => {
                    const body = { parentId: argv["parent-id"] }
                    await executeAnalyticsCommand("analytics-agent knowledge folder move", argv as Record<string, unknown>, ROUTES.knowledgeNodeMove, body)
                  },
                )
                .command(
                  "copy <space-id> <node-id>",
                  "Copy one folder node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge folder node ID" })
                      .option("parent-id", { type: "number", demandOption: true, describe: "Target parent folder node ID, use 0 for root" }),
                  async (argv) => {
                    const body = { parentId: argv["parent-id"] }
                    await executeAnalyticsCommand("analytics-agent knowledge folder copy", argv as Record<string, unknown>, ROUTES.knowledgeNodeCopy, body)
                  },
                )
              return commandGroup(folder, "analytics-agent knowledge folder")
            },
          )
          .command(
            "file",
            "Manage knowledge files",
            (file) => {
              file
                .command(
                  "list <space-id>",
                  "List file nodes in a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("parent-id", { type: "number", describe: "Parent folder node ID" })
                      .option("domain-id", { type: "number", describe: "Bound domain ID filter" }),
                  async (argv) => {
                    await executeKnowledgeNodeListCommand("analytics-agent knowledge file list", argv as Record<string, unknown>, "file")
                  },
                )
                .command(
                  "get <space-id> <node-id>",
                  "Read one knowledge file",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge file node ID" })
                      .option("offset-line", { type: "number", describe: "Read from line offset" })
                      .option("limit-line", { type: "number", describe: "Read max line count" }),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge file get", argv as Record<string, unknown>, ROUTES.knowledgeNodeContent, {}, {
                      offsetLine: argv["offset-line"],
                      limitLine: argv["limit-line"],
                    })
                  },
                )
                .command(
                  "delete <space-id> <node-id>",
                  "Delete one knowledge file node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge file node ID" }),
                  async (argv) => {
                    await executeAnalyticsCommand("analytics-agent knowledge file delete", argv as Record<string, unknown>, ROUTES.knowledgeNodeDelete, {})
                  },
                )
                .command(
                  "rename <space-id> <node-id>",
                  "Rename one knowledge file node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge file node ID" })
                      .option("name", { type: "string", demandOption: true, describe: "New file name" }),
                  async (argv) => {
                    const body = { name: argv.name }
                    await executeAnalyticsCommand("analytics-agent knowledge file rename", argv as Record<string, unknown>, ROUTES.knowledgeNodeRename, body)
                  },
                )
                .command(
                  "move <space-id> <node-id>",
                  "Move one knowledge file node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge file node ID" })
                      .option("parent-id", { type: "number", demandOption: true, describe: "Target parent folder node ID, use 0 for root" }),
                  async (argv) => {
                    const body = { parentId: argv["parent-id"] }
                    await executeAnalyticsCommand("analytics-agent knowledge file move", argv as Record<string, unknown>, ROUTES.knowledgeNodeMove, body)
                  },
                )
                .command(
                  "copy <space-id> <node-id>",
                  "Copy one knowledge file node",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("node-id", { type: "number", demandOption: true, describe: "Knowledge file node ID" })
                      .option("parent-id", { type: "number", demandOption: true, describe: "Target parent folder node ID, use 0 for root" }),
                  async (argv) => {
                    const body = { parentId: argv["parent-id"] }
                    await executeAnalyticsCommand("analytics-agent knowledge file copy", argv as Record<string, unknown>, ROUTES.knowledgeNodeCopy, body)
                  },
                )
                .command(
                  "upload <space-id> <local-file>",
                  "Upload one local file into a document knowledge space (use this path for the domain knowledge base)",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .positional("local-file", { type: "string", demandOption: true, describe: "Local file path" })
                      .option("target-path", { type: "string", describe: "Remote target folder path" })
                      .option("name", { type: "string", describe: "Remote file name override" })
                      .option("domain-ids", { type: "string", describe: "Bound domain IDs JSON array, e.g. '[5]' or '[5,6]'" })
                      .example("cz-cli analytics-agent knowledge file upload 1 ./a.txt --domain-ids '[5]'", "如果只绑定一个域，就这样写。")
                      .example("cz-cli analytics-agent knowledge file upload 1 ./a.txt --domain-ids '[5,6]'", "如果要同时绑定多个域，就这样写。")
                      .epilogue("Use this command for documents that should appear in the knowledge space/domain knowledge base."),
                  async (argv) => {
                    await executeKnowledgeFileUploadCommand(argv as Record<string, unknown>)
                  },
                )
                .command(
                  "by-path <space-id>",
                  "Find a file node by remote path",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("path", { type: "string", demandOption: true, describe: "Remote file path" }),
                  async (argv) => {
                    await executeKnowledgeNodeByPathCommand("analytics-agent knowledge file by-path", argv as Record<string, unknown>, "file")
                  },
                )
                .command(
                  "search <space-id>",
                  "Search file nodes by name in a knowledge space",
                  (y) =>
                    y
                      .positional("space-id", { type: "number", demandOption: true, describe: "Knowledge space ID" })
                      .option("keyword", { type: "string", demandOption: true, describe: "Search keyword" })
                      .option("page-num", { type: "number", describe: "Page number" })
                      .option("page-size", { type: "number", describe: "Page size" }),
                  async (argv) => {
                    await executeKnowledgeNodeSearchCommand("analytics-agent knowledge file search", argv as Record<string, unknown>, "file")
                  },
                )
              return commandGroup(file, "analytics-agent knowledge file")
            },
          )
        return commandGroup(knowledge, "analytics-agent knowledge")
      })

      .command("service", "Check Analytics Agent service capability", (service) => {
        service.command(
          "enabled",
          "Check whether the current tenant has Analytics Agent enabled",
          (y) => y,
          async (argv) => {
            await executeAnalyticsCommand("analytics-agent service enabled", argv as Record<string, unknown>, ROUTES.datagptEnabled, {})
          },
        )
        return commandGroup(service, "analytics-agent service")
      })
      .command("session", "Manage Analytics Agent text2insight sessions", (session) => {
        session
          .command(
            "questions",
            "List all historical questions in a session (newest first)",
            (y) => y
              .option("session-id", { type: "number", demandOption: true, describe: "Session ID" })
              .option("include-answers", { type: "boolean", default: false, describe: "Include full question records with answer responses" })
              .example("cz-cli analytics-agent session questions --session-id 1354 --format table", "Show every question in a session")
              .example("cz-cli analytics-agent session questions --session-id 1354 --include-answers", "Read historical questions and answers"),
            async (argv) => {
              await executeSessionQuestionsCommand(argv as Record<string, unknown>)
            },
          )
          .command(
            "list",
            "List text2insight sessions in one domain (--domain-id is required)",
            (y) =>
              y
                .option("domain-id", { type: "number", demandOption: true, describe: "Required domain scope; never inferred from the profile or another session" })
                .option("source-type", { type: "string", describe: "Session sourceType" })
                .option("source-id", { type: "number", describe: "Session sourceId" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .epilogue([
                  "IMPORTANT: always pass the target domain explicitly with --domain-id.",
                  "Do not omit it or infer it from the selected profile, workspace, a previous command, or a session ID.",
                  "",
                  "Example:",
                  "  cz-cli analytics-agent session list --domain-id 195",
                ].join("\n")),
            async (argv) => {
              const body = mergeBody(parseJsonObject(argv.body, "--body"), {
                domainId: argv["domain-id"],
                sourceType: argv["source-type"],
                sourceId: argv["source-id"],
              })
              if (!(await ensureAnalyticsDomainExists(argv as Record<string, unknown>))) return
              await executeAnalyticsCommand("analytics-agent session list", argv as Record<string, unknown>, ROUTES.sessionList, body)
            },
          )
          .command(
            "create",
            "Create a safe text2insight session",
            (y) =>
              y
                .option("domain-id", { type: "number", demandOption: true, describe: "Domain ID" })
                .option("title", { type: "string", describe: "Session title" })
                .option("msg", { type: "string", describe: "Question text used as the session title when --title is omitted" })
                .option("source-type", { type: "string", describe: "Session sourceType" })
                .option("source-id", { type: "number", describe: "Session sourceId" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent session create --domain-id 195 --msg \"Q1\"", "Create a session and use the first question as the title"),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const parsedBody = parseJsonObject(argv.body, "--body")
              const body = mergeBody(parsedBody, {
                domainId: argv["domain-id"],
                title: resolveSessionCreateTitle(argv as Record<string, unknown>, parsedBody, format, "Analytics Agent Session"),
                sourceType: argv["source-type"],
                sourceId: argv["source-id"],
              })
              await executeAnalyticsCommand("analytics-agent session create", argv as Record<string, unknown>, ROUTES.sessionCreate, body, {}, (data) => {
                const id = typeof data === "string" || typeof data === "number"
                  ? data
                  : (data as Record<string, unknown>)?.sessionId ?? (data as Record<string, unknown>)?.id
                return id
                  ? `Session created (id=${id}). Ask a question with: cz-cli analytics-agent session run --session-id ${id} --msg "<your question>". ${SESSION_SERIAL_CONCURRENCY_WARNING}`
                  : undefined
              })
            },
          )
          .command(
            "delete",
            "Delete a text2insight session by session ID",
            (y) =>
              y
                .option("session-id", { type: "number", demandOption: true, describe: "Session ID" }),
            async (argv) => {
              const format = typeof argv.format === "string" ? argv.format : "json"
              const sessionId = requiredPositiveIntegerValue(argv["session-id"], "--session-id", format)
              const body = mergeBody({}, { sessionId })
              await executeAnalyticsCommand(
                "analytics-agent session delete",
                argv as Record<string, unknown>,
                ROUTES.sessionDelete,
                body,
                {},
                () => `Session deleted (id=${sessionId}).`,
              )
            },
          )
          .command(
            "run",
            "Start a text2insight query and wait for the result",
            (y) =>
              y
                .option("session-id", { type: "number", describe: "Session ID (creates a new session if omitted)" })
                .option("domain-id", { type: "number", demandOption: true, describe: "Required domain ID for the query" })
                .option("msg", { type: "string", describe: "Question text" })
                .option("model-name", { type: "string", describe: "Model name" })
                .option("interval-ms", { type: "number", describe: "Polling interval in milliseconds" })
                .option("timeout-ms", { type: "number", describe: "Polling timeout in milliseconds" })
                .option("summary", { type: "boolean", default: false, describe: "Show the final answer instead of the full poll payload" })
                .option("body", { type: "string", describe: "Full request body as JSON object" })
                .example("cz-cli analytics-agent session run --domain-id 195 --msg \"Q1\"", "Ask a question and auto-create the session when needed")
                .epilogue(SESSION_SERIAL_CONCURRENCY_WARNING),
            async (argv) => {
              const argvRec = argv as Record<string, unknown>
              const format = typeof argv.format === "string" ? argv.format : "json"
              const parsedBody = parseJsonObject(argv.body, "--body")
              const modelSettings = undefinedIfEmpty(mergeBody({}, {
                model_name: argv["model-name"],
              }))
              let sessionId = positiveIntegerValue(argv["session-id"], "--session-id", format)
              const domainId = positiveIntegerValue(argv["domain-id"], "--domain-id", format)
              if (sessionId === undefined) {
                if (domainId === undefined) {
                  handledError("USAGE_ERROR", "--domain-id is required when --session-id is not provided", {
                    format,
                    exitCode: EXIT_USAGE_ERROR,
                  })
                }
                try {
                  const createPayload = await requestAnalytics(argvRec, ROUTES.sessionCreate, {
                    domainId,
                    title: resolveSessionCreateTitle(
                      argvRec,
                      parsedBody,
                      format,
                      undefined,
                      "Session title is required when auto-creating a session. Pass --msg.",
                    ),
                  })
                  const bizErr = extractBusinessError(createPayload)
                  if (bizErr) {
                    error(bizErr.code, bizErr.message, { format })
                    return
                  }
                  const rawData = unwrapResponse(createPayload)
                  // session create returns {data: "<sessionId string>"}
                  const id = typeof rawData === "string" || typeof rawData === "number"
                    ? rawData
                    : (rawData as Record<string, unknown>)?.sessionId ?? (rawData as Record<string, unknown>)?.id
                  if (!id) {
                    error("ANALYTICS_AGENT_ERROR", "session create did not return a sessionId", { format })
                    return
                  }
                  sessionId = Number(id)
                } catch (err) {
                  if (isHandledCliError(err)) return
                  error("ANALYTICS_AGENT_ERROR", err instanceof Error ? err.message : String(err), { format })
                  return
                }
              }
              const body = mergeBody(parsedBody, {
                domainId,
                sessionId,
                msg: argv.msg,
                modelSettings,
              })
              await executeSessionRunCommand("analytics-agent session run", argvRec, body)
            },
          )
          .command(
            "result <question-id>",
            "Poll a text2insight question result",
            (y) =>
              y
                .positional("question-id", { type: "number", demandOption: true, describe: "Question ID" })
                .option("wait", { type: "boolean", describe: "Poll until finish, finish_stop, error, or timeout" })
                .option("interval-ms", { type: "number", describe: "Polling interval in milliseconds" })
                .option("timeout-ms", { type: "number", describe: "Polling timeout in milliseconds" })
                .option("body", { type: "string", describe: "Full request body as JSON object" }),
            async (argv) => {
              const body = mergeBody(parseJsonObject(argv.body, "--body"), {
                questionId: argv["question-id"],
              })
              if (argv.wait) {
                await executeAnalyticsPollCommand("analytics-agent session result", argv as Record<string, unknown>, ROUTES.sessionResult, body)
                return
              }
              await executeAnalyticsCommand("analytics-agent session result", argv as Record<string, unknown>, ROUTES.sessionResult, body)
            },
          )
          .command(
            "stop [session-id] [question-id]",
            "Stop a running text2insight question",
            (y) =>
              y
                .positional("session-id", { type: "number", describe: "Session ID" })
                .positional("question-id", { type: "number", describe: "Question ID" })
                .option("body", { type: "string", describe: "Full request body as JSON object" }),
            async (argv) => {
              const body = mergeBody(parseJsonObject(argv.body, "--body"), {
                sessionId: argv["session-id"],
                questionId: argv["question-id"],
              })
              await executeAnalyticsCommand("analytics-agent session stop", argv as Record<string, unknown>, ROUTES.sessionStop, body)
            },
          )
        return commandGroup(session, "analytics-agent session")
      })
    return commandGroup(yargs, "analytics-agent")
  })
}
