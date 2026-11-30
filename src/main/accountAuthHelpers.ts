import type {
  AccountStatus,
  AuthReadiness,
  InstallState,
  ProviderAccountRecord
} from '../shared/accounts.ts'

export interface ProbeObservation {
  installState: InstallState
  binaryVersion?: string | null
  timedOut?: boolean
  authenticated?: boolean
  authReadiness?: AuthReadiness
  errorMessage?: string
  outputText?: string
  email?: string
  org?: string
  subscriptionType?: string
  hasCredential?: boolean
}

export interface AccountProbePatch {
  status: AccountStatus
  hasCredential: boolean
  email?: string
  org?: string
  subscriptionType?: string
  installState: InstallState
  binaryVersion?: string | null
  authReadiness?: AuthReadiness
  lastCheckedAt: number
  lastProbeTimedOut: boolean
  lastProbeError?: string
  lastError?: string
}

const SECRET_PATTERNS: RegExp[] = [
  // JWTs (header.payload.signature)
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)?\b/g,
  // OpenAI / Anthropic API keys (sk-..., sk-ant-..., sk-proj-...)
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{8,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{12,}\b/g,
  // GitHub tokens
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  // Google OAuth access & refresh tokens
  /\bya29\.[A-Za-z0-9_-]{12,}\b/g,
  /\b1\/\/[A-Za-z0-9_-]{12,}\b/g,
  // Bearer headers
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
  // Key/value pairs containing token/key/secret
  /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|secret)\s*[:=]\s*["']?)[^\s"',;}]+(["']?)/gi
]

export function redactAccountSecrets(text: string): string {
  let out = text
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    out = out.replace(pattern, (match, group1?: string, group2?: string) => {
      if (typeof group1 === 'string' && /^bearer\s+/i.test(match)) {
        return `${group1}[REDACTED]`
      }
      if (typeof group1 === 'string' && group1.length > 0) {
        return `${group1}[REDACTED]${typeof group2 === 'string' ? group2 : ''}`
      }
      return '[REDACTED]'
    })
  }
  return out
}

