import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  billingKindFor,
  defaultConcurrencyFor,
  isMethodSupportedForProvider,
  parseAccountsStore,
  resolveDefaultAccount,
  toPublicAccount,
  validateAccountLabel,
  type AccountStatus,
  type AccountsStoreData,
  type ConnectionMethod,
  type ProviderAccountRecord,
  type PublicAccountView
} from '../shared/accounts.ts'
import type { ProviderId } from '../shared/models.ts'
import { maskKey } from '../shared/providers.ts'
import { withoutDeadCaFiles } from './caEnv.ts'
import { defaultVaultCrypto, createCredentialVault, type CredentialVault } from './credentialVault.ts'
import { isObject, readJsonFile, serialQueue, writeJsonFile } from './jsonFile.ts'

export const AMBIENT_PROVIDER_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'CODEX_HOME',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GEMINI_CLI_HOME',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_GCA'
] as const

export interface CreateAccountInput {
  provider: ProviderId
  label: string
  connectionMethod: ConnectionMethod
  apiKey?: string
  email?: string
  org?: string
  subscriptionType?: string
  maxConcurrency?: number
  status?: AccountStatus
  setAsDefault?: boolean
}

export type UpdateAccountPatch = Partial<
  Pick<
    ProviderAccountRecord,
    | 'label'
    | 'status'
    | 'email'
    | 'org'
    | 'subscriptionType'
    | 'maxConcurrency'
    | 'hasCredential'
    | 'credentialRef'
    | 'keyHint'
    | 'lastError'
    | 'rateLimit'
    | 'installState'
    | 'binaryVersion'
    | 'authReadiness'
    | 'lastCheckedAt'
    | 'lastProbeError'
    | 'lastProbeTimedOut'
    | 'lastUsedAt'
  >
>

export interface MigrationResult {
  migrated: boolean
  importedCount: number
  warning?: string
}

export interface AccountRegistry {
  userDataDir: string
  vault: CredentialVault
  listAccounts(provider?: ProviderId): Promise<PublicAccountView[]>
  listRecords(provider?: ProviderId): Promise<ProviderAccountRecord[]>
  getAccount(id: string): Promise<ProviderAccountRecord | null>
  getPublicAccount(id: string): Promise<PublicAccountView | null>
  getDefaultAccount(provider: ProviderId): Promise<ProviderAccountRecord | null>
  resolveAccountForExecution(
    provider: ProviderId,
    accountId?: string | null
  ): Promise<ProviderAccountRecord | null>
  resolveAccountDir(record: ProviderAccountRecord): string
  createAccount(input: CreateAccountInput): Promise<ProviderAccountRecord>
  updateAccount(id: string, patch: UpdateAccountPatch): Promise<ProviderAccountRecord>
  setApiKeySecret(id: string, secret: string): Promise<ProviderAccountRecord>
  deleteApiKeySecret(id: string): Promise<void>
  getAccountSecret(id: string): Promise<string | null>
  setDefaultAccount(provider: ProviderId, accountId: string): Promise<void>
  removeAccount(id: string, options?: { keepDir?: boolean }): Promise<boolean>
  buildAccountChildEnv(
    record: ProviderAccountRecord,
    baseEnv?: Record<string, string | undefined>,
    explicitSecret?: string | null
  ): Promise<Record<string, string | undefined>>
  migrateLegacyAuthOnce(): Promise<MigrationResult>
}

export interface AccountRegistryDeps {
  userDataDir: string
  homeDir: string
  vault: CredentialVault
  now?: () => number
  uuid?: () => string
  isFile?: (path: string) => boolean
  onDefaultAccountChange?: (provider: ProviderId, accountId: string | null) => void
  writeJsonFileFn?: (filePath: string, data: unknown) => Promise<void>
}

function defaultIsFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function copyIfPresent(src: string, dest: string): Promise<boolean> {
  if (!(await fileExists(src))) return false
  await copyFile(src, dest)
  return true
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function isSafeSingleSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  )
}

