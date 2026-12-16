# Saving task content

`cz-cli task save-content <task> -f script.sql` reads the current draft before
saving and sends back its runtime parameters, including existing IDs, bizdate
configuration, and encrypted references that have no returned value. If the
draft cannot be read or its parameter list is malformed, the command stops
before saving. The legacy `task save` command also preserves the current
parameters and keeps its existing task-type support. Both commands reject drafts
with an empty nested draft envelope or conflicting task types or parameter
lists in the detail response.
Studio-only task types require Studio configuration when using `save-content`.

`--params '{"month":"$[yyyyMM]"}'` merges ordinary parameter values by key. The
command preserves existing IDs, other metadata, and unrelated parameters.
To set `paramType` explicitly (for example keeping `"manual"` on a `$[...]`
expression), pass `{"month":{"paramValue":"$[yyyyMM]","paramType":"manual"}}`
(or omit `paramValue` on `save-content` to change only `paramType` on an
existing parameter) or pass `--param-type month=manual`. Accepted types are
`manual`, `system`, and `auto`. Parameter names must contain a non-whitespace character. Both `save-content` and
`create-setup` reject incomplete objects before making Studio requests. They
still accept complete objects whose quotes were escaped or stripped by Windows
shells, including `{label:}` for an empty string. Pass the complete object as one
argument. Dotted flags such as `--params.month` are rejected. Use Studio to
change encrypted or referenced parameters. An empty object leaves the parameters
intact. To clear the list, use `--clear-params`. The two options are mutually
exclusive.

Each `--param-type` takes one `key=type` argument. Use
`--param-type key=type` or `--param-type=key=type` before or after the task
target, and repeat the flag for additional overrides. With the inline form,
the CLI also accepts one matching pair of literal single or double quotes around
the entire `key=type` value. The CLI rejects any
missing or blank value before contacting Studio, including when another
occurrence is valid. This applies to `task save-content`, `task create-setup`,
`task save-config`, `task execute`, and `task flow node-save`.

The command saves draft script content without writing scheduling fields. The
read and save are separate requests, so concurrent edits can race with a save.
Draft save debug logs redact parameter lists. Command telemetry redacts the
payloads of `--param`, `--param-type`, and `--params` in argument attributes. On a usage rejection
with any parameter option present, telemetry keeps only the parameter redaction markers
among argument attributes, including for bare or repeated flags. Dotted flags
such as `--param.month` and `--param-type.month` are rejected and redacted. Errors from the Studio draft
read and save endpoints report status information without displaying server
response text that could contain parameter values. On success, both content-save
commands return a local `Draft saved` acknowledgement and the Studio URL.

`task execute` treats Studio run status `UPSTREAM_FAILED` (8) as a terminal
failure and reports `EXECUTE_FAILED` on the poll that receives it, with or
without `--save-params`.

`task execute --param key=value --save-params` checks the draft before execution.
After Studio reports a successful run status, the command reads the draft again
and merges the supplied values into the latest parameter records, retaining
their IDs, metadata, and unrelated entries. The content-save endpoint stores the
parameters with the latest draft script, including changes saved during polling.
The refresh and write are separate requests, so an edit between those requests
can still race with the save.
If Studio returns an end time with an absent or nonterminal status, the CLI
keeps polling. If the wait expires, it reports `EXECUTE_TIMEOUT` with the run ID,
last observed status, and `params_saved: false`. Inspect the existing run
before taking any further submission action.

An unreadable or conflicting draft, a protected override on refresh, or a
failed save after execution yields `SAVE_PARAMS_FAILED` with the run ID,
execution status, and `params_saved: false` in JSON. A known run failure yields
`EXECUTE_FAILED`. A confirmed save reports `params_saved: true`.
