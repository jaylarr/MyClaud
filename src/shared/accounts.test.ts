import test from 'node:test'
import assert from 'node:assert/strict'
import {
  billingKindFor,
  defaultConcurrencyFor,
  parseAccountRecord,
  parseAccountsStore,
  resolveDefaultAccount,
  toPublicAccount,
  validateAccountLabel,
  type AccountsStoreData,
  type ProviderAccountRecord
} from './accounts.ts'

function sampleRecord(overrides: Partial<ProviderAccountRecord> = {}): ProviderAccountRecord {
  return {
    id: 'acc-1',
    provider: 'codex',
    label: 'Work Codex',
    connectionMethod: 'codex_oauth',
    billingKind: 'subscription',
    status: 'signed_in',
    email: 'dev@example.com',
    maxConcurrency: 2,
    isolatedDir: 'accounts/codex/acc-1',
    hasCredential: true,
    createdAt: 100,
    updatedAt: 200,
    ...overrides
  }
}

test('defaultConcurrencyFor enforces agy_keyring singleton concurrency', () => {
  assert.equal(defaultConcurrencyFor('agy_keyring'), 1)
  assert.equal(defaultConcurrencyFor('codex_oauth'), 2)
  assert.equal(defaultConcurrencyFor('claude_oauth'), 2)
  assert.equal(defaultConcurrencyFor('gemini_oauth'), 2)
  assert.equal(defaultConcurrencyFor('api_key'), 3)
  assert.equal(billingKindFor('api_key'), 'api_key')
  assert.equal(billingKindFor('claude_oauth'), 'subscription')
})

test('validateAccountLabel rejects empty, overlong, and duplicate labels case-insensitively', () => {
  assert.equal(validateAccountLabel('   ').ok, false)
  assert.equal(validateAccountLabel('x'.repeat(49)).ok, false)
  assert.equal(validateAccountLabel('Work Codex', ['work   codex']).ok, false)
  const ok = validateAccountLabel('  Personal   Plus ')
  assert.deepEqual(ok, { ok: true, value: 'Personal Plus' })
})

test('toPublicAccount strips credentialRef and isolatedDir', () => {
  const rec = sampleRecord({ credentialRef: 'secret-ref-1', keyHint: 'sk-...1234' })
  const pub = toPublicAccount(rec, 'acc-1') as unknown as Record<string, unknown>
  assert.equal(pub['isDefault'], true)
  assert.equal(pub['credentialRef'], undefined)
  assert.equal(pub['isolatedDir'], undefined)
  assert.equal(pub['keyHint'], 'sk-...1234')
})

test('parseAccountsStore sanitizes invalid records and clamps agy_keyring concurrency', () => {
  const parsed = parseAccountsStore({
    version: 1,
    legacyMigrated: true,
    accounts: [
      { ...sampleRecord({ id: 'a1', provider: 'gemini', connectionMethod: 'agy_keyring', maxConcurrency: 5 }) },
      { ...sampleRecord({ id: 'a1' }) }, // duplicate id dropped
      { id: 'bad', provider: 'claude', label: 'Bad', connectionMethod: 'codex_oauth' }, // mismatched provider/method
      { ...sampleRecord({ id: 'c1', provider: 'claude', connectionMethod: 'api_key', label: 'API' }) }
    ],
    defaultAccountByProvider: {
      gemini: 'a1',
      claude: 'missing'
    }
  })

  assert.equal(parsed.accounts.length, 2)
  assert.equal(parsed.accounts[0]?.maxConcurrency, 1)
  assert.equal(parsed.accounts[1]?.billingKind, 'api_key')
  assert.equal(parsed.defaultAccountByProvider.gemini, 'a1')
  assert.equal(parsed.defaultAccountByProvider.claude, undefined)
  assert.equal(parsed.legacyMigrated, true)
})

