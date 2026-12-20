import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { OrchestrationTaskSpec } from '../shared/orchestration.ts'
import {
  collectAuditFileSnippets,
  computeWorkspaceDelta,
  enforceOwnedPaths,
  redactCommandOutput,
  rollbackDelta,
  runVerificationChecks,
  snapshotWorkspaceFiles,
  validateReadOnlyEvidence,
  verifyIntegratedPatches,
  type ReadOnlyEvidenceValidationResult,
  type StagedTaskPatch,
  type VerifyIntegratedPatchesResult
} from './verificationGate.ts'

const execFileAsync = promisify(execFile)

test('scoped audit snippets exclude private, outside and truncated source evidence', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mya-audit-excerpt-'))
  try {
    await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'src', 'format.mjs'), 'first\nsecond\n' + 'x'.repeat(3_000) + '\nlast')
    await writeFile(join(cwd, 'src', '.env.txt'), 'Excluded config')
    await writeFile(join(cwd, 'outside.md'), 'Outside approved scope')
    const task: OrchestrationTaskSpec = {
      id: 'audit', title: 'Audit format', objective: 'Inspect the first two lines',
      role: 'research_readonly', dependsOn: [], ownedPaths: ['src'],
      relevantFiles: ['src/format.mjs', 'src/.env.txt', 'outside.md'], acceptanceCriteria: []
    }
    const suppliedSnippets = await collectAuditFileSnippets(cwd, task)
    assert.deepEqual(suppliedSnippets, [{ path: 'src/format.mjs', content: 'first\nsecond', endLine: 2 }])
    const validate = (ref: string): Promise<ReadOnlyEvidenceValidationResult> => validateReadOnlyEvidence({
      cwd, task, suppliedSnippets,
      evidence: {
        inspectedPaths: ['src/format.mjs'],
        findings: [{ path: 'src/format.mjs', observation: 'Line content', evidenceRef: ref }]
      }
    })
    assert.equal((await validate('src/format.mjs:L2')).ok, true)
    assert.equal((await validate('src/format.mjs:L4')).ok, false)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout.trim()
}

