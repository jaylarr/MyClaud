import test from 'node:test'
import assert from 'node:assert/strict'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import {
  classifyProbeFailureText,
  redactAccountSecrets,
  resolveProbePatch,
  sanitizeAccountError
} from './accountAuthHelpers.ts'

function sampleRecord(overrides: Partial<ProviderAccountRecord> = {}): ProviderAccountRecord {
  return {
    id: 'acc-test-1',
    provider: 'claude',
    label: 'Work Claude',
    connectionMethod: 'claude_oauth',
    billingKind: 'subscription',
    status: 'signed_in',
    email: 'dev@example.com',
    org: 'Acme',
    subscriptionType: 'Claude Max',
    maxConcurrency: 2,
    isolatedDir: 'accounts/claude/acc-test-1',
    hasCredential: true,
    installState: 'installed',
    authReadiness: 'authenticated',
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides
  }
}

test('resolveProbePatch preserves last-known status and authReadiness on transient timeout', () => {
  const signedIn = sampleRecord()
  const timeoutPatch = resolveProbePatch(
    signedIn,
    {
      installState: 'installed',
      timedOut: true,
      errorMessage: 'Claude status check timed out after 10000ms.'
    },
    50_000
  )
  assert.equal(timeoutPatch.status, 'signed_in')
  assert.equal(timeoutPatch.authReadiness, 'authenticated')
  assert.equal(timeoutPatch.hasCredential, true)
  assert.equal(timeoutPatch.email, 'dev@example.com')
  assert.equal(timeoutPatch.lastCheckedAt, 50_000)
  assert.equal(timeoutPatch.lastProbeTimedOut, true)
  assert.equal(timeoutPatch.lastProbeError, 'Claude status check timed out after 10000ms.')

  // Also preserves not_signed_in when account was not signed in before timeout
  const signedOut = sampleRecord({
    status: 'not_signed_in',
    hasCredential: false,
    authReadiness: 'unauthenticated',
    email: undefined
  })
  const signedOutTimeout = resolveProbePatch(
    signedOut,
    { installState: 'installed', timedOut: true },
    60_000
  )
  assert.equal(signedOutTimeout.status, 'not_signed_in')
  assert.equal(signedOutTimeout.authReadiness, 'unauthenticated')
  assert.equal(signedOutTimeout.hasCredential, false)
  assert.equal(signedOutTimeout.lastProbeTimedOut, true)
  assert.equal(signedOutTimeout.lastCheckedAt, 60_000)

  // Subsequent healthy probe clears timeout flags and probe errors
  const recovered = resolveProbePatch(
    { ...signedIn, ...timeoutPatch },
    {
      installState: 'installed',
      authenticated: true,
      email: 'dev@example.com',
      subscriptionType: 'Claude Max'
    },
    70_000
  )
  assert.equal(recovered.status, 'signed_in')
  assert.equal(recovered.authReadiness, 'authenticated')
  assert.equal(recovered.lastProbeTimedOut, false)
  assert.equal(recovered.lastProbeError, undefined)
  assert.equal(recovered.lastError, undefined)
})

