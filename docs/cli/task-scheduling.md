# Task scheduling

`task save-cron` and `task save-config` (alias `save-schedule`) accept
`--schedule-created-type 1|2`: `1` activates the schedule the next day (T+1),
while `2` activates it after publishing. Saving configuration does not publish it.
On each command that accepts the option, place it before or after the task or
name. Both `--schedule-created-type 1` and `--schedule-created-type=1` work.

```sh
cz-cli task save-cron my_task --cron '0 30 2 * * ? *' --schedule-created-type 1
cz-cli task save-config --schedule-created-type=2 my_task
```

Omitting the option preserves the saved `scheduleCreatedType`; a new configuration
without a saved mode defaults to `2`. The SDK config writers accept
`scheduleCreatedType` and default to `2` when omitted. Callers editing existing
configurations must pass their saved value.

`task create-setup` accepts the same option for its optional cron configuration
save; supplying the option requires `--cron`. `task flow node-save-config`
also accepts it and preserves the node's saved mode when omitted. Invalid values,
missing values, and repeated flags fail before network access.
Draft-only `task create` does not set this field; select the mode when saving scheduling configuration.

For task types supported by the lineage parser, `task save-config --auto-lineage`
and `task save-cron --auto-lineage` use the draft script field precedence of the
content writer. They check `fileContent` and `dataFileContent` before the aliases
`taskContent`, `task_content`, `script`, and `content`. Within each group, nested
task detail takes precedence over top-level detail. An explicit empty string is
passed to the parser. A missing or unreadable script returns `INVALID_RESPONSE`
before lineage parsing or any configuration or content write.

With `task save-config --param key=value`, parameter names must contain a
non-whitespace character. Pass `--param-type key=manual|system|auto` alongside
`--param` or standalone to set an explicit `paramType` while preserving the
existing or supplied parameter expression. Ordinary overrides keep existing IDs and other
metadata, and unrelated parameters are preserved. Attempts to override an
encrypted or referenced parameter fail before either configuration or content
is saved. Conflicting top-level and nested draft parameter lists also stop both
writes. Use Studio to change those parameters. When the save carries runtime
parameters, the content write carries the existing draft script, including scripts
returned as `taskContent` and explicit empty scripts. A missing or unreadable
script stops both writes on this path. A successful save with runtime parameters
returns `Draft saved` and the Studio URL.

`task content` exposes the saved mode as `schedule_config.schedule_created_type`.
`task status` includes it in draft and published schedules and reports
`needs_publish: true` for a mode-only difference. Numeric and string representations
of the same mode compare equally; missing modes stay distinct from explicit modes.
`task schedule-info` exposes the deployed mode with the same snake_case field name
when the backend provides it.
