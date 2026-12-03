import { expect, test } from "bun:test"
import {
  compileCdc,
  compileExtras,
  compileRules,
  parseCdcInput,
  virtualTableSchema,
  partitionTemplateSchema,
  type CdcInput,
  type MergePreview,
} from "../src/commands/cdc-config.js"
const source = { id: 10, name: "mysql", dsType: 5 },
  sink = { id: 20, name: "lakehouse", dsType: 1 }
const table = {
  target_schema: "public",
  target_table: "orders",
  rules: [
    {
      schema_filter: { condition: "equals", value: "app" },
      table_filter: { condition: "regex", value: "^orders_[0-9]+$" },
    },
  ],
}
const preview: MergePreview = {
  target_schema: "public",
  target_table: "orders",
  uuid: "uuid",
  sources: [{ namespace: "app", dataObject: "orders_1" }],
  columns: [{ name: "id", type: "INT", primary: true, index: 0, inputType: "default" }],
}
const merge = () =>
  parseCdcInput("merge", {
    source_datasource_name: "mysql",
    sink_datasource_name: "lakehouse",
    virtual_tables: [table],
  })

test("MySQL merge compiles server preview, BINLOG and real regex DTO", () => {
  const c = compileCdc(merge(), source, sink, undefined, [preview])
  expect(c.pipelineType).toBe(2)
  expect(c.sourceConnection.params.readMode).toBe("BINLOG")
  expect(c.sourceConnection.params).not.toHaveProperty("slots")
  expect(c.jobs[0]?.source.columns).toEqual([])
  expect(c.jobs[0]).not.toHaveProperty("extraPK")
  expect(c.pipelineRule?.[0]?.rule[0]?.tableExpression).toEqual({ match: ["^orders_[0-9]+$"] })
  expect(c.pipelineRule?.[0]?.columns[0]?.primary).toBe(true)
})
test("PostgreSQL requires a physical database and uses WALs and the task slot", () => {
  const input = { ...merge(), slot_configs: [{ db: "db", slotName: "cdc_1_db", logicPlugin: "pgoutput" as const }] }
  expect(() => compileCdc(input, { ...source, dsType: 7 }, sink, undefined, [preview])).toThrow("physical database")
  const c = compileCdc(input, { ...source, dsType: 7 }, sink, "db", [preview])
  expect(c.sourceConnection.params.readMode).toBe("WALs")
  expect(c.sourceConnection.datasource[0]?.slotName).toBe("cdc_1_db")
  expect(() => compileCdc(input, source, sink, undefined, [preview])).toThrow("only apply to PostgreSQL")
})
test("mirror naming rewrites destinations and PG source db without mutating inputs", () => {
  const input = parseCdcInput("mirror", {
    source_datasource_name: "pg",
    sink_datasource_name: "lh",
    jobs: [{ source_schema: "public", source_table: "orders" }],
    naming: {
      schema_mode: "custom",
      schema_template: "{SOURCE_DATABASE}_ods",
      table_mode: "custom",
      table_template: "{SOURCE_SCHEMA}_{SOURCE_TABLE}",
    },
  })
  const c = compileCdc(input, { ...source, dsType: 7 }, sink, "shop")
  expect(c.jobs[0]?.source.db).toBe("shop")
  expect(c.jobs[0]?.sink).toMatchObject({ namespace: "shop_ods", dataObject: "public_orders" })
})
test("whole db does not invent static jobs and stores dynamic source scopes", () => {
  const input = parseCdcInput("mirror", {
    source_datasource_name: "pg",
    sink_datasource_name: "lh",
    sync_type: "whole_db",
    source_dbs: ["public"],
  })
  const c = compileCdc(input, { ...source, dsType: 7 }, sink, "shop")
  expect(c).toMatchObject({
    pipelineType: 3,
    dynamicFlag: true,
    jobs: [],
    dbMirror: { dbs: [{ namespace: "public", db: "shop", datasourceId: 10 }] },
  })
})
for (const input of [
  { virtual_tables: [{ ...table, columns: [{ name: "invented" }] }] },
  { virtual_tables: [{ ...table, rules: [] }] },
  { virtual_tables: [table], naming: { schema_mode: "mirror" } },
  { virtual_tables: [table], dirtyDataStrategy: "skip" },
  { virtual_tables: [table], setting: { excludedFields: ["private"] } },
])
  test(`rejects unknown/fabricated configuration ${JSON.stringify(input)}`, () =>
    expect(() =>
      parseCdcInput("merge", { source_datasource_name: "mysql", sink_datasource_name: "lh", ...input }),
    ).toThrow())
for (const field of ["type", "value", "primary", "nullable", "fieldType"] as const)
  test(`conflicting extension ${field} fails`, () => {
    const original = {
      name: "extra",
      type: "String" as const,
      value: "v",
      nullable: false,
      primary: false,
      fieldType: "static" as const,
    }
    const changed = {
      ...original,
      [field]: { type: "Bigint", value: "x", primary: true, nullable: true, fieldType: "system_param" }[field],
    }
    expect(() => compileExtras([original, changed as typeof original])).toThrow("Conflicting extension")
  })
