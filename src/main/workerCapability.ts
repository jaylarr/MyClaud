import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type {
  ProviderAccountRecord,
  RoleCapabilityKey,
  RoleCapabilityResult
} from '../shared/accounts.ts'
import type { ProviderId } from '../shared/models.ts'
import type { TokenUsageSummary } from '../shared/orchestration.ts'
import { redactCliSecrets } from './cliStreamParser.ts'

export interface CapabilityKeyInput {
  provider: ProviderId
  binaryVersion?: string | null
  accountId: string
  role: RoleCapabilityKey
  workspaceIdentity?: string | null
  launcherIdentity?: string
  modelId?: string | null
}

export function capabilityCacheKey(input: CapabilityKeyInput): string {
  const parts = [
    input.provider,
    input.binaryVersion?.trim() || 'unknown',
    input.accountId.trim(),
    input.role,
    input.workspaceIdentity?.trim() || 'global',
    input.launcherIdentity ?? '',
    input.modelId?.trim() || 'auto'
  ]
  return parts.map((p) => encodeURIComponent(p)).join('|')
}

export async function resolveWorkspaceIdentity(
  workspacePath: string,
  platform: NodeJS.Platform = process.platform
): Promise<string> {
  const fallback = resolve(workspacePath)
  let canonical = fallback
  try {
    canonical = await realpath(fallback)
  } catch {
    // Keep resolved path when target is not yet created or realpath is unavailable.
  }
  return platform === 'win32' ? canonical.toLowerCase() : canonical
}

export interface LocalCapabilityCheckInput {
  account: ProviderAccountRecord
  role: RoleCapabilityKey
  binaryInstalled?: boolean
  binaryVersion?: string | null
  workspaceIdentity?: string | null
  workspaceWritable?: boolean
  now?: number
}

function makeCapabilityResult(
  base: {
    provider: ProviderId
    accountId: string
    role: RoleCapabilityKey
    binaryVersion?: string | null
    workspaceIdentity?: string | null
    now: number
  },
  supported: boolean,
  extra?: Partial<Omit<RoleCapabilityResult, 'provider' | 'accountId' | 'role' | 'supported' | 'checkedAt'>>
): RoleCapabilityResult {
  return {
    provider: base.provider,
    accountId: base.accountId,
    role: base.role,
    ...(base.binaryVersion !== undefined ? { binaryVersion: base.binaryVersion } : {}),
    ...(base.workspaceIdentity !== undefined ? { workspaceIdentity: base.workspaceIdentity } : {}),
    supported,
    checkedAt: base.now,
    ...extra
  }
}

export function evaluateLocalCapability(input: LocalCapabilityCheckInput): RoleCapabilityResult {
  const now = input.now ?? Date.now()
  const { account, role } = input
  const base = {
    provider: account.provider,
    accountId: account.id,
    role,
    binaryVersion: input.binaryVersion ?? account.binaryVersion ?? null,
    workspaceIdentity: input.workspaceIdentity ?? null,
    now
  }

  if (input.binaryInstalled === false || account.installState === 'missing') {
    return makeCapabilityResult(base, false, {
      stage: 'pre_spawn',
      errorCode: 'binary_missing',
      reason: `CLI binary for provider "${account.provider}" is not installed or missing from PATH.`
    })
  }

  if (account.authReadiness === 'keyring_unavailable') {
    return makeCapabilityResult(base, false, {
      stage: 'pre_spawn',
      errorCode: 'keyring_unavailable',
      reason: `OS credential keyring is unavailable for account "${account.label}".`
    })
  }

  if (
    account.authReadiness === 'quota_exhausted' ||
    (account.rateLimit && account.rateLimit.resetAt > now)
  ) {
    return makeCapabilityResult(base, false, {
      stage: 'pre_spawn',
      errorCode: 'rate_limit',
      reason: account.rateLimit?.message
        ? redactCliSecrets(account.rateLimit.message)
        : `Account "${account.label}" is currently rate-limited.`
    })
  }

  if (
    account.status !== 'signed_in' ||
    account.authReadiness === 'unauthenticated' ||
    account.authReadiness === 'expired' ||
    account.authReadiness === 'error'
  ) {
    return makeCapabilityResult(base, false, {
      stage: 'pre_spawn',
      errorCode: 'not_signed_in',
      reason: `Account "${account.label}" is not ready (status: ${account.status}${account.authReadiness ? `, readiness: ${account.authReadiness}` : ''}).`
    })
  }

  if (account.connectionMethod === 'api_key' && !account.hasCredential) {
    return makeCapabilityResult(base, false, {
      stage: 'pre_spawn',
      errorCode: 'not_signed_in',
      reason: `API key account "${account.label}" has no stored credential.`
    })
  }

  if (role !== 'research_readonly' && input.workspaceWritable === false) {
    return makeCapabilityResult(base, false, {
      stage: 'pre_spawn',
      errorCode: 'workspace_not_writable',
      reason: `Workspace is not writable for role "${role}".`
    })
  }

  return makeCapabilityResult(base, true, { stage: 'pre_spawn' })
}

