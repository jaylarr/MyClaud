import type { ProviderId } from './models.ts'

export type ConnectionMethod =
  | 'claude_oauth'
  | 'codex_oauth'
  | 'gemini_oauth'
  | 'agy_keyring'
  | 'api_key'

export type BillingKind = 'subscription' | 'api_key'

export type AccountStatus = 'signed_in' | 'expired' | 'not_signed_in' | 'error'

export type InstallState = 'installed' | 'missing' | 'unknown'

export type AuthReadiness =
  | 'authenticated'
  | 'unauthenticated'
  | 'expired'
  | 'keyring_unavailable'
  | 'quota_exhausted'
  | 'error'
  | 'unknown'

export type RoleCapabilityKey =
  | 'research_readonly'
  | 'workspace_edit'
  | 'workspace_edit_and_shell'

export interface RoleCapabilityResult {
  provider: ProviderId
  accountId: string
  role: RoleCapabilityKey
  binaryVersion?: string | null
  workspaceIdentity?: string | null
  supported: boolean
  checkedAt: number
  stage?: 'pre_spawn' | 'startup' | 'tool_execution' | 'unknown'
  errorCode?: string
  reason?: string
  timedOut?: boolean
  expiresAt?: number
}

export interface AccountRateLimit {
  resetAt: number
  message?: string
}

export interface ProviderAccountRecord {
  id: string
  provider: ProviderId
  label: string
  connectionMethod: ConnectionMethod
  billingKind: BillingKind
  status: AccountStatus
  email?: string
  org?: string
  subscriptionType?: string
  maxConcurrency: number
  isolatedDir: string
  hasCredential: boolean
  credentialRef?: string
  keyHint?: string
  lastError?: string
  rateLimit?: AccountRateLimit
  installState?: InstallState
  binaryVersion?: string | null
  authReadiness?: AuthReadiness
  lastCheckedAt?: number
  lastProbeError?: string
  lastProbeTimedOut?: boolean
  capabilities?: Record<string, RoleCapabilityResult>
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
}

export interface PublicAccountView {
  id: string
  provider: ProviderId
  label: string
  connectionMethod: ConnectionMethod
  billingKind: BillingKind
  status: AccountStatus
  email?: string
  org?: string
  subscriptionType?: string
  maxConcurrency: number
  hasCredential: boolean
  keyHint?: string
  lastError?: string
  rateLimit?: AccountRateLimit
  installState?: InstallState
  binaryVersion?: string | null
  authReadiness?: AuthReadiness
  lastCheckedAt?: number
  lastProbeError?: string
  lastProbeTimedOut?: boolean
  capabilities?: Record<string, RoleCapabilityResult>
  isDefault: boolean
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
}

export interface AccountsStoreData {
  version: 1
  accounts: ProviderAccountRecord[]
  defaultAccountByProvider: Partial<Record<ProviderId, string>>
  legacyMigrated: boolean
}

const VALID_PROVIDERS = new Set<ProviderId>(['claude', 'codex', 'gemini'])
const VALID_METHODS = new Set<ConnectionMethod>([
  'claude_oauth',
  'codex_oauth',
  'gemini_oauth',
  'agy_keyring',
  'api_key'
])
const VALID_STATUSES = new Set<AccountStatus>(['signed_in', 'expired', 'not_signed_in', 'error'])
const VALID_INSTALL_STATES = new Set<InstallState>(['installed', 'missing', 'unknown'])
const VALID_AUTH_READINESS = new Set<AuthReadiness>([
  'authenticated',
  'unauthenticated',
  'expired',
  'keyring_unavailable',
  'quota_exhausted',
  'error',
  'unknown'
])
const VALID_ROLE_KEYS = new Set<RoleCapabilityKey>([
  'research_readonly',
  'workspace_edit',
  'workspace_edit_and_shell'
])
const VALID_PROBE_STAGES = new Set<NonNullable<RoleCapabilityResult['stage']>>([
  'pre_spawn',
  'startup',
  'tool_execution',
  'unknown'
])

