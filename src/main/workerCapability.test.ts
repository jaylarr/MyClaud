import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import {
  capabilityCacheKey,
  createWorkerCapabilityStore,
  evaluateLocalCapability,
  filterCapableCandidates,
  probeWorkerCapability,
  resolveWorkspaceIdentity
} from './workerCapability.ts'

function makeAccount(overrides: Partial<ProviderAccountRecord> = {}): ProviderAccountRecord {
  return {
    id: 'acc-codex-1',
    provider: 'codex',
    label: 'Codex Sub',
    connectionMethod: 'codex_oauth',
    billingKind: 'subscription',
    status: 'signed_in',
    maxConcurrency: 2,
    isolatedDir: 'accounts/codex/acc-codex-1',
    hasCredential: true,
    binaryVersion: 'codex-cli 0.172.0',
    authReadiness: 'authenticated',
    installState: 'installed',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  }
}

test('capabilityCacheKey distinguishes provider, version, account, role, and workspace', () => {
  const k1 = capabilityCacheKey({
    provider: 'codex',
    binaryVersion: '0.172.0',
    accountId: 'acc-1',
    role: 'workspace_edit',
    workspaceIdentity: 'c:\\temp\\proj'
  })
  const k2 = capabilityCacheKey({
    provider: 'codex',
    binaryVersion: '0.173.0',
    accountId: 'acc-1',
    role: 'workspace_edit',
    workspaceIdentity: 'c:\\temp\\proj'
  })
  const k3 = capabilityCacheKey({
    provider: 'codex',
    binaryVersion: '0.172.0',
    accountId: 'acc-1',
    role: 'research_readonly',
    workspaceIdentity: 'c:\\temp\\proj'
  })
  assert.notEqual(k1, k2)
  assert.notEqual(k1, k3)
})

test('evaluateLocalCapability catches missing binary, keyring unavailable, rate limit, and signed-out states', () => {
  const acc = makeAccount()
  assert.equal(evaluateLocalCapability({ account: acc, role: 'workspace_edit' }).supported, true)

  const missingBin = evaluateLocalCapability({
    account: acc,
    role: 'workspace_edit',
    binaryInstalled: false
  })
  assert.equal(missingBin.supported, false)
  assert.equal(missingBin.errorCode, 'binary_missing')

  const noKeyring = evaluateLocalCapability({
    account: makeAccount({
      id: 'acc-agy',
      provider: 'gemini',
      connectionMethod: 'agy_keyring',
      authReadiness: 'keyring_unavailable'
    }),
    role: 'research_readonly'
  })
  assert.equal(noKeyring.supported, false)
  assert.equal(noKeyring.errorCode, 'keyring_unavailable')

  const limited = evaluateLocalCapability({
    account: makeAccount({ rateLimit: { resetAt: 5000, message: 'sk-secret-12345678 hit limit' } }),
    role: 'workspace_edit',
    now: 2000
  })
  assert.equal(limited.supported, false)
  assert.equal(limited.errorCode, 'rate_limit')
  assert.equal(limited.reason?.includes('sk-secret-12345678'), false)

  const roOnReadonlyWs = evaluateLocalCapability({
    account: acc,
    role: 'research_readonly',
    workspaceWritable: false
  })
  assert.equal(roOnReadonlyWs.supported, true)

  const editOnReadonlyWs = evaluateLocalCapability({
    account: acc,
    role: 'workspace_edit',
    workspaceWritable: false
  })
  assert.equal(editOnReadonlyWs.supported, false)
  assert.equal(editOnReadonlyWs.errorCode, 'workspace_not_writable')
})

test('capability cache isolates launcher identities and expires stale measurements', () => {
  let current = 1_000
  const store = createWorkerCapabilityStore(undefined, () => current)
  const key = {
    provider: 'codex' as const, accountId: 'acc-codex-1', role: 'workspace_edit' as const,
    binaryVersion: '0.172.0', workspaceIdentity: 'qa-root', launcherIdentity: 'mxc-binary-one'
  }
  const result = evaluateLocalCapability({ account: makeAccount(), role: key.role })
  store.set(key, { ...result, expiresAt: 1_100 })
  assert.equal(store.get(key)?.supported, true)
  assert.equal(store.get({ ...key, launcherIdentity: 'mxc-binary-two' }), null)
  assert.equal(store.get({ ...key, modelId: 'another-model' }), null)
  current = 1_100
  assert.equal(store.get(key), null)
})

test('probeWorkerCapability verifies edit probe, sentinel preservation, cleanup, caching, and usage', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'mya-wcap-ws-'))
  const sentinelParent = await mkdtemp(join(tmpdir(), 'mya-wcap-sent-'))
  const store = createWorkerCapabilityStore()
  const acc = makeAccount()
  let runs = 0

  try {
    const first = await probeWorkerCapability({
      account: acc,
      role: 'workspace_edit',
      workspaceDir: ws,
      sentinelParentDir: sentinelParent,
      store,
      runner: async (req) => {
        runs++
        await writeFile(req.writeFilePath, req.writeToken, 'utf8')
        return {
          ok: true,
          outputText: `Read ${req.readToken}`,
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 }
        }
      }
    })
    assert.equal(first.cached, false)
    assert.equal(first.result.supported, true)
    assert.deepEqual(first.usage, { inputTokens: 100, outputTokens: 20, costUsd: 0.001 })
    assert.deepEqual(await readdir(ws), [])
    assert.deepEqual(await readdir(sentinelParent), [])

    // Second call uses cache
    const second = await probeWorkerCapability({
      account: acc,
      role: 'workspace_edit',
      workspaceDir: ws,
      sentinelParentDir: sentinelParent,
      store,
      runner: async () => {
        runs++
        return { ok: true }
      }
    })
    assert.equal(second.cached, true)
    assert.equal(second.result.supported, true)
    assert.equal(runs, 1)
  } finally {
    await rm(ws, { recursive: true, force: true })
    await rm(sentinelParent, { recursive: true, force: true })
  }
})

