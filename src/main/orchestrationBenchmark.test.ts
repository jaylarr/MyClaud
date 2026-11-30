import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import {
  createCanonicalBenchmarkScenarios,
  runMatchedBenchmarkSuite,
  runOrchestrationBenchmark,
  type BenchmarkTrialOrder
} from './orchestrationBenchmark.ts'

function acct(
  id: string,
  provider: ProviderAccountRecord['provider'],
  connectionMethod: ProviderAccountRecord['connectionMethod'] = provider === 'claude'
    ? 'claude_oauth'
    : provider === 'codex'
      ? 'codex_oauth'
      : 'gemini_oauth',
  maxConcurrency = 4
): ProviderAccountRecord {
  return {
    id,
    provider,
    label: id,
    connectionMethod,
    billingKind: 'subscription',
    status: 'signed_in',
    maxConcurrency,
    isolatedDir: `accounts/${provider}/${id}`,
    hasCredential: true,
    createdAt: 1,
    updatedAt: 1
  }
}

function createFakeClock(
  startWall = 1_000_000,
  startMono = 100
): { now: () => number; nowMono: () => number; advance: (ms: number) => void } {
  let wall = startWall
  let mono = startMono
  return {
    now: () => wall,
    nowMono: () => mono,
    advance(ms: number) {
      wall += ms
      mono += ms
    }
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function applyCanonicalSolutionFiles(cwd: string, scope: string): Promise<void> {
  if (scope === 'all' || scope === 'edit-math') {
    await writeFile(
      join(cwd, 'src', 'math.ts'),
      [
        'export function add(a: number, b: number): number {',
        '  return a + b',
        '}',
        'export function clamp(value: number, min: number, max: number): number {',
        '  return Math.min(max, Math.max(min, value))',
        '}',
        ''
      ].join('\n')
    )
  }
  if (scope === 'all' || scope === 'edit-format') {
    await writeFile(
      join(cwd, 'src', 'format.ts'),
      [
        'export function formatTitle(label: string): string {',
        '  return label.trim()',
        '}',
        'export function formatPercent(ratio: number, decimals = 0): string {',
        '  return `${(ratio * 100).toFixed(decimals)}%`',
        '}',
        ''
      ].join('\n')
    )
  }
  if (scope === 'all' || scope === 'edit-inventory') {
    await writeFile(
      join(cwd, 'src', 'inventory.ts'),
      [
        'export function getStock(stock: Record<string, number>, sku: string): number {',
        '  return stock[sku] ?? 0',
        '}',
        'export function reserveStock(stock: Record<string, number>, sku: string, qty: number): { ok: boolean; remaining: number } {',
        '  const current = stock[sku] ?? 0',
        '  if (qty <= 0 || current < qty) return { ok: false, remaining: current }',
        '  return { ok: true, remaining: current - qty }',
        '}',
        ''
      ].join('\n')
    )
  }
  if (scope === 'all' || scope === 'edit-pricing') {
    await writeFile(
      join(cwd, 'src', 'pricing.ts'),
      [
        'export function computeSubtotal(items: Array<{ unitCents: number; qty: number }>): number {',
        '  return items.reduce((sum, item) => sum + item.unitCents * item.qty, 0)',
        '}',
        'export function applyDiscount(cents: number, percent: number): number {',
        '  return Math.round(cents * (1 - percent / 100))',
        '}',
        ''
      ].join('\n')
    )
  }
  if (scope === 'all' || scope === 'edit-shipping') {
    await writeFile(
      join(cwd, 'src', 'shipping.ts'),
      [
        'export function baseShippingCents(weightKg: number): number {',
        '  return weightKg <= 0 ? 0 : 500 + Math.ceil(weightKg) * 100',
        '}',
        'export function estimateShippingCents(weightKg: number, express: boolean): number {',
        '  const base = baseShippingCents(weightKg)',
        '  return express ? base * 2 : base',
        '}',
        ''
      ].join('\n')
    )
  }
  if (scope === 'all' || scope === 'edit-summary') {
    await writeFile(
      join(cwd, 'src', 'summary.ts'),
      [
        'export function formatOrderId(id: string): string {',
        '  return id.trim().toUpperCase()',
        '}',
        'export function formatReceiptLine(sku: string, qty: number, totalCents: number): string {',
        '  return `${sku} x${qty} = $${(totalCents / 100).toFixed(2)}`',
        '}',
        ''
      ].join('\n')
    )
  }
}

function buildCanonicalAuditOutput(taskId: string): string {
  if (taskId === 'audit-currency') {
    return JSON.stringify({
      status: 'completed',
      summary: 'Found zero-formatting bug in src/currency.ts',
      changedFiles: [],
      verificationEvidence: [],
      blockers: [],
      handoffNotes: 'Line 2 returns empty string when amount is 0',
      auditEvidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: [
          {
            path: 'src/currency.ts',
            observation: 'formatCurrency(0) returns empty string due to falsy !amount check',
            evidenceRef: 'L2'
          }
        ]
      }
    })
  }
  if (taskId === 'audit-auth') {
    return JSON.stringify({
      status: 'completed',
      summary: 'Found empty token bypass in src/auth.ts',
      changedFiles: [],
      verificationEvidence: [],
      blockers: [],
      handoffNotes: 'Empty string returns true on line 2',
      auditEvidence: {
        inspectedPaths: ['src/auth.ts'],
        findings: [
          {
            path: 'src/auth.ts',
            observation: 'verifyToken accepts empty string tokens',
            evidenceRef: 'L2'
          }
        ]
      }
    })
  }
  if (taskId === 'audit-ledger') {
    return JSON.stringify({
      status: 'completed',
      summary: 'Found dropped negative entries in src/ledger.ts',
      changedFiles: [],
      verificationEvidence: [],
      blockers: [],
      handoffNotes: 'Positive filter drops negative adjustments on line 2',
      auditEvidence: {
        inspectedPaths: ['src/ledger.ts'],
        findings: [
          {
            path: 'src/ledger.ts',
            observation: 'sumEntries filters out negative adjustments (a > 0)',
            evidenceRef: 'L2'
          }
        ]
      }
    })
  }
  return JSON.stringify({
    status: 'completed',
    summary: 'Consolidated findings from audit-auth and audit-ledger',
    changedFiles: [],
    verificationEvidence: [],
    blockers: [],
    handoffNotes: 'Both auth empty-token bypass and ledger negative-drop defects verified',
    auditEvidence: {
      inspectedPaths: ['src/auth.ts', 'src/ledger.ts'],
      predecessorRefs: ['audit-auth', 'audit-ledger'],
      basis: 'Consolidated verified upstream findings from audit-auth and audit-ledger.',
      findings: [
        {
          path: 'src/auth.ts',
          observation: 'Empty token accepted',
          evidenceRef: 'L2'
        },
        {
          path: 'src/ledger.ts',
          observation: 'Negative amounts ignored',
          evidenceRef: 'L2'
        }
      ]
    }
  })
}

test('S8 deterministic_scheduling: all 4 canonical scenarios pass on clean Git repos with fake clock and full phase timings', async () => {
  const scenarios = createCanonicalBenchmarkScenarios({
    provider: 'codex',
    accountId: 'codex-1',
    modelId: 'gpt-5-codex',
    effort: 'medium'
  })
  assert.deepEqual(
    scenarios.map((s) => s.id),
    [
      'tiny-two-module-feature',
      'larger-disjoint-feature',
      'readonly-audit',
      'dependent-synthesis'
    ]
  )

  const clock = createFakeClock()
  const report = await runMatchedBenchmarkSuite(scenarios, {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 1,
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 4)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent(req) {
      clock.advance(80)
      if (req.scenarioId === 'tiny-two-module-feature' || req.scenarioId === 'larger-disjoint-feature') {
        await applyCanonicalSolutionFiles(req.cwd, 'all')
        return { ok: true, inputTokens: 1000, cachedInputTokens: 200, outputTokens: 250, costUsd: 0.04 }
      }
      if (req.scenarioId === 'readonly-audit') {
        return {
          ok: true,
          outputText: buildCanonicalAuditOutput('audit-currency'),
          inputTokens: 600,
          cachedInputTokens: 100,
          outputTokens: 120,
          costUsd: 0.02
        }
      }
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput('synthesize-report'),
        inputTokens: 900,
        cachedInputTokens: 150,
        outputTokens: 200,
        costUsd: 0.03
      }
    },
    async runWorker(req) {
      req.onActivity?.({ type: 'thinking_start' })
      clock.advance(5)
      req.onActivity?.({ type: 'responding' })
      clock.advance(10)

      if (req.task.role === 'research_readonly') {
        return {
          ok: true,
          outputText: buildCanonicalAuditOutput(req.task.id),
          usage: { inputTokens: 350, cachedInputTokens: 50, outputTokens: 80, costUsd: 0.01 }
        }
      }
      await applyCanonicalSolutionFiles(req.cwd, req.task.id)
      return {
        ok: true,
        outputText: JSON.stringify({
          status: 'completed',
          summary: `Completed ${req.task.id}`,
          changedFiles: req.task.ownedPaths,
          verificationEvidence: ['node test/baseline.test.mjs'],
          blockers: [],
          handoffNotes: 'ok'
        }),
        usage: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 90, costUsd: 0.015 }
      }
    }
  })

  assert.equal(report.executionMode, 'deterministic_scheduling')
  assert.equal(report.scenarios.length, 4)
  assert.equal(report.overallSingleAgent.acceptedTrials, 4)
  assert.equal(report.overallOrchestrated.acceptedTrials, 4)
  assert.equal(report.overallOrchestrated.falseCompletions, 0)
  // Cannot claim parallel performance with < 5 trials per scenario
  assert.equal(report.parallelPerformanceClaimEligible, false)

  for (const sc of report.scenarios) {
    assert.equal(sc.singleAgent.acceptedTrials, 1, `${sc.scenarioId} single accepted`)
    assert.equal(sc.orchestrated.acceptedTrials, 1, `${sc.scenarioId} orch accepted`)
    const trial = sc.trials[0]!
    assert.equal(trial.baselineHead.length, 40)
    assert.equal(trial.singleAgent.metadata.baselineHead, trial.orchestrated.metadata.baselineHead)
    assert.equal(trial.orchestrated.metadata.modelId, 'gpt-5-codex')
    assert.equal(trial.orchestrated.metadata.effort, 'medium')
    assert.equal(trial.orchestrated.metadata.accountId, 'codex-1')

    const firstAttempt = trial.orchestrated.attempts[0]!
    assert.equal(typeof firstAttempt.timestamps.queuedAt, 'number')
    assert.equal(typeof firstAttempt.timestamps.leaseGrantedAt, 'number')
    assert.equal(typeof firstAttempt.timestamps.spawnedAt, 'number')
    assert.equal(typeof firstAttempt.timestamps.firstActivityAt, 'number')
    assert.equal(typeof firstAttempt.timestamps.firstUsefulOutputAt, 'number')
    assert.equal(typeof firstAttempt.timestamps.completedAt, 'number')
    assert.equal(typeof firstAttempt.timestamps.verifiedAt, 'number')
    if (sc.scenarioId === 'tiny-two-module-feature' || sc.scenarioId === 'larger-disjoint-feature') {
      assert.equal(typeof firstAttempt.timestamps.promotedAt, 'number')
    }
  }
})