export function defaultConcurrencyFor(method: ConnectionMethod): number {
  if (method === 'agy_keyring') return 1
  if (method === 'api_key') return 3
  return 2
}

export function billingKindFor(method: ConnectionMethod): BillingKind {
  return method === 'api_key' ? 'api_key' : 'subscription'
}

export function connectionMethodsForProvider(provider: ProviderId): ConnectionMethod[] {
  if (provider === 'claude') return ['claude_oauth', 'api_key']
  if (provider === 'codex') return ['codex_oauth', 'api_key']
  return ['gemini_oauth', 'agy_keyring', 'api_key']
}

export function isMethodSupportedForProvider(provider: ProviderId, method: ConnectionMethod): boolean {
  return connectionMethodsForProvider(provider).includes(method)
}

export function validateAccountLabel(
  label: string,
  existingLabels: string[] = []
): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = label.trim().replace(/\s+/g, ' ')
  if (!trimmed) return { ok: false, error: 'Account label cannot be empty.' }
  if (trimmed.length > 48) return { ok: false, error: 'Account label must be 48 characters or fewer.' }
  const lower = trimmed.toLowerCase()
  const conflict = existingLabels.some(
    (item) => item.trim().replace(/\s+/g, ' ').toLowerCase() === lower
  )
  if (conflict) return { ok: false, error: `An account labeled "${trimmed}" already exists.` }
  return { ok: true, value: trimmed }
}

