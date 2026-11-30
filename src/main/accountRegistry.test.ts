import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAccountRegistry } from './accountRegistry.ts'
import { createCredentialVault, type VaultCrypto } from './credentialVault.ts'
import { writeJsonFile } from './jsonFile.ts'

function fakeCrypto(available = true): VaultCrypto {
  return {
    isAvailable: () => available,
    async encryptString(plainText: string): Promise<string> {
      return Buffer.from(`enc:${plainText}`, 'utf8').toString('base64')
    },
    async decryptString(cipher: string): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
      const text = Buffer.from(cipher, 'base64').toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('bad cipher')
      return { plainText: text.slice(4), shouldReEncrypt: false }
    }
  }
}

test('createAccountRegistry isolates child env, scrubs provider/cloud overrides, and exports dual Codex keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-acc-env-'))
  try {
    const userDataDir = join(root, 'userData')
    const homeDir = join(root, 'home')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    const vault = createCredentialVault(join(userDataDir, 'credentials.vault.json'), fakeCrypto(true))
    const registry = createAccountRegistry({ userDataDir, homeDir, vault, isFile: () => true })

    const codexOauth = await registry.createAccount({
      provider: 'codex',
      label: 'Codex Sub 1',
      connectionMethod: 'codex_oauth',
      status: 'signed_in'
    })
    const codexApi = await registry.createAccount({
      provider: 'codex',
      label: 'Codex API',
      connectionMethod: 'api_key',
      apiKey: 'sk-codex-secret-9999'
    })
    assert.equal(codexApi.keyHint, 'sk-c...9999')

    const claudeOauth = await registry.createAccount({
      provider: 'claude',
      label: 'Claude Work',
      connectionMethod: 'claude_oauth',
      status: 'signed_in'
    })
    const geminiOauth = await registry.createAccount({
      provider: 'gemini',
      label: 'Gemini Workspace',
      connectionMethod: 'gemini_oauth',
      status: 'signed_in'
    })

    const noisyEnv: Record<string, string | undefined> = {
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'ambient-claude',
      ANTHROPIC_BASE_URL: 'https://proxy.example.test/anthropic',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CODE_USE_FOUNDRY: '1',
      OPENAI_API_KEY: 'ambient-openai',
      OPENAI_BASE_URL: 'https://proxy.example.test/openai',
      CODEX_API_KEY: 'ambient-codex',
      GEMINI_API_KEY: 'ambient-gemini',
      CLAUDE_CONFIG_DIR: '/ambient/claude',
      CODEX_HOME: '/ambient/codex',
      GEMINI_CLI_HOME: '/ambient/gemini'
    }

    const codexSubEnv = await registry.buildAccountChildEnv(codexOauth, noisyEnv)
    assert.equal(codexSubEnv['OPENAI_API_KEY'], undefined)
    assert.equal(codexSubEnv['CODEX_API_KEY'], undefined)
    assert.equal(codexSubEnv['OPENAI_BASE_URL'], undefined)
    assert.equal(codexSubEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(codexSubEnv['ANTHROPIC_BASE_URL'], undefined)
    assert.equal(codexSubEnv['CLAUDE_CODE_USE_BEDROCK'], undefined)
    assert.equal(codexSubEnv['CLAUDE_CODE_USE_VERTEX'], undefined)
    assert.equal(codexSubEnv['CLAUDE_CODE_USE_FOUNDRY'], undefined)
    assert.equal(codexSubEnv['GEMINI_API_KEY'], undefined)
    assert.equal(codexSubEnv['CLAUDE_CONFIG_DIR'], undefined)
    assert.equal(codexSubEnv['CODEX_HOME'], registry.resolveAccountDir(codexOauth))

    const codexApiEnv = await registry.buildAccountChildEnv(codexApi, noisyEnv)
    assert.equal(codexApiEnv['OPENAI_API_KEY'], 'sk-codex-secret-9999')
    assert.equal(codexApiEnv['CODEX_API_KEY'], 'sk-codex-secret-9999')
    assert.equal(codexApiEnv['OPENAI_BASE_URL'], undefined)
    assert.equal(codexApiEnv['CODEX_HOME'], registry.resolveAccountDir(codexApi))

    const claudeSubEnv = await registry.buildAccountChildEnv(claudeOauth, noisyEnv)
    assert.equal(claudeSubEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(claudeSubEnv['ANTHROPIC_BASE_URL'], undefined)
    assert.equal(claudeSubEnv['CLAUDE_CODE_USE_BEDROCK'], undefined)
    assert.equal(claudeSubEnv['CLAUDE_CODE_USE_VERTEX'], undefined)
    assert.equal(claudeSubEnv['CLAUDE_CODE_USE_FOUNDRY'], undefined)
    assert.equal(claudeSubEnv['CLAUDE_CONFIG_DIR'], registry.resolveAccountDir(claudeOauth))

    const geminiSubEnv = await registry.buildAccountChildEnv(geminiOauth, noisyEnv)
    assert.equal(geminiSubEnv['GEMINI_API_KEY'], undefined)
    assert.equal(geminiSubEnv['GEMINI_CLI_HOME'], registry.resolveAccountDir(geminiOauth))
    assert.equal((await stat(join(registry.resolveAccountDir(geminiOauth), '.gemini'))).isDirectory(), true)

    // Reject duplicate agy_keyring slot
    await registry.createAccount({
      provider: 'gemini',
      label: 'Antigravity Primary',
      connectionMethod: 'agy_keyring'
    })
    await assert.rejects(
      () =>
        registry.createAccount({
          provider: 'gemini',
          label: 'Antigravity Second',
          connectionMethod: 'agy_keyring'
        }),
      /single global OS keyring/i
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('createAccountRegistry synthetic lifecycle: create, rename, remove preserves sibling dirs and refuses symlink/traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-acc-safe-rm-'))
  try {
    const userDataDir = join(root, 'userData')
    const homeDir = join(root, 'home')
    const outsideVictim = join(root, 'victim-dir')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(outsideVictim, { recursive: true })
    await writeFile(join(outsideVictim, 'keep.txt'), 'do-not-delete', 'utf8')

    const vault = createCredentialVault(join(userDataDir, 'credentials.vault.json'), fakeCrypto(true))
    const registry = createAccountRegistry({ userDataDir, homeDir, vault })

    const acc1 = await registry.createAccount({
      provider: 'claude',
      label: 'Primary Claude',
      connectionMethod: 'claude_oauth',
      status: 'signed_in'
    })
    const acc2 = await registry.createAccount({
      provider: 'claude',
      label: 'Secondary Claude',
      connectionMethod: 'api_key',
      apiKey: 'sk-ant-secondary-7788'
    })
    assert.equal(acc2.keyHint, 'sk-a...7788')

    // Rename acc1 and verify duplicate label fails
    const renamed = await registry.updateAccount(acc1.id, { label: 'Primary Renamed' })
    assert.equal(renamed.label, 'Primary Renamed')
    await assert.rejects(
      () => registry.updateAccount(acc1.id, { label: 'Secondary Claude' }),
      /already exists/i
    )

    // Place marker files in both isolated dirs
    const dir1 = registry.resolveAccountDir(acc1)
    const dir2 = registry.resolveAccountDir(acc2)
    await writeFile(join(dir1, 'session.json'), '{}', 'utf8')
    await writeFile(join(dir2, 'keep-sibling.txt'), 'intact', 'utf8')

    // Remove acc1 -> only acc1 dir deleted; acc2 dir & vault secret remain intact
    const removed = await registry.removeAccount(acc1.id)
    assert.equal(removed, true)
    await assert.rejects(() => stat(dir1), { code: 'ENOENT' })
    assert.equal(await readFile(join(dir2, 'keep-sibling.txt'), 'utf8'), 'intact')
    assert.equal(await registry.getAccountSecret(acc2.id), 'sk-ant-secondary-7788')

    // Tampered isolatedDir (pointing to parent 'accounts' or sibling) must be refused by resolveAccountDir & removeAccount
    assert.throws(
      () =>
        registry.resolveAccountDir({
          ...acc2,
          isolatedDir: 'accounts'
        }),
      /Invalid isolated directory/i
    )
    assert.throws(
      () =>
        registry.resolveAccountDir({
          ...acc2,
          isolatedDir: `accounts/claude/${acc1.id}`
        }),
      /Invalid isolated directory/i
    )

    const accountsPath = join(userDataDir, 'accounts.json')
    const rawStore = JSON.parse(await readFile(accountsPath, 'utf8'))
    rawStore.accounts[0].isolatedDir = 'accounts'
    await writeJsonFile(accountsPath, rawStore)
    await assert.rejects(() => registry.removeAccount(acc2.id), /Invalid isolated directory/i)
    assert.equal(await readFile(join(dir2, 'keep-sibling.txt'), 'utf8'), 'intact')

    // Restore valid isolatedDir and replace dir2 with a symlink/junction pointing to outsideVictim
    rawStore.accounts[0].isolatedDir = acc2.isolatedDir
    await writeJsonFile(accountsPath, rawStore)
    await rm(dir2, { recursive: true, force: true })
    await symlink(outsideVictim, dir2, process.platform === 'win32' ? 'junction' : 'dir')

    await assert.rejects(() => registry.removeAccount(acc2.id), /symlinked|escaping/i)
    assert.equal(await readFile(join(outsideVictim, 'keep.txt'), 'utf8'), 'do-not-delete')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('migrateLegacyAuthOnce encrypts API keys into vault, writes accounts.json before scrubbing, and is crash-idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-acc-mig-'))
  try {
    const userDataDir = join(root, 'userData')
    const homeDir = join(root, 'home')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(join(homeDir, '.codex'), { recursive: true })
    await mkdir(join(homeDir, '.gemini'), { recursive: true })

    await writeFile(
      join(userDataDir, 'provider-auth.json'),
      JSON.stringify({ codexApiKey: 'sk-old-codex-1111', geminiApiKey: 'AIza-old-gem-2222' })
    )
    const jwtPayload = Buffer.from(JSON.stringify({ email: 'codex@example.com' })).toString('base64url')
    await writeFile(
      join(homeDir, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { id_token: `hdr.${jwtPayload}.sig` } })
    )
    await writeFile(
      join(homeDir, '.gemini', 'oauth_creds.json'),
      JSON.stringify({ refresh_token: '1//abc' })
    )
    await writeFile(
      join(homeDir, '.gemini', 'google_accounts.json'),
      JSON.stringify({ active: 'gem@example.com' })
    )

    // 1. Unavailable encryption must refuse migration and preserve legacy plaintext keys
    const lockedVault = createCredentialVault(
      join(userDataDir, 'credentials.vault.json'),
      fakeCrypto(false)
    )
    const lockedRegistry = createAccountRegistry({
      userDataDir,
      homeDir,
      vault: lockedVault,
      isFile: () => true
    })
    const lockedMig = await lockedRegistry.migrateLegacyAuthOnce()
    assert.equal(lockedMig.migrated, false)
    assert.match(lockedMig.warning ?? '', /encryption is unavailable/i)
    const stillPlain = JSON.parse(await readFile(join(userDataDir, 'provider-auth.json'), 'utf8'))
    assert.equal(stillPlain.codexApiKey, 'sk-old-codex-1111')

    // 2. Simulate crash right when scrubbing provider-auth.json (after accounts.json is written!)
    const vault = createCredentialVault(join(userDataDir, 'credentials.vault.json'), fakeCrypto(true))
    const writeOrder: string[] = []
    let failScrub = true
    const crashingRegistry = createAccountRegistry({
      userDataDir,
      homeDir,
      vault,
      isFile: () => true,
      writeJsonFileFn: async (target, data) => {
        writeOrder.push(target)
        if (failScrub && target.endsWith('provider-auth.json')) {
          throw new Error('simulated crash before scrub')
        }
        await writeJsonFile(target, data)
      }
    })

    await assert.rejects(() => crashingRegistry.migrateLegacyAuthOnce(), /simulated crash before scrub/)
    assert.equal(writeOrder[0]?.endsWith('accounts.json'), true)
    assert.equal(writeOrder[1]?.endsWith('provider-auth.json'), true)

    // Accounts are already persisted in accounts.json, legacyMigrated is still false, and keys are still in vault & provider-auth.json
    const midStore = JSON.parse(await readFile(join(userDataDir, 'accounts.json'), 'utf8'))
    assert.equal(midStore.accounts.length, 4)
    assert.equal(midStore.legacyMigrated, false)

    // 3. Re-run migration after crash -> must NOT create duplicates and must scrub provider-auth.json cleanly
    failScrub = false
    const recoveredRegistry = createAccountRegistry({ userDataDir, homeDir, vault, isFile: () => true })
    const secondRun = await recoveredRegistry.migrateLegacyAuthOnce()
    assert.equal(secondRun.migrated, true)
    assert.equal(secondRun.importedCount, 0)

    // Idempotent third run
    const thirdRun = await recoveredRegistry.migrateLegacyAuthOnce()
    assert.equal(thirdRun.migrated, false)
    assert.equal(thirdRun.importedCount, 0)

    // Legacy plaintext stripped from provider-auth.json
    const cleaned = JSON.parse(await readFile(join(userDataDir, 'provider-auth.json'), 'utf8'))
    assert.equal(cleaned.codexApiKey, null)
    assert.equal(cleaned.geminiApiKey, null)

    // Vault file does not contain plaintext
    const vaultRaw = await readFile(join(userDataDir, 'credentials.vault.json'), 'utf8')
    assert.equal(vaultRaw.includes('sk-old-codex-1111'), false)
    assert.equal(vaultRaw.includes('AIza-old-gem-2222'), false)

    const all = await recoveredRegistry.listRecords()
    assert.equal(all.length, 4)
    const codexSub = all.find((a) => a.provider === 'codex' && a.connectionMethod === 'codex_oauth')
    const codexApi = all.find((a) => a.provider === 'codex' && a.connectionMethod === 'api_key')
    const gemSub = all.find((a) => a.provider === 'gemini' && a.connectionMethod === 'gemini_oauth')
    const gemApi = all.find((a) => a.provider === 'gemini' && a.connectionMethod === 'api_key')
    assert.equal(codexSub?.email, 'codex@example.com')
    assert.equal(gemSub?.email, 'gem@example.com')
    assert.equal(codexApi?.keyHint, 'sk-o...1111')
    assert.equal(gemApi?.keyHint, 'AIza...2222')
    assert.equal(await recoveredRegistry.getAccountSecret(codexApi!.id), 'sk-old-codex-1111')
    assert.equal(await recoveredRegistry.getAccountSecret(gemApi!.id), 'AIza-old-gem-2222')

    // Original home files preserved
    await stat(join(homeDir, '.codex', 'auth.json'))
    await stat(join(homeDir, '.gemini', 'oauth_creds.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('AccountRegistry clears optional fields when updated with undefined and skips API-key-only codex auth.json on migration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-reg-clear-'))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  try {
    await mkdir(userDataDir, { recursive: true })
    await mkdir(join(homeDir, '.codex'), { recursive: true })
    await writeFile(
      join(homeDir, '.codex', 'auth.json'),
      JSON.stringify({ OPENAI_API_KEY: 'sk-plaintext-only-key' })
    )

    const registry = createAccountRegistry({
      userDataDir,
      homeDir,
      vault: createCredentialVault(join(userDataDir, 'credentials.vault.json'), fakeCrypto(true))
    })

    const mig = await registry.migrateLegacyAuthOnce()
    assert.equal(mig.migrated, true)
    assert.equal(mig.importedCount, 0)

    const acc = await registry.createAccount({
      provider: 'codex',
      label: 'Codex API',
      connectionMethod: 'api_key'
    })
    await registry.setApiKeySecret(acc.id, 'sk-test-secret-1234')
    await registry.updateAccount(acc.id, {
      lastError: 'Temporary failure',
      lastProbeError: 'Probe timeout',
      lastProbeTimedOut: true,
      rateLimit: { resetAt: Date.now() + 60_000, message: '429' }
    })

    const cleared = await registry.updateAccount(acc.id, {
      lastError: undefined,
      lastProbeError: undefined,
      lastProbeTimedOut: undefined,
      rateLimit: undefined,
      keyHint: undefined,
      credentialRef: undefined
    })
    assert.equal(cleared.lastError, undefined)
    assert.equal(cleared.lastProbeError, undefined)
    assert.equal(cleared.lastProbeTimedOut, undefined)
    assert.equal(cleared.rateLimit, undefined)
    assert.equal(cleared.keyHint, undefined)
    assert.equal(cleared.credentialRef, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
