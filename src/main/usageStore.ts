import {
  NO_USAGE,
  USAGE_WINDOWS,
  parseUsageWindow,
  windowsFromEvent,
  type UsageData
} from '../shared/account.ts'
import { isObject, readJsonFile, serialQueue, writeJsonFile } from './jsonFile.ts'

export interface StoredUsageByAccount {
  version: 1
  accounts: Record<string, UsageData>
}

export interface AccountUsageStoreOptions {
  writeFileFn?: (filePath: string, data: StoredUsageByAccount) => Promise<void>
  onWriteError?: (error: Error) => void
}

export interface AccountUsageStore {
  load(): Promise<void>
  getUsage(accountId: string): UsageData
  getAll(): Record<string, UsageData>
  recordRateLimit(accountId: string, info: unknown, now?: number): boolean
  dropAccount(accountId: string): Promise<void>
  flush(): Promise<void>
  getLastWriteError(): Error | null
}

function cloneUsageData(data: UsageData): UsageData {
  return {
    five_hour: data.five_hour ? { ...data.five_hour } : null,
    seven_day: data.seven_day ? { ...data.seven_day } : null
  }
}

function cloneUsageMap(source: Record<string, UsageData>): Record<string, UsageData> {
  const copy: Record<string, UsageData> = {}
  for (const [accountId, data] of Object.entries(source)) {
    copy[accountId] = cloneUsageData(data)
  }
  return copy
}

export function shouldUpdateLegacyUsage(
  accountId: string | null | undefined,
  defaultClaudeAccountId: string | null
): boolean {
  const trimmed = typeof accountId === 'string' ? accountId.trim() : ''
  if (!trimmed) return true
  return defaultClaudeAccountId !== null && trimmed === defaultClaudeAccountId
}

export function createAccountUsageStore(
  filePath: string,
  options: AccountUsageStoreOptions = {}
): AccountUsageStore {
  const enqueue = serialQueue()
  const writeFn =
    options.writeFileFn ??
    ((target: string, data: StoredUsageByAccount) => writeJsonFile(target, data))
  let map: Record<string, UsageData> = {}
  let mutationEpoch = 0
  let lastWriteError: Error | null = null
  let latestWrite: Promise<void> = Promise.resolve()

  const persistSnapshot = async (payload: StoredUsageByAccount): Promise<void> => {
    try {
      await writeFn(filePath, payload)
      lastWriteError = null
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      lastWriteError = error
      options.onWriteError?.(error)
      console.error('[usageStore] Failed to save usage-by-account.json:', error.message)
      throw error
    }
  }

  const enqueueSave = (): Promise<void> => {
    const payload: StoredUsageByAccount = { version: 1, accounts: cloneUsageMap(map) }
    const task = enqueue(() => persistSnapshot(payload))
    latestWrite = task.catch(() => {})
    return task
  }

  return {
    load(): Promise<void> {
      const startEpoch = mutationEpoch
      const task = enqueue(async () => {
        const raw = await readJsonFile(filePath)
        if (!isObject(raw) || !isObject(raw['accounts'])) return
        const loaded: Record<string, UsageData> = {}
        for (const [accountId, val] of Object.entries(raw['accounts'])) {
          if (!accountId.trim() || !isObject(val)) continue
          loaded[accountId] = {
            five_hour: parseUsageWindow(val['five_hour']),
            seven_day: parseUsageWindow(val['seven_day'])
          }
        }
        map = mutationEpoch === startEpoch ? loaded : { ...loaded, ...map }
      })
      latestWrite = task.catch(() => {})
      return task
    },

    getUsage(accountId: string): UsageData {
      return map[accountId] ?? NO_USAGE
    },

    getAll(): Record<string, UsageData> {
      return cloneUsageMap(map)
    },

    recordRateLimit(accountId: string, info: unknown, now: number = Date.now()): boolean {
      if (!accountId.trim()) return false
      const windows = windowsFromEvent(info, now)
      const current = map[accountId] ?? NO_USAGE
      const next: UsageData = { ...current }
      let changed = false
      for (const id of USAGE_WINDOWS) {
        const w = windows[id]
        if (w) {
          next[id] = w
          changed = true
        }
      }
      if (!changed) return false
      map[accountId] = next
      mutationEpoch += 1
      void enqueueSave().catch(() => {})
      return true
    },

    dropAccount(accountId: string): Promise<void> {
      const task = enqueue(async () => {
        if (!(accountId in map)) return
        delete map[accountId]
        mutationEpoch += 1
        const payload: StoredUsageByAccount = { version: 1, accounts: cloneUsageMap(map) }
        await persistSnapshot(payload)
      })
      latestWrite = task.catch(() => {})
      return task
    },

    async flush(): Promise<void> {
      await latestWrite
      await enqueue(() => Promise.resolve())
      if (lastWriteError) {
        throw lastWriteError
      }
    },

    getLastWriteError(): Error | null {
      return lastWriteError
    }
  }
}
