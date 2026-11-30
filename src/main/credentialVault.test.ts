import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  VaultCorruptError,
  VaultUnavailableError,
  createCredentialVault,
  createVaultCryptoFromSafeStorage,
  type VaultCrypto
} from './credentialVault.ts'

function fakeCrypto(available = true, shouldReEncrypt = false): VaultCrypto {
  return {
    isAvailable: () => available,
    async encryptString(plainText: string): Promise<string> {
      return Buffer.from(`enc:${plainText}`, 'utf8').toString('base64')
    },
    async decryptString(
      ciphertextBase64: string
    ): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
      const decoded = Buffer.from(ciphertextBase64, 'base64').toString('utf8')
      if (!decoded.startsWith('enc:')) throw new Error('corrupt ciphertext')
      return { plainText: decoded.slice(4), shouldReEncrypt }
    }
  }
}

test('createVaultCryptoFromSafeStorage rejects linux basic_text backend', () => {
  const crypto = createVaultCryptoFromSafeStorage(
    {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'basic_text',
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => b.toString('utf8')
    },
    'linux'
  )
  assert.equal(crypto.isAvailable(), false)
})

test('createCredentialVault encrypts at rest, never stores plaintext, and re-encrypts when requested', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-vault-'))
  try {
    const vaultPath = join(dir, 'vault.json')
    const vault = createCredentialVault(vaultPath, fakeCrypto(true, false))
    await vault.setSecret('acc-1', 'sk-super-secret-value')

    const disk = await readFile(vaultPath, 'utf8')
    assert.equal(disk.includes('sk-super-secret-value'), false)
    assert.equal(await vault.hasSecret('acc-1'), true)
    assert.equal(await vault.getSecret('acc-1'), 'sk-super-secret-value')
    assert.deepEqual(await vault.listRefs(), ['acc-1'])

    let reEncrypted = false
    const reVault = createCredentialVault(vaultPath, {
      ...fakeCrypto(true, true),
      async encryptString(plainText: string): Promise<string> {
        reEncrypted = true
        return Buffer.from(`enc:${plainText}`, 'utf8').toString('base64')
      }
    })
    assert.equal(await reVault.getSecret('acc-1'), 'sk-super-secret-value')
    assert.equal(reEncrypted, true)

    await reVault.deleteSecret('acc-1')
    assert.equal(await reVault.getSecret('acc-1'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createCredentialVault fails closed when OS encryption is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-vault-unavail-'))
  try {
    const vaultPath = join(dir, 'vault.json')
    const seededVault = createCredentialVault(vaultPath, fakeCrypto(true))
    await seededVault.setSecret('acc-1', 'sk-secret-keep-me')

    const lockedVault = createCredentialVault(vaultPath, fakeCrypto(false))
    await assert.rejects(() => lockedVault.setSecret('acc-2', 'sk-secret-new'), VaultUnavailableError)
    await assert.rejects(() => lockedVault.getSecret('acc-1'), VaultUnavailableError)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createCredentialVault preserves corrupt vault files and throws VaultCorruptError without overwriting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-vault-corrupt-'))
  try {
    const vaultPath = join(dir, 'vault.json')
    const corruptContent = '{"version":1,"entries":{"acc-1":"truncated'
    await writeFile(vaultPath, corruptContent, 'utf8')

    const vault = createCredentialVault(vaultPath, fakeCrypto(true))
    await assert.rejects(() => vault.setSecret('acc-2', 'sk-new-secret-1234'), VaultCorruptError)
    await assert.rejects(() => vault.getSecret('acc-1'), VaultCorruptError)
    await assert.rejects(() => vault.listRefs(), VaultCorruptError)

    // Corrupt file must remain preserved intact on disk
    assert.equal(await readFile(vaultPath, 'utf8'), corruptContent)

    // Also reject structurally invalid vault schemas without overwriting
    const wrongSchema = JSON.stringify({ version: 2, entries: {} })
    await writeFile(vaultPath, wrongSchema, 'utf8')
    await assert.rejects(() => vault.setSecret('acc-2', 'sk-new-secret-1234'), VaultCorruptError)
    assert.equal(await readFile(vaultPath, 'utf8'), wrongSchema)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('credentialVault never leaks raw secrets or tokens in encrypt/decrypt error messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-vault-redact-'))
  try {
    const rawSecret = 'sk-proj-verySecretTokenValue987654321'
    const rawJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signatureSecretPart'
    const leakyCrypto = createVaultCryptoFromSafeStorage({
      isEncryptionAvailable: () => true,
      encryptString(plainText: string): Buffer {
        throw new Error(`DPAPI failed for ${plainText} and ${rawJwt}`)
      },
      decryptString(buf: Buffer): string {
        throw new Error(`DPAPI decrypt failed for ${buf.toString('base64')} sk-ant-leaked99999999`)
      }
    })

    await assert.rejects(
      async () => leakyCrypto.encryptString(rawSecret),
      (err: Error) => {
        assert.equal(err.message.includes(rawSecret), false)
        assert.equal(err.message.includes(rawJwt), false)
        assert.match(err.message, /\[REDACTED\]/)
        return true
      }
    )

    const cipherSample = Buffer.from('cipher-payload-xyz').toString('base64')
    await assert.rejects(
      async () => leakyCrypto.decryptString(cipherSample),
      (err: Error) => {
        assert.equal(err.message.includes(cipherSample), false)
        assert.equal(err.message.includes('sk-ant-leaked99999999'), false)
        assert.match(err.message, /\[REDACTED\]/)
        return true
      }
    )

    const vaultPath = join(dir, 'vault.json')
    const directLeakyVault = createCredentialVault(vaultPath, {
      isAvailable: () => true,
      async encryptString(plainText: string): Promise<string> {
        throw new Error(`raw leak ${plainText}`)
      },
      async decryptString(cipher: string): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
        throw new Error(`decrypt leak ${cipher}`)
      }
    })

    await assert.rejects(
      () => directLeakyVault.setSecret('acc-1', rawSecret),
      (err: Error) => {
        assert.equal(err.message.includes(rawSecret), false)
        assert.match(err.message, /\[REDACTED\]/)
        return true
      }
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