test('probe classification separates keyring denial, unauthenticated, missing binary, expired, and quota exhausted', () => {
  assert.equal(
    classifyProbeFailureText('Cannot unlock OS keyring: libsecret service unavailable'),
    'keyring_unavailable'
  )
  assert.equal(
    classifyProbeFailureText('Error: Keychain access denied by user'),
    'keyring_unavailable'
  )
  assert.equal(
    classifyProbeFailureText('You have exceeded your current quota (insufficient_quota)'),
    'quota_exhausted'
  )
  assert.equal(
    classifyProbeFailureText('Session expired; please re-authenticate'),
    'expired'
  )
  assert.equal(
    classifyProbeFailureText('Not logged in. Run login first.'),
    'unauthenticated'
  )

  const agyRecord = sampleRecord({
    id: 'agy-1',
    provider: 'gemini',
    connectionMethod: 'agy_keyring',
    maxConcurrency: 1
  })

  const missingBinaryPatch = resolveProbePatch(
    agyRecord,
    {
      installState: 'missing',
      binaryVersion: null,
      authenticated: false,
      errorMessage: 'Antigravity CLI (agy) is not installed.'
    },
    10_000
  )
  assert.equal(missingBinaryPatch.installState, 'missing')
  assert.equal(missingBinaryPatch.binaryVersion, null)
  assert.equal(missingBinaryPatch.status, 'error')
  assert.equal(missingBinaryPatch.authReadiness, 'error')

  const keyringPatch = resolveProbePatch(
    agyRecord,
    {
      installState: 'installed',
      authenticated: false,
      outputText: 'OS keyring is locked and unavailable'
    },
    11_000
  )
  assert.equal(keyringPatch.installState, 'installed')
  assert.equal(keyringPatch.status, 'error')
  assert.equal(keyringPatch.authReadiness, 'keyring_unavailable')
  assert.equal(keyringPatch.hasCredential, false)

  const unauthPatch = resolveProbePatch(
    agyRecord,
    {
      installState: 'installed',
      authenticated: false,
      outputText: 'Not signed in on global keyring.'
    },
    12_000
  )
  assert.equal(unauthPatch.status, 'not_signed_in')
  assert.equal(unauthPatch.authReadiness, 'unauthenticated')
  assert.equal(unauthPatch.hasCredential, false)

  const quotaPatch = resolveProbePatch(
    agyRecord,
    {
      installState: 'installed',
      authenticated: false,
      outputText: '429 rate limit: quota exhausted for account'
    },
    13_000
  )
  assert.equal(quotaPatch.status, 'error')
  assert.equal(quotaPatch.authReadiness, 'quota_exhausted')
  assert.equal(quotaPatch.hasCredential, true)

  const expiredPatch = resolveProbePatch(
    agyRecord,
    {
      installState: 'installed',
      authenticated: false,
      outputText: 'OAuth refresh token expired, please re-authenticate'
    },
    14_000
  )
  assert.equal(expiredPatch.status, 'expired')
  assert.equal(expiredPatch.authReadiness, 'expired')
})

test('redactAccountSecrets and resolveProbePatch strip API keys, tokens, and JWTs from error messages', () => {
  const rawSk = 'sk-proj-secretKeyValue1234567890'
  const rawAnt = 'sk-ant-api03-abcdef1234567890'
  const rawGoogle = 'AIzaSyD1234567890abcdefGHIJK'
  const rawJwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJlbWFpbCI6InVzZXJAZXhhbXBsZS5jb20ifQ.sigPart123'
  const rawBearer = 'Bearer secretBearerToken987654'
  const rawRefresh = '1//0gRefreshTokenAbcdef1234567890'

  const noisy = `Auth failed using ${rawSk}, ${rawAnt}, ${rawGoogle}, jwt=${rawJwt}, ${rawBearer}, refresh_token=${rawRefresh}`
  const redacted = redactAccountSecrets(noisy)
  for (const secret of [rawSk, rawAnt, rawGoogle, rawJwt, 'secretBearerToken987654', rawRefresh]) {
    assert.equal(redacted.includes(secret), false, `Expected secret ${secret} to be redacted`)
  }
  assert.match(redacted, /\[REDACTED/)

  const rec = sampleRecord()
  const patch = resolveProbePatch(
    rec,
    {
      installState: 'installed',
      authenticated: false,
      authReadiness: 'error',
      errorMessage: `CLI stderr: invalid key ${rawSk} with header ${rawBearer}`
    },
    20_000
  )
  assert.equal(patch.lastProbeError?.includes(rawSk), false)
  assert.equal(patch.lastProbeError?.includes('secretBearerToken987654'), false)
  assert.equal(patch.lastError?.includes(rawSk), false)
  assert.equal(sanitizeAccountError('   \n\t  '), undefined)
})
