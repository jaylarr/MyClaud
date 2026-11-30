import { readFile } from 'node:fs/promises'
import { isObject, serialQueue, writeJsonFile } from './jsonFile.ts'

export interface VaultCrypto {
  isAvailable(): boolean
  backendName?: () => string
  encryptString(plainText: string): Promise<string>
  decryptString(ciphertextBase64: string): Promise<{ plainText: string; shouldReEncrypt: boolean }>
}

export interface CredentialVault {
  isAvailable(): boolean
  setSecret(ref: string, secret: string): Promise<void>
  getSecret(ref: string): Promise<string | null>
  deleteSecret(ref: string): Promise<void>
  hasSecret(ref: string): Promise<boolean>
  listRefs(): Promise<string[]>
}

export class VaultUnavailableError extends Error {
  constructor(message = 'OS credential encryption (safeStorage) is unavailable.') {
    super(message)
    this.name = 'VaultUnavailableError'
  }
}

export class VaultCorruptError extends Error {
  readonly vaultPath: string

  constructor(vaultPath: string, detail: string) {
    super(
      `Credential vault "${vaultPath}" is unreadable or corrupt (${detail}). Existing file was preserved without overwriting.`
    )
    this.name = 'VaultCorruptError'
    this.vaultPath = vaultPath
  }
}

const SECRET_SUBSTRING_PATTERNS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b/g,
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g,
  /\bya29\.[A-Za-z0-9_-]{12,}\b/g,
  /\b1\/\/[A-Za-z0-9_-]{12,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi
]

export function sanitizeVaultError(
  err: unknown,
  operation: 'encrypt' | 'decrypt',
  knownSecrets: readonly (string | undefined)[] = []
): Error {
  if (err instanceof VaultUnavailableError || err instanceof VaultCorruptError) {
    return err
  }
  let msg = err instanceof Error ? err.message : String(err)
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.length >= 4 && msg.includes(secret)) {
      msg = msg.split(secret).join('[REDACTED]')
    }
  }
  for (const pattern of SECRET_SUBSTRING_PATTERNS) {
    pattern.lastIndex = 0
    msg = msg.replace(pattern, (match, group1?: string) =>
      typeof group1 === 'string' && /^bearer\s+/i.test(match) ? `${group1}[REDACTED]` : '[REDACTED]'
    )
  }
  const cleaned = msg.trim()
  return new Error(
    cleaned ? `Credential ${operation}ion failed: ${cleaned}` : `Credential ${operation}ion failed.`
  )
}

interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?: () => string
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  encryptStringAsync?: (plainText: string) => Promise<Buffer>
  decryptStringAsync?: (encrypted: Buffer) => Promise<{ shouldReEncrypt: boolean; result: string }>
}

export function createVaultCryptoFromSafeStorage(
  safeStorageApi: SafeStorageLike,
  platform: NodeJS.Platform = process.platform
): VaultCrypto {
  const isAvailable = (): boolean => {
    if (!safeStorageApi.isEncryptionAvailable()) return false
    if (
      platform === 'linux' &&
      typeof safeStorageApi.getSelectedStorageBackend === 'function' &&
      safeStorageApi.getSelectedStorageBackend() === 'basic_text'
    ) {
      return false
    }
    return true
  }

  return {
    isAvailable,
    backendName: () => safeStorageApi.getSelectedStorageBackend?.() ?? 'unknown',
    async encryptString(plainText: string): Promise<string> {
      if (!isAvailable()) throw new VaultUnavailableError()
      try {
        const buf =
          typeof safeStorageApi.encryptStringAsync === 'function'
            ? await safeStorageApi.encryptStringAsync(plainText)
            : safeStorageApi.encryptString(plainText)
        return Buffer.from(buf).toString('base64')
      } catch (err) {
        throw sanitizeVaultError(err, 'encrypt', [plainText])
      }
    },
    async decryptString(
      ciphertextBase64: string
    ): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
      if (!isAvailable()) throw new VaultUnavailableError()
      try {
        const buf = Buffer.from(ciphertextBase64, 'base64')
        if (typeof safeStorageApi.decryptStringAsync === 'function') {
          const res = await safeStorageApi.decryptStringAsync(buf)
          return { plainText: res.result, shouldReEncrypt: res.shouldReEncrypt }
        }
        return { plainText: safeStorageApi.decryptString(buf), shouldReEncrypt: false }
      } catch (err) {
        throw sanitizeVaultError(err, 'decrypt', [ciphertextBase64])
      }
    }
  }
}

