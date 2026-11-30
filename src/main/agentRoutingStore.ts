import { resolve } from 'node:path'
import { isEffortLevel } from '../shared/models.ts'
import type { AgentExecutionConfig } from '../shared/routing.ts'
import { isObject, readJsonFile, serialQueue, writeJsonFile } from './jsonFile.ts'

export interface AgentRoutingStore {
  loadAll(): Promise<Record<string, AgentExecutionConfig>>
  get(agentPath: string): Promise<AgentExecutionConfig | null>
  save(agentPath: string, config: AgentExecutionConfig | null): Promise<void>
  forget(agentPath: string): Promise<void>
  move(fromPath: string, toPath: string): Promise<void>
}

export function normalizeRoutingPath(filePath: string): string {
  const resolved = resolve(filePath).replace(/\\/g, '/')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function parseAgentExecutionConfig(raw: unknown): AgentExecutionConfig | null {
  if (!isObject(raw)) return null
  const provider = raw['provider']
  const mode = raw['accountMode']
  if (provider !== 'claude' && provider !== 'codex' && provider !== 'gemini') return null
  if (mode !== 'specific' && mode !== 'pool' && mode !== 'default') return null

  const pool = Array.isArray(raw['accountPoolIds'])
    ? raw['accountPoolIds'].filter((x): x is string => typeof x === 'string' && x.trim() !== '')
    : undefined

  const rawEffort = raw['effort']
  const effort = rawEffort === 'auto' || isEffortLevel(rawEffort) ? rawEffort : undefined

  return {
    provider,
    accountMode: mode,
    ...(typeof raw['accountId'] === 'string' && raw['accountId'].trim()
      ? { accountId: raw['accountId'].trim() }
      : {}),
    ...(pool && pool.length > 0 ? { accountPoolIds: pool } : {}),
    ...(typeof raw['modelId'] === 'string' && raw['modelId'].trim()
      ? { modelId: raw['modelId'].trim() }
      : {}),
    ...(effort ? { effort } : {}),
    allowPaidApiFallback: raw['allowPaidApiFallback'] === true,
    ...(raw['fallbackProvider'] === 'claude' ||
    raw['fallbackProvider'] === 'codex' ||
    raw['fallbackProvider'] === 'gemini'
      ? { fallbackProvider: raw['fallbackProvider'] }
      : {}),
    ...(typeof raw['fallbackAccountId'] === 'string' && raw['fallbackAccountId'].trim()
      ? { fallbackAccountId: raw['fallbackAccountId'].trim() }
      : {}),
    ...(typeof raw['fallbackModelId'] === 'string' && raw['fallbackModelId'].trim()
      ? { fallbackModelId: raw['fallbackModelId'].trim() }
      : {})
  }
}

export function createAgentRoutingStore(filePath: string): AgentRoutingStore {
  const enqueue = serialQueue()

  const readEntries = async (): Promise<Record<string, AgentExecutionConfig>> => {
    const raw = await readJsonFile(filePath)
    if (!isObject(raw) || !isObject(raw['entries'])) return {}
    const out: Record<string, AgentExecutionConfig> = {}
    for (const [entryPath, val] of Object.entries(raw['entries'])) {
      const parsed = parseAgentExecutionConfig(val)
      if (parsed) out[normalizeRoutingPath(entryPath)] = parsed
    }
    return out
  }

  const writeEntries = (entries: Record<string, AgentExecutionConfig>): Promise<void> =>
    writeJsonFile(filePath, { version: 1, entries })

  return {
    loadAll(): Promise<Record<string, AgentExecutionConfig>> {
      return enqueue(() => readEntries())
    },

    get(agentPath: string): Promise<AgentExecutionConfig | null> {
      return enqueue(async () => {
        const all = await readEntries()
        return all[normalizeRoutingPath(agentPath)] ?? null
      })
    },

    save(agentPath: string, config: AgentExecutionConfig | null): Promise<void> {
      return enqueue(async () => {
        const all = await readEntries()
        const key = normalizeRoutingPath(agentPath)
        if (config === null) {
          delete all[key]
        } else {
          const parsed = parseAgentExecutionConfig(config)
          if (!parsed) throw new Error('Invalid agent execution routing configuration.')
          all[key] = parsed
        }
        await writeEntries(all)
      })
    },

    forget(agentPath: string): Promise<void> {
      return enqueue(async () => {
        const all = await readEntries()
        const key = normalizeRoutingPath(agentPath)
        if (!(key in all)) return
        delete all[key]
        await writeEntries(all)
      })
    },

    move(fromPath: string, toPath: string): Promise<void> {
      return enqueue(async () => {
        const fromKey = normalizeRoutingPath(fromPath)
        const toKey = normalizeRoutingPath(toPath)
        if (fromKey === toKey) return
        const all = await readEntries()
        const existing = all[fromKey]
        if (!existing) return
        delete all[fromKey]
        all[toKey] = existing
        await writeEntries(all)
      })
    }
  }
}
