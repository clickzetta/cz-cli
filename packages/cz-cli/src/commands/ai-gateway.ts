import type { Argv } from "yargs"
import { commandGroup } from "../command-group.js"
import { studioRequest, request, ClickZettaApiError, InterfaceError, type StudioConfig, type ApiResponse } from "@clickzetta/sdk"
import type { GlobalArgs } from "../cli.js"
import { success, error, handledError, isHandledCliError } from "../output/index.js"
import { logOperation } from "../logger.js"
import { getGatewayContext, type GatewayContext } from "./studio-context.js"
import { pinAlicloudAdminHost } from "../llm/clickzetta-gateway-host.js"
import * as Profile from "../connection/profile-context.js"
import { readProfileEntry } from "../connection/profile-store.js"
import { readLlmEntries, writeLlmEntries } from "../llm/native-config.js"
import { classifyClickzettaEntry } from "../llm/clickzetta-entry.js"
import { CLICKZETTA_DEFAULT_GATEWAY_URL } from "../llm/clickzetta-provider.js"
import { buildLlmProbeRequest, discoverClickzettaModels, firstClickzettaModel, normalizeLlmBaseUrl } from "../llm/probe.js"
import { formatClickzettaQuota, parseClickzettaQuota, rewriteClickzettaGatewayError } from "../llm/gateway-error.js"

// ── AIGW admin API paths ────────────────────────────────────────────────────
// Portal-proxied endpoints (standard portal token auth):
const PORTAL_API = {
  LIST: "/clickzetta-portal/user/listApiKeys",   // GET, params: userName
  GET: "/clickzetta-portal/user/getApiKey",      // GET, params: userName, id
}
// Direct gateway-admin endpoints (require internal JWT — used for write ops once portal wrappers exist):
const API = {
  LIST: "/llm-gateway-admin/v2/virtual-key/listWithAuth",
  SAVE: "/llm-gateway-admin/v2/virtual-key/save",
  GET: "/llm-gateway-admin/v2/virtual-key/getApiKey",
  DELETE: "/llm-gateway-admin/v2/virtual-key/delete",
  UPDATE_STATUS: "/llm-gateway-admin/v2/virtual-key/updateStatus",
  MODEL_LIST: "/llm-gateway-admin/v2/model/list",
}

const PERIOD_TO_FIELD: Record<string, string> = {
  daily: "quota_pdo", weekly: "quota_pwo", monthly: "quota_pmo", total: "quota_total",
}
const FIELD_TO_PERIOD: Record<string, string> = {
  quota_pdo: "daily", quota_pwo: "weekly", quota_pmo: "monthly", quota_total: "total",
}
const DEFAULT_QUOTA_TOTAL = 10000000
const DEFAULT_MODEL_LIMIT = 10
const DEFAULT_MODEL_PAGE_SIZE = 200

