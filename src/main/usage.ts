import { app } from 'electron'
import { createHash } from 'crypto'
import { join } from 'path'
import {
  NO_USAGE,
  USAGE_WINDOWS,
  parseUsageWindow,
  windowsFromEvent,
  type UsageData
} from '../shared/account'
import { defaultAccountRegistry } from './accountRegistry'
import { isObject, readJsonFile, serialQueue, writeJsonFile } from './jsonFile'
import {
  createAccountUsageStore,
  shouldUpdateLegacyUsage,
  type AccountUsageStore
} from './usageStore'

// The latest session (5 hour) and weekly (7 day) numbers, kept in userData/usage.json so
// they are back after a restart. They come only from the rate_limit_event messages a run
// already streams: nothing is ever requested to refresh them.
//
// The file also holds a short fingerprint of the signed-in email, never the email, so
// numbers that belong to one account are dropped when another one signs in.

const FILE_VERSION = 1
const FINGERPRINT_LENGTH = 16

type StoredUsage = UsageData & { version: number; account: string | null }

let usage: UsageData = NO_USAGE
let fingerprint: string | null = null
let defaultClaudeAccountId: string | null = null
let accountStore: AccountUsageStore | null = null
const enqueue = serialQueue()

export function setDefaultClaudeAccountId(accountId: string | null): void {
  defaultClaudeAccountId = accountId
}

function getAccountStore(): AccountUsageStore {
  accountStore ??= createAccountUsageStore(join(app.getPath('userData'), 'usage-by-account.json'))
  return accountStore
}

function usagePath(): string {
  return join(app.getPath('userData'), 'usage.json')
}

export function getUsage(): UsageData {
  return usage
}

export function getUsageForAccount(accountId: string): UsageData {
  return getAccountStore().getUsage(accountId)
}

export function getAllUsageByAccount(): Record<string, UsageData> {
  return getAccountStore().getAll()
}

export function dropUsageForAccount(accountId: string): Promise<void> {
  return getAccountStore().dropAccount(accountId)
}

// Called once at startup. A missing or damaged file is no usage yet.
export async function loadUsage(): Promise<void> {
  try {
    const registry = await defaultAccountRegistry()
    const defaultClaude = await registry.getDefaultAccount('claude')
    defaultClaudeAccountId = defaultClaude?.id ?? null
  } catch {
    // Registry may not be initialized yet in isolated contexts.
  }
  try {
    await getAccountStore().load()
  } catch (err) {
    console.error(
      '[usage] Could not read usage-by-account.json:',
      err instanceof Error ? err.message : err
    )
  }
  try {
    const raw = await readJsonFile(usagePath())
    if (!isObject(raw)) return
    usage = {
      five_hour: parseUsageWindow(raw.five_hour),
      seven_day: parseUsageWindow(raw.seven_day)
    }
    fingerprint = typeof raw.account === 'string' && raw.account !== '' ? raw.account : null
  } catch (err) {
    console.error('[usage] Could not read usage.json:', err instanceof Error ? err.message : err)
  }
}

function save(): void {
  const stored: StoredUsage = { version: FILE_VERSION, account: fingerprint, ...usage }
  void enqueue(() => writeJsonFile(usagePath(), stored)).catch((err: unknown) => {
    console.error('[usage] Could not save usage.json:', err instanceof Error ? err.message : err)
  })
}

export async function flushUsage(timeoutMs = 3000): Promise<void> {
  const pending = Promise.allSettled([
    accountStore ? accountStore.flush() : Promise.resolve(),
    enqueue(() => Promise.resolve())
  ])
  if (timeoutMs <= 0) {
    await pending
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Takes the windows one event carries. Returns whether anything changed.
export function recordRateLimit(
  info: unknown,
  now: number = Date.now(),
  accountId?: string | null
): boolean {
  const perAccountChanged = accountId ? getAccountStore().recordRateLimit(accountId, info, now) : false
  if (!shouldUpdateLegacyUsage(accountId, defaultClaudeAccountId)) {
    return perAccountChanged
  }
  const windows = windowsFromEvent(info, now)
  const next: UsageData = { ...usage }
  let changed = false
  for (const id of USAGE_WINDOWS) {
    const window = windows[id]
    if (window) {
      next[id] = window
      changed = true
    }
  }
  if (!changed) return perAccountChanged
  usage = next
  save()
  return true
}

// The signed-in email, seen. If it is another account than the saved numbers belong to,
// they are dropped. Returns whether they were.
export function noteSignedInAs(email: string | null): boolean {
  if (email === null) return false
  const current = createHash('sha256').update(email.toLowerCase()).digest('hex')
  const next = current.slice(0, FINGERPRINT_LENGTH)
  if (next === fingerprint) return false
  const switched = fingerprint !== null
  fingerprint = next
  if (switched) usage = NO_USAGE
  save()
  return switched
}
