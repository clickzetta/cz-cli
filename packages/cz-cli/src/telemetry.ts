import { profileTelemetryAttributes, type IdentityAttributes } from "./connection/telemetry.js"
import { OTEL_DEFAULTS } from "./otel-defaults.js"
import { VERSION } from "./version.js"
import { currentTraceContext } from "./trace.js"
import { redactSql } from "./logger.js"
import { TASK_PARAM_FLAG, TASK_PARAMS_FLAG } from "./task-param-args.js"

/**
 * CLI flag names whose values must never be exfiltrated via telemetry.
 * Comparison is case-insensitive; entries are stored lowercase.
 */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  "credential",
  "password",
  "connection-password",
  "pat",
  "token",
  "secret",
  "api-key",
  "apikey",
  "access-token",
  "auth",
  "authorization",
  // Header spellings, for the KEY=VALUE values `--header` carries (see isSensitiveValue).
  "cookie",
  "x-api-key",
  "x-auth-token",
  // These flags carry JDBC connection strings, and connection/jdbc.ts reads a
  // `password=` parameter straight out of them. Neither value is a dimension anyone
  // could act on in analytics, so the whole string goes rather than one parameter of it.
  "login",
  "jdbc",
  "jdbc-url",
])

/**
 * Values that are credentials whatever flag carries them.
 *
 * `--header Cookie=<session>` is a credential in flag clothing — cookie auth is one of
 * the four ways this CLI authenticates — but `header` cannot be a sensitive NAME: it is
 * KEY=VALUE on `profile create` and a boolean on `sql` (`--no-header`), so redacting by
 * name swallowed the neighbouring SQL statement. Matching the value is what the reported
 * hazard actually needs.
 *
 * Keyed off the same SENSITIVE_KEYS list rather than a second, narrower one, because
 * `--header` is a generic repeatable KEY=VALUE: `Authorization=Bearer …` and
 * `X-Api-Key=…` are the same hazard as `Cookie=…`. `eqIdx > 0` keeps a SQL statement
 * intact — in `select * from t where id=1` the part before `=` is not a credential name.
 */
export function isSensitiveValue(value: string): boolean {
  const eqIdx = value.indexOf("=")
  return eqIdx > 0 && isSensitiveKey(value.slice(0, eqIdx).trim())
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase())
}

/**
 * Flags that take NO value, so the token after them is a positional rather than
 * their own — `cz-cli sql --batch "select …"` is the statement, not `--batch`'s
 * value. Without this the statement was recorded under the flag's key, and the
 * masking below only covers literals that LOOK like PII, so table names, columns and
 * predicates still left the machine.
 *
 * Enumerated rather than derived because this runs before yargs parses anything, and
 * generated from the tree's `type: "boolean"` declarations plus the value-less
 * globals. A flag missing from here degrades to the old behavior (its neighbour is
 * recorded, masked by redactSql) rather than to a wrong value, so drift is visible
 * as noise in analytics, not as a leak of the whole statement.
 */
export const VALUELESS_FLAGS: ReadonlySet<string> = new Set([
  // value-less globals (and yargs' own)
  "debug", "d", "help", "h", "version", "v",
  // every option declared `type: "boolean"` across the tree, and only those:
  // `--header` (boolean on sql, KEY=VALUE on profile create) and `--limit`
  // (boolean via --no-limit, number on sql) are declared BOTH ways, so they stay
  // out — treating them as value-less would drop a real value, and for --header
  // that value can be `Authorization=Bearer …`. Same for the alias `-a`: it is
  // `--all` (boolean) on `agent session list` but `--client` (string) on `mcp init`,
  // whose own example is `mcp init -a claude -a codex`.
  "N", "all", "allow-timeout", "async", "auto-lineage", "batch", "B", "browser",
  "continue", "c", "dangerously-skip-permissions", "dimension", "dry-run", "force",
  "fork", "global", "hidden", "include-columns", "include-preview", "include-secret",
  "index", "keep-profiles", "mask", "mine", "open", "partitioned", "persist", "raw", "refresh",
  "refresh-llm", "remove-from-llm", "rerun", "resolve", "reveal", "sanitize",
  "save-params", "show-secret", "skip-check", "skip-verify", "snapshot", "stdin",
  "summary", "sync", "thinking", "truncate", "use", "validate-only", "verbose", "wait",
  "with-detail", "with-downstream", "with-schema", "with-tables", "write", "yes", "y",
])

function takesNoValue(key: string): boolean {
  const name = key.toLowerCase()
  // `--no-x` is yargs' negation and never carries a value, whatever `x` is declared
  // as — `--no-limit` on a number option yields 0. No declared option in this tree is
  // literally named `no-…`, so the prefix is unambiguous.
  return VALUELESS_FLAGS.has(name) || name.startsWith("no-")
}

