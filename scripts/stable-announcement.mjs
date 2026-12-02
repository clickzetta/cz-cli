import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export function renderStableAnnouncement({ version, repo, cosResult, npmResult, notes }) {
  const cosAvailable = cosResult === "success"
  const npmAvailable = npmResult === "success"
  const bothAvailable = cosAvailable && npmAvailable

  return [
    bothAvailable ? `cz-cli ${version} 已发布 🚀` : `cz-cli ${version} 稳定版发布状态`,
    cosAvailable ? "COS: 本版本可用" : "COS: 本版本发布未成功，暂不可用",
    npmAvailable ? "npm: 本版本可用" : "npm: 本版本发布未成功，暂不可用",
    cosAvailable && "安装/更新: curl -fsSL https://cz-cli.ai/install.sh | sh",
    bothAvailable && notes.trim(),
    `详情: https://github.com/${repo}/releases/tag/${version}`,
  ]
    .filter(Boolean)
    .join("\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(
    renderStableAnnouncement({
      version: process.env.VERSION,
      repo: process.env.REPO,
      cosResult: process.env.COS_RESULT,
      npmResult: process.env.NPM_RESULT,
      notes: readFileSync(0, "utf8"),
    }),
  )
}
