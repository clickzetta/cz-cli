import { expect, test } from "bun:test"
import { renderStableAnnouncement } from "../../../scripts/stable-announcement.mjs"

const installer = "curl -fsSL https://cz-cli.ai/install.sh | sh"
const details = "详情: https://github.com/clickzetta/cz-cli/releases/tag/v2.0.11"
const release = {
  version: "v2.0.11",
  repo: "clickzetta/cz-cli",
  notes: `## What's Changed\n- Update the install guide to recommend \`${installer}\``,
}

test.each(["success", "failure", "skipped", "cancelled", "", "SUCCESS", "success "])(
  "COS success announces the installer with npm result %j",
  (npmResult) => {
    const text = renderStableAnnouncement({ ...release, cosResult: "success", npmResult })

    expect(text.split("\n")).toEqual([
      npmResult === "success" ? "cz-cli v2.0.11 已发布 🚀" : "cz-cli v2.0.11 稳定版发布状态",
      "COS: 本版本可用",
      npmResult === "success" ? "npm: 本版本可用" : "npm: 本版本发布未成功，暂不可用",
      `安装/更新: ${installer}`,
      ...(npmResult === "success" ? release.notes.split("\n") : []),
      details,
    ])
  },
)

test.each(
  ["failure", "skipped", "cancelled", "", "SUCCESS", "success "].flatMap((cosResult) =>
    ["success", "failure", "skipped", "cancelled"].map((npmResult) => [cosResult, npmResult] as const),
  ),
)("COS result %j omits installer guidance with npm result %j", (cosResult, npmResult) => {
  const text = renderStableAnnouncement({ ...release, cosResult, npmResult })

  expect(text.split("\n")).toEqual([
    "cz-cli v2.0.11 稳定版发布状态",
    "COS: 本版本发布未成功，暂不可用",
    npmResult === "success" ? "npm: 本版本可用" : "npm: 本版本发布未成功，暂不可用",
    details,
  ])
})

test("Stable Feishu step passes the direct publication results to the renderer", async () => {
  const workflow = Bun.YAML.parse(
    await Bun.file(new URL("../../../.github/workflows/release-cos.yml", import.meta.url)).text(),
  ) as { jobs: Record<string, { needs: string[]; if: string; steps: { name?: string; env?: object; run?: string }[] }> }
  const finalize = workflow.jobs["finalize-release"]
  const notify = finalize.steps.find((step) => step.name === "Notify Feishu group")

  expect(finalize.needs).toEqual(["resolve-release", "build", "publish-npm", "publish-cos"])
  expect(finalize.if).toContain("needs.resolve-release.outputs.is_stable == 'true'")
  expect(finalize.steps[0]?.name).toBe("Mark release as latest (non-draft)")
  expect(notify?.env).toMatchObject({
    COS_RESULT: "${{ needs.publish-cos.result }}",
    NPM_RESULT: "${{ needs.publish-npm.result }}",
    VERSION: "${{ needs.resolve-release.outputs.tag }}",
    REPO: "${{ github.repository }}",
  })
  expect(notify?.run).toContain('TEXT=$(node scripts/stable-announcement.mjs <<< "$NOTES")')
  expect(notify?.run).toContain('--arg text "$TEXT"')
})
