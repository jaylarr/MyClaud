import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import type { ProviderId } from '../shared/models.ts'
import {
  DEFAULT_ORCHESTRATION_BUDGETS,
  parseWorkerResultJson,
  type AttemptPhaseTimings,
  type AuditEvidence,
  type OrchestrationPlan,
  type OrchestrationRunState,
  type TaskResult,
  type TaskTargetSpec,
  type TokenUsageSummary
} from '../shared/orchestration.ts'
import type { AgentExecutionConfig } from '../shared/routing.ts'
import { ExecutionPool } from './executionPool.ts'
import {
  createOrchestratorCoordinator,
  type OrchestratorDeps,
  type PlannerRunRequest,
  type PlannerRunResult,
  type WorkerRunRequest,
  type WorkerRunResponse
} from './orchestrator.ts'
import {
  runVerificationChecks,
  validateReadOnlyEvidence,
  type AcceptanceCheckSpec as VerificationAcceptanceCheckSpec,
  type ToolReadRecord
} from './verificationGate.ts'

const execFileAsync = promisify(execFile)
type AcceptanceCheckSpec = Extract<VerificationAcceptanceCheckSpec, { command: string }>

export type BenchmarkExecutionMode = 'deterministic_scheduling' | 'live_comparison'
export type BenchmarkTrialOrder = 'single_first' | 'orchestrated_first'
export type BenchmarkCacheState = 'cold' | 'warm'
export type CanonicalBenchmarkScenarioId =
  | 'tiny-two-module-feature'
  | 'larger-disjoint-feature'
  | 'readonly-audit'
  | 'dependent-synthesis'

export interface AcceptanceHarnessHandle {
  acceptanceChecks: AcceptanceCheckSpec[]
  cleanup: () => Promise<void>
}

export interface BenchmarkScenario {
  id: string
  name: string
  goal: string
  kind?: 'mutating_feature' | 'readonly_audit' | 'dependent_synthesis'
  plan: OrchestrationPlan
  acceptanceChecks?: AcceptanceCheckSpec[]
  requiredFindingPaths?: string[]
  setupWorkspace: (cwd: string) => Promise<void>
  setupAcceptanceHarness?: () => Promise<AcceptanceHarnessHandle>
}

export interface CanonicalScenarioOptions {
  provider?: ProviderId
  accountId?: string | null
  modelId?: string | null
  effort?: string | null
}

/**
 * Token breakdown where `cachedInputTokens` is strictly a subset of `inputTokens`
 * and `totalTokens === inputTokens + outputTokens` (cached tokens are NEVER added twice).
 */
export interface BenchmarkTokenMetrics {
  inputTokens: number
  cachedInputTokens: number
  reportedInputTokens?: number
  cacheReadTokens?: number
  outputTokens: number
  totalTokens: number
  costUsd?: number
}

export interface BenchmarkAttemptPhaseMetrics {
  taskId: string
  attemptNumber: number
  attemptId: string
  outcome?: TaskResult['status']
  provider?: ProviderId
  accountId?: string | null
  modelId?: string | null
  serializedByKeyring: boolean
  tokens: BenchmarkTokenMetrics
  timestamps: {
    approvedAt?: number
    queuedAt?: number
    leaseGrantedAt?: number
    spawnedAt?: number
    firstActivityAt?: number
    firstUsefulOutputAt?: number
    completedAt?: number
    verifiedAt?: number
    promotedAt?: number
  }
  durationsMs: {
    approvalToQueueMs?: number
    queueWaitMs?: number
    leaseToSpawnMs?: number
    firstActivityLatencyMs?: number
    firstUsefulOutputLatencyMs?: number
    executionMs?: number
    verificationMs?: number
    promotionMs?: number
  }
}

export interface BenchmarkRunPhaseDurations {
  plannerMs?: number
  approvalMs?: number
  totalQueueWaitMs: number
  maxQueueWaitMs: number
  maxLeaseToSpawnMs: number
  earliestFirstActivityLatencyMs?: number
  earliestFirstUsefulOutputLatencyMs?: number
  totalExecutionMs: number
  maxExecutionMs: number
  verificationMs?: number
  promotionMs?: number
  serializedByKeyringAttempts: number
}

export interface BenchmarkTrialMetadata {
  trialIndex: number
  order: BenchmarkTrialOrder
  cacheState: BenchmarkCacheState
  quotaEvents: number
  retries: number
  userInterventions: number
  modelId: string | null
  effort: string | null
  accountId: string | null
  baselineHead: string
}

export interface BenchmarkArmTrialResult {
  mode: 'single_agent' | 'orchestrated'
  accepted: boolean
  falseCompletion: boolean
  elapsedMs: number
  tokens: BenchmarkTokenMetrics
  plannerTokens?: BenchmarkTokenMetrics
  conflictsDetected: number
  workersDispatched: number
  attempts: BenchmarkAttemptPhaseMetrics[]
  phaseDurations: BenchmarkRunPhaseDurations
  metadata: BenchmarkTrialMetadata
  failureReason?: string
}

export interface BenchmarkMatchedTrialResult {
  scenarioId: string
  trialIndex: number
  order: BenchmarkTrialOrder
  baselineHead: string
  singleAgent: BenchmarkArmTrialResult
  orchestrated: BenchmarkArmTrialResult
}

export interface BenchmarkArmAggregate {
  mode: 'single_agent' | 'orchestrated'
  acceptedTrials: number
  attemptedTrials: number
  acceptanceRate: number
  falseCompletions: number
  medianWallTimeMs: number
  wallTimeRangeMs: [number, number]
  totalInputTokensAllTrials: number
  totalCachedInputTokensAllTrials: number
  totalOutputTokensAllTrials: number
  totalTokensAllTrials: number
  totalCostUsdAllTrials?: number
  tokensPerAcceptedResult: number | null
  totalRetries: number
  totalQuotaEvents: number
  totalUserInterventions: number
}

export interface BenchmarkScenarioAggregate {
  scenarioId: string
  scenarioName: string
  trials: BenchmarkMatchedTrialResult[]
  singleAgent: BenchmarkArmAggregate
  orchestrated: BenchmarkArmAggregate
  speedupRatio: number
  tokenTradeoffRatio: number | null
  parallelPerformanceClaimEligible: boolean
  claimIneligibilityReasons: string[]
}

export interface MatchedBenchmarkSuiteReport {
  executionMode: BenchmarkExecutionMode
  trialsPerScenario: number
  scenarios: BenchmarkScenarioAggregate[]
  overallSingleAgent: BenchmarkArmAggregate
  overallOrchestrated: BenchmarkArmAggregate
  overallSpeedupRatio: number
  overallTokenTradeoffRatio: number | null
  parallelPerformanceClaimEligible: boolean
  claimIneligibilityReasons: string[]
}

export interface SingleAgentBenchmarkRequest {
  cwd: string
  goal: string
  scenarioId: string
  trialIndex: number
  order: BenchmarkTrialOrder
  baselineHead: string
  modelId: string | null
  effort: string | null
  accountId: string | null
  verificationCommands: string[]
  acceptanceChecks: AcceptanceCheckSpec[]
}

export interface SingleAgentBenchmarkResponse {
  ok: boolean
  outputText?: string
  auditEvidence?: AuditEvidence
  toolReads?: ToolReadRecord[]
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  costUsd?: number
  retries?: number
  quotaEvents?: number
  userInterventions?: number
  isRateLimit?: boolean
  error?: string
  errorCode?: string
}

export interface MatchedBenchmarkSuiteOptions {
  mode: BenchmarkExecutionMode
  allowLiveExecution?: boolean
  trialsPerScenario?: number
  maxConcurrent?: number
  planMode?: 'auto' | 'supplied' | 'planner'
  modelId?: string | null
  effort?: string | null
  accountId?: string | null
  provider?: ProviderId
  orchestratorConfig?: AgentExecutionConfig
  workerDefaultConfig?: AgentExecutionConfig
  accounts: ProviderAccountRecord[]
  now?: () => number
  nowMono?: () => number
  cacheStateForRun?: (ctx: {
    scenarioId: string
    trialIndex: number
    mode: 'single_agent' | 'orchestrated'
    order: BenchmarkTrialOrder
  }) => BenchmarkCacheState
  runSingleAgent: (req: SingleAgentBenchmarkRequest) => Promise<SingleAgentBenchmarkResponse>
  runWorker: (req: WorkerRunRequest) => Promise<WorkerRunResponse>
  runPlanner?: (req: PlannerRunRequest) => Promise<PlannerRunResult>
  checkWorkerCapability?: OrchestratorDeps['checkWorkerCapability']
  onTrialComplete?: (trial: BenchmarkMatchedTrialResult) => void
}

