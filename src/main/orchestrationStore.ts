import { access, readFile } from 'node:fs/promises'
import type {
  DeliveryEvidence,
  OrchestrationRunState,
  OrchestrationRunStatus,
  TaskResult
} from '../shared/orchestration.ts'
import { isObject, serialQueue, writeJsonFile } from './jsonFile.ts'
import { renameWithRetry } from './safeWrite.ts'

export const CURRENT_STORE_VERSION = 2
export const MAX_STORED_RUNS = 50
const DEFAULT_TELEMETRY_DEBOUNCE_MS = 200
const BOM = String.fromCharCode(0xfeff)

const INTERRUPTED_STATUSES = new Set<OrchestrationRunStatus>(['planning', 'running', 'verifying'])
const PINNED_STATUSES = new Set<OrchestrationRunStatus>([
  'planning',
  'awaiting_approval',
  'running',
  'verifying',
  'paused'
])

export class UnknownStoreVersionError extends Error {
  readonly foundVersion: number
  readonly supportedVersion: number

  constructor(foundVersion: number, supportedVersion: number = CURRENT_STORE_VERSION) {
    super(
      `Orchestration store uses unsupported future schema version ${foundVersion} (max supported: ${supportedVersion}).`
    )
    this.name = 'UnknownStoreVersionError'
    this.foundVersion = foundVersion
    this.supportedVersion = supportedVersion
  }
}

export interface OrchestrationStoreDiagnostics {
  recoveryWarning: string | null
  unknownVersionLocked: boolean
}

export interface OrchestrationStoreOptions {
  telemetryDebounceMs?: number
}

export interface OrchestrationStore {
  loadAll(): Promise<OrchestrationRunState[]>
  saveRun(state: OrchestrationRunState): Promise<void>
  saveTelemetry(state: OrchestrationRunState): void
  flush(): Promise<void>
  getRun(runId: string): Promise<OrchestrationRunState | null>
  markInterruptedAsPaused(): Promise<OrchestrationRunState[]>
  getDiagnostics(): OrchestrationStoreDiagnostics
}

interface StoredFile {
  version: number
  runs: OrchestrationRunState[]
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code
}

function isValidRunRecord(item: unknown): item is OrchestrationRunState {
  return (
    isObject(item) &&
    typeof item['id'] === 'string' &&
    typeof item['chatId'] === 'string' &&
    isObject(item['plan']) &&
    isObject(item['taskStatuses']) &&
    isObject(item['results'])
  )
}

function buildLegacyDeliveryEvidence(res: TaskResult): DeliveryEvidence {
  return {
    schemaVersion: 1,
    validatedChangedPaths: Array.isArray(res.changedFiles) ? [...res.changedFiles] : [],
    acceptanceChecks: [],
    verdict: 'delivered',
    legacyEvidenceUnavailable: true
  }
}

function normalizeRunRecord(
  run: OrchestrationRunState,
  fileVersion: number
): OrchestrationRunState {
  const effectiveVersion = run.formatVersion === 1 || run.formatVersion === 2 ? run.formatVersion : fileVersion
  if (effectiveVersion !== 1) {
    return run.formatVersion === 2 ? run : { ...run, formatVersion: 2 }
  }

  let resultsChanged = false
  const nextResults: Record<string, TaskResult> = { ...run.results }
  for (const [taskId, res] of Object.entries(nextResults)) {
    if (res && res.status === 'completed' && !res.deliveryEvidence) {
      nextResults[taskId] = {
        ...res,
        deliveryEvidence: buildLegacyDeliveryEvidence(res)
      }
      resultsChanged = true
    }
  }

  return {
    ...run,
    formatVersion: 1,
    ...(resultsChanged ? { results: nextResults } : {})
  }
}

function isPinnedRun(run: OrchestrationRunState): boolean {
  if (PINNED_STATUSES.has(run.status)) return true
  if (typeof run.cleanupRequiredReason === 'string' && run.cleanupRequiredReason.trim().length > 0) {
    return true
  }
  if (run.stagedPromotion !== undefined) return true
  return false
}