export function sanitizeAccountError(
  raw: string | undefined | null,
  maxLen = 320
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const collapsed = redactAccountSecrets(raw).replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxLen - 3))}...`
}

const KEYRING_UNAVAILABLE_RE =
  /(?:(?:keyring|keychain|libsecret|gnome-keyring|kwallet|credential\s*store|secret\s*service|dpapi|safeStorage)[^.\n]*(?:unavailable|locked|denied|failed|cannot|could\s*not|not\s*available|no\s*such|permission)|(?:cannot\s*unlock|unlock[^.\n]*keyring|keyring[^.\n]*locked|access[^.\n]*keyring[^.\n]*denied))/i

const QUOTA_EXHAUSTED_RE =
  /(?:quota\s*(?:has\s*been\s*)?exhausted|exceeded\s*(?:your\s*)?(?:current\s*)?quota|insufficient_quota|usage\s*limit\s*reached|rate\s*limit\s*exceeded|credit\s*balance[^.\n]*too\s*low|out\s*of\s*credits|\b429\b[^.\n]*quota)/i

const EXPIRED_RE =
  /(?:token\s*(?:has\s*)?expired|session\s*(?:has\s*)?expired|refresh\s*token\s*(?:expired|revoked|invalid)|re-?authenticate|login\s*expired|expired\s*credential)/i

const UNAUTHENTICATED_RE =
  /(?:not\s+logged\s+in|not\s+signed\s+in|unauthenticated|no\s+credentials|login\s+required|please\s+log\s*in|"loggedIn"\s*:\s*false|\b401\b)/i

export function classifyProbeFailureText(output: string): AuthReadiness {
  if (!output || !output.trim()) return 'unauthenticated'
  if (KEYRING_UNAVAILABLE_RE.test(output)) return 'keyring_unavailable'
  if (QUOTA_EXHAUSTED_RE.test(output)) return 'quota_exhausted'
  if (EXPIRED_RE.test(output)) return 'expired'
  if (UNAUTHENTICATED_RE.test(output)) return 'unauthenticated'
  return 'error'
}

export function resolveProbePatch(
  record: ProviderAccountRecord,
  observation: ProbeObservation,
  now: number = Date.now()
): AccountProbePatch {
  const sanitizedError = sanitizeAccountError(
    observation.errorMessage ?? observation.outputText
  )

  if (observation.timedOut) {
    return {
      status: record.status,
      hasCredential: record.hasCredential,
      ...(record.email ? { email: record.email } : {}),
      ...(record.org ? { org: record.org } : {}),
      ...(record.subscriptionType ? { subscriptionType: record.subscriptionType } : {}),
      installState: observation.installState,
      ...(observation.binaryVersion !== undefined
        ? { binaryVersion: observation.binaryVersion }
        : record.binaryVersion !== undefined
          ? { binaryVersion: record.binaryVersion }
          : {}),
      ...(record.authReadiness ? { authReadiness: record.authReadiness } : {}),
      lastCheckedAt: now,
      lastProbeTimedOut: true,
      lastProbeError: sanitizedError ?? 'Status check timed out.',
      ...(record.lastError ? { lastError: record.lastError } : {})
    }
  }

  if (observation.authenticated) {
    return {
      status: 'signed_in',
      hasCredential: observation.hasCredential ?? true,
      email: observation.email,
      org: observation.org,
      subscriptionType: observation.subscriptionType ?? record.subscriptionType,
      installState: observation.installState,
      ...(observation.binaryVersion !== undefined
        ? { binaryVersion: observation.binaryVersion }
        : {}),
      authReadiness: 'authenticated',
      lastCheckedAt: now,
      lastProbeTimedOut: false,
      lastProbeError: undefined,
      lastError: undefined
    }
  }

  if (observation.installState === 'missing') {
    const errText = sanitizedError ?? 'Provider CLI is not installed.'
    return {
      status: 'error',
      hasCredential: false,
      installState: 'missing',
      binaryVersion: null,
      authReadiness: observation.authReadiness ?? 'error',
      lastCheckedAt: now,
      lastProbeTimedOut: false,
      lastProbeError: errText,
      lastError: errText
    }
  }

  const readiness: AuthReadiness =
    observation.authReadiness ??
    classifyProbeFailureText(observation.outputText ?? observation.errorMessage ?? '')

  let status: AccountStatus
  let hasCredential = false
  let lastError: string | undefined

  switch (readiness) {
    case 'expired':
      status = 'expired'
      lastError = sanitizedError ?? 'Session expired. Sign in again.'
      break
    case 'unauthenticated':
      status = 'not_signed_in'
      lastError = undefined
      break
    case 'quota_exhausted':
      status = 'error'
      hasCredential = observation.hasCredential ?? record.hasCredential
      lastError = sanitizedError ?? 'Provider quota exhausted.'
      break
    case 'keyring_unavailable':
      status = 'error'
      lastError = sanitizedError ?? 'OS credential keyring is unavailable.'
      break
    case 'unknown':
      status = record.status
      hasCredential = record.hasCredential
      lastError = record.lastError
      break
    case 'authenticated':
      status = 'signed_in'
      hasCredential = true
      lastError = undefined
      break
    case 'error':
    default:
      status = 'error'
      lastError = sanitizedError ?? 'Account status probe failed.'
      break
  }

  return {
    status,
    hasCredential,
    email: observation.email ?? record.email,
    org: observation.org ?? record.org,
    subscriptionType: observation.subscriptionType ?? record.subscriptionType,
    installState: observation.installState,
    ...(observation.binaryVersion !== undefined
      ? { binaryVersion: observation.binaryVersion }
      : {}),
    authReadiness: readiness,
    lastCheckedAt: now,
    lastProbeTimedOut: false,
    lastProbeError: sanitizedError ?? lastError,
    lastError
  }
}
