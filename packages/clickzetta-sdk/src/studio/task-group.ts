import type { StudioConfig } from "../types/index.js"
import { studioRequest } from "./client.js"

export interface TaskGroupDetail {
  id: number
  name?: string
  params?: string
  dataFileIds?: string
}

export function getTaskGroupDetail(config: StudioConfig, id: number) {
  return studioRequest<TaskGroupDetail>(
    config,
    `/ide-admin/v1/dataFileGroup/getDetail?id=${id}`,
    undefined,
    undefined,
    "GET",
  )
}