test('S8 deterministic_scheduling: alternates AB/BA trial order and enforces agy_keyring serialization via deferred promises', async () => {
  const scenarios = createCanonicalBenchmarkScenarios().filter((s) => s.id === 'dependent-synthesis')
  const clock = createFakeClock()
  const executionSequence: Array<{ trial: number; arm: 'single_agent' | 'orchestrated' }> = []
  const keyringEvents: string[] = []

  const suitePromise = runMatchedBenchmarkSuite(scenarios, {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 4,
    modelId: 'claude-sonnet-4',
    effort: 'high',
    accountId: 'agy-1',
    provider: 'claude',
    accounts: [acct('agy-1', 'claude', 'agy_keyring', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    cacheStateForRun: ({ trialIndex }) => (trialIndex === 0 ? 'cold' : 'warm'),
    async runSingleAgent(req) {
      executionSequence.push({ trial: req.trialIndex, arm: 'single_agent' })
      clock.advance(40)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput('synthesize-report'),
        inputTokens: 800,
        cachedInputTokens: req.trialIndex === 0 ? 0 : 300,
        outputTokens: 150
      }
    },
    async runWorker(req) {
      const trialMatch = /-t(\d+):/.exec(req.runId)
      const trialIdx = trialMatch ? Number(trialMatch[1]) : -1
      if (!executionSequence.some((e) => e.trial === trialIdx && e.arm === 'orchestrated')) {
        executionSequence.push({ trial: trialIdx, arm: 'orchestrated' })
      }
      keyringEvents.push(`start:${trialIdx}:${req.task.id}@${clock.nowMono()}`)
      const gate = createDeferred<void>()
      // Resolve on microtask after advancing virtual clock so keyring serialization order is deterministic
      queueMicrotask(() => {
        clock.advance(25)
        gate.resolve()
      })
      await gate.promise
      keyringEvents.push(`end:${trialIdx}:${req.task.id}@${clock.nowMono()}`)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput(req.task.id),
        usage: { inputTokens: 450, cachedInputTokens: trialIdx === 0 ? 0 : 150, outputTokens: 100 }
      }
    }
  })

  const report = await suitePromise
  const sc = report.scenarios[0]!
  const orders: BenchmarkTrialOrder[] = sc.trials.map((t) => t.order)
  assert.deepEqual(orders, ['single_first', 'orchestrated_first', 'single_first', 'orchestrated_first'])
  assert.deepEqual(executionSequence, [
    { trial: 0, arm: 'single_agent' },
    { trial: 0, arm: 'orchestrated' },
    { trial: 1, arm: 'orchestrated' },
    { trial: 1, arm: 'single_agent' },
    { trial: 2, arm: 'single_agent' },
    { trial: 2, arm: 'orchestrated' },
    { trial: 3, arm: 'orchestrated' },
    { trial: 3, arm: 'single_agent' }
  ])
  assert.equal(sc.trials[0]!.orchestrated.metadata.cacheState, 'cold')
  assert.equal(sc.trials[1]!.orchestrated.metadata.cacheState, 'warm')

  // Keyring strictly serialized Wave 1 workers in every trial (start -> end -> start -> end)
  assert.equal(sc.trials[0]!.orchestrated.phaseDurations.serializedByKeyringAttempts >= 1, true)
  assert.equal(sc.trials[0]!.orchestrated.phaseDurations.maxQueueWaitMs, 25)
  assert.match(keyringEvents[1]!, /^end:0:/)
  assert.match(keyringEvents[2]!, /^start:0:/)
})