test('resolveDefaultAccount prefers explicit default, then signed-in subscription, then any', () => {
  const api = sampleRecord({
    id: 'api-1',
    provider: 'codex',
    connectionMethod: 'api_key',
    billingKind: 'api_key',
    status: 'signed_in'
  })
  const sub = sampleRecord({
    id: 'sub-1',
    provider: 'codex',
    connectionMethod: 'codex_oauth',
    billingKind: 'subscription',
    status: 'signed_in'
  })
  const store: AccountsStoreData = {
    version: 1,
    accounts: [api, sub],
    defaultAccountByProvider: {},
    legacyMigrated: false
  }
  assert.equal(resolveDefaultAccount(store, 'codex')?.id, 'sub-1')
  store.defaultAccountByProvider.codex = 'api-1'
  assert.equal(resolveDefaultAccount(store, 'codex')?.id, 'api-1')
  assert.equal(resolveDefaultAccount(store, 'claude'), null)
})

test('parseAccountRecord rejects empty, absolute, and ..-traversing isolatedDir values', () => {
  const badDirs = [
    '',
    '   ',
    '/etc/passwd',
    '\\Windows\\System32',
    '\\\\server\\share\\acc',
    'C:\\Users\\user\\acc',
    'C:/Users/user/acc',
    'D:relative',
    '../outside',
    'accounts/../../outside',
    'accounts\\..\\..\\outside',
    'accounts/acc\0bad'
  ]
  for (const isolatedDir of badDirs) {
    assert.equal(
      parseAccountRecord(sampleRecord({ isolatedDir })),
      null,
      `Expected isolatedDir "${isolatedDir}" to be rejected`
    )
  }

  const valid = parseAccountRecord(sampleRecord({ isolatedDir: 'accounts/codex/acc-1' }))
  assert.equal(valid?.isolatedDir, 'accounts/codex/acc-1')
})

test('readiness, freshness, and role capability fields survive parseAccountRecord and toPublicAccount safely', () => {
  const rec = sampleRecord({
    credentialRef: 'secret-ref-xyz',
    installState: 'installed',
    binaryVersion: '0.28.1',
    authReadiness: 'authenticated',
    lastCheckedAt: 123456,
    lastProbeError: 'Transient timeout',
    lastProbeTimedOut: true,
    capabilities: {
      workspace_edit: {
        provider: 'codex',
        accountId: 'acc-1',
        role: 'workspace_edit',
        binaryVersion: '0.28.1',
        workspaceIdentity: 'proj-abc',
        supported: true,
        checkedAt: 123456,
        stage: 'tool_execution'
      }
    }
  })

  const parsedStore = parseAccountsStore({
    version: 1,
    accounts: [
      {
        ...rec,
        installState: 'installed',
        capabilities: {
          ...rec.capabilities,
          bad_entry: { provider: 'unknown', supported: 'yes' }
        }
      }
    ]
  })

  assert.equal(parsedStore.accounts.length, 1)
  const parsed = parsedStore.accounts[0]!
  assert.equal(parsed.installState, 'installed')
  assert.equal(parsed.binaryVersion, '0.28.1')
  assert.equal(parsed.authReadiness, 'authenticated')
  assert.equal(parsed.lastCheckedAt, 123456)
  assert.equal(parsed.lastProbeError, 'Transient timeout')
  assert.equal(parsed.lastProbeTimedOut, true)
  assert.equal(parsed.capabilities?.['workspace_edit']?.supported, true)
  assert.equal(parsed.capabilities?.['bad_entry'], undefined)

  const pub = toPublicAccount(parsed, 'acc-1')
  assert.equal(pub.installState, 'installed')
  assert.equal(pub.binaryVersion, '0.28.1')
  assert.equal(pub.authReadiness, 'authenticated')
  assert.equal(pub.lastCheckedAt, 123456)
  assert.equal(pub.lastProbeError, 'Transient timeout')
  assert.equal(pub.lastProbeTimedOut, true)
  assert.equal(pub.capabilities?.['workspace_edit']?.supported, true)
  assert.equal((pub as unknown as Record<string, unknown>)['credentialRef'], undefined)
  assert.equal((pub as unknown as Record<string, unknown>)['isolatedDir'], undefined)
})
