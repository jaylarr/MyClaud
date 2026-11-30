import { homedir } from 'os'
import { join } from 'path'
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  EFFORT_LEVELS,
  modelLists,
  parseAgyModelsOutput,
  type EffortLevel,
  type ModelLists,
  type ModelOption
} from '../shared/models'
import { isObject, readJsonFile } from './jsonFile'
import { defaultAccountRegistry } from './accountRegistry'
import { augmentedEnv, killProcessTree, resolveAgyBinary } from './providerAuth'
import { createInputQueue } from './runInput'
import { childEnv, claudeExecutable, loadSdk } from './sdk'
import { resolveWindowsExecutable, spawnSafeProcess } from './winSpawn'

// The models the logged-in account can use, from the SDK's supportedModels(). It
// belongs to a query, so a query is opened with no message in it: Claude Code
// answers from its start-up information, nothing is sent to a model, and nothing
// is used from the plan. The query is closed at once.
//
// The list is fetched once per project folder and kept: the folder's own settings
// can narrow it. A failed fetch is not kept, so the next ask tries again.

const FETCH_TIMEOUT_MS = 30_000

export type ModelsLoad = { ok: true; lists: ModelLists } | { ok: false; message: string }

const cache = new Map<string, Promise<ModelsLoad>>()

export function clearModelsCache(): void {
  cache.clear()
}

async function loadCodexCachedModels(accountId?: string | null): Promise<ModelOption[]> {
  let cachePath = join(homedir(), '.codex', 'models_cache.json')
  try {
    const registry = await defaultAccountRegistry()
    const acc = await registry.resolveAccountForExecution('codex', accountId)
    if (acc) {
      const isolatedPath = join(registry.resolveAccountDir(acc), 'models_cache.json')
      const isolatedRaw = await readJsonFile(isolatedPath)
      if (isObject(isolatedRaw) && Array.isArray(isolatedRaw.models)) {
        cachePath = isolatedPath
      }
    }
  } catch {
    // Fall back to default ~/.codex/models_cache.json
  }
  const raw = await readJsonFile(cachePath)
  if (!isObject(raw) || !Array.isArray(raw.models)) return []
  const result: ModelOption[] = []
  for (const item of raw.models) {
    if (!isObject(item)) continue
    if (item.visibility !== 'list') continue
    const slug = typeof item.slug === 'string' ? item.slug.trim() : ''
    if (!slug) continue
    const displayName =
      typeof item.display_name === 'string' && item.display_name.trim() !== ''
        ? item.display_name.trim()
        : slug
    const description =
      typeof item.description === 'string' && item.description.trim() !== ''
        ? item.description.trim()
        : 'OpenAI Codex model.'
    const rawLevels = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels
      : []
    const effortLevels: EffortLevel[] = EFFORT_LEVELS.filter((lvl) =>
      rawLevels.some((entry) => isObject(entry) && entry.effort === lvl)
    )
    result.push({
      value: `codex:${slug}`,
      resolvedModel: slug,
      name: `Codex (${displayName})`,
      description,
      effortLevels: effortLevels.length > 0 ? effortLevels : ['low', 'medium', 'high']
    })
  }
  return result
}

async function loadAgyModels(): Promise<ModelOption[]> {
  try {
    const agyBin = await resolveAgyBinary()
    if (!agyBin) return []
    const env = augmentedEnv()
    const resolved = await resolveWindowsExecutable(agyBin, env)
    if (!resolved) return []
    const stdout = await new Promise<string>((resolve) => {
      let out = ''
      let settled = false
      const finish = (text: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(text)
      }
      const child = spawnSafeProcess(resolved, ['models'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const timer = setTimeout(() => {
        killProcessTree(child)
        finish(out)
      }, 8_000)
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
      })
      child.on('error', () => finish(''))
      child.on('close', () => finish(out))
    })
    return parseAgyModelsOutput(stdout)
  } catch {
    return []
  }
}

function mergeDynamicModels(
  base: ModelLists,
  codexCached: ModelOption[],
  agyDynamic: ModelOption[]
): ModelLists {
  if (codexCached.length === 0 && agyDynamic.length === 0) return base

  // Put dynamically discovered agy models ahead of static Gemini fallbacks (deduped by value),
  // and append any dynamically cached Codex models not already listed.
  const seen = new Set<string>()
  const merged: ModelOption[] = []
  const pushUnique = (items: readonly ModelOption[]): void => {
    for (const item of items) {
      if (seen.has(item.value)) continue
      seen.add(item.value)
      merged.push(item)
    }
  }

  const nonGeminiBase = base.models.filter((m) => !m.value.startsWith('gemini:'))
  const geminiBase = base.models.filter((m) => m.value.startsWith('gemini:'))
  pushUnique(nonGeminiBase)
  pushUnique(codexCached)
  pushUnique(agyDynamic)
  pushUnique(geminiBase)

  return {
    ...base,
    models: merged
  }
}

async function fetchModels(cwd: string, accountId?: string | null): Promise<ModelsLoad> {
  const registry = await defaultAccountRegistry().catch(() => null)
  const picked = accountId && registry ? await registry.getAccount(accountId) : null
  const codexAccountId = picked?.provider === 'codex' ? picked.id : null
  const claudeAccountId = picked?.provider === 'claude' ? picked.id : null

  const [codexCached, agyDynamic] = await Promise.all([
    loadCodexCachedModels(codexAccountId),
    loadAgyModels()
  ])
  const input = createInputQueue<SDKUserMessage>()
  const abortController = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const claudeAccount = registry
      ? await registry.resolveAccountForExecution('claude', claudeAccountId)
      : null
    const env =
      claudeAccount && registry
        ? await registry.buildAccountChildEnv(claudeAccount, childEnv())
        : childEnv()
    const sdk = await loadSdk()
    const options: Options = {
      cwd,
      tools: [],
      permissionMode: 'default',
      strictMcpConfig: true,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      persistSession: false,
      abortController,
      env,
      ...claudeExecutable()
    }
    const query = sdk.query({ prompt: input.iterable, options })
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('The model list took too long to load.')),
          FETCH_TIMEOUT_MS
        )
      })
      const infos = await Promise.race([query.supportedModels(), timeout])
      return { ok: true, lists: mergeDynamicModels(modelLists(infos), codexCached, agyDynamic) }
    } finally {
      input.close()
      abortController.abort()
      query.close()
    }
  } catch (err) {
    console.error(
      '[models] Could not load the Claude model list, falling back to Codex/Gemini models:',
      err instanceof Error ? err.message : err
    )
    return { ok: true, lists: mergeDynamicModels(modelLists([]), codexCached, agyDynamic) }
  } finally {
    clearTimeout(timer)
  }
}

export function getModels(cwd: string, accountId?: string | null): Promise<ModelsLoad> {
  const key = `${accountId ?? 'default'}:${cwd}`
  let load = cache.get(key)
  if (!load) {
    load = fetchModels(cwd, accountId)
    cache.set(key, load)
    void load.then((result) => {
      if (!result.ok && cache.get(key) === load) cache.delete(key)
    })
  }
  return load
}

// Starts the fetch for the open project at startup, so the list is ready by the
// time the picker opens.
export function prefetchModels(cwd: string | null): void {
  if (cwd) void getModels(cwd)
}