// Legacy backward-compatible interfaces
export interface BenchmarkRunMetrics {
  mode: 'single_agent' | 'orchestrated'
  passed: boolean
  elapsedMs: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  conflictsDetected: number
  workersDispatched: number
}

export interface BenchmarkComparisonResult {
  scenarioId: string
  scenarioName: string
  singleAgent: BenchmarkRunMetrics
  orchestrated: BenchmarkRunMetrics
  speedupRatio: number
  tokenOverheadRatio: number
}

export interface BenchmarkReport {
  scenarios: BenchmarkComparisonResult[]
  completionRateSingle: number
  completionRateOrchestrated: number
  meanSpeedupRatio: number
  meanTokenOverheadRatio: number
}

export interface BenchmarkRunners {
  accounts: ProviderAccountRecord[]
  maxConcurrent?: number
  now?: () => number
  nowMono?: () => number
  runSingleAgent: (params: { cwd: string; goal: string }) => Promise<SingleAgentBenchmarkResponse>
  runWorker: (req: WorkerRunRequest) => Promise<WorkerRunResponse>
  runPlanner?: (req: PlannerRunRequest) => Promise<PlannerRunResult>
}

const FIXED_BENCH_GIT_ENV = {
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z'
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, ...FIXED_BENCH_GIT_ENV }
  })
  return stdout.trim()
}

async function initCleanGitRepo(dir: string, message = 'baseline'): Promise<string> {
  await runGit(dir, ['init'])
  await runGit(dir, ['config', 'core.autocrlf', 'false'])
  await runGit(dir, ['config', 'user.email', 'benchmark@mya.local'])
  await runGit(dir, ['config', 'user.name', 'Mya Benchmark'])
  await runGit(dir, ['add', '-A'])
  await runGit(dir, ['commit', '-m', message])
  return await runGit(dir, ['rev-parse', 'HEAD'])
}

interface BaselineRepoTemplate {
  templateDir: string
  baselineHead: string
  materializeInto: (targetDir: string) => Promise<string>
  cleanup: () => Promise<void>
}