test('S8 deterministic_scheduling: failed trials & retries contribute to tokensPerAcceptedResult and cachedInputTokens is never double-counted', async () => {
  const [tiny] = createCanonicalBenchmarkScenarios()
  const clock = createFakeClock()

  let workerCallsTrial0 = 0
  const report = await runMatchedBenchmarkSuite([tiny!], {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 2,
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent(req) {
      clock.advance(50)
      if (req.trialIndex === 1) {
        // Failed single-agent trial still contributes tokens!
        return { ok: false, error: 'compile error', inputTokens: 700, cachedInputTokens: 200, outputTokens: 100 }
      }
      await applyCanonicalSolutionFiles(req.cwd, 'all')
      return { ok: true, inputTokens: 1000, cachedInputTokens: 300, outputTokens: 200 }
    },
    async runWorker(req) {
      clock.advance(20)
      const isTrial1 = req.runId.includes('-t1:')
      if (isTrial1) {
        // Non-retryable quota failure in trial 1
        return {
          ok: false,
          outputText: '',
          error: '429 quota exceeded',
          errorCode: 'quota',
          isRateLimit: true,
          usage: { inputTokens: 300, cachedInputTokens: 50, outputTokens: 40, costUsd: 0.01 }
        }
      }
      if (req.task.id === 'edit-math') {
        workerCallsTrial0 += 1
        if (workerCallsTrial0 === 1) {
          return {
            ok: false,
            outputText: '',
            error: 'transient failure',
            errorCode: 'tool_error',
            usage: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 80, costUsd: 0.02 }
          }
        }
      }
      await applyCanonicalSolutionFiles(req.cwd, req.task.id)
      return {
        ok: true,
        outputText: JSON.stringify({
          status: 'completed',
          summary: 'fixed',
          changedFiles: req.task.ownedPaths,
          verificationEvidence: [],
          blockers: [],
          handoffNotes: ''
        }),
        usage:
          req.task.id === 'edit-math'
            ? { inputTokens: 600, cachedInputTokens: 200, outputTokens: 120, costUsd: 0.03 }
            : { inputTokens: 500, cachedInputTokens: 150, outputTokens: 100, costUsd: 0.025 }
      }
    }
  })

  const sc = report.scenarios[0]!
  assert.equal(sc.singleAgent.attemptedTrials, 2)
  assert.equal(sc.singleAgent.acceptedTrials, 1)
  assert.equal(sc.singleAgent.totalInputTokensAllTrials, 1700)
  assert.equal(sc.singleAgent.totalCachedInputTokensAllTrials, 500)
  assert.equal(sc.singleAgent.totalOutputTokensAllTrials, 300)
  assert.equal(sc.singleAgent.totalTokensAllTrials, 2000)
  assert.equal(sc.singleAgent.tokensPerAcceptedResult, 2000)

  // Orchestrated trial 0: edit-math attempt 1 (400+80) + attempt 2 (600+120) + edit-format (500+100) = 1500 in, 300 out
  // Orchestrated trial 1: both tasks hit quota (300+40 each = 600 in, 80 out) -> total 2100 in, 380 out = 2480
  assert.equal(sc.orchestrated.attemptedTrials, 2)
  assert.equal(sc.orchestrated.acceptedTrials, 1)
  assert.equal(sc.orchestrated.acceptanceRate, 0.5)
  assert.equal(sc.orchestrated.totalRetries, 1)
  assert.equal(sc.orchestrated.totalQuotaEvents, 2)
  assert.equal(sc.orchestrated.totalInputTokensAllTrials, 2100)
  assert.equal(sc.orchestrated.totalCachedInputTokensAllTrials, 550)
  assert.equal(sc.orchestrated.totalOutputTokensAllTrials, 380)
  assert.equal(sc.orchestrated.totalTokensAllTrials, 2480)
  assert.equal(sc.orchestrated.tokensPerAcceptedResult, 2480)

  // Verify null tokensPerAcceptedResult when acceptedTrials === 0
  const zeroAcceptedReport = await runMatchedBenchmarkSuite([tiny!], {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 1,
    accounts: [acct('codex-1', 'codex')],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent() {
      return { ok: false, inputTokens: 100, outputTokens: 20 }
    },
    async runWorker() {
      return {
        ok: false,
        outputText: '',
        error: 'quota',
        errorCode: 'quota',
        usage: { inputTokens: 150, outputTokens: 30 }
      }
    }
  })
  assert.equal(zeroAcceptedReport.overallSingleAgent.tokensPerAcceptedResult, null)
  assert.equal(zeroAcceptedReport.overallOrchestrated.tokensPerAcceptedResult, null)
  assert.equal(zeroAcceptedReport.overallTokenTradeoffRatio, null)
})

