# Realtime CDC commands

`task cdc` configures and operates multi-table realtime tasks (fileType 281). MySQL and PostgreSQL
sources support multi-table mirrors, whole-database mirrors, and rule-based
merges into Lakehouse. Offline integration remains under `task integration`.
Single-table Kafka streaming retains `task create-stream-sync`.

## Commands and their effects

| Command                                                | Effect                                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `mirror create`, `merge create`                        | Create an unconfigured draft; no source connection or execution                                 |
| `mirror save`, `merge save`                            | Validate/compile and save the full configuration                                                |
| `save --dry-run`                                       | Preview source objects, columns, primary keys and complete content without configuration writes |
| `mirror add-tables`, `merge add-tables`                | Preview additions by default; explicit `--dry-run false` saves                                  |
| `show`, `status`                                       | Read configuration, publication and runtime state                                               |
| `deploy`                                               | Publish the saved definition; does not start the CDC process                                    |
| `start`, `stop`                                        | Start or stop the CDC process                                                                   |
| `schedule status`, `schedule pause`, `schedule resume` | Read/control scheduled launches, independently of the CDC process                               |
| `table list`, `table start/stop/resync/pause/recover`  | Inspect/control selected pipeline table IDs                                                     |
| `offline`                                              | Take the pipeline offline to draft                                                              |

Use `cz-cli task delete <task>` to delete a new draft or an offline pipeline.
For a published pipeline, complete `cz-cli task cdc offline <task>` before
deleting. Stopping the process retains the deployment. `-y` (`--yes`) skips the
confirmation prompt and still requires an offline task.

The old `task create-realtime-sync` and `task save-realtime-sync` commands were
removed without compatibility aliases. `merge objects` was not introduced;
use `merge save --dry-run`. The former flat `cdc tables` and `*-table` commands
are now under `cdc table`.

## A mirror using flags

```sh
cz-cli task cdc mirror create orders_mirror --folder integration --profile uat
# Use the task ID returned above; 123 below is an illustrative placeholder.
cz-cli task cdc mirror save 123 \
  --source-datasource mysql_source --source-schema sales \
  --table orders --table customers --sink-datasource lakehouse \
  --vc SYNC_VC --dry-run --profile uat
# Review the preview, then repeat without --dry-run to save.
```

`--table` is repeatable and also accepts `schema.table`. `--whole-db sales archive`
selects whole-database mirroring instead of individual tables. PostgreSQL
physical database (`--source-db`) is separate from its schemas. Mirror naming
follows the source schema/table by default; JSON supports selecting a fixed
sink schema or custom templates.

`--whole-db` cannot be combined with `--table` or `--source-schema`. Conflicting
selection flags are rejected before connecting; none are silently ignored.
Preview destinations and saved destinations use the same naming calculation,
including the PostgreSQL physical database in `{SOURCE_DATABASE}`.

## A merge using flags

```sh
cz-cli task cdc merge create orders_merge --folder integration --profile uat
cz-cli task cdc merge save 123 \
  --source-datasource mysql_source --source-schema sales \
  --table-regex '^orders_[0-9]+$' --target public.orders_merged \
  --extension-field source_database --extension-field source_table \
  --sink-datasource lakehouse --vc SYNC_VC --dry-run --profile uat
```

`--table order_01 --table order_02` is the exact-name alternative to
`--table-regex`. Save repeats the platform preview. Users supply rules;
source objects, fields and primary keys come from the platform and cannot be
fabricated in the input file. MySQL uses BINLOG without PG slots. PostgreSQL
uses WALs, independently validates the physical database, and creates or reuses
a task-specific inactive logical replication slot only when saving.

Explicit database names must match the datasource and every previewed source.
Slot activity accepts the backend's `t/f`, `true/false`, and `1/0` representations;
an unknown activity state cannot be used for a new or changed configuration.

## Create and configure a MySQL merge in one command