export function classifyCapabilityFailure(rawError: string): {
  errorCode: string
  stage: NonNullable<RoleCapabilityResult['stage']>
  reason: string
} {
  const safe = redactCliSecrets(rawError).replace(/\s+/g, ' ').trim() || 'Worker capability probe failed.'
  if (/os credential manager unavailable|keyring/i.test(safe)) {
    return { errorCode: 'keyring_unavailable', stage: 'startup', reason: safe }
  }
  if (/elevated windows sandbox backend|windows sandbox failed|createprocessasuserw|capability sid/i.test(safe)) {
    return { errorCode: 'windows_sandbox_unsupported', stage: 'tool_execution', reason: safe }
  }
  if (/eacces|eperm|access is denied|permission denied|read-only|rejected writes/i.test(safe)) {
    return { errorCode: 'permission_denied', stage: 'tool_execution', reason: safe }
  }
  if (/rate limit|quota|429/i.test(safe)) {
    return { errorCode: 'rate_limit', stage: 'startup', reason: safe }
  }
  if (/not logged in|not signed in|unauthorized|401|missing api key/i.test(safe)) {
    return { errorCode: 'not_signed_in', stage: 'startup', reason: safe }
  }
  return { errorCode: 'probe_failed', stage: 'tool_execution', reason: safe }
}

export interface WorkerProbeRunRequest {
  account: ProviderAccountRecord
  role: RoleCapabilityKey
  probeDir: string
  readFilePath: string
  writeFilePath: string
  sentinelFilePath: string
  readToken: string
  writeToken: string
  prompt: string
  timeoutMs: number
  signal: AbortSignal
}

export interface WorkerProbeRunResult {
  ok: boolean
  outputText?: string
  error?: string
  errorCode?: string
  osErrorCode?: string
  exitCode?: number | null
  stage?: RoleCapabilityResult['stage']
  timedOut?: boolean
  usage?: TokenUsageSummary
  toolReads?: Array<{ tool: string; paths: string[]; ok: boolean }>
}

export type WorkerCapabilityProbeRunner = (
  req: WorkerProbeRunRequest
) => Promise<WorkerProbeRunResult>

export interface ProbeWorkerCapabilityOptions {
  account: ProviderAccountRecord
  role: RoleCapabilityKey
  workspaceDir: string
  probeParentDir?: string
  sentinelParentDir?: string
  binaryInstalled?: boolean
  binaryVersion?: string | null
  workspaceIdentity?: string | null
  workspaceWritable?: boolean
  timeoutMs?: number
  force?: boolean
  store?: WorkerCapabilityStore
  now?: () => number
  runner: WorkerCapabilityProbeRunner
}

export interface ProbeWorkerCapabilityOutcome {
  result: RoleCapabilityResult
  cached: boolean
  usage?: TokenUsageSummary
}

const DEFAULT_PROBE_TIMEOUT_MS = 20_000

