import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { UsageData } from '../../../shared/account'
import type { PublicAccountView } from '../../../shared/accounts'
import type { ProjectInfo } from '../../../shared/ipc'
import type {
  EffortLevel,
  ModelLists,
  ModelOption,
  ProviderId
} from '../../../shared/models'
import { LEVEL_LABELS, stripProvider } from '../../../shared/models'
import type {
  DeliveryVerdict,
  LiveAgentActivity,
  OrchestrationRunState,
  OrchestrationRunStatus,
  RunDeliverySummary,
  TaskTargetOverride,
  TokenUsageSummary,
  ProjectVerificationProfile,
  WorkerRole,
  WorkerTaskStatus
} from '../../../shared/orchestration'
import { PROVIDERS, providerModels } from '../../../shared/providers'
import { sumRunUsage } from '../../../shared/orchestration'
import NoProject from '../components/NoProject'
import { useAccounts } from '../hooks/useAccounts'
import './OrchestrateScreen.css'

type OrchestrateScreenProps = {
  project: ProjectInfo | null
  projectLoaded: boolean
  onOpenProject: () => void
  onOpenLogins: () => void
}

const STARTER_PROMPTS = [
  'Audit the codebase architecture, map key modules, and check lint/typecheck health.',
  'Review recent code for bugs, security risks, and missing edge-case tests.',
  'Plan a safe refactor across frontend and backend, implement in parallel, and verify tests.'
]

const ROLE_LABELS: Record<WorkerRole, string> = {
  research_readonly: 'Read-only',
  workspace_edit: 'Edit files',
  workspace_edit_and_shell: 'Edit + Shell'
}

const STATUS_LABELS: Record<OrchestrationRunStatus, string> = {
  planning: 'Planning',
  awaiting_approval: 'Needs Approval',
  running: 'Running',
  verifying: 'Verifying',
  paused: 'Paused',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled'
}

const TASK_STATUS_LABELS: Record<WorkerTaskStatus, string> = {
  pending: 'PENDING',
  queued: 'QUEUED',
  running: 'RUNNING',
  completed: 'COMPLETED',
  failed: 'FAILED',
  blocked: 'BLOCKED',
  cancelled: 'CANCELLED',
  unverified: 'UNVERIFIED'
}

const DELIVERY_TONE: Record<DeliveryVerdict, 'pass' | 'warn' | 'fail'> = {
  delivered: 'pass',
  baseline_satisfied: 'pass',
  staged_pending_promotion: 'warn',
  needs_human_verification: 'warn',
  not_delivered: 'fail',
  conflict: 'fail'
}

const NEXT_ACTION_LABELS: Record<NonNullable<RunDeliverySummary['nextAction']>, string> = {
  choose_capable_worker: 'Choose capable worker',
  retry_capability_check: 'Retry capability check',
  review_staged_changes: 'Review staged changes',
  retry_after_quota: 'Retry after quota reset',
  resolve_conflict: 'Resolve conflict',
  none: ''
}

function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function modelsForProvider(lists: ModelLists | null, provider: ProviderId): ModelOption[] {
  if (!lists) return []
  return providerModels(lists, provider)
}

function effortLevelsFor(
  provider: ProviderId,
  modelValue: string,
  models: readonly ModelOption[]
): EffortLevel[] {
  if (modelValue) {
    const found = models.find((m) => m.value === modelValue)
    if (found && found.effortLevels !== null) return found.effortLevels
  }
  if (provider === 'codex') return ['low', 'medium', 'high', 'xhigh']
  if (provider === 'claude') return ['low', 'medium', 'high', 'max']
  return ['low', 'medium', 'high']
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return `${mins}m ${String(rem).padStart(2, '0')}s`
}

function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  if (safe < 1000) return `${safe}ms`
  return formatDuration(safe)
}

