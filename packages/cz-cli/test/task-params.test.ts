import { describe, expect, test } from "bun:test"
import { mergeTaskParamValueList, parseParamOverrides, parseParamValueList } from "../src/commands/task.ts"

describe("parseParamValueList", () => {
  test("parses over-escaped JSON params from Windows-style shells", () => {
    const parsed = parseParamValueList('{\\\"hh\\\":\\\"$[HH]\\\",\\\"ds\\\":\\\"$[yyyyMMdd]\\\",\\\"tb_name\\\":\\\"ods_log_cdu_module_mi\\\"}')

    expect(parsed).toEqual([
      expect.objectContaining({
        paramKey: "hh",
        paramValue: "$[HH]",
        paramType: "system",
      }),
      expect.objectContaining({
        paramKey: "ds",
        paramValue: "$[yyyyMMdd]",
        paramType: "system",
      }),
      expect.objectContaining({
        paramKey: "tb_name",
        paramValue: "ods_log_cdu_module_mi",
        paramType: "manual",
      }),
    ])
  })

  test("preserves ordinary JSON backslashes in param values", () => {
    const parsed = parseParamValueList('{"script_path":"C:\\\\Users\\\\13416\\\\AppData\\\\Local\\\\Temp\\\\migrate.py"}')

    expect(parsed).toEqual([
      expect.objectContaining({
        paramKey: "script_path",
        paramValue: "C:\\Users\\13416\\AppData\\Local\\Temp\\migrate.py",
        paramType: "manual",
      }),
    ])
  })

  test("merges explicit overrides into existing params without dropping untouched params", () => {
    const merged = mergeTaskParamValueList([
      { paramKey: "hh", paramValue: "$[HH]", paramType: "system", encrypt: false, ignore: false, id: "1", ref: 0 },
      { paramKey: "ds", paramValue: "$[yyyyMMdd]", paramType: "system", encrypt: false, ignore: false, id: "2", ref: 0 },
      { paramKey: "tb_name", paramValue: "old_table", paramType: "manual", encrypt: false, ignore: false, id: "3", ref: 0 },
    ], {
      tb_name: "new_table",
      owner: "alice",
    })

    expect(merged).toEqual([
      expect.objectContaining({ paramKey: "hh", paramValue: "$[HH]", paramType: "system" }),
      expect.objectContaining({ paramKey: "ds", paramValue: "$[yyyyMMdd]", paramType: "system" }),
      expect.objectContaining({ paramKey: "tb_name", paramValue: "new_table", paramType: "manual" }),
      expect.objectContaining({ paramKey: "owner", paramValue: "alice", paramType: "manual" }),
    ])
  })

  test("preserves $[yyyyMMdd, -2d] and sets explicit paramType via object entries or paramTypes map", () => {
    const parsed = parseParamValueList('{"bizdate":{"paramValue":"$[yyyyMMdd, -2d]","paramType":"manual"},"auto_p":{"value":"1","paramType":"auto"}}')
    expect(parsed).toEqual([
      expect.objectContaining({ paramKey: "bizdate", paramValue: "$[yyyyMMdd, -2d]", paramType: "manual" }),
      expect.objectContaining({ paramKey: "auto_p", paramValue: "1", paramType: "auto" }),
    ])

    expect(parseParamOverrides('{"bizdate":{"paramType":"manual"}}')).toEqual({
      bizdate: { paramType: "manual" },
    })
    expect(parseParamValueList('{"bizdate":{"paramType":"manual"}}')).toBeNull()
    expect(parseParamOverrides('{"bizdate":{"paramValue":"$[yyyyMMdd]","paramType":"bogus"}}')).toBeNull()
    expect(parseParamOverrides('{"bizdate":{"value":"a","paramValue":"b"}}')).toBeNull()

    const mergedTypeOnly = mergeTaskParamValueList([
      { paramKey: "bizdate", paramValue: "$[yyyyMMdd, -2d]", paramType: "system", encrypt: false, ignore: false, id: "10", ref: 0 },
    ], {}, { bizdate: "manual" })
    expect(mergedTypeOnly).toEqual([
      expect.objectContaining({ id: "10", paramKey: "bizdate", paramValue: "$[yyyyMMdd, -2d]", paramType: "manual" }),
    ])

    const mergedValueAndType = mergeTaskParamValueList([
      { paramKey: "bizdate", paramValue: "$[yyyyMMdd, -1d]", paramType: "system", encrypt: false, ignore: false, id: "10", ref: 0 },
    ], { bizdate: "$[yyyyMMdd, -2d]" }, { bizdate: "manual" })
    expect(mergedValueAndType).toEqual([
      expect.objectContaining({ id: "10", paramKey: "bizdate", paramValue: "$[yyyyMMdd, -2d]", paramType: "manual" }),
    ])
  })
})
