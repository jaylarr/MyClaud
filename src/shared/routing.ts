import type { ProviderAccountRecord } from './accounts.ts'
import type { EffortLevel, ProviderId } from './models.ts'

export type AccountBindingMode = 'specific' | 'pool' | 'default'

export interface AgentExecutionConfig {
  provider: ProviderId
  accountMode: AccountBindingMode
  accountId?: string | null
  accountPoolIds?: string[]
  modelId?: string | null
  effort?: EffortLevel | 'auto'
  allowPaidApiFallback: boolean
  fallbackProvider?: ProviderId | null
  fallbackAccountId?: string | null
  fallbackModelId?: string | null
}

export interface RoutingResolution {
  ok: true
  account: ProviderAccountRecord
  provider: ProviderId
  modelId: string | null
  usedFallback: boolean
  billingCrossedToApi: boolean
  reason?: string
}

export interface RoutingFailure {
  ok: false
  error: string
}

export type RoutingResult = RoutingResolution | RoutingFailure

export function isAccountHealthy(account: ProviderAccountRecord, now: number = Date.now()): boolean {
  if (account.status !== 'signed_in') return false
  if (account.rateLimit && account.rateLimit.resetAt > now) return false
  return true
}

function defaultAccountForProvider(
  accounts: readonly ProviderAccountRecord[],
  provider: ProviderId,
  now: number,
  allowApiFallback: boolean,
  preferredDefaultId?: string | null
): ProviderAccountRecord | null {
  const candidates = accounts.filter(
    (acc) => acc.provider === provider && isAccountHealthy(acc, now)
  )
  if (candidates.length === 0) return null

  if (preferredDefaultId) {
    const preferred = candidates.find((c) => c.id === preferredDefaultId)
    if (preferred) return preferred
  }
  const sub = candidates.find((c) => c.billingKind === 'subscription')
  if (sub) return sub
  if (allowApiFallback) return candidates[0] ?? null
  // Only return api_key if there is NO subscription account at all configured for this provider
  // (i.e. user intentionally added only API key accounts).
  const hasAnySub = accounts.some(
    (acc) => acc.provider === provider && acc.billingKind === 'subscription'
  )
  return hasAnySub ? null : (candidates[0] ?? null)
}

export function resolveExecutionTarget(
  config: AgentExecutionConfig,
  accounts: readonly ProviderAccountRecord[],
  options: {
    now?: number
    cursorMap?: Map<string, number>
    defaultAccountByProvider?: Partial<Record<ProviderId, string>>
  } = {}
): RoutingResult {
  const now = options.now ?? Date.now()
  const cursorMap = options.cursorMap ?? new Map<string, number>()

  // 1. Specific account binding
  if (config.accountMode === 'specific' && config.accountId) {
    const exact = accounts.find((acc) => acc.id === config.accountId)
    if (exact && exact.provider === config.provider && isAccountHealthy(exact, now)) {
      return {
        ok: true,
        account: exact,
        provider: exact.provider,
        modelId: config.modelId ?? null,
        usedFallback: false,
        billingCrossedToApi: false
      }
    }
  }

  // 2. Round-robin pool binding across healthy accounts in pool
  if (config.accountMode === 'pool' && config.accountPoolIds && config.accountPoolIds.length > 0) {
    const poolRecords = config.accountPoolIds
      .map((id) => accounts.find((acc) => acc.id === id))
      .filter((acc): acc is ProviderAccountRecord => Boolean(acc))

    const poolHasSubscription = poolRecords.some((acc) => acc.billingKind === 'subscription')
    const healthyPool = poolRecords.filter((acc) => {
      if (acc.provider !== config.provider || !isAccountHealthy(acc, now)) return false
      if (poolHasSubscription && acc.billingKind === 'api_key' && !config.allowPaidApiFallback) {
        return false
      }
      return true
    })

    if (healthyPool.length > 0) {
      const key = `pool:${config.provider}:${healthyPool.map((a) => a.id).join(',')}`
      const idx = cursorMap.get(key) ?? 0
      const chosen = healthyPool[idx % healthyPool.length]!
      cursorMap.set(key, (idx + 1) % healthyPool.length)
      return {
        ok: true,
        account: chosen,
        provider: chosen.provider,
        modelId: config.modelId ?? null,
        usedFallback: false,
        billingCrossedToApi: poolHasSubscription && chosen.billingKind === 'api_key'
      }
    }
  }

  // 3. Default account for primary provider
  if (config.accountMode === 'default') {
    const def = defaultAccountForProvider(
      accounts,
      config.provider,
      now,
      config.allowPaidApiFallback,
      options.defaultAccountByProvider?.[config.provider] ?? null
    )
    if (def) {
      return {
        ok: true,
        account: def,
        provider: def.provider,
        modelId: config.modelId ?? null,
        usedFallback: false,
        billingCrossedToApi: false
      }
    }
  }

  // 4. Configured fallback path (must honor allowPaidApiFallback!)
  if (config.fallbackAccountId || config.fallbackProvider) {
    const fbTarget = config.fallbackAccountId
      ? accounts.find((acc) => acc.id === config.fallbackAccountId && isAccountHealthy(acc, now)) ??
        null
      : config.fallbackProvider
        ? defaultAccountForProvider(
            accounts,
            config.fallbackProvider,
            now,
            config.allowPaidApiFallback,
            options.defaultAccountByProvider?.[config.fallbackProvider] ?? null
          )
        : null

    if (fbTarget) {
      if (fbTarget.billingKind === 'api_key' && !config.allowPaidApiFallback) {
        return {
          ok: false,
          error: `Fallback account "${fbTarget.label}" uses paid API billing, which is disabled (allowPaidApiFallback=false).`
        }
      }
      return {
        ok: true,
        account: fbTarget,
        provider: fbTarget.provider,
        modelId: config.fallbackModelId ?? config.modelId ?? null,
        usedFallback: true,
        billingCrossedToApi: fbTarget.billingKind === 'api_key',
        reason: `Primary ${config.provider} route unavailable; routed to fallback "${fbTarget.label}".`
      }
    }
  }

  return {
    ok: false,
    error: `No healthy ${config.provider} account is available for "${config.accountMode}" routing.`
  }
}

export function defaultExecutionConfig(provider: ProviderId): AgentExecutionConfig {
  return {
    provider,
    accountMode: 'default',
    allowPaidApiFallback: false
  }
}