export async function defaultVaultCrypto(): Promise<VaultCrypto> {
  const electron = await import('electron')
  return createVaultCryptoFromSafeStorage(electron.safeStorage as unknown as SafeStorageLike)
}

interface VaultFile {
  version: 1
  entries: Record<string, string>
}

const BOM = String.fromCharCode(0xfeff)

function parseVaultFile(vaultPath: string, text: string): VaultFile {
  const clean = text.startsWith(BOM) ? text.slice(1) : text
  if (!clean.trim()) {
    throw new VaultCorruptError(vaultPath, 'file is empty')
  }
  let raw: unknown
  try {
    raw = JSON.parse(clean) as unknown
  } catch {
    throw new VaultCorruptError(vaultPath, 'invalid JSON')
  }
  if (!isObject(raw)) {
    throw new VaultCorruptError(vaultPath, 'root must be a JSON object')
  }
  if (raw['version'] !== 1) {
    throw new VaultCorruptError(vaultPath, `unsupported vault version "${String(raw['version'])}"`)
  }
  const entriesRaw = raw['entries']
  if (!isObject(entriesRaw)) {
    throw new VaultCorruptError(vaultPath, 'missing or invalid entries map')
  }
  const entries: Record<string, string> = {}
  for (const [key, val] of Object.entries(entriesRaw)) {
    if (typeof val !== 'string' || val.length === 0) {
      throw new VaultCorruptError(vaultPath, `invalid ciphertext entry for "${key}"`)
    }
    entries[key] = val
  }
  return { version: 1, entries }
}

export function createCredentialVault(vaultPath: string, crypto: VaultCrypto): CredentialVault {
  const enqueue = serialQueue()

  const readStore = async (): Promise<VaultFile> => {
    let text: string
    try {
      text = await readFile(vaultPath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT') return { version: 1, entries: {} }
      throw new VaultCorruptError(vaultPath, code ?? 'read failure')
    }
    return parseVaultFile(vaultPath, text)
  }

  const writeStore = (data: VaultFile): Promise<void> => writeJsonFile(vaultPath, data)

  return {
    isAvailable: () => crypto.isAvailable(),

    setSecret(ref: string, secret: string): Promise<void> {
      return enqueue(async () => {
        if (!crypto.isAvailable()) throw new VaultUnavailableError()
        if (!ref.trim()) throw new Error('Secret reference must be non-empty.')
        if (!secret) throw new Error('Secret value must be non-empty.')
        const store = await readStore()
        try {
          store.entries[ref] = await crypto.encryptString(secret)
        } catch (err) {
          throw sanitizeVaultError(err, 'encrypt', [secret])
        }
        await writeStore(store)
      })
    },

    getSecret(ref: string): Promise<string | null> {
      return enqueue(async () => {
        const store = await readStore()
        const cipher = store.entries[ref]
        if (!cipher) return null
        if (!crypto.isAvailable()) throw new VaultUnavailableError()
        let decrypted: { plainText: string; shouldReEncrypt: boolean }
        try {
          decrypted = await crypto.decryptString(cipher)
        } catch (err) {
          throw sanitizeVaultError(err, 'decrypt', [cipher])
        }
        if (decrypted.shouldReEncrypt) {
          try {
            store.entries[ref] = await crypto.encryptString(decrypted.plainText)
          } catch (err) {
            throw sanitizeVaultError(err, 'encrypt', [decrypted.plainText, cipher])
          }
          await writeStore(store)
        }
        return decrypted.plainText
      })
    },

    deleteSecret(ref: string): Promise<void> {
      return enqueue(async () => {
        const store = await readStore()
        if (!(ref in store.entries)) return
        delete store.entries[ref]
        await writeStore(store)
      })
    },

    hasSecret(ref: string): Promise<boolean> {
      return enqueue(async () => {
        const store = await readStore()
        return Boolean(store.entries[ref])
      })
    },

    listRefs(): Promise<string[]> {
      return enqueue(async () => {
        const store = await readStore()
        return Object.keys(store.entries)
      })
    }
  }
}