export function scrubProviderEnv(
  baseEnv: Record<string, string | undefined>
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...baseEnv }
  for (const key of AMBIENT_PROVIDER_ENV_VARS) {
    delete next[key]
  }
  return next
}

export function buildIsolatedEnvForRecord(
  record: ProviderAccountRecord,
  isolatedDirPath: string,
  baseEnv: Record<string, string | undefined>,
  apiKeySecret: string | null,
  isFile: (path: string) => boolean = defaultIsFile
): Record<string, string | undefined> {
  const scrubbed = scrubProviderEnv(baseEnv)
  const { env } = withoutDeadCaFiles(scrubbed, isFile)

  if (record.provider === 'claude') {
    env['CLAUDE_CONFIG_DIR'] = isolatedDirPath
    if (record.connectionMethod === 'api_key' && apiKeySecret) {
      env['ANTHROPIC_API_KEY'] = apiKeySecret
    }
    return env
  }

  if (record.provider === 'codex') {
    env['CODEX_HOME'] = isolatedDirPath
    if (record.connectionMethod === 'api_key' && apiKeySecret) {
      env['OPENAI_API_KEY'] = apiKeySecret
      env['CODEX_API_KEY'] = apiKeySecret
    }
    return env
  }

  // Gemini / Antigravity
  if (record.connectionMethod === 'agy_keyring') {
    // agy uses the global OS keyring; keep GEMINI_CLI_HOME unset so we don't break agy's state.
    return env
  }

  env['GEMINI_CLI_HOME'] = isolatedDirPath
  if (record.connectionMethod === 'gemini_oauth') {
    env['GOOGLE_GENAI_USE_GCA'] = 'true'
  }
  if (record.connectionMethod === 'api_key' && apiKeySecret) {
    env['GEMINI_API_KEY'] = apiKeySecret
  }
  return env
}

function extractCodexEmailFromAuthJson(raw: unknown): string | undefined {
  if (!isObject(raw)) return undefined
  const tokens = raw['tokens']
  if (isObject(tokens)) {
    const idToken = tokens['id_token']
    if (typeof idToken === 'string' && idToken.includes('.')) {
      try {
        const payload = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'))
        if (isObject(payload) && typeof payload['email'] === 'string') {
          return payload['email']
        }
      } catch {
        // Ignore unparseable JWT payload.
      }
    }
  }
  return undefined
}

async function readGeminiLegacyEmail(geminiDir: string): Promise<string | undefined> {
  const raw = await readJsonFile(join(geminiDir, 'google_accounts.json'))
  if (!isObject(raw)) return undefined
  return typeof raw['active'] === 'string' && raw['active'].trim() ? raw['active'].trim() : undefined
}

