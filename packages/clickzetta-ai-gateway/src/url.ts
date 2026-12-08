export function normalizeClickzettaGatewayUrl(url: string) {
  // A scan from the end in place of /\/+$/, which backtracks polynomially on a
  // long run of slashes that is not at the end (CodeQL js/polynomial-redos).
  let end = url.length
  while (end > 0 && url[end - 1] === "/") end--
  const trimmed = url.slice(0, end)
  if (/\/gateway\/v\d+$/.test(trimmed)) return trimmed
  if (/\/gateway$/.test(trimmed)) return `${trimmed}/v1`

  const version = trimmed.match(/\/v(\d+)$/)
  if (version) return `${trimmed.slice(0, -version[0].length)}/gateway/v${version[1]}`
  return `${trimmed}/gateway/v1`
}

/**
 * The gateway's Gemini base. Gemini requests are routed by the `/v1beta/models/`
 * prefix (llm-gateway GeminiModelPath), not under the `/vN` base the other
 * protocols share, so the version segment is replaced.
 */
export function clickzettaGeminiUrl(url: string) {
  return normalizeClickzettaGatewayUrl(url).replace(/\/v\d+$/, "/v1beta")
}