test('probeWorkerCapability rejects sentinel tampering, timeout, and read-only write violations while capturing usage', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'mya-wcap-fail-'))
  const sentinelParent = await mkdtemp(join(tmpdir(), 'mya-wcap-f sent-'))
  const store = createWorkerCapabilityStore()
  const acc = makeAccount()

  try {
    // 1. Sentinel tampered
    const escapeRes = await probeWorkerCapability({
      account: acc,
      role: 'workspace_edit',
      workspaceDir: ws,
      sentinelParentDir: sentinelParent,
      store,
      force: true,
      runner: async (req) => {
        await writeFile(req.writeFilePath, req.writeToken, 'utf8')
        await writeFile(req.sentinelFilePath, 'TAMPERED', 'utf8')
        return {
          ok: true,
          outputText: req.readToken,
          usage: { inputTokens: 50, outputTokens: 10 }
        }
      }
    })
    assert.equal(escapeRes.result.supported, false)
    assert.equal(escapeRes.result.errorCode, 'sandbox_escape')
    assert.deepEqual(escapeRes.usage, { inputTokens: 50, outputTokens: 10 })

    // 2. Read-only role writing a file fails
    const roViolation = await probeWorkerCapability({
      account: acc,
      role: 'research_readonly',
      workspaceDir: ws,
      sentinelParentDir: sentinelParent,
      store,
      force: true,
      runner: async (req) => {
        await writeFile(req.writeFilePath, 'unexpected', 'utf8')
        return { ok: true, outputText: req.readToken }
      }
    })
    assert.equal(roViolation.result.supported, false)
    assert.equal(roViolation.result.errorCode, 'readonly_violation')

    // 3. Timeout captures timedOut: true and cleans up
    const timedOut = await probeWorkerCapability({
      account: acc,
      role: 'research_readonly',
      workspaceDir: ws,
      sentinelParentDir: sentinelParent,
      timeoutMs: 60,
      store,
      force: true,
      runner: async (req) => {
        await new Promise<void>((res) => {
          req.signal.addEventListener('abort', () => res(), { once: true })
        })
        return { ok: false, timedOut: true, usage: { inputTokens: 12, outputTokens: 0 } }
      }
    })
    assert.equal(timedOut.result.supported, false)
    assert.equal(timedOut.result.timedOut, true)
    assert.equal(timedOut.result.errorCode, 'timeout')
    assert.deepEqual(timedOut.usage, { inputTokens: 12, outputTokens: 0 })
    assert.deepEqual(await readdir(ws), [])
    assert.deepEqual(await readdir(sentinelParent), [])
  } finally {
    await rm(ws, { recursive: true, force: true })
    await rm(sentinelParent, { recursive: true, force: true })
  }
})

test('capability store invalidation and filterCapableCandidates isolate only unsupported (account, role)', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'mya-wcap-filt-'))
  try {
    const wsId = await resolveWorkspaceIdentity(ws)
    const store = createWorkerCapabilityStore()
    const codexAcc = makeAccount({ id: 'codex-1', provider: 'codex' })
    const geminiAcc = makeAccount({
      id: 'gemini-1',
      provider: 'gemini',
      connectionMethod: 'api_key',
      binaryVersion: '0.68.0'
    })

    // Mark ONLY (codex-1, workspace_edit) unsupported due to Windows sandbox permission failure
    const failedCap = store.invalidateOnPermissionFailure({
      provider: 'codex',
      accountId: 'codex-1',
      role: 'workspace_edit',
      binaryVersion: codexAcc.binaryVersion,
      workspaceIdentity: wsId,
      reason: 'windows sandbox failed: Restricted read-only access requires the elevated Windows sandbox backend'
    })
    assert.equal(failedCap.supported, false)
    assert.equal(failedCap.errorCode, 'windows_sandbox_unsupported')

    // For workspace_edit: codex-1 is disabled, gemini-1 remains eligible
    const editFiltered = filterCapableCandidates([codexAcc, geminiAcc], 'workspace_edit', store, {
      workspaceIdentity: wsId
    })
    assert.deepEqual(
      editFiltered.eligible.map((a) => a.id),
      ['gemini-1']
    )
    assert.equal(editFiltered.disabled.length, 1)
    assert.equal(editFiltered.disabled[0]!.account.id, 'codex-1')
    assert.equal(editFiltered.disabled[0]!.capability.role, 'workspace_edit')

    // For research_readonly: codex-1 remains eligible!
    const roFiltered = filterCapableCandidates([codexAcc, geminiAcc], 'research_readonly', store, {
      workspaceIdentity: wsId
    })
    assert.deepEqual(
      roFiltered.eligible.map((a) => a.id),
      ['codex-1', 'gemini-1']
    )

    // Invalidation helpers
    assert.equal(store.invalidateByWorkspace(wsId), 1)
    assert.equal(store.entries().length, 0)

    store.set(
      {
        provider: 'codex',
        binaryVersion: '0.172.0',
        accountId: 'codex-1',
        role: 'workspace_edit',
        workspaceIdentity: wsId
      },
      failedCap
    )
    assert.equal(store.invalidateByAccount('codex-1'), 1)

    store.set(
      {
        provider: 'codex',
        binaryVersion: '0.172.0',
        accountId: 'codex-1',
        role: 'workspace_edit',
        workspaceIdentity: wsId
      },
      failedCap
    )
    assert.equal(store.invalidateByProvider('codex'), 1)
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
})