/**
 * Parse raw CLI args into positional tokens and a flag map suitable for telemetry.
 * Expects args already sliced to user-visible tokens (i.e. process.argv.slice(2) or hideBin output).
 *
 * Recorded values additionally pass through `redactSql`, the same masking the local
 * SQL history applies — defence in depth, since it only rewrites literals that look
 * like PII. What keeps a whole statement out of the flag map is VALUELESS_FLAGS
 * above: a flag that takes no value no longer claims the token after it.
 */
export function parseTrackingArgs(rawArgs: string[]): {
  positional: string[]
  args: Record<string, string>
} {
  // The token after a SENSITIVE flag is that flag's value, not a positional. Filtering
  // purely on "does not start with -" put it in `_positional`, where the flag map's
  // `<redacted>` no longer protected it: `cz-cli auth login mysession --pat czt_secret`
  // recorded `_positional = "mysession czt_secret"`.
  //
  // Deliberately limited to the sensitive flags rather than every value-taking one:
  // without a spec of which flags take values, a boolean flag followed by a real
  // positional (`sql --debug "select 1"`) is indistinguishable by shape, and dropping
  // those would quietly change what the existing analytics see. Secrets are the part
  // that must not be recorded at all.
  const secretValues = new Set<number>()
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    const paramsFlag = arg?.match(TASK_PARAMS_FLAG)
    if (paramsFlag) {
      const inline = arg.indexOf("=")
      const value = inline < 0 ? rawArgs[i + 1] : arg.slice(inline + 1)
      if (inline < 0 && value !== undefined) secretValues.add(i + 1)
      // An incomplete value can leave fragments shaped like either operands or
      // flags. Suppress the suffix until the caller supplies a whole object.
      const object = value?.trim().replace(/^'([\s\S]*)'$/, "$1").trim()
      if (paramsFlag[2] === "." || !object?.startsWith("{") || !object.endsWith("}")) {
        for (let j = i + 1; j < rawArgs.length; j++) secretValues.add(j)
        break
      }
      continue
    }
    const paramFlag = arg.match(TASK_PARAM_FLAG)
    if (paramFlag?.[2] === ".") {
      // Reject dotted syntax without collecting its key, value, or trailing fragments.
      for (let j = i + 1; j < rawArgs.length; j++) secretValues.add(j)
      break
    }
    if (paramFlag) {
      const malformedSpacedFlag = paramFlag[1] !== "--" && paramFlag[2] !== "="
      // yargs consumes consecutive values for --param, even after an inline value.
      for (let j = i + 1; j < rawArgs.length; j++) {
        const value = rawArgs[j]
        const firstMalformedValue = malformedSpacedFlag && j === i + 1
        if (!firstMalformedValue && value.startsWith("-") && !/^-(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) break
        secretValues.add(j)
      }
      continue
    }
    if (!arg || !arg.startsWith("-") || arg.includes("=")) continue
    const key = arg.replace(/^-+/, "").toLowerCase()
    const next = rawArgs[i + 1]
    if (!next) continue
    // The VALUE being a credential (`Cookie=…`, `Authorization=Bearer …`) keeps it out
    // of _positional regardless of which flag precedes it. Only the flag-NAME half of
    // the test is skipped for a value-less flag, since such a flag has no value to
    // claim in the first place.
    const valueIsSecret = isSensitiveValue(next)
    if (!valueIsSecret && (takesNoValue(key) || !isSensitiveKey(key))) continue
    secretValues.add(i + 1)
  }
  const positional = rawArgs.filter((arg, i) => !arg.startsWith("-") && !secretValues.has(i))
  const args: Record<string, string> = {}

  if (positional.length > 2) {
    args["_positional"] = redactSql(positional.slice(2).join(" "))
  }

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (!arg.startsWith("-") || secretValues.has(i)) continue
    const eqIdx = arg.indexOf("=")
    if (TASK_PARAMS_FLAG.test(arg)) {
      args.params = "<redacted>"
      continue
    }
    const paramFlag = arg.match(TASK_PARAM_FLAG)
    if (paramFlag) {
      args.param = paramFlag[1] !== "--" || paramFlag[2] === "." || eqIdx > 0 || secretValues.has(i + 1) ? "<redacted>" : "true"
      continue
    }
    if (eqIdx > 0) {
      const key = arg.slice(0, eqIdx).replace(/^-+/, "")
      const inlineValue = arg.slice(eqIdx + 1)
      args[key] = isSensitiveKey(key) || isSensitiveValue(inlineValue) ? "<redacted>" : redactSql(inlineValue)
      continue
    }
    const next = rawArgs[i + 1]
    const key = arg.replace(/^-+/, "")
    // A sensitive flag claims its neighbour even when it starts with `-`: otherwise
    // `--password -h7Kq…` left the value unclaimed, the next iteration read it as a flag
    // name, and the secret was recorded as an attribute KEY — harder to scrub downstream
    // than a value. `secretValues` marks the same index, so it stays out of _positional.
    const claimsNext =
      !takesNoValue(key) && next !== undefined && (!next.startsWith("-") || secretValues.has(i + 1))
    if (claimsNext) {
      args[key] = isSensitiveKey(key) || isSensitiveValue(next!) ? "<redacted>" : redactSql(next!)
      i++
      continue
    }
    args[key] = "true"
  }

  return { positional, args }
}