type Dict = Record<string, unknown>
function isRecord(v: unknown): v is Dict {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

let _debug = false
export function setGatewayDebug(enabled: boolean) { _debug = enabled }

/** Wrapper around studioRequest that logs roundtrip details when --debug is active. */
async function gwRequest<T>(sc: StudioConfig, path: string, body: unknown): Promise<{ data: T; code: number | string; message?: string; count?: number }> {
  // Admin virtual-key routes only exist on the Shanghai alicloud portal; pin
  // the host there for alicloud regions while keeping the original token.
  const adminSc = { ...sc, baseUrl: pinAlicloudAdminHost(sc.baseUrl) }
  if (_debug) process.stderr.write(`[debug] → POST ${path} ${JSON.stringify(body)}\n`)
  const t0 = Date.now()
  const resp = await studioRequest<T>(adminSc, path, body)
  if (_debug) process.stderr.write(`[debug] ← ${Date.now() - t0}ms code=${resp.code} data=${JSON.stringify(resp.data)}\n`)
  return resp
}

function modelListEntry(ref?: string) {
  const { llm } = readLlmEntries()
  if (ref !== undefined) {
    const match = llm[ref]?.provider === "clickzetta"
      ? [ref, llm[ref]] as const
      : Object.entries(llm).find(([, entry]) => entry.provider === "clickzetta" && entry.api_key === ref)
    if (!match) return undefined
    return { name: match[0], ...match[1] }
  }
  const resolved = classifyClickzettaEntry()
  if (resolved.kind === "clickzetta") return { name: resolved.name, ...llm[resolved.name]! }
  throw new Error("Select a ClickZetta LLM in llm.json or pass its entry name to `cz-cli ai-gateway model list <entry>`.")
}

async function gatewayModelPage(entry: NonNullable<ReturnType<typeof modelListEntry>>, page: number, pageSize: number) {
  if (!entry.api_key) throw new Error(`ClickZetta LLM '${entry.name}' has no API key.`)
  const ids = await discoverClickzettaModels(entry.base_url ?? CLICKZETTA_DEFAULT_GATEWAY_URL, entry.api_key)
  return {
    data: ids.slice((page - 1) * pageSize, page * pageSize).map((id) => ({
      modelIdentifier: id,
      modelName: id,
      modelDesc: "",
    })),
    count: ids.length,
    source: `Using LLM '${entry.name}' at ${normalizeLlmBaseUrl("clickzetta", entry.base_url ?? CLICKZETTA_DEFAULT_GATEWAY_URL)}.`,
  }
}

async function modelListPage(argv: Partial<GlobalArgs> & { ref?: string }, page: number, pageSize: number) {
  const entry = modelListEntry(argv.ref)
  if (argv.ref === undefined) return gatewayModelPage(entry!, page, pageSize)
  try {
    const sc = await getGatewayContext(argv)
    const key = argv.ref.startsWith("ck-") || argv.ref.length >= 40
      ? argv.ref
      : await resolveKeyId(sc, argv.ref)
          .then(async (id) => String((await gwRequest<string>(sc, `${API.GET}?id=${id}`, {})).data))
          .catch((err: unknown) => {
            if (err instanceof InterfaceError && err.code === "GATEWAY_KEY_NOT_FOUND" && !entry) return argv.ref!
            throw err
          })
    const response = await gwRequest<unknown>(sc, API.MODEL_LIST, {
      virtualKey: key,
      pageIndex: page,
      pageSize,
    })
    const data = Array.isArray(response.data) ? response.data as Dict[] : []
    if (data.length > 0 || (response.count ?? 0) > 0 || !entry) return { ...response, data, source: undefined }
  } catch (err) {
    const missingKey = err instanceof InterfaceError && err.code === "GATEWAY_KEY_NOT_FOUND"
    const missingRoute = err instanceof ClickZettaApiError && (err.statusCode === 404 || err.code === "404")
    if (!entry || (!missingKey && !missingRoute)) throw err
  }
  return gatewayModelPage(entry, page, pageSize)
}

/**
 * The ClickZetta llm.json entry a quota read should speak to.
 *
 * A name the user typed is answered directly — nothing is being guessed there. With no
 * name, the question becomes "which entry is this session spending?", and that is
 * classifyClickzettaEntry's to answer, not this command's: an earlier version of this
 * function ran its own chain and picked the FIRST ClickZetta entry where the classifier
 * deliberately refuses to choose, so `ai-gateway quota` reported one tenant's allowance
 * while the sidebar showed nothing for the same llm.json. Ambiguity now asks the user to
 * name one instead of picking for them.
 */
function resolveQuotaEntry(name?: string) {
  const { llm } = readLlmEntries()
  if (name) {
    const entry = llm[name]
    if (!entry) throw new Error(`No agent LLM named '${name}' in ~/.clickzetta/llm.json. List them with \`cz-cli agent llm list\`.`)
    if (entry.provider !== "clickzetta")
      throw new Error(`Agent LLM '${name}' is a ${entry.provider} entry; token quota is only reported by the ClickZetta AI gateway.`)
    return { name, ...entry }
  }
  const resolved = classifyClickzettaEntry()
  if (resolved.kind === "clickzetta") return { name: resolved.name, ...llm[resolved.name]! }
  const candidates = Object.entries(llm)
    .filter(([, entry]) => entry.provider === "clickzetta")
    .map(([entryName]) => entryName)
  if (candidates.length === 0)
    throw new Error("No ClickZetta agent LLM configured in ~/.clickzetta/llm.json. Add one with `cz-cli ai-gateway key create <alias> --add-to-llm <alias>`.")
  throw new Error(
    `Could not tell which ClickZetta agent LLM this session is using, so naming one is required: ` +
      `\`cz-cli ai-gateway quota <${candidates.join("|")}>\`. ` +
      `Pin one instead with \`cz-cli agent llm use <entry>/<model>\`.`,
  )
}

function reportError(err: unknown, format: string | undefined): void {
  if (isHandledCliError(err)) return
  error("GATEWAY_ERROR", err instanceof Error ? err.message : String(err), { format })
}

/** GET request to portal endpoints with standard portal token auth. */
async function portalGet<T>(sc: StudioConfig, path: string): Promise<ApiResponse<T>> {
  return request<T>(
    {
      baseUrl: sc.baseUrl,
      tokens: sc.tokens,
      customHeaders: {
        instanceName: sc.instanceName,
        userId: String(sc.userId),
        accountId: String(sc.tenantId),
        tenantId: String(sc.tenantId),
        instanceId: String(sc.instanceId),
        ...sc.customHeaders,
      },
    },
    path,
    undefined,
    "GET",
  )
}

/** Resolve a ref (alias or vApiKey) to its numeric id. Tries alias first, then key match. */
async function resolveKeyId(sc: GatewayContext, ref: string): Promise<number> {
  // Try by alias first
  const byAlias = await gwRequest<Dict[]>(sc, API.LIST, { pageIndex: 1, pageSize: 200, vApiKeyAlias: ref })
  const aliasList = Array.isArray(byAlias.data) ? byAlias.data : []
  const aliasMatch = aliasList.find((k) => (k.vApiKeyAlias ?? k.vapiKeyAlias) === ref)
  if (aliasMatch?.id != null) return Number(aliasMatch.id)
  // Fall back to key match
  const byKey = await gwRequest<Dict[]>(sc, API.LIST, { pageIndex: 1, pageSize: 200, vApiKey: ref })
  const keyList = Array.isArray(byKey.data) ? byKey.data : []
  const prefix = ref.slice(0, 4)
  const suffix = ref.slice(-4)
  const keyMatch = keyList.find((k) => {
    const masked = String(k.vApiKeyMasked ?? k.vApiKey ?? "")
    return masked.startsWith(prefix) && masked.endsWith(suffix)
  })
  if (keyMatch?.id != null) return Number(keyMatch.id)
  throw new InterfaceError("Virtual key not found by alias or key value.", { code: "GATEWAY_KEY_NOT_FOUND" })
}

function normalizeKey(k: Dict): Dict {
  const quotas: Dict[] = []
  if (Array.isArray(k.rateLimitConfigs)) {
    for (const r of k.rateLimitConfigs as Dict[]) {
      quotas.push({ type: r.rateLimitType, limit: r.rateLimitValue, usage: r.currentUsage })
    }
  } else if (k.rateLimitType) {
    quotas.push({ type: k.rateLimitType, limit: k.rateLimitValue, usage: k.usage })
  }
  const routing = isRecord(k.routingRule) ? k.routingRule : undefined
  const alias = k.vapiKeyAlias ?? k.vApiKeyAlias
  const masked = k.vapiKeyMasked ?? k.vApiKeyMasked
  const routingOut: Dict | undefined = routing ? {
    routeType: routing.routeType ?? "default",
    ...(Array.isArray(routing.providerIds) && routing.providerIds.length > 0 ? { providerIds: routing.providerIds } : {}),
    ...(routing.privateKeyOnly ? { privateKeyOnly: true } : {}),
    ...(Array.isArray(routing.privateKeyAliases) && routing.privateKeyAliases.length > 0 ? { privateKeyAliases: routing.privateKeyAliases } : {}),
    ...(routing.providerSort ? { providerSort: routing.providerSort } : {}),
  } : undefined
  return {
    id: k.id,
    ...(alias ? { alias } : {}),
    ...(masked ? { vApiKey: masked } : {}),
    status: k.status === 1 ? "enabled" : k.status === 0 ? "disabled" : k.status,
    ...(k.type ? { type: k.type } : {}),
    ...(routingOut ? { routing: routingOut } : {}),
    ...(quotas.length > 0 ? { quotas } : {}),
  }
}

function aimeshEndpoint(base: string): string {
  const trimmed = base.replace(/\/+$/, "")
  // If already explicitly set to a gateway URL, preserve it
  if (/\/gateway(\/|$)/.test(trimmed)) return trimmed
  const host = trimmed.replace(/^https?:\/\//, "").split("/")[0] ?? ""
  if (host.startsWith("uat-")) return "https://uat-aimesh.clickzetta.com"
  if (host.startsWith("dev-") || host.startsWith("localhost") || host.startsWith("0.0.0.0"))
    return "https://dev-aimesh.clickzetta.com"
  if (host.endsWith("singdata.com")) return "https://ap-southeast-1-aws-aimesh.api.singdata.com"
  if (host.endsWith("clickzetta-inc.com") || host.endsWith("kuaishou.com")) return trimmed
  if (host.endsWith("clickzetta.com") && !host.includes(".api.clickzetta.com")) return trimmed
  if (host.endsWith("clickzetta.com")) return "https://cn-shanghai-alicloud-aimesh.api.clickzetta.com"
  return trimmed
}

function configuredAiGatewayUrl() {
  const profile = readProfileEntry(Profile.current())
  return typeof profile?.aimeshEndpointBaseUrl === "string" ? profile.aimeshEndpointBaseUrl : undefined
}

function llmChecks(name: string) {
  return [
    `cz-cli agent llm test ${name}`,
    `cz-cli agent llm models ${name}`,
  ]
}

function addToLlm(
  name: string,
  apiKey: string,
  serviceBaseUrl: string,
): Dict {
  const config = readLlmEntries()
  const entries = Object.values(config.llm)
  // cz_change: no default_llm. Infer base_url from the active entry (config.model's
  // provider prefix) if it's clickzetta, else the first clickzetta entry.
  const activeEntry =
    typeof config.model === "string" && config.model.includes("/") ? config.model.split("/")[0] : undefined
  const activeClickzetta =
    activeEntry && config.llm[activeEntry]?.provider === "clickzetta" ? config.llm[activeEntry] : undefined
  const existing = config.llm[name] ?? {}
  const baseUrl =
    configuredAiGatewayUrl()
    ?? activeClickzetta?.base_url
    ?? entries.find((entry) => entry.provider === "clickzetta" && entry.base_url)?.base_url
    ?? aimeshEndpoint(serviceBaseUrl)
  config.llm[name] = {
    ...existing,
    provider: "clickzetta",
    api_key: apiKey,
    base_url: baseUrl,
  }
  writeLlmEntries({ llm: config.llm })
  return {
    name,
    base_url: baseUrl,
    current_default: config.model ?? null,
    default_changed: false,
    optional_checks: llmChecks(name),
    switch_default: [
      `cz-cli agent llm models ${name}`,
      `cz-cli agent llm use ${name}/<MODEL_ID>`,
    ],
    optional_default: `cz-cli agent llm use ${name}/<MODEL_ID>`,
  }
}

function llmRegistrationMessage(registered: Dict) {
  const name = String(registered.name)
  const currentDefault = typeof registered.current_default === "string" ? registered.current_default : undefined
  const defaultState = currentDefault
    ? `Default model '${currentDefault}' is unchanged.`
    : "No default model is pinned; the last used or first available model is used."
  return `Registered as agent LLM '${name}'. ${defaultState} Optional checks: ${llmChecks(name).join("; ")}. To switch the default: cz-cli agent llm models ${name}; cz-cli agent llm use ${name}/<MODEL_ID>`
}

function rejectUse(argv: Dict): void {
  if (!argv.use) return
  handledError(
    "USE_OPTION_REMOVED",
    "`--use` no longer activates an LLM while registering a virtual key. " +
      "Register it with `--add-to-llm <name>`, list its models, then set the default model with " +
      "`cz-cli agent llm use <name>/<MODEL_ID>`.",
    {
      format: argv.format as string | undefined,
      extra: {
        next_steps: [
          "cz-cli agent llm models <name>",
          "cz-cli agent llm use <name>/<MODEL_ID>",
        ],
        optional_checks: ["cz-cli agent llm test <name>"],
      },
    },
  )
}

function removeFromLlm(apiKey: string): string | undefined {
  const config = readLlmEntries()
  const match = Object.entries(config.llm).find(([, entry]) => entry.api_key === apiKey)
  if (!match) return undefined
  const [name] = match
  delete config.llm[name]
  // writeLlmEntries drops config.model automatically if it pointed at this entry.
  writeLlmEntries({ llm: config.llm })
  return name
}

function findLlmByKey(apiKey: string): string | undefined {
  const { llm } = readLlmEntries()
  const match = Object.entries(llm).find(([, entry]) => entry.api_key === apiKey)
  return match?.[0]
}

function buildRoutingRule(argv: Dict): Dict | undefined {
  const rt = argv.routeType as string | undefined
  if (!rt) return undefined
  if (rt === "provider") {
    if (!Array.isArray(argv.providers) || argv.providers.length === 0) {
      throw new Error("--route-type provider requires --providers <id...>")
    }
    return { routeType: rt, providerIds: argv.providers }
  }
  if (rt === "byok") {
    if (!Array.isArray(argv.privateKeys) || argv.privateKeys.length === 0) {
      throw new Error("--route-type byok requires --private-keys <alias...>")
    }
    return { routeType: rt, privateKeyOnly: true, privateKeyAliases: argv.privateKeys }
  }
  return { routeType: rt, providerSort: argv.providerSort }
}

export function registerGatewayCommand(cli: Argv<GlobalArgs>): void {
  cli.command("ai-gateway", "Manage ClickZetta AIGW virtual keys and list available models", (yargs) => {
    yargs
      // ── quota ──────────────────────────────────────────────────────────────
      .command(
        "quota [llm]",
        "Show the token quota left on a ClickZetta agent LLM's key, read from the gateway's response headers",
        (y) =>
          y
            .positional("llm", { type: "string", describe: "Agent LLM entry name in ~/.clickzetta/llm.json (defaults to the active one)" })
            .option("model", { type: "string", describe: "Model to send the probe to (defaults to the first model the key serves)" })
            .epilogue(
              [
                "The gateway reports quota only on a completion, so this sends a 1-token chat request and reads",
                "x-czgw-ratelimit-api-key-token-* off the response. Unlike `ai-gateway key list` it needs no portal",
                "credentials and no ownership of the key — just the key itself.",
              ].join("\n"),
            ),
        async (argv) => {
          const format = argv.format
          setGatewayDebug(!!argv.debug)
          const t0 = Date.now()
          try {
            const entry = resolveQuotaEntry(argv.llm)
            if (!entry.api_key) {
              error("MISSING_API_KEY", `Agent LLM '${entry.name}' has no api_key. Set one with \`cz-cli agent llm add ${entry.name} --api-key <API_KEY>\`.`, { format, exitCode: 2 })
              return
            }
            // The same default the provider applies (providerFromInput, native-config.ts):
            // an entry with no base_url still chats, through the default gateway, so
            // refusing to read its quota would report a problem the entry does not have.
            const baseUrl = entry.base_url ?? CLICKZETTA_DEFAULT_GATEWAY_URL
            // Undefined here means NEITHER the user named a model nor the catalog could
            // be listed, so buildLlmProbeRequest falls back to a hardcoded id this tenant
            // may not serve. That distinction decides how a 404 is reported below.
            const probeModel = argv.model ?? (await firstClickzettaModel(baseUrl, entry.api_key))
            // No MISSING_BASE_URL guard: baseUrl is defaulted just above, and
            // normalizeLlmBaseUrl only returns undefined for a falsy url, so the request
            // cannot fail to build here. The guard that used to sit here named a condition
            // the default had already handled.
            const probe = buildLlmProbeRequest("clickzetta", baseUrl, entry.api_key, probeModel)!
            if (_debug) process.stderr.write(`[debug] → ${probe.method} ${probe.url}\n`)
            const response = await fetch(probe.url, { method: probe.method, headers: probe.headers, body: probe.body })
            const body = await response.text()
            const quotas = parseClickzettaQuota(response.headers)

            // A key with nothing left 429s, and that response carries no quota
            // headers at all — the error body is the only account of the ceiling,
            // so it is reported rather than swallowed as "quota unknown".
            if (!response.ok) {
              const rewrite = rewriteClickzettaGatewayError({ statusCode: response.status, message: response.statusText, responseBody: body })
              logOperation("gateway quota", { ok: false, timeMs: Date.now() - t0 })
              // A 404 on a model nobody asked for says nothing about the quota — it says
              // the probe guessed an id this tenant does not serve. Reporting that as
              // GATEWAY_QUOTA_UNAVAILABLE is the same "two surfaces, two verdicts" defect
              // probe.ts:14-30 documents, so it gets its own code and names the remedy.
              if (response.status === 404 && !probeModel) {
                // buildLlmProbeRequest picks the fallback id itself and does not report
                // it back, so read it out of the request we just sent.
                const attempted = (() => {
                  try { return String((JSON.parse(probe.body) as { model?: unknown }).model ?? "") } catch { return "" }
                })()
                error(
                  "GATEWAY_PROBE_MODEL_UNAVAILABLE",
                  `Could not read the quota for '${entry.name}': the gateway does not serve the fallback probe model${attempted ? ` '${attempted}'` : ""} (HTTP 404), and its model catalog could not be listed to pick one instead. This says nothing about the quota itself — retry with \`--model <id>\` naming a model this key can use.`,
                  { format, extra: { llm: entry.name, status: response.status, ...(attempted ? { probe_model: attempted } : {}) } },
                )
                return
              }
              error(
                "GATEWAY_QUOTA_UNAVAILABLE",
                `Could not read the quota for '${entry.name}': the gateway answered HTTP ${response.status}.\n${rewrite?.message ?? body.slice(0, 500)}`,
                { format, extra: { llm: entry.name, status: response.status, ...(rewrite ? { gateway_code: rewrite.code } : {}) } },
              )
              return
            }

            // Reported, not shared: the TUI sidebar reads its own readings off the messages
            // in its session (see readHeaderQuota in opencode-plugin/tui-quota-data.ts), so a
            // figure printed by this command does not travel to a running TUI. Both sides
            // still resolve the same entry — resolveQuotaEntry delegates to
            // classifyClickzettaEntry — so they can never describe different keys.
            logOperation("gateway quota", { ok: true, timeMs: Date.now() - t0 })
            success(
              { llm: entry.name, ...(probeModel ? { model: probeModel } : {}), ...(quotas ? { quotas } : {}) },
              {
                format,
                timeMs: Date.now() - t0,
                aiMessage: quotas
                  ? quotas.map(formatClickzettaQuota).join("\n")
                  : `The gateway at ${baseUrl} reported no quota headers, so the quota for '${entry.name}' is unknown.\n` +
                    "Not every deployment sends them yet (cn-shanghai-alicloud does not, as of 2026-09-01) — fall back to `cz-cli ai-gateway key list`.",
              },
            )
          } catch (err) {
            logOperation("gateway quota", { ok: false, timeMs: Date.now() - t0 })
            reportError(err, format)
          }
        },
      )
      .command("key", "Manage AIGW virtual keys", (k) => {
        k
          // ── list ───────────────────────────────────────────────────────
          .command(
            "list",
            "List AIGW virtual keys",
            (y) =>
              y
                .option("alias", { type: "string", describe: "Filter by AIGW virtual key alias (fuzzy)" })
                .option("key", { type: "string", describe: "Filter by exact vApiKey" })
                .option("status", {
                  type: "number",
                  choices: [0, 1] as const,
                  describe: "Filter by status (1=enabled, 0=disabled)",
                })
                .option("mine", { type: "boolean", describe: "Only keys created by the current user" })
                .option("reveal", { type: "boolean", describe: "Show plaintext key values (calls getApiKey for each)" })
                .option("page", { type: "number", default: 1, describe: "Page number" })
                .option("page-size", { type: "number", default: 200, describe: "Items per page" }),
            async (argv) => {
              const format = argv.format
              const t0 = Date.now()
              try {
                setGatewayDebug(!!argv.debug)
                const sc = await getGatewayContext(argv)
                const resp = await gwRequest<Dict>(sc, API.LIST, {
                  pageIndex: argv.page,
                  pageSize: argv["page-size"],
                  ...(argv.alias && { vApiKeyAlias: argv.alias }),
                  ...(argv.key && { vApiKey: argv.key }),
                  ...(argv.status != null && { status: argv.status }),
                  ...(argv.mine && { creator: Number(sc.userId) }),
                })
                const list = Array.isArray(resp.data) ? (resp.data as Dict[]) : []
                const rows = list.map(normalizeKey)
                if (argv.reveal) {
                  await Promise.all(
                    rows.map(async (row) => {
                      try {
                        const keyResp = await gwRequest<string>(sc, `${API.GET}?id=${row.id}`, {})
                        row.vApiKey = String(keyResp.data)
                      } catch {}
                    }),
                  )
                }
                const total = resp.count ?? rows.length
                logOperation("gateway key list", { ok: true, rows: rows.length, timeMs: Date.now() - t0 })
                const output = rows.map(({ id: _, ...rest }) => rest)
                success(output, {
                  format,
                  timeMs: Date.now() - t0,
                  aiMessage: `Page ${argv.page}, showing ${rows.length} of ${total} virtual keys.`,
                })
              } catch (err) {
                logOperation("gateway key list", { ok: false, timeMs: Date.now() - t0 })
                reportError(err, format)
              }
            },
          )
          // ── create ─────────────────────────────────────────────────────
          .command(
            "create <alias>",
            "Create an AIGW virtual key",
            (y) =>
              y
                .positional("alias", { type: "string", demandOption: true, describe: "AIGW virtual key alias" })
                .option("period", {
                  type: "string",
                  choices: ["daily", "weekly", "monthly", "total"] as const,
                  describe: "Quota period",
                })
                .option("quota", { type: "number", describe: "Quota value for the chosen period" })
                .option("route-type", {
                  type: "string",
                  choices: ["default", "provider", "byok"] as const,
                  describe: "Routing rule type",
                })
                .option("providers", {
                  type: "string",
                  array: true,
                  describe: "Ordered provider IDs (route-type=provider)",
                })
                .option("provider-sort", {
                  type: "string",
                  choices: ["price", "throughput", "latency"] as const,
                  describe: "Provider sort (route-type=default)",
                })
                .option("private-keys", {
                  type: "string",
                  array: true,
                  describe: "BYOK private key aliases (route-type=byok)",
                })
                .option("add-to-llm", {
                  type: "string",
                  describe: "Register the new key as an agent LLM config without changing the current default (defaults to alias)",
                })
                .option("use", { type: "boolean", hidden: true })
                .epilogue(
                  [
                    "Examples:",
                    "  cz-cli ai-gateway key create my-key",
                    "  cz-cli ai-gateway key create my-key --period total --quota 1000000",
                    "  cz-cli ai-gateway key create my-key --add-to-llm my-key",
                  ].join("\n"),
                ),
            async (argv) => {
              const format = argv.format
              const t0 = Date.now()
              try {
                rejectUse(argv as Dict)
                const routingRule = buildRoutingRule(argv as Dict)
                setGatewayDebug(!!argv.debug)
                const sc = await getGatewayContext(argv)
                // Guard: reject if alias already exists
                const checkResp = await gwRequest<Dict[]>(sc, API.LIST, {
                  pageIndex: 1,
                  pageSize: 200,
                  vApiKeyAlias: argv.alias,
                })
                const existing = Array.isArray(checkResp.data) ? checkResp.data : []
                if (existing.some((k) => k.vApiKeyAlias === argv.alias)) {
                  throw new Error(
                    `Virtual key alias '${argv.alias}' already exists (id=${existing.find((k) => k.vApiKeyAlias === argv.alias)?.id}). Use a different alias.`,
                  )
                }
                const rateLimitConfigs =
                  argv.period && argv.quota != null
                    ? { [PERIOD_TO_FIELD[argv.period as string]]: argv.quota }
                    : { quota_total: DEFAULT_QUOTA_TOTAL }
                const saveResp = await gwRequest<unknown>(sc, API.SAVE, {
                  vApiKeyAlias: argv.alias,
                  ...(routingRule && { routingRule }),
                  rateLimitConfigs,
                })
                const id = Number(saveResp.data)
                const keyResp = await gwRequest<string>(sc, `${API.GET}?id=${id}`, {})
                const vApiKey = String(keyResp.data)

                const addName =
                  argv["add-to-llm"] === "" ? (argv.alias as string) : (argv["add-to-llm"] as string | undefined)
                const registered = addName ? addToLlm(addName, vApiKey, sc.baseUrl) : undefined

                const aiMessage = registered
                  ? `Virtual key created. ${llmRegistrationMessage(registered)}`
                  : `Virtual key created. Register it with: cz-cli agent llm add ${argv.alias} --provider clickzetta --api-key <vApiKey> --base-url ${aimeshEndpoint(sc.baseUrl)}. Registration does not change the current default; to switch afterward, run cz-cli agent llm models ${argv.alias}, then cz-cli agent llm use ${argv.alias}/<MODEL_ID>.`
                logOperation("gateway key create", { ok: true, timeMs: Date.now() - t0 })
                success(
                  { id, alias: argv.alias, vApiKey, ...(registered && { llm: registered }) },
                  { format, timeMs: Date.now() - t0, aiMessage },
                )
              } catch (err) {
                logOperation("gateway key create", { ok: false, timeMs: Date.now() - t0 })
                reportError(err, format)
              }
            },
          )
          // ── upsert ─────────────────────────────────────────────────────
          .command(
            "upsert <alias>",
            "Create or update an AIGW virtual key (idempotent)",
            (y) =>
              y
                .positional("alias", { type: "string", demandOption: true, describe: "AIGW virtual key alias" })
                .option("period", {
                  type: "string",
                  choices: ["daily", "weekly", "monthly", "total"] as const,
                  describe: "Quota period",
                })
                .option("quota", { type: "number", describe: "Quota value for the chosen period" })
                .option("route-type", {
                  type: "string",
                  choices: ["default", "provider", "byok"] as const,
                  describe: "Routing rule type",
                })
                .option("providers", {
                  type: "string",
                  array: true,
                  describe: "Ordered provider IDs (route-type=provider)",
                })
                .option("provider-sort", {
                  type: "string",
                  choices: ["price", "throughput", "latency"] as const,
                  describe: "Provider sort (route-type=default)",
                })
                .option("private-keys", {
                  type: "string",
                  array: true,
                  describe: "BYOK private key aliases (route-type=byok)",
                })
                .option("add-to-llm", {
                  type: "string",
                  describe: "Register the key as an agent LLM config without changing the current default (defaults to alias)",
                })
                .option("use", { type: "boolean", hidden: true }),
            async (argv) => {
              const format = argv.format
              const t0 = Date.now()
              try {
                rejectUse(argv as Dict)
                const routingRule = buildRoutingRule(argv as Dict)
                setGatewayDebug(!!argv.debug)
                const sc = await getGatewayContext(argv)
                const rateLimitConfigs =
                  argv.period && argv.quota != null
                    ? { [PERIOD_TO_FIELD[argv.period as string]]: argv.quota }
                    : { quota_total: DEFAULT_QUOTA_TOTAL }
                const saveResp = await gwRequest<unknown>(sc, API.SAVE, {
                  vApiKeyAlias: argv.alias,
                  ...(routingRule && { routingRule }),
                  rateLimitConfigs,
                })
                const id = Number(saveResp.data)
                const keyResp = await gwRequest<string>(sc, `${API.GET}?id=${id}`, {})
                const vApiKey = String(keyResp.data)

                const addName =
                  argv["add-to-llm"] === "" ? (argv.alias as string) : (argv["add-to-llm"] as string | undefined)
                const registered = addName ? addToLlm(addName, vApiKey, sc.baseUrl) : undefined

                logOperation("gateway key upsert", { ok: true, timeMs: Date.now() - t0 })
                success(
                  { id, alias: argv.alias, vApiKey, ...(registered ? { llm: registered } : {}) },
                  {
                    format,
                    timeMs: Date.now() - t0,
                    ...(registered ? { aiMessage: llmRegistrationMessage(registered) } : {}),
                  },
                )
              } catch (err) {
                logOperation("gateway key upsert", { ok: false, timeMs: Date.now() - t0 })
                reportError(err, format)
              }
            },
          )
          // ── get ────────────────────────────────────────────────────────
          .command(
            "get <ref>",
            "Get an AIGW virtual key's plaintext value (by alias or key)",
            (y) =>
              y
                .positional("ref", { type: "string", demandOption: true, describe: "Alias or AIGW virtual key value" })
                .option("add-to-llm", {
                  type: "string",
                  describe: "Register as an agent LLM config without changing the current default",
                })
                .option("use", { type: "boolean", hidden: true }),
            async (argv) => {
              const format = argv.format
              const t0 = Date.now()
              try {
                rejectUse(argv as Dict)
                setGatewayDebug(!!argv.debug)
                const sc = await getGatewayContext(argv)
                const id = await resolveKeyId(sc, argv.ref as string)
                const keyResp = await gwRequest<string>(sc, `${API.GET}?id=${id}`, {})
                const vApiKey = String(keyResp.data)
                const addName =
                  argv["add-to-llm"] === "" ? (argv.ref as string) : (argv["add-to-llm"] as string | undefined)
                const registered = addName ? addToLlm(addName, vApiKey, sc.baseUrl) : undefined
                logOperation("gateway key get", { ok: true, timeMs: Date.now() - t0 })
                success(
                  { id, vApiKey, ...(registered ? { llm: registered } : {}) },
                  {
                    format,
                    timeMs: Date.now() - t0,
                    ...(registered ? { aiMessage: llmRegistrationMessage(registered) } : {}),
                  },
                )
              } catch (err) {
                logOperation("gateway key get", { ok: false, timeMs: Date.now() - t0 })
                reportError(err, format)
              }
            },
          )
          // ── set-quota ──────────────────────────────────────────────────
          .command(
            "set-quota <ref>",
            "Set the token usage quota for an AIGW virtual key. Quota limits how many tokens the key can consume within the specified period. Once exceeded, requests are rejected until the period resets. (by alias or key value)",
            (y) =>
              y
                .positional("ref", { type: "string", demandOption: true, describe: "Virtual key alias or key value" })
                .option("period", {
                  type: "string",
                  choices: ["daily", "weekly", "monthly", "total"] as const,
                  demandOption: true,
                  describe: "Quota reset period (daily/weekly/monthly resets automatically; total is lifetime)",
                })
                .option("quota", {
                  type: "number",
                  demandOption: true,
                  describe: "Max tokens allowed in this period (e.g. 10000000 = 10M tokens)",
                }),
            async (argv) => {
              const format = argv.format
              const t0 = Date.now()
              try {
                setGatewayDebug(!!argv.debug)
                const sc = await getGatewayContext(argv)
                const id = await resolveKeyId(sc, argv.ref as string)
                await gwRequest<unknown>(sc, API.SAVE, {
                  id,
                  rateLimitConfigs: { [PERIOD_TO_FIELD[argv.period as string]]: argv.quota },
                })
                logOperation("gateway key set-quota", { ok: true, timeMs: Date.now() - t0 })
                success({ id, period: argv.period, quota: argv.quota }, { format, timeMs: Date.now() - t0 })
              } catch (err) {
                logOperation("gateway key set-quota", { ok: false, timeMs: Date.now() - t0 })
                reportError(err, format)
              }
            },
          )
          // ── enable / disable ───────────────────────────────────────────
          .command(
            "enable <ref>",
            "Enable an AIGW virtual key (by alias or key value)",
            (y) =>
              y.positional("ref", { type: "string", demandOption: true, describe: "Alias or AIGW virtual key value" }),
            (argv) => updateStatus(argv, 1),
          )
          .command(
            "disable <ref>",
            "Disable an AIGW virtual key (by alias or key value)",
            (y) =>
              y.positional("ref", { type: "string", demandOption: true, describe: "Alias or AIGW virtual key value" }),
            (argv) => updateStatus(argv, 0),
          )
          // ── delete ─────────────────────────────────────────────────────
          .command(
            "delete <ref>",
            "Delete an AIGW virtual key (by alias or key value). Requires -y to confirm.",
            (y) =>
              y
                .positional("ref", { type: "string", demandOption: true, describe: "Alias or AIGW virtual key value" })
                .option("yes", { alias: "y", type: "boolean", describe: "Skip confirmation" })
                .option("remove-from-llm", {
                  type: "boolean",
                  describe: "Also remove the matching agent LLM config from ~/.clickzetta/llm.json",
                }),
            async (argv) => {
              const format = argv.format
              const t0 = Date.now()
              try {
                setGatewayDebug(!!argv.debug)
                const sc = await getGatewayContext(argv)
                const id = await resolveKeyId(sc, argv.ref as string)
                if (!argv.yes) {
                  error(
                    "USAGE_ERROR",
                    `Refusing to delete key '${argv.ref}' (id=${id}) without confirmation. Pass -y to confirm deletion.`,
                    { format, exitCode: 2 },
                  )
                  return
                }
                await gwRequest<unknown>(sc, `${API.DELETE}?id=${id}`, {})
                const removedLlm = argv["remove-from-llm"] ? removeFromLlm(argv.ref as string) : undefined
                const linkedLlm = !removedLlm ? findLlmByKey(argv.ref as string) : undefined
                const aiMessage = removedLlm
                  ? `Virtual key deleted and agent LLM '${removedLlm}' removed from ~/.clickzetta/llm.json.`
                  : linkedLlm
                    ? `Virtual key deleted. Note: agent LLM '${linkedLlm}' in ~/.clickzetta/llm.json still references this key. Remove it with: cz-cli agent llm remove ${linkedLlm}`
                    : undefined
                logOperation("gateway key delete", { ok: true, timeMs: Date.now() - t0 })
                success(
                  { id, deleted: true, ...(removedLlm && { removed_llm: removedLlm }) },
                  { format, timeMs: Date.now() - t0, aiMessage },
                )
              } catch (err) {
                logOperation("gateway key delete", { ok: false, timeMs: Date.now() - t0 })
                reportError(err, format)
              }
            },
          )
        return commandGroup(k, "ai-gateway key")
      })
      // ── model list ───────────────────────────────────────────────────────
      .command("model", "Browse AIGW models", (m) => {
        m.command(
          "list [ref]",
          "List AIGW models available to a virtual key",
          (y) =>
            y
              .positional("ref", { type: "string", describe: "Virtual key value, alias, or LLM entry. Defaults to the active LLM and its gateway URL." })
              .option("page", { type: "number", default: 1, describe: "Page number" })
              .option("page-size", { type: "number", default: DEFAULT_MODEL_PAGE_SIZE, describe: "Items per page when --no-limit is used" })
              .option("limit", { type: "number", default: DEFAULT_MODEL_LIMIT, describe: "Max models to return. Use --limit N to adjust or --no-limit to remove the default cap." }),
          async (argv) => {
            const format = argv.format
            const t0 = Date.now()
            try {
              setGatewayDebug(!!argv.debug)
              if (argv.ref?.includes("*")) {
                error("USAGE_ERROR", "Masked key value detected (contains ****). Use the full plaintext key, or run `cz-cli ai-gateway key get <alias>` to reveal it.", { format, exitCode: 2 })
                return
              }
              const modelLimit = Number(argv.limit)
              const pageSize = modelLimit === 0 ? Number(argv["page-size"]) : modelLimit
              if (!Number.isSafeInteger(argv.page) || argv.page < 1 || !Number.isSafeInteger(modelLimit) || modelLimit < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1) {
                error("USAGE_ERROR", "Page and page size must be positive integers, and limit must be a nonnegative integer.", { format, exitCode: 2 })
                return
              }
              const resp = await modelListPage(argv, argv.page, pageSize)
              const models = resp.data.map((m) => ({
                modelIdentifier: m.modelIdentifier,
                modelName: m.modelName,
                modelDesc: m.modelDesc,
              }))
              const total = typeof resp.count === "number" ? resp.count : undefined
              const aiMessage = models.length === 0
                ? "No models returned for this page. Check the selected LLM gateway or the profile's virtual-key access."
                : total !== undefined && modelLimit !== 0 && total > models.length
                  ? `Showing ${models.length} of ${total} models. Use --limit to increase the cap, or --no-limit to remove the default cap.`
                  : undefined
              logOperation("gateway model list", { ok: true, timeMs: Date.now() - t0 })
              success(models, { format, timeMs: Date.now() - t0, aiMessage: [resp.source, aiMessage].filter(Boolean).join(" ") || undefined })
            } catch (err) {
              logOperation("gateway model list", { ok: false, timeMs: Date.now() - t0 })
              reportError(err, format)
            }
          },
        )
        return commandGroup(m, "ai-gateway model")
      })
    return commandGroup(yargs, "ai-gateway")
  })
}

async function updateStatus(argv: GlobalArgs & { ref?: string }, status: number): Promise<void> {
  const format = argv.format
  const t0 = Date.now()
  const op = status === 1 ? "gateway key enable" : "gateway key disable"
  try {
    setGatewayDebug(!!argv.debug)
    const sc = await getGatewayContext(argv)
    const id = await resolveKeyId(sc, argv.ref as string)
    await gwRequest<unknown>(sc, `${API.UPDATE_STATUS}?id=${id}&status=${status}`, {})
    logOperation(op, { ok: true, timeMs: Date.now() - t0 })
    success({ id, status: status === 1 ? "enabled" : "disabled" }, { format, timeMs: Date.now() - t0 })
  } catch (err) {
    logOperation(op, { ok: false, timeMs: Date.now() - t0 })
    reportError(err, format)
  }
}
