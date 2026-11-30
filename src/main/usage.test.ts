import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJsonFile } from './jsonFile.ts'
import {
  createAccountUsageStore,
  shouldUpdateLegacyUsage,
  type StoredUsageByAccount
} from './usageStore.ts'

test('createAccountUsageStore tracks independent rate limits per accountId and persists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-usage-'))
  try {
    const file = join(dir, 'usage-by-account.json')
    const store = createAccountUsageStore(file)
    await store.load()

    const changed1 = store.recordRateLimit(
      'acc-1',
      {
        rateLimitType: 'five_hour',
        utilization: 0.42,
        resetsAt: 2_000,
        status: 'allowed'
      },
      1_000_000
    )
    const changed2 = store.recordRateLimit(
      'acc-2',
      {
        rateLimitType: 'five_hour',
        utilization: 0.91,
        resetsAt: 2_500,
        status: 'allowed_warning'
      },
      1_000_000
    )
    assert.equal(changed1, true)
    assert.equal(changed2, true)

    await store.flush()

    const reloaded = createAccountUsageStore(file)
    await reloaded.load()
    assert.equal(reloaded.getUsage('acc-1').five_hour?.percent, 42)
    assert.equal(reloaded.getUsage('acc-2').five_hour?.percent, 91)
    assert.equal(reloaded.getUsage('missing').five_hour, null)

    await reloaded.dropAccount('acc-1')
    assert.equal(reloaded.getUsage('acc-1').five_hour, null)
    assert.equal(reloaded.getUsage('acc-2').five_hour?.percent, 91)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createAccountUsageStore surfaces disk write errors via flush and recovers on retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-usage-err-'))
  try {
    const file = join(dir, 'usage-by-account.json')
    let shouldFail = true
    const reportedErrors: Error[] = []

    const store = createAccountUsageStore(file, {
      onWriteError: (err) => reportedErrors.push(err),
      writeFileFn: async (target: string, data: StoredUsageByAccount) => {
        if (shouldFail) {
          throw new Error('ENOSPC: no space left on device')
        }
        await writeJsonFile(target, data)
      }
    })
    await store.load()

    const changed = store.recordRateLimit(
      'acc-1',
      {
        rateLimitType: 'five_hour',
        utilization: 0.55,
        resetsAt: 3_000,
        status: 'allowed'
      },
      2_000_000
    )
    assert.equal(changed, true)

    await assert.rejects(() => store.flush(), /ENOSPC: no space left on device/)
    assert.equal(reportedErrors.length, 1)
    assert.match(store.getLastWriteError()?.message ?? '', /ENOSPC/)

    // Retry succeeds after disk space is freed
    shouldFail = false
    store.recordRateLimit(
      'acc-1',
      {
        rateLimitType: 'seven_day',
        utilization: 0.12,
        resetsAt: 9_000,
        status: 'allowed'
      },
      2_000_100
    )
    await store.flush()
    assert.equal(store.getLastWriteError(), null)

    const reloaded = createAccountUsageStore(file)
    await reloaded.load()
    assert.equal(reloaded.getUsage('acc-1').five_hour?.percent, 55)
    assert.equal(reloaded.getUsage('acc-1').seven_day?.percent, 12)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createAccountUsageStore persists all accounts reliably across 50 concurrent iterations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-usage-stress-'))
  try {
    for (let iter = 0; iter < 50; iter += 1) {
      const file = join(dir, `usage-${iter}.json`)
      const store = createAccountUsageStore(file)
      const loadPromise = store.load()

      const accountIds = ['acc-a', 'acc-b', 'acc-c', 'acc-d']
      for (let i = 0; i < accountIds.length; i += 1) {
        const id = accountIds[i]!
        const pct = ((iter + i * 17) % 90) + 5
        store.recordRateLimit(
          id,
          {
            rateLimitType: 'five_hour',
            utilization: pct / 100,
            resetsAt: 5_000 + iter + i,
            status: pct >= 80 ? 'allowed_warning' : 'allowed'
          },
          3_000_000 + iter
        )
      }

      await loadPromise
      await store.flush()

      const reloaded = createAccountUsageStore(file)
      await reloaded.load()
      for (let i = 0; i < accountIds.length; i += 1) {
        const id = accountIds[i]!
        const expectedPct = ((iter + i * 17) % 90) + 5
        assert.equal(
          reloaded.getUsage(id).five_hour?.percent,
          expectedPct,
          `Iteration ${iter} missing or stale usage for ${id}`
        )
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shouldUpdateLegacyUsage isolates non-default accounts from single-account legacy usage', () => {
  assert.equal(shouldUpdateLegacyUsage(undefined, 'claude-default'), true)
  assert.equal(shouldUpdateLegacyUsage(null, 'claude-default'), true)
  assert.equal(shouldUpdateLegacyUsage('', 'claude-default'), true)
  assert.equal(shouldUpdateLegacyUsage('claude-default', 'claude-default'), true)
  assert.equal(shouldUpdateLegacyUsage('claude-secondary', 'claude-default'), false)
  assert.equal(shouldUpdateLegacyUsage('claude-secondary', null), false)
})