test('S8 deterministic_scheduling: runPlanner captures planner duration and tokens alongside worker execution', async () => {
  const [tiny] = createCanonicalBenchmarkScenarios()
  const clock = createFakeClock()

  const report = await runMatchedBenchmarkSuite([tiny!], {
    mode: 'deterministic_scheduling',
    planMode: 'planner',
    trialsPerScenario: 1,
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runPlanner() {
      clock.advance(30)
      return {
        text: JSON.stringify(tiny!.plan),
        resolvedModel: 'gpt-5-planner',
        usage: { inputTokens: 250, cachedInputTokens: 50, outputTokens: 75, costUsd: 0.01 }
      }
    },
    async runSingleAgent(req) {
      clock.advance(60)
      await applyCanonicalSolutionFiles(req.cwd, 'all')
      return { ok: true, inputTokens: 900, outputTokens: 200 }
    },
    async runWorker(req) {
      clock.advance(15)
      await applyCanonicalSolutionFiles(req.cwd, req.task.id)
      return {
        ok: true,
        outputText: JSON.stringify({
          status: 'completed',
          summary: 'done',
          changedFiles: req.task.ownedPaths,
          verificationEvidence: [],
          blockers: [],
          handoffNotes: ''
        }),
        usage: { inputTokens: 300, cachedInputTokens: 40, outputTokens: 60, costUsd: 0.01 }
      }
    }
  })

  const trial = report.scenarios[0]!.trials[0]!.orchestrated
  assert.equal(trial.accepted, true)
  assert.equal(trial.phaseDurations.plannerMs, 30)
  assert.deepEqual(trial.plannerTokens, {
    inputTokens: 250,
    cachedInputTokens: 50,
    outputTokens: 75,
    totalTokens: 325,
    costUsd: 0.01
  })
  // Total = planner (250 + 75) + 2 workers (600 + 120) = 850 input, 195 output = 1045
  assert.equal(trial.tokens.inputTokens, 850)
  assert.equal(trial.tokens.cachedInputTokens, 130)
  assert.equal(trial.tokens.outputTokens, 195)
  assert.equal(trial.tokens.totalTokens, 1045)
  assert.equal(trial.metadata.modelId, 'gpt-5-planner')
})