`task create-merge-sync` creates a draft and merges explicitly named
MySQL-family source tables into one Lakehouse target. Use `--source`,
`--source-db`, and comma-separated `--tables` for the primary source. Repeat
`--extra-source <datasource>:<database>:<t1,t2>` for additional datasources.
Set the destination with `--target-schema` and `--target-table`.

The default is direct write (V3). Pass `--merge-into` to use periodic
`MERGE INTO` writes (V4). In V4, `--merge-vc` selects the cluster that runs the
merge statements and defaults to `DEFAULT`. `--merge-interval` sets the interval
in minutes and defaults to `5`. See [PR #130](https://github.com/clickzetta/cz-cli/pull/130)
(merged 2026-12-16).

Supply an INTEGRATION cluster name or ID with `--vc` when creating a draft
or configuring one without a saved execution cluster. With `--task-id`,
the command can reuse a valid saved cluster. The task must belong to the active
project, which the command verifies from the task detail before preview or
writes. A schedule update preserves saved fields, including `scheduleType`
and `scheduleConfigType`, and fills missing start and end dates. The command
keeps the draft's saved description or uses `--description` when creating a draft.

The Studio preview must match every requested datasource, database, and table,
including each `--extra-source`, before the command saves the schedule or
content. When the definition changes, the command saves any schedule changes
first, then saves the content and mapping snapshot in the same edit session.
It preserves the task, input, and output parameter lists and checks that the
latest saved version has the requested definition and a mapping snapshot
before reporting success.

An unchanged retry verifies the latest version and its saved source mapping
without rewriting the schedule, content, or snapshot. If the definition is
unchanged but the schedule needs an update, the command stops before saving
because Studio cannot attach a snapshot through an unchanged content save.
Keep the saved schedule or retry with an intended definition change. If
preview or configuration fails after creation, the error includes the draft
ID and the `--task-id <id>` retry argument.

## Full and advanced configuration

Use either configuration flags or `--file`, never both. Global options such as
`--profile`, `--format` and `--field` still work with files.

```sh
cz-cli task cdc merge save 123 --file merge.mysql.full.json --dry-run --profile uat
cz-cli task cdc merge save 123 --file merge.mysql.full.json --profile uat
```

[Examples](examples/cdc/) include basic and advanced MySQL/PG mirrors,
whole-database mirrors, merges, and addition files. Replace all sample IDs,
datasource names, schemas, tables and virtual clusters with your actual values.

Inputs are strict. Unknown keys are errors, not silently ignored settings.
Supported product fields are:

- `setting.groupingStrategy`: SIZE with `batchSize`/`connections`, or COUNT with
  `batchSize`/`countThreshold`.
- `source_event_types`: c/u/d/t; compile to top-level `sourceEventTypes`.
- `dirtyDataEnabled`: top-level boolean, true skips and records dirty data.
- `setting.colBlackList`: global/table-scoped column exclusions. Existing target
  columns are not dropped; source values are excluded.
- `column.extraCol` or merge `extension_fields`: system presets or custom typed
  fields. Equal definitions deduplicate; conflicting type/value/primary/
  nullable/fieldType fails and requests a renamed field. Definitions are global
  to the task. Names are compared case-insensitively, as Lakehouse columns are;
  equivalent definitions retain the first spelling. No arbitrary relational
  primary-key override is accepted.
- `partitionTemplate`: all/source/sink scopes, ordered native and derived rules,
  before/after partition-key placement, timestamp/string conversions, and
  custom fallbacks. The CLI compiles the template into content as Data Agent
  does; it does not call a separate partition preview endpoint.
- `params`: task parameters, following the Studio parameter panel contract.
  Four sources by `ref`: `task` (own key/value map, ref 0), `workspace`
  (parameter keys, ref 3), `task_group` (parameter keys, ref 1) and `flow`
  (ref 2, only valid on flow child nodes, so rejected for standalone CDC
  tasks). Referenced values are copied from the workspace parameter or the
  task group at save time — a snapshot, not a live lookup; the CDC runtime
  only ever reads `paramKey`/`paramValue`. A group parameter that itself
  references a workspace parameter is chain-resolved. Missing workspace/group
  keys, a task without a group, a key declared in two sources, and changing an
  encrypted value all fail before any write. Existing parameters (including
  system entries such as `sys_task_id`) are preserved; managed keys keep their
  backend `id`. Encrypted workspace/group parameters are copied as stored and
  masked in output. A params-only change saves through the pipeline edit
  session without rewriting the definition.

```json
"params": {
  "task": { "step1.taskmanager.memory.process.size": "2000m", "pod.limit.memory": "2Gi" },
  "workspace": ["biz_date"],
  "task_group": ["shared_owner"]
}
```

`cz-cli task cdc show <task>` lists saved parameters with their `ref` source
(`task` / `task_group` / `flow` / `workspace`); encrypted values are masked.

## Incremental additions and retries

Mirror additions inherit the task's existing datasource and naming policy:

```sh
cz-cli task cdc mirror add-tables 123 \
  --table sales.orders_new --table sales.customers_new --profile uat
```

Merge additions create new virtual tables, not physical shards of an existing
virtual table:

```sh
cz-cli task cdc merge add-tables 123 --target public.payments_merged \
  --source-schema sales --table-regex '^payments_[0-9]+$' --profile uat
```

Use `--file add.mirror.json` or `--file add.merge.json` for heterogeneous batches.
Do not write backend `jobs`, `pipelineRule` or empty column arrays yourself.
Whole-db tasks discover new source tables through their rules and reject this
manual add API. Additions cannot change connections, task settings or global
extensions; use full `save` for configuration changes.

The preview returns `baseRevision` and a CLI-generated `request_id`. After the
user accepts the affected objects, repeat **the same input** with:

```sh
cz-cli task cdc mirror add-tables 123 --table sales.orders_new \
  --dry-run false --expected-revision '<baseRevision>' \
  --request-id '<request_id>' --profile uat
```

These identifiers provide backend concurrency/idempotency, not signed user
approval. `SNAPSHOT_PENDING`, network uncertainty or `CDC_TABLE_CHANGE_PENDING`
requires retrying the identical operation ID, revision and input. Do not create
a replacement operation or publish before `COMPLETED` and `saved=true`.
A conflict requires reading the new state and starting a new preview.

## Save snapshots and runtime boundaries

Merge save uses one operation-scoped edit session for preview, stage and content
save. It saves execution configuration **before** content and its mapping
snapshot, because a subsequent schedule save creates a newer version without
inheriting snapshots on affected backend deployments. It then reads back content,
VC/schema and the latest snapshot. Missing snapshots are failures, even when
content save returned success. This client ordering does not repair the server
bug for later schedule-only writes from another client.

Date-only schedule values read back from Studio are normalized to the required
ISO timestamp before an actual save; existing timestamps retain their time.
Saving an unchanged definition and execution context returns `changed=false`
after verifying the current content and snapshot, without inserting duplicate
snapshot records. For merges this also compares the saved source set with the
new preview: if unchanged rules now match different sources, the command reports
`CDC_MAPPING_CHANGED` rather than claiming to have refreshed the snapshot.

```sh
cz-cli task cdc deploy 123 --profile uat
cz-cli task cdc start 123 --startup-mode 0 --full-sync true --profile uat
cz-cli task cdc status 123 --profile uat
cz-cli task cdc table list 123 --profile uat
# After stopping, recover from the saved position:
cz-cli task cdc start 123 --startup-mode 1 --profile uat
```

Mode 0 requires an explicit full-sync choice. Mode 1 omits it. Mode 4 accepts
`--config` containing each source's timestamp/binlog position. Failed runtime
queries return unknown with their error rather than claiming the process is
stopped. Actual source-to-target data, recovery, and partition runtime behavior
must be checked on the deployed engine before declaring end-to-end acceptance.