function applySmartRetention(runs: readonly OrchestrationRunState[]): OrchestrationRunState[] {
  const sorted = [...runs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  if (sorted.length <= MAX_STORED_RUNS) return sorted

  const pinnedCount = sorted.reduce((count, r) => (isPinnedRun(r) ? count + 1 : count), 0)
  let remainingTerminalBudget = Math.max(0, MAX_STORED_RUNS - pinnedCount)
  const kept: OrchestrationRunState[] = []

  for (const run of sorted) {
    if (isPinnedRun(run)) {
      kept.push(run)
    } else if (remainingTerminalBudget > 0) {
      kept.push(run)
      remainingTerminalBudget--
    }
  }
  return kept
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function backupCorruptFile(filePath: string): Promise<string> {
  const stamp = Date.now()
  let candidate = `${filePath}.corrupt-${stamp}.bak`
  let suffix = 1
  while (await fileExists(candidate)) {
    candidate = `${filePath}.corrupt-${stamp}-${suffix}.bak`
    suffix++
  }
  await renameWithRetry(filePath, candidate)
  return candidate
}

function hasMutatingTask(run: OrchestrationRunState): boolean {
  const tasks = run.plan?.tasks
  return Array.isArray(tasks) && tasks.some((t) => t.role !== 'research_readonly')
}

export function createOrchestrationStore(
  filePath: string,
  options?: OrchestrationStoreOptions
): OrchestrationStore {
  const enqueue = serialQueue()
  const telemetryDebounceMs = Math.max(10, options?.telemetryDebounceMs ?? DEFAULT_TELEMETRY_DEBOUNCE_MS)

  let recoveryWarning: string | null = null
  let unknownVersionLocked = false
  let unknownVersionFound: number | null = null

  const pendingTelemetry = new Map<string, OrchestrationRunState>()
  let telemetryTimer: ReturnType<typeof setTimeout> | null = null
  let lastDeferredError: unknown = null

  const readUnlocked = async (): Promise<OrchestrationRunState[]> => {
    let text: string
    try {
      text = await readFile(filePath, 'utf8')
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return []
      throw err
    }

    let raw: unknown
    try {
      raw = JSON.parse(text.startsWith(BOM) ? text.slice(1) : text) as unknown
    } catch {
      const backupPath = await backupCorruptFile(filePath)
      recoveryWarning = `Orchestration store "${filePath}" contained invalid JSON and was backed up to "${backupPath}".`
      console.error(`[orchestrationStore] ${recoveryWarning}`)
      return []
    }

    if (!isObject(raw) || !Array.isArray(raw['runs'])) {
      const backupPath = await backupCorruptFile(filePath)
      recoveryWarning = `Orchestration store "${filePath}" had an invalid structure and was backed up to "${backupPath}".`
      console.error(`[orchestrationStore] ${recoveryWarning}`)
      return []
    }

    const version = raw['version']
    if (typeof version === 'number' && version > CURRENT_STORE_VERSION) {
      unknownVersionLocked = true
      unknownVersionFound = version
      recoveryWarning = `Orchestration store "${filePath}" uses unsupported future schema version ${version} (supported: <= ${CURRENT_STORE_VERSION}). Original file preserved untouched.`
      console.error(`[orchestrationStore] ${recoveryWarning}`)
      return []
    }

    if (version !== 1 && version !== CURRENT_STORE_VERSION) {
      const backupPath = await backupCorruptFile(filePath)
      recoveryWarning = `Orchestration store "${filePath}" had unrecognized schema version "${String(version)}" and was backed up to "${backupPath}".`
      console.error(`[orchestrationStore] ${recoveryWarning}`)
      return []
    }

    return raw['runs']
      .filter(isValidRunRecord)
      .map((run) => normalizeRunRecord(run, version))
  }

  const assertWritableUnlocked = (): void => {
    if (unknownVersionLocked) {
      throw new UnknownStoreVersionError(unknownVersionFound ?? CURRENT_STORE_VERSION + 1)
    }
  }

  const writeUnlocked = async (runs: OrchestrationRunState[]): Promise<void> => {
    assertWritableUnlocked()
    const retained = applySmartRetention(runs)
    const payload: StoredFile = {
      version: CURRENT_STORE_VERSION,
      runs: retained
    }
    await writeJsonFile(filePath, payload)
  }

  const upsertRunsUnlocked = async (snapshots: OrchestrationRunState[]): Promise<void> => {
    const runs = await readUnlocked()
    assertWritableUnlocked()
    for (const snapshot of snapshots) {
      const normalized: OrchestrationRunState = {
        ...snapshot,
        formatVersion: snapshot.formatVersion ?? CURRENT_STORE_VERSION
      }
      const idx = runs.findIndex((r) => r.id === normalized.id)
      if (idx === -1) runs.unshift(normalized)
      else runs[idx] = normalized
    }
    await writeUnlocked(runs)
  }

  const drainTelemetry = (): Promise<void> => {
    if (telemetryTimer !== null) {
      clearTimeout(telemetryTimer)
      telemetryTimer = null
    }
    if (pendingTelemetry.size === 0) return Promise.resolve()

    const batch = Array.from(pendingTelemetry.values())
    pendingTelemetry.clear()

    return enqueue(() => upsertRunsUnlocked(batch))
  }

  return {
    loadAll: () => enqueue(() => readUnlocked()),

    saveRun(state: OrchestrationRunState): Promise<void> {
      pendingTelemetry.delete(state.id)
      if (pendingTelemetry.size === 0 && telemetryTimer !== null) {
        clearTimeout(telemetryTimer)
        telemetryTimer = null
      }
      const snapshot = structuredClone(state)
      return enqueue(() => upsertRunsUnlocked([snapshot]))
    },

    saveTelemetry(state: OrchestrationRunState): void {
      if (unknownVersionLocked) return
      pendingTelemetry.set(state.id, structuredClone(state))
      if (telemetryTimer === null) {
        telemetryTimer = setTimeout(() => {
          telemetryTimer = null
          drainTelemetry().catch((err: unknown) => {
            lastDeferredError = err
          })
        }, telemetryDebounceMs)
        telemetryTimer.unref?.()
      }
    },

    async flush(): Promise<void> {
      if (telemetryTimer !== null) {
        clearTimeout(telemetryTimer)
        telemetryTimer = null
      }
      if (pendingTelemetry.size > 0) {
        await drainTelemetry()
      }
      await enqueue(async () => {})
      if (lastDeferredError !== null) {
        const err = lastDeferredError
        lastDeferredError = null
        throw err
      }
    },

    getRun: (runId: string) =>
      enqueue(async () => {
        const runs = await readUnlocked()
        return runs.find((r) => r.id === runId) ?? null
      }),

    markInterruptedAsPaused(): Promise<OrchestrationRunState[]> {
      return enqueue(async () => {
        const runs = await readUnlocked()
        if (unknownVersionLocked) return []

        let changed = false
        const updated = runs.map((run): OrchestrationRunState => {
          if (!INTERRUPTED_STATUSES.has(run.status) &&
              !(run.status === 'awaiting_approval' && run.cancelRequestedAt !== undefined)) return run
          changed = true

          const cancelled = run.cancelRequestedAt !== undefined
          delete run.pauseRequestedAt
          const interruptedAt = Date.now()
          for (const attempts of Object.values(run.attemptHistory ?? {})) {
            for (const attempt of attempts) {
              if (attempt.outcome !== undefined) continue
              attempt.interruptedAt = interruptedAt
              attempt.completedAt = interruptedAt
              attempt.outcome = 'cancelled'
              if (attempt.inbox) {
                attempt.inbox.result = {
                  status: 'cancelled',
                  accepted: false,
                  summary: 'Interrupted when Mya closed.'
                }
              }
            }
          }
          const nextStatuses = { ...run.taskStatuses }
          for (const [taskId, st] of Object.entries(nextStatuses)) {
            if (st === 'running' || st === 'queued') {
              nextStatuses[taskId] = cancelled ? 'cancelled' : 'pending'
            }
          }
          if (cancelled) {
            return { ...run, status: 'cancelled', taskStatuses: nextStatuses, endedAt: run.endedAt ?? interruptedAt }
          }

          const isLegacyV1 = run.formatVersion === 1
          if (isLegacyV1 && hasMutatingTask(run)) {
            return {
              ...run,
              status: 'awaiting_approval',
              taskStatuses: nextStatuses,
              requiresReviewReason:
                run.requiresReviewReason ??
                'Legacy interrupted edit run requires plan and command review before resuming.'
            }
          }

          const requiresReviewReason =
            !isLegacyV1 && !run.authority
              ? (run.requiresReviewReason ??
                'Interrupted run lacks verified command authority and requires review before resuming.')
              : run.requiresReviewReason

          return {
            ...run,
            status: 'paused',
            taskStatuses: nextStatuses,
            error: 'Interrupted when Mya closed. Ready to resume from last completed wave.',
            ...(requiresReviewReason ? { requiresReviewReason } : {})
          }
        })

        if (changed) await writeUnlocked(updated)
        return updated
      })
    },

    getDiagnostics(): OrchestrationStoreDiagnostics {
      return {
        recoveryWarning,
        unknownVersionLocked
      }
    }
  }
}
