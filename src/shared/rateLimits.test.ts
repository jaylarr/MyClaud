import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRateLimitReset } from './rateLimits.ts'

test('parseRateLimitReset handles structured Claude rejected events and retry durations', () => {
  const now = 1_000_000_000_000

  const rejected = parseRateLimitReset(
    '',
    { status: 'rejected', resetsAt: Math.floor((now + 120_000) / 1000) },
    now
  )
  assert.equal(rejected.isRateLimit, true)
  assert.equal(rejected.resetAt, now + 120_000)

  const secMsg = parseRateLimitReset('HTTP 429: rate limit hit, retry-after: 45s', undefined, now)
  assert.equal(secMsg.isRateLimit, true)
  assert.equal(secMsg.resetAt, now + 45_000)

  const minMsg = parseRateLimitReset('Quota exceeded. Please try again in 3 minutes.', undefined, now)
  assert.equal(minMsg.isRateLimit, true)
  assert.equal(minMsg.resetAt, now + 180_000)

  const isoTarget = new Date(now + 300_000).toISOString()
  const isoMsg = parseRateLimitReset(`Too many requests, resets at ${isoTarget}`, undefined, now)
  assert.equal(isoMsg.isRateLimit, true)
  assert.equal(isoMsg.resetAt, now + 300_000)

  const nonRate = parseRateLimitReset('SyntaxError: unexpected token', undefined, now)
  assert.equal(nonRate.isRateLimit, false)
  assert.equal(nonRate.resetAt, null)
})