test('S8 deterministic_scheduling: parallelPerformanceClaimEligible requires >= 5 accepted trials, equal/better acceptance, and faster median wall time', async () => {
  const scenarios = createCanonicalBenchmarkScenarios().filter((s) => s.id === 'dependent-synthesis')
  const clock = createFakeClock()

  // Drive parallel Wave 1 workers deterministically via deferred promises so both overlap at 45ms + 15ms synthesis = 60ms vs 90ms single-agent
  let activeWave1Barriers: Array<() => void> = []
  const run5Report = await runMatchedBenchmarkSuite(scenarios, {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 5,
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent() {
      clock.advance(90)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput('synthesize-report'),
        inputTokens: 1000,
        outputTokens: 200
      }
    },
    async runWorker(req) {
      if (req.task.id === 'audit-auth' || req.task.id === 'audit-ledger') {
        const gate = createDeferred<void>()
        activeWave1Barriers.push(() => gate.resolve())
        if (activeWave1Barriers.length === 2) {
          const toRelease = activeWave1Barriers
          activeWave1Barriers = []
          clock.advance(45)
          for (const fn of toRelease) fn()
        }
        await gate.promise
      } else {
        clock.advance(15)
      }
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput(req.task.id),
        usage: { inputTokens: 450, outputTokens: 110 }
      }
    }
  })

  const sc5 = run5Report.scenarios[0]!
  assert.equal(sc5.singleAgent.acceptedTrials, 5)
  assert.equal(sc5.orchestrated.acceptedTrials, 5)
  assert.equal(sc5.singleAgent.medianWallTimeMs, 90)
  assert.equal(sc5.orchestrated.medianWallTimeMs, 60)
  assert.equal(sc5.speedupRatio, 1.5)
  assert.equal(sc5.tokenTradeoffRatio, 1.4)
  assert.equal(sc5.parallelPerformanceClaimEligible, true)
  assert.deepEqual(sc5.claimIneligibilityReasons, [])
  assert.equal(run5Report.parallelPerformanceClaimEligible, true)

  // Lower acceptance rate (4/5 vs 5/5) even with faster median -> ineligible
  const lowerAccReport = await runMatchedBenchmarkSuite(scenarios, {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 5,
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent() {
      clock.advance(90)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput('synthesize-report'),
        inputTokens: 1000,
        outputTokens: 200
      }
    },
    async runWorker(req) {
      if (req.runId.includes('-t4:') && req.task.id === 'audit-auth') {
        clock.advance(10)
        return {
          ok: false,
          outputText: '',
          error: 'quota',
          errorCode: 'quota',
          usage: { inputTokens: 200, outputTokens: 20 }
        }
      }
      clock.advance(15)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput(req.task.id),
        usage: { inputTokens: 450, outputTokens: 110 }
      }
    }
  })
  assert.equal(lowerAccReport.scenarios[0]!.orchestrated.acceptedTrials, 4)
  assert.equal(lowerAccReport.scenarios[0]!.parallelPerformanceClaimEligible, false)

  // Slower median wall time (120ms vs 90ms) with 5/5 acceptance -> ineligible
  const slowerReport = await runMatchedBenchmarkSuite(scenarios, {
    mode: 'deterministic_scheduling',
    trialsPerScenario: 5,
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent() {
      clock.advance(90)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput('synthesize-report'),
        inputTokens: 1000,
        outputTokens: 200
      }
    },
    async runWorker(req) {
      clock.advance(40)
      return {
        ok: true,
        outputText: buildCanonicalAuditOutput(req.task.id),
        usage: { inputTokens: 450, outputTokens: 110 }
      }
    }
  })
  assert.equal(slowerReport.scenarios[0]!.orchestrated.acceptedTrials, 5)
  assert.equal(slowerReport.scenarios[0]!.parallelPerformanceClaimEligible, false)
})