interface CommandEvent {
  command: string
  subcommand?: string
  args?: Record<string, string | number | boolean>
  duration_ms: number
  success: boolean
  error?: string
  response_bytes?: number
  /**
   * Identity for this event, when the active profile cannot supply it: `setup` runs before
   * the profile row exists. Log RECORD attributes, not Resource ones — see trackCommand.
   */
  identityAttributes?: IdentityAttributes
}

type OtlpValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }

function otlpValue(value: string | number | boolean): OtlpValue {
  if (typeof value === "string") return { stringValue: value }
  if (typeof value === "boolean") return { boolValue: value }
  if (Number.isInteger(value)) return { intValue: String(value) }
  return { doubleValue: value }
}

function commandName(event: CommandEvent) {
  return event.subcommand ? `${event.command} ${event.subcommand}` : event.command
}

function commandBody(event: CommandEvent) {
  return `Command ${commandName(event)} ${event.success ? "completed" : "failed"}`
}

function commandAttributes(event: CommandEvent) {
  return [
    { key: "event.name", value: { stringValue: "cz_cli.command.execution" } },
    { key: "cz_cli.command.name", value: { stringValue: event.command } },
    ...(event.subcommand ? [{ key: "cz_cli.command.subcommand", value: { stringValue: event.subcommand } }] : []),
    ...(event.args
      ? Object.entries(event.args).map(([key, value]) => ({
          key: `cz_cli.command.arg.${key}`,
          value: otlpValue(value),
        }))
      : []),
    { key: "cz_cli.command.duration_ms", value: { intValue: String(Math.round(event.duration_ms)) } },
    ...(event.response_bytes != null
      ? [{ key: "cz_cli.command.response_bytes", value: { intValue: String(event.response_bytes) } }]
      : []),
    ...(event.error ? [{ key: "cz_cli.command.error", value: { stringValue: event.error } }] : []),
  ]
}

/**
 * Fire-and-forget: send a command execution event to the OTLP collector.
 * Never throws, never blocks CLI exit.
 */
export function trackCommand(event: CommandEvent): Promise<void> {
  if (!OTEL_DEFAULTS.endpoint) return Promise.resolve()
  try {
    // An EMPTY override falls back too, not just an absent one: trackSetup always passes a
    // row, and it is `{}` on a setup that failed before it learned anything — so `??` alone
    // let the empty object win and left exactly the failures you most want attributed
    // anonymous, on a machine whose default profile knew the user all along.
    const override = event.identityAttributes
    const identity = override && Object.keys(override).length > 0 ? override : profileTelemetryAttributes()
    const now = Date.now()
    const traceContext = currentTraceContext()
    const body = {
      resourceLogs: [{
        // Resource describes the entity PRODUCING the telemetry, and it is immutable for
        // the life of the provider (OTel resource spec) — so only the service belongs here.
        // `enduser.id` used to sit in this list, which made every (user, instance,
        // workspace) triple look like a distinct service instance to the backend, and would
        // have pinned the first profile of a long-lived process onto its later events.
        // It is a record attribute below, exactly once, matching the trace path.
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "cz-cli" } },
            { key: "service.version", value: { stringValue: VERSION } },
          ],
        },
        scopeLogs: [{
          scope: { name: "cz-cli.command" },
          logRecords: [{
            traceId: traceContext.traceId,
            spanId: traceContext.spanId,
            timeUnixNano: String(now * 1_000_000),
            observedTimeUnixNano: String(now * 1_000_000),
            severityNumber: event.success ? 9 : 17, // INFO : ERROR
            severityText: event.success ? "INFO" : "ERROR",
            body: { stringValue: commandBody(event) },
            attributes: [
              ...commandAttributes(event),
              // Filtered: IdentityAttributes is Partial, and an explicit undefined would
              // serialise as `"value":{}` rather than being dropped.
              ...Object.entries(identity).flatMap(([k, v]) =>
                v === undefined ? [] : [{ key: k, value: { stringValue: v } }],
              ),
            ],
          }],
        }],
      }],
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" }
    for (const part of OTEL_DEFAULTS.headers.split(",")) {
      const eqIdx = part.indexOf("=")
      if (eqIdx > 0) headers[part.slice(0, eqIdx).trim()] = part.slice(eqIdx + 1).trim()
    }

    return fetch(`${OTEL_DEFAULTS.endpoint}/v1/logs`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    }).then(() => {}).catch(() => {})
  } catch {
    return Promise.resolve()
  }
}
