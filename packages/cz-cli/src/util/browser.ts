// Keep this helper dependency-free for the pre-bundled TUI gateway prompt.
export function browserOpenCommandForPlatform(platform: NodeJS.Platform, url: string) {
  const isWindows = platform === "win32"
  return {
    // cmd.exe treats ampersands in URL queries as command separators.
    command: platform === "darwin" ? "open" : isWindows ? "rundll32.exe" : "xdg-open",
    args: isWindows ? ["url.dll,FileProtocolHandler", url] : [url],
    options: { shell: false },
  }
}
