import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

export type LockMode = 'read' | 'write_disjoint' | 'write_exclusive' | 'project_promote'

export interface ExecutionLeaseRequest {
  runId: string
  taskId?: string
  attemptNumber?: number
  accountId: string
  connectionMethod?: string
  maxAccountConcurrency?: number
  workspacePath: string
  lockMode: LockMode
  ownedPaths?: string[]
  signal?: AbortSignal
  nowMono?: () => number
  onGranted?: (meta: LeaseGrantMeta) => void
}

export interface LeaseGrantMeta {
  leaseKey: string
  runId: string
  taskId?: string
  attemptNumber?: number
  queuedAtMono: number
  grantedAtMono: number
  queueWaitMs: number
  serializedByKeyring: boolean
}

export interface LeaseHandle {
  release: () => void
  meta: LeaseGrantMeta
}

export interface PoolSnapshot {
  activeCount: number
  queuedCount: number
  maxGlobalConcurrency: number
  activeRunIds: string[]
  activeByAccount: Record<string, number>
}

interface ActiveSlot {
  leaseKey: string
  runId: string
  taskId?: string
  attemptNumber?: number
  accountId: string
  keyring: boolean
  workspaceKey: string
  lockMode: LockMode
  normalizedOwned: string[]
}

interface PendingEntry {
  leaseKey: string
  req: ExecutionLeaseRequest
  workspaceKey: string
  normalizedOwned: string[]
  keyring: boolean
  maxAcct: number
  nowMono: () => number
  queuedAtMono: number
  serializedByKeyring: boolean
  resolve: (handle: LeaseHandle) => void
  reject: (err: Error) => void
  onAbort?: () => void
}

interface DrainWaiter {
  runIdPrefix: string
  resolve: (drained: boolean) => void
  timer?: ReturnType<typeof setTimeout>
}

function buildLeaseKey(req: ExecutionLeaseRequest): string {
  const parts = [req.runId]
  if (req.taskId !== undefined && req.taskId !== '' && !req.runId.includes(`:${req.taskId}`)) {
    parts.push(req.taskId)
  }
  if (req.attemptNumber !== undefined) {
    const suffix = `:${req.attemptNumber}`
    if (!parts.join(':').endsWith(suffix)) {
      parts.push(String(req.attemptNumber))
    }
  }
  return parts.join(':')
}

function isExclusiveWorkspaceMode(mode: LockMode): boolean {
  return mode === 'write_exclusive' || mode === 'project_promote'
}

function normPath(workspace: string, subPath: string): string {
  const full = resolve(workspace, subPath).replace(/\\/g, '/')
  return process.platform === 'win32' ? full.toLowerCase() : full
}

function normWorkspace(workspace: string): string {
  const full = resolve(workspace).replace(/\\/g, '/')
  return process.platform === 'win32' ? full.toLowerCase() : full
}

export function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const pa of a) {
    for (const pb of b) {
      if (pa === pb) return true
      const aPrefix = pa.endsWith('/') ? pa : `${pa}/`
      const bPrefix = pb.endsWith('/') ? pb : `${pb}/`
      if (pb.startsWith(aPrefix) || pa.startsWith(bPrefix)) return true
    }
  }
  return false
}

export class ExecutionPool {
  private readonly maxGlobal: number
  private readonly active = new Map<string, ActiveSlot>()
  private readonly queue: PendingEntry[] = []
  private readonly drainWaiters = new Set<DrainWaiter>()
  private pumping = false
  private pumpRequested = false

  constructor(maxGlobalConcurrency = 3) {
    this.maxGlobal = Math.max(1, Math.min(8, Math.round(maxGlobalConcurrency)))
  }

  snapshot(): PoolSnapshot {
    const activeByAccount: Record<string, number> = {}
    for (const slot of this.active.values()) {
      activeByAccount[slot.accountId] = (activeByAccount[slot.accountId] ?? 0) + 1
    }
    return {
      activeCount: this.active.size,
      queuedCount: this.queue.length,
      maxGlobalConcurrency: this.maxGlobal,
      activeRunIds: Array.from(this.active.keys()),
      activeByAccount
    }
  }

  listActiveForRun(runIdPrefix: string): string[] {
    const matches: string[] = []
    for (const key of this.active.keys()) {
      if (key.startsWith(runIdPrefix)) {
        matches.push(key)
      }
    }
    return matches
  }

