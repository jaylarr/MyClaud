import test from 'node:test'
import assert from 'node:assert/strict'
import type { ProviderAccountRecord } from './accounts.ts'
import { resolveExecutionTarget } from './routing.ts'

function acct(overrides: Partial<ProviderAccountRecord> = {}): ProviderAccountRecord {
  return {
    id: 'acc-1',
    provider: 'codex',
    label: 'Codex Sub 1',
    connectionMethod: 'codex_oauth',
    billingKind: 'subscription',
    status: 'signed_in',
    maxConcurrency: 2,
    isolatedDir: 'accounts/codex/acc-1',
    hasCredential: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

test('resolveExecutionTarget rotates round-robin across healthy pool accounts and skips rate-limited ones', () => {
  const s1 = acct({ id: 's1', label: 'Sub 1' })
  const s2 = acct({ id: 's2', label: 'Sub 2', rateLimit: { resetAt: 5000 } })
  const s3 = acct({ id: 's3', label: 'Sub 3' })
  const cursors = new Map<string, number>()

  const first = resolveExecutionTarget(
    {
      provider: 'codex',
      accountMode: 'pool',
      accountPoolIds: ['s1', 's2', 's3'],
      allowPaidApiFallback: false
    },
    [s1, s2, s3],
    { now: 1000, cursorMap: cursors }
  )
  assert.equal(first.ok, true)
  if (first.ok) assert.equal(first.account.id, 's1')

  const second = resolveExecutionTarget(
    {
      provider: 'codex',
      accountMode: 'pool',
      accountPoolIds: ['s1', 's2', 's3'],
      allowPaidApiFallback: false
    },
    [s1, s2, s3],
    { now: 1000, cursorMap: cursors }
  )
  assert.equal(second.ok, true)
  if (second.ok) assert.equal(second.account.id, 's3')

  // Once cooldown passes, s2 rejoins pool.
  const third = resolveExecutionTarget(
    {
      provider: 'codex',
      accountMode: 'pool',
      accountPoolIds: ['s1', 's2', 's3'],
      allowPaidApiFallback: false
    },
    [s1, s2, s3],
    { now: 6000, cursorMap: new Map() }
  )
  assert.equal(third.ok, true)
  if (third.ok) assert.equal(third.account.id, 's1')
})

test('resolveExecutionTarget blocks fallback to paid API key unless allowPaidApiFallback is true', () => {
  const subExpired = acct({ id: 'sub', status: 'expired' })
  const apiKey = acct({
    id: 'api',
    label: 'OpenAI API',
    connectionMethod: 'api_key',
    billingKind: 'api_key',
    status: 'signed_in'
  })

  const denied = resolveExecutionTarget(
    {
      provider: 'codex',
      accountMode: 'specific',
      accountId: 'sub',
      allowPaidApiFallback: false,
      fallbackAccountId: 'api'
    },
    [subExpired, apiKey]
  )
  assert.equal(denied.ok, false)

  const allowed = resolveExecutionTarget(
    {
      provider: 'codex',
      accountMode: 'specific',
      accountId: 'sub',
      allowPaidApiFallback: true,
      fallbackAccountId: 'api',
      fallbackModelId: 'codex:gpt-5.4'
    },
    [subExpired, apiKey]
  )
  assert.equal(allowed.ok, true)
  if (allowed.ok) {
    assert.equal(allowed.account.id, 'api')
    assert.equal(allowed.usedFallback, true)
    assert.equal(allowed.billingCrossedToApi, true)
    assert.equal(allowed.modelId, 'codex:gpt-5.4')
  }
})