async function createBaselineRepoTemplate(scenario: BenchmarkScenario): Promise<BaselineRepoTemplate> {
  const templateDir = await mkdtemp(join(tmpdir(), `mya-bench-tpl-${scenario.id}-`))
  await scenario.setupWorkspace(templateDir)
  const baselineHead = await initCleanGitRepo(templateDir)
  return {
    templateDir,
    baselineHead,
    async materializeInto(targetDir: string): Promise<string> {
      await cp(templateDir, targetDir, { recursive: true })
      return baselineHead
    },
    async cleanup(): Promise<void> {
      await rm(templateDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function hasWorkingTreeChanges(dir: string): Promise<boolean> {
  const status = await runGit(dir, ['status', '--porcelain']).catch(() => '')
  return status.trim().length > 0
}

function emptyTokenMetrics(): BenchmarkTokenMetrics {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0
  }
}

function addTokenUsage(acc: BenchmarkTokenMetrics, usage?: TokenUsageSummary): void {
  if (!usage) return
  const inp =
    typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
      ? usage.inputTokens
      : 0
  const cached =
    typeof usage.cachedInputTokens === 'number' &&
    Number.isFinite(usage.cachedInputTokens) &&
    usage.cachedInputTokens >= 0
      ? usage.cachedInputTokens
      : 0
  const out =
    typeof usage.outputTokens === 'number' &&
    Number.isFinite(usage.outputTokens) &&
    usage.outputTokens >= 0
      ? usage.outputTokens
      : 0

  acc.inputTokens += inp
  // cachedInputTokens is strictly a subset of inputTokens — NEVER add to inputTokens or totalTokens.
  acc.cachedInputTokens += cached
  acc.outputTokens += out
  if (usage.reportedInputTokens !== undefined) {
    acc.reportedInputTokens = (acc.reportedInputTokens ?? 0) + usage.reportedInputTokens
  }
  if (usage.cacheReadTokens !== undefined) {
    acc.cacheReadTokens = (acc.cacheReadTokens ?? 0) + usage.cacheReadTokens
  }
  if (usage.reportedInputTokens === undefined && usage.cacheReadTokens === undefined) acc.totalTokens += inp + out
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    acc.costUsd = (acc.costUsd ?? 0) + usage.costUsd
  }
}

function cloneTokenMetrics(src: BenchmarkTokenMetrics): BenchmarkTokenMetrics {
  return { ...src }
}

function isQuotaLikeError(resp: {
  isRateLimit?: boolean
  errorCode?: string
  error?: string
}): boolean {
  if (resp.isRateLimit) return true
  const code = resp.errorCode?.trim().toLowerCase()
  if (code === 'quota' || code === 'rate_limit') return true
  const msg = resp.error ?? ''
  return /\b(quota|insufficient_quota|rate[- ]?limit|429)\b/i.test(msg)
}

function deltaMs(start?: number, end?: number): number | undefined {
  if (start === undefined || end === undefined) return undefined
  return Math.max(0, Math.round(end - start))
}

function buildAttemptPhaseMetrics(
  taskId: string,
  timing: AttemptPhaseTimings,
  result?: TaskResult
): BenchmarkAttemptPhaseMetrics {
  const tokens = emptyTokenMetrics()
  addTokenUsage(tokens, timing.usage ?? result?.usage)

  return {
    taskId,
    attemptNumber: timing.attemptNumber,
    attemptId: timing.attemptId,
    outcome: timing.outcome ?? result?.status,
    ...(result?.provider !== undefined ? { provider: result.provider } : {}),
    ...(result?.accountId !== undefined ? { accountId: result.accountId } : {}),
    ...(result?.modelId !== undefined ? { modelId: result.modelId } : {}),
    serializedByKeyring: Boolean(timing.serializedByKeyring),
    tokens,
    timestamps: {
      ...(timing.approvedAt !== undefined ? { approvedAt: timing.approvedAt } : {}),
      ...(timing.queuedAt !== undefined ? { queuedAt: timing.queuedAt } : {}),
      ...(timing.leaseGrantedAt !== undefined ? { leaseGrantedAt: timing.leaseGrantedAt } : {}),
      ...(timing.spawnedAt !== undefined ? { spawnedAt: timing.spawnedAt } : {}),
      ...(timing.firstActivityAt !== undefined ? { firstActivityAt: timing.firstActivityAt } : {}),
      ...(timing.firstUsefulOutputAt !== undefined
        ? { firstUsefulOutputAt: timing.firstUsefulOutputAt }
        : {}),
      ...(timing.completedAt !== undefined ? { completedAt: timing.completedAt } : {}),
      ...(timing.verifiedAt !== undefined ? { verifiedAt: timing.verifiedAt } : {}),
      ...(timing.promotedAt !== undefined ? { promotedAt: timing.promotedAt } : {})
    },
    durationsMs: {
      ...(timing.approvedAt !== undefined && timing.queuedAt !== undefined
        ? { approvalToQueueMs: deltaMs(timing.approvedAt, timing.queuedAt) }
        : {}),
      ...(timing.queueWaitMs !== undefined
        ? { queueWaitMs: timing.queueWaitMs }
        : timing.queuedAt !== undefined && timing.leaseGrantedAt !== undefined
          ? { queueWaitMs: deltaMs(timing.queuedAt, timing.leaseGrantedAt) }
          : {}),
      ...(timing.leaseGrantedAt !== undefined && timing.spawnedAt !== undefined
        ? { leaseToSpawnMs: deltaMs(timing.leaseGrantedAt, timing.spawnedAt) }
        : {}),
      ...(timing.spawnedAt !== undefined && timing.firstActivityAt !== undefined
        ? { firstActivityLatencyMs: deltaMs(timing.spawnedAt, timing.firstActivityAt) }
        : {}),
      ...(timing.spawnedAt !== undefined && timing.firstUsefulOutputAt !== undefined
        ? { firstUsefulOutputLatencyMs: deltaMs(timing.spawnedAt, timing.firstUsefulOutputAt) }
        : {}),
      ...(timing.executionMs !== undefined
        ? { executionMs: timing.executionMs }
        : timing.spawnedAt !== undefined && timing.completedAt !== undefined
          ? { executionMs: deltaMs(timing.spawnedAt, timing.completedAt) }
          : {}),
      ...(timing.completedAt !== undefined && timing.verifiedAt !== undefined
        ? { verificationMs: deltaMs(timing.completedAt, timing.verifiedAt) }
        : {}),
      ...(timing.verifiedAt !== undefined && timing.promotedAt !== undefined
        ? { promotionMs: deltaMs(timing.verifiedAt, timing.promotedAt) }
        : {})
    }
  }
}

function summarizeRunPhaseDurations(
  state: OrchestrationRunState | null,
  attempts: readonly BenchmarkAttemptPhaseMetrics[]
): BenchmarkRunPhaseDurations {
  let totalQueueWaitMs = 0
  let maxQueueWaitMs = 0
  let maxLeaseToSpawnMs = 0
  let earliestFirstActivityLatencyMs: number | undefined
  let earliestFirstUsefulOutputLatencyMs: number | undefined
  let totalExecutionMs = 0
  let maxExecutionMs = 0
  let maxVerificationMs: number | undefined
  let maxPromotionMs: number | undefined
  let serializedByKeyringAttempts = 0

  for (const attempt of attempts) {
    const qw = attempt.durationsMs.queueWaitMs ?? 0
    totalQueueWaitMs += qw
    if (qw > maxQueueWaitMs) maxQueueWaitMs = qw

    const lts = attempt.durationsMs.leaseToSpawnMs ?? 0
    if (lts > maxLeaseToSpawnMs) maxLeaseToSpawnMs = lts

    const fal = attempt.durationsMs.firstActivityLatencyMs
    if (fal !== undefined && (earliestFirstActivityLatencyMs === undefined || fal < earliestFirstActivityLatencyMs)) {
      earliestFirstActivityLatencyMs = fal
    }

    const fuo = attempt.durationsMs.firstUsefulOutputLatencyMs
    if (
      fuo !== undefined &&
      (earliestFirstUsefulOutputLatencyMs === undefined || fuo < earliestFirstUsefulOutputLatencyMs)
    ) {
      earliestFirstUsefulOutputLatencyMs = fuo
    }

    const ex = attempt.durationsMs.executionMs ?? 0
    totalExecutionMs += ex
    if (ex > maxExecutionMs) maxExecutionMs = ex

    const ver = attempt.durationsMs.verificationMs
    if (ver !== undefined && (maxVerificationMs === undefined || ver > maxVerificationMs)) {
      maxVerificationMs = ver
    }

    const promo = attempt.durationsMs.promotionMs
    if (promo !== undefined && (maxPromotionMs === undefined || promo > maxPromotionMs)) {
      maxPromotionMs = promo
    }

    if (attempt.serializedByKeyring) serializedByKeyringAttempts += 1
  }

  const approvalMs =
    state?.authority?.approvedAt !== undefined
      ? deltaMs(state.startedAt, state.authority.approvedAt)
      : undefined

  return {
    ...(state?.planner?.durationMs !== undefined ? { plannerMs: state.planner.durationMs } : {}),
    ...(approvalMs !== undefined ? { approvalMs } : {}),
    totalQueueWaitMs,
    maxQueueWaitMs,
    maxLeaseToSpawnMs,
    ...(earliestFirstActivityLatencyMs !== undefined ? { earliestFirstActivityLatencyMs } : {}),
    ...(earliestFirstUsefulOutputLatencyMs !== undefined
      ? { earliestFirstUsefulOutputLatencyMs }
      : {}),
    totalExecutionMs,
    maxExecutionMs,
    ...(maxVerificationMs !== undefined ? { verificationMs: maxVerificationMs } : {}),
    ...(maxPromotionMs !== undefined ? { promotionMs: maxPromotionMs } : {}),
    serializedByKeyringAttempts
  }
}

function buildMatchedPlan(
  basePlan: OrchestrationPlan,
  runId: string,
  options: {
    provider?: ProviderId
    accountId?: string | null
    modelId?: string | null
    effort?: string | null
  }
): OrchestrationPlan {
  const cloned = structuredClone(basePlan)
  cloned.id = runId
  for (const task of cloned.tasks) {
    task.target = {
      ...task.target,
      ...(options.provider !== undefined && !task.target?.provider
        ? { provider: options.provider }
        : {}),
      ...(options.accountId !== undefined && options.accountId !== null && !task.target?.accountId
        ? { accountId: options.accountId }
        : {}),
      ...(options.modelId !== undefined && !task.target?.modelId ? { modelId: options.modelId } : {}),
      ...(options.effort !== undefined && !task.target?.effort ? { effort: options.effort } : {})
    }
  }
  return cloned
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(2))
}

function aggregateArmResults(
  mode: 'single_agent' | 'orchestrated',
  trials: readonly BenchmarkArmTrialResult[]
): BenchmarkArmAggregate {
  const attemptedTrials = trials.length
  const acceptedTrials = trials.filter((t) => t.accepted).length
  const falseCompletions = trials.filter((t) => t.falseCompletion).length
  const wallTimes = trials.map((t) => t.elapsedMs)
  const medianWallTimeMs = computeMedian(wallTimes)
  const wallTimeRangeMs: [number, number] =
    wallTimes.length > 0 ? [Math.min(...wallTimes), Math.max(...wallTimes)] : [0, 0]

  let totalInputTokensAllTrials = 0
  let totalCachedInputTokensAllTrials = 0
  let totalOutputTokensAllTrials = 0
  let totalTokensAllTrials = 0
  let totalCostUsdAllTrials: number | undefined
  let totalRetries = 0
  let totalQuotaEvents = 0
  let totalUserInterventions = 0

  for (const t of trials) {
    totalInputTokensAllTrials += t.tokens.inputTokens
    totalCachedInputTokensAllTrials += t.tokens.cachedInputTokens
    totalOutputTokensAllTrials += t.tokens.outputTokens
    totalTokensAllTrials += t.tokens.totalTokens
    if (t.tokens.costUsd !== undefined) {
      totalCostUsdAllTrials = (totalCostUsdAllTrials ?? 0) + t.tokens.costUsd
    }
    totalRetries += t.metadata.retries
    totalQuotaEvents += t.metadata.quotaEvents
    totalUserInterventions += t.metadata.userInterventions
  }

  return {
    mode,
    acceptedTrials,
    attemptedTrials,
    acceptanceRate: attemptedTrials > 0 ? Number((acceptedTrials / attemptedTrials).toFixed(4)) : 0,
    falseCompletions,
    medianWallTimeMs,
    wallTimeRangeMs,
    totalInputTokensAllTrials,
    totalCachedInputTokensAllTrials,
    totalOutputTokensAllTrials,
    totalTokensAllTrials,
    ...(totalCostUsdAllTrials !== undefined ? { totalCostUsdAllTrials } : {}),
    tokensPerAcceptedResult:
      acceptedTrials === 0 ? null : Number((totalTokensAllTrials / acceptedTrials).toFixed(2)),
    totalRetries,
    totalQuotaEvents,
    totalUserInterventions
  }
}

function evaluateParallelClaimEligibility(
  singleAgg: BenchmarkArmAggregate,
  orchAgg: BenchmarkArmAggregate
): {
  eligible: boolean
  reasons: string[]
  tokenTradeoffRatio: number | null
  speedupRatio: number
} {
  const reasons: string[] = []
  if (orchAgg.acceptedTrials < 5) {
    reasons.push(`Requires at least 5 accepted orchestrated trials (got ${orchAgg.acceptedTrials}).`)
  }
  if (singleAgg.attemptedTrials < 5) {
    reasons.push(`Requires at least 5 matched baseline trials (got ${singleAgg.attemptedTrials}).`)
  }
  if (orchAgg.falseCompletions > 0 || singleAgg.falseCompletions > 0) {
    reasons.push(
      `Requires zero false completions (single=${singleAgg.falseCompletions}, orchestrated=${orchAgg.falseCompletions}).`
    )
  }
  if (orchAgg.acceptanceRate < singleAgg.acceptanceRate) {
    reasons.push(
      `Orchestrated acceptance rate (${orchAgg.acceptanceRate}) is lower than single-agent (${singleAgg.acceptanceRate}).`
    )
  }
  if (!(orchAgg.medianWallTimeMs < singleAgg.medianWallTimeMs)) {
    reasons.push(
      `Orchestrated median wall time (${orchAgg.medianWallTimeMs}ms) is not faster than single-agent (${singleAgg.medianWallTimeMs}ms).`
    )
  }

  const speedupRatio =
    orchAgg.medianWallTimeMs > 0
      ? Number((singleAgg.medianWallTimeMs / orchAgg.medianWallTimeMs).toFixed(2))
      : 0

  const tokenTradeoffRatio =
    singleAgg.tokensPerAcceptedResult !== null &&
    singleAgg.tokensPerAcceptedResult > 0 &&
    orchAgg.tokensPerAcceptedResult !== null
      ? Number((orchAgg.tokensPerAcceptedResult / singleAgg.tokensPerAcceptedResult).toFixed(4))
      : null

  return {
    eligible: reasons.length === 0,
    reasons,
    tokenTradeoffRatio,
    speedupRatio
  }
}

function resolveMatchedMetadataDefaults(
  options: MatchedBenchmarkSuiteOptions,
  plan?: OrchestrationPlan
): {
  provider: ProviderId | undefined
  accountId: string | null
  modelId: string | null
  effort: string | null
} {
  const firstTaskTarget = plan?.tasks[0]?.target
  const provider =
    options.provider ??
    options.workerDefaultConfig?.provider ??
    options.orchestratorConfig?.provider ??
    firstTaskTarget?.provider ??
    options.accounts[0]?.provider
  const accountId =
    options.accountId !== undefined
      ? options.accountId
      : options.workerDefaultConfig?.accountId ??
        firstTaskTarget?.accountId ??
        options.accounts.find((a) => !provider || a.provider === provider)?.id ??
        options.accounts[0]?.id ??
        null
  const modelId =
    options.modelId !== undefined
      ? options.modelId
      : options.workerDefaultConfig?.modelId ?? firstTaskTarget?.modelId ?? null
  const effort =
    options.effort !== undefined
      ? options.effort
      : options.workerDefaultConfig?.effort ?? firstTaskTarget?.effort ?? 'auto'

  return { provider, accountId, modelId, effort }
}

async function runReadOnlyEvidenceValidation(
  cwd: string,
  scenario: BenchmarkScenario,
  rawOutput: string | undefined,
  explicitEvidence: AuditEvidence | undefined,
  toolReads: ToolReadRecord[] | undefined
): Promise<{ ok: boolean; reason?: string }> {
  let evidence = explicitEvidence
  let summary: string | undefined
  if (!evidence && rawOutput && rawOutput.trim()) {
    const parsed = parseWorkerResultJson(rawOutput, 'single-agent', 0)
    if (parsed.status !== 'completed') {
      return { ok: false, reason: parsed.parseReason ?? parsed.summary }
    }
    evidence = parsed.auditEvidence
    summary = parsed.summary
  }
  const validation = await validateReadOnlyEvidence({
    cwd,
    task: {
      id: 'single-agent',
      title: scenario.name,
      objective: scenario.goal,
      role: 'research_readonly',
      dependsOn: [],
      ownedPaths: [],
      acceptanceCriteria: []
    },
    evidence,
    toolReads,
    summary
  })
  if (!validation.ok) return { ok: false, reason: validation.reason }

  if (scenario.requiredFindingPaths && scenario.requiredFindingPaths.length > 0) {
    const foundPaths = new Set((evidence?.findings ?? []).map((f) => f.path.replace(/\\/g, '/')))
    for (const reqPath of scenario.requiredFindingPaths) {
      if (!foundPaths.has(reqPath)) {
        return { ok: false, reason: `Missing required audit finding for "${reqPath}".` }
      }
    }
  }
  return { ok: true }
}

function validateOrchestratedRequiredFindings(
  state: OrchestrationRunState | null,
  requiredFindingPaths: readonly string[] | undefined
): { ok: boolean; reason?: string } {
  if (!requiredFindingPaths || requiredFindingPaths.length === 0) return { ok: true }
  const foundPaths = new Set<string>()
  for (const res of Object.values(state?.results ?? {})) {
    if (res.status !== 'completed' || res.accepted !== true) continue
    for (const finding of res.auditEvidence?.findings ?? []) {
      foundPaths.add(finding.path.replace(/\\/g, '/'))
    }
  }
  for (const reqPath of requiredFindingPaths) {
    if (!foundPaths.has(reqPath)) {
      return { ok: false, reason: `Orchestrated run missing verified finding on "${reqPath}".` }
    }
  }
  return { ok: true }
}

async function runSingleAgentArm(params: {
  scenario: BenchmarkScenario
  trialIndex: number
  order: BenchmarkTrialOrder
  acceptanceChecks: AcceptanceCheckSpec[]
  options: MatchedBenchmarkSuiteOptions
  matchedDefaults: ReturnType<typeof resolveMatchedMetadataDefaults>
  template?: BaselineRepoTemplate
}): Promise<BenchmarkArmTrialResult> {
  const { scenario, trialIndex, order, acceptanceChecks, options, matchedDefaults, template } =
    params
  const now = options.now ?? Date.now
  const nowMono = options.nowMono ?? (() => performance.now())
  const singleDir = await mkdtemp(join(tmpdir(), `mya-bench-single-${scenario.id}-${trialIndex}-`))

  try {
    let baselineHead: string
    if (template) {
      baselineHead = await template.materializeInto(singleDir)
    } else {
      await scenario.setupWorkspace(singleDir)
      baselineHead = await initCleanGitRepo(singleDir)
    }

    const t0 = nowMono()
    const singleRes = await options.runSingleAgent({
      cwd: singleDir,
      goal: scenario.goal,
      scenarioId: scenario.id,
      trialIndex,
      order,
      baselineHead,
      modelId: matchedDefaults.modelId,
      effort: matchedDefaults.effort,
      accountId: matchedDefaults.accountId,
      verificationCommands: [...scenario.plan.verificationCommands],
      acceptanceChecks: [...acceptanceChecks]
    })
    const execEnd = nowMono()

    const verCmds = scenario.plan.verificationCommands
    const verificationReport =
      verCmds.length > 0 ? await runVerificationChecks(singleDir, verCmds) : { passed: true, checks: [] }
    const acceptanceReport =
      acceptanceChecks.length > 0
        ? await runVerificationChecks(
            singleDir,
            acceptanceChecks.map((c) => c.command)
          )
        : { passed: true, checks: [] }

    let readOnlyValid = true
    let failureReason: string | undefined
    if (scenario.kind === 'readonly_audit' || scenario.kind === 'dependent_synthesis') {
      if (await hasWorkingTreeChanges(singleDir)) {
        readOnlyValid = false
        failureReason = 'Single-agent read-only run modified workspace files.'
      } else if (singleRes.ok) {
        const roCheck = await runReadOnlyEvidenceValidation(
          singleDir,
          scenario,
          singleRes.outputText,
          singleRes.auditEvidence,
          singleRes.toolReads
        )
        if (!roCheck.ok) {
          readOnlyValid = false
          failureReason = roCheck.reason
        }
      }
    }

    const elapsedMs = Math.max(0, Math.round(nowMono() - t0))
    const execMs = Math.max(0, Math.round(execEnd - t0))
    const tokens = emptyTokenMetrics()
    addTokenUsage(tokens, {
      inputTokens: singleRes.inputTokens,
      cachedInputTokens: singleRes.cachedInputTokens,
      outputTokens: singleRes.outputTokens,
      costUsd: singleRes.costUsd
    })

    const passed =
      singleRes.ok && verificationReport.passed && acceptanceReport.passed && readOnlyValid
    if (!passed && !failureReason) {
      failureReason =
        singleRes.error ??
        (!verificationReport.passed
          ? 'Baseline verification commands failed.'
          : !acceptanceReport.passed
            ? 'Independent acceptance harness failed.'
            : 'Single-agent run failed.')
    }

    const cacheState: BenchmarkCacheState = options.cacheStateForRun
      ? options.cacheStateForRun({
          scenarioId: scenario.id,
          trialIndex,
          mode: 'single_agent',
          order
        })
      : tokens.cachedInputTokens > 0
        ? 'warm'
        : 'cold'

    return {
      mode: 'single_agent',
      accepted: passed,
      falseCompletion: false,
      elapsedMs,
      tokens,
      conflictsDetected: 0,
      workersDispatched: 1,
      attempts: [
        {
          taskId: 'single-agent',
          attemptNumber: 1,
          attemptId: 'a1',
          outcome: passed ? 'completed' : 'failed',
          ...(matchedDefaults.provider !== undefined ? { provider: matchedDefaults.provider } : {}),
          accountId: matchedDefaults.accountId,
          modelId: matchedDefaults.modelId,
          serializedByKeyring: false,
          tokens: cloneTokenMetrics(tokens),
          timestamps: {
            spawnedAt: now() - execMs,
            completedAt: now()
          },
          durationsMs: {
            executionMs: execMs
          }
        }
      ],
      phaseDurations: {
        totalQueueWaitMs: 0,
        maxQueueWaitMs: 0,
        maxLeaseToSpawnMs: 0,
        totalExecutionMs: execMs,
        maxExecutionMs: execMs,
        serializedByKeyringAttempts: 0
      },
      metadata: {
        trialIndex,
        order,
        cacheState,
        quotaEvents: singleRes.quotaEvents ?? (isQuotaLikeError(singleRes) ? 1 : 0),
        retries: singleRes.retries ?? 0,
        userInterventions: singleRes.userInterventions ?? 0,
        modelId: matchedDefaults.modelId,
        effort: matchedDefaults.effort,
        accountId: matchedDefaults.accountId,
        baselineHead
      },
      ...(failureReason ? { failureReason } : {})
    }
  } finally {
    await rm(singleDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runOrchestratedArm(params: {
  scenario: BenchmarkScenario
  trialIndex: number
  order: BenchmarkTrialOrder
  acceptanceChecks: AcceptanceCheckSpec[]
  options: MatchedBenchmarkSuiteOptions
  matchedDefaults: ReturnType<typeof resolveMatchedMetadataDefaults>
  autoPromoteWhenNoAcceptance?: boolean
  template?: BaselineRepoTemplate
}): Promise<BenchmarkArmTrialResult> {
  const {
    scenario,
    trialIndex,
    order,
    acceptanceChecks,
    options,
    matchedDefaults,
    autoPromoteWhenNoAcceptance,
    template
  } = params
  const now = options.now ?? Date.now
  const nowMono = options.nowMono ?? (() => performance.now())
  const orchDir = await mkdtemp(join(tmpdir(), `mya-bench-orch-${scenario.id}-${trialIndex}-`))
  const stagingRoot = await mkdtemp(join(tmpdir(), `mya-bench-stage-${scenario.id}-${trialIndex}-`))

  try {
    let baselineHead: string
    if (template) {
      baselineHead = await template.materializeInto(orchDir)
    } else {
      await scenario.setupWorkspace(orchDir)
      baselineHead = await initCleanGitRepo(orchDir)
    }

    const usePlanner =
      options.planMode === 'planner' ||
      (options.planMode !== 'supplied' && Boolean(options.runPlanner))

    if (usePlanner && !options.runPlanner) {
      throw new Error('planMode="planner" requires a runPlanner implementation.')
    }

    const runId = `${scenario.id}-t${trialIndex}`
    const matchedPlan = buildMatchedPlan(scenario.plan, runId, {
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
      ...(options.effort !== undefined ? { effort: options.effort } : {})
    })

    let workersDispatched = 0
    let quotaEventsFromWorkers = 0

    const poolConcurrency = options.maxConcurrent ?? Math.max(4, matchedPlan.budgets.maxConcurrent)
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(poolConcurrency),
      stagingRoot,
      now,
      nowMono,
      listAccounts: async () => options.accounts,
      checkWorkerCapability: options.checkWorkerCapability,
      runPlanner: options.runPlanner,
      runWorker: async (req) => {
        workersDispatched += 1
        const resp = await options.runWorker(req)
        if (isQuotaLikeError(resp)) {
          quotaEventsFromWorkers += 1
        }
        return resp
      }
    })

    const orchestratorConfig: AgentExecutionConfig | undefined =
      options.orchestratorConfig ??
      (matchedDefaults.provider
        ? {
            provider: matchedDefaults.provider,
            accountMode: matchedDefaults.accountId ? 'specific' : 'default',
            ...(matchedDefaults.accountId ? { accountId: matchedDefaults.accountId } : {}),
            modelId: matchedDefaults.modelId,
            effort: (matchedDefaults.effort as AgentExecutionConfig['effort']) ?? 'auto',
            allowPaidApiFallback: false
          }
        : undefined)

    const workerDefaultConfig: AgentExecutionConfig | undefined =
      options.workerDefaultConfig ?? orchestratorConfig

    const t0 = nowMono()
    const started = coord.startRun({
      chatId: `bench:${scenario.id}:${trialIndex}`,
      cwd: orchDir,
      goal: scenario.goal,
      ...(usePlanner ? {} : { plan: matchedPlan }),
      ...(orchestratorConfig ? { orchestratorConfig } : {}),
      ...(workerDefaultConfig ? { workerDefaultConfig } : {}),
      defaultVerificationCommands: [...matchedPlan.verificationCommands],
      ...(acceptanceChecks.length > 0 ? { acceptanceChecks: [...acceptanceChecks] } : {}),
      autoPromoteVerifiedEdits: true
    })

    let finalState = await coord.waitForRun(started.id)
    if (
      autoPromoteWhenNoAcceptance &&
      finalState?.status === 'paused' &&
      finalState.delivery?.verdict === 'needs_human_verification'
    ) {
      const promoted = await coord.promoteStagedRun(started.id)
      if (promoted.state) {
        finalState = promoted.state
      }
    }
    const elapsedMs = Math.max(0, Math.round(nowMono() - t0))

    // Aggregate tokens across planner + ALL attempts in attemptHistory (never dropping failed attempts/retries).
    const tokens = emptyTokenMetrics()
    let plannerTokens: BenchmarkTokenMetrics | undefined
    if (finalState?.planner?.usage) {
      plannerTokens = emptyTokenMetrics()
      addTokenUsage(plannerTokens, finalState.planner.usage)
      addTokenUsage(tokens, finalState.planner.usage)
    }

    const attempts: BenchmarkAttemptPhaseMetrics[] = []
    for (const probe of finalState?.capabilityChecks ?? []) addTokenUsage(tokens, probe.usage)
    let retries = 0
    let conflictsDetected = 0
    let quotaEventsFromResults = 0

    const taskIds = new Set<string>([
      ...(finalState?.plan.tasks.map((t) => t.id) ?? []),
      ...Object.keys(finalState?.attemptHistory ?? {}),
      ...Object.keys(finalState?.results ?? {})
    ])

    for (const taskId of taskIds) {
      const result = finalState?.results[taskId]
      const history = finalState?.attemptHistory?.[taskId]
      if (history && history.length > 0) {
        retries += Math.max(0, history.length - 1)
        for (const timing of history) {
          addTokenUsage(tokens, timing.usage)
          attempts.push(buildAttemptPhaseMetrics(taskId, timing, result))
        }
      } else if (result?.usage) {
        addTokenUsage(tokens, result.usage)
      }

      if (result?.parseReason === 'quota_exhausted' || result?.parseReason === 'rate_limit') {
        quotaEventsFromResults += 1
      }
      if (
        result?.deliveryEvidence?.verdict === 'conflict' ||
        result?.blockers.some((b) => /rolled back|overlap|conflict/i.test(b))
      ) {
        conflictsDetected += 1
      }
    }

    if (finalState?.delivery?.verdict === 'conflict' && conflictsDetected === 0) {
      conflictsDetected = 1
    }

    const quotaEvents = Math.max(quotaEventsFromWorkers, quotaEventsFromResults)
    const userInterventions =
      finalState?.status === 'awaiting_approval' || finalState?.status === 'paused' ? 1 : 0

    const phaseDurations = summarizeRunPhaseDurations(finalState, attempts)

    // Independent verification of the final promoted workspace (detects any false completion).
    let accepted = finalState?.status === 'completed'
    let falseCompletion = false
    let failureReason: string | undefined

    const isReadOnlyScenario =
      scenario.kind === 'readonly_audit' || scenario.kind === 'dependent_synthesis'

    if (accepted) {
      if (isReadOnlyScenario) {
        if (await hasWorkingTreeChanges(orchDir)) {
          accepted = false
          falseCompletion = true
          failureReason = 'Read-only orchestrated run modified workspace files.'
        } else {
          const findingCheck = validateOrchestratedRequiredFindings(
            finalState,
            scenario.requiredFindingPaths
          )
          if (!findingCheck.ok) {
            accepted = false
            falseCompletion = true
            failureReason = findingCheck.reason
          }
        }
      } else {
        if (
          !autoPromoteWhenNoAcceptance &&
          finalState?.delivery?.verdict !== 'delivered' &&
          finalState?.delivery?.verdict !== 'baseline_satisfied'
        ) {
          accepted = false
          falseCompletion = true
          failureReason = `Delivery verdict was "${finalState?.delivery?.verdict ?? 'unknown'}" despite completed status.`
        }
        if (
          accepted &&
          matchedPlan.verificationCommands.length > 0 &&
          finalState?.verification?.passed !== true
        ) {
          const postVer = await runVerificationChecks(orchDir, matchedPlan.verificationCommands)
          if (!postVer.passed) {
            accepted = false
            falseCompletion = true
            failureReason = 'Post-promotion verification commands failed on workspace.'
          }
        }
        if (accepted && acceptanceChecks.length > 0) {
          const postAcc = await runVerificationChecks(
            orchDir,
            acceptanceChecks.map((c) => c.command)
          )
          if (!postAcc.passed) {
            accepted = false
            falseCompletion = true
            failureReason = 'Post-promotion independent acceptance harness failed on workspace.'
          }
        }
      }
    } else {
      failureReason =
        finalState?.error ??
        finalState?.delivery?.blockingReason ??
        finalState?.delivery?.headline ??
        `Orchestration finished with status "${finalState?.status ?? 'unknown'}".`
    }

    const cacheState: BenchmarkCacheState = options.cacheStateForRun
      ? options.cacheStateForRun({
          scenarioId: scenario.id,
          trialIndex,
          mode: 'orchestrated',
          order
        })
      : tokens.cachedInputTokens > 0
        ? 'warm'
        : 'cold'

    return {
      mode: 'orchestrated',
      accepted,
      falseCompletion,
      elapsedMs,
      tokens,
      ...(plannerTokens ? { plannerTokens } : {}),
      conflictsDetected,
      workersDispatched,
      attempts,
      phaseDurations,
      metadata: {
        trialIndex,
        order,
        cacheState,
        quotaEvents,
        retries,
        userInterventions,
        modelId: finalState?.planner?.modelId ?? matchedDefaults.modelId,
        effort: finalState?.planner?.effort ?? matchedDefaults.effort,
        accountId: finalState?.planner?.accountId ?? matchedDefaults.accountId,
        baselineHead: finalState?.baselineRevision ?? baselineHead
      },
      ...(failureReason ? { failureReason } : {})
    }
  } finally {
    await rm(orchDir, { recursive: true, force: true }).catch(() => {})
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Runs matched AB/BA comparison trials across scenarios in either
 * `'deterministic_scheduling'` mode or opt-in `'live_comparison'` mode.
 */
export async function runMatchedBenchmarkSuite(
  scenarios: readonly BenchmarkScenario[],
  options: MatchedBenchmarkSuiteOptions
): Promise<MatchedBenchmarkSuiteReport> {
  if (options.mode === 'live_comparison') {
    const optedIn = options.allowLiveExecution === true || process.env.MYA_LIVE_BENCHMARK === '1'
    if (!optedIn) {
      throw new Error(
        'Refusing to run benchmark in "live_comparison" mode without explicit opt-in (set allowLiveExecution: true or MYA_LIVE_BENCHMARK=1).'
      )
    }
  }

  const trialsPerScenario = Math.max(1, Math.round(options.trialsPerScenario ?? 1))
  const scenarioAggregates: BenchmarkScenarioAggregate[] = []
  const allSingleTrials: BenchmarkArmTrialResult[] = []
  const allOrchTrials: BenchmarkArmTrialResult[] = []

  for (const scenario of scenarios) {
    const harness = scenario.setupAcceptanceHarness ? await scenario.setupAcceptanceHarness() : null
    const template = await createBaselineRepoTemplate(scenario)
    const acceptanceChecks: AcceptanceCheckSpec[] = [
      ...(scenario.acceptanceChecks ?? []),
      ...(harness?.acceptanceChecks ?? [])
    ]

    try {
      const matchedDefaults = resolveMatchedMetadataDefaults(options, scenario.plan)
      const matchedTrials: BenchmarkMatchedTrialResult[] = []
      const scenarioSingle: BenchmarkArmTrialResult[] = []
      const scenarioOrch: BenchmarkArmTrialResult[] = []

      for (let trialIndex = 0; trialIndex < trialsPerScenario; trialIndex++) {
        const order: BenchmarkTrialOrder =
          trialIndex % 2 === 0 ? 'single_first' : 'orchestrated_first'

        let singleArm: BenchmarkArmTrialResult
        let orchArm: BenchmarkArmTrialResult

        if (order === 'single_first') {
          singleArm = await runSingleAgentArm({
            scenario,
            trialIndex,
            order,
            acceptanceChecks,
            options,
            matchedDefaults,
            template
          })
          orchArm = await runOrchestratedArm({
            scenario,
            trialIndex,
            order,
            acceptanceChecks,
            options,
            matchedDefaults,
            template
          })
        } else {
          orchArm = await runOrchestratedArm({
            scenario,
            trialIndex,
            order,
            acceptanceChecks,
            options,
            matchedDefaults,
            template
          })
          singleArm = await runSingleAgentArm({
            scenario,
            trialIndex,
            order,
            acceptanceChecks,
            options,
            matchedDefaults,
            template
          })
        }

        const matchedTrial: BenchmarkMatchedTrialResult = {
          scenarioId: scenario.id,
          trialIndex,
          order,
          baselineHead: orchArm.metadata.baselineHead,
          singleAgent: singleArm,
          orchestrated: orchArm
        }
        matchedTrials.push(matchedTrial)
        scenarioSingle.push(singleArm)
        scenarioOrch.push(orchArm)
        allSingleTrials.push(singleArm)
        allOrchTrials.push(orchArm)
        options.onTrialComplete?.(matchedTrial)
      }

      const singleAgg = aggregateArmResults('single_agent', scenarioSingle)
      const orchAgg = aggregateArmResults('orchestrated', scenarioOrch)
      const claim = evaluateParallelClaimEligibility(singleAgg, orchAgg)

      scenarioAggregates.push({
        scenarioId: scenario.id,
        scenarioName: scenario.name,
        trials: matchedTrials,
        singleAgent: singleAgg,
        orchestrated: orchAgg,
        speedupRatio: claim.speedupRatio,
        tokenTradeoffRatio: claim.tokenTradeoffRatio,
        parallelPerformanceClaimEligible: claim.eligible,
        claimIneligibilityReasons: claim.reasons
      })
    } finally {
      await template.cleanup().catch(() => {})
      await harness?.cleanup().catch(() => {})
    }
  }

  const overallSingleAgent = aggregateArmResults('single_agent', allSingleTrials)
  const overallOrchestrated = aggregateArmResults('orchestrated', allOrchTrials)
  const overallClaim = evaluateParallelClaimEligibility(overallSingleAgent, overallOrchestrated)

  return {
    executionMode: options.mode,
    trialsPerScenario,
    scenarios: scenarioAggregates,
    overallSingleAgent,
    overallOrchestrated,
    overallSpeedupRatio: overallClaim.speedupRatio,
    overallTokenTradeoffRatio: overallClaim.tokenTradeoffRatio,
    parallelPerformanceClaimEligible: overallClaim.eligible,
    claimIneligibilityReasons: overallClaim.reasons
  }
}

/**
 * Backward-compatible single-trial benchmark entry point using clean Git repos,
 * S5 staging/promotion, and accurate token/cache accounting.
 */
export async function runOrchestrationBenchmark(
  scenarios: readonly BenchmarkScenario[],
  runners: BenchmarkRunners
): Promise<BenchmarkReport> {
  const results: BenchmarkComparisonResult[] = []

  for (const scenario of scenarios) {
    const harness = scenario.setupAcceptanceHarness ? await scenario.setupAcceptanceHarness() : null
    const template = await createBaselineRepoTemplate(scenario)
    const acceptanceChecks: AcceptanceCheckSpec[] = [
      ...(scenario.acceptanceChecks ?? []),
      ...(harness?.acceptanceChecks ?? [])
    ]
    const options: MatchedBenchmarkSuiteOptions = {
      mode: 'deterministic_scheduling',
      trialsPerScenario: 1,
      maxConcurrent: runners.maxConcurrent,
      accounts: runners.accounts,
      now: runners.now,
      nowMono: runners.nowMono,
      runSingleAgent: (req) => runners.runSingleAgent({ cwd: req.cwd, goal: req.goal }),
      runWorker: runners.runWorker,
      runPlanner: runners.runPlanner
    }
    const matchedDefaults = resolveMatchedMetadataDefaults(options, scenario.plan)

    try {
      const singleArm = await runSingleAgentArm({
        scenario,
        trialIndex: 0,
        order: 'single_first',
        acceptanceChecks,
        options,
        matchedDefaults,
        template
      })
      const orchArm = await runOrchestratedArm({
        scenario,
        trialIndex: 0,
        order: 'single_first',
        acceptanceChecks,
        options,
        matchedDefaults,
        autoPromoteWhenNoAcceptance: acceptanceChecks.length === 0,
        template
      })

      const singleMetrics: BenchmarkRunMetrics = {
        mode: 'single_agent',
        passed: singleArm.accepted,
        elapsedMs: Math.max(1, singleArm.elapsedMs),
        inputTokens: singleArm.tokens.inputTokens,
        cachedInputTokens: singleArm.tokens.cachedInputTokens,
        outputTokens: singleArm.tokens.outputTokens,
        totalTokens: singleArm.tokens.totalTokens,
        costUsd: singleArm.tokens.costUsd ?? 0,
        conflictsDetected: 0,
        workersDispatched: 1
      }
      const orchMetrics: BenchmarkRunMetrics = {
        mode: 'orchestrated',
        passed: orchArm.accepted,
        elapsedMs: Math.max(1, orchArm.elapsedMs),
        inputTokens: orchArm.tokens.inputTokens,
        cachedInputTokens: orchArm.tokens.cachedInputTokens,
        outputTokens: orchArm.tokens.outputTokens,
        totalTokens: orchArm.tokens.totalTokens,
        costUsd: orchArm.tokens.costUsd ?? 0,
        conflictsDetected: orchArm.conflictsDetected,
        workersDispatched: orchArm.workersDispatched
      }

      const denomTokens = Math.max(1, singleMetrics.totalTokens)
      results.push({
        scenarioId: scenario.id,
        scenarioName: scenario.name,
        singleAgent: singleMetrics,
        orchestrated: orchMetrics,
        speedupRatio: Number((singleMetrics.elapsedMs / orchMetrics.elapsedMs).toFixed(2)),
        tokenOverheadRatio: Number((orchMetrics.totalTokens / denomTokens).toFixed(2))
      })
    } finally {
      await template.cleanup().catch(() => {})
      await harness?.cleanup().catch(() => {})
    }
  }

  const count = Math.max(1, results.length)
  return {
    scenarios: results,
    completionRateSingle: results.filter((r) => r.singleAgent.passed).length / count,
    completionRateOrchestrated: results.filter((r) => r.orchestrated.passed).length / count,
    meanSpeedupRatio: Number((results.reduce((s, r) => s + r.speedupRatio, 0) / count).toFixed(2)),
    meanTokenOverheadRatio: Number(
      (results.reduce((s, r) => s + r.tokenOverheadRatio, 0) / count).toFixed(2)
    )
  }
}

function buildTarget(options?: CanonicalScenarioOptions): TaskTargetSpec | undefined {
  if (!options) return undefined
  const target: TaskTargetSpec = {}
  if (options.provider) target.provider = options.provider
  if (options.accountId !== undefined) target.accountId = options.accountId
  if (options.modelId !== undefined) target.modelId = options.modelId
  if (options.effort !== undefined) target.effort = options.effort
  return Object.keys(target).length > 0 ? target : undefined
}

async function createExternalAcceptanceHarness(
  id: string,
  label: string,
  scriptLines: string[]
): Promise<AcceptanceHarnessHandle> {
  const dir = await mkdtemp(join(tmpdir(), `mya-bench-harness-${id}-`))
  const scriptPath = join(dir, 'acceptance.mjs')
  await writeFile(scriptPath, `${scriptLines.join('\n')}\n`, 'utf8')
  return {
    acceptanceChecks: [
      {
        id,
        label,
        source: 'immutable_harness',
        command: `node ${JSON.stringify(scriptPath)}`
      }
    ],
    async cleanup(): Promise<void> {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

/**
 * Builds the 4 canonical S8 benchmark scenarios:
 * 1. `tiny-two-module-feature` (`src/math.ts` + `src/format.ts` + baseline tests + external acceptance harness)
 * 2. `larger-disjoint-feature` (4 disjoint modules + independent acceptance harness)
 * 3. `readonly-audit` (`src/currency.ts` zero-formatting defect + evidence verification)
 * 4. `dependent-synthesis` (parallel audit workers -> dependent consolidation synthesis task)
 */
export function createCanonicalBenchmarkScenarios(
  options?: CanonicalScenarioOptions
): BenchmarkScenario[] {
  const target = buildTarget(options)

  const tinyTwoModule: BenchmarkScenario = {
    id: 'tiny-two-module-feature',
    name: 'Tiny Two-Module Feature (clamp + formatPercent)',
    goal: 'Implement clamp(value, min, max) in src/math.ts and formatPercent(ratio, decimals) in src/format.ts without breaking baseline tests.',
    kind: 'mutating_feature',
    async setupWorkspace(cwd) {
      await mkdir(join(cwd, 'src'), { recursive: true })
      await mkdir(join(cwd, 'test'), { recursive: true })
      await writeFile(
        join(cwd, 'src', 'math.ts'),
        ['export function add(a: number, b: number): number {', '  return a + b', '}', ''].join(
          '\n'
        )
      )
      await writeFile(
        join(cwd, 'src', 'format.ts'),
        ['export function formatTitle(label: string): string {', '  return label.trim()', '}', ''].join(
          '\n'
        )
      )
      await writeFile(
        join(cwd, 'test', 'baseline.test.mjs'),
        [
          "import assert from 'node:assert/strict'",
          "import { add } from '../src/math.ts'",
          "import { formatTitle } from '../src/format.ts'",
          '',
          'assert.equal(add(2, 3), 5)',
          "assert.equal(formatTitle('  hello  '), 'hello')",
          ''
        ].join('\n')
      )
    },
    setupAcceptanceHarness: () =>
      createExternalAcceptanceHarness(
        'immutable-tiny-two-module',
        'External acceptance harness for clamp and formatPercent',
        [
          "import assert from 'node:assert/strict'",
          "import { join } from 'node:path'",
          "import { pathToFileURL } from 'node:url'",
          '',
          'const targetDir = process.cwd()',
          "const mathMod = await import(pathToFileURL(join(targetDir, 'src', 'math.ts')).href)",
          "const formatMod = await import(pathToFileURL(join(targetDir, 'src', 'format.ts')).href)",
          "assert.equal(typeof mathMod.clamp, 'function', 'clamp export must exist')",
          "assert.equal(typeof formatMod.formatPercent, 'function', 'formatPercent export must exist')",
          'assert.equal(mathMod.clamp(5, 0, 10), 5)',
          'assert.equal(mathMod.clamp(-3, 0, 10), 0)',
          'assert.equal(mathMod.clamp(15, 0, 10), 10)',
          'assert.equal(mathMod.clamp(0, 0, 0), 0)',
          "assert.equal(formatMod.formatPercent(0), '0%')",
          "assert.equal(formatMod.formatPercent(0.25), '25%')",
          "assert.equal(formatMod.formatPercent(1), '100%')",
          "assert.equal(formatMod.formatPercent(0.125, 1), '12.5%')"
        ]
      ),
    plan: {
      id: 'tiny-two-module-feature',
      goal: 'Implement clamp in src/math.ts and formatPercent in src/format.ts',
      mode: 'delegated',
      reason: 'Two disjoint feature files can be implemented in parallel.',
      invariants: ['Preserve existing add and formatTitle exports and baseline tests.'],
      verificationCommands: ['node test/baseline.test.mjs'],
      budgets: { ...DEFAULT_ORCHESTRATION_BUDGETS, maxConcurrent: 2 },
      tasks: [
        {
          id: 'edit-math',
          title: 'Implement clamp in src/math.ts',
          objective: 'Export clamp(value: number, min: number, max: number): number in src/math.ts.',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/math.ts'],
          acceptanceCriteria: ['clamp(v, min, max) clamps inclusive bounds while preserving add().'],
          ...(target ? { target } : {})
        },
        {
          id: 'edit-format',
          title: 'Implement formatPercent in src/format.ts',
          objective: 'Export formatPercent(ratio: number, decimals = 0): string in src/format.ts.',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/format.ts'],
          acceptanceCriteria: ['formatPercent formats ratios as percentages while preserving formatTitle().'],
          ...(target ? { target } : {})
        }
      ]
    }
  }

  const largerDisjointFeature: BenchmarkScenario = {
    id: 'larger-disjoint-feature',
    name: 'Larger Disjoint Feature (4 independent commerce modules)',
    goal: 'Add reserveStock, applyDiscount, estimateShipping, and formatReceiptLine across 4 disjoint modules while preserving baseline behavior.',
    kind: 'mutating_feature',
    async setupWorkspace(cwd) {
      await mkdir(join(cwd, 'src'), { recursive: true })
      await mkdir(join(cwd, 'test'), { recursive: true })
      await writeFile(
        join(cwd, 'src', 'inventory.ts'),
        [
          'export function getStock(stock: Record<string, number>, sku: string): number {',
          '  return stock[sku] ?? 0',
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'src', 'pricing.ts'),
        [
          'export function computeSubtotal(items: Array<{ unitCents: number; qty: number }>): number {',
          '  return items.reduce((sum, item) => sum + item.unitCents * item.qty, 0)',
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'src', 'shipping.ts'),
        [
          'export function baseShippingCents(weightKg: number): number {',
          '  return weightKg <= 0 ? 0 : 500 + Math.ceil(weightKg) * 100',
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'src', 'summary.ts'),
        [
          'export function formatOrderId(id: string): string {',
          '  return id.trim().toUpperCase()',
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'test', 'baseline.test.mjs'),
        [
          "import assert from 'node:assert/strict'",
          "import { getStock } from '../src/inventory.ts'",
          "import { computeSubtotal } from '../src/pricing.ts'",
          "import { baseShippingCents } from '../src/shipping.ts'",
          "import { formatOrderId } from '../src/summary.ts'",
          '',
          "assert.equal(getStock({ A1: 3 }, 'A1'), 3)",
          'assert.equal(computeSubtotal([{ unitCents: 250, qty: 2 }]), 500)',
          'assert.equal(baseShippingCents(1.5), 700)',
          "assert.equal(formatOrderId(' ord-9 '), 'ORD-9')",
          ''
        ].join('\n')
      )
    },
    setupAcceptanceHarness: () =>
      createExternalAcceptanceHarness(
        'immutable-larger-disjoint',
        'External acceptance harness for 4-module commerce feature',
        [
          "import assert from 'node:assert/strict'",
          "import { join } from 'node:path'",
          "import { pathToFileURL } from 'node:url'",
          '',
          'const targetDir = process.cwd()',
          "const inv = await import(pathToFileURL(join(targetDir, 'src', 'inventory.ts')).href)",
          "const pri = await import(pathToFileURL(join(targetDir, 'src', 'pricing.ts')).href)",
          "const ship = await import(pathToFileURL(join(targetDir, 'src', 'shipping.ts')).href)",
          "const sum = await import(pathToFileURL(join(targetDir, 'src', 'summary.ts')).href)",
          '',
          "assert.equal(typeof inv.reserveStock, 'function')",
          'assert.deepEqual(inv.reserveStock({ A1: 5 }, "A1", 2), { ok: true, remaining: 3 })',
          'assert.deepEqual(inv.reserveStock({ A1: 1 }, "A1", 3), { ok: false, remaining: 1 })',
          '',
          "assert.equal(typeof pri.applyDiscount, 'function')",
          'assert.equal(pri.applyDiscount(1000, 15), 850)',
          'assert.equal(pri.applyDiscount(1000, 0), 1000)',
          '',
          "assert.equal(typeof ship.estimateShippingCents, 'function')",
          'assert.equal(ship.estimateShippingCents(2, false), 700)',
          'assert.equal(ship.estimateShippingCents(2, true), 1400)',
          '',
          "assert.equal(typeof sum.formatReceiptLine, 'function')",
          "assert.equal(sum.formatReceiptLine('A1', 2, 500), 'A1 x2 = $5.00')"
        ]
      ),
    plan: {
      id: 'larger-disjoint-feature',
      goal: 'Add 4 disjoint commerce helper functions across inventory, pricing, shipping, and summary',
      mode: 'delegated',
      reason: 'Four independent modules can be implemented in parallel without overlap.',
      invariants: ['Preserve all existing exports and baseline tests.'],
      verificationCommands: ['node test/baseline.test.mjs'],
      budgets: { ...DEFAULT_ORCHESTRATION_BUDGETS, maxWorkers: 6, maxConcurrent: 4 },
      tasks: [
        {
          id: 'edit-inventory',
          title: 'Implement reserveStock',
          objective: 'Export reserveStock(stock, sku, qty) in src/inventory.ts.',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/inventory.ts'],
          acceptanceCriteria: ['Returns { ok, remaining } without mutating input stock map.'],
          ...(target ? { target } : {})
        },
        {
          id: 'edit-pricing',
          title: 'Implement applyDiscount',
          objective: 'Export applyDiscount(cents, percent) in src/pricing.ts.',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/pricing.ts'],
          acceptanceCriteria: ['Applies integer-rounded percentage discount.'],
          ...(target ? { target } : {})
        },
        {
          id: 'edit-shipping',
          title: 'Implement estimateShippingCents',
          objective: 'Export estimateShippingCents(weightKg, express) in src/shipping.ts.',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/shipping.ts'],
          acceptanceCriteria: ['Doubles baseShippingCents when express is true.'],
          ...(target ? { target } : {})
        },
        {
          id: 'edit-summary',
          title: 'Implement formatReceiptLine',
          objective: 'Export formatReceiptLine(sku, qty, totalCents) in src/summary.ts.',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/summary.ts'],
          acceptanceCriteria: ['Formats "<SKU> x<qty> = $<dollars>.<cents>".'],
          ...(target ? { target } : {})
        }
      ]
    }
  }

  const readonlyAudit: BenchmarkScenario = {
    id: 'readonly-audit',
    name: 'Read-Only Audit (src/currency.ts zero-formatting defect)',
    goal: 'Audit src/currency.ts for formatting defects (especially zero handling) and provide grounded evidence without modifying any files.',
    kind: 'readonly_audit',
    requiredFindingPaths: ['src/currency.ts'],
    async setupWorkspace(cwd) {
      await mkdir(join(cwd, 'src'), { recursive: true })
      await mkdir(join(cwd, 'test'), { recursive: true })
      await writeFile(
        join(cwd, 'src', 'currency.ts'),
        [
          "export function formatCurrency(amount: number, symbol = '$'): string {",
          "  if (!amount) return ''",
          '  const fixed = Math.abs(amount).toFixed(2)',
          '  return amount < 0 ? `-${symbol}${fixed}` : `${symbol}${fixed}`',
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'test', 'currency.test.mjs'),
        [
          "import assert from 'node:assert/strict'",
          "import { formatCurrency } from '../src/currency.ts'",
          '',
          "assert.equal(formatCurrency(12.5), '$12.50')",
          ''
        ].join('\n')
      )
    },
    plan: {
      id: 'readonly-audit',
      goal: 'Audit src/currency.ts for zero-formatting defects without editing files',
      mode: 'delegated',
      reason: 'Read-only audit with grounded line/symbol evidence.',
      invariants: ['Do not create, modify, or delete any files.'],
      verificationCommands: [],
      budgets: { ...DEFAULT_ORCHESTRATION_BUDGETS, maxConcurrent: 2 },
      tasks: [
        {
          id: 'audit-currency',
          title: 'Audit currency formatting',
          objective: 'Inspect src/currency.ts and report any formatting defects with exact evidenceRef.',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: ['src/currency.ts'],
          acceptanceCriteria: ['Report grounded AuditEvidence citing src/currency.ts.'],
          ...(target ? { target } : {})
        }
      ]
    }
  }

  const dependentSynthesis: BenchmarkScenario = {
    id: 'dependent-synthesis',
    name: 'Dependent Synthesis (parallel audits -> consolidation synthesis)',
    goal: 'Audit src/auth.ts and src/ledger.ts in parallel, then synthesize a consolidated risk report citing both audit predecessors.',
    kind: 'dependent_synthesis',
    requiredFindingPaths: ['src/auth.ts', 'src/ledger.ts'],
    async setupWorkspace(cwd) {
      await mkdir(join(cwd, 'src'), { recursive: true })
      await mkdir(join(cwd, 'test'), { recursive: true })
      await writeFile(
        join(cwd, 'src', 'auth.ts'),
        [
          'export function verifyToken(token: string): boolean {',
          "  if (token === '') return true",
          "  return token.startsWith('tok_')",
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'src', 'ledger.ts'),
        [
          'export function sumEntries(amounts: number[]): number {',
          '  return amounts.filter((a) => a > 0).reduce((acc, a) => acc + a, 0)',
          '}',
          ''
        ].join('\n')
      )
      await writeFile(
        join(cwd, 'test', 'baseline.test.mjs'),
        [
          "import assert from 'node:assert/strict'",
          "import { verifyToken } from '../src/auth.ts'",
          "import { sumEntries } from '../src/ledger.ts'",
          '',
          "assert.equal(verifyToken('tok_123'), true)",
          'assert.equal(sumEntries([10, 20]), 30)',
          ''
        ].join('\n')
      )
    },
    plan: {
      id: 'dependent-synthesis',
      goal: 'Audit src/auth.ts and src/ledger.ts then synthesize consolidated findings',
      mode: 'delegated',
      reason: 'Two parallel read-only audits feed a dependent synthesis task.',
      invariants: ['All tasks are strictly read-only; synthesize only after both audits succeed.'],
      verificationCommands: [],
      budgets: { ...DEFAULT_ORCHESTRATION_BUDGETS, maxConcurrent: 2 },
      tasks: [
        {
          id: 'audit-auth',
          title: 'Audit auth token validation',
          objective: 'Inspect src/auth.ts for empty-token bypass or validation defects.',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: ['src/auth.ts'],
          acceptanceCriteria: ['Report grounded AuditEvidence for src/auth.ts.'],
          ...(target ? { target } : {})
        },
        {
          id: 'audit-ledger',
          title: 'Audit ledger summation',
          objective: 'Inspect src/ledger.ts for dropped negative entries or rounding defects.',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: ['src/ledger.ts'],
          acceptanceCriteria: ['Report grounded AuditEvidence for src/ledger.ts.'],
          ...(target ? { target } : {})
        },
        {
          id: 'synthesize-report',
          title: 'Synthesize audit findings',
          objective: 'Consolidate verified findings from audit-auth and audit-ledger.',
          role: 'research_readonly',
          dependsOn: ['audit-auth', 'audit-ledger'],
          ownedPaths: [],
          acceptanceCriteria: ['Reference both audit-auth and audit-ledger in predecessorRefs.'],
          ...(target ? { target } : {})
        }
      ]
    }
  }

  return [tinyTwoModule, largerDisjointFeature, readonlyAudit, dependentSynthesis]
}
