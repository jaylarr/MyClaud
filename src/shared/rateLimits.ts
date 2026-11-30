export interface ParsedRateLimit {
  isRateLimit: boolean
  resetAt: number | null
  reason?: string
}

const DEFAULT_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000

export function parseRateLimitReset(
  message: string,
  rateLimitInfo?: unknown,
  now: number = Date.now()
): ParsedRateLimit {
  // 1. Structured event from Claude SDK rate_limit_event
  if (rateLimitInfo && typeof rateLimitInfo === 'object' && !Array.isArray(rateLimitInfo)) {
    const info = rateLimitInfo as Record<string, unknown>
    const status = info['status']
    const rawReset = info['resetsAt']
    let resetAt: number | null = null
    if (typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0) {
      resetAt = rawReset < 1e11 ? Math.round(rawReset * 1000) : Math.round(rawReset)
    }
    if (status === 'rejected') {
      return {
        isRateLimit: true,
        resetAt: resetAt && resetAt > now ? resetAt : now + DEFAULT_COOLDOWN_MS,
        reason: 'Provider reported rate_limit_event status=rejected'
      }
    }
  }

  const text = message.trim()
  if (!text) return { isRateLimit: false, resetAt: null }

  const looksLikeRateLimit =
    /\b429\b|rate.?limit|too many requests|quota exceeded|resource_exhausted|try again in\b|retry.?after/i.test(
      text
    )
  if (!looksLikeRateLimit) return { isRateLimit: false, resetAt: null }

  // Parse "retry after 45s", "try again in 120 seconds", "in 5 minutes", "in 2m30s"
  const secMatch = /(?:retry[- ]?after|try again in|wait)\s*:?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/i.exec(
    text
  )
  if (secMatch) {
    const ms = Math.min(MAX_COOLDOWN_MS, Math.max(1000, Math.ceil(Number(secMatch[1]) * 1000)))
    return { isRateLimit: true, resetAt: now + ms, reason: text.slice(0, 200) }
  }

  const minMatch = /(?:retry[- ]?after|try again in|wait)\s*:?\s*(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/i.exec(
    text
  )
  if (minMatch) {
    const ms = Math.min(MAX_COOLDOWN_MS, Math.max(1000, Math.ceil(Number(minMatch[1]) * 60_000)))
    return { isRateLimit: true, resetAt: now + ms, reason: text.slice(0, 200) }
  }

  // Parse ISO timestamp e.g. resets at 2026-11-25T18:00:00Z
  const isoMatch = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(
    text
  )
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]!)
    if (Number.isFinite(parsed) && parsed > now) {
      return {
        isRateLimit: true,
        resetAt: Math.min(now + MAX_COOLDOWN_MS, parsed),
        reason: text.slice(0, 200)
      }
    }
  }

  return {
    isRateLimit: true,
    resetAt: now + DEFAULT_COOLDOWN_MS,
    reason: text.slice(0, 200)
  }
}