test('S8 live_comparison refuses to run without explicit opt-in and succeeds when MYA_LIVE_BENCHMARK=1', async () => {
  const [tiny] = createCanonicalBenchmarkScenarios()
  const prevEnv = process.env.MYA_LIVE_BENCHMARK
  delete process.env.MYA_LIVE_BENCHMARK

  try {
    await assert.rejects(
      () =>
        runMatchedBenchmarkSuite([tiny!], {
          mode: 'live_comparison',
          accounts: [acct('codex-1', 'codex')],
          runSingleAgent: async () => ({ ok: true }),
          runWorker: async () => ({ ok: true, outputText: '' })
        }),
      /without explicit opt-in/i
    )

    process.env.MYA_LIVE_BENCHMARK = '1'
    const liveReport = await runMatchedBenchmarkSuite([tiny!], {
      mode: 'live_comparison',
      trialsPerScenario: 1,
      accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
      async runSingleAgent(req) {
        await applyCanonicalSolutionFiles(req.cwd, 'all')
        return { ok: true, inputTokens: 100, outputTokens: 50 }
      },
      async runWorker(req) {
        await applyCanonicalSolutionFiles(req.cwd, req.task.id)
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'done',
            changedFiles: req.task.ownedPaths,
            verificationEvidence: [],
            blockers: [],
            handoffNotes: ''
          }),
          usage: { inputTokens: 80, outputTokens: 40 }
        }
      }
    })
    assert.equal(liveReport.executionMode, 'live_comparison')
    assert.equal(liveReport.overallOrchestrated.acceptedTrials, 1)
  } finally {
    if (prevEnv === undefined) {
      delete process.env.MYA_LIVE_BENCHMARK
    } else {
      process.env.MYA_LIVE_BENCHMARK = prevEnv
    }
  }
})