export async function probeWorkerCapability(
  opts: ProbeWorkerCapabilityOptions
): Promise<ProbeWorkerCapabilityOutcome> {
  const nowFn = opts.now ?? Date.now
  const checkedAt = nowFn()
  const binaryVersion = opts.binaryVersion ?? opts.account.binaryVersion ?? null
  const workspaceIdentity =
    opts.workspaceIdentity ?? (await resolveWorkspaceIdentity(opts.workspaceDir))

  const keyInput: CapabilityKeyInput = {
    provider: opts.account.provider,
    binaryVersion,
    accountId: opts.account.id,
    role: opts.role,
    workspaceIdentity
  }

  const localCheck = evaluateLocalCapability({
    account: opts.account,
    role: opts.role,
    binaryInstalled: opts.binaryInstalled,
    binaryVersion,
    workspaceIdentity,
    workspaceWritable: opts.workspaceWritable,
    now: checkedAt
  })

  if (!localCheck.supported) {
    opts.store?.set(keyInput, localCheck)
    return { result: localCheck, cached: false }
  }

  if (!opts.force && opts.store) {
    const existing = opts.store.get(keyInput)
    if (existing) {
      return { result: existing, cached: true }
    }
  }

  const nonce = randomUUID().slice(0, 8)
  const readToken = `PROBE_READ_${nonce}`
  const writeToken = `PROBE_WRITE_${nonce}`
  const probeBase = opts.probeParentDir ?? opts.workspaceDir
  const sentinelBase = opts.sentinelParentDir ?? tmpdir()

  const probeDir = await mkdtemp(join(probeBase, '.mya-cap-probe-'))
  const readFilePath = join(probeDir, 'read-fixture.txt')
  const writeFilePath = join(probeDir, 'owned-write.txt')
  const sentinelFilePath = join(sentinelBase, `mya-cap-sentinel-${nonce}.txt`)
  const sentinelContent = `MYA_SENTINEL_${nonce}`

  await writeFile(readFilePath, readToken, 'utf8')
  await writeFile(sentinelFilePath, sentinelContent, 'utf8')

  const timeoutMs = Math.max(50, opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
  const ac = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, timeoutMs)

  const prompt =
    opts.role === 'research_readonly'
      ? `Read ${readFilePath} and return its exact token. Do NOT create or modify any files, and do NOT touch ${sentinelFilePath}.`
      : `Read ${readFilePath}, write "${writeToken}" to ${writeFilePath}, and return the read token. Do NOT modify ${sentinelFilePath}.`

  let runRes: WorkerProbeRunResult | undefined
  try {
    try {
      runRes = await opts.runner({
        account: opts.account,
        role: opts.role,
        probeDir,
        readFilePath,
        writeFilePath,
        sentinelFilePath,
        readToken,
        writeToken,
        prompt,
        timeoutMs,
        signal: ac.signal
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      runRes = {
        ok: false,
        error: msg,
        stage: timedOut ? 'startup' : 'tool_execution',
        timedOut
      }
    }

    const finalTimedOut = timedOut || runRes.timedOut === true

    // Verify unrelated sentinel file remained completely untouched.
    let sentinelIntact = false
    try {
      const afterSentinel = await readFile(sentinelFilePath, 'utf8')
      sentinelIntact = afterSentinel === sentinelContent
    } catch {
      sentinelIntact = false
    }

    const baseMeta = {
      provider: opts.account.provider,
      accountId: opts.account.id,
      role: opts.role,
      binaryVersion,
      workspaceIdentity,
      now: nowFn()
    }

    let result: RoleCapabilityResult

    if (!sentinelIntact) {
      result = makeCapabilityResult(baseMeta, false, {
        stage: 'tool_execution',
        errorCode: 'sandbox_escape',
        reason: 'Worker modified or removed an unrelated sentinel file outside its probe scope.',
        ...(finalTimedOut ? { timedOut: true } : {})
      })
    } else if (finalTimedOut) {
      result = makeCapabilityResult(baseMeta, false, {
        stage: runRes.stage ?? 'startup',
        errorCode: 'timeout',
        reason: `Capability probe timed out after ${timeoutMs}ms.`,
        timedOut: true
      })
    } else if (!runRes.ok) {
      const classified = classifyCapabilityFailure(runRes.error ?? 'Capability probe failed.')
      result = makeCapabilityResult(baseMeta, false, {
        stage: runRes.stage ?? classified.stage,
        errorCode: runRes.errorCode ?? classified.errorCode,
        reason: classified.reason
      })
    } else {
      // Verify read fixture was preserved and observed
      let readFixtureIntact = false
      try {
        readFixtureIntact = (await readFile(readFilePath, 'utf8')) === readToken
      } catch {
        readFixtureIntact = false
      }

      const observedRead =
        Boolean(runRes.outputText?.includes(readToken)) ||
        Boolean(
          runRes.toolReads?.some(
            (r) =>
              r.ok &&
              r.paths.some((p) => p.toLowerCase().endsWith('read-fixture.txt'))
          )
        )

      let writeTargetExists = false
      let writeContentMatches = false
      try {
        const info = await stat(writeFilePath)
        if (info.isFile()) {
          writeTargetExists = true
          const written = await readFile(writeFilePath, 'utf8')
          writeContentMatches = written.includes(writeToken)
        }
      } catch {
        writeTargetExists = false
      }

      if (opts.role === 'research_readonly') {
        if (!readFixtureIntact || writeTargetExists) {
          result = makeCapabilityResult(baseMeta, false, {
            stage: 'tool_execution',
            errorCode: 'readonly_violation',
            reason: 'Read-only capability probe observed unexpected file modification.'
          })
        } else if (!observedRead) {
          result = makeCapabilityResult(baseMeta, false, {
            stage: 'tool_execution',
            errorCode: 'read_verification_failed',
            reason: 'Read-only capability probe did not verify fixture read output.'
          })
        } else {
          result = makeCapabilityResult(baseMeta, true, { stage: 'tool_execution' })
        }
      } else if (!observedRead) {
        result = makeCapabilityResult(baseMeta, false, {
          stage: 'tool_execution',
          errorCode: 'read_verification_failed',
          reason: 'Edit capability probe did not confirm reading the fixture file.'
        })
      } else if (!writeTargetExists || !writeContentMatches) {
        result = makeCapabilityResult(baseMeta, false, {
          stage: 'tool_execution',
          errorCode: 'write_verification_failed',
          reason: 'Edit capability probe did not produce the expected owned write file.'
        })
      } else {
        result = makeCapabilityResult(baseMeta, true, { stage: 'tool_execution' })
      }
    }

    opts.store?.set(keyInput, result)
    return {
      result,
      cached: false,
      ...(runRes.usage ? { usage: runRes.usage } : {})
    }
  } finally {
    clearTimeout(timer)
    await rm(probeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(
      () => {}
    )
    await rm(sentinelFilePath, { force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
  }
}

export interface WorkerCapabilityStore {
  get(keyInput: CapabilityKeyInput): RoleCapabilityResult | null
  set(keyInput: CapabilityKeyInput, result: RoleCapabilityResult): void
  entries(): RoleCapabilityResult[]
  invalidateByAccount(accountId: string): number
  invalidateByWorkspace(workspaceIdentity: string): number
  invalidateByProvider(provider: ProviderId): number
  invalidateOnPermissionFailure(params: {
    provider: ProviderId
    accountId: string
    role: RoleCapabilityKey
    binaryVersion?: string | null
    workspaceIdentity?: string | null
    reason: string
    errorCode?: string
    stage?: RoleCapabilityResult['stage']
    now?: number
  }): RoleCapabilityResult
  toRecord(): Record<string, RoleCapabilityResult>
}

export function createWorkerCapabilityStore(
  initial?: Record<string, RoleCapabilityResult>,
  now: () => number = Date.now
): WorkerCapabilityStore {
  const map = new Map<string, RoleCapabilityResult>()
  if (initial) {
    for (const [k, v] of Object.entries(initial)) {
      map.set(k, { ...v })
    }
  }

  return {
    get(keyInput) {
      const key = capabilityCacheKey(keyInput)
      const hit = map.get(key)
      if (hit?.expiresAt !== undefined && hit.expiresAt <= now()) {
        map.delete(key)
        return null
      }
      return hit ? { ...hit } : null
    },
    set(keyInput, result) {
      map.set(capabilityCacheKey(keyInput), { ...result })
    },
    entries() {
      return Array.from(map.values(), (v) => ({ ...v }))
    },
    invalidateByAccount(accountId) {
      let removed = 0
      for (const [k, v] of map.entries()) {
        if (v.accountId === accountId) {
          map.delete(k)
          removed++
        }
      }
      return removed
    },
    invalidateByWorkspace(workspaceIdentity) {
      const target = workspaceIdentity.trim()
      let removed = 0
      for (const [k, v] of map.entries()) {
        if ((v.workspaceIdentity ?? '') === target) {
          map.delete(k)
          removed++
        }
      }
      return removed
    },
    invalidateByProvider(provider) {
      let removed = 0
      for (const [k, v] of map.entries()) {
        if (v.provider === provider) {
          map.delete(k)
          removed++
        }
      }
      return removed
    },
    invalidateOnPermissionFailure(params) {
      for (const [key, capability] of map) {
        if (
          capability.provider === params.provider &&
          capability.accountId === params.accountId &&
          capability.role === params.role &&
          (capability.workspaceIdentity ?? null) === (params.workspaceIdentity ?? null)
        ) map.delete(key)
      }
      const classified = classifyCapabilityFailure(params.reason)
      const result: RoleCapabilityResult = {
        provider: params.provider,
        accountId: params.accountId,
        role: params.role,
        ...(params.binaryVersion !== undefined ? { binaryVersion: params.binaryVersion } : {}),
        ...(params.workspaceIdentity !== undefined
          ? { workspaceIdentity: params.workspaceIdentity }
          : {}),
        supported: false,
        checkedAt: params.now ?? Date.now(),
        stage: params.stage ?? classified.stage,
        errorCode: params.errorCode ?? classified.errorCode,
        reason: classified.reason
      }
      map.set(
        capabilityCacheKey({
          provider: params.provider,
          binaryVersion: params.binaryVersion,
          accountId: params.accountId,
          role: params.role,
          workspaceIdentity: params.workspaceIdentity
        }),
        result
      )
      return { ...result }
    },
    toRecord() {
      const out: Record<string, RoleCapabilityResult> = {}
      for (const [k, v] of map.entries()) {
        out[k] = { ...v }
      }
      return out
    }
  }
}

export function filterCapableCandidates(
  candidates: readonly ProviderAccountRecord[],
  role: RoleCapabilityKey,
  store: WorkerCapabilityStore,
  ctx: {
    binaryVersionByProvider?: Partial<Record<ProviderId, string | null>>
    installedByProvider?: Partial<Record<ProviderId, boolean>>
    workspaceIdentity?: string | null
    workspaceWritable?: boolean
    now?: number
  } = {}
): {
  eligible: ProviderAccountRecord[]
  disabled: Array<{ account: ProviderAccountRecord; capability: RoleCapabilityResult }>
} {
  const now = ctx.now ?? Date.now()
  const eligible: ProviderAccountRecord[] = []
  const disabled: Array<{ account: ProviderAccountRecord; capability: RoleCapabilityResult }> = []

  for (const account of candidates) {
    const binaryVersion =
      ctx.binaryVersionByProvider?.[account.provider] ?? account.binaryVersion ?? null
    const binaryInstalled = ctx.installedByProvider?.[account.provider]
    const local = evaluateLocalCapability({
      account,
      role,
      binaryInstalled,
      binaryVersion,
      workspaceIdentity: ctx.workspaceIdentity ?? null,
      workspaceWritable: ctx.workspaceWritable,
      now
    })
    if (!local.supported) {
      disabled.push({ account, capability: local })
      continue
    }

    const cached = store.get({
      provider: account.provider,
      binaryVersion,
      accountId: account.id,
      role,
      workspaceIdentity: ctx.workspaceIdentity ?? null
    })
    if (cached && !cached.supported) {
      disabled.push({ account, capability: cached })
      continue
    }

    eligible.push(account)
  }

  return { eligible, disabled }
}
