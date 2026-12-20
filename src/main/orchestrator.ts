import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import type { ProviderId } from '../shared/models.ts'
import {
  DEFAULT_ORCHESTRATION_BUDGETS,
  applyLiveActivity,
  buildWorkerPrompt,
  compactOrchestratorSummary,
  computePlanDigest,
  computeTaskBindingsDigest,
  isExplicitEditOrDelegationGoal,
  normalizeTokenUsage,
  parseOrchestratorPlanJson,
  parseWorkerResultJson,
  validatePlan,
  type AttemptPhaseTimings,
  type CommandAuthority,
  type DeliveryEvidence,
  type LiveActivityEvent,
  type OrchestrationApproveOptions,
  type OrchestrationPlan,
  type OrchestrationRunState,
  type OrchestrationTaskSpec,
  type ProjectVerificationProfile,
  type RunDeliverySummary,
  type TaskResult,
  type TaskTargetOverride,
  type TokenUsageSummary,
  type VerificationCheckSummary
} from '../shared/orchestration.ts'
import {
  defaultExecutionConfig,
  resolveExecutionTarget,
  type AgentExecutionConfig
} from '../shared/routing.ts'
import type { ExecutionPool, LockMode } from './executionPool.ts'
import type { OrchestrationStore } from './orchestrationStore.ts'
import { cleanupStagingArtifacts, promoteStagedPatch, resumePromotion } from './patchPromoter.ts'
import {
  allocateTaskWorkspace,
  collectAndValidateTaskPatch,
  discardTaskWorkspace,
  inspectProjectForEdits,
  type TaskPatchArtifact,
  type TaskWorkspaceHandle
} from './taskWorkspace.ts'
import {
  collectAuditFileSnippets,
  runVerificationChecks,
  validateReadOnlyEvidence,
  verifyIntegratedPatches,
  type AcceptanceCheckSpec,
  type ProfileAcceptanceRunner,
  type StagedPatchFileOp,
  type WorkspaceSnapshot
} from './verificationGate.ts'

export interface WorkerRunRequest {
  runId: string
  task: OrchestrationTaskSpec
  prompt: string
  cwd: string
  account: ProviderAccountRecord
  provider: ProviderId
  modelId: string | null
  effort: string | null
  signal: AbortSignal
  onActivity?: (event: LiveActivityEvent) => void
}

export interface WorkerRunResponse {
  ok: boolean
  outputText: string
  finalResponseText?: string
  finalResultIssue?: string
  toolReads?: Array<{ tool: string; paths: string[]; ok: boolean }>
  aborted?: boolean
  cleanupConfirmed?: boolean
  error?: string
  errorCode?: string
  isRateLimit?: boolean
  rateLimitResetAt?: number
  resolvedModel?: string | null
  usage?: TokenUsageSummary
}

export type PlannerRunResult =
  | string
  | {
      text: string
      usage?: TokenUsageSummary
      resolvedModel?: string | null
    }

export interface PlannerRunRequest {
  runId: string
  goal: string
  cwd: string
  account: ProviderAccountRecord
  provider: ProviderId
  modelId: string | null
  effort?: string | null
  prompt: string
  signal: AbortSignal
  onActivity?: (event: LiveActivityEvent) => void
}

export interface StartOrchestrationParams {
  chatId: string
  cwd: string
  goal: string
  plan?: OrchestrationPlan
  orchestratorConfig?: AgentExecutionConfig
  workerDefaultConfig?: AgentExecutionConfig
  requireApproval?: boolean
  defaultVerificationCommands?: string[]
  acceptanceChecks?: AcceptanceCheckSpec[]
  acceptanceProfile?: ProjectVerificationProfile
  autoPromoteVerifiedEdits?: boolean
}

export interface OrchestratorDeps {
  pool: ExecutionPool
  listAccounts: () => Promise<ProviderAccountRecord[]>
  markAccountRateLimited?: (accountId: string, resetAt: number, message?: string) => Promise<void>
  checkpointStore?: OrchestrationStore
  runAcceptanceProfile?: ProfileAcceptanceRunner
  validateAcceptanceProfile?: (cwd: string, profile: ProjectVerificationProfile) => Promise<void>
  getInboxAttemptFloor?: (runId: string, taskId: string) => Promise<number>
  onTaskLifecycle?: (event: {
    phase: 'start' | 'end'
    runId: string
    attemptId: string
    attemptNumber?: number
    provider?: ProviderId
    chatId: string
    cwd: string
    task: OrchestrationTaskSpec
    accountId: string
    accountLabel: string
    createdAt?: number
    result?: TaskResult
  }) => Promise<void> | void
  getAgentRoutings?: () => Promise<Record<string, AgentExecutionConfig>>
  defaultAccountByProvider?: () => Promise<Partial<Record<ProviderId, string>>>
  runWorker: (req: WorkerRunRequest) => Promise<WorkerRunResponse>
  runPlanner?: (req: PlannerRunRequest) => Promise<PlannerRunResult>
  snapshotFiles?: (cwd: string) => Promise<WorkspaceSnapshot>
  runChecks?: (
    cwd: string,
    commands: readonly string[],
    signal?: AbortSignal
  ) => Promise<{ passed: boolean; checks: VerificationCheckSummary[] }>
  emitState?: (state: OrchestrationRunState) => void
  stagingRoot?: string
  checkWorkerCapability?: (req: {
    runId: string
    account: ProviderAccountRecord
    provider: ProviderId
    modelId?: string | null
    role: OrchestrationTaskSpec['role']
    cwd: string
    signal: AbortSignal
  }) => Promise<{
    supported: boolean
    reason?: string
    enforcedIsolation?: boolean
    usage?: TokenUsageSummary
    probeMs?: number
    retryable?: boolean
    cleanupConfirmed?: boolean
  }>
  now?: () => number
  nowMono?: () => number
  uuid?: () => string
}

interface StagedBundleFile {
  runId: string
  baselineHead: string
  files: StagedPatchFileOp[]
  acceptanceProfile?: ProjectVerificationProfile
  acceptanceChecks?: DeliveryEvidence['acceptanceChecks']
}

interface ActiveAttemptContext {
  task: OrchestrationTaskSpec
  attemptId: string
  attemptNumber: number
  accountId: string
  accountLabel: string
  provider: ProviderId
  modelId: string | null
  startStarted: boolean
  timings: AttemptPhaseTimings
}

interface ActiveOrchestration {
  state: OrchestrationRunState
  abortController: AbortController
  approvalResolver?: (approved: boolean) => void
  completionPromise: Promise<OrchestrationRunState>
  collectedPatches: Map<string, TaskPatchArtifact>
  baselineCheckCache: Map<string, { passed: boolean; summary: string }>
  baselineProbePromise?: Promise<boolean>
  acceptanceChecks?: AcceptanceCheckSpec[]
  autoPromoteVerifiedEdits?: boolean
  requireApproval?: boolean
  activeWorkers: Map<string, ActiveAttemptContext>
  workerPromises: Set<Promise<unknown>>
  latestAttemptByTask: Map<string, number>
  cleanupUnconfirmed: boolean
  stopPromise?: Promise<boolean>
}

class CheckpointWriteError extends Error {
  constructor(cause: unknown) {
    super('Could not save the mission checkpoint. Check storage access and available disk space.', { cause })
  }
}

const NON_RETRYABLE_ERROR_CODES = new Set([
  'quota',
  'rate_limit',
  'invalid_credentials',
  'scope_denied',
  'capability_unsupported',
  'capability_retryable',
  'aborted'
])