test('runOrchestrationBenchmark backward-compatible API runs deterministically on canonical scenario', async () => {
  const [tiny] = createCanonicalBenchmarkScenarios()
  const clock = createFakeClock()

  const report = await runOrchestrationBenchmark([tiny!], {
    accounts: [acct('codex-1', 'codex', 'codex_oauth', 2)],
    now: clock.now,
    nowMono: clock.nowMono,
    async runSingleAgent({ cwd }) {
      clock.advance(80)
      await applyCanonicalSolutionFiles(cwd, 'all')
      return { ok: true, inputTokens: 1000, cachedInputTokens: 200, outputTokens: 200 }
    },
    async runWorker(req) {
      clock.advance(20)
      await applyCanonicalSolutionFiles(req.cwd, req.task.id)
      return {
        ok: true,
        outputText: '{"status":"completed","summary":"fixed"}',
        usage: { inputTokens: 600, cachedInputTokens: 100, outputTokens: 150 }
      }
    }
  })

  assert.equal(report.scenarios.length, 1)
  assert.equal(report.completionRateSingle, 1)
  assert.equal(report.completionRateOrchestrated, 1)
  assert.equal(report.scenarios[0]?.orchestrated.workersDispatched, 2)
  assert.equal(report.scenarios[0]?.orchestrated.totalTokens, 1500)
  assert.equal(report.scenarios[0]?.singleAgent.totalTokens, 1200)
})