test("equal extension definitions deduplicate, and source_server has the correct value", () => {
  expect(compileExtras(["source_server", "__server__"])).toEqual([
    { name: "__server__", type: "String", value: "{{SERVER}}", primary: false, nullable: false },
  ])
})
test("advanced settings are real product fields", () => {
  const input = parseCdcInput("merge", {
    ...merge(),
    setting: {
      groupingStrategy: { strategy: "COUNT", batchSize: 5000000, countThreshold: 4 },
      colBlackList: [{ type: "all", columns: ["SECRET"] }],
    },
    dirtyDataEnabled: true,
    source_event_types: ["c", "u", "d", "t"],
  })
  expect(compileCdc(input, source, sink, undefined, [preview])).toMatchObject({
    dirtyDataEnabled: true,
    sourceEventTypes: ["c", "u", "d", "t"],
    setting: { colBlackList: [{ columns: ["secret"] }], groupingStrategy: { strategy: "COUNT" } },
  })
})
test("native and derived partitions validate mandatory fields and preserve order", () => {
  const parsed = partitionTemplateSchema.parse({
    partitionName: "p",
    scopes: { type: "all" },
    partitionPkPosition: "before",
    partitionRules: [
      { mode: "native", configType: "quick", sourceCol: "created", partitionFunc: "DAYS" },
      {
        sourceCol: "created",
        dataType: "dateTime",
        partitionCol: "dt",
        transfer: { format: "yyyy-MM-dd", timeUnit: "day" },
        defaultValue: "event_ts",
      },
    ],
  })
  expect(parsed.partitionRules.map((r) => r.mode)).toEqual(["native", "derived"])
  expect(parsed.partitionRules[0]).toMatchObject({ expression: "DAYS(`created`)" })
  expect(() =>
    partitionTemplateSchema.parse({
      ...parsed,
      partitionRules: [{ sourceCol: "ts", dataType: "timestamp", partitionCol: "dt", defaultValue: "custom" }],
    }),
  ).toThrow()
})
test("compile refuses to manufacture source primary keys", () => {
  expect(() => compileCdc(merge(), source, sink, undefined, [])).toThrow("platform preview")
  expect(() =>
    compileCdc(merge(), source, sink, undefined, [
      { ...preview, columns: preview.columns.map((c) => ({ ...c, primary: false })) },
    ]),
  ).toThrow("primary keys")
})
test("source column and extension name collision is rejected", () => {
  const input = {
    ...merge(),
    column: { extraCol: [{ name: "ID", value: "1", type: "int" as const, primary: false, nullable: false }] },
  }
  expect(() => compileCdc(input, source, sink, undefined, [preview])).toThrow("conflicts")
})
test("malformed mirror selection and naming fail early", () => {
  const base = { source_datasource_name: "mysql", sink_datasource_name: "lh" }
  expect(() => parseCdcInput("mirror", base)).toThrow()
  expect(() =>
    parseCdcInput("mirror", {
      ...base,
      sync_type: "whole_db",
      source_dbs: ["app"],
      jobs: [{ source_schema: "app", source_table: "t" }],
    }),
  ).toThrow()
  expect(() =>
    parseCdcInput("mirror", {
      ...base,
      source_schema: "app",
      source_tables: ["t"],
      naming: { schema_mode: "custom", schema_template: "{invalid}" },
    }),
  ).toThrow()
})

test("all published basic/full configuration examples parse", async () => {
  // The fixture files live at the repository root, three levels above this package.
  const repo = new URL("../../../", import.meta.url)
  const files = new Bun.Glob("*.json")
  const directory = new URL("docs/cli/examples/cdc/", repo).pathname
  let count = 0
  for await (const file of files.scan(directory)) {
    if (file.startsWith("add.")) continue
    count++
    const value = await Bun.file(directory + file).json()
    expect(() => parseCdcInput(file.startsWith("merge.") ? "merge" : "mirror", value)).not.toThrow()
  }
  expect(count).toBe(12)
})

test("case-insensitive extension names reject conflicting values", () => {
  expect(() =>
    compileExtras([
      { name: "tenant", value: "one" },
      { name: "TENANT", value: "two" },
    ]),
  ).toThrow("Conflicting extension")
})

test("case-insensitive equivalent extensions deduplicate and retain the first spelling", () => {
  expect(
    compileExtras([
      { name: "Tenant", value: "same" },
      { name: "TENANT", value: "same" },
    ]),
  ).toHaveLength(1)
  expect(
    compileExtras([
      { name: "Tenant", value: "same" },
      { name: "TENANT", value: "same" },
    ])[0].name,
  ).toBe("Tenant")
})

test("params accept the four ref sources", () => {
  const input = parseCdcInput("merge", {
    source_datasource_name: "mysql",
    sink_datasource_name: "lakehouse",
    virtual_tables: [table],
    params: { task: { batch: "1" }, workspace: ["ws"], task_group: ["g"], flow: ["f"] },
  })
  expect(input.params).toEqual({ task: { batch: "1" }, workspace: ["ws"], task_group: ["g"], flow: ["f"] })
})

test("params reject unknown source keys", () => {
  expect(() =>
    parseCdcInput("merge", {
      source_datasource_name: "mysql",
      sink_datasource_name: "lakehouse",
      virtual_tables: [table],
      params: { task: { a: "1" }, project: ["x"] },
    }),
  ).toThrow()
})

test("a parameter key declared in two sources is a conflict", () => {
  expect(() =>
    parseCdcInput("merge", {
      source_datasource_name: "mysql",
      sink_datasource_name: "lakehouse",
      virtual_tables: [table],
      params: { task: { dup: "1" }, workspace: ["dup"] },
    }),
  ).toThrow("multiple sources")
  expect(() =>
    parseCdcInput("mirror", {
      source_datasource_name: "mysql",
      sink_datasource_name: "lakehouse",
      jobs: [{ source_schema: "app", source_table: "t" }],
      params: { workspace: ["dup"], task_group: ["dup"] },
    }),
  ).toThrow("'dup' (workspace, task_group)")
})