function canonicalCwdIdentity(cwd: string): string {
  const fallback = resolve(cwd)
  let canonical = fallback
  try {
    canonical = realpathSync.native(fallback)
  } catch {
    // Keep resolved path when target does not yet exist.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

function dedupeCommands(commands: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of commands) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function buildInitialAuthority(
  plan: OrchestrationPlan,
  cwd: string,
  requireApproval: boolean | undefined,
  defaultVerificationCommands: readonly string[] | undefined,
  revision = 1
): CommandAuthority {
  return {
    mode: requireApproval ? 'reviewed_plan' : 'allowlist',
    approvedCommands: requireApproval ? [] : dedupeCommands(defaultVerificationCommands ?? []),
    cwdIdentity: canonicalCwdIdentity(cwd),
    planDigest: computePlanDigest(plan, cwd),
    taskBindingsDigest: computeTaskBindingsDigest(plan),
    approvalRevision: revision
  }
}

function isApproveOptions(
  arg: Record<string, TaskTargetOverride> | OrchestrationApproveOptions | undefined
): arg is OrchestrationApproveOptions {
  if (!arg || typeof arg !== 'object') return false
  if ('expectedPlanDigest' in arg || 'approvalRevision' in arg) return true
  if ('taskOverrides' in arg) {
    const candidate = (arg as OrchestrationApproveOptions).taskOverrides
    if (candidate === undefined) return true
    if (
      candidate &&
      typeof candidate === 'object' &&
      !('provider' in candidate || 'accountId' in candidate || 'modelId' in candidate || 'effort' in candidate)
    ) {
      return true
    }
  }
  return false
}

function classifyFailureCode(resp: {
  errorCode?: string
  error?: string
  isRateLimit?: boolean
  aborted?: boolean
}): string {
  if (resp.errorCode && resp.errorCode.trim()) return resp.errorCode.trim().toLowerCase()
  if (resp.isRateLimit) return 'rate_limit'
  if (resp.aborted) return 'aborted'
  const msg = resp.error ?? ''
  if (/\b(quota|insufficient_quota|billing|rate[- ]?limit|429)\b/i.test(msg)) return 'quota'
  if (/\b(unauthorized|401|invalid[- ]?(?:api[- ]?key|credentials?|token)|not signed in|not logged in)\b/i.test(msg)) {
    return 'invalid_credentials'
  }
  if (/\b(scope[- ]?denied|outside owned|permission denied|access is denied|eperm|eacces)\b/i.test(msg)) {
    return 'scope_denied'
  }
  if (/\b(capability[- ]?unsupported|unsupported role)\b/i.test(msg)) {
    return 'capability_unsupported'
  }
  if (/\b(abort|aborted|cancelled|canceled)\b/i.test(msg)) return 'aborted'
  return 'provider_error'
}

function isTaskAccepted(res: TaskResult | undefined): boolean {
  return Boolean(res && res.status === 'completed' && res.accepted === true)
}

function hasMutatingTasks(plan: OrchestrationPlan): boolean {
  return plan.tasks.some((t) => t.role !== 'research_readonly')
}

function lockModeForRole(role: OrchestrationTaskSpec['role'], ownedPaths: string[]): LockMode {
  if (role === 'research_readonly') return 'read'
  if (role === 'workspace_edit' && ownedPaths.length > 0) return 'write_disjoint'
  return 'write_exclusive'
}

function defaultTimeoutForRole(role: OrchestrationTaskSpec['role']): number {
  return role === 'research_readonly' ? 180_000 : 300_000
}

function isValidCommandAuthority(
  authority: CommandAuthority | undefined,
  plan: OrchestrationPlan,
  cwd: string,
  profile?: ProjectVerificationProfile
): { ok: true; authority: CommandAuthority } | { ok: false; reason: string } {
  if (!authority) {
    return { ok: false, reason: 'Missing command authority for run.' }
  }
  if (authority.cwdIdentity !== canonicalCwdIdentity(cwd)) {
    return { ok: false, reason: 'Command authority workspace identity does not match live cwd.' }
  }
  if (authority.planDigest !== computePlanDigest(plan, cwd)) {
    return { ok: false, reason: 'Command authority plan digest is stale against live plan.' }
  }
  if (authority.taskBindingsDigest !== computeTaskBindingsDigest(plan)) {
    return { ok: false, reason: 'Command authority task bindings digest is stale.' }
  }
  if (authority.mode === 'reviewed_plan' && authority.approvedAt === undefined) {
    return { ok: false, reason: 'Reviewed plan has not been explicitly approved.' }
  }
  const bound = authority.acceptanceProfile
  if (bound?.id !== profile?.id || bound?.revision !== profile?.revision || bound?.sha256 !== profile?.sha256 ||
      (profile && authority.mode !== 'reviewed_plan')) {
    return { ok: false, reason: 'Command authority does not match the selected verification profile.' }
  }
  return { ok: true, authority }
}

function patchFilePath(stagingRoot: string, runId: string, taskId: string): string {
  return join(stagingRoot, runId, 'patches', `${taskId}.json`)
}

async function persistTaskPatchArtifact(
  stagingRoot: string,
  runId: string,
  patch: TaskPatchArtifact
): Promise<void> {
  const dir = join(stagingRoot, runId, 'patches')
  await mkdir(dir, { recursive: true })
  await writeFile(patchFilePath(stagingRoot, runId, patch.taskId), JSON.stringify(patch), 'utf8')
}

async function loadTaskPatchArtifact(
  stagingRoot: string,
  runId: string,
  taskId: string,
  expectedBaseline: string | undefined
): Promise<TaskPatchArtifact | null> {
  try {
    const raw = await readFile(patchFilePath(stagingRoot, runId, taskId), 'utf8')
    const parsed = JSON.parse(raw) as TaskPatchArtifact
    if (
      !parsed ||
      parsed.runId !== runId ||
      parsed.taskId !== taskId ||
      !Array.isArray(parsed.files) ||
      (expectedBaseline && parsed.baselineHead !== expectedBaseline)
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function buildPlannerPrompt(
  goal: string,
  availableAgents: string[],
  defaultChecks: string[]
): string {
  const hostNote =
    process.platform === 'win32'
      ? 'Host OS: Windows (cmd.exe / PowerShell). Do NOT use single-quoted POSIX globs in verificationCommands.'
      : `Host OS: ${process.platform}.`
  return [
    '# ORCHESTRATOR PLANNING (READ-ONLY)',
    `User Goal: ${goal}`,
    hostNote,
    availableAgents.length > 0
      ? `Configured Named Agents: ${availableAgents.join(', ')}`
      : 'No custom named agents; assign provider ("claude" | "codex" | "gemini") per task.',
    defaultChecks.length > 0
      ? `Default Verification Commands: ${defaultChecks.join(' ; ')}`
      : '',
    'Return ONLY a JSON block deciding whether direct execution suffices ("mode": "direct") or bounded delegation improves outcomes ("mode": "delegated").',
    'Rules: Keep maxWorkers <= 6. Mutating tasks in the same wave MUST have non-overlapping ownedPaths. Read-only tasks use role "research_readonly". For read-only audit/research goals with no edits, set "verificationCommands": []. Only include real project test/lint/typecheck/build commands.',
    '```json',
    '{',
    '  "mode": "direct | delegated",',
    '  "reason": "why",',
    '  "invariants": ["constraints every worker must obey"],',
    '  "verificationCommands": ["npm test"],',
    '  "tasks": [',
    '    {',
    '      "id": "t1",',
    '      "title": "Short title",',
    '      "objective": "Bounded goal",',
    '      "role": "research_readonly | workspace_edit | workspace_edit_and_shell",',
    '      "dependsOn": [],',
    '      "ownedPaths": ["src/path"],',
    '      "acceptanceCriteria": ["criteria"],',
    '      "target": { "provider": "codex", "agentName": "optional" }',
    '    }',
    '  ]',
    '}',
    '```'
  ]
    .filter(Boolean)
    .join('\n\n')
}

export interface OrchestratorCoordinator {
  initFromStore(): Promise<void>
  startRun(params: StartOrchestrationParams): OrchestrationRunState
  resumeRun(runId: string): Promise<OrchestrationRunState | null>
  waitForRun(runId: string): Promise<OrchestrationRunState | null>
  approveRun(
    runId: string,
    taskOverridesOrOpts?: Record<string, TaskTargetOverride> | OrchestrationApproveOptions
  ): boolean
  approveRunChecked(
    runId: string,
    opts?: OrchestrationApproveOptions
  ): { ok: boolean; error?: string }
  promoteStagedRun(
    runId: string
  ): Promise<{ ok: boolean; state?: OrchestrationRunState; error?: string }>
  discardStagedRun(
    runId: string
  ): Promise<{ ok: boolean; state?: OrchestrationRunState; error?: string }>
  cancelRun(runId: string): boolean
  cancelRunAsync(runId: string, timeoutMs?: number): Promise<boolean>
  pauseRun(runId: string, timeoutMs?: number): Promise<boolean>
  pauseAllActive(timeoutMs?: number): Promise<void>
  cancelAllActive(timeoutMs?: number): Promise<void>
  flushCheckpoints(): Promise<void>
  getRun(runId: string): OrchestrationRunState | null
  listRuns(chatId?: string): OrchestrationRunState[]
}

export function createOrchestratorCoordinator(deps: OrchestratorDeps): OrchestratorCoordinator {
  const runs = new Map<string, ActiveOrchestration>()
  const routingCursors = new Map<string, number>()
  const now = deps.now ?? Date.now
  const nowMono = deps.nowMono ?? (() => performance.now())
  const uuid = deps.uuid ?? randomUUID
  const stagingRoot = deps.stagingRoot ?? join(tmpdir(), 'mya-orch-staging')
  const runChecks =
    deps.runChecks ?? ((cwd, cmds, signal) => runVerificationChecks(cwd, cmds, { signal }))
  let pendingCheckpoint = Promise.resolve()

  const lastLiveEmit = new Map<string, number>()
  const emittedEndEvents = new Set<string>()

  const makeOrchestration = (
    state: OrchestrationRunState,
    extra?: Partial<
      Pick<
        ActiveOrchestration,
        'acceptanceChecks' | 'autoPromoteVerifiedEdits' | 'requireApproval'
      >
    >
  ): ActiveOrchestration => ({
    state,
    abortController: new AbortController(),
    completionPromise: Promise.resolve(state),
    collectedPatches: new Map(),
    baselineCheckCache: new Map(),
    activeWorkers: new Map(),
    workerPromises: new Set(),
    latestAttemptByTask: new Map(),
    cleanupUnconfirmed: Boolean(state.cleanupRequiredReason),
    ...(state.acceptanceProfile ? {
      acceptanceChecks: [{
        id: state.acceptanceProfile.id,
        label: state.acceptanceProfile.label,
        source: 'immutable_harness' as const,
        profile: state.acceptanceProfile
      }]
    } : {}),
    ...extra
  })

  const findBlockingCleanupOnCwd = (cwd: string, excludeRunId?: string): string | null => {
    const target = canonicalCwdIdentity(cwd)
    for (const orch of runs.values()) {
      if (orch.state.id === excludeRunId) continue
      if (canonicalCwdIdentity(orch.state.cwd) !== target) continue
      if (orch.state.cleanupRequiredReason) {
        return orch.state.cleanupRequiredReason
      }
    }
    return null
  }

  const recordLiveActivity = (
    orch: ActiveOrchestration,
    key: string,
    ev: LiveActivityEvent
  ): void => {
    orch.state.liveActivity ??= {}
    orch.state.liveActivity[key] = applyLiveActivity(orch.state.liveActivity[key], ev, now())
    const isDelta = ev.type === 'thinking_delta'
    const currentMs = now()
    const prevEmit = lastLiveEmit.get(orch.state.id) ?? 0
    if (!isDelta || currentMs - prevEmit >= 120) {
      lastLiveEmit.set(orch.state.id, currentMs)
      const snap = structuredClone(orch.state)
      deps.emitState?.(snap)
      deps.checkpointStore?.saveTelemetry(snap)
    }
  }

  const publish = (orch: ActiveOrchestration): void => {
    const snap = structuredClone(orch.state)
    deps.emitState?.(snap)
    deps.checkpointStore?.saveTelemetry(snap)
  }

  const publishAndFlush = async (orch: ActiveOrchestration): Promise<void> => {
    const store = deps.checkpointStore
    const snap = structuredClone(orch.state)
    if (store) {
      // Enqueue immediately so pending telemetry is discarded before it can overtake this snapshot.
      const write = store.saveRun(snap)
      pendingCheckpoint = Promise.allSettled([pendingCheckpoint, write]).then(() => {})
      try {
        await write
      } catch (err) {
        throw new CheckpointWriteError(err)
      }
    }
    deps.emitState?.(structuredClone(orch.state))
  }

  const projectTerminalAttempt = async (
    orch: ActiveOrchestration,
    spec: OrchestrationTaskSpec,
    timings: AttemptPhaseTimings,
    result?: TaskResult
  ): Promise<void> => {
    const inbox = timings.inbox
    if (!inbox?.result || timings.inboxProjectedAt !== undefined || !deps.onTaskLifecycle) return
    const key = `${orch.state.id}::${spec.id}::${timings.attemptId}`
    if (emittedEndEvents.has(key)) return
    emittedEndEvents.add(key)
    try {
      await deps.onTaskLifecycle({
        phase: 'end',
        runId: orch.state.id,
        attemptId: timings.attemptId,
        attemptNumber: timings.attemptNumber,
        provider: inbox.provider,
        chatId: orch.state.chatId,
        cwd: orch.state.cwd,
        createdAt: inbox.startedAt,
        task: spec,
        accountId: inbox.accountId,
        accountLabel: inbox.accountLabel,
        result: result ?? {
          ...inbox.result,
          taskId: spec.id,
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: '',
          durationMs: timings.executionMs ?? 0,
          attemptId: timings.attemptId,
          attemptNumber: timings.attemptNumber
        }
      })
    } catch (err) {
      console.error('[orchestrator] Inbox projection is pending:', err)
      return
    } finally {
      emittedEndEvents.delete(key)
    }
    timings.inboxProjectedAt = now()
    await publishAndFlush(orch)
  }

  const emitLifecycleEndOnce = async (
    orch: ActiveOrchestration,
    spec: OrchestrationTaskSpec,
    attemptId: string,
    attemptNumber: number,
    accountId: string,
    accountLabel: string,
    provider: ProviderId,
    result: TaskResult
  ): Promise<void> => {
    const timings = orch.state.attemptHistory?.[spec.id]?.find((item) => item.attemptId === attemptId)
    if (!timings || timings.inboxProjectedAt !== undefined) return
    timings.outcome = result.status
    timings.completedAt ??= now()
    timings.inbox = {
      provider,
      accountId,
      accountLabel,
      startedAt: timings.inbox?.startedAt ?? timings.spawnedAt ?? now(),
      result: {
        status: result.status,
        accepted: result.accepted,
        summary: result.summary.slice(0, 2_000),
        parseReason: result.parseReason?.slice(0, 500)
      }
    }
    if (result.attemptNumber === undefined) result.attemptNumber = attemptNumber
    await publishAndFlush(orch)
    await projectTerminalAttempt(orch, spec, timings, result)
  }

  const recordAttemptTimings = (
    orch: ActiveOrchestration,
    taskId: string,
    timings: AttemptPhaseTimings
  ): void => {
    orch.state.attemptHistory ??= {}
    orch.state.attemptHistory[taskId] ??= []
    const entries = orch.state.attemptHistory[taskId]!
    const idx = entries.findIndex((entry) => entry.attemptId === timings.attemptId)
    if (idx < 0) entries.push({ ...timings })
    else Object.assign(entries[idx]!, timings)
  }

  const resolveTaskConfig = (
    spec: OrchestrationTaskSpec,
    routings: Record<string, AgentExecutionConfig>,
    fallbackProvider: ProviderId
  ): AgentExecutionConfig => {
    if (spec.target?.agentName) {
      const needle = spec.target.agentName.trim().toLowerCase()
      for (const [pathKey, cfg] of Object.entries(routings)) {
        const normalizedKey = pathKey.replace(/\\/g, '/').toLowerCase()
        const stem = basename(normalizedKey, '.md')
        if (stem === needle || normalizedKey === needle) {
          return {
            ...cfg,
            ...(spec.target.provider ? { provider: spec.target.provider } : {}),
            ...(spec.target.accountId ? { accountMode: 'specific', accountId: spec.target.accountId } : {}),
            ...(spec.target.modelId ? { modelId: spec.target.modelId } : {}),
            ...(spec.target.effort ? { effort: spec.target.effort as AgentExecutionConfig['effort'] } : {})
          }
        }
      }
    }

    const provider = spec.target?.provider ?? fallbackProvider
    if (spec.target?.accountId) {
      return {
        provider,
        accountMode: 'specific',
        accountId: spec.target.accountId,
        modelId: spec.target.modelId ?? null,
        effort: (spec.target.effort as AgentExecutionConfig['effort']) ?? 'auto',
        allowPaidApiFallback: false
      }
    }
    return {
      ...defaultExecutionConfig(provider),
      modelId: spec.target?.modelId ?? null,
      effort: (spec.target?.effort as AgentExecutionConfig['effort']) ?? 'auto'
    }
  }

  const checkBaselineSatisfied = async (orch: ActiveOrchestration): Promise<boolean> => {
    if (!orch.acceptanceChecks || orch.acceptanceChecks.length === 0) return false
    if (!orch.state.baselineRevision) return false
    if (!orch.baselineProbePromise) {
      const probeRunId = `${orch.state.id}-baseline-probe`
      orch.baselineProbePromise = verifyIntegratedPatches({
        projectRoot: orch.state.cwd,
        baselineHead: orch.state.baselineRevision,
        stagingRoot,
        runId: probeRunId,
        patches: [],
        approvedCommands: [],
        acceptanceChecks: orch.acceptanceChecks,
        runAcceptanceProfile: deps.runAcceptanceProfile,
        baselineCheckCache: orch.baselineCheckCache,
        signal: orch.abortController.signal
      })
        .then((res) => res.deliveryEvidence.verdict === 'baseline_satisfied')
        .catch(() => false)
        .finally(async () => {
          await rm(join(stagingRoot, probeRunId), { recursive: true, force: true }).catch(() => {})
        })
    }
    return orch.baselineProbePromise
  }

  const executeTask = async (
    orch: ActiveOrchestration,
    spec: OrchestrationTaskSpec,
    routings: Record<string, AgentExecutionConfig>,
    defaultProvider: ProviderId,
    runDeadlineMs: number
  ): Promise<TaskResult> => {
    const startMs = now()
    const acceptedDepResults = spec.dependsOn
      .map((depId) => orch.state.results[depId])
      .filter((r): r is TaskResult => isTaskAccepted(r))
    const acceptedDepIds = acceptedDepResults.map((r) => r.taskId)

    const maxRepairAttempts = Math.min(1, spec.maxRetries ?? 1)
    const maxRateFailovers = 3
    const timeoutMs = spec.timeoutMs ?? defaultTimeoutForRole(spec.role)
    const cooldownOverrides = new Map<string, { resetAt: number; message?: string }>()

    let repairAttempts = 0
    let rateFailovers = 0
    let repairDiagnostic: string | null = null

    for (;;) {
      const baseAccounts = await deps.listAccounts()
      const accounts = baseAccounts.map((acc) => {
        const ov = cooldownOverrides.get(acc.id)
        return ov ? { ...acc, rateLimit: ov } : acc
      })
      const defaultByProvider = deps.defaultAccountByProvider
        ? await deps.defaultAccountByProvider()
        : {}
      const config = resolveTaskConfig(spec, routings, defaultProvider)
      const routed = resolveExecutionTarget(config, accounts, {
        now: now(),
        cursorMap: routingCursors,
        defaultAccountByProvider: defaultByProvider
      })

      if (!routed.ok) {
        const isQuota = rateFailovers > 0 || /rate limit|quota/i.test(routed.error)
        const failRes: TaskResult = {
          taskId: spec.id,
          status: 'failed',
          summary: routed.error,
          changedFiles: [],
          verificationEvidence: [],
          blockers: [routed.error],
          handoffNotes: routed.error,
          durationMs: now() - startMs,
          accepted: false,
          ...(isQuota ? { parseReason: 'quota_exhausted' } : {})
        }
        orch.state.results[spec.id] = failRes
        orch.state.taskStatuses[spec.id] = 'failed'
        await publishAndFlush(orch)
        return failRes
      }

      if (orch.abortController.signal.aborted || orch.state.cancelRequestedAt !== undefined) {
        const cancelRes: TaskResult = {
          taskId: spec.id,
          status: 'cancelled',
          summary: 'Cancelled before worker started.',
          changedFiles: [],
          verificationEvidence: [],
          blockers: ['Cancelled'],
          handoffNotes: '',
          accountId: routed.account.id,
          accountLabel: routed.account.label,
          provider: routed.provider,
          modelId: routed.modelId,
          durationMs: now() - startMs,
          accepted: false
        }
        orch.state.results[spec.id] = cancelRes
        orch.state.taskStatuses[spec.id] = 'cancelled'
        await publishAndFlush(orch)
        return cancelRes
      }

      const attemptNumber =
        Math.max(
          ...(orch.state.attemptHistory?.[spec.id] ?? []).map((attempt) => attempt.attemptNumber),
          orch.state.results[spec.id]?.attemptNumber ?? 0,
          orch.latestAttemptByTask.get(spec.id) ?? 0,
          await deps.getInboxAttemptFloor?.(orch.state.id, spec.id) ?? 0
        ) + 1
      orch.latestAttemptByTask.set(spec.id, attemptNumber)
      const attemptId = `a${attemptNumber}`

      const timings: AttemptPhaseTimings = {
        attemptNumber,
        attemptId,
        reservedAt: now(),
        ...(orch.state.authority?.approvedAt !== undefined
          ? { approvedAt: orch.state.authority.approvedAt }
          : {})
      }
      recordAttemptTimings(orch, spec.id, timings)
      await publishAndFlush(orch)

      if (deps.checkWorkerCapability) {
        const cap = await deps.checkWorkerCapability({
          runId: orch.state.id,
          account: routed.account,
          provider: routed.provider,
          modelId: routed.modelId,
          role: spec.role,
          cwd: orch.state.cwd,
          signal: orch.abortController.signal
        })
        const capUsage = normalizeTokenUsage(cap.usage)
        if (cap.cleanupConfirmed === false) {
          orch.cleanupUnconfirmed = true
          orch.state.cleanupRequiredReason ??= 'The worker capability probe did not confirm process cleanup.'
        }
        if (cap.probeMs !== undefined || capUsage) {
          orch.state.capabilityChecks ??= []
          orch.state.capabilityChecks.push({
            provider: routed.provider,
            role: spec.role,
            durationMs: cap.probeMs ?? 0,
            supported: cap.supported,
            ...(capUsage ? { usage: capUsage } : {})
          })
        }
        if (!cap.supported || cap.cleanupConfirmed === false ||
            (spec.role !== 'research_readonly' && cap.enforcedIsolation === false)) {
          const reason =
            cap.reason?.trim() ||
            `Selected worker (${routed.provider} / ${routed.account.label}) does not support role "${spec.role}".`
          timings.completedAt = now()
          timings.outcome = 'blocked'
          recordAttemptTimings(orch, spec.id, timings)
          const blockedRes: TaskResult = {
            taskId: spec.id,
            status: 'blocked',
            summary: reason,
            changedFiles: [],
            verificationEvidence: [],
            blockers: [reason],
            handoffNotes: '',
            accountId: routed.account.id,
            accountLabel: routed.account.label,
            provider: routed.provider,
            modelId: routed.modelId,
            durationMs: now() - startMs,
            attemptNumber,
            attemptId,
            timings: { ...timings },
            parseReason: cap.retryable ? 'capability_retryable' : 'capability_unsupported',
            accepted: false
          }
          orch.state.results[spec.id] = blockedRes
          orch.state.taskStatuses[spec.id] = 'blocked'
          await publishAndFlush(orch)
          return blockedRes
        }
      }

      orch.state.taskStatuses[spec.id] = 'queued'
      publish(orch)

      const workerAbort = new AbortController()
      const onParentAbort = (): void => workerAbort.abort()
      orch.abortController.signal.addEventListener('abort', onParentAbort, { once: true })
      if (orch.abortController.signal.aborted) onParentAbort()
      const timer = setTimeout(() => workerAbort.abort(), timeoutMs)
      timer.unref?.()

      const attemptCtx: ActiveAttemptContext = {
        task: spec,
        attemptId,
        attemptNumber,
        accountId: routed.account.id,
        accountLabel: routed.account.label,
        provider: routed.provider,
        modelId: routed.modelId,
        startStarted: false,
        timings
      }
      orch.activeWorkers.set(spec.id, attemptCtx)

      let releaseLease: (() => void) | null = null
      let worktreeHandle: TaskWorkspaceHandle | null = null
      let auditSandbox: string | null = null
      let shouldRetryLoop = false
      let returnResult: TaskResult | null = null

      try {
        timings.queuedAt = now()
        const leaseHandle = await deps.pool.acquireLease({
          runId: `${orch.state.id}:${spec.id}:${attemptNumber}`,
          taskId: spec.id,
          attemptNumber,
          accountId: routed.account.id,
          connectionMethod: routed.account.connectionMethod,
          maxAccountConcurrency: routed.account.maxConcurrency,
          workspacePath: orch.state.cwd,
          lockMode: lockModeForRole(spec.role, spec.ownedPaths),
          ownedPaths: spec.ownedPaths,
          signal: workerAbort.signal,
          nowMono,
          onGranted: (meta) => {
            timings.leaseGrantedAt = now()
            timings.queueWaitMs = meta.queueWaitMs
            timings.serializedByKeyring = meta.serializedByKeyring
          }
        })
        releaseLease = leaseHandle.release

        let taskCwd = orch.state.cwd
        const excerptAudit =
          spec.role === 'research_readonly' && routed.account.connectionMethod === 'agy_keyring'
        const fileSnippets = excerptAudit ? await collectAuditFileSnippets(taskCwd, spec) : undefined
        if (excerptAudit) {
          await mkdir(stagingRoot, { recursive: true })
          auditSandbox = await mkdtemp(join(stagingRoot, 'agy-audit-'))
          taskCwd = auditSandbox
        }
        if (spec.role !== 'research_readonly') {
          worktreeHandle = await allocateTaskWorkspace({
            projectRoot: orch.state.cwd,
            runId: orch.state.id,
            taskId: spec.id,
            attemptNumber,
            baselineHead: orch.state.baselineRevision!,
            role: spec.role,
            ownedPaths: spec.ownedPaths,
            stagingRoot
          })
          taskCwd = worktreeHandle.worktreePath
        }

        orch.state.taskStatuses[spec.id] = 'running'
        orch.state.liveActivity ??= {}
        orch.state.liveActivity[spec.id] = {
          phase: 'thinking',
          startedAt: now(),
          thoughtStartedAt: now(),
          thoughtMs: 0,
          thoughts: '',
          recentTools: []
        }
        attemptCtx.startStarted = true
        timings.inbox = {
          accountId: routed.account.id,
          accountLabel: routed.account.label,
          provider: routed.provider,
          startedAt: now()
        }
        recordAttemptTimings(orch, spec.id, timings)
        await publishAndFlush(orch)
        workerAbort.signal.throwIfAborted()
        await deps.onTaskLifecycle?.({
          phase: 'start',
          runId: orch.state.id,
          attemptId,
          attemptNumber,
          provider: routed.provider,
          chatId: orch.state.chatId,
          cwd: orch.state.cwd,
          createdAt: timings.inbox.startedAt,
          task: spec,
          accountId: routed.account.id,
          accountLabel: routed.account.label
        })
        workerAbort.signal.throwIfAborted()

        const basePrompt = buildWorkerPrompt(spec, {
          goal: orch.state.plan.goal,
          invariants: orch.state.plan.invariants,
          dependencyResults: acceptedDepResults,
          fileSnippets
        })
        const prompt = repairDiagnostic
          ? `${basePrompt}\n\n## Previous Attempt Failure Diagnosis\n${repairDiagnostic}\nAddress the diagnosed failure directly.`
          : basePrompt

        timings.spawnedAt = now()
        const spawnMono = nowMono()

        const resp = await deps.runWorker({
          runId: `${orch.state.id}:${spec.id}`,
          task: spec,
          prompt,
          cwd: taskCwd,
          account: routed.account,
          provider: routed.provider,
          modelId: routed.modelId,
          effort: (config.effort as string | undefined) ?? 'auto',
          signal: workerAbort.signal,
          onActivity: (ev) => {
            if (timings.firstActivityAt === undefined) {
              timings.firstActivityAt = now()
            }
            if (ev.type === 'responding' && timings.firstUsefulOutputAt === undefined) {
              timings.firstUsefulOutputAt = now()
            }
            recordLiveActivity(orch, spec.id, ev)
          }
        })
        recordLiveActivity(orch, spec.id, { type: 'idle' })

        const completedWall = now()
        const executionMs = Math.max(0, Math.round(nowMono() - spawnMono))
        timings.completedAt = completedWall
        timings.executionMs = executionMs
        const normalizedUsage = normalizeTokenUsage(resp.usage)
        if (normalizedUsage) {
          timings.usage = normalizedUsage
        }
        if (resp.cleanupConfirmed === false) {
          orch.cleanupUnconfirmed = true
          orch.state.cleanupRequiredReason ??= `Worker "${spec.id}" did not confirm child process cleanup.`
        }

        const isCancelledOrSuperseded =
          orch.abortController.signal.aborted ||
          orch.state.cancelRequestedAt !== undefined ||
          attemptNumber !== orch.latestAttemptByTask.get(spec.id)

        // Step 1: Cancellation or superseded attempt check (never parse partial/empty output as completed).
        if (isCancelledOrSuperseded) {
          timings.outcome = 'cancelled'
          recordAttemptTimings(orch, spec.id, timings)
          const cancelRes: TaskResult = {
            taskId: spec.id,
            status: 'cancelled',
            summary:
              attemptNumber !== orch.latestAttemptByTask.get(spec.id)
                ? 'Attempt superseded by a newer attempt.'
                : 'Cancelled before completion.',
            changedFiles: [],
            verificationEvidence: [],
            blockers: ['Cancelled'],
            handoffNotes: '',
            accountId: routed.account.id,
            accountLabel: routed.account.label,
            provider: routed.provider,
            modelId: resp.resolvedModel ?? routed.modelId,
            durationMs: executionMs,
            attemptNumber,
            attemptId,
            timings: { ...timings },
            accepted: false,
            ...(normalizedUsage ? { usage: normalizedUsage } : {})
          }
          if (orch.state.results[spec.id]?.status !== 'cancelled' && attemptNumber === orch.latestAttemptByTask.get(spec.id)) {
            orch.state.results[spec.id] = cancelRes
            orch.state.taskStatuses[spec.id] = 'cancelled'
          }
          await emitLifecycleEndOnce(
            orch,
            spec,
            attemptId,
            attemptNumber,
            routed.account.id,
            routed.account.label,
            routed.provider,
            cancelRes
          )
          returnResult = cancelRes
        } else if (!resp.ok || resp.aborted) {
          // Step 2: Provider failure / rate-limit failover / capped repair.
          const errCode = classifyFailureCode(resp)
          const errText = resp.error?.trim() || 'Worker execution failed.'

          if (resp.isRateLimit && !orch.abortController.signal.aborted) {
            const resetAt = resp.rateLimitResetAt ?? now() + 60_000
            cooldownOverrides.set(routed.account.id, { resetAt, message: errText })
            await deps.markAccountRateLimited?.(routed.account.id, resetAt, errText)

            timings.outcome = 'failed'
            recordAttemptTimings(orch, spec.id, timings)
            const rlRes: TaskResult = {
              taskId: spec.id,
              status: 'failed',
              summary: errText,
              changedFiles: [],
              verificationEvidence: [],
              blockers: [errText],
              handoffNotes: '',
              accountId: routed.account.id,
              accountLabel: routed.account.label,
              provider: routed.provider,
              modelId: resp.resolvedModel ?? routed.modelId,
              durationMs: executionMs,
              attemptNumber,
              attemptId,
              timings: { ...timings },
              parseReason: 'rate_limit',
              accepted: false,
              ...(normalizedUsage ? { usage: normalizedUsage } : {})
            }
            await emitLifecycleEndOnce(
              orch,
              spec,
              attemptId,
              attemptNumber,
              routed.account.id,
              routed.account.label,
              routed.provider,
              rlRes
            )
            if (rateFailovers < maxRateFailovers) {
              rateFailovers += 1
              shouldRetryLoop = true
            } else {
              orch.state.results[spec.id] = rlRes
              orch.state.taskStatuses[spec.id] = 'failed'
              await publishAndFlush(orch)
              returnResult = rlRes
            }
          } else {
            const canRepair =
              !NON_RETRYABLE_ERROR_CODES.has(errCode) &&
              Boolean(resp.error?.trim()) &&
              repairAttempts < maxRepairAttempts &&
              now() < runDeadlineMs &&
              !orch.abortController.signal.aborted

            timings.outcome = 'failed'
            recordAttemptTimings(orch, spec.id, timings)

            const failRes: TaskResult = {
              taskId: spec.id,
              status: 'failed',
              summary: errText,
              changedFiles: [],
              verificationEvidence: [],
              blockers: [errText],
              handoffNotes: resp.outputText.slice(0, 800),
              accountId: routed.account.id,
              accountLabel: routed.account.label,
              provider: routed.provider,
              modelId: resp.resolvedModel ?? routed.modelId,
              durationMs: executionMs,
              attemptNumber,
              attemptId,
              timings: { ...timings },
              parseReason: errCode,
              accepted: false,
              ...(normalizedUsage ? { usage: normalizedUsage } : {})
            }
            await emitLifecycleEndOnce(
              orch,
              spec,
              attemptId,
              attemptNumber,
              routed.account.id,
              routed.account.label,
              routed.provider,
              failRes
            )

            if (canRepair) {
              repairAttempts += 1
              repairDiagnostic = errText
              shouldRetryLoop = true
            } else {
              orch.state.results[spec.id] = failRes
              orch.state.taskStatuses[spec.id] = 'failed'
              await publishAndFlush(orch)
              returnResult = failRes
            }
          }
        } else {
          // Step 3: Strict parse of final response payload.
          const payloadToParse =
            resp.finalResponseText !== undefined ? resp.finalResponseText : resp.outputText
          if (timings.firstUsefulOutputAt === undefined && payloadToParse.trim().length > 0) {
            timings.firstUsefulOutputAt = completedWall
          }

          const parsed = parseWorkerResultJson(payloadToParse, spec.id, executionMs)
          let finalRes: TaskResult = {
            ...parsed,
            accountId: routed.account.id,
            accountLabel: routed.account.label,
            provider: routed.provider,
            modelId: resp.resolvedModel ?? routed.modelId,
            attemptNumber,
            attemptId,
            accepted: false,
            ...(fileSnippets ? { auditInputs: fileSnippets.map(({ path, endLine }) => ({ path, endLine })) } : {}),
            ...(resp.finalResultIssue
              ? { parseReason: resp.finalResultIssue, blockers: [resp.finalResultIssue] }
              : {}),
            ...(normalizedUsage ? { usage: normalizedUsage } : {})
          }

          // Step 4: Scope & evidence validation (only if worker claimed 'completed').
          if (finalRes.status === 'completed') {
            if (spec.role === 'research_readonly') {
              const validation = await validateReadOnlyEvidence({
                cwd: orch.state.cwd,
                task: spec,
                evidence: finalRes.auditEvidence,
                toolReads: resp.toolReads,
                suppliedSnippets: fileSnippets,
                acceptedPredecessors: acceptedDepIds,
                summary: finalRes.summary
              })
              if (!validation.ok) {
                const reason = validation.reason ?? 'Read-only audit evidence failed validation.'
                finalRes = {
                  ...finalRes,
                  status: 'unverified',
                  accepted: false,
                  parseReason: reason,
                  blockers: [reason],
                  changedFiles: []
                }
              } else {
                finalRes = {
                  ...finalRes,
                  status: 'completed',
                  accepted: true,
                  changedFiles: []
                }
              }
            } else {
              const patchRes = await collectAndValidateTaskPatch(worktreeHandle!)
              if (!patchRes.ok) {
                const blockers =
                  patchRes.violations.length > 0 ? patchRes.violations : [patchRes.reason]
                finalRes = {
                  ...finalRes,
                  status: 'failed',
                  accepted: false,
                  summary: patchRes.reason,
                  changedFiles: [],
                  blockers,
                  parseReason: 'scope_denied'
                }
              } else if (patchRes.patch.files.length === 0) {
                const baselineOk = await checkBaselineSatisfied(orch)
                if (baselineOk) {
                  orch.collectedPatches.set(spec.id, patchRes.patch)
                  await persistTaskPatchArtifact(stagingRoot, orch.state.id, patchRes.patch)
                  finalRes = {
                    ...finalRes,
                    status: 'completed',
                    accepted: true,
                    changedFiles: []
                  }
                } else {
                  const reason = 'Edit worker produced no file changes.'
                  finalRes = {
                    ...finalRes,
                    status: 'unverified',
                    accepted: false,
                    changedFiles: [],
                    parseReason: reason,
                    blockers: [reason]
                  }
                }
              } else {
                orch.collectedPatches.set(spec.id, patchRes.patch)
                await persistTaskPatchArtifact(stagingRoot, orch.state.id, patchRes.patch)
                finalRes = {
                  ...finalRes,
                  status: 'completed',
                  accepted: true,
                  changedFiles: patchRes.patch.files.map((f) => f.relPath)
                }
              }
            }
          }

          timings.outcome = finalRes.status
          finalRes.timings = { ...timings }
          recordAttemptTimings(orch, spec.id, timings)

          // Re-check cancellation right before step 5 commit in case cancel arrived during validation.
          if (
            orch.abortController.signal.aborted ||
            orch.state.cancelRequestedAt !== undefined ||
            attemptNumber !== orch.latestAttemptByTask.get(spec.id)
          ) {
            finalRes = {
              ...finalRes,
              status: 'cancelled',
              accepted: false,
              summary: 'Cancelled before result commit.',
              blockers: ['Cancelled']
            }
          }

          // Step 5: Persist durable TaskResult & AttemptPhaseTimings BEFORE lifecycle end & dependent release.
          orch.state.results[spec.id] = finalRes
          orch.state.taskStatuses[spec.id] = finalRes.status
          // Step 6: Emit onTaskLifecycle end EXACTLY ONCE per (runId, taskId, attemptId).
          await emitLifecycleEndOnce(
            orch,
            spec,
            attemptId,
            attemptNumber,
            routed.account.id,
            routed.account.label,
            routed.provider,
            finalRes
          )
          returnResult = finalRes
        }
      } catch (err) {
        if (err instanceof CheckpointWriteError) throw err
        const msg = err instanceof Error ? err.message : String(err)
        const isCancelled =
          orch.abortController.signal.aborted ||
          orch.state.cancelRequestedAt !== undefined ||
          attemptNumber !== orch.latestAttemptByTask.get(spec.id)

        timings.completedAt = now()
        timings.executionMs ??= Math.max(0, Math.round(nowMono() - (timings.spawnedAt ?? timings.queuedAt ?? startMs)))
        timings.outcome = isCancelled ? 'cancelled' : 'failed'
        recordAttemptTimings(orch, spec.id, timings)

        const errCode = classifyFailureCode({ error: msg, aborted: isCancelled })
        const canRepair =
          !isCancelled &&
          !NON_RETRYABLE_ERROR_CODES.has(errCode) &&
          repairAttempts < maxRepairAttempts &&
          now() < runDeadlineMs

        const errRes: TaskResult = {
          taskId: spec.id,
          status: isCancelled ? 'cancelled' : 'failed',
          summary: isCancelled ? 'Cancelled.' : msg,
          changedFiles: [],
          verificationEvidence: [],
          blockers: [isCancelled ? 'Cancelled' : msg],
          handoffNotes: '',
          accountId: routed.account.id,
          accountLabel: routed.account.label,
          provider: routed.provider,
          modelId: routed.modelId,
          durationMs: now() - startMs,
          attemptNumber,
          attemptId,
          timings: { ...timings },
          parseReason: errCode,
          accepted: false
        }

        if (attemptCtx.startStarted && timings.inbox) {
          await emitLifecycleEndOnce(
            orch,
            spec,
            attemptId,
            attemptNumber,
            routed.account.id,
            routed.account.label,
            routed.provider,
            errRes
          )
        }

        if (canRepair) {
          repairAttempts += 1
          repairDiagnostic = msg
          shouldRetryLoop = true
        } else {
          orch.state.results[spec.id] = errRes
          orch.state.taskStatuses[spec.id] = errRes.status
          await publishAndFlush(orch)
          returnResult = errRes
        }
      } finally {
        clearTimeout(timer)
        orch.abortController.signal.removeEventListener('abort', onParentAbort)
        orch.activeWorkers.delete(spec.id)
        if (worktreeHandle) {
          await discardTaskWorkspace(worktreeHandle).catch(() => {})
        }
        if (auditSandbox) await rm(auditSandbox, { recursive: true, force: true }).catch(() => {})
        releaseLease?.()
      }

      if (shouldRetryLoop) {
        continue
      }
      return returnResult!
    }
  }

  const stampVerifiedTimings = (orch: ActiveOrchestration, verifiedAt: number): void => {
    for (const task of orch.state.plan.tasks) {
      const history = orch.state.attemptHistory?.[task.id]
      if (history && history.length > 0) {
        history[history.length - 1]!.verifiedAt = verifiedAt
      }
      const res = orch.state.results[task.id]
      if (res?.timings) {
        res.timings.verifiedAt = verifiedAt
      }
    }
  }

  const stampPromotedTimings = (orch: ActiveOrchestration, promotedAt: number): void => {
    for (const task of orch.state.plan.tasks) {
      if (task.role === 'research_readonly') continue
      const history = orch.state.attemptHistory?.[task.id]
      if (history && history.length > 0) {
        history[history.length - 1]!.promotedAt = promotedAt
      }
      const res = orch.state.results[task.id]
      if (res?.timings) {
        res.timings.promotedAt = promotedAt
      }
    }
  }

  const applyPromotionOutcomeToState = async (
    orch: ActiveOrchestration,
    promoRes: Awaited<ReturnType<typeof promoteStagedPatch>>,
    expectedCount: number,
    commandPassedCount: number,
    commandTotalCount: number
  ): Promise<void> => {
    const resultsArr = Object.values(orch.state.results)
    if (promoRes.verdict === 'delivered') {
      const promotedAt = now()
      stampPromotedTimings(orch, promotedAt)
      await cleanupStagingArtifacts(stagingRoot, orch.state.id).catch(() => {})
      delete orch.state.stagedPromotion

      const deliveredTasks = orch.state.plan.tasks.filter(
        (t) => t.role !== 'research_readonly' && isTaskAccepted(orch.state.results[t.id])
      ).length

      for (const task of orch.state.plan.tasks) {
        if (task.role === 'research_readonly') continue
        const res = orch.state.results[task.id]
        if (res?.deliveryEvidence) {
          res.deliveryEvidence = {
            ...res.deliveryEvidence,
            verdict: 'delivered',
            reason: `Promoted ${promoRes.appliedPaths.length} file(s) to target project.`
          }
        }
      }

      orch.state.delivery = {
        verdict: 'delivered',
        appliedCount: deliveredTasks,
        expectedCount,
        commandPassedCount,
        commandTotalCount,
        headline: `Delivered ${promoRes.appliedPaths.length} verified file change(s) across ${deliveredTasks} of ${expectedCount} task(s).`,
        nextAction: 'none'
      }
      orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
      orch.state.status = 'completed'
      orch.state.endedAt = now()
      delete orch.state.error
    } else if (promoRes.verdict === 'conflict') {
      if (orch.state.stagedPromotion) {
        orch.state.stagedPromotion.conflictPaths = [...promoRes.conflictPaths]
      }
      for (const task of orch.state.plan.tasks) {
        if (task.role === 'research_readonly') continue
        const res = orch.state.results[task.id]
        if (res?.deliveryEvidence) {
          res.deliveryEvidence = {
            ...res.deliveryEvidence,
            verdict: 'conflict',
            conflictPaths: [...promoRes.conflictPaths],
            ...(promoRes.reason ? { reason: promoRes.reason } : {})
          }
        }
      }
      orch.state.delivery = {
        verdict: 'conflict',
        appliedCount: 0,
        expectedCount,
        commandPassedCount,
        commandTotalCount,
        headline: 'Promotion conflict: target files changed externally while changes were staged.',
        blockingReason: promoRes.reason,
        nextAction: 'resolve_conflict'
      }
      orch.state.error = promoRes.reason
      orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
      orch.state.status = 'failed'
      orch.state.endedAt = now()
    } else {
      for (const task of orch.state.plan.tasks) {
        if (task.role === 'research_readonly') continue
        const res = orch.state.results[task.id]
        if (res?.deliveryEvidence) {
          res.deliveryEvidence = {
            ...res.deliveryEvidence,
            verdict: 'not_delivered',
            ...(promoRes.reason ? { reason: promoRes.reason } : {})
          }
        }
      }
      orch.state.delivery = {
        verdict: 'not_delivered',
        appliedCount: 0,
        expectedCount,
        commandPassedCount,
        commandTotalCount,
        headline: 'Patch promotion did not complete.',
        blockingReason: promoRes.reason,
        nextAction: 'review_staged_changes'
      }
      orch.state.error = promoRes.reason
      orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
      orch.state.status = 'failed'
      orch.state.endedAt = now()
    }
    await publishAndFlush(orch)
  }

  const executeWavesAndVerify = async (
    orch: ActiveOrchestration,
    waves: OrchestrationTaskSpec[][],
    routings: Record<string, AgentExecutionConfig>,
    fallbackProvider: ProviderId
  ): Promise<OrchestrationRunState> => {
    const runDeadlineMs = now() + orch.state.plan.budgets.maxRunDurationMs
    const isMutatingPlan = hasMutatingTasks(orch.state.plan)

    const cleanupBlock = findBlockingCleanupOnCwd(orch.state.cwd, orch.state.id)
    if (isMutatingPlan && cleanupBlock) {
      orch.state.status = 'failed'
      orch.state.error = `Refusing mutating execution while prior run cleanup is unconfirmed: ${cleanupBlock}`
      orch.state.delivery = {
        verdict: 'not_delivered',
        appliedCount: 0,
        expectedCount: orch.state.plan.tasks.filter((t) => t.role !== 'research_readonly').length,
        commandPassedCount: 0,
        commandTotalCount: orch.state.plan.verificationCommands.length,
        headline: 'Blocked due to unconfirmed process cleanup on this project.',
        blockingReason: orch.state.error,
        nextAction: 'none'
      }
      orch.state.endedAt = now()
      await publishAndFlush(orch)
      return orch.state
    }

    if (isMutatingPlan) {
      const scopedOwned = orch.state.plan.tasks
        .filter((t) => t.role !== 'research_readonly')
        .flatMap((t) => t.ownedPaths)
      const preflight = await inspectProjectForEdits(orch.state.cwd, scopedOwned)
      if (!preflight.eligible) {
        const expectedCount = orch.state.plan.tasks.filter((t) => t.role !== 'research_readonly').length
        const reason =
          preflight.reason ??
          'Unattended editing requires a clean Git project. Normal chat and read-only missions remain available.'
        orch.state.delivery = {
          verdict: 'not_delivered',
          appliedCount: 0,
          expectedCount,
          commandPassedCount: 0,
          commandTotalCount: orch.state.plan.verificationCommands.length,
          headline: 'Unattended editing requires a clean Git repository.',
          blockingReason: reason,
          nextAction: 'none'
        }
        orch.state.error = reason
        orch.state.finalSummary = reason
        orch.state.status = 'failed'
        orch.state.endedAt = now()
        await publishAndFlush(orch)
        return orch.state
      }
      if (orch.state.baselineRevision && preflight.headSha !== orch.state.baselineRevision) {
        orch.state.status = 'awaiting_approval'
        orch.state.requiresReviewReason = 'Project HEAD changed after this mission was proposed. Start a new mission against the current revision.'
        await publishAndFlush(orch)
        return orch.state
      }
      orch.state.baselineRevision ??= preflight.headSha
    }

    orch.state.status = 'running'
    await publishAndFlush(orch)

    for (const wave of waves) {
      if (orch.abortController.signal.aborted || orch.state.cancelRequestedAt !== undefined) break

      const runnable: OrchestrationTaskSpec[] = []
      for (const task of wave) {
        if (isTaskAccepted(orch.state.results[task.id])) {
          orch.state.taskStatuses[task.id] = 'completed'
          continue
        }
        // Step 7: Release dependents ONLY when EVERY prerequisite has status === 'completed' && accepted === true.
        const blockedBy = task.dependsOn.filter((depId) => !isTaskAccepted(orch.state.results[depId]))
        if (blockedBy.length > 0) {
          const reason = `Blocked because upstream prerequisite was not accepted: ${blockedBy.join(', ')}`
          orch.state.taskStatuses[task.id] = 'blocked'
          orch.state.results[task.id] = {
            taskId: task.id,
            status: 'blocked',
            summary: reason,
            changedFiles: [],
            verificationEvidence: [],
            blockers: blockedBy,
            handoffNotes: '',
            durationMs: 0,
            accepted: false
          }
        } else {
          runnable.push(task)
        }
      }
      await publishAndFlush(orch)
      if (runnable.length === 0) continue

      const wavePromises = runnable.map((spec) => {
        const p = executeTask(orch, spec, routings, fallbackProvider, runDeadlineMs)
        orch.workerPromises.add(p)
        void p.then(() => orch.workerPromises.delete(p), () => {
          orch.workerPromises.delete(p)
          orch.abortController.abort()
        })
        return p
      })
      const finished = await Promise.allSettled(wavePromises)
      const failed = finished.find((result) => result.status === 'rejected')
      if (failed) throw failed.reason
    }

    if (orch.abortController.signal.aborted || orch.state.cancelRequestedAt !== undefined) {
      if (orch.state.pauseRequestedAt !== undefined && orch.state.cancelRequestedAt === undefined) return orch.state
      for (const task of orch.state.plan.tasks) {
        const existing = orch.state.results[task.id]
        if (!isTaskAccepted(existing) && existing?.status !== 'cancelled') {
          orch.state.taskStatuses[task.id] = 'cancelled'
          if (!existing) {
            orch.state.results[task.id] = {
              taskId: task.id,
              status: 'cancelled',
              summary: 'Run cancelled before task completed.',
              changedFiles: [],
              verificationEvidence: [],
              blockers: ['Cancelled'],
              handoffNotes: '',
              durationMs: 0,
              accepted: false
            }
          }
        }
      }
      orch.state.status = 'cancelled'
      orch.state.endedAt ??= now()
      orch.state.finalSummary = compactOrchestratorSummary(
        orch.state.plan.goal,
        Object.values(orch.state.results)
      )
      await publishAndFlush(orch)
      return orch.state
    }

    // Revalidate CommandAuthority immediately before running host verification commands.
    const rawCommands = dedupeCommands(orch.state.plan.verificationCommands)
    const authCheck = isValidCommandAuthority(
      orch.state.authority, orch.state.plan, orch.state.cwd, orch.state.acceptanceProfile
    )
    const permitted: string[] = []
    const blockedChecks: VerificationCheckSummary[] = []

    if (!authCheck.ok) {
      for (const cmd of rawCommands) {
        blockedChecks.push({
          command: cmd,
          exitCode: -1,
          passed: false,
          outputTail: `Blocked verification command: ${authCheck.reason}`
        })
      }
    } else {
      const approvedSet = new Set(authCheck.authority.approvedCommands.map((c) => c.trim()))
      for (const cmd of rawCommands) {
        if (!approvedSet.has(cmd)) {
          blockedChecks.push({
            command: cmd,
            exitCode: -1,
            passed: false,
            outputTail:
              'Blocked unapproved verification command. Enable plan approval or configure this command in project settings to execute it.'
          })
        } else {
          permitted.push(cmd)
        }
      }
    }

    const resultsArr = Object.values(orch.state.results)
    const anyTaskFailed = resultsArr.some(
      (r) =>
        r.status === 'failed' ||
        r.status === 'blocked' ||
        r.status === 'cancelled' ||
        r.status === 'unverified' ||
        r.accepted !== true
    )

    const mutatingTasks = orch.state.plan.tasks.filter((t) => t.role !== 'research_readonly')
    const expectedCount = mutatingTasks.length

    if (isMutatingPlan) {
      if (rawCommands.length > 0 || (orch.acceptanceChecks && orch.acceptanceChecks.length > 0) || !anyTaskFailed) {
        orch.state.status = 'verifying'
        await publishAndFlush(orch)
      }

      const taskOrder = orch.state.plan.tasks.map((t) => t.id)
      const acceptedPatches: TaskPatchArtifact[] = []
      for (const task of mutatingTasks) {
        if (!isTaskAccepted(orch.state.results[task.id])) continue
        const patch = orch.collectedPatches.get(task.id)
        if (patch) acceptedPatches.push(patch)
      }

      const useCustomRunChecks = Boolean(deps.runChecks)
      const verifyRes = await verifyIntegratedPatches({
        projectRoot: orch.state.cwd,
        baselineHead: orch.state.baselineRevision!,
        stagingRoot,
        runId: orch.state.id,
        patches: acceptedPatches,
        approvedCommands: useCustomRunChecks ? [] : permitted,
        acceptanceChecks: authCheck.ok ? orch.acceptanceChecks : [],
        runAcceptanceProfile: deps.runAcceptanceProfile,
        taskDependencyOrder: taskOrder,
        baselineCheckCache: orch.baselineCheckCache,
        signal: orch.abortController.signal
      })
      if (orch.state.pauseRequestedAt !== undefined) return orch.state

      let commandReport = verifyRes.commandReport
      if (useCustomRunChecks && permitted.length > 0) {
        commandReport = await runChecks(orch.state.cwd, permitted, orch.abortController.signal)
        if (orch.state.pauseRequestedAt !== undefined) return orch.state
      }

      const combinedChecks = [...commandReport.checks, ...blockedChecks]
      const commandsPassed = commandReport.passed && blockedChecks.length === 0
      const commandPassedCount = combinedChecks.filter((c) => c.passed).length
      const commandTotalCount = combinedChecks.length

      if (combinedChecks.length > 0) {
        orch.state.verification = {
          passed: commandsPassed,
          checks: combinedChecks
        }
      }

      stampVerifiedTimings(orch, now())

      const effectiveEvidence: DeliveryEvidence = {
        ...verifyRes.deliveryEvidence,
        ...(!commandsPassed || anyTaskFailed
          ? {
              verdict: 'not_delivered' as const,
              reason: !commandsPassed
                ? 'One or more verification commands failed or were blocked.'
                : 'One or more required tasks did not complete cleanly.'
            }
          : {})
      }

      for (const task of mutatingTasks) {
        const res = orch.state.results[task.id]
        if (res) {
          res.deliveryEvidence = { ...effectiveEvidence }
        }
      }

      if (anyTaskFailed || !commandsPassed || effectiveEvidence.verdict === 'not_delivered') {
        const blockedCap = resultsArr.find((r) => r.parseReason?.startsWith('capability_'))
        const blockedQuota = resultsArr.find(
          (r) => r.parseReason === 'quota_exhausted' || r.parseReason === 'rate_limit'
        )
        const failedTask = resultsArr.find((r) => r.status !== 'completed' || r.accepted !== true)
        const blockingTaskSpec = failedTask
          ? orch.state.plan.tasks.find((t) => t.id === failedTask.taskId)
          : undefined
        const nextAction: RunDeliverySummary['nextAction'] = blockedCap?.parseReason === 'capability_retryable'
          ? 'retry_capability_check'
          : blockedCap
          ? 'choose_capable_worker'
          : blockedQuota
            ? 'retry_after_quota'
            : 'none'
        const blockingReason =
          blockedCap?.summary ??
          blockedQuota?.summary ??
          (failedTask?.status === 'unverified' ? failedTask.parseReason : undefined) ??
          effectiveEvidence.reason ??
          failedTask?.summary ??
          'Delivery verification failed.'

        await cleanupStagingArtifacts(stagingRoot, orch.state.id).catch(() => {})
        orch.state.delivery = {
          verdict: 'not_delivered',
          appliedCount: 0,
          expectedCount,
          commandPassedCount,
          commandTotalCount,
          headline: `Feature incomplete · 0 of ${expectedCount} change(s) applied`,
          nextAction,
          ...(blockingTaskSpec ? { blockingRole: blockingTaskSpec.role } : {}),
          blockingReason
        }
        orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
        orch.state.status = 'failed'
        orch.state.endedAt = now()
        await publishAndFlush(orch)
        return orch.state
      }

      if (effectiveEvidence.verdict === 'baseline_satisfied') {
        await cleanupStagingArtifacts(stagingRoot, orch.state.id).catch(() => {})
        orch.state.delivery = {
          verdict: 'baseline_satisfied',
          appliedCount: 0,
          expectedCount,
          commandPassedCount,
          commandTotalCount,
          headline: effectiveEvidence.reason ?? 'Baseline already satisfied all acceptance checks.',
          nextAction: 'none'
        }
        orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
        orch.state.status = 'completed'
        orch.state.endedAt = now()
        await publishAndFlush(orch)
        return orch.state
      }

      // Stage bundle & journal paths for either supervised review or automatic promotion.
      const runStageDir = join(stagingRoot, orch.state.id)
      const patchBundlePath = join(runStageDir, 'staged-bundle.json')
      const journalPath = join(runStageDir, 'promotion-journal.json')
      await mkdir(runStageDir, { recursive: true })
      const bundle: StagedBundleFile = {
        runId: orch.state.id,
        baselineHead: orch.state.baselineRevision!,
        files: verifyRes.mergedFiles,
        acceptanceProfile: orch.state.acceptanceProfile,
        acceptanceChecks: effectiveEvidence.acceptanceChecks
      }
      const payload = JSON.stringify(bundle)
      await writeFile(patchBundlePath, payload, 'utf8')
      orch.state.stagedPromotion = {
        patchBundlePath,
        journalPath,
        changedPaths: verifyRes.mergedFiles.map((f) => f.relPath),
        bundleDigest: createHash('sha256').update(payload).digest('hex'),
        diffPreview: verifyRes.diffPreview
      }

      const shouldAutoPromote =
        !orch.state.acceptanceProfile && effectiveEvidence.verdict === 'staged_pending_promotion' &&
        (orch.autoPromoteVerifiedEdits === true ||
          (orch.autoPromoteVerifiedEdits !== false && !orch.requireApproval))

      if (!shouldAutoPromote) {
        for (const task of mutatingTasks) {
          const res = orch.state.results[task.id]
          if (res?.deliveryEvidence) {
            res.deliveryEvidence = {
              ...res.deliveryEvidence,
              stagedPatchId: orch.state.id
            }
          }
        }
        orch.state.delivery = {
          verdict: effectiveEvidence.verdict,
          appliedCount: 0,
          expectedCount,
          commandPassedCount,
          commandTotalCount,
          headline:
            effectiveEvidence.verdict === 'needs_human_verification'
              ? `Needs human verification · 0 of ${expectedCount} change(s) applied (staged for review)`
              : `Verified and staged · 0 of ${expectedCount} change(s) applied (awaiting promotion)`,
          nextAction: 'review_staged_changes'
        }
        if (effectiveEvidence.verdict === 'needs_human_verification') {
          orch.state.requiresReviewReason = effectiveEvidence.reason
        }
        orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
        orch.state.status = 'paused'
        await publishAndFlush(orch)
        return orch.state
      }

      // Auto-promote verified edits under exclusive project_promote lease.
      const promoRes = await promoteStagedPatch({
        projectRoot: orch.state.cwd,
        runId: orch.state.id,
        baselineHead: orch.state.baselineRevision!,
        files: verifyRes.mergedFiles,
        journalPath,
        acquireExclusiveLease: () =>
          deps.pool.acquire({
            runId: `${orch.state.id}:promote`,
            accountId: 'host',
            workspacePath: orch.state.cwd,
            lockMode: 'project_promote',
            signal: orch.abortController.signal
          })
      })
      await applyPromotionOutcomeToState(
        orch,
        promoRes,
        expectedCount,
        commandPassedCount,
        commandTotalCount
      )
      return orch.state
    }

    // Read-only plan verification & completion.
    let commandsPassed = true
    let combinedChecks: VerificationCheckSummary[] = []
    if (rawCommands.length > 0) {
      orch.state.status = 'verifying'
      await publishAndFlush(orch)
      const report =
        permitted.length > 0
          ? await runChecks(orch.state.cwd, permitted, orch.abortController.signal)
          : { passed: true, checks: [] }
      if (orch.state.pauseRequestedAt !== undefined) return orch.state
      combinedChecks = [...report.checks, ...blockedChecks]
      commandsPassed = report.passed && blockedChecks.length === 0
      orch.state.verification = {
        passed: commandsPassed,
        checks: combinedChecks
      }
    }

    stampVerifiedTimings(orch, now())
    const commandPassedCount = combinedChecks.filter((c) => c.passed).length
    const commandTotalCount = combinedChecks.length

    if (anyTaskFailed || !commandsPassed) {
      const blockedCap = resultsArr.find((r) => r.parseReason?.startsWith('capability_'))
      const blockedQuota = resultsArr.find(
        (r) => r.parseReason === 'quota_exhausted' || r.parseReason === 'rate_limit'
      )
      const failedTask = resultsArr.find((r) => r.status !== 'completed' || r.accepted !== true)
      const blockingTaskSpec = failedTask
        ? orch.state.plan.tasks.find((t) => t.id === failedTask.taskId)
        : undefined
      orch.state.delivery = {
        verdict: 'not_delivered',
        appliedCount: 0,
        expectedCount: 0,
        commandPassedCount,
        commandTotalCount,
        headline: !commandsPassed
          ? 'Verification commands failed or were blocked.'
          : 'Read-only mission did not complete cleanly.',
        nextAction: blockedCap?.parseReason === 'capability_retryable'
          ? 'retry_capability_check'
          : blockedCap
          ? 'choose_capable_worker'
          : blockedQuota
            ? 'retry_after_quota'
            : 'none',
        ...(blockingTaskSpec ? { blockingRole: blockingTaskSpec.role } : {}),
        blockingReason:
          blockedCap?.summary ??
          blockedQuota?.summary ??
          (failedTask?.status === 'unverified' ? failedTask.parseReason : undefined) ??
          failedTask?.summary ??
          'Verification failed.'
      }
      orch.state.status = 'failed'
    } else {
      orch.state.delivery = {
        verdict: 'delivered',
        appliedCount: 0,
        expectedCount: 0,
        commandPassedCount,
        commandTotalCount,
        headline: 'Read-only mission completed with verified evidence.',
        nextAction: 'none'
      }
      orch.state.status = 'completed'
    }

    orch.state.finalSummary = compactOrchestratorSummary(orch.state.plan.goal, resultsArr)
    orch.state.endedAt = now()
    await publishAndFlush(orch)
    return orch.state
  }

  const runPipeline = async (
    orch: ActiveOrchestration,
    params: StartOrchestrationParams
  ): Promise<OrchestrationRunState> => {
    const runTimer = setTimeout(
      () => orch.abortController.abort(),
      orch.state.plan.budgets.maxRunDurationMs
    )
    runTimer.unref?.()
    const onRunAbort = (): void => clearTimeout(runTimer)
    orch.abortController.signal.addEventListener('abort', onRunAbort, { once: true })
    try {
      await publishAndFlush(orch)
      orch.abortController.signal.throwIfAborted()
      if (!params.plan) {
        if (!deps.runPlanner) {
          throw new Error('No plan or runPlanner provided to orchestrator.')
        }
        const accounts = await deps.listAccounts()
        const plannerCfg =
          params.orchestratorConfig ?? defaultExecutionConfig(accounts[0]?.provider ?? 'claude')
        const defaultByProvider = deps.defaultAccountByProvider
          ? await deps.defaultAccountByProvider()
          : {}
        const plannerTarget = resolveExecutionTarget(plannerCfg, accounts, {
          now: now(),
          defaultAccountByProvider: defaultByProvider
        })
        if (!plannerTarget.ok) throw new Error(plannerTarget.error)

        const routings = deps.getAgentRoutings ? await deps.getAgentRoutings() : {}
        const plannerPrompt = buildPlannerPrompt(
          params.goal,
          Object.keys(routings),
          params.defaultVerificationCommands ?? []
        )
        const plannerStartMs = now()
        const plannerEffort = plannerCfg.effort ?? 'auto'
        orch.state.planner = {
          provider: plannerTarget.provider,
          accountId: plannerTarget.account.id,
          accountLabel: plannerTarget.account.label,
          modelId: plannerTarget.modelId,
          effort: plannerEffort
        }
        orch.state.liveActivity ??= {}
        orch.state.liveActivity['planner'] = {
          phase: 'thinking',
          startedAt: plannerStartMs,
          thoughtStartedAt: plannerStartMs,
          thoughtMs: 0,
          thoughts: '',
          recentTools: []
        }
        publish(orch)
        const rawPlanOutcome = await deps.runPlanner({
          runId: orch.state.id,
          goal: params.goal,
          cwd: params.cwd,
          account: plannerTarget.account,
          provider: plannerTarget.provider,
          modelId: plannerTarget.modelId,
          effort: plannerEffort,
          prompt: plannerPrompt,
          signal: orch.abortController.signal,
          onActivity: (ev) => recordLiveActivity(orch, 'planner', ev)
        })
        recordLiveActivity(orch, 'planner', { type: 'idle' })
        const rawPlanText =
          typeof rawPlanOutcome === 'string' ? rawPlanOutcome : rawPlanOutcome.text
        if (orch.state.planner) {
          orch.state.planner.durationMs = now() - plannerStartMs
          if (typeof rawPlanOutcome !== 'string') {
            if (rawPlanOutcome.usage) {
              orch.state.planner.usage = normalizeTokenUsage(rawPlanOutcome.usage)
            }
            if (rawPlanOutcome.resolvedModel) {
              orch.state.planner.modelId = rawPlanOutcome.resolvedModel
            }
          }
        }
        const parsedPlan = parseOrchestratorPlanJson(rawPlanText, {
          id: orch.state.id,
          goal: params.goal
        })
        if (!parsedPlan) {
          throw new Error('Orchestrator planner failed to produce a valid JSON task plan.')
        }
        if (params.workerDefaultConfig) {
          const workerDef = params.workerDefaultConfig
          const hasSidecar = (agentName?: string): boolean => {
            if (!agentName) return false
            const needle = agentName.trim().toLowerCase()
            return Object.keys(routings).some((pathKey) => {
              const normalizedKey = pathKey.replace(/\\/g, '/').toLowerCase()
              return basename(normalizedKey, '.md') === needle || normalizedKey === needle
            })
          }
          for (const task of parsedPlan.tasks) {
            if (hasSidecar(task.target?.agentName)) continue
            task.target = {
              ...task.target,
              provider: workerDef.provider,
              ...(workerDef.accountMode === 'specific' && workerDef.accountId
                ? { accountId: workerDef.accountId }
                : {}),
              ...(workerDef.modelId ? { modelId: workerDef.modelId } : {}),
              ...(workerDef.effort ? { effort: workerDef.effort } : {})
            }
          }
        }
        orch.state.plan = parsedPlan
        orch.state.authority = buildInitialAuthority(
          parsedPlan,
          params.cwd,
          params.requireApproval,
          params.defaultVerificationCommands
        )
      }

      if (orch.abortController.signal.aborted || orch.state.cancelRequestedAt !== undefined) {
        if (orch.state.pauseRequestedAt !== undefined && orch.state.cancelRequestedAt === undefined) return orch.state
        orch.state.status = 'cancelled'
        orch.state.endedAt ??= now()
        await publishAndFlush(orch)
        return orch.state
      }

      if (orch.state.plan.mode === 'direct' || orch.state.plan.tasks.length === 0) {
        if (isExplicitEditOrDelegationGoal(params.goal)) {
          const plannerReason =
            orch.state.plan.reason?.trim() || 'Planner returned direct mode for an explicit edit/delegation goal.'
          orch.state.modeChangeRequired = {
            requestedGoal: params.goal,
            plannerReason
          }
          orch.state.delivery = {
            verdict: 'not_delivered',
            appliedCount: 0,
            expectedCount: 0,
            commandPassedCount: 0,
            commandTotalCount: 0,
            headline: 'Mode change required: planner chose direct mode for an edit or delegation request.',
            blockingReason: plannerReason,
            nextAction: 'none'
          }
          if (params.requireApproval) {
            orch.state.requiresReviewReason =
              'Planner returned direct mode for an explicit edit/delegation goal; review or switch mode before proceeding.'
            orch.state.status = 'awaiting_approval'
            orch.state.reviewRequestedAt = now()
            const approvalPromise = new Promise<boolean>((resolvePromise) => {
              orch.approvalResolver = resolvePromise
            })
            await publishAndFlush(orch)
            const approved = await approvalPromise
            if (!approved || orch.abortController.signal.aborted) {
              orch.state.status = 'cancelled'
              orch.state.endedAt = now()
              await publishAndFlush(orch)
              return orch.state
            }
            orch.state.status = 'failed'
            orch.state.error = 'Approved direct-mode response cannot execute 0 delegated tasks.'
            orch.state.finalSummary = orch.state.error
            orch.state.endedAt = now()
            await publishAndFlush(orch)
            return orch.state
          }
          orch.state.status = 'failed'
          orch.state.error = 'Planner returned direct mode for an explicit edit or delegation goal.'
          orch.state.finalSummary = orch.state.error
          orch.state.endedAt = now()
          await publishAndFlush(orch)
          return orch.state
        }

        orch.state.status = 'completed'
        orch.state.finalSummary =
          orch.state.plan.reason || 'Handled directly without worker delegation.'
        orch.state.delivery = {
          verdict: 'baseline_satisfied',
          appliedCount: 0,
          expectedCount: 0,
          commandPassedCount: 0,
          commandTotalCount: 0,
          headline: 'Direct response completed with 0 delegated workers.',
          nextAction: 'none'
        }
        orch.state.endedAt = now()
        await publishAndFlush(orch)
        return orch.state
      }

      const checked = validatePlan(orch.state.plan)
      if (!checked.ok) {
        throw new Error(`Invalid orchestration plan: ${checked.errors.join(' ')}`)
      }
      if (params.requireApproval && hasMutatingTasks(orch.state.plan) && !orch.state.baselineRevision) {
        const preflight = await inspectProjectForEdits(orch.state.cwd)
        if (preflight.eligible) orch.state.baselineRevision = preflight.headSha
      }
      orch.abortController.signal.throwIfAborted()

      for (const task of orch.state.plan.tasks) {
        orch.state.taskStatuses[task.id] = 'pending'
      }

      if (params.requireApproval) {
        orch.state.status = 'awaiting_approval'
        orch.state.reviewRequestedAt = now()
        const approvalPromise = new Promise<boolean>((resolvePromise) => {
          orch.approvalResolver = resolvePromise
        })
        await publishAndFlush(orch)
        const approved = await approvalPromise
        if (!approved || orch.abortController.signal.aborted || orch.state.cancelRequestedAt !== undefined) {
          orch.state.status = 'cancelled'
          orch.state.endedAt = now()
          await publishAndFlush(orch)
          return orch.state
        }
      }

      const routings = deps.getAgentRoutings ? await deps.getAgentRoutings() : {}
      const fallbackProvider =
        params.workerDefaultConfig?.provider ?? params.orchestratorConfig?.provider ?? 'claude'
      return await executeWavesAndVerify(orch, checked.waves, routings, fallbackProvider)
    } catch (err) {
      if (orch.state.pauseRequestedAt !== undefined && orch.state.cancelRequestedAt === undefined) return orch.state
      orch.state.status =
        !(err instanceof CheckpointWriteError) &&
        (orch.abortController.signal.aborted || orch.state.cancelRequestedAt !== undefined)
          ? 'cancelled'
          : 'failed'
      orch.state.error = err instanceof Error ? err.message : String(err)
      orch.state.endedAt = now()
      await publishAndFlush(orch).catch((saveError) => {
        console.error('[orchestrator] Could not persist run failure:', saveError)
        deps.emitState?.(structuredClone(orch.state))
      })
      return orch.state
    } finally {
      clearTimeout(runTimer)
      orch.abortController.signal.removeEventListener('abort', onRunAbort)
    }
  }

  const approveRunChecked = (
    runId: string,
    opts?: OrchestrationApproveOptions
  ): { ok: boolean; error?: string } => {
    const orch = runs.get(runId)
    if (!orch) {
      return { ok: false, error: `Orchestration run "${runId}" not found.` }
    }
    if (orch.state.status !== 'awaiting_approval') {
      return {
        ok: false,
        error: `Run "${runId}" is not awaiting approval (status: ${orch.state.status}).`
      }
    }

    const liveDigest = computePlanDigest(orch.state.plan, orch.state.cwd)
    if (
      opts?.expectedPlanDigest !== undefined &&
      (opts.expectedPlanDigest !== liveDigest ||
        (orch.state.authority && opts.expectedPlanDigest !== orch.state.authority.planDigest))
    ) {
      return {
        ok: false,
        error: 'Plan digest mismatch: plan changed since approval was requested.'
      }
    }

    const currentRevision = orch.state.authority?.approvalRevision ?? 0
    if (opts?.approvalRevision !== undefined && opts.approvalRevision !== currentRevision) {
      return {
        ok: false,
        error: `Approval revision mismatch (expected ${opts.approvalRevision}, current ${currentRevision}).`
      }
    }

    const taskOverrides = opts?.taskOverrides
    if (taskOverrides && Object.keys(taskOverrides).length > 0) {
      for (const task of orch.state.plan.tasks) {
        const ov = taskOverrides[task.id]
        if (!ov) continue
        task.target = {
          ...task.target,
          ...(ov.provider ? { provider: ov.provider } : {}),
          ...('accountId' in ov ? { accountId: ov.accountId ?? null } : {}),
          ...('modelId' in ov ? { modelId: ov.modelId ?? null } : {}),
          ...('effort' in ov ? { effort: ov.effort ?? null } : {})
        }
      }
    }

    const approvedAt = now()
    if (orch.state.reviewRequestedAt !== undefined) {
      orch.state.reviewDwellMs = Math.max(0, approvedAt - orch.state.reviewRequestedAt)
    }
    orch.state.authority = {
      mode: 'reviewed_plan',
      approvedCommands: dedupeCommands(orch.state.plan.verificationCommands),
      cwdIdentity: canonicalCwdIdentity(orch.state.cwd),
      planDigest: computePlanDigest(orch.state.plan, orch.state.cwd),
      taskBindingsDigest: computeTaskBindingsDigest(orch.state.plan),
      approvalRevision: currentRevision + 1,
      approvedAt,
      acceptanceProfile: orch.state.acceptanceProfile
    }
    delete orch.state.requiresReviewReason

    if (orch.approvalResolver) {
      publish(orch)
      const resolveApproval = orch.approvalResolver
      orch.approvalResolver = undefined
      resolveApproval(true)
    } else {
      orch.state.status = 'paused'
      publish(orch)
    }
    return { ok: true }
  }

  const cancelRun = (runId: string): boolean => {
    const orch = runs.get(runId)
    if (!orch) return false
    if (orch.state.status === 'completed' || orch.state.status === 'cancelled') {
      return false
    }

    orch.state.cancelRequestedAt ??= now()
    delete orch.state.pauseRequestedAt
    orch.abortController.abort()
    publish(orch)

    if (orch.approvalResolver) {
      const resolveApproval = orch.approvalResolver
      orch.approvalResolver = undefined
      resolveApproval(false)
    } else if (orch.state.status === 'paused') {
      for (const task of orch.state.plan.tasks) {
        const res = orch.state.results[task.id]
        if (!isTaskAccepted(res)) {
          orch.state.taskStatuses[task.id] = 'cancelled'
          orch.state.results[task.id] = {
            taskId: task.id,
            status: 'cancelled',
            summary: 'Cancelled while paused.',
            changedFiles: [],
            verificationEvidence: [],
            blockers: ['Cancelled'],
            handoffNotes: '',
            durationMs: 0,
            accepted: false
          }
        }
      }
      orch.state.status = 'cancelled'
      orch.state.endedAt = now()
      orch.state.finalSummary = compactOrchestratorSummary(
        orch.state.plan.goal,
        Object.values(orch.state.results)
      )
      publish(orch)
    }
    return true
  }

  const drainRun = async (orch: ActiveOrchestration, timeoutMs: number): Promise<void> => {
    const runId = orch.state.id
    const boundedTimeout = Math.max(20, timeoutMs)
    const waitWorkers = Promise.allSettled(Array.from(orch.workerPromises))
    const waitCompletion = Promise.allSettled([orch.completionPromise])
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<'timeout'>((resolvePromise) => {
      drainTimer = setTimeout(() => resolvePromise('timeout'), boundedTimeout)
    })

    const [poolDrained, raceWinner] = await Promise.all([
      deps.pool.waitForRunDrain(`${runId}:`, boundedTimeout),
      Promise.race([
        Promise.all([waitWorkers, waitCompletion]).then(() => 'drained' as const),
        timeoutPromise
      ])
    ])
    if (drainTimer !== undefined) clearTimeout(drainTimer)

    if (!poolDrained || raceWinner === 'timeout' || orch.cleanupUnconfirmed) {
      orch.state.cleanupRequiredReason ??= !poolDrained
        ? 'Timed out waiting for the mission to release its execution leases.'
        : raceWinner === 'timeout'
          ? 'Timed out waiting for worker cleanup.'
          : 'Worker cleanup could not be confirmed.'
    }
  }

  const cancelRunAsync = async (runId: string, timeoutMs = 5_000): Promise<boolean> => {
    const orch = runs.get(runId)
    if (!orch || orch.state.status === 'completed') return false
    if (orch.state.status !== 'cancelled') cancelRun(runId)
    if (orch.stopPromise) await orch.stopPromise
    await drainRun(orch, timeoutMs)
    // Finalize any still-active attempts deterministically without waiting forever for a hung child.
    for (const [taskId, ctx] of Array.from(orch.activeWorkers.entries())) {
      const existing = orch.state.results[taskId]
      if (!isTaskAccepted(existing)) {
        const cancelRes: TaskResult = {
          taskId,
          status: 'cancelled',
          summary: 'Cancelled after bounded drain.',
          changedFiles: [],
          verificationEvidence: [],
          blockers: ['Cancelled'],
          handoffNotes: '',
          accountId: ctx.accountId,
          accountLabel: ctx.accountLabel,
          provider: ctx.provider,
          modelId: ctx.modelId,
          durationMs: Math.max(0, now() - (ctx.timings.spawnedAt ?? ctx.timings.queuedAt ?? now())),
          attemptNumber: ctx.attemptNumber,
          attemptId: ctx.attemptId,
          accepted: false
        }
        orch.state.results[taskId] = cancelRes
        orch.state.taskStatuses[taskId] = 'cancelled'
        if (ctx.startStarted) {
          await emitLifecycleEndOnce(
            orch,
            ctx.task,
            ctx.attemptId,
            ctx.attemptNumber,
            ctx.accountId,
            ctx.accountLabel,
            ctx.provider,
            cancelRes
          )
        }
      }
    }

    for (const task of orch.state.plan.tasks) {
      const existing = orch.state.results[task.id]
      if (!isTaskAccepted(existing) && existing?.status !== 'cancelled') {
        orch.state.taskStatuses[task.id] = 'cancelled'
        orch.state.results[task.id] = {
          taskId: task.id,
          status: 'cancelled',
          summary: 'Cancelled.',
          changedFiles: [],
          verificationEvidence: [],
          blockers: ['Cancelled'],
          handoffNotes: '',
          durationMs: 0,
          accepted: false
        }
      }
    }

    orch.state.status = 'cancelled'
    orch.state.endedAt ??= now()
    orch.state.finalSummary = compactOrchestratorSummary(
      orch.state.plan.goal,
      Object.values(orch.state.results)
    )
    await publishAndFlush(orch)
    await deps.checkpointStore?.flush()
    return true
  }

  const pauseRun = (runId: string, timeoutMs = 5_000): Promise<boolean> => {
    const orch = runs.get(runId)
    if (!orch || orch.state.cancelRequestedAt !== undefined) return Promise.resolve(false)
    if (orch.stopPromise) return orch.stopPromise
    if (!['planning', 'running', 'verifying'].includes(orch.state.status)) return Promise.resolve(false)
    orch.state.pauseRequestedAt = now()
    orch.abortController.abort()
    const reason = 'Paused. Resume from the last accepted task.'
    orch.stopPromise = (async () => {
      await publishAndFlush(orch).catch((err) => {
        console.error('[orchestrator] Could not persist pause request:', err)
      })
      await drainRun(orch, timeoutMs)
      if (orch.state.cancelRequestedAt !== undefined || orch.state.status === 'completed') return false
      for (const task of orch.state.plan.tasks) {
        if (isTaskAccepted(orch.state.results[task.id])) continue
        for (const attempt of orch.state.attemptHistory?.[task.id] ?? []) {
          if (attempt.outcome !== undefined) continue
          attempt.interruptedAt = now()
          attempt.completedAt = attempt.interruptedAt
          attempt.outcome = 'cancelled'
          if (attempt.inbox) {
            attempt.inbox.result = { status: 'cancelled', accepted: false, summary: reason }
          }
        }
        delete orch.state.results[task.id]
        orch.state.taskStatuses[task.id] = 'pending'
      }
      delete orch.state.pauseRequestedAt
      delete orch.state.endedAt
      orch.state.status = 'paused'
      orch.state.error = orch.state.cleanupRequiredReason ?? reason
      await publishAndFlush(orch)
      for (const task of orch.state.plan.tasks) {
        for (const attempt of orch.state.attemptHistory?.[task.id] ?? []) {
          await projectTerminalAttempt(orch, task, attempt)
        }
      }
      return true
    })().finally(() => { orch.stopPromise = undefined })
    return orch.stopPromise
  }

  return {
    async initFromStore(): Promise<void> {
      if (!deps.checkpointStore) return
      const recovered = await deps.checkpointStore.markInterruptedAsPaused()
      for (const saved of recovered) {
        if (!runs.has(saved.id)) {
          runs.set(saved.id, makeOrchestration(saved))
        }
        const orch = runs.get(saved.id)!
        for (const task of orch.state.plan.tasks) {
          for (const attempt of orch.state.attemptHistory?.[task.id] ?? []) {
            await projectTerminalAttempt(orch, task, attempt)
          }
        }
      }
    },

    startRun(params: StartOrchestrationParams): OrchestrationRunState {
      if (params.acceptanceProfile) params = { ...params, requireApproval: true }
      const id = params.plan?.id || uuid()
      const initialPlan: OrchestrationPlan = params.plan ?? {
        id,
        goal: params.goal,
        mode: 'delegated',
        reason: '',
        invariants: [],
        tasks: [],
        verificationCommands: params.defaultVerificationCommands ?? [],
        budgets: { ...DEFAULT_ORCHESTRATION_BUDGETS }
      }
      const authority = buildInitialAuthority(
        initialPlan,
        params.cwd,
        params.requireApproval,
        params.defaultVerificationCommands
      )
      const initialState: OrchestrationRunState = {
        id,
        chatId: params.chatId,
        cwd: params.cwd,
        plan: initialPlan,
        status: params.plan ? 'running' : 'planning',
        taskStatuses: {},
        results: {},
        startedAt: now(),
        formatVersion: 2,
        authority,
        acceptanceProfile: params.acceptanceProfile,
        ...(!params.plan ? {
          planningInputs: {
            orchestratorConfig: params.orchestratorConfig,
            workerDefaultConfig: params.workerDefaultConfig,
            requireApproval: params.requireApproval,
            defaultVerificationCommands: params.defaultVerificationCommands
          }
        } : {})
      }
      const orch = makeOrchestration(initialState, {
        ...(params.acceptanceChecks ? { acceptanceChecks: params.acceptanceChecks } : {}),
        autoPromoteVerifiedEdits: params.autoPromoteVerifiedEdits,
        requireApproval: params.requireApproval
      })
      runs.set(id, orch)
      publish(orch)
      orch.completionPromise = runPipeline(orch, params)
      return structuredClone(orch.state)
    },

    async resumeRun(runId: string): Promise<OrchestrationRunState | null> {
      let orch = runs.get(runId)
      if (!orch && deps.checkpointStore) {
        const persisted = await deps.checkpointStore.getRun(runId)
        if (persisted) {
          orch = makeOrchestration(persisted)
          runs.set(runId, orch)
        }
      }
      if (!orch) return null
      if (orch.stopPromise) return structuredClone(orch.state)

      // Reject terminal or already-active runs.
      if (
        orch.state.status === 'completed' ||
        orch.state.status === 'cancelled' ||
        orch.state.status === 'running' ||
        orch.state.status === 'planning' ||
        orch.state.status === 'verifying'
      ) {
        return structuredClone(orch.state)
      }

      if (orch.state.cleanupRequiredReason) {
        orch.state.status = 'failed'
        orch.state.error = `Cannot resume while cleanup is unconfirmed: ${orch.state.cleanupRequiredReason}`
        await publishAndFlush(orch)
        return structuredClone(orch.state)
      }

      if (orch.state.status === 'awaiting_approval') {
        orch.state.requiresReviewReason ??= 'Run requires plan and command approval before resuming.'
        await publishAndFlush(orch)
        return structuredClone(orch.state)
      }
      if (orch.state.stagedPromotion) return structuredClone(orch.state)

      if (orch.state.status === 'paused' && orch.state.plan.tasks.length === 0 && orch.state.planningInputs) {
        const planningInputs = orch.state.planningInputs
        delete orch.state.error
        delete orch.state.endedAt
        orch.abortController = new AbortController()
        orch.state.status = 'planning'
        orch.completionPromise = runPipeline(orch, {
          ...planningInputs,
          chatId: orch.state.chatId,
          cwd: orch.state.cwd,
          goal: orch.state.plan.goal,
          acceptanceProfile: orch.state.acceptanceProfile
        })
        return structuredClone(orch.state)
      }

      // Revalidate CommandAuthority; missing or stale authority returns to awaiting_approval.
      const authCheck = isValidCommandAuthority(
        orch.state.authority,
        orch.state.plan,
        orch.state.cwd,
        orch.state.acceptanceProfile
      )
      if (!authCheck.ok || orch.state.requiresReviewReason) {
        orch.state.status = 'awaiting_approval'
        orch.state.requiresReviewReason ??= !authCheck.ok
          ? authCheck.reason
          : 'Plan requires review before resuming.'
        await publishAndFlush(orch)
        return structuredClone(orch.state)
      }
      if (orch.state.acceptanceProfile) {
        try {
          await deps.validateAcceptanceProfile?.(orch.state.cwd, orch.state.acceptanceProfile)
        } catch (err) {
          orch.state.status = 'awaiting_approval'
          orch.state.requiresReviewReason = err instanceof Error ? err.message : 'Review the verification profile.'
          await publishAndFlush(orch)
          return structuredClone(orch.state)
        }
      }

      const checked = validatePlan(orch.state.plan)
      if (!checked.ok) {
        orch.state.status = 'failed'
        orch.state.error = `Cannot resume invalid plan: ${checked.errors.join(' ')}`
        await publishAndFlush(orch)
        return structuredClone(orch.state)
      }

      const isMutatingPlan = hasMutatingTasks(orch.state.plan)
      if (isMutatingPlan) {
        const cleanupBlock = findBlockingCleanupOnCwd(orch.state.cwd, orch.state.id)
        if (cleanupBlock) {
          orch.state.status = 'failed'
          orch.state.error = `Cannot resume mutating run while prior cleanup is unconfirmed: ${cleanupBlock}`
          await publishAndFlush(orch)
          return structuredClone(orch.state)
        }
        const preflight = await inspectProjectForEdits(orch.state.cwd)
        if (!preflight.eligible) {
          orch.state.status = 'failed'
          orch.state.error =
            preflight.reason ?? 'Project is no longer clean Git for unattended editing resume.'
          await publishAndFlush(orch)
          return structuredClone(orch.state)
        }
        if (orch.state.baselineRevision && preflight.headSha !== orch.state.baselineRevision) {
          orch.state.status = 'awaiting_approval'
          orch.state.requiresReviewReason = `Project HEAD moved from ${orch.state.baselineRevision} to ${preflight.headSha}; review required before resuming.`
          await publishAndFlush(orch)
          return structuredClone(orch.state)
        }
        orch.state.baselineRevision ??= preflight.headSha
      }

      // Reuse ONLY tasks with status === 'completed' && accepted === true (and intact staged patch if mutating).
      for (const task of orch.state.plan.tasks) {
        const existing = orch.state.results[task.id]
        if (!isTaskAccepted(existing)) {
          delete orch.state.results[task.id]
          orch.state.taskStatuses[task.id] = 'pending'
          continue
        }
        if (task.role !== 'research_readonly') {
          let patch = orch.collectedPatches.get(task.id) ?? null
          if (!patch) {
            patch = await loadTaskPatchArtifact(
              stagingRoot,
              orch.state.id,
              task.id,
              orch.state.baselineRevision
            )
            if (patch) {
              orch.collectedPatches.set(task.id, patch)
            }
          }
          if (!patch) {
            delete orch.state.results[task.id]
            orch.state.taskStatuses[task.id] = 'pending'
          }
        }
      }

      delete orch.state.error
      delete orch.state.endedAt
      delete orch.state.cancelRequestedAt
      orch.abortController = new AbortController()

      const routings = deps.getAgentRoutings ? await deps.getAgentRoutings() : {}
      const accounts = await deps.listAccounts()
      const fallbackProvider = accounts[0]?.provider ?? 'claude'

      const timer = setTimeout(
        () => orch.abortController.abort(),
        orch.state.plan.budgets.maxRunDurationMs
      )
      timer.unref?.()
      orch.completionPromise = executeWavesAndVerify(orch, checked.waves, routings, fallbackProvider)
        .catch(async (err) => {
          if (orch.state.pauseRequestedAt !== undefined && orch.state.cancelRequestedAt === undefined) return orch.state
          orch.state.status = orch.abortController.signal.aborted && !(err instanceof CheckpointWriteError)
            ? 'cancelled'
            : 'failed'
          orch.state.error = err instanceof Error ? err.message : String(err)
          orch.state.endedAt = now()
          await publishAndFlush(orch).catch((saveError) => {
            console.error('[orchestrator] Could not persist resume failure:', saveError)
            deps.emitState?.(structuredClone(orch.state))
          })
          return orch.state
        })
        .finally(() => clearTimeout(timer))

      return structuredClone(orch.state)
    },

    async waitForRun(runId: string): Promise<OrchestrationRunState | null> {
      const orch = runs.get(runId)
      if (!orch) return null
      return orch.completionPromise
    },

    approveRun(
      runId: string,
      taskOverridesOrOpts?: Record<string, TaskTargetOverride> | OrchestrationApproveOptions
    ): boolean {
      const opts: OrchestrationApproveOptions | undefined =
        taskOverridesOrOpts === undefined
          ? undefined
          : isApproveOptions(taskOverridesOrOpts)
            ? taskOverridesOrOpts
            : { taskOverrides: taskOverridesOrOpts }
      return approveRunChecked(runId, opts).ok
    },

    approveRunChecked,

    async promoteStagedRun(
      runId: string
    ): Promise<{ ok: boolean; state?: OrchestrationRunState; error?: string }> {
      let orch = runs.get(runId)
      if (!orch && deps.checkpointStore) {
        const persisted = await deps.checkpointStore.getRun(runId)
        if (persisted) {
          orch = makeOrchestration(persisted)
          runs.set(runId, orch)
        }
      }
      if (!orch) {
        return { ok: false, error: `Orchestration run "${runId}" not found.` }
      }
      const staged = orch.state.stagedPromotion
      if (!staged) {
        return { ok: false, error: `Run "${runId}" has no staged changes to promote.` }
      }
      if (orch.state.cleanupRequiredReason) {
        return { ok: false, error: orch.state.cleanupRequiredReason }
      }
      const auth = isValidCommandAuthority(orch.state.authority, orch.state.plan, orch.state.cwd, orch.state.acceptanceProfile)
      if (!auth.ok) return { ok: false, error: auth.reason }
      if (orch.state.acceptanceProfile) {
        try {
          await deps.validateAcceptanceProfile?.(orch.state.cwd, orch.state.acceptanceProfile)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Could not verify the review profile.' }
        }
      }

      const acquireExclusiveLease = (): Promise<() => void> =>
        deps.pool.acquire({
          runId: `${runId}:promote:${uuid().slice(0, 8)}`,
          accountId: 'host',
          workspacePath: orch!.state.cwd,
          lockMode: 'project_promote'
        })

      let hasJournal: boolean
      try {
        await readFile(staged.journalPath, 'utf8')
        hasJournal = true
      } catch {
        hasJournal = false
      }

      let bundle: StagedBundleFile
      try {
        const payload = await readFile(staged.patchBundlePath, 'utf8')
        if (staged.bundleDigest && createHash('sha256').update(payload).digest('hex') !== staged.bundleDigest) {
          return { ok: false, error: 'The staged patch changed after verification.' }
        }
        bundle = JSON.parse(payload) as StagedBundleFile
        if (bundle.runId !== runId || bundle.baselineHead !== orch.state.baselineRevision) {
          return { ok: false, error: 'The staged patch belongs to a different mission or baseline.' }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, error: `Failed to read staged patch bundle: ${msg}` }
      }
      let promoRes: Awaited<ReturnType<typeof promoteStagedPatch>>
      if (hasJournal) {
        promoRes = await resumePromotion({
          journalPath: staged.journalPath,
          acquireExclusiveLease
        })
      } else {
        promoRes = await promoteStagedPatch({
          projectRoot: orch.state.cwd,
          runId,
          baselineHead: bundle.baselineHead,
          files: bundle.files,
          journalPath: staged.journalPath,
          acquireExclusiveLease
        })
      }

      const expectedCount = orch.state.plan.tasks.filter((t) => t.role !== 'research_readonly').length
      const checks = orch.state.verification?.checks ?? []
      const commandPassedCount = checks.filter((c) => c.passed).length
      const commandTotalCount = checks.length

      await applyPromotionOutcomeToState(
        orch,
        promoRes,
        expectedCount,
        commandPassedCount,
        commandTotalCount
      )

      return promoRes.ok
        ? { ok: true, state: structuredClone(orch.state) }
        : { ok: false, state: structuredClone(orch.state), error: promoRes.reason }
    },

    async discardStagedRun(
      runId: string
    ): Promise<{ ok: boolean; state?: OrchestrationRunState; error?: string }> {
      let orch = runs.get(runId)
      if (!orch && deps.checkpointStore) {
        const persisted = await deps.checkpointStore.getRun(runId)
        if (persisted) {
          orch = makeOrchestration(persisted)
          runs.set(runId, orch)
        }
      }
      if (!orch) {
        return { ok: false, error: `Orchestration run "${runId}" not found.` }
      }

      await cleanupStagingArtifacts(stagingRoot, runId).catch(() => {})
      delete orch.state.stagedPromotion
      delete orch.state.requiresReviewReason

      const expectedCount = orch.state.plan.tasks.filter((t) => t.role !== 'research_readonly').length
      const checks = orch.state.verification?.checks ?? []
      const commandPassedCount = checks.filter((c) => c.passed).length
      const commandTotalCount = checks.length

      for (const task of orch.state.plan.tasks) {
        if (task.role === 'research_readonly') continue
        const res = orch.state.results[task.id]
        if (res?.deliveryEvidence) {
          res.deliveryEvidence = {
            ...res.deliveryEvidence,
            verdict: 'not_delivered',
            reason: 'Staged changes discarded by operator.'
          }
        }
      }

      orch.state.delivery = {
        verdict: 'not_delivered',
        appliedCount: 0,
        expectedCount,
        commandPassedCount,
        commandTotalCount,
        headline: 'Staged changes discarded by operator.',
        nextAction: 'none'
      }
      orch.state.status = 'cancelled'
      orch.state.endedAt = now()
      orch.state.finalSummary = compactOrchestratorSummary(
        orch.state.plan.goal,
        Object.values(orch.state.results)
      )
      await publishAndFlush(orch)
      return { ok: true, state: structuredClone(orch.state) }
    },

    cancelRun,
    cancelRunAsync,
    pauseRun,

    async pauseAllActive(timeoutMs = 5_000): Promise<void> {
      await Promise.allSettled(Array.from(runs, ([runId]) => pauseRun(runId, timeoutMs)))
      await pendingCheckpoint
      await deps.checkpointStore?.flush()
    },

    async cancelAllActive(timeoutMs = 5_000): Promise<void> {
      const activeIds: string[] = []
      for (const orch of runs.values()) {
        if (
          orch.state.status === 'planning' ||
          orch.state.status === 'awaiting_approval' ||
          orch.state.status === 'running' ||
          orch.state.status === 'verifying'
        ) {
          activeIds.push(orch.state.id)
        }
      }
      await Promise.all(activeIds.map((id) => cancelRunAsync(id, timeoutMs)))
      await pendingCheckpoint
      await deps.checkpointStore?.flush()
    },

    async flushCheckpoints(): Promise<void> {
      await pendingCheckpoint
      await deps.checkpointStore?.flush()
    },

    getRun(runId: string): OrchestrationRunState | null {
      const orch = runs.get(runId)
      return orch ? structuredClone(orch.state) : null
    },

    listRuns(chatId?: string): OrchestrationRunState[] {
      const list = Array.from(runs.values())
        .map((r) => r.state)
        .filter((s) => (chatId ? s.chatId === chatId : true))
        .sort((a, b) => b.startedAt - a.startedAt)
      return structuredClone(list)
    }
  }
}
