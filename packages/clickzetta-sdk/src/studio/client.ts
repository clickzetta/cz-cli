import { request, type ClientOptions } from "../client.js"
import { ClickZettaApiError } from "../types/api.js"
import type { StudioConfig } from "../types/index.js"

const SAVE_FILE_CONFIGURATION = "/ide-admin/v1/dataFileConfiguration/saveDataFileConfiguration"
const FILE_DETAIL = "/ide-admin/v1/dataFile/getDetail"
const ADHOC_EXECUTE = "/ide-admin/v1/adhoc/execute"
const RUN_DETAIL = "/ide-admin/v1/taskInst/getDetail"
const PARAMETER_FIELDS = new Set(["paramValueList", "inputParamValueList", "outputParamValueList"])

function debugString(value: unknown): string {
  if (value === undefined) return "undefined"
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 2000 ? `${text.slice(0, 2000)}...<truncated>` : text
}

export interface StudioRequestOptions extends Pick<ClientOptions, "maxRetries"> {
  /** Keep the request body out of the debug log. Use it for bodies that carry credentials. */
  redactBody?: boolean
}

export async function studioRequest<T>(
  config: StudioConfig,
  path: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
  method: string = "POST",
  options: StudioRequestOptions = {},
) {
  // Draft and ad hoc endpoints can echo parameter values in failure responses.
  const sensitiveResponse = path === FILE_DETAIL || path === SAVE_FILE_CONFIGURATION || path === ADHOC_EXECUTE || path === RUN_DETAIL
  const opts: ClientOptions = {
    maxRetries: options.maxRetries,
    baseUrl: config.baseUrl,
    tokens: config.tokens,
    omitResponseBodyInErrors: sensitiveResponse,
    customHeaders: {
      instanceName: config.instanceName,
      instanceid: String(config.instanceId),
      userId: String(config.userId),
      accountId: String(config.tenantId),
      tenantId: String(config.tenantId),
      workspaceName: config.workspaceName,
      env: "prod",
      ...config.customHeaders,
      ...extraHeaders,
    },
  }
  if (config.debug) {
    const customHeaders = opts.customHeaders ?? {}
    const debugHeaders = {
      instanceid: customHeaders.instanceid,
      instancename: customHeaders.instanceName,
      workspaceName: customHeaders.workspaceName,
      env: customHeaders.env,
      ...extraHeaders,
    }
    const debugBody = (path === SAVE_FILE_CONFIGURATION || path === ADHOC_EXECUTE) && body && typeof body === "object"
      ? Object.fromEntries(Object.entries(body).map(([key, value]) => [
        key, PARAMETER_FIELDS.has(key) || key === "params" ? "[redacted]" : value,
      ]))
      : body
    process.stderr.write(`[debug] studioRequest: ${method} ${config.baseUrl}${path} body=${options.redactBody ? "<redacted>" : debugString(debugBody)} headers=${debugString(debugHeaders)}\n`)
  }
  const resp = await request<T>(opts, path, body, method)
  const code = sensitiveResponse ? resp?.code : resp.code
  const diagnosticCode = sensitiveResponse && !(typeof code === "number" || (typeof code === "string" && /^-?\d+$/.test(code)))
    ? "INVALID_RESPONSE"
    : String(code)
  if (config.debug) {
    process.stderr.write(`[debug] studioRequest: ${path} code=${diagnosticCode}\n`)
  }
  if (code !== 0 && code !== "0" && code !== "200" && code !== 200) {
    const error = new ClickZettaApiError(
      diagnosticCode,
      (sensitiveResponse ? undefined : resp.message) ?? `Studio API error (code=${diagnosticCode})`,
    )
    error.requestId = resp?.requestId
    throw error
  }
  return resp
}