function sha256Text(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

test('verificationGate detects delta, enforces ownedPaths, and rolls back violations cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-vgate-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'allowed.ts'), 'export const a = 1\n')
    await writeFile(join(dir, 'src', 'forbidden.ts'), 'export const f = 1\n')

    const before = await snapshotWorkspaceFiles(dir)
    await writeFile(join(dir, 'src', 'allowed.ts'), 'export const a = 2\n')
    await writeFile(join(dir, 'src', 'forbidden.ts'), 'export const f = 999\n')
    await writeFile(join(dir, 'extra.txt'), 'temp\n')

    const after = await snapshotWorkspaceFiles(dir)
    const delta = computeWorkspaceDelta(before, after)
    assert.deepEqual(delta.modified, ['src/allowed.ts', 'src/forbidden.ts'])
    assert.deepEqual(delta.created, ['extra.txt'])

    const roCheck = enforceOwnedPaths(delta, [], 'research_readonly')
    assert.equal(roCheck.ok, false)

    const editCheck = enforceOwnedPaths(delta, ['src/allowed.ts'], 'workspace_edit')
    assert.equal(editCheck.ok, false)
    assert.deepEqual(editCheck.violations, ['extra.txt', 'src/forbidden.ts'])

    const rolled = await rollbackDelta(dir, before, delta, editCheck.violations)
    assert.deepEqual(rolled.removed, ['extra.txt'])
    assert.deepEqual(rolled.restored, ['src/forbidden.ts'])
    assert.equal(await readFile(join(dir, 'src', 'forbidden.ts'), 'utf8'), 'export const f = 1\n')
    assert.equal(await readFile(join(dir, 'src', 'allowed.ts'), 'utf8'), 'export const a = 2\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runVerificationChecks executes host checks deterministically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-vcheck-'))
  try {
    const passRes = await runVerificationChecks(dir, ['node -e "process.exit(0)"'])
    assert.equal(passRes.passed, true)
    assert.equal(passRes.checks.length, 1)

    const failRes = await runVerificationChecks(dir, ['node -e "console.error(\'boom\'); process.exit(1)"'])
    assert.equal(failRes.passed, false)
    assert.equal(failRes.checks[0]?.exitCode, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('verificationGate rejects path traversal in candidatePaths and reports unrestored >512KB files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-vgate-sec-'))
  const repo = join(root, 'repo')
  try {
    await mkdir(repo, { recursive: true })
    await writeFile(join(root, 'outside.txt'), 'secret-outside\n')
    await writeFile(join(repo, 'inside.txt'), 'ok\n')
    await writeFile(join(repo, 'huge.bin'), Buffer.alloc(600 * 1024, 0x41))

    const scoped = await snapshotWorkspaceFiles(repo, ['../outside.txt', 'inside.txt'])
    assert.equal(scoped.has('inside.txt'), true)
    assert.equal(scoped.size, 1)

    const before = await snapshotWorkspaceFiles(repo)
    await writeFile(join(repo, 'huge.bin'), Buffer.alloc(600 * 1024, 0x42))
    const after = await snapshotWorkspaceFiles(repo)
    const delta = computeWorkspaceDelta(before, after)
    assert.deepEqual(delta.modified, ['huge.bin'])

    const rb = await rollbackDelta(repo, before, delta)
    assert.deepEqual(rb.unrestored, ['huge.bin'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('redactCommandOutput and runVerificationChecks scrub secrets and tokens from outputTail', async () => {
  const raw = [
    'sk-proj-secret1234567890',
    'sk-ant-api03-abcdefgh1234',
    'AIzaSyDaGmWKa4JsXZ-HjGw7',
    'Authorization: Bearer supersecret.token.value',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'MY_API_KEY=plain_secret_value',
    'SERVICE_TOKEN="quoted-secret-token"',
    'passedCount=2'
  ].join('\n')

  const scrubbed = redactCommandOutput(raw)
  assert.equal(scrubbed.includes('secret1234567890'), false)
  assert.equal(scrubbed.includes('abcdefgh1234'), false)
  assert.equal(scrubbed.includes('AIzaSy'), false)
  assert.equal(scrubbed.includes('supersecret.token.value'), false)
  assert.equal(scrubbed.includes('eyJhbGci'), false)
  assert.equal(scrubbed.includes('plain_secret_value'), false)
  assert.equal(scrubbed.includes('quoted-secret-token'), false)
  assert.equal(scrubbed.includes('passedCount=2'), true)

  const dir = await mkdtemp(join(tmpdir(), 'mya-vgate-redact-'))
  try {
    const res = await runVerificationChecks(dir, [
      `node -e "console.log('Bearer abcdefgh12345'); console.log('FOO_TOKEN=tok_secret_999')"`
    ])
    assert.equal(res.passed, true)
    assert.equal(res.checks[0]?.outputTail.includes('abcdefgh12345'), false)
    assert.equal(res.checks[0]?.outputTail.includes('tok_secret_999'), false)
    assert.equal(res.checks[0]?.outputTail.includes('[redacted]'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('validateReadOnlyEvidence verifies paths, evidenceRefs, clean audits, and synthesis predecessors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-ro-ev-'))
  const repo = join(root, 'repo')
  try {
    await mkdir(join(repo, 'src'), { recursive: true })
    await writeFile(join(root, 'outside.ts'), 'export const outside = true\n')
    await writeFile(
      join(repo, 'src', 'currency.ts'),
      [
        'export function formatCurrency(amount: number): string {',
        '  if (!amount) return ""',
        '  return `$${amount.toFixed(2)}`',
        '}',
        ''
      ].join('\n')
    )
    await writeFile(join(repo, 'src', 'other.ts'), 'export const ok = 1\n')

    const auditTask: OrchestrationTaskSpec = {
      id: 'audit-1',
      title: 'Audit currency',
      objective: 'Find zero defect',
      role: 'research_readonly',
      dependsOn: [],
      ownedPaths: ['src/currency.ts'],
      acceptanceCriteria: []
    }

    // Valid finding resolved by line ref
    const validLine = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        basis: 'Read currency formatter',
        findings: [
          {
            path: 'src/currency.ts',
            observation: '0 is treated as falsy and returns empty string',
            evidenceRef: 'src/currency.ts:L2'
          }
        ]
      }
    })
    assert.equal(validLine.ok, true)
    assert.deepEqual(validLine.verifiedPaths, ['src/currency.ts'])

    // Valid finding resolved by symbol presence
    const validSymbol = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: [
          {
            path: 'src/currency.ts',
            observation: 'Falsy check skips 0',
            evidenceRef: 'formatCurrency'
          }
        ]
      }
    })
    assert.equal(validSymbol.ok, true)

    // Valid finding resolved via toolReads
    const validToolRead = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      toolReads: [{ tool: 'read_file', paths: ['src/currency.ts'], ok: true }],
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: [
          {
            path: 'src/currency.ts',
            observation: 'Defect verified',
            evidenceRef: 'read_file:src/currency.ts'
          }
        ]
      }
    })
    assert.equal(validToolRead.ok, true)

    // Fabricated non-existent path rejected
    const fakePath = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: [
          {
            path: 'src/ghost.ts',
            observation: 'Fabricated',
            evidenceRef: 'src/ghost.ts:L1'
          }
        ]
      }
    })
    assert.equal(fakePath.ok, false)

    // Traversal escape rejected
    const traversal = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['../outside.ts'],
        basis: 'Read outside',
        findings: []
      }
    })
    assert.equal(traversal.ok, false)

    // Out-of-scope file rejected
    const outOfScope = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/other.ts'],
        basis: 'Read other',
        findings: []
      }
    })
    assert.equal(outOfScope.ok, false)

    // Out-of-range line ref rejected
    const badLine = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: [
          {
            path: 'src/currency.ts',
            observation: 'Line does not exist',
            evidenceRef: 'src/currency.ts:L999'
          }
        ]
      }
    })
    assert.equal(badLine.ok, false)

    // Fabricated symbol ref rejected
    const badSymbol = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: [
          {
            path: 'src/currency.ts',
            observation: 'Missing symbol',
            evidenceRef: 'nonExistentSymbolName'
          }
        ]
      }
    })
    assert.equal(badSymbol.ok, false)

    // Clean audit requires both inspectedPaths and basis
    const cleanMissingBasis = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        findings: []
      }
    })
    assert.equal(cleanMissingBasis.ok, false)

    const cleanMissingPaths = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: [],
        basis: 'Checked nothing',
        findings: []
      }
    })
    assert.equal(cleanMissingPaths.ok, false)

    const cleanValid = await validateReadOnlyEvidence({
      cwd: repo,
      task: auditTask,
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        basis: 'Verified no other edge cases',
        findings: []
      }
    })
    assert.equal(cleanValid.ok, true)

    // Synthesis task requires predecessorRefs or verified summary ref to accepted predecessor
    const synthTask: OrchestrationTaskSpec = {
      id: 'synth-1',
      title: 'Synthesize audits',
      objective: 'Summarize findings',
      role: 'research_readonly',
      dependsOn: ['audit-1'],
      ownedPaths: [],
      acceptanceCriteria: []
    }

    const synthNoRef = await validateReadOnlyEvidence({
      cwd: repo,
      task: synthTask,
      acceptedPredecessors: ['audit-1'],
      summary: 'Everything looks okay',
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        basis: 'Synthesized',
        findings: []
      }
    })
    assert.equal(synthNoRef.ok, false)

    const synthBadRef = await validateReadOnlyEvidence({
      cwd: repo,
      task: synthTask,
      acceptedPredecessors: ['audit-1'],
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        basis: 'Synthesized',
        findings: [],
        predecessorRefs: ['unaccepted-task']
      }
    })
    assert.equal(synthBadRef.ok, false)

    const synthValidRef = await validateReadOnlyEvidence({
      cwd: repo,
      task: synthTask,
      acceptedPredecessors: ['audit-1'],
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        basis: 'Synthesized audit-1 findings',
        findings: [],
        predecessorRefs: ['audit-1']
      }
    })
    assert.equal(synthValidRef.ok, true)

    for (const [predecessor, expected] of [['audit-1', true], ['unaccepted-task', false]] as const) {
      const citation = await validateReadOnlyEvidence({
        cwd: repo, task: synthTask, acceptedPredecessors: ['audit-1'],
        evidence: {
          inspectedPaths: ['src/currency.ts'],
          findings: [{
            path: 'src/currency.ts', observation: 'From the scoped audit',
            evidenceRef: `${predecessor}, src/currency.ts:L1`
          }],
          predecessorRefs: ['audit-1']
        }
      })
      assert.equal(citation.ok, expected)
    }

    const synthValidSummary = await validateReadOnlyEvidence({
      cwd: repo,
      task: synthTask,
      acceptedPredecessors: ['audit-1'],
      summary: 'Consolidated findings from audit-1 regarding zero formatting.',
      evidence: {
        inspectedPaths: ['src/currency.ts'],
        basis: 'Synthesized',
        findings: []
      }
    })
    assert.equal(synthValidSummary.ok, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function createTwoModuleGitRepo(root: string): Promise<{
  repoDir: string
  stagingRoot: string
  harnessPath: string
  baselineHead: string
}> {
  const repoDir = join(root, 'repo')
  const stagingRoot = join(root, 'staging')
  const harnessDir = join(root, 'immutable-harness')
  await mkdir(join(repoDir, 'src'), { recursive: true })
  await mkdir(join(repoDir, 'test'), { recursive: true })
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(harnessDir, { recursive: true })

  await writeFile(join(repoDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a + b\n}\n')
  await writeFile(
    join(repoDir, 'src', 'format.mjs'),
    'export function formatCount(n) {\n  return `${n}`\n}\n'
  )
  await writeFile(
    join(repoDir, 'test', 'baseline.test.mjs'),
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { add } from '../src/math.mjs'",
      "import { formatCount } from '../src/format.mjs'",
      "test('add works', () => assert.equal(add(1, 2), 3))",
      "test('formatCount works', () => assert.equal(formatCount(5), '5'))"
    ].join('\n')
  )

  const harnessPath = join(harnessDir, 'feature.test.mjs')
  await writeFile(
    harnessPath,
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { pathToFileURL } from 'node:url'",
      "import { join } from 'node:path'",
      'const cwd = process.cwd()',
      "test('clamp and formatPercent boundary behavior', async () => {",
      "  const math = await import(pathToFileURL(join(cwd, 'src', 'math.mjs')).href)",
      "  const fmt = await import(pathToFileURL(join(cwd, 'src', 'format.mjs')).href)",
      "  assert.equal(typeof math.clamp, 'function')",
      "  assert.equal(typeof fmt.formatPercent, 'function')",
      '  assert.equal(math.clamp(-5, 0, 10), 0)',
      '  assert.equal(math.clamp(15, 0, 10), 10)',
      '  assert.equal(math.clamp(4, 0, 10), 4)',
      "  assert.equal(fmt.formatPercent(0.256, 1), '25.6%')",
      "  assert.equal(fmt.formatPercent(0, 0), '0%')",
      '})'
    ].join('\n')
  )

  await git(repoDir, ['init'])
  await git(repoDir, ['config', 'core.autocrlf', 'false'])
  await git(repoDir, ['config', 'user.email', 'test@example.com'])
  await git(repoDir, ['config', 'user.name', 'Test User'])
  await git(repoDir, ['add', '.'])
  await git(repoDir, ['commit', '-m', 'baseline'])
  const baselineHead = await git(repoDir, ['rev-parse', 'HEAD'])

  return { repoDir, stagingRoot, harnessPath, baselineHead }
}