export function createAccountRegistry(deps: AccountRegistryDeps): AccountRegistry {
  const storePath = join(deps.userDataDir, 'accounts.json')
  const legacyAuthPath = join(deps.userDataDir, 'provider-auth.json')
  const enqueue = serialQueue()
  const now = deps.now ?? Date.now
  const uuid = deps.uuid ?? randomUUID
  const isFile = deps.isFile ?? defaultIsFile
  const writeJson = deps.writeJsonFileFn ?? writeJsonFile

  const readStore = async (): Promise<AccountsStoreData> => {
    const raw = await readJsonFile(storePath)
    return parseAccountsStore(raw)
  }

  const writeStore = (data: AccountsStoreData): Promise<void> => writeJson(storePath, data)

  const resolveAccountDir = (record: ProviderAccountRecord): string => {
    if (!isSafeSingleSegment(record.id)) {
      throw new Error(`Invalid account identifier "${record.id}".`)
    }
    const providerRoot = resolve(deps.userDataDir, 'accounts', record.provider)
    const expected = resolve(providerRoot, record.id)
    const candidate = resolve(deps.userDataDir, record.isolatedDir)
    if (!isInsideDir(providerRoot, candidate) || !sameResolvedPath(candidate, expected)) {
      throw new Error(
        `Invalid isolated directory "${record.isolatedDir}" for account ${record.id}; expected "${join('accounts', record.provider, record.id)}".`
      )
    }
    return candidate
  }

  const assertSafeRemovableAccountDir = async (
    record: ProviderAccountRecord
  ): Promise<{ dir: string; exists: boolean }> => {
    const dir = resolveAccountDir(record)
    let info: Awaited<ReturnType<typeof lstat>>
    try {
      info = await lstat(dir)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') return { dir, exists: false }
      throw err
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlinked account directory for "${record.id}".`)
    }
    if (!info.isDirectory()) {
      throw new Error(`Refusing to remove non-directory account path for "${record.id}".`)
    }
    const accountsRoot = resolve(deps.userDataDir, 'accounts')
    const realAccountsRoot = await realpath(accountsRoot)
    const realDir = await realpath(dir)
    const expectedRealDir = resolve(realAccountsRoot, record.provider, record.id)
    if (!isInsideDir(realAccountsRoot, realDir) || !sameResolvedPath(realDir, expectedRealDir)) {
      throw new Error(
        `Refusing to remove account directory escaping accounts root for "${record.id}".`
      )
    }
    return { dir, exists: true }
  }

  const ensureAccountDir = async (record: ProviderAccountRecord): Promise<string> => {
    const dir = resolveAccountDir(record)
    await mkdir(dir, { recursive: true })
    if (record.provider === 'gemini' && record.connectionMethod === 'gemini_oauth') {
      await mkdir(join(dir, '.gemini'), { recursive: true })
    }
    return dir
  }

  const createAccountInStore = async (
    store: AccountsStoreData,
    input: CreateAccountInput
  ): Promise<ProviderAccountRecord> => {
    if (!isMethodSupportedForProvider(input.provider, input.connectionMethod)) {
      throw new Error(
        `Connection method "${input.connectionMethod}" is not valid for provider "${input.provider}".`
      )
    }

    if (
      input.connectionMethod === 'agy_keyring' &&
      store.accounts.some((acc) => acc.connectionMethod === 'agy_keyring')
    ) {
      throw new Error(
        'Only one Antigravity Keyring account can exist because agy stores a single global OS keyring credential.'
      )
    }

    const existingLabels = store.accounts
      .filter((acc) => acc.provider === input.provider)
      .map((acc) => acc.label)
    const labelCheck = validateAccountLabel(input.label, existingLabels)
    if (!labelCheck.ok) throw new Error(labelCheck.error)

    const id = uuid()
    const ts = now()
    const isolatedRel = ['accounts', input.provider, id].join(sep)
    const trimmedKey = input.apiKey?.trim() ?? ''

    if (input.connectionMethod === 'api_key' && trimmedKey) {
      await deps.vault.setSecret(id, trimmedKey)
    }

    const hasCred = input.connectionMethod === 'api_key' ? trimmedKey.length > 0 : false
    const record: ProviderAccountRecord = {
      id,
      provider: input.provider,
      label: labelCheck.value,
      connectionMethod: input.connectionMethod,
      billingKind: billingKindFor(input.connectionMethod),
      status: input.status ?? (hasCred ? 'signed_in' : 'not_signed_in'),
      ...(input.email ? { email: input.email } : {}),
      ...(input.org ? { org: input.org } : {}),
      ...(input.subscriptionType ? { subscriptionType: input.subscriptionType } : {}),
      maxConcurrency:
        input.connectionMethod === 'agy_keyring'
          ? 1
          : input.maxConcurrency ?? defaultConcurrencyFor(input.connectionMethod),
      isolatedDir: isolatedRel,
      hasCredential: hasCred,
      ...(input.connectionMethod === 'api_key' && trimmedKey
        ? { credentialRef: id, keyHint: maskKey(trimmedKey) }
        : {}),
      createdAt: ts,
      updatedAt: ts
    }

    await ensureAccountDir(record)
    store.accounts.push(record)

    if (input.setAsDefault || !store.defaultAccountByProvider[input.provider]) {
      store.defaultAccountByProvider[input.provider] = record.id
    }
    return record
  }

  return {
    userDataDir: deps.userDataDir,
    vault: deps.vault,
    resolveAccountDir,

    async listAccounts(provider?: ProviderId): Promise<PublicAccountView[]> {
      const store = await enqueue(() => readStore())
      const filtered = provider
        ? store.accounts.filter((acc) => acc.provider === provider)
        : store.accounts
      return filtered.map((acc) =>
        toPublicAccount(acc, store.defaultAccountByProvider[acc.provider] ?? null)
      )
    },

    async listRecords(provider?: ProviderId): Promise<ProviderAccountRecord[]> {
      const store = await enqueue(() => readStore())
      return provider ? store.accounts.filter((acc) => acc.provider === provider) : store.accounts
    },

    async getAccount(id: string): Promise<ProviderAccountRecord | null> {
      const store = await enqueue(() => readStore())
      return store.accounts.find((acc) => acc.id === id) ?? null
    },

    async getPublicAccount(id: string): Promise<PublicAccountView | null> {
      const store = await enqueue(() => readStore())
      const match = store.accounts.find((acc) => acc.id === id)
      if (!match) return null
      return toPublicAccount(match, store.defaultAccountByProvider[match.provider] ?? null)
    },

    async getDefaultAccount(provider: ProviderId): Promise<ProviderAccountRecord | null> {
      const store = await enqueue(() => readStore())
      return resolveDefaultAccount(store, provider)
    },

    async resolveAccountForExecution(
      provider: ProviderId,
      accountId?: string | null
    ): Promise<ProviderAccountRecord | null> {
      const store = await enqueue(() => readStore())
      if (accountId) {
        return store.accounts.find((acc) => acc.id === accountId && acc.provider === provider) ?? null
      }
      return resolveDefaultAccount(store, provider)
    },

    createAccount(input: CreateAccountInput): Promise<ProviderAccountRecord> {
      return enqueue(async () => {
        const store = await readStore()
        const record = await createAccountInStore(store, input)
        await writeStore(store)
        deps.onDefaultAccountChange?.(
          input.provider,
          store.defaultAccountByProvider[input.provider] ?? null
        )
        return record
      })
    },

    updateAccount(id: string, patch: UpdateAccountPatch): Promise<ProviderAccountRecord> {
      return enqueue(async () => {
        const store = await readStore()
        const idx = store.accounts.findIndex((acc) => acc.id === id)
        if (idx === -1) throw new Error(`Account "${id}" was not found.`)
        const current = store.accounts[idx]!

        let nextLabel = current.label
        if (typeof patch.label === 'string') {
          const siblingLabels = store.accounts
            .filter((acc) => acc.provider === current.provider && acc.id !== id)
            .map((acc) => acc.label)
          const check = validateAccountLabel(patch.label, siblingLabels)
          if (!check.ok) throw new Error(check.error)
          nextLabel = check.value
        }

        const nextMaxConcurrency =
          current.connectionMethod === 'agy_keyring'
            ? 1
            : typeof patch.maxConcurrency === 'number'
              ? Math.max(1, Math.min(10, Math.round(patch.maxConcurrency)))
              : current.maxConcurrency

        const updated: ProviderAccountRecord = {
          ...current,
          ...(patch.status ? { status: patch.status } : {}),
          ...(typeof patch.hasCredential === 'boolean'
            ? { hasCredential: patch.hasCredential }
            : {}),
          ...(typeof patch.lastUsedAt === 'number' ? { lastUsedAt: patch.lastUsedAt } : {}),
          label: nextLabel,
          maxConcurrency: nextMaxConcurrency,
          updatedAt: now()
        }
        const clearableFields = [
          'email',
          'org',
          'subscriptionType',
          'credentialRef',
          'keyHint',
          'lastError',
          'rateLimit',
          'installState',
          'binaryVersion',
          'authReadiness',
          'lastCheckedAt',
          'lastProbeError',
          'lastProbeTimedOut'
        ] as const
        for (const field of clearableFields) {
          if (field in patch) {
            const val = patch[field]
            if (val === undefined) {
              delete updated[field]
            } else {
              ;(updated as unknown as Record<string, unknown>)[field] = val
            }
          }
        }

        store.accounts[idx] = updated
        await writeStore(store)
        return updated
      })
    },

    setApiKeySecret(id: string, secret: string): Promise<ProviderAccountRecord> {
      return enqueue(async () => {
        const store = await readStore()
        const idx = store.accounts.findIndex((acc) => acc.id === id)
        if (idx === -1) throw new Error(`Account "${id}" was not found.`)
        const current = store.accounts[idx]!
        if (current.connectionMethod !== 'api_key') {
          throw new Error(`Account "${current.label}" is not an API key account.`)
        }
        const trimmed = secret.trim()
        if (!trimmed) throw new Error('API key cannot be empty.')
        await deps.vault.setSecret(id, trimmed)
        const updated: ProviderAccountRecord = {
          ...current,
          credentialRef: id,
          keyHint: maskKey(trimmed),
          hasCredential: true,
          status: 'signed_in',
          authReadiness: 'authenticated',
          updatedAt: now()
        }
        delete updated.lastError
        delete updated.lastProbeError
        store.accounts[idx] = updated
        await writeStore(store)
        return updated
      })
    },

    async deleteApiKeySecret(id: string): Promise<void> {
      await deps.vault.deleteSecret(id)
    },

    async getAccountSecret(id: string): Promise<string | null> {
      const acc = await this.getAccount(id)
      if (!acc || acc.connectionMethod !== 'api_key' || !acc.credentialRef) return null
      return deps.vault.getSecret(acc.credentialRef)
    },

    setDefaultAccount(provider: ProviderId, accountId: string): Promise<void> {
      return enqueue(async () => {
        const store = await readStore()
        const target = store.accounts.find(
          (acc) => acc.id === accountId && acc.provider === provider
        )
        if (!target) {
          throw new Error(`Account "${accountId}" does not belong to provider "${provider}".`)
        }
        store.defaultAccountByProvider[provider] = accountId
        await writeStore(store)
        deps.onDefaultAccountChange?.(provider, accountId)
      })
    },

    removeAccount(id: string, options?: { keepDir?: boolean }): Promise<boolean> {
      return enqueue(async () => {
        const store = await readStore()
        const target = store.accounts.find((acc) => acc.id === id)
        if (!target) return false

        // Validate canonical path and symlink/junction safety before mutating store or disk.
        const removalTarget = options?.keepDir
          ? null
          : await assertSafeRemovableAccountDir(target)

        // Persist updated accounts.json BEFORE removing vault secrets or isolated directory.
        store.accounts = store.accounts.filter((acc) => acc.id !== id)
        if (store.defaultAccountByProvider[target.provider] === id) {
          const replacement = store.accounts.find((acc) => acc.provider === target.provider)
          if (replacement) {
            store.defaultAccountByProvider[target.provider] = replacement.id
          } else {
            delete store.defaultAccountByProvider[target.provider]
          }
        }
        await writeStore(store)
        deps.onDefaultAccountChange?.(
          target.provider,
          store.defaultAccountByProvider[target.provider] ?? null
        )

        const secretRef = target.credentialRef ?? id
        await deps.vault.deleteSecret(secretRef)
        if (secretRef !== id) {
          await deps.vault.deleteSecret(id)
        }

        if (removalTarget?.exists) {
          await rm(removalTarget.dir, { recursive: true, force: true })
        }

        return true
      })
    },

    async buildAccountChildEnv(
      record: ProviderAccountRecord,
      baseEnv: Record<string, string | undefined> = process.env,
      explicitSecret?: string | null
    ): Promise<Record<string, string | undefined>> {
      const dir = await ensureAccountDir(record)
      let secret = explicitSecret ?? null
      if (secret === null && record.connectionMethod === 'api_key' && record.credentialRef) {
        secret = await deps.vault.getSecret(record.credentialRef)
      }
      return buildIsolatedEnvForRecord(record, dir, baseEnv, secret, isFile)
    },

    migrateLegacyAuthOnce(): Promise<MigrationResult> {
      return enqueue(async () => {
        const store = await readStore()
        if (store.legacyMigrated) return { migrated: false, importedCount: 0 }

        let importedCount = 0
        let storeModified = false
        const rawLegacy = await readJsonFile(legacyAuthPath)
        const legacyCodexKey =
          isObject(rawLegacy) && typeof rawLegacy['codexApiKey'] === 'string'
            ? rawLegacy['codexApiKey'].trim()
            : ''
        const legacyGeminiKey =
          isObject(rawLegacy) && typeof rawLegacy['geminiApiKey'] === 'string'
            ? rawLegacy['geminiApiKey'].trim()
            : ''

        if ((legacyCodexKey || legacyGeminiKey) && !deps.vault.isAvailable()) {
          return {
            migrated: false,
            importedCount: 0,
            warning:
              'OS credential encryption is unavailable; legacy API keys remain in provider-auth.json until encryption is available.'
          }
        }

        const findMigratedApiKeyAccount = async (
          provider: ProviderId,
          defaultLabel: string,
          rawKey: string
        ): Promise<ProviderAccountRecord | undefined> => {
          for (const acc of store.accounts) {
            if (acc.provider !== provider || acc.connectionMethod !== 'api_key') continue
            if (acc.credentialRef) {
              const existing = await deps.vault.getSecret(acc.credentialRef).catch(() => null)
              if (existing === rawKey) return acc
            }
            if (acc.label === defaultLabel) return acc
          }
          return undefined
        }

        // Import Codex OAuth snapshot from ~/.codex/auth.json non-destructively ONLY when it holds
        // real OAuth tokens (skip when ~/.codex/auth.json only holds a plaintext OPENAI_API_KEY).
        const legacyCodexDir = join(deps.homeDir, '.codex')
        const legacyCodexAuthPath = join(legacyCodexDir, 'auth.json')
        if (await fileExists(legacyCodexAuthPath)) {
          const rawCodexAuth = await readJsonFile(legacyCodexAuthPath)
          const tokens =
            isObject(rawCodexAuth) && isObject(rawCodexAuth['tokens'])
              ? rawCodexAuth['tokens']
              : null
          const hasOauthToken =
            tokens !== null &&
            ((typeof tokens['access_token'] === 'string' && tokens['access_token'].trim() !== '') ||
              (typeof tokens['refresh_token'] === 'string' &&
                tokens['refresh_token'].trim() !== '') ||
              (typeof tokens['id_token'] === 'string' && tokens['id_token'].trim() !== ''))
          if (hasOauthToken) {
            const email = extractCodexEmailFromAuthJson(rawCodexAuth)
            const existingCodexOauth = store.accounts.find(
              (acc) =>
                acc.provider === 'codex' &&
                acc.connectionMethod === 'codex_oauth' &&
                (acc.label === 'Codex Default' || (email !== undefined && acc.email === email))
            )
            if (existingCodexOauth) {
              const targetDir = await ensureAccountDir(existingCodexOauth)
              if (!(await fileExists(join(targetDir, 'auth.json')))) {
                await copyIfPresent(legacyCodexAuthPath, join(targetDir, 'auth.json'))
              }
              if (!(await fileExists(join(targetDir, 'models_cache.json')))) {
                await copyIfPresent(
                  join(legacyCodexDir, 'models_cache.json'),
                  join(targetDir, 'models_cache.json')
                )
              }
              if (!existingCodexOauth.hasCredential) {
                existingCodexOauth.hasCredential = true
                storeModified = true
              }
            } else {
              const rec = await createAccountInStore(store, {
                provider: 'codex',
                label: 'Codex Default',
                connectionMethod: 'codex_oauth',
                status: 'signed_in',
                ...(email ? { email } : {}),
                setAsDefault: true
              })
              const targetDir = resolveAccountDir(rec)
              await copyIfPresent(legacyCodexAuthPath, join(targetDir, 'auth.json'))
              await copyIfPresent(
                join(legacyCodexDir, 'models_cache.json'),
                join(targetDir, 'models_cache.json')
              )
              rec.hasCredential = true
              importedCount += 1
              storeModified = true
            }
          }
        }

        if (legacyCodexKey) {
          const existing = await findMigratedApiKeyAccount('codex', 'Codex API Key', legacyCodexKey)
          if (existing) {
            const ref = existing.credentialRef ?? existing.id
            const storedSecret = await deps.vault.getSecret(ref).catch(() => null)
            if (storedSecret !== legacyCodexKey) {
              await deps.vault.setSecret(ref, legacyCodexKey)
            }
            existing.credentialRef = ref
            existing.keyHint = maskKey(legacyCodexKey)
            existing.hasCredential = true
            existing.status = 'signed_in'
            storeModified = true
          } else {
            await createAccountInStore(store, {
              provider: 'codex',
              label: 'Codex API Key',
              connectionMethod: 'api_key',
              apiKey: legacyCodexKey,
              status: 'signed_in',
              setAsDefault: !store.defaultAccountByProvider.codex
            })
            importedCount += 1
            storeModified = true
          }
        }

        // Import Gemini CLI OAuth snapshot from ~/.gemini/oauth_creds.json non-destructively.
        const legacyGeminiDir = join(deps.homeDir, '.gemini')
        if (await fileExists(join(legacyGeminiDir, 'oauth_creds.json'))) {
          const email = await readGeminiLegacyEmail(legacyGeminiDir)
          const existingGeminiOauth = store.accounts.find(
            (acc) =>
              acc.provider === 'gemini' &&
              acc.connectionMethod === 'gemini_oauth' &&
              (acc.label === 'Gemini Workspace' || (email !== undefined && acc.email === email))
          )
          if (existingGeminiOauth) {
            const targetGeminiDir = join(await ensureAccountDir(existingGeminiOauth), '.gemini')
            await mkdir(targetGeminiDir, { recursive: true })
            if (!(await fileExists(join(targetGeminiDir, 'oauth_creds.json')))) {
              await copyIfPresent(
                join(legacyGeminiDir, 'oauth_creds.json'),
                join(targetGeminiDir, 'oauth_creds.json')
              )
            }
            if (!(await fileExists(join(targetGeminiDir, 'google_accounts.json')))) {
              await copyIfPresent(
                join(legacyGeminiDir, 'google_accounts.json'),
                join(targetGeminiDir, 'google_accounts.json')
              )
            }
            if (!(await fileExists(join(targetGeminiDir, 'settings.json')))) {
              await copyIfPresent(
                join(legacyGeminiDir, 'settings.json'),
                join(targetGeminiDir, 'settings.json')
              )
            }
            if (!existingGeminiOauth.hasCredential) {
              existingGeminiOauth.hasCredential = true
              storeModified = true
            }
          } else {
            const rec = await createAccountInStore(store, {
              provider: 'gemini',
              label: 'Gemini Workspace',
              connectionMethod: 'gemini_oauth',
              status: 'signed_in',
              ...(email ? { email } : {}),
              setAsDefault: true
            })
            const targetGeminiDir = join(resolveAccountDir(rec), '.gemini')
            await mkdir(targetGeminiDir, { recursive: true })
            await copyIfPresent(
              join(legacyGeminiDir, 'oauth_creds.json'),
              join(targetGeminiDir, 'oauth_creds.json')
            )
            await copyIfPresent(
              join(legacyGeminiDir, 'google_accounts.json'),
              join(targetGeminiDir, 'google_accounts.json')
            )
            await copyIfPresent(
              join(legacyGeminiDir, 'settings.json'),
              join(targetGeminiDir, 'settings.json')
            )
            rec.hasCredential = true
            importedCount += 1
            storeModified = true
          }
        }

        if (legacyGeminiKey) {
          const existing = await findMigratedApiKeyAccount(
            'gemini',
            'Gemini API Key',
            legacyGeminiKey
          )
          if (existing) {
            const ref = existing.credentialRef ?? existing.id
            const storedSecret = await deps.vault.getSecret(ref).catch(() => null)
            if (storedSecret !== legacyGeminiKey) {
              await deps.vault.setSecret(ref, legacyGeminiKey)
            }
            existing.credentialRef = ref
            existing.keyHint = maskKey(legacyGeminiKey)
            existing.hasCredential = true
            existing.status = 'signed_in'
            storeModified = true
          } else {
            await createAccountInStore(store, {
              provider: 'gemini',
              label: 'Gemini API Key',
              connectionMethod: 'api_key',
              apiKey: legacyGeminiKey,
              status: 'signed_in',
              setAsDefault: !store.defaultAccountByProvider.gemini
            })
            importedCount += 1
            storeModified = true
          }
        }

        // Persist accounts.json BEFORE scrubbing plaintext keys from legacy provider-auth.json
        // so a crash between phases never loses keys.
        if (storeModified) {
          await writeStore(store)
        }

        // Strip plaintext keys from legacy provider-auth.json after accounts.json + vault writes succeeded.
        if (legacyCodexKey || legacyGeminiKey) {
          await writeJson(legacyAuthPath, {
            codexApiKey: null,
            geminiApiKey: null,
            migratedToVault: true
          })
        } else {
          try {
            const rawText = await readFile(legacyAuthPath, 'utf8')
            if (rawText.trim()) {
              const alreadyScrubbed =
                isObject(rawLegacy) &&
                rawLegacy['codexApiKey'] === null &&
                rawLegacy['geminiApiKey'] === null &&
                rawLegacy['migratedToVault'] === true
              if (!alreadyScrubbed) {
                await writeJson(legacyAuthPath, {
                  codexApiKey: null,
                  geminiApiKey: null,
                  migratedToVault: true
                })
              }
            }
          } catch {
            // File did not exist; nothing to scrub.
          }
        }

        store.legacyMigrated = true
        await writeStore(store)
        deps.onDefaultAccountChange?.('claude', store.defaultAccountByProvider.claude ?? null)
        return { migrated: true, importedCount }
      })
    }
  }
}

let cachedDefaultRegistry: Promise<AccountRegistry> | null = null

export function defaultAccountRegistry(): Promise<AccountRegistry> {
  if (!cachedDefaultRegistry) {
    cachedDefaultRegistry = (async () => {
      const electron = await import('electron')
      const userDataDir = electron.app.getPath('userData')
      const crypto = await defaultVaultCrypto()
      const vault = createCredentialVault(join(userDataDir, 'credentials.vault.json'), crypto)
      return createAccountRegistry({
        userDataDir,
        homeDir: homedir(),
        vault,
        onDefaultAccountChange: (provider, accountId) => {
          if (provider === 'claude') {
            void import('./usage.ts')
              .then((m) => m.setDefaultClaudeAccountId(accountId))
              .catch(() => {})
          }
        }
      })
    })().catch((err) => {
      cachedDefaultRegistry = null
      throw err
    })
  }
  return cachedDefaultRegistry
}
