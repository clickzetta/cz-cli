import type { StudioConfig } from "../types/index.js"
import { studioRequest } from "./client.js"

export interface CdcRule {
  datasourceExpression: { exact: number[] }
  dbExpression: Record<string, string[]>
  schemaExpression: Record<string, string[]>
  tableExpression: Record<string, string[]>
}
export interface CdcPreviewResult {
  finish: boolean
  valid: boolean
  previewObjectVos?: { namespace: string; dataObject: string; db?: string; sourceDatasourceId: number }[]
  objectMessages?: { columnName: string; columnType: string; primary: boolean }[]
  tableSchemaStr?: string
}
export function previewCdcMerge(
  config: StudioConfig,
  taskId: number,
  virtualSchema: string,
  virtualTable: string,
  rules: CdcRule[],
) {
  return studioRequest<string>(config, "/ide-admin/v1/timelyTask/pipeline/check/async", {
    pipelineId: taskId,
    projectId: config.projectId,
    workspace: config.workspaceName,
    virtualSchema,
    virtualTable,
    pipelineRule: rules,
    heterogeneous: false,
    preview: true,
    viewPoint: 2,
    supportNoPK: false,
  })
}
export function getCdcMergePreview(config: StudioConfig, uuid: string) {
  return studioRequest<CdcPreviewResult>(
    config,
    `/ide-admin/v1/timelyTask/pipeline/check/async/result?uuid=${encodeURIComponent(uuid)}`,
    undefined,
    undefined,
    "GET",
  )
}
export function getSavedCdcMergeObjects(
  config: StudioConfig,
  taskId: number,
  virtualSchema: string,
  virtualTable: string,
) {
  return studioRequest<NonNullable<CdcPreviewResult["previewObjectVos"]>>(
    config,
    "/ide-admin/v1/timelyTask/pipeline/preview",
    {
      pipelineId: taskId,
      workspace: config.workspaceName,
      virtualSchema,
      virtualTable,
      preview: true,
      viewPoint: 2,
    },
  )
}
export function startCdcEdit(config: StudioConfig, taskId: number) {
  return studioRequest(
    config,
    `/ide-admin/v1/timelyTask/ruleContent/start/edit?pipelineId=${taskId}`,
    undefined,
    undefined,
    "GET",
  )
}
export function stageCdcPreview(config: StudioConfig, taskId: number, uuid: string) {
  return studioRequest(config, "/ide-admin/v1/timelyTask/ruleContent/change/tmp", {
    pipelineId: taskId,
    pipelineType: 2,
    templateType: 2,
    uuid,
  })
}
export interface CdcTableAddition {
  dataFileId: number
  dryRun: boolean
  requestId: string
  expectedRevision?: string
  jobs: { source: unknown; sink: unknown; columnMapping?: unknown }[]
  pipelineRule?: { virtualSchema: string; virtualTable: string; rule: CdcRule[] }[]
}
export interface CdcTableChangeResult {
  status: string
  dryRun: boolean
  saved?: boolean
  valid?: boolean
  baseRevision: string
  affectedSourceTableCount: number
  affectedTargetTableCount: number
  matchedSourceTableCount: number
  [key: string]: unknown
}
export function addCdcTables(config: StudioConfig, body: CdcTableAddition) {
  return studioRequest<CdcTableChangeResult>(config, "/ide-admin/v1/dataFileConfiguration/addCdcRealtimeTables", body)
}
export function cdcSavedVersions(config: StudioConfig, taskId: number) {
  return studioRequest<{ id: number; fileContent: string; cdcTaskRollbackAble: boolean }[]>(
    config,
    "/ide-admin/v1/fileDateVersion/listDetails",
    { dataFileId: taskId, pageIndex: 1, pageSize: 2, collectType: 1 },
  )
}
export function cdcScheduleDetail(config: StudioConfig, taskId: number) {
  return studioRequest<Record<string, unknown>>(config, "/ide-admin/v1/scheduleTask/getDetail", {
    scheduleTaskId: taskId,
    projectId: config.projectId,
  })
}
export function setCdcSchedule(config: StudioConfig, scheduleId: number, enabled: boolean) {
  return studioRequest(config, `/ide-admin/v1/scheduleTask/${enabled ? "onlineTask" : "offlineTask"}`, {
    scheduleTaskId: scheduleId,
    updateBy: String(config.userId),
    workspace: config.workspaceName,
    ...(enabled ? { taskResumeScope: "2" } : {}),
  })
}