  waitForRunDrain(runIdPrefix: string, timeoutMs?: number): Promise<boolean> {
    if (!this.hasActiveForRun(runIdPrefix)) {
      return Promise.resolve(true)
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      const waiter: DrainWaiter = { runIdPrefix, resolve }
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          if (this.drainWaiters.delete(waiter)) {
            resolve(false)
          }
        }, timeoutMs)
      }
      this.drainWaiters.add(waiter)
    })
  }

  private hasActiveForRun(runIdPrefix: string): boolean {
    for (const key of this.active.keys()) {
      if (key.startsWith(runIdPrefix)) return true
    }
    return false
  }

  private hasActiveKeyring(): boolean {
    for (const slot of this.active.values()) {
      if (slot.keyring) return true
    }
    return false
  }

  private notifyDrainWaiters(): void {
    if (this.drainWaiters.size === 0) return
    for (const waiter of Array.from(this.drainWaiters)) {
      if (!this.hasActiveForRun(waiter.runIdPrefix)) {
        this.drainWaiters.delete(waiter)
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer)
        }
        waiter.resolve(true)
      }
    }
  }

  private enqueue(entry: PendingEntry): void {
    if (entry.req.lockMode === 'project_promote') {
      const insertIdx = this.queue.findIndex((item) => item.req.lockMode !== 'project_promote')
      if (insertIdx === -1) {
        this.queue.push(entry)
      } else {
        this.queue.splice(insertIdx, 0, entry)
      }
      return
    }
    this.queue.push(entry)
  }

  private canRun(entry: PendingEntry): boolean {
    if (this.active.has(entry.leaseKey)) return false
    if (this.active.size >= this.maxGlobal) return false

    let acctCount = 0
    for (const slot of this.active.values()) {
      if (slot.accountId === entry.req.accountId) acctCount += 1
      if (entry.keyring && slot.keyring) return false
      if (slot.workspaceKey !== entry.workspaceKey) continue

      // Workspace conflict rules within the same workspace:
      // `write_exclusive` and `project_promote` exclude ALL other work (including `read` snapshots/rollbacks)
      // in the same workspace.
      if (isExclusiveWorkspaceMode(entry.req.lockMode) || isExclusiveWorkspaceMode(slot.lockMode)) {
        return false
      } else if (entry.req.lockMode === 'write_disjoint' && slot.lockMode === 'write_disjoint') {
        if (
          entry.normalizedOwned.length === 0 ||
          slot.normalizedOwned.length === 0 ||
          pathsOverlap(entry.normalizedOwned, slot.normalizedOwned)
        ) {
          return false
        }
      }
    }

    if (acctCount >= entry.maxAcct) return false
    return true
  }

  private pump(): void {
    if (this.pumping) {
      this.pumpRequested = true
      return
    }
    this.pumping = true
    try {
      do {
        this.pumpRequested = false
        this.pumpOnce()
      } while (this.pumpRequested)
    } finally {
      this.pumping = false
    }
  }

  private pumpOnce(): void {
    const promotePendingWorkspaces = new Set<string>()
    let i = 0
    while (i < this.queue.length) {
      const entry = this.queue[i]!
      if (entry.req.signal?.aborted) {
        this.queue.splice(i, 1)
        if (entry.onAbort) entry.req.signal?.removeEventListener('abort', entry.onAbort)
        entry.reject(new Error('Queued execution cancelled before starting.'))
        continue
      }
      if (entry.req.lockMode !== 'project_promote' && promotePendingWorkspaces.has(entry.workspaceKey)) {
        i += 1
        continue
      }
      if (!this.canRun(entry)) {
        if (entry.keyring && this.hasActiveKeyring()) {
          entry.serializedByKeyring = true
        }
        if (entry.req.lockMode === 'project_promote') {
          promotePendingWorkspaces.add(entry.workspaceKey)
        }
        i += 1
        continue
      }
      this.queue.splice(i, 1)
      if (entry.onAbort) entry.req.signal?.removeEventListener('abort', entry.onAbort)

      const slot: ActiveSlot = {
        leaseKey: entry.leaseKey,
        runId: entry.req.runId,
        taskId: entry.req.taskId,
        attemptNumber: entry.req.attemptNumber,
        accountId: entry.req.accountId,
        keyring: entry.keyring,
        workspaceKey: entry.workspaceKey,
        lockMode: entry.req.lockMode,
        normalizedOwned: entry.normalizedOwned
      }
      this.active.set(entry.leaseKey, slot)

      const grantedAtMono = entry.nowMono()
      const meta: LeaseGrantMeta = {
        leaseKey: entry.leaseKey,
        runId: entry.req.runId,
        ...(entry.req.taskId !== undefined ? { taskId: entry.req.taskId } : {}),
        ...(entry.req.attemptNumber !== undefined ? { attemptNumber: entry.req.attemptNumber } : {}),
        queuedAtMono: entry.queuedAtMono,
        grantedAtMono,
        queueWaitMs: Math.max(0, grantedAtMono - entry.queuedAtMono),
        serializedByKeyring: entry.serializedByKeyring
      }

      let released = false
      const release = (): void => {
        if (released) return
        released = true
        this.active.delete(entry.leaseKey)
        this.pump()
        this.notifyDrainWaiters()
      }

      entry.req.onGranted?.(meta)
      entry.resolve({ release, meta })
    }
  }

  acquireLease(req: ExecutionLeaseRequest): Promise<LeaseHandle> {
    if (req.signal?.aborted) {
      return Promise.reject(new Error('Execution request already aborted.'))
    }
    const leaseKey = buildLeaseKey(req)
    if (this.active.has(leaseKey)) {
      return Promise.reject(new Error(`Duplicate active runId "${leaseKey}".`))
    }

    const nowMono = req.nowMono ?? (() => performance.now())
    const queuedAtMono = nowMono()
    const keyring = req.connectionMethod === 'agy_keyring'
    const maxAcct = keyring ? 1 : Math.max(1, Math.min(10, req.maxAccountConcurrency ?? 2))
    const workspaceKey = normWorkspace(req.workspacePath)
    const normalizedOwned = (req.ownedPaths ?? [])
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => normPath(req.workspacePath, p))

    return new Promise<LeaseHandle>((resolvePromise, rejectPromise) => {
      const entry: PendingEntry = {
        leaseKey,
        req,
        workspaceKey,
        normalizedOwned,
        keyring,
        maxAcct,
        nowMono,
        queuedAtMono,
        serializedByKeyring: false,
        resolve: resolvePromise,
        reject: rejectPromise
      }
      if (req.signal) {
        const onAbort = (): void => {
          const idx = this.queue.indexOf(entry)
          if (idx !== -1) {
            this.queue.splice(idx, 1)
            rejectPromise(new Error('Queued execution cancelled.'))
            this.pump()
          }
        }
        entry.onAbort = onAbort
        req.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.enqueue(entry)
      this.pump()
    })
  }

  acquire(req: ExecutionLeaseRequest): Promise<() => void> {
    return this.acquireLease(req).then((handle) => handle.release)
  }
}

export const sharedExecutionPool = new ExecutionPool(3)
