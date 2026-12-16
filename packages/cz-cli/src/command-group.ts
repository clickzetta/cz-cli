import type { Argv } from "yargs"
import { suggestClosest } from "./suggest.js"
import { HandledCliError, parseOutputArgs, renderErrorOutput } from "./output/index.js"
import { KNOWN_GLOBAL_FLAGS, INVOCATION_ARGS_KEY } from "./cli.js"
import { SubcommandHelpShown } from "./subcommand-help.js"
import { UsageError } from "./usage-error.js"
import { isMissingTaskParamTypeValue, TASK_PARAM_FLAG, TASK_PARAM_TYPE_FLAG, TASK_PARAM_TYPE_USAGE, TASK_PARAM_USAGE, TASK_PARAMS_FLAG, TASK_PARAMS_USAGE } from "./task-param-args.js"

// Re-exported so the opencode agent runtime (which imports commandGroup from
// this module) can catch the sentinel at its own parse boundaries. See
// subcommand-help.ts.
export { SubcommandHelpShown } from "./subcommand-help.js"

export function commandGroup<T>(yargs: Argv<T>, commandName: string): Argv<T> {
  const commands = getRegisteredCommands(yargs)
  const localOptions = getRegisteredOptions(yargs)
  const available = commands.length > 0 ? commands.join(", ") : "see --help"

  // The raw args for this invocation, stashed by createCli on the top-level
  // instance (which yargs passes through to nested builders). Captured here so
  // the fail handler can resolve --format/--field from the real invocation
  // rather than process.argv, which on the same-process execute() path belongs
  // to the host process. Falls back to process.argv for any caller that built
  // its yargs without createCli.
  const invocationArgs = (yargs as unknown as Record<string, unknown>)[INVOCATION_ARGS_KEY]
  const outputArgsSource = Array.isArray(invocationArgs)
    ? (invocationArgs as string[])
    : process.argv.slice(2)

  const humanMsg = `Missing subcommand for '${commandName}'. Available: ${available}`
  const aiMsg = `Missing subcommand. Available subcommands: ${available}. Run \`cz-cli ${commandName} --help\` for details.`

  return yargs
    .strictCommands()
    .strictOptions()
    .fail((msg, err, failYargs) => {
      if (isMissingTaskParamTypeValue(err)) err = new UsageError(TASK_PARAM_TYPE_USAGE)
      // See cli.ts's fail handler: UsageError is our own validation speaking, so
      // it renders as USAGE_ERROR; every other error keeps propagating.
      if (err && !(err instanceof UsageError)) throw err
      if (err instanceof UsageError) msg = err.message

      // A bare group invocation (`cz-cli ai-gateway`, `cz-cli ai-gateway key`)
      // is not a user error — the caller has not yet chosen a subcommand. Treat
      // it like `--help`: render this group's help and throw the sentinel, so
      // incomplete branch commands are self-documenting instead of returning
      // USAGE_ERROR.
      //
      // yargs hands the failing instance to the fail handler as its 3rd arg, so
      // failYargs.showHelp() renders THIS group's help (correct even for a
      // nested group). Throwing (not returning) stops the failure from bubbling
      // up to ancestor fail handlers — which would reset exitCode to 2 and
      // re-emit USAGE_ERROR — and aborts the parse before the post-validation
      // profile middleware runs, so a bare group prints help, never NO_PROFILE.
      // The parse boundary catches SubcommandHelpShown and exits 0.
      if (msg && msg.startsWith("Missing subcommand for '")) {
        failYargs.showHelp((help: string) => process.stdout.write(help + "\n"))
        throw new SubcommandHelpShown()
      }
      if (!err) {
        if (outputArgsSource.some((arg) => TASK_PARAMS_FLAG.test(arg))) msg = TASK_PARAMS_USAGE
        else if (outputArgsSource.some((arg) => TASK_PARAM_FLAG.test(arg))) msg = TASK_PARAM_USAGE
        else if (outputArgsSource.some((arg) => TASK_PARAM_TYPE_FLAG.test(arg))) msg = TASK_PARAM_TYPE_USAGE
      }

      // Distinguish the two yargs failure shapes so we suggest the right thing:
      //   "Unknown command: X"  -> X is a bad SUBCOMMAND  -> match subcommand names
      //   "Unknown argument: X" -> X is a bad FLAG        -> match flag names
      // (Previously both went through the subcommand matcher, so a flag typo like
      //  `schema list --limt` wrongly suggested the subcommand 'list'.)
      let suggestion: string | undefined
      let badSubcommand: string | undefined
      let badFlag: string | undefined

      const cmdMatch = msg?.match(/Unknown commands?: (.+)/)
      const argMatch = msg?.match(/Unknown arguments?: (.+)/)
      if (cmdMatch) {
        badSubcommand = cmdMatch[1]!.split(",")[0]!.trim()
        suggestion = suggestClosest(badSubcommand, commands)
      } else if (argMatch) {
        badFlag = argMatch[1]!.split(",")[0]!.trim().replace(/^-+/, "")
        const flagCandidates = [...localOptions, ...KNOWN_GLOBAL_FLAGS].filter((f) => f.length > 1)
        const hit = suggestClosest(badFlag, flagCandidates)
        if (hit) suggestion = `--${hit}`
      }

      const finalMsg = (!msg || msg.trim() === "") ? humanMsg : msg
      let finalAi: string
      if (!msg || msg.trim() === "" || finalMsg === humanMsg) {
        finalAi = aiMsg
      } else if (msg.startsWith("Missing subcommand for")) {
        finalAi = msg.replace(/^Missing subcommand for '([^']+)'\. Available: (.+)$/, (_, cmd, subs) =>
          `Missing subcommand. Available subcommands: ${subs}. Run \`cz-cli ${cmd} --help\` for details.`)
      } else {
        finalAi = `${finalMsg}. Run \`cz-cli ${commandName} --help\` for details.`
      }

      const displayMsg = suggestion ? `${finalMsg}. Did you mean '${suggestion}'?` : finalMsg
      if (suggestion && badSubcommand) {
        finalAi = `Unknown subcommand '${badSubcommand}' for '${commandName}'. Did you mean '${suggestion}'? Available subcommands: ${available}.`
      } else if (suggestion && badFlag) {
        finalAi = `Unknown option '--${badFlag}' for '${commandName}'. Did you mean '${suggestion}'? Run \`cz-cli ${commandName} --help\` for available options.`
      } else if ((cmdMatch?.[1] ?? argMatch?.[1] ?? "").includes(",")) {
        // Several unknown tokens at once and nothing close enough to suggest: the
        // usual cause is a quoted value (DDL, a SQL predicate, a JSON blob) that the
        // shell tore apart before cz-cli saw it. Say so rather than only listing the
        // debris — these commands are quote-sensitive and normal shell quoting and
        // escaping rules apply to their arguments. Kept as a note on the existing
        // message, not a second copy of cli.ts's detector.
        finalAi =
          `${finalAi} Arguments here are quote-sensitive and go through the shell first: if a quoted value was split into several tokens, re-quote it as one argument (escaping any inner quotes) or pass it through a file option instead of inline.`
      }

      const errorObj: Record<string, unknown> = { code: "USAGE_ERROR", message: displayMsg }
      if (suggestion) errorObj.did_you_mean = suggestion
      const outputArgs = parseOutputArgs(outputArgsSource)
      // Same renderer error() uses, so a usage error and a business error have
      // one shape per format (see renderErrorOutput's docstring).
      const output = renderErrorOutput({
        error: errorObj,
        ai_message: finalAi,
      }, outputArgs.format, outputArgs.field)
      process.stdout.write(output + "\n")
      process.exitCode = 2
      // See cli.ts's fail handler: the marker says "already reported".
      throw new HandledCliError("USAGE_ERROR", displayMsg)
    })
    .demandCommand(1, humanMsg)
}

function getRegisteredCommands(yargs: Argv): string[] {
  try {
    const internal = (yargs as any).getInternalMethods()
    if (internal && typeof internal.getCommandInstance === "function") {
      const cmdInstance = internal.getCommandInstance()
      if (cmdInstance && typeof cmdInstance.getCommands === "function") {
        return cmdInstance.getCommands().filter((c: string) => c !== "$0")
      }
    }
  } catch {}
  return []
}

// The group's own declared option names (long forms), used to suggest a fix for
// a mistyped command-specific flag (e.g. `--limt` -> `--limit`).
function getRegisteredOptions(yargs: Argv): string[] {
  try {
    const opts = (yargs as any).getOptions?.()
    if (opts && opts.key && typeof opts.key === "object") {
      return Object.keys(opts.key)
    }
  } catch {}
  return []
}