test('verifyIntegratedPatches verifies two-module feature via immutable harness and distinguishes baseline/human/empty verdicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-s5-integ-'))
  try {
    const { repoDir, stagingRoot, harnessPath, baselineHead } = await createTwoModuleGitRepo(root)
    const origMath = await readFile(join(repoDir, 'src', 'math.mjs'), 'utf8')
    const origFmt = await readFile(join(repoDir, 'src', 'format.mjs'), 'utf8')

    const nextMath = `${origMath}export function clamp(v, min, max) {\n  return Math.min(max, Math.max(min, v))\n}\n`
    const nextFmt = `${origFmt}export function formatPercent(ratio, digits = 0) {\n  return \`\${(ratio * 100).toFixed(digits)}%\`\n}\n`

    const mathPatch: StagedTaskPatch = {
      runId: 'run-feature',
      taskId: 't-math',
      attemptNumber: 1,
      baselineHead,
      ownedPaths: ['src/math.mjs'],
      collectedAt: 100,
      files: [
        {
          relPath: 'src/math.mjs',
          op: 'modify',
          preHash: sha256Text(origMath),
          postHash: sha256Text(nextMath),
          sizeBytes: Buffer.byteLength(nextMath),
          contentBase64: Buffer.from(nextMath, 'utf8').toString('base64')
        }
      ]
    }
    const fmtPatch: StagedTaskPatch = {
      runId: 'run-feature',
      taskId: 't-format',
      attemptNumber: 1,
      baselineHead,
      ownedPaths: ['src/format.mjs'],
      collectedAt: 101,
      files: [
        {
          relPath: 'src/format.mjs',
          op: 'modify',
          preHash: sha256Text(origFmt),
          postHash: sha256Text(nextFmt),
          sizeBytes: Buffer.byteLength(nextFmt),
          contentBase64: Buffer.from(nextFmt, 'utf8').toString('base64')
        }
      ]
    }

    // 1. Two-module feature: fails on baseline, passes on integration -> staged_pending_promotion
    const delivered = await verifyIntegratedPatches({
      projectRoot: repoDir,
      baselineHead,
      stagingRoot,
      runId: 'run-feature',
      patches: [mathPatch, fmtPatch],
      approvedCommands: ['node --test test/baseline.test.mjs'],
      acceptanceChecks: [
        {
          id: 'imm-1',
          label: 'Feature harness',
          source: 'immutable_harness',
          command: `node "${harnessPath}"`
        }
      ]
    })
    assert.equal(delivered.commandReport.passed, true)
    assert.equal(delivered.deliveryEvidence.verdict, 'staged_pending_promotion')
    assert.equal(delivered.deliveryEvidence.acceptanceChecks[0]?.baselinePassed, false)
    assert.equal(delivered.deliveryEvidence.acceptanceChecks[0]?.integrationPassed, true)
    const profile = { id: 'profile', label: 'Owner verification', revision: 1, sha256: 'a'.repeat(64) }
    const runProfileCheck = (baselineUnavailable: boolean): Promise<VerifyIntegratedPatchesResult> => verifyIntegratedPatches({
      projectRoot: repoDir, baselineHead, stagingRoot, runId: 'run-profile',
      patches: [mathPatch, fmtPatch], approvedCommands: [],
      acceptanceChecks: [{ id: profile.id, label: profile.label, source: 'immutable_harness', profile }],
      async runAcceptanceProfile(input) {
        assert.equal(input.profile.sha256, profile.sha256)
        const source = await readFile(join(input.cwd, 'src', 'math.mjs'), 'utf8')
        if (source.includes('export function clamp')) return { passed: true, outcome: 'passed', summary: 'Export found.' }
        return baselineUnavailable
          ? { passed: false, outcome: 'infrastructure_failure', summary: 'Node unavailable.' }
          : { passed: false, outcome: 'assertion_failure', summary: 'Export missing.' }
      }
    })
    const reviewed = await runProfileCheck(false)
    assert.equal(reviewed.deliveryEvidence.verdict, 'staged_pending_promotion')
    assert.equal(reviewed.deliveryEvidence.acceptanceChecks[0]?.baselineOutcome, 'assertion_failure')
    assert.match(reviewed.diffPreview ?? '', /export function clamp/)
    const unavailable = await runProfileCheck(true)
    assert.equal(unavailable.deliveryEvidence.verdict, 'needs_human_verification')
    assert.equal(unavailable.deliveryEvidence.acceptanceChecks[0]?.baselinePassed, undefined)
    assert.deepEqual(delivered.deliveryEvidence.validatedChangedPaths, [
      'src/math.mjs',
      'src/format.mjs'
    ])
    // Target project remained untouched and temp integration worktree was cleaned up
    assert.equal(await readFile(join(repoDir, 'src', 'math.mjs'), 'utf8'), origMath)
    assert.equal(
      await stat(join(stagingRoot, 'run-feature', 'integration')).catch(() => null),
      null
    )

    // 2. Baseline-only green test + empty patch + no acceptance check -> not_delivered
    const emptyRes = await verifyIntegratedPatches({
      projectRoot: repoDir,
      baselineHead,
      stagingRoot,
      runId: 'run-empty',
      patches: [],
      approvedCommands: ['node --test test/baseline.test.mjs']
    })
    assert.equal(emptyRes.commandReport.passed, true)
    assert.equal(emptyRes.deliveryEvidence.verdict, 'not_delivered')

    // 3. Genuine baseline_satisfied when executable acceptance checks pass on baseline and integration
    const baselineSatisfied = await verifyIntegratedPatches({
      projectRoot: repoDir,
      baselineHead,
      stagingRoot,
      runId: 'run-already-done',
      patches: [],
      approvedCommands: ['node --test test/baseline.test.mjs'],
      acceptanceChecks: [
        {
          id: 'base-1',
          label: 'Existing behavior',
          source: 'project_setting',
          command: 'node --test test/baseline.test.mjs'
        }
      ]
    })
    assert.equal(baselineSatisfied.deliveryEvidence.verdict, 'baseline_satisfied')
    assert.equal(baselineSatisfied.deliveryEvidence.acceptanceChecks[0]?.baselinePassed, true)
    assert.equal(baselineSatisfied.deliveryEvidence.acceptanceChecks[0]?.integrationPassed, true)

    // 4. Non-empty patch with approved commands passing and zero acceptance checks -> needs_human_verification
    const subjective = await verifyIntegratedPatches({
      projectRoot: repoDir,
      baselineHead,
      stagingRoot,
      runId: 'run-subjective',
      patches: [mathPatch],
      approvedCommands: ['node --test test/baseline.test.mjs'],
      acceptanceChecks: []
    })
    assert.equal(subjective.commandReport.passed, true)
    assert.equal(subjective.deliveryEvidence.verdict, 'needs_human_verification')

    // 5. Integration acceptance failure -> not_delivered
    const badPatch: StagedTaskPatch = {
      ...mathPatch,
      files: [
        {
          ...mathPatch.files[0]!,
          postHash: sha256Text(origMath),
          contentBase64: Buffer.from(origMath, 'utf8').toString('base64')
        }
      ]
    }
    const failedAcceptance = await verifyIntegratedPatches({
      projectRoot: repoDir,
      baselineHead,
      stagingRoot,
      runId: 'run-fail-acc',
      patches: [badPatch],
      approvedCommands: ['node --test test/baseline.test.mjs'],
      acceptanceChecks: [
        {
          id: 'imm-1',
          label: 'Feature harness',
          source: 'immutable_harness',
          command: `node "${harnessPath}"`
        }
      ]
    })
    assert.equal(failedAcceptance.deliveryEvidence.verdict, 'not_delivered')
    assert.equal(failedAcceptance.deliveryEvidence.acceptanceChecks[0]?.integrationPassed, false)

    // 6. Overlapping patch paths across tasks -> rejected cleanly
    const overlap = await verifyIntegratedPatches({
      projectRoot: repoDir,
      baselineHead,
      stagingRoot,
      runId: 'run-overlap',
      patches: [mathPatch, { ...mathPatch, taskId: 't-math-2' }],
      approvedCommands: []
    })
    assert.equal(overlap.deliveryEvidence.verdict, 'not_delivered')
    assert.equal(overlap.mergedFiles.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