function cloneCapabilities(
  capabilities?: Record<string, RoleCapabilityResult>
): Record<string, RoleCapabilityResult> | undefined {
  if (!capabilities) return undefined
  const out: Record<string, RoleCapabilityResult> = {}
  for (const [k, v] of Object.entries(capabilities)) {
    out[k] = { ...v }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function toPublicAccount(
  record: ProviderAccountRecord,
  defaultAccountId?: string | null
): PublicAccountView {
  const capabilities = cloneCapabilities(record.capabilities)
  return {
    id: record.id,
    provider: record.provider,
    label: record.label,
    connectionMethod: record.connectionMethod,
    billingKind: record.billingKind,
    status: record.status,
    ...(record.email ? { email: record.email } : {}),
    ...(record.org ? { org: record.org } : {}),
    ...(record.subscriptionType ? { subscriptionType: record.subscriptionType } : {}),
    maxConcurrency: record.maxConcurrency,
    hasCredential: record.hasCredential,
    ...(record.keyHint ? { keyHint: record.keyHint } : {}),
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(record.rateLimit ? { rateLimit: { ...record.rateLimit } } : {}),
    ...(record.installState ? { installState: record.installState } : {}),
    ...(record.binaryVersion !== undefined ? { binaryVersion: record.binaryVersion } : {}),
    ...(record.authReadiness ? { authReadiness: record.authReadiness } : {}),
    ...(typeof record.lastCheckedAt === 'number' ? { lastCheckedAt: record.lastCheckedAt } : {}),
    ...(record.lastProbeError ? { lastProbeError: record.lastProbeError } : {}),
    ...(typeof record.lastProbeTimedOut === 'boolean'
      ? { lastProbeTimedOut: record.lastProbeTimedOut }
      : {}),
    ...(capabilities ? { capabilities } : {}),
    isDefault: defaultAccountId === record.id,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(typeof record.lastUsedAt === 'number' ? { lastUsedAt: record.lastUsedAt } : {})
  }
}

export function emptyAccountsStore(): AccountsStoreData {
  return {
    version: 1,
    accounts: [],
    defaultAccountByProvider: {},
    legacyMigrated: false
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function isSafeRelativeIsolatedDir(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  // Reject POSIX root, Windows UNC/root backslash, or Windows drive prefixes (e.g. C:\, C:/, C:foo).
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return false
  }
  const segments = trimmed.split(/[/\\]+/).filter((s) => s.length > 0)
  if (segments.length === 0) return false
  return !segments.some((seg) => seg === '..')
}

function parseCapabilities(raw: unknown): Record<string, RoleCapabilityResult> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, RoleCapabilityResult> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.trim() || !val || typeof val !== 'object' || Array.isArray(val)) continue
    const c = val as Record<string, unknown>
    const provider = c['provider'] as ProviderId
    const accountId = asNonEmptyString(c['accountId'])
    const role = c['role'] as RoleCapabilityKey
    if (
      !VALID_PROVIDERS.has(provider) ||
      !accountId ||
      !VALID_ROLE_KEYS.has(role) ||
      typeof c['supported'] !== 'boolean' ||
      typeof c['checkedAt'] !== 'number' ||
      !Number.isFinite(c['checkedAt'])
    ) {
      continue
    }
    const stageRaw = c['stage']
    const stage = VALID_PROBE_STAGES.has(stageRaw as NonNullable<RoleCapabilityResult['stage']>)
      ? (stageRaw as RoleCapabilityResult['stage'])
      : undefined
    const binaryVersion =
      c['binaryVersion'] === null
        ? null
        : asNonEmptyString(c['binaryVersion'])
    const workspaceIdentity =
      c['workspaceIdentity'] === null
        ? null
        : asNonEmptyString(c['workspaceIdentity'])
    out[key] = {
      provider,
      accountId,
      role,
      ...(binaryVersion !== undefined ? { binaryVersion } : {}),
      ...(workspaceIdentity !== undefined ? { workspaceIdentity } : {}),
      supported: c['supported'],
      checkedAt: c['checkedAt'],
      ...(stage ? { stage } : {}),
      ...(asNonEmptyString(c['errorCode']) ? { errorCode: asNonEmptyString(c['errorCode']) } : {}),
      ...(asNonEmptyString(c['reason']) ? { reason: asNonEmptyString(c['reason']) } : {}),
      ...(typeof c['timedOut'] === 'boolean' ? { timedOut: c['timedOut'] } : {})
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function parseAccountRecord(raw: unknown): ProviderAccountRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = asNonEmptyString(r['id'])
  const provider = r['provider'] as ProviderId
  const label = asNonEmptyString(r['label'])
  const method = r['connectionMethod'] as ConnectionMethod
  if (!isSafeRelativeIsolatedDir(r['isolatedDir'])) return null
  const isolatedDir = r['isolatedDir'].trim()
  if (!id || !VALID_PROVIDERS.has(provider) || !label || !VALID_METHODS.has(method)) return null
  if (!isMethodSupportedForProvider(provider, method)) return null

  const status = VALID_STATUSES.has(r['status'] as AccountStatus)
    ? (r['status'] as AccountStatus)
    : 'not_signed_in'
  const maxConcurrencyRaw = r['maxConcurrency']
  const maxConcurrency =
    method === 'agy_keyring'
      ? 1
      : typeof maxConcurrencyRaw === 'number' &&
          Number.isInteger(maxConcurrencyRaw) &&
          maxConcurrencyRaw >= 1 &&
          maxConcurrencyRaw <= 10
        ? maxConcurrencyRaw
        : defaultConcurrencyFor(method)

  const rateLimitRaw = r['rateLimit']
  let rateLimit: AccountRateLimit | undefined
  if (rateLimitRaw && typeof rateLimitRaw === 'object' && !Array.isArray(rateLimitRaw)) {
    const rl = rateLimitRaw as Record<string, unknown>
    if (typeof rl['resetAt'] === 'number' && Number.isFinite(rl['resetAt'])) {
      rateLimit = {
        resetAt: rl['resetAt'],
        ...(asNonEmptyString(rl['message']) ? { message: asNonEmptyString(rl['message']) } : {})
      }
    }
  }

  const installState = VALID_INSTALL_STATES.has(r['installState'] as InstallState)
    ? (r['installState'] as InstallState)
    : undefined
  const binaryVersion =
    r['binaryVersion'] === null ? null : asNonEmptyString(r['binaryVersion'])
  const authReadiness = VALID_AUTH_READINESS.has(r['authReadiness'] as AuthReadiness)
    ? (r['authReadiness'] as AuthReadiness)
    : undefined
  const lastCheckedAt =
    typeof r['lastCheckedAt'] === 'number' && Number.isFinite(r['lastCheckedAt'])
      ? r['lastCheckedAt']
      : undefined
  const lastProbeError = asNonEmptyString(r['lastProbeError'])
  const lastProbeTimedOut =
    typeof r['lastProbeTimedOut'] === 'boolean' ? r['lastProbeTimedOut'] : undefined
  const capabilities = parseCapabilities(r['capabilities'])

  return {
    id,
    provider,
    label,
    connectionMethod: method,
    billingKind: billingKindFor(method),
    status,
    ...(asNonEmptyString(r['email']) ? { email: asNonEmptyString(r['email']) } : {}),
    ...(asNonEmptyString(r['org']) ? { org: asNonEmptyString(r['org']) } : {}),
    ...(asNonEmptyString(r['subscriptionType'])
      ? { subscriptionType: asNonEmptyString(r['subscriptionType']) }
      : {}),
    maxConcurrency,
    isolatedDir,
    hasCredential: Boolean(r['hasCredential']),
    ...(asNonEmptyString(r['credentialRef']) ? { credentialRef: asNonEmptyString(r['credentialRef']) } : {}),
    ...(asNonEmptyString(r['keyHint']) ? { keyHint: asNonEmptyString(r['keyHint']) } : {}),
    ...(asNonEmptyString(r['lastError']) ? { lastError: asNonEmptyString(r['lastError']) } : {}),
    ...(rateLimit ? { rateLimit } : {}),
    ...(installState ? { installState } : {}),
    ...(binaryVersion !== undefined ? { binaryVersion } : {}),
    ...(authReadiness ? { authReadiness } : {}),
    ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
    ...(lastProbeError ? { lastProbeError } : {}),
    ...(lastProbeTimedOut !== undefined ? { lastProbeTimedOut } : {}),
    ...(capabilities ? { capabilities } : {}),
    createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : 0,
    updatedAt: typeof r['updatedAt'] === 'number' ? r['updatedAt'] : 0,
    ...(typeof r['lastUsedAt'] === 'number' ? { lastUsedAt: r['lastUsedAt'] } : {})
  }
}

export function parseAccountsStore(raw: unknown): AccountsStoreData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyAccountsStore()
  const obj = raw as Record<string, unknown>
  const seenIds = new Set<string>()
  const accounts: ProviderAccountRecord[] = []
  if (Array.isArray(obj['accounts'])) {
    for (const item of obj['accounts']) {
      const parsed = parseAccountRecord(item)
      if (!parsed || seenIds.has(parsed.id)) continue
      seenIds.add(parsed.id)
      accounts.push(parsed)
    }
  }

  const defaultsRaw =
    obj['defaultAccountByProvider'] &&
    typeof obj['defaultAccountByProvider'] === 'object' &&
    !Array.isArray(obj['defaultAccountByProvider'])
      ? (obj['defaultAccountByProvider'] as Record<string, unknown>)
      : {}

  const defaultAccountByProvider: Partial<Record<ProviderId, string>> = {}
  for (const provider of VALID_PROVIDERS) {
    const candidate = asNonEmptyString(defaultsRaw[provider])
    if (candidate && accounts.some((acc) => acc.id === candidate && acc.provider === provider)) {
      defaultAccountByProvider[provider] = candidate
    }
  }

  return {
    version: 1,
    accounts,
    defaultAccountByProvider,
    legacyMigrated: obj['legacyMigrated'] === true
  }
}

export function resolveDefaultAccount(
  store: AccountsStoreData,
  provider: ProviderId
): ProviderAccountRecord | null {
  const explicitId = store.defaultAccountByProvider[provider]
  if (explicitId) {
    const match = store.accounts.find((acc) => acc.id === explicitId && acc.provider === provider)
    if (match) return match
  }
  const signedInSub = store.accounts.find(
    (acc) =>
      acc.provider === provider && acc.status === 'signed_in' && acc.billingKind === 'subscription'
  )
  if (signedInSub) return signedInSub
  const signedInAny = store.accounts.find(
    (acc) => acc.provider === provider && acc.status === 'signed_in'
  )
  if (signedInAny) return signedInAny
  return store.accounts.find((acc) => acc.provider === provider) ?? null
}