function formatAge(ts: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function formatExactTokensLine(usage: TokenUsageSummary | undefined): string {
  if (!usage) return 'Unknown (—)'
  const inVal =
    typeof usage.inputTokens === 'number' ? usage.inputTokens.toLocaleString() : '—'
  const cachedPart =
    typeof usage.cachedInputTokens === 'number'
      ? ` (${usage.cachedInputTokens.toLocaleString()} cached)`
      : ''
  const outVal =
    typeof usage.outputTokens === 'number' ? usage.outputTokens.toLocaleString() : '—'
  const parts = [`In ${inVal}${cachedPart}`, `Out ${outVal}`]
  if (usage.reportedInputTokens !== undefined) parts.push(`Reported input ${usage.reportedInputTokens.toLocaleString()}`)
  if (usage.cacheReadTokens !== undefined) parts.push(`Cache reads ${usage.cacheReadTokens.toLocaleString()}`)
  return parts.join(' · ')
}

function formatResetEta(resetsAt: number | null, nowMs: number): string {
  if (!resetsAt) return ''
  const diff = resetsAt - nowMs
  if (diff <= 0) return 'resets soon'
  const mins = Math.ceil(diff / 60_000)
  if (mins < 60) return `resets in ${mins}m`
  const hrs = Math.floor(mins / 60)
  const remM = mins % 60
  return `resets in ${hrs}h ${remM}m`
}

function usagePillLabel(usage: TokenUsageSummary | undefined): string | null {
  if (!usage) return null
  const parts: string[] = []
  if (typeof usage.inputTokens === 'number') parts.push(`In ${formatTokens(usage.inputTokens)}`)
  if (typeof usage.reportedInputTokens === 'number') parts.push(`Reported input ${formatTokens(usage.reportedInputTokens)}`)
  if (typeof usage.cacheReadTokens === 'number') parts.push(`Cache reads ${formatTokens(usage.cacheReadTokens)}`)
  if (typeof usage.outputTokens === 'number') parts.push(`Out ${formatTokens(usage.outputTokens)}`)
  if (typeof usage.costUsd === 'number') {
    parts.push(`$${usage.costUsd.toFixed(3)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function liveThoughtMs(activity: LiveAgentActivity, nowMs: number, isActive: boolean): number {
  const runningDelta =
    isActive && activity.phase === 'thinking' && activity.thoughtStartedAt !== undefined
      ? Math.max(0, nowMs - activity.thoughtStartedAt)
      : 0
  return activity.thoughtMs + runningDelta
}

function isLiveStatus(status: OrchestrationRunStatus): boolean {
  return status === 'planning' || status === 'running' || status === 'verifying'
}

function isTerminalStatus(status: OrchestrationRunStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'paused'
  )
}

function formatEffortLabel(effort: string | null | undefined): string {
  if (!effort || effort === 'auto') return 'AUTO'
  return LEVEL_LABELS[effort as EffortLevel] ?? effort.toUpperCase()
}

function formatRunProgress(run: OrchestrationRunState): string {
  if (run.plan.mode === 'direct') return 'Direct response · 0 workers ran'
  const completedCount = run.plan.tasks.filter(
    (t) => run.taskStatuses[t.id] === 'completed'
  ).length
  const totalTasks = run.plan.tasks.length
  if (totalTasks > 0) return `${completedCount} / ${totalTasks} tasks`
  if (run.status === 'completed') return '0 tasks completed'
  if (isTerminalStatus(run.status)) return 'Stopped during planning (0 tasks)'
  return 'Planning...'
}

function formatRailMeta(run: OrchestrationRunState): string {
  if (run.plan.mode === 'direct') return 'Direct · 0 workers'
  const done = run.plan.tasks.filter((t) => run.taskStatuses[t.id] === 'completed').length
  const total = run.plan.tasks.length
  if (total > 0) return `${done}/${total} tasks`
  if (run.status === 'completed') return '0 tasks'
  if (isTerminalStatus(run.status)) return 'Stopped (0 tasks)'
  return 'Planning'
}

function AgentTelemetryBadge({
  roleTitle,
  provider,
  accountLabel,
  account,
  modelId,
  effort,
  usage,
  quota,
  nowMs
}: {
  roleTitle: 'ORCHESTRATOR' | 'EXECUTOR'
  provider: ProviderId
  accountLabel: string | null
  account: PublicAccountView | null
  modelId: string | null
  effort?: string | null
  usage: TokenUsageSummary | undefined
  quota: UsageData | undefined
  nowMs: number
}): React.JSX.Element {
  const tooltipId = useId()
  const wrapRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [placement, setPlacement] = useState<{
    alignRight: boolean
    alignTop: boolean
    shiftX: number
  }>({ alignRight: false, alignTop: false, shiftX: 0 })

  const isOpen = (hovered || focused) && !dismissed

  useLayoutEffect(() => {
    if (!isOpen) return
    const wrap = wrapRef.current
    const tip = tooltipRef.current
    if (!wrap || !tip) return

    const container = wrap.closest('.orch__main')
    const cRect = container ? container.getBoundingClientRect() : null
    const safeLeft = Math.max(8, cRect ? cRect.left + 8 : 8)
    const safeRight = Math.min(window.innerWidth - 8, cRect ? cRect.right - 8 : window.innerWidth - 8)
    const safeTop = Math.max(8, cRect ? cRect.top + 8 : 8)
    const safeBottom = Math.min(
      window.innerHeight - 8,
      cRect ? cRect.bottom - 8 : window.innerHeight - 8
    )

    const wRect = wrap.getBoundingClientRect()
    const tWidth = tip.offsetWidth
    const tHeight = tip.offsetHeight

    let alignRight = false
    let shiftX = 0

    if (wRect.left + tWidth > safeRight) {
      if (wRect.right - tWidth >= safeLeft) {
        alignRight = true
      } else {
        shiftX = Math.max(safeLeft - wRect.left, safeRight - wRect.left - tWidth)
      }
    } else if (wRect.left < safeLeft) {
      shiftX = safeLeft - wRect.left
    }

    const alignTop =
      wRect.bottom + 6 + tHeight > safeBottom && wRect.top - 6 - tHeight >= safeTop

    setPlacement((prev) =>
      prev.alignRight === alignRight && prev.alignTop === alignTop && prev.shiftX === shiftX
        ? prev
        : { alignRight, alignTop, shiftX }
    )
  }, [isOpen])

  const shortModel = modelId ? stripProvider(modelId) : 'auto'
  const modelTier = provider === 'gemini' ? /-(low|medium|high|xhigh|max)$/i.exec(shortModel)?.[1] : undefined
  const effectiveEffort = modelTier ?? effort
  const effortTag = !modelTier && effort && effort !== 'auto' ? ` · ${formatEffortLabel(effort)}` : ''
  const tokensText = usagePillLabel(usage)
  const fiveHr = quota?.five_hour
  const sevenDay = quota?.seven_day
  const rateLimited = Boolean(account?.rateLimit && account.rateLimit.resetAt > nowMs)
  const tierLabel = account?.subscriptionType
    ? `${account.subscriptionType} · ${account.billingKind === 'api_key' ? 'API Key' : 'Subscription'}`
    : account?.billingKind === 'api_key'
      ? 'API Key'
      : 'Subscription'

  return (
    <span
      ref={wrapRef}
      className={`orch__tooltip-wrap${isOpen ? ' orch__tooltip-wrap--open' : ''}`}
      tabIndex={0}
      aria-describedby={isOpen ? tooltipId : undefined}
      onMouseEnter={() => {
        setHovered(true)
        setDismissed(false)
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => {
        setFocused(true)
        setDismissed(false)
      }}
      onBlur={() => {
        setFocused(false)
        setDismissed(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && isOpen) {
          e.preventDefault()
          e.stopPropagation()
          setDismissed(true)
        }
      }}
    >
      <span
        className={`orch__model-pill${roleTitle === 'ORCHESTRATOR' ? ' orch__model-pill--orch' : ''}`}
      >
        {PROVIDERS[provider].name}
        {accountLabel ? ` · ${accountLabel}` : ''} · {shortModel}
        {effortTag}
      </span>
      {tokensText && <span className="orch__token-pill">{tokensText}</span>}

      <div
        ref={tooltipRef}
        id={tooltipId}
        className={`orch__tooltip${placement.alignRight ? ' orch__tooltip--align-right' : ''}${placement.alignTop ? ' orch__tooltip--align-top' : ''}`}
        style={
          !placement.alignRight && placement.shiftX !== 0
            ? { left: `${placement.shiftX}px` }
            : undefined
        }
        role="tooltip"
        aria-hidden={!isOpen}
      >
        <div className="orch__tooltip-title">
          {roleTitle} · {PROVIDERS[provider].name}
        </div>
        <div className="orch__tooltip-row">
          <span>Account</span>
          <strong>
            {account?.label ?? accountLabel ?? 'Default'} ({tierLabel})
          </strong>
        </div>
        <div className="orch__tooltip-row">
          <span>Model ID</span>
          <strong>{modelId ?? 'Provider default (auto)'}</strong>
        </div>
        <div className="orch__tooltip-row">
          <span>Reasoning</span>
          <strong>{formatEffortLabel(effectiveEffort)}</strong>
        </div>

        <div className="orch__tooltip-sep" />
        <div className="orch__tooltip-row">
          <span>Tokens</span>
          <strong>{formatExactTokensLine(usage)}</strong>
        </div>
        {typeof usage?.cachedInputTokens === 'number' && (
          <div className="orch__tooltip-row">
            <span>Cached (in input)</span>
            <strong>{usage.cachedInputTokens.toLocaleString()}</strong>
          </div>
        )}
        {typeof usage?.costUsd === 'number' && (
          <div className="orch__tooltip-row">
            <span>Est. Cost</span>
            <strong>${usage.costUsd.toFixed(4)}</strong>
          </div>
        )}

        <div className="orch__tooltip-sep" />
        {rateLimited && account?.rateLimit ? (
          <div className="orch__tooltip-row orch__tooltip-row--warn">
            <span>Quota Left</span>
            <strong>Rate-limited ({formatResetEta(account.rateLimit.resetAt, nowMs)})</strong>
          </div>
        ) : fiveHr?.percent !== null && fiveHr?.percent !== undefined ? (
          <>
            <div className="orch__tooltip-row">
              <span>5h Session Left</span>
              <strong>
                {Math.max(0, 100 - fiveHr.percent)}%{' '}
                {fiveHr.resetsAt ? `(${formatResetEta(fiveHr.resetsAt, nowMs)})` : ''}
              </strong>
            </div>
            {sevenDay?.percent !== null && sevenDay?.percent !== undefined && (
              <div className="orch__tooltip-row">
                <span>7d Weekly Left</span>
                <strong>{Math.max(0, 100 - sevenDay.percent)}%</strong>
              </div>
            )}
          </>
        ) : account?.billingKind === 'api_key' ? (
          <div className="orch__tooltip-row">
            <span>Quota Left</span>
            <strong>Pay-as-you-go API key</strong>
          </div>
        ) : (
          <div className="orch__tooltip-row">
            <span>Quota Left</span>
            <strong>
              {provider === 'claude'
                ? 'Awaiting Claude rate_limit_event'
                : 'Quota unknown (CLI does not expose %)'}
            </strong>
          </div>
        )}
      </div>
    </span>
  )
}

function ActivityTrace({
  activity,
  isActive,
  nowMs,
  label
}: {
  activity: LiveAgentActivity | undefined
  isActive: boolean
  nowMs: number
  label: string
}): React.JSX.Element | null {
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  if (!activity && !isActive) return null

  const open = userOpen !== null ? userOpen : isActive
  const thoughtMs = activity ? liveThoughtMs(activity, nowMs, isActive) : 0
  const elapsedMs = activity ? Math.max(0, nowMs - activity.startedAt) : 0
  const thoughtsText = activity?.thoughts.trim() ?? ''
  const recentTools = activity?.recentTools ?? []
  const currentTool = isActive ? activity?.currentTool : undefined
  const hasDetails = thoughtsText.length > 0 || recentTools.length > 0 || Boolean(currentTool)

  if (!isActive && !hasDetails && thoughtMs < 1000) return null

  const phaseText = !isActive
    ? thoughtMs >= 1000
      ? `Thought for ${formatDuration(thoughtMs)}`
      : 'Trace'
    : activity?.phase === 'tool' && currentTool
      ? `Running · ${currentTool}`
      : activity?.phase === 'responding'
        ? `Writing response · ${formatDuration(elapsedMs)}`
        : `Thinking · ${formatDuration(thoughtMs > 0 ? thoughtMs : elapsedMs)}`

  const summaryBits = [label]
  if (thoughtMs >= 1000) summaryBits.push(formatDuration(thoughtMs))
  if (recentTools.length > 0) {
    summaryBits.push(`${recentTools.length} ${recentTools.length === 1 ? 'step' : 'steps'}`)
  }

  return (
    <div className="orch__trace">
      <div className="orch__trace-bar">
        {isActive && (
          <span className={`orch__live-pill orch__live-pill--${activity?.phase ?? 'thinking'}`}>
            <span className="orch__live-cursor" aria-hidden="true" />
            {phaseText}
          </span>
        )}
        {(hasDetails || isActive) && (
          <button
            type="button"
            className="orch__trace-toggle"
            aria-expanded={open}
            onClick={() => setUserOpen(!open)}
          >
            {open ? '▼' : '▶'} {summaryBits.join(' · ')}
          </button>
        )}
      </div>

      {open && (
        <div className="orch__thoughts-body">
          {thoughtsText ? (
            <pre className="orch__thoughts-text">{thoughtsText}</pre>
          ) : isActive ? (
            <p className="orch__muted">
              Reasoning live — streamed thoughts and tool commands will appear here...
            </p>
          ) : null}

          {(currentTool || recentTools.length > 0) && (
            <ul className="orch__tool-trail">
              {recentTools.map((t, i) => (
                <li key={`${i}-${t}`} className="orch__tool-item">
                  {t}
                </li>
              ))}
              {currentTool && (
                <li className="orch__tool-item orch__tool-item--active">▶ {currentTool}</li>
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function OrchestrateScreen({
  project,
  projectLoaded,
  onOpenProject,
  onOpenLogins
}: OrchestrateScreenProps): React.JSX.Element {
  const { accounts } = useAccounts()
  const signedInAccounts = accounts.filter((a) => a.status === 'signed_in')

  const [runs, setRuns] = useState<OrchestrationRunState[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [composing, setComposing] = useState(false)
  const [usageByAccount, setUsageByAccount] = useState<Record<string, UsageData>>({})
  const [modelLists, setModelLists] = useState<ModelLists | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  // New mission composer state
  const [goal, setGoal] = useState('')
  const [orchestratorAccountId, setOrchestratorAccountId] = useState('')
  const [orchestratorModelId, setOrchestratorModelId] = useState('')
  const [orchestratorEffort, setOrchestratorEffort] = useState<EffortLevel | 'auto'>('auto')
  const [workerAccountId, setWorkerAccountId] = useState('')
  const [workerModelId, setWorkerModelId] = useState('')
  const [workerEffort, setWorkerEffort] = useState<EffortLevel | 'auto'>('auto')
  const [requireApproval, setRequireApproval] = useState(true)
  const [selectedProfile, setSelectedProfile] = useState<{
    project: string
    profile: ProjectVerificationProfile
  } | null>(null)
  const profile = selectedProfile?.project === project?.path ? selectedProfile?.profile : undefined
  const [launching, setLaunching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [taskOverridesByRun, setTaskOverridesByRun] = useState<
    Record<string, Record<string, TaskTargetOverride>>
  >({})
  const [showFullLog, setShowFullLog] = useState(false)
  const [approvingRunId, setApprovingRunId] = useState<string | null>(null)
  const [resumingRunId, setResumingRunId] = useState<string | null>(null)
  const [promotingRunId, setPromotingRunId] = useState<string | null>(null)
  const [discardingRunId, setDiscardingRunId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ runId: string; message: string } | null>(null)
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({})

  const selectedOrchestrator =
    signedInAccounts.find((a) => a.id === orchestratorAccountId) ??
    signedInAccounts.find((a) => a.isDefault) ??
    signedInAccounts[0] ??
    null

  const selectedWorkerAccount =
    (workerAccountId ? signedInAccounts.find((a) => a.id === workerAccountId) : null) ??
    selectedOrchestrator

  const plannerModels = selectedOrchestrator
    ? modelsForProvider(modelLists, selectedOrchestrator.provider)
    : []
  const effectivePlannerModel =
    orchestratorModelId && plannerModels.some((m) => m.value === orchestratorModelId)
      ? orchestratorModelId
      : ''
  const plannerEfforts = selectedOrchestrator
    ? effortLevelsFor(selectedOrchestrator.provider, effectivePlannerModel, plannerModels)
    : []
  const effectivePlannerEffort: EffortLevel | 'auto' =
    orchestratorEffort !== 'auto' && plannerEfforts.includes(orchestratorEffort)
      ? orchestratorEffort
      : 'auto'

  const workerModels = selectedWorkerAccount
    ? modelsForProvider(modelLists, selectedWorkerAccount.provider)
    : []
  const effectiveWorkerModel =
    workerModelId && workerModels.some((m) => m.value === workerModelId) ? workerModelId : ''
  const workerEfforts = selectedWorkerAccount
    ? effortLevelsFor(selectedWorkerAccount.provider, effectiveWorkerModel, workerModels)
    : []
  const effectiveWorkerEffort: EffortLevel | 'auto' =
    workerEffort !== 'auto' && workerEfforts.includes(workerEffort) ? workerEffort : 'auto'

  useEffect(() => {
    let active = true
    void window.mya.models
      .list(selectedOrchestrator?.id ?? null)
      .then((res) => {
        if (active && res.ok) setModelLists({ models: res.models, auto: res.auto })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [selectedOrchestrator?.id])

  useEffect(() => {
    let active = true
    void window.mya.orchestration
      .list()
      .then((list) => {
        if (active) setRuns(list)
      })
      .catch(() => {})
    void window.mya.accounts
      .usageAll()
      .then((all) => {
        if (active) setUsageByAccount(all)
      })
      .catch(() => {})

    const off = window.mya.orchestration.onEvent((next) => {
      setRuns((cur) => {
        const idx = cur.findIndex((r) => r.id === next.id)
        if (idx === -1) return [next, ...cur]
        const copy = [...cur]
        copy[idx] = next
        return copy
      })
      void window.mya.accounts
        .usageAll()
        .then((all) => {
          if (active) setUsageByAccount(all)
        })
        .catch(() => {})
    })
    return () => {
      active = false
      off()
    }
  }, [])

  const projectRuns = project
    ? runs.filter((r) => normPath(r.cwd) === normPath(project.path))
    : runs

  const activeRun = composing
    ? null
    : (projectRuns.find((r) => r.id === selectedRunId) ?? projectRuns[0] ?? null)

  const anyLive = projectRuns.some((r) => isLiveStatus(r.status))
  useEffect(() => {
    if (!anyLive) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [anyLive])

  if (!projectLoaded) {
    return <section className="screen" aria-label="Orchestrate" />
  }
  if (!project) {
    return <NoProject title="ORCHESTRATE" onOpenProject={onOpenProject} />
  }

  const handleLaunch = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!goal.trim() || launching) return
    setError(null)
    setLaunching(true)
    try {
      const res = await window.mya.orchestration.start({
        chatId: 'orchestrate',
        goal: goal.trim(),
        requireApproval,
        ...(profile ? { verificationProfileId: profile.id } : {}),
        ...(selectedOrchestrator
          ? {
              orchestratorConfig: {
                provider: selectedOrchestrator.provider,
                accountMode: 'specific',
                accountId: selectedOrchestrator.id,
                ...(effectivePlannerModel ? { modelId: effectivePlannerModel } : {}),
                ...(effectivePlannerEffort !== 'auto' ? { effort: effectivePlannerEffort } : {}),
                allowPaidApiFallback: false
              }
            }
          : {}),
        ...(selectedWorkerAccount
          ? {
              workerDefaultConfig: {
                provider: selectedWorkerAccount.provider,
                accountMode: 'specific',
                accountId: selectedWorkerAccount.id,
                ...(effectiveWorkerModel ? { modelId: effectiveWorkerModel } : {}),
                ...(effectiveWorkerEffort !== 'auto' ? { effort: effectiveWorkerEffort } : {}),
                allowPaidApiFallback: false
              }
            }
          : {})
      })
      if (!res.ok) {
        setError(res.error)
      } else {
        setGoal('')
        setSelectedProfile(null)
        setSelectedRunId(res.state.id)
        setComposing(false)
        setShowFullLog(false)
      }
    } finally {
      setLaunching(false)
    }
  }

  const updateTaskOverride = (
    runId: string,
    taskId: string,
    patch: TaskTargetOverride
  ): void => {
    setTaskOverridesByRun((cur) => ({
      ...cur,
      [runId]: {
        ...(cur[runId] ?? {}),
        [taskId]: {
          ...(cur[runId]?.[taskId] ?? {}),
          ...patch
        }
      }
    }))
  }

  const handleApprove = async (
    run: OrchestrationRunState,
    overrides: Record<string, TaskTargetOverride>
  ): Promise<void> => {
    if (approvingRunId === run.id) return
    setActionError(null)
    setApprovingRunId(run.id)
    try {
      const res = await window.mya.orchestration.approve(run.id, {
        taskOverrides: overrides,
        ...(run.authority?.planDigest ? { expectedPlanDigest: run.authority.planDigest } : {}),
        ...(typeof run.authority?.approvalRevision === 'number'
          ? { approvalRevision: run.authority.approvalRevision }
          : {})
      })
      if (!res.ok) {
        setActionError({ runId: run.id, message: res.error ?? 'Could not approve run.' })
      } else {
        setTaskOverridesByRun((cur) => {
          if (!(run.id in cur)) return cur
          const next = { ...cur }
          delete next[run.id]
          return next
        })
      }
    } catch (err) {
      setActionError({
        runId: run.id,
        message: err instanceof Error ? err.message : 'Could not approve run.'
      })
    } finally {
      setApprovingRunId((cur) => (cur === run.id ? null : cur))
    }
  }

  const handleResume = async (runId: string): Promise<void> => {
    if (resumingRunId === runId) return
    setActionError(null)
    setResumingRunId(runId)
    try {
      const next = await window.mya.orchestration.resume(runId)
      if (!next) {
        setActionError({ runId, message: 'Could not resume this run.' })
      } else {
        setRuns((cur) => {
          const idx = cur.findIndex((r) => r.id === next.id)
          if (idx === -1) return [next, ...cur]
          const copy = [...cur]
          copy[idx] = next
          return copy
        })
      }
    } catch (err) {
      setActionError({
        runId,
        message: err instanceof Error ? err.message : 'Could not resume this run.'
      })
    } finally {
      setResumingRunId((cur) => (cur === runId ? null : cur))
    }
  }

  const handlePromoteStaged = async (runId: string): Promise<void> => {
    const fn = window.mya.orchestration.promoteStaged
    if (!fn || promotingRunId === runId) return
    setActionError(null)
    setPromotingRunId(runId)
    try {
      const res = await fn(runId)
      if (!res.ok) {
        setActionError({ runId, message: res.error ?? 'Could not promote staged changes.' })
      } else if (res.state) {
        const updated = res.state
        setRuns((cur) => {
          const idx = cur.findIndex((r) => r.id === updated.id)
          if (idx === -1) return [updated, ...cur]
          const copy = [...cur]
          copy[idx] = updated
          return copy
        })
      }
    } catch (err) {
      setActionError({
        runId,
        message: err instanceof Error ? err.message : 'Could not promote staged changes.'
      })
    } finally {
      setPromotingRunId((cur) => (cur === runId ? null : cur))
    }
  }

  const handleDiscardStaged = async (runId: string): Promise<void> => {
    const fn = window.mya.orchestration.discardStaged
    if (!fn || discardingRunId === runId) return
    setActionError(null)
    setDiscardingRunId(runId)
    try {
      const res = await fn(runId)
      if (!res.ok) {
        setActionError({ runId, message: res.error ?? 'Could not discard staged patch.' })
      } else if (res.state) {
        const updated = res.state
        setRuns((cur) => {
          const idx = cur.findIndex((r) => r.id === updated.id)
          if (idx === -1) return [updated, ...cur]
          const copy = [...cur]
          copy[idx] = updated
          return copy
        })
      }
    } catch (err) {
      setActionError({
        runId,
        message: err instanceof Error ? err.message : 'Could not discard staged patch.'
      })
    } finally {
      setDiscardingRunId((cur) => (cur === runId ? null : cur))
    }
  }

  const handleBlockedNextAction = (
    run: OrchestrationRunState,
    action: NonNullable<RunDeliverySummary['nextAction']>
  ): void => {
    if (action === 'choose_capable_worker') {
      setGoal(run.plan.goal)
      setError(null)
      setComposing(true)
    } else if (action === 'review_staged_changes' || action === 'resolve_conflict') {
      const stagedEl = document.getElementById(`orch-staged-${run.id}`)
      stagedEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      stagedEl?.focus()
    } else if (action === 'retry_after_quota' || action === 'retry_capability_check') {
      if ((run.status === 'paused' || run.status === 'failed') && run.plan.tasks.length > 0) {
        void handleResume(run.id)
      } else {
        setGoal(run.plan.goal)
        setError(null)
        setComposing(true)
      }
    }
  }

  const renderRunDetail = (run: OrchestrationRunState): React.JSX.Element => {
    const live = isLiveStatus(run.status)
    const terminal = isTerminalStatus(run.status)
    const runTotalUsage = sumRunUsage(run)
    const runTotalText = usagePillLabel(runTotalUsage ?? undefined)
    const totalTasks = run.plan.tasks.length
    const overrides = taskOverridesByRun[run.id] ?? {}
    const durationText = live
      ? formatDuration(Math.max(0, nowMs - run.startedAt))
      : terminal && typeof run.endedAt === 'number' && run.endedAt >= run.startedAt
        ? formatDuration(run.endedAt - run.startedAt)
        : null

    const plannerInfo = run.planner
    const plannerActivity = run.liveActivity?.['planner']
    const plannerAccount = plannerInfo
      ? (accounts.find((a) => a.id === plannerInfo.accountId) ?? null)
      : selectedOrchestrator
    const plannerProvider = plannerInfo?.provider ?? plannerAccount?.provider ?? 'claude'
    const plannerModel = plannerActivity?.resolvedModel ?? plannerInfo?.modelId ?? null
    const plannerUsage = plannerInfo?.usage ?? plannerActivity?.usage

    const orchSquareStatus =
      run.status === 'planning'
        ? 'planning'
        : run.status === 'failed'
          ? 'failed'
          : run.status === 'cancelled'
            ? 'cancelled'
            : run.status === 'paused' && totalTasks === 0
              ? 'paused'
              : 'completed'
    const orchStatusText =
      run.status === 'planning'
        ? 'PLANNING'
        : run.status === 'failed'
          ? 'FAILED'
          : run.status === 'cancelled'
            ? 'CANCELLED'
            : run.status === 'paused' && totalTasks === 0
              ? 'PAUSED'
              : 'DONE'

    const delivery = run.delivery
    const deliveryTone: 'pass' | 'warn' | 'fail' = delivery
      ? DELIVERY_TONE[delivery.verdict]
      : run.plan.mode === 'direct' && run.status === 'completed'
        ? 'pass'
        : run.status === 'failed' || run.status === 'cancelled'
          ? 'fail'
          : 'warn'

    const deliveryHeadline =
      delivery?.headline ??
      (run.plan.mode === 'direct'
        ? 'Direct response · 0 workers ran'
        : run.status === 'completed'
          ? 'Completed'
          : run.status === 'failed'
            ? 'Feature incomplete · run failed'
            : run.status === 'cancelled'
              ? 'Cancelled before delivery'
              : run.status === 'paused'
                ? 'Paused · awaiting resume'
                : run.status === 'awaiting_approval'
                  ? 'Awaiting operator approval'
                  : 'In progress')

    const checks = run.verification?.checks ?? []
    const acceptance = Object.values(run.results).find((result) =>
      result.deliveryEvidence?.acceptanceChecks.length
    )?.deliveryEvidence?.acceptanceChecks ?? []
    const nextAction = delivery?.nextAction
    const showBlockedAction =
      (run.status === 'failed' || run.status === 'paused') &&
      (Boolean(delivery?.blockingReason) ||
        Boolean(nextAction && nextAction !== 'none') ||
        Boolean(run.error))
    const hasStagedSection =
      Boolean(run.stagedPromotion) ||
      delivery?.verdict === 'staged_pending_promotion' ||
      delivery?.verdict === 'needs_human_verification' ||
      delivery?.verdict === 'conflict'
    const resumable =
      !run.stagedPromotion && !run.cleanupRequiredReason &&
      (run.status === 'paused' || run.status === 'failed') &&
      (run.plan.tasks.length > 0 || Boolean(run.planningInputs)) &&
      (!nextAction || nextAction === 'none')
    const runActionError = actionError?.runId === run.id ? actionError.message : null
    const isApproving = approvingRunId === run.id
    const isResuming = resumingRunId === run.id
    const isPromoting = promotingRunId === run.id
    const isDiscarding = discardingRunId === run.id

    return (
      <div key={run.id} className="orch__detail">
        <div className="orch__run-banner">
          <div className="orch__run-banner-top">
            <div className="orch__run-heading">
              <span className={`orch__status-pill orch__status-pill--${run.status}`}>
                <span
                  className={`orch__square orch__square--${run.status}${live ? ' orch__square--pulse' : ''}`}
                />
                {run.pauseRequestedAt !== undefined ? 'PAUSING…' : STATUS_LABELS[run.status].toUpperCase()}
                {durationText ? ` · ${durationText}` : ''}
              </span>
              <h2 className="orch__run-goal">{run.plan.goal}</h2>
            </div>

            <div className="orch__run-actions">
              {run.status === 'awaiting_approval' && (
                <button
                  type="button"
                  className="button button--primary button--small"
                  disabled={isApproving}
                  onClick={() => void handleApprove(run, overrides)}
                >
                  {isApproving ? 'APPROVING...' : 'APPROVE & RUN'}
                </button>
              )}
              {resumable && (
                <button
                  type="button"
                  className="button button--primary button--small"
                  disabled={isResuming}
                  onClick={() => void handleResume(run.id)}
                >
                  {isResuming ? 'RESUMING...' : 'RESUME'}
                </button>
              )}
              {live && (
                <button
                  type="button"
                  className="button button--secondary button--small"
                  disabled={run.pauseRequestedAt !== undefined}
                  onClick={() => {
                    void window.mya.orchestration.pause(run.id).then((res) => {
                      if (!res.ok && res.error) setActionError({ runId: run.id, message: res.error })
                    })
                  }}
                >
                  PAUSE
                </button>
              )}
              {(live || run.status === 'awaiting_approval' ||
                (run.status === 'paused' && !run.stagedPromotion)) && (
                <button
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => void window.mya.orchestration.cancel(run.id)}
                >
                  CANCEL
                </button>
              )}
            </div>
          </div>

          {/* Outcome -> Delivery -> Command Checks Hierarchy */}
          <div className="orch__verdict-stack">
            <div className={`orch__verdict-row orch__verdict-row--${deliveryTone}`}>
              <span className="orch__verdict-kicker">DELIVERY</span>
              <strong className="orch__verdict-headline">{deliveryHeadline}</strong>
            </div>

            <div className="orch__checks-summary">
              <span className="orch__verdict-kicker">COMMAND CHECKS</span>
              {checks.length > 0 ? (
                <div className="orch__checks-summary-items">
                  {checks.map((c, idx) => {
                    const countBits: string[] = []
                    if (typeof c.passedCount === 'number') {
                      countBits.push(`${c.passedCount} passing`)
                    }
                    if (typeof c.failedCount === 'number' && c.failedCount > 0) {
                      countBits.push(`${c.failedCount} failed`)
                    }
                    const stateLabel =
                      c.exitCode === -1
                        ? 'blocked'
                        : c.passed
                          ? 'passed'
                          : `failed (exit ${c.exitCode})`
                    return (
                      <span
                        key={`${idx}-${c.command}`}
                        className={`orch__check-summary-line orch__check-summary-line--${c.passed ? 'pass' : 'fail'}`}
                      >
                        <code>{c.command}</code> {stateLabel}
                        {countBits.length > 0 ? ` · ${countBits.join(', ')}` : ''}
                      </span>
                    )
                  })}
                </div>
              ) : delivery && delivery.commandTotalCount > 0 ? (
                <span className="orch__muted">
                  {delivery.commandPassedCount} of {delivery.commandTotalCount} checks passed
                </span>
              ) : run.plan.verificationCommands.length > 0 ? (
                <span className="orch__muted">
                  {run.plan.verificationCommands.length} host command(s) planned (not yet run)
                </span>
              ) : (
                <span className="orch__muted">No host command checks</span>
              )}
            </div>
            {(run.acceptanceProfile || acceptance.length > 0) && (
              <div className="orch__checks-summary">
                <span className="orch__verdict-kicker">INDEPENDENT ACCEPTANCE</span>
                {acceptance.length ? (
                  <ul className="orch__path-list">
                    {acceptance.map((check) => (
                      <li key={check.id}>
                        <strong>{check.label}</strong>
                        <span className="orch__muted">
                          {' · Baseline '}
                          {check.baselineOutcome === 'infrastructure_failure' ? 'unavailable'
                            : check.baselinePassed === true ? 'passed'
                            : check.baselinePassed === false ? 'failed' : 'unknown'}
                          {' · Integration '}
                          {check.integrationOutcome === 'infrastructure_failure' ? 'unavailable'
                            : check.integrationPassed ? 'passed' : 'failed'}
                        </span>
                        {check.summary && <p className="orch__prose">{check.summary}</p>}
                      </li>
                    ))}
                  </ul>
                ) : <span className="orch__muted">{run.acceptanceProfile?.label} · Pending</span>}
              </div>
            )}
          </div>

          {showBlockedAction && (
            <div className="orch__blocked-box" role="alert">
              <div className="orch__blocked-info">
                {delivery?.blockingRole && (
                  <span className="orch__perm-pill">{ROLE_LABELS[delivery.blockingRole]}</span>
                )}
                <span className="orch__blocked-reason">
                  {delivery?.blockingReason ?? run.error ?? 'Run stopped before delivery.'}
                </span>
              </div>
              {nextAction && nextAction !== 'none' && NEXT_ACTION_LABELS[nextAction] && (
                <button
                  type="button"
                  className="button button--primary button--small"
                  onClick={() => handleBlockedNextAction(run, nextAction)}
                >
                  {NEXT_ACTION_LABELS[nextAction]}
                </button>
              )}
            </div>
          )}

          {run.cleanupRequiredReason && (
            <div className="orch__callout orch__callout--error" role="alert">
              Cleanup required: {run.cleanupRequiredReason}
            </div>
          )}

          {runActionError && (
            <p className="orch__error" role="alert">
              {runActionError}
            </p>
          )}

          <div className="orch__stats-strip">
            <div className="orch__stat">
              <span className="orch__stat-label">PROGRESS</span>
              <span className="orch__stat-value">{formatRunProgress(run)}</span>
            </div>
            <div className="orch__stat">
              <span className="orch__stat-label">TOKENS USED</span>
              <span className="orch__stat-value">
                {runTotalText ?? (live ? 'Waiting...' : 'Unknown (—)')}
              </span>
            </div>
            {!!run.capabilityChecks?.length && (
              <div className="orch__stat">
                <span className="orch__stat-label">CAPABILITY CHECKS</span>
                <span className="orch__stat-value">
                  {run.capabilityChecks.filter((check) => check.supported).length}/{run.capabilityChecks.length} ready
                  {' · '}
                  {formatDurationMs(run.capabilityChecks.reduce((total, check) => total + check.durationMs, 0))}
                </span>
              </div>
            )}
            <div className="orch__stat">
              <span className="orch__stat-label">VERIFICATION</span>
              <span className="orch__stat-value">
                {run.verification
                  ? run.verification.passed
                    ? `Passed (${run.verification.checks.length})`
                    : `Failed (${run.verification.checks.filter((c) => !c.passed).length})`
                  : run.plan.verificationCommands.length > 0
                    ? `${run.plan.verificationCommands.length} planned`
                    : 'None'}
              </span>
            </div>
          </div>
        </div>

        {run.modeChangeRequired && (
          <div className="orch__callout" role="status">
            <strong>Mode change required:</strong> The planner returned direct mode for an
            explicit edit or delegation goal (<code>{run.modeChangeRequired.requestedGoal}</code>
            ). {run.modeChangeRequired.plannerReason}
          </div>
        )}

        {hasStagedSection && (
          <section
            id={`orch-staged-${run.id}`}
            tabIndex={-1}
            className="orch__staged-panel"
            aria-label="Staged changes and promotion"
          >
            <div className="orch__section-head">
              <h3 className="orch__section-title">STAGED CHANGES &amp; PROMOTION</h3>
              {delivery?.verdict && (
                <span className={`orch__perm-pill orch__perm-pill--${deliveryTone}`}>
                  {delivery.verdict.replace(/_/g, ' ').toUpperCase()}
                </span>
              )}
            </div>
            {(delivery?.blockingReason ?? delivery?.headline) && (
              <p className="orch__prose">{delivery?.blockingReason ?? delivery?.headline}</p>
            )}
            {run.stagedPromotion && run.stagedPromotion.changedPaths.length > 0 && (
              <div className="orch__staged-group">
                <span className="orch__field-label">STAGED FILES</span>
                <ul className="orch__path-list">
                  {run.stagedPromotion.changedPaths.map((p) => (
                    <li key={p}>
                      <code>{p}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {run.stagedPromotion?.diffPreview && (
              <details className="orch__staged-group">
                <summary>Review patch preview</summary>
                <pre className="orch__patch-preview">{run.stagedPromotion.diffPreview}</pre>
              </details>
            )}
            {run.stagedPromotion?.conflictPaths && run.stagedPromotion.conflictPaths.length > 0 && (
              <div className="orch__staged-group orch__staged-group--conflict">
                <span className="orch__field-label">CONFLICT PATHS</span>
                <ul className="orch__path-list">
                  {run.stagedPromotion.conflictPaths.map((p) => (
                    <li key={p} className="orch__error">
                      <code>{p}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {run.stagedPromotion && (
              <div className="orch__staged-actions">
                {window.mya.orchestration.promoteStaged && (
                  <button
                    type="button"
                    className="button button--primary button--small"
                    disabled={isPromoting || isDiscarding}
                    onClick={() => void handlePromoteStaged(run.id)}
                  >
                    {isPromoting ? 'PROMOTING...' :
                      delivery?.verdict === 'needs_human_verification' ? 'APPLY AFTER REVIEW' : 'PROMOTE STAGED CHANGES'}
                  </button>
                )}
                {window.mya.orchestration.discardStaged && (
                  <button
                    type="button"
                    className="button button--danger button--small"
                    disabled={isPromoting || isDiscarding}
                    onClick={() => void handleDiscardStaged(run.id)}
                  >
                    {isDiscarding ? 'DISCARDING...' : 'DISCARD STAGED PATCH'}
                  </button>
                )}
              </div>
            )}
          </section>
        )}

        {run.status === 'awaiting_approval' && (
          <section className="orch__authority-panel" aria-label="Plan and command authority review">
            <div className="orch__section-head">
              <h3 className="orch__section-title">PLAN &amp; COMMAND AUTHORITY REVIEW</h3>
              {run.authority && (
                <span className="orch__muted">
                  Revision #{run.authority.approvalRevision} ·{' '}
                  {run.authority.mode === 'allowlist' ? 'Allowlisted' : 'Reviewed plan'}
                </span>
              )}
            </div>
            {run.requiresReviewReason && (
              <p className="orch__muted">{run.requiresReviewReason}</p>
            )}
            <div className="orch__authority-grid">
              <div className="orch__authority-block">
                <span className="orch__field-label">TARGET WORKING DIRECTORY</span>
                <code className="orch__authority-cwd">{run.cwd}</code>
                {run.baselineRevision && <code>Baseline {run.baselineRevision}</code>}
              </div>
              {run.acceptanceProfile && (
                <div className="orch__authority-block">
                  <span className="orch__field-label">INDEPENDENT ACCEPTANCE</span>
                  <strong>{run.acceptanceProfile.label}</strong>
                  <code className="orch__authority-cwd">SHA-256 {run.acceptanceProfile.sha256}</code>
                  <span className="orch__muted">Promotion requires your review.</span>
                </div>
              )}
              <div className="orch__authority-block">
                <span className="orch__field-label">HOST VERIFICATION COMMANDS</span>
                {run.plan.verificationCommands.length > 0 ? (
                  <ul className="orch__path-list">
                    {run.plan.verificationCommands.map((cmd, idx) => (
                      <li key={`${idx}-${cmd}`}>
                        <code>{cmd}</code>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="orch__muted">None — no host commands will run</span>
                )}
              </div>
            </div>

            {run.plan.tasks.length > 0 && (
              <div className="orch__authority-block">
                <span className="orch__field-label">TASK SCOPE &amp; ACCEPTANCE CRITERIA</span>
                <ul className="orch__authority-tasks">
                  {run.plan.tasks.map((task) => (
                    <li key={task.id} className="orch__authority-task">
                      <div className="orch__authority-task-head">
                        <strong>{task.title}</strong>
                        <span className="orch__perm-pill">{ROLE_LABELS[task.role]}</span>
                      </div>
                      <div className="orch__muted">
                          {task.role === 'research_readonly' ? 'Read scope' : 'Owned paths'}{' '}
                        {task.ownedPaths.length > 0 ? (
                          <code>{task.ownedPaths.join(', ')}</code>
                        ) : (
                          'None (read-only / unspecified)'
                        )}
                      </div>
                      {task.acceptanceCriteria.length > 0 && (
                        <ul className="orch__criteria-list">
                          {task.acceptanceCriteria.map((crit, cIdx) => (
                            <li key={`${task.id}-crit-${cIdx}`}>{crit}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p className="orch__muted">
              Reassign any executor&apos;s account, model, or reasoning level below before clicking{' '}
              <strong>APPROVE &amp; RUN</strong>.
            </p>
          </section>
        )}

        {/* Direct response primary card (0 workers ran) */}
        {run.plan.mode === 'direct' && run.finalSummary && (
          <section className="orch__section" aria-label="Direct response">
            <div className="orch__section-head">
              <h3 className="orch__section-title">DIRECT RESPONSE · 0 WORKERS RAN</h3>
            </div>
            <div className="orch__card orch__card--direct">
              <p className="orch__prose">{run.finalSummary}</p>
            </div>
          </section>
        )}

        {/* Section 1: Orchestrator */}
        <section className="orch__section" aria-label="Orchestrator">
          <div className="orch__section-head">
            <h3 className="orch__section-title">1. ORCHESTRATOR</h3>
            <span className="orch__hint">Hover or focus badge for quota &amp; token details</span>
          </div>
          <div className="orch__card orch__card--orch">
            <div className="orch__card-top">
              <span
                className={`orch__square orch__square--${orchSquareStatus}${run.status === 'planning' ? ' orch__square--pulse' : ''}`}
              />
              <span className="orch__task-status">{orchStatusText}</span>
              <span className="orch__role-tag orch__role-tag--orch">ORCHESTRATOR</span>
              <AgentTelemetryBadge
                roleTitle="ORCHESTRATOR"
                provider={plannerProvider}
                accountLabel={plannerInfo?.accountLabel ?? plannerAccount?.label ?? null}
                account={plannerAccount}
                modelId={plannerModel}
                effort={plannerInfo?.effort}
                usage={plannerUsage}
                quota={plannerAccount ? usageByAccount[plannerAccount.id] : undefined}
                nowMs={nowMs}
              />
            </div>

            <ActivityTrace
              key={`${run.id}:planner`}
              activity={plannerActivity}
              isActive={run.status === 'planning'}
              nowMs={nowMs}
              label="Orchestrator thoughts"
            />

            {run.plan.reason && <p className="orch__prose">{run.plan.reason}</p>}
          </div>
        </section>

        {/* Section 2: Executors */}
        {run.plan.tasks.length > 0 && (
          <section className="orch__section" aria-label="Executors">
            <div className="orch__section-head">
              <h3 className="orch__section-title">2. EXECUTORS ({run.plan.tasks.length})</h3>
            </div>
            <div className="orch__task-list">
              {run.plan.tasks.map((task) => {
                const st = run.taskStatuses[task.id] ?? 'pending'
                const res = run.results[task.id]
                const taskActivity = run.liveActivity?.[task.id]
                const ov = overrides[task.id]
                const taskAccountId =
                  res?.accountId ?? ov?.accountId ?? task.target?.accountId ?? ''
                const taskAccount =
                  (taskAccountId ? accounts.find((a) => a.id === taskAccountId) : null) ??
                  signedInAccounts.find(
                    (a) => a.provider === (ov?.provider ?? task.target?.provider)
                  ) ??
                  selectedWorkerAccount
                const taskProvider =
                  res?.provider ??
                  ov?.provider ??
                  taskAccount?.provider ??
                  task.target?.provider ??
                  'claude'
                const taskModels = modelsForProvider(modelLists, taskProvider)
                const taskModelRaw =
                  ov && 'modelId' in ov ? (ov.modelId ?? '') : (task.target?.modelId ?? '')
                const taskModelValue =
                  taskModelRaw && taskModels.some((m) => m.value === taskModelRaw)
                    ? taskModelRaw
                    : ''
                const shownModel =
                  taskActivity?.resolvedModel ??
                  res?.modelId ??
                  (ov && 'modelId' in ov ? (ov.modelId ?? null) : (task.target?.modelId ?? null))
                const taskEfforts = effortLevelsFor(taskProvider, taskModelValue, taskModels)
                const taskEffortRaw =
                  ov && 'effort' in ov ? (ov.effort ?? 'auto') : (task.target?.effort ?? 'auto')
                const taskEffortValue =
                  taskEffortRaw !== 'auto' &&
                  taskEfforts.includes(taskEffortRaw as EffortLevel)
                    ? taskEffortRaw
                    : 'auto'
                const shownEffort =
                  ov && 'effort' in ov ? ov.effort : task.target?.effort
                const taskUsage = res?.usage ?? taskActivity?.usage
                const timings = res?.timings ?? run.attemptHistory?.[task.id]?.at(-1)
                const execMs = timings?.executionMs ?? res?.durationMs

                return (
                  <article key={task.id} className="orch__card">
                    <div className="orch__card-top">
                      <span
                        className={`orch__square orch__square--${st}${st === 'running' ? ' orch__square--pulse' : ''}`}
                      />
                      <span className="orch__task-status">{TASK_STATUS_LABELS[st]}</span>
                      <span className="orch__role-tag orch__role-tag--exec">EXECUTOR</span>
                      <strong className="orch__task-title">{task.title}</strong>
                      <span className="orch__perm-pill">{ROLE_LABELS[task.role]}</span>
                    </div>

                    <div className="orch__card-meta">
                      <AgentTelemetryBadge
                        roleTitle="EXECUTOR"
                        provider={taskProvider}
                        accountLabel={res?.accountLabel ?? taskAccount?.label ?? null}
                        account={taskAccount}
                        modelId={shownModel}
                        effort={shownEffort}
                        usage={taskUsage}
                        quota={taskAccount ? usageByAccount[taskAccount.id] : undefined}
                        nowMs={nowMs}
                      />
                      {task.ownedPaths.length > 0 && (
                        <span className="orch__muted">
                          Scope: <code>{task.ownedPaths.join(', ')}</code>
                        </span>
                      )}
                      {task.dependsOn.length > 0 && (
                        <span className="orch__muted">After: {task.dependsOn.join(', ')}</span>
                      )}
                      {typeof timings?.queueWaitMs === 'number' && (
                        <span className="orch__muted">
                          Queue wait: {formatDurationMs(timings.queueWaitMs)}
                        </span>
                      )}
                      {typeof execMs === 'number' && (
                        <span className="orch__muted">
                          Execution: {formatDurationMs(execMs)}
                        </span>
                      )}
                      {timings?.serializedByKeyring && (
                        <span className="orch__keyring-pill">
                          Serialized by Antigravity keyring
                        </span>
                      )}
                    </div>

                    {run.status === 'awaiting_approval' && signedInAccounts.length > 0 && (
                      <div className="orch__override-row">
                        <span className="orch__field-label">ASSIGN TO</span>
                        <select
                          className="orch__select orch__select--compact"
                          aria-label={`Account for ${task.title}`}
                          value={taskAccount?.id ?? ''}
                          onChange={(e) => {
                            const nextAcc = signedInAccounts.find((a) => a.id === e.target.value)
                            if (!nextAcc) return
                            updateTaskOverride(run.id, task.id, {
                              provider: nextAcc.provider,
                              accountId: nextAcc.id,
                              modelId: null,
                              effort: 'auto'
                            })
                          }}
                        >
                          {signedInAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {PROVIDERS[acc.provider].name} · {acc.label}
                            </option>
                          ))}
                        </select>
                        <select
                          className="orch__select orch__select--compact"
                          aria-label={`Model for ${task.title}`}
                          value={taskModelValue}
                          onChange={(e) => {
                            updateTaskOverride(run.id, task.id, {
                              provider: taskProvider,
                              ...(taskAccount ? { accountId: taskAccount.id } : {}),
                              modelId: e.target.value || null
                            })
                          }}
                        >
                          <option value="">Auto (provider default)</option>
                          {taskModels.map((m) => (
                            <option key={m.value} value={m.value}>
                              {m.name}
                            </option>
                          ))}
                        </select>
                        {taskEfforts.length > 0 && (
                          <select
                            className="orch__select orch__select--compact"
                            aria-label={`Reasoning level for ${task.title}`}
                            value={taskEffortValue}
                            onChange={(e) => {
                              updateTaskOverride(run.id, task.id, {
                                provider: taskProvider,
                                ...(taskAccount ? { accountId: taskAccount.id } : {}),
                                effort: e.target.value
                              })
                            }}
                          >
                            <option value="auto">Reasoning: Auto</option>
                            {taskEfforts.map((lvl) => (
                              <option key={lvl} value={lvl}>
                                Reasoning: {LEVEL_LABELS[lvl]}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    )}

                    <ActivityTrace
                      key={`${run.id}:${task.id}`}
                      activity={taskActivity}
                      isActive={st === 'running'}
                      nowMs={nowMs}
                      label="Executor thoughts"
                    />

                    {res?.summary && <p className="orch__prose">{res.summary}</p>}
                    {res && res.changedFiles.length > 0 && (
                      <p className="orch__muted">
                        Changed: <code>{res.changedFiles.join(', ')}</code>
                      </p>
                    )}
                    {res &&
                      (() => {
                        const summaryTrim = (res.summary ?? '').trim()
                        const uniqueBlockers = res.blockers.filter(
                          (b) => b.trim() !== '' && b.trim() !== summaryTrim
                        )
                        return uniqueBlockers.length > 0 ? (
                          <p className="orch__error">{uniqueBlockers.join(' · ')}</p>
                        ) : null
                      })()}
                  </article>
                )
              })}
            </div>
          </section>
        )}

        {/* Section 3: Verification & Final Report */}
        {(run.plan.verificationCommands.length > 0 ||
          run.verification ||
          run.error ||
          (run.finalSummary && run.plan.mode !== 'direct')) && (
          <section className="orch__section" aria-label="Verification and summary">
            <div className="orch__section-head">
              <h3 className="orch__section-title">3. VERIFICATION &amp; REPORT</h3>
            </div>
            <div className="orch__card">
              {run.plan.verificationCommands.length > 0 && !run.verification && (
                <p className="orch__muted">
                  Planned commands: <code>{run.plan.verificationCommands.join(' · ')}</code>
                </p>
              )}

              {run.verification && (
                <ul className="orch__checks-list">
                  {run.verification.checks.map((c, idx) => {
                    const checkKey = `${run.id}:chk:${idx}`
                    const hasTail = Boolean(c.outputTail && c.outputTail.trim().length > 0)
                    const isExpanded =
                      checkKey in expandedChecks
                        ? expandedChecks[checkKey]
                        : c.exitCode === -1 || !c.passed
                    return (
                      <li
                        key={`${idx}-${c.command}`}
                        className={`orch__check-item orch__check-item--${c.passed ? 'pass' : 'fail'}`}
                      >
                        <div className="orch__check-row">
                          <span className="orch__check-badge">
                            {c.exitCode === -1
                              ? 'BLOCKED (-1)'
                              : c.passed
                                ? 'PASS'
                                : `FAIL ${c.exitCode}`}
                          </span>
                          <code>{c.command}</code>
                          {typeof c.passedCount === 'number' && (
                            <span className="orch__muted">{c.passedCount} passed</span>
                          )}
                          {typeof c.failedCount === 'number' && (
                            <span className={c.failedCount > 0 ? 'orch__error' : 'orch__muted'}>
                              {c.failedCount} failed
                            </span>
                          )}
                          {hasTail && (
                            <button
                              type="button"
                              className="orch__trace-toggle orch__check-toggle"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedChecks((cur) => ({
                                  ...cur,
                                  [checkKey]: !isExpanded
                                }))
                              }
                            >
                              {isExpanded ? '▼ HIDE OUTPUT' : '▶ OUTPUT'}
                            </button>
                          )}
                        </div>
                        {hasTail && isExpanded && (
                          <pre className="orch__final-log">{c.outputTail}</pre>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              {run.error && (
                <p className="orch__error" role="alert">
                  {run.error}
                </p>
              )}

              {run.finalSummary && run.plan.mode !== 'direct' && run.status !== 'running' && (
                <div>
                  <button
                    type="button"
                    className="orch__trace-toggle"
                    aria-expanded={showFullLog}
                    onClick={() => setShowFullLog((v) => !v)}
                  >
                    {showFullLog ? '▼' : '▶'} FULL CONSOLIDATION REPORT
                  </button>
                  {showFullLog && <pre className="orch__final-log">{run.finalSummary}</pre>}
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    )
  }

  const keyringSelected =
    selectedOrchestrator?.connectionMethod === 'agy_keyring' ||
    selectedWorkerAccount?.connectionMethod === 'agy_keyring'

  return (
    <section className="orch-screen" aria-label="Orchestrate">
      <header className="orch__header">
        <div>
          <h1 className="orch__title">ORCHESTRATE</h1>
          <p className="orch__subtitle">
            Plan multi-step work and delegate across your accounts and models in{' '}
            <strong>{project.name}</strong>.
          </p>
        </div>
        <div className="orch__header-actions">
          {composing && projectRuns.length > 0 ? (
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={() => setComposing(false)}
            >
              BACK TO RUNS
            </button>
          ) : (
            <button
              type="button"
              className="button button--primary button--small"
              onClick={() => setComposing(true)}
            >
              + NEW MISSION
            </button>
          )}
        </div>
      </header>

      <div className="orch__workspace">
        <aside className="orch__history" aria-label="Orchestration runs">
          <div className="orch__history-head">
            <span className="orch__section-title">RUNS ({projectRuns.length})</span>
          </div>
          {projectRuns.length === 0 ? (
            <p className="orch__history-empty">
              No runs for this project yet. Start your first mission on the right.
            </p>
          ) : (
            <ul className="orch__run-list">
              {projectRuns.map((r) => {
                const isSelected = !composing && activeRun?.id === r.id
                const live = isLiveStatus(r.status)
                return (
                  <li key={r.id}>
                    <button
                      type="button"
                      className={`orch__run-item${isSelected ? ' orch__run-item--active' : ''}`}
                      onClick={() => {
                        setSelectedRunId(r.id)
                        setComposing(false)
                        setShowFullLog(false)
                      }}
                    >
                      <span className="orch__run-item-top">
                        <span
                          className={`orch__square orch__square--${r.status}${live ? ' orch__square--pulse' : ''}`}
                        />
                        <span className="orch__run-item-status">
                          {STATUS_LABELS[r.status].toUpperCase()}
                        </span>
                        <span className="orch__run-item-age">{formatAge(r.startedAt, nowMs)}</span>
                      </span>
                      <span className="orch__run-item-goal">{r.plan.goal}</span>
                      <span className="orch__run-item-meta">{formatRailMeta(r)}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </aside>

        <section className="orch__main" aria-label="Mission workspace">
          {activeRun ? (
            renderRunDetail(activeRun)
          ) : (
            <form className="orch__composer" onSubmit={(e) => void handleLaunch(e)}>
              <div className="orch__composer-block">
                <label htmlFor="orch-goal" className="orch__section-title">
                  1. WHAT DO YOU WANT ACCOMPLISHED?
                </label>
                <textarea
                  id="orch-goal"
                  className="orch__textarea"
                  rows={3}
                  placeholder="Describe a multi-step goal (e.g., audit architecture, implement frontend + backend slices in parallel, run checks)..."
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                />
                {!goal.trim() && (
                  <div className="orch__starters">
                    {STARTER_PROMPTS.map((sample) => (
                      <button
                        key={sample}
                        type="button"
                        className="orch__starter-chip"
                        onClick={() => setGoal(sample)}
                      >
                        {sample}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="orch__composer-block">
                <span className="orch__section-title">2. CHOOSE YOUR TEAM</span>
                {signedInAccounts.length === 0 ? (
                  <div className="orch__empty-auth">
                    <p className="orch__muted">
                      Sign in to at least one provider account before launching a mission.
                    </p>
                    <button
                      type="button"
                      className="button button--primary button--small"
                      onClick={onOpenLogins}
                    >
                      OPEN LOGINS
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="orch__team-grid">
                      <div className="orch__team-card orch__team-card--orch">
                        <div className="orch__team-head">
                          <span className="orch__role-tag orch__role-tag--orch">ORCHESTRATOR</span>
                          <span className="orch__muted">Plans &amp; coordinates</span>
                        </div>
                        <label className="orch__field">
                          <span className="orch__field-label">ACCOUNT</span>
                          <select
                            className="orch__select"
                            value={selectedOrchestrator?.id ?? ''}
                            onChange={(e) => {
                              setOrchestratorAccountId(e.target.value)
                              setOrchestratorModelId('')
                              setOrchestratorEffort('auto')
                            }}
                          >
                            {signedInAccounts.map((acc) => (
                              <option key={acc.id} value={acc.id}>
                                {PROVIDERS[acc.provider].name} · {acc.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="orch__field">
                          <span className="orch__field-label">MODEL</span>
                          <select
                            className="orch__select"
                            value={effectivePlannerModel}
                            onChange={(e) => {
                              setOrchestratorModelId(e.target.value)
                              setOrchestratorEffort('auto')
                            }}
                          >
                            <option value="">Auto (provider default)</option>
                            {plannerModels.map((m) => (
                              <option key={m.value} value={m.value}>
                                {m.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        {plannerEfforts.length > 0 && (
                          <label className="orch__field">
                            <span className="orch__field-label">REASONING LEVEL</span>
                            <select
                              className="orch__select"
                              value={effectivePlannerEffort}
                              onChange={(e) =>
                                setOrchestratorEffort(e.target.value as EffortLevel | 'auto')
                              }
                            >
                              <option value="auto">Auto (default)</option>
                              {plannerEfforts.map((lvl) => (
                                <option key={lvl} value={lvl}>
                                  {LEVEL_LABELS[lvl]}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </div>

                      <div className="orch__team-card">
                        <div className="orch__team-head">
                          <span className="orch__role-tag orch__role-tag--exec">EXECUTORS</span>
                          <span className="orch__muted">Default for workers</span>
                        </div>
                        <label className="orch__field">
                          <span className="orch__field-label">ACCOUNT</span>
                          <select
                            className="orch__select"
                            value={workerAccountId}
                            onChange={(e) => {
                              setWorkerAccountId(e.target.value)
                              setWorkerModelId('')
                              setWorkerEffort('auto')
                            }}
                          >
                            <option value="">
                              Same as Orchestrator (
                              {selectedOrchestrator
                                ? `${PROVIDERS[selectedOrchestrator.provider].name} · ${selectedOrchestrator.label}`
                                : 'Default'}
                              )
                            </option>
                            {signedInAccounts.map((acc) => (
                              <option key={acc.id} value={acc.id}>
                                {PROVIDERS[acc.provider].name} · {acc.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="orch__field">
                          <span className="orch__field-label">MODEL</span>
                          <select
                            className="orch__select"
                            value={effectiveWorkerModel}
                            onChange={(e) => {
                              setWorkerModelId(e.target.value)
                              setWorkerEffort('auto')
                            }}
                          >
                            <option value="">Auto (provider default)</option>
                            {workerModels.map((m) => (
                              <option key={m.value} value={m.value}>
                                {m.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        {workerEfforts.length > 0 && (
                          <label className="orch__field">
                            <span className="orch__field-label">REASONING LEVEL</span>
                            <select
                              className="orch__select"
                              value={effectiveWorkerEffort}
                              onChange={(e) =>
                                setWorkerEffort(e.target.value as EffortLevel | 'auto')
                              }
                            >
                              <option value="auto">Auto (default)</option>
                              {workerEfforts.map((lvl) => (
                                <option key={lvl} value={lvl}>
                                  {LEVEL_LABELS[lvl]}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </div>
                    </div>

                    {keyringSelected && (
                      <div className="orch__keyring-banner" role="note">
                        <strong>1-slot keyring serialization:</strong> Antigravity keyring accounts
                        execute 1 task at a time. Parallel tasks assigned to this account will queue
                        sequentially.
                      </div>
                    )}
                  </>
                )}
              </div>

              {error && (
                <p className="orch__error" role="alert">
                  {error}
                </p>
              )}

              <div className="orch__authority-block">
                <span className="orch__field-label">INDEPENDENT ACCEPTANCE</span>
                {profile && <span>{profile.label} · {profile.sha256.slice(0, 12)}</span>}
                <div className="orch__run-actions">
                  <button
                    type="button"
                    className="button button--secondary button--small"
                    disabled={launching}
                    onClick={() => {
                      void window.mya.orchestration.selectVerificationProfile().then((res) => {
                        if (res.ok && res.profile) {
                          setSelectedProfile({ project: project.path, profile: res.profile })
                          setError(null)
                        } else if (!res.ok) setError(res.error)
                      })
                    }}
                  >
                    {profile ? 'CHANGE HARNESS' : 'CHOOSE .MJS HARNESS'}
                  </button>
                  {profile && (
                    <button type="button" className="button button--secondary button--small"
                      onClick={() => setSelectedProfile(null)}>
                      REMOVE HARNESS
                    </button>
                  )}
                </div>
              </div>

              <div className="orch__launch-bar">
                <label className="orch__check">
                  <input
                    type="checkbox"
                    checked={Boolean(profile) || requireApproval}
                    disabled={Boolean(profile)}
                    onChange={(e) => setRequireApproval(e.target.checked)}
                  />
                  Review plan &amp; assign per-task models before running
                </label>
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={!goal.trim() || launching || signedInAccounts.length === 0}
                >
                  {launching ? 'STARTING...' : 'PLAN & RUN'}
                </button>
              </div>
            </form>
          )}
        </section>
      </div>
    </section>
  )
}

export default OrchestrateScreen
