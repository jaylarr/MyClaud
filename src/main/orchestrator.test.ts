import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import {
  DEFAULT_ORCHESTRATION_BUDGETS,
  computePlanDigest,
  computeTaskBindingsDigest,
  type OrchestrationPlan,
  type OrchestrationTaskSpec,
  type TaskResult
} from '../shared/orchestration.ts'
import { ExecutionPool } from './executionPool.ts'
import { createOrchestratorCoordinator } from './orchestrator.ts'
import { createOrchestrationStore } from './orchestrationStore.ts'
import { runVerificationChecks } from './verificationGate.ts'

const execFileAsync = promisify(execFile)

function acct(
  id: string,
  provider: ProviderAccountRecord['provider'],
  label: string
): ProviderAccountRecord {
  return {
    id,
    provider,
    label,
    connectionMethod:
      provider === 'claude'
        ? 'claude_oauth'
        : provider === 'codex'
          ? 'codex_oauth'
          : 'gemini_oauth',
    billingKind: 'subscription',
    status: 'signed_in',
    maxConcurrency: 2,
    isolatedDir: `accounts/${provider}/${id}`,
    hasCredential: true,
    createdAt: 1,
    updatedAt: 1
  }
}

async function runGitCmd(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  })
  return stdout.trim()
}

async function initCleanGitRepo(dir: string, message = 'init'): Promise<string> {
  await runGitCmd(dir, ['init'])
  await runGitCmd(dir, ['config', 'core.autocrlf', 'false'])
  await runGitCmd(dir, ['config', 'user.email', 'test@example.com'])
  await runGitCmd(dir, ['config', 'user.name', 'Test User'])
  await runGitCmd(dir, ['add', '-A'])
  await runGitCmd(dir, ['commit', '-m', message])
  return await runGitCmd(dir, ['rev-parse', 'HEAD'])
}

function canonicalIdentity(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

test('durable reservation gates dispatch and pause resumes above legacy Inbox ordinals', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mya-reservation-'))
  try {
    await writeFile(join(cwd, 'note.md'), 'Checked note.\n')
    const checkpointStore = createOrchestrationStore(join(cwd, 'runs.json'))
    const task: OrchestrationTaskSpec = {
      id: 'audit', title: 'Audit', objective: 'Read note.md', role: 'research_readonly',
      dependsOn: [], ownedPaths: ['note.md'], acceptanceCriteria: [],
      target: { provider: 'codex', accountId: 'codex' }
    }
    const plan: OrchestrationPlan = {
      id: 'reservation', goal: 'Review a note', mode: 'delegated', reason: '',
      invariants: [], tasks: [task], verificationCommands: [], budgets: DEFAULT_ORCHESTRATION_BUDGETS
    }
    const deps = {
      pool: new ExecutionPool(1),
      listAccounts: async () => [acct('codex', 'codex', 'Codex')],
      getInboxAttemptFloor: async () => 5
    }
    let starts = 0
    const noDisk = createOrchestratorCoordinator({
      ...deps,
      checkpointStore: {
        ...checkpointStore,
        async saveRun(state) {
          if (state.attemptHistory?.audit?.some((phase) => phase.reservedAt)) throw new Error('Write denied')
          await checkpointStore.saveRun(state)
        }
      },
      onTaskLifecycle() { starts += 1 },
      async runWorker() { throw new Error('Worker started before checkpoint acknowledgement') }
    })
    noDisk.startRun({ chatId: 'qa', cwd, goal: plan.goal, plan })
    const rejected = await noDisk.waitForRun(plan.id)
    assert.equal(rejected?.status, 'failed')
    assert.match(rejected?.error ?? '', /Could not save the mission checkpoint/)
    assert.equal(starts, 0)

    const entered = createDeferred<void>()
    const notifications: string[] = []
    const coordinator = createOrchestratorCoordinator({
      ...deps, checkpointStore,
      onTaskLifecycle(event) {
        assert.equal(event.cwd, cwd)
        notifications.push(`${event.attemptId}:${event.phase}:${event.result?.status ?? ''}`)
      },
      async runWorker({ signal }) {
        entered.resolve()
        if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        return { ok: false, aborted: true, cleanupConfirmed: true, outputText: '' }
      }
    })
    coordinator.startRun({ chatId: 'qa', cwd, goal: plan.goal, plan: { ...plan, id: 'paused' } })
    await entered.promise
    assert.equal(await coordinator.pauseRun('paused'), true)
    const paused = await checkpointStore.getRun('paused')
    assert.equal(paused?.status, 'paused')
    assert.equal(paused?.taskStatuses.audit, 'pending')
    assert.equal(paused?.attemptHistory?.audit?.[0]?.attemptId, 'a6')

    const reopened = createOrchestratorCoordinator({
      ...deps, checkpointStore,
      onTaskLifecycle(event) {
        notifications.push(`${event.attemptId}:${event.phase}:${event.result?.status ?? ''}`)
      },
      async runWorker() {
        return { ok: true, outputText: JSON.stringify({
          status: 'completed', summary: 'Checked note.md', changedFiles: [], verificationEvidence: [],
          blockers: [], handoffNotes: '',
          auditEvidence: { inspectedPaths: ['note.md'], basis: 'Read the note', findings: [] }
        }) }
      }
    })
    await reopened.initFromStore()
    await reopened.resumeRun('paused')
    const finished = await reopened.waitForRun('paused')
    assert.equal(finished?.status, 'completed')
    assert.deepEqual(notifications, ['a6:start:', 'a6:end:cancelled', 'a7:start:', 'a7:end:completed'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('OrchestratorCoordinator runs cross-provider parallel waves and host verificationChecks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-'))
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-orch-stage-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 0\n')
    await writeFile(join(dir, 'src', 'b.ts'), 'export const b = 0\n')
    await initCleanGitRepo(dir)

    const accounts = [
      acct('claude-1', 'claude', 'Fable'),
      acct('codex-2', 'codex', 'OpenAI 2'),
      acct('gemini-1', 'gemini', 'Gemini 1')
    ]
    const pool = new ExecutionPool(3)
    const activeConcurrency: number[] = []

    const coord = createOrchestratorCoordinator({
      pool,
      stagingRoot,
      listAccounts: async () => accounts,
      async runWorker(req) {
        activeConcurrency.push(pool.snapshot().activeCount)
        if (req.task.id === 'edit-a') {
          await new Promise((r) => setTimeout(r, 25))
          await writeFile(join(req.cwd, 'src', 'a.ts'), 'export const a = 1\n')
          return {
            ok: true,
            outputText:
              '```json\n{"status":"completed","summary":"Updated a.ts","changedFiles":["src/a.ts"],"verificationEvidence":["ok"],"blockers":[],"handoffNotes":"a done"}\n```'
          }
        }
        if (req.task.id === 'edit-b') {
          await new Promise((r) => setTimeout(r, 25))
          await writeFile(join(req.cwd, 'src', 'b.ts'), 'export const b = 2\n')
          return {
            ok: true,
            outputText:
              '```json\n{"status":"completed","summary":"Updated b.ts","changedFiles":["src/b.ts"],"verificationEvidence":["ok"],"blockers":[],"handoffNotes":"b done"}\n```'
          }
        }
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Reviewed changes from edit-a and edit-b',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: 'clean',
            auditEvidence: {
              inspectedPaths: ['src/a.ts', 'src/b.ts'],
              basis: 'Verified baseline modules and upstream edit handoffs',
              findings: [],
              predecessorRefs: ['edit-a', 'edit-b']
            }
          })
        }
      },
      async runChecks() {
        return {
          passed: true,
          checks: [{ command: 'npm test', exitCode: 0, passed: true, outputTail: 'all pass' }]
        }
      }
    })

    const plan: OrchestrationPlan = {
      id: 'run-1',
      goal: 'Cross-provider edit and review',
      mode: 'delegated',
      reason: 'Two disjoint files + final review',
      invariants: ['Preserve exports'],
      verificationCommands: ['npm test'],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'edit-a',
          title: 'Edit A on Codex',
          objective: 'Set a = 1',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/a.ts'],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-2' }
        },
        {
          id: 'edit-b',
          title: 'Edit B on Gemini',
          objective: 'Set b = 2',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/b.ts'],
          acceptanceCriteria: [],
          target: { provider: 'gemini', accountId: 'gemini-1' }
        },
        {
          id: 'review',
          title: 'Review on Claude',
          objective: 'Inspect results',
          role: 'research_readonly',
          dependsOn: ['edit-a', 'edit-b'],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'claude', accountId: 'claude-1' }
        }
      ]
    }

    const checkScript =
      "const fs=require('node:fs'); if (!fs.readFileSync('src/a.ts','utf8').includes('= 1') || !fs.readFileSync('src/b.ts','utf8').includes('= 2')) process.exit(1)"
    const started = coord.startRun({
      chatId: 'c1',
      cwd: dir,
      goal: plan.goal,
      plan,
      defaultVerificationCommands: ['npm test'],
      acceptanceChecks: [
        {
          id: 'verify-ab',
          label: 'Verify a=1 and b=2',
          source: 'project_setting',
          command: `node -e ${JSON.stringify(checkScript)}`
        }
      ],
      autoPromoteVerifiedEdits: true
    })
    assert.equal(started.id, 'run-1')
    const finalState = await coord.waitForRun('run-1')
    assert.equal(
      finalState?.status,
      'completed',
      JSON.stringify({
        error: finalState?.error,
        delivery: finalState?.delivery,
        results: finalState?.results
      })
    )
    assert.equal(finalState?.delivery?.verdict, 'delivered')
    assert.equal(Math.max(...activeConcurrency) >= 2, true)
    assert.equal(finalState?.results['edit-a']?.provider, 'codex')
    assert.equal(finalState?.results['edit-b']?.provider, 'gemini')
    assert.equal(finalState?.results['review']?.provider, 'claude')
    assert.equal(finalState?.verification?.passed, true)
    assert.equal(await readFile(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 1\n')
    assert.equal(await readFile(join(dir, 'src', 'b.ts'), 'utf8'), 'export const b = 2\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('OrchestratorCoordinator blocks downstream dependents and rejects unowned edits without mutating target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-fail-'))
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-orch-fail-stage-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'owned.ts'), 'export const o = 1\n')
    await writeFile(join(dir, 'src', 'secret.ts'), 'export const s = 1\n')
    await initCleanGitRepo(dir)

    const invoked: string[] = []
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      stagingRoot,
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      async runWorker(req) {
        invoked.push(req.task.id)
        if (req.task.id === 't1') {
          await writeFile(join(req.cwd, 'src', 'secret.ts'), 'tampered\n')
          return { ok: true, outputText: '{"status":"completed","summary":"edited"}' }
        }
        return { ok: true, outputText: '{"status":"completed","summary":"should not run"}' }
      }
    })

    const plan: OrchestrationPlan = {
      id: 'run-fail',
      goal: 'Test ownership enforcement',
      mode: 'delegated',
      reason: 'Test rollback',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 't1',
          title: 'Write outside ownedPaths',
          objective: 'Edit owned only',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/owned.ts'],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-1' }
        },
        {
          id: 't2',
          title: 'Dependent',
          objective: 'Depends on t1',
          role: 'research_readonly',
          dependsOn: ['t1'],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-1' }
        }
      ]
    }

    coord.startRun({ chatId: 'c1', cwd: dir, goal: plan.goal, plan })
    const finalState = await coord.waitForRun('run-fail')
    assert.equal(finalState?.status, 'failed')
    assert.equal(finalState?.results['t1']?.status, 'failed')
    assert.equal(finalState?.results['t2']?.status, 'blocked')
    assert.deepEqual(invoked, ['t1'])
    assert.equal(await readFile(join(dir, 'src', 'secret.ts'), 'utf8'), 'export const s = 1\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('OrchestratorCoordinator stamps rate-limit cooldown, discards failed worktree edits, and fails over cleanly within subscription pool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-rl-'))
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-orch-rl-stage-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 0\n')
    await initCleanGitRepo(dir)

    const sub1 = acct('codex-1', 'codex', 'Codex Sub 1')
    const sub2 = acct('codex-2', 'codex', 'Codex Sub 2')
    const apiAcct: ProviderAccountRecord = {
      ...acct('codex-api', 'codex', 'OpenAI API'),
      connectionMethod: 'api_key',
      billingKind: 'api_key'
    }
    const accounts = [sub1, sub2, apiAcct]
    const stamped: Array<{ accountId: string; resetAt: number }> = []
    const usedAccounts: string[] = []

    const plan: OrchestrationPlan = {
      id: 'run-rl',
      goal: 'Failover on 429',
      mode: 'delegated',
      reason: 'Pool failover',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 't1',
          title: 'Edit on pool',
          objective: 'Update a.ts',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/a.ts'],
          acceptanceCriteria: [],
          target: { provider: 'codex', agentName: 'pool-worker' }
        }
      ]
    }

    const coordWithRouting = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      stagingRoot,
      listAccounts: async () => accounts,
      getAgentRoutings: async () => ({
        'pool-worker.md': {
          provider: 'codex',
          accountMode: 'pool',
          accountPoolIds: ['codex-1', 'codex-2', 'codex-api'],
          allowPaidApiFallback: false
        }
      }),
      async markAccountRateLimited(accountId, resetAt, message) {
        stamped.push({ accountId, resetAt })
        const target = accounts.find((a) => a.id === accountId)
        if (target) target.rateLimit = { resetAt, message }
      },
      async runWorker(req) {
        usedAccounts.push(req.account.id)
        if (req.account.id === 'codex-1') {
          await writeFile(join(req.cwd, 'src', 'a.ts'), 'partial bad edit\n')
          return {
            ok: false,
            outputText: '',
            error: 'HTTP 429 rate limit exceeded',
            isRateLimit: true,
            rateLimitResetAt: Date.now() + 30_000
          }
        }
        await writeFile(join(req.cwd, 'src', 'a.ts'), 'export const a = 42\n')
        return {
          ok: true,
          outputText:
            '```json\n{"status":"completed","summary":"Succeeded on sub 2","changedFiles":["src/a.ts"],"verificationEvidence":[],"blockers":[],"handoffNotes":"ok"}\n```'
        }
      }
    })

    const checkScript =
      "const fs=require('node:fs'); if (!fs.readFileSync('src/a.ts','utf8').includes('= 42')) process.exit(1)"
    coordWithRouting.startRun({
      chatId: 'c1',
      cwd: dir,
      goal: plan.goal,
      plan,
      acceptanceChecks: [
        {
          id: 'check-42',
          label: 'Verify a === 42',
          source: 'project_setting',
          command: `node -e ${JSON.stringify(checkScript)}`
        }
      ],
      autoPromoteVerifiedEdits: true
    })
    const res = await coordWithRouting.waitForRun('run-rl')
    assert.equal(
      res?.status,
      'completed',
      JSON.stringify({ error: res?.error, delivery: res?.delivery, results: res?.results })
    )
    assert.deepEqual(usedAccounts, ['codex-1', 'codex-2'])
    assert.equal(stamped.length, 1)
    assert.equal(stamped[0]?.accountId, 'codex-1')
    assert.equal(res?.attemptHistory?.['t1']?.length, 2)
    assert.equal(await readFile(join(dir, 'src', 'a.ts'), 'utf8'), 'export const a = 42\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('OrchestratorCoordinator persists checkpoints and resumes paused runs without repeating completed waves', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-resume-'))
  const userDataDir = await mkdtemp(join(tmpdir(), 'mya-orch-userdata-'))
  try {
    await writeFile(join(dir, 'notes.md'), '# Notes\nline 2\n')
    const storeFile = join(userDataDir, 'orchestrations.json')
    const store = createOrchestrationStore(storeFile)
    const accounts = [acct('claude-1', 'claude', 'Fable')]
    const executedTasks: string[] = []

    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store,
      listAccounts: async () => accounts,
      async runWorker(req) {
        executedTasks.push(req.task.id)
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: `Ran ${req.task.id} building on t1`,
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: 'ok',
            auditEvidence: {
              inspectedPaths: ['notes.md'],
              basis: 'Synthesized wave 1 findings with notes.md',
              findings: [],
              predecessorRefs: ['t1']
            }
          })
        }
      }
    })

    const savedPlan: OrchestrationPlan = {
      id: 'run-saved',
      goal: 'Resume DAG cleanly',
      mode: 'delegated',
      reason: 'Two waves',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 't1',
          title: 'Wave 1',
          objective: 'Inspect',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'claude', accountId: 'claude-1' }
        },
        {
          id: 't2',
          title: 'Wave 2',
          objective: 'Follow up',
          role: 'research_readonly',
          dependsOn: ['t1'],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'claude', accountId: 'claude-1' }
        }
      ]
    }

    // Simulate a persisted interrupted run from a prior session with valid S3 authority and accepted t1.
    await store.saveRun({
      id: 'run-saved',
      chatId: 'c1',
      cwd: dir,
      status: 'running',
      startedAt: 100,
      formatVersion: 2,
      authority: {
        mode: 'allowlist',
        approvedCommands: [],
        cwdIdentity: canonicalIdentity(dir),
        planDigest: computePlanDigest(savedPlan, dir),
        taskBindingsDigest: computeTaskBindingsDigest(savedPlan),
        approvalRevision: 1
      },
      plan: savedPlan,
      taskStatuses: { t1: 'completed', t2: 'running' },
      results: {
        t1: {
          taskId: 't1',
          status: 'completed',
          summary: 'Done earlier',
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: 'wave1 context',
          durationMs: 10,
          accepted: true,
          auditEvidence: {
            inspectedPaths: ['notes.md'],
            basis: 'Checked notes.md',
            findings: []
          }
        }
      }
    })

    await coord.initFromStore()
    const recovered = coord.getRun('run-saved')
    assert.equal(recovered?.status, 'paused')

    await coord.resumeRun('run-saved')
    const finished = await coord.waitForRun('run-saved')
    assert.equal(finished?.status, 'completed')
    assert.deepEqual(executedTasks, ['t2'])
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(userDataDir, { recursive: true, force: true })
  }
})

test('OrchestratorCoordinator matches agentName by exact stem, isolates ownership violations, and blocks unapproved planner shell commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-sec-'))
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-orch-sec-stage-'))
  try {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'a.ts'), 'a=1\n')
    await writeFile(join(dir, 'src', 'b.ts'), 'b=1\n')
    await writeFile(join(dir, 'src', 'secret.ts'), 's=1\n')
    await initCleanGitRepo(dir)

    const usedAccounts: Record<string, string> = {}
    const executedCmds: string[] = []
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(3),
      stagingRoot,
      listAccounts: async () => [
        acct('claude-1', 'claude', 'Claude 1'),
        acct('codex-1', 'codex', 'Codex 1'),
        acct('codex-2', 'codex', 'Codex 2')
      ],
      getAgentRoutings: async () => ({
        '/agents/super-dev.md': {
          provider: 'codex',
          accountMode: 'specific',
          accountId: 'codex-2',
          allowPaidApiFallback: false
        },
        '/agents/dev.md': {
          provider: 'codex',
          accountMode: 'specific',
          accountId: 'codex-1',
          allowPaidApiFallback: false
        }
      }),
      runPlanner: async () =>
        JSON.stringify({
          mode: 'delegated',
          reason: 'Two edits + arbitrary command',
          invariants: [],
          verificationCommands: ['echo ALLOWED', 'rm -rf /evil'],
          tasks: [
            {
              id: 't1',
              title: 'Edit A',
              objective: 'Edit a.ts',
              role: 'workspace_edit',
              dependsOn: [],
              ownedPaths: ['src/a.ts'],
              acceptanceCriteria: [],
              target: { agentName: 'dev' }
            },
            {
              id: 't2',
              title: 'Edit B',
              objective: 'Edit b.ts',
              role: 'workspace_edit',
              dependsOn: [],
              ownedPaths: ['src/b.ts'],
              acceptanceCriteria: [],
              target: { provider: 'claude', accountId: 'claude-1' }
            }
          ]
        }),
      runWorker: async (req) => {
        usedAccounts[req.task.id] = req.account.id
        if (req.task.id === 't1') {
          await writeFile(join(req.cwd, 'src', 'a.ts'), 'a=2\n')
        } else {
          await writeFile(join(req.cwd, 'src', 'b.ts'), 'b=2\n')
          await writeFile(join(req.cwd, 'src', 'secret.ts'), 'hacked\n')
        }
        return {
          ok: true,
          outputText:
            '```json\n{"status":"completed","summary":"ok","changedFiles":[],"verificationEvidence":[],"blockers":[],"handoffNotes":""}\n```'
        }
      },
      runChecks: async (_cwd, cmds) => {
        executedCmds.push(...cmds)
        return {
          passed: true,
          checks: cmds.map((command) => ({ command, exitCode: 0, passed: true, outputTail: '' }))
        }
      }
    })

    const run = coord.startRun({
      chatId: 'c-sec',
      cwd: dir,
      goal: 'Test security invariants',
      requireApproval: false,
      defaultVerificationCommands: ['echo ALLOWED']
    })
    const finished = await coord.waitForRun(run.id)

    // 1. Exact stem matching: 'dev' resolves to /agents/dev.md (codex-1), NOT super-dev.md (codex-2)
    assert.equal(usedAccounts['t1'], 'codex-1')
    // 2. Private worktree isolation: t1 succeeded in its worktree, t2 failed unowned write, target checkout untouched
    assert.equal(await readFile(join(dir, 'src', 'secret.ts'), 'utf8'), 's=1\n')
    assert.equal(await readFile(join(dir, 'src', 'a.ts'), 'utf8'), 'a=1\n')
    assert.equal(finished?.results['t1']?.status, 'completed')
    assert.equal(finished?.results['t2']?.status, 'failed')
    // 3. Unapproved planner shell command 'rm -rf /evil' was NEVER passed to runChecks
    assert.deepEqual(executedCmds, ['echo ALLOWED'])
    assert.equal(finished?.verification?.passed, false)
    assert.equal(
      finished?.verification?.checks.some(
        (c) => c.command === 'rm -rf /evil' && !c.passed && c.exitCode === -1
      ),
      true
    )
    assert.equal(finished?.status, 'failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('OrchestratorCoordinator applies workerDefaultConfig and per-task approveRun overrides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-override-'))
  try {
    await writeFile(join(dir, 'README.md'), 'hello\n')
    const seen: Record<string, { provider: string; accountId: string; modelId: string | null }> = {}
    let awaitingResolve: (() => void) | null = null
    const awaitingApproval = new Promise<void>((r) => {
      awaitingResolve = r
    })

    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(3),
      listAccounts: async () => [
        acct('claude-1', 'claude', 'Claude 1'),
        acct('codex-1', 'codex', 'Codex 1'),
        acct('gemini-1', 'gemini', 'Gemini 1')
      ],
      emitState: (st) => {
        if (st.status === 'awaiting_approval') awaitingResolve?.()
      },
      runPlanner: async () =>
        JSON.stringify({
          mode: 'delegated',
          reason: 'Two tasks',
          invariants: [],
          verificationCommands: [],
          tasks: [
            {
              id: 't1',
              title: 'Task 1',
              objective: 'Default worker model',
              role: 'research_readonly',
              dependsOn: [],
              ownedPaths: [],
              acceptanceCriteria: []
            },
            {
              id: 't2',
              title: 'Task 2',
              objective: 'Overridden worker model',
              role: 'research_readonly',
              dependsOn: [],
              ownedPaths: [],
              acceptanceCriteria: []
            }
          ]
        }),
      runWorker: async (req) => {
        seen[req.task.id] = {
          provider: req.provider,
          accountId: req.account.id,
          modelId: req.modelId
        }
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'ok',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['README.md'],
              basis: 'Read README.md',
              findings: []
            }
          })
        }
      }
    })

    const run = coord.startRun({
      chatId: 'c-ov',
      cwd: dir,
      goal: 'Test manual executor models',
      requireApproval: true,
      orchestratorConfig: {
        provider: 'claude',
        accountMode: 'specific',
        accountId: 'claude-1',
        modelId: 'opus',
        allowPaidApiFallback: false
      },
      workerDefaultConfig: {
        provider: 'codex',
        accountMode: 'specific',
        accountId: 'codex-1',
        modelId: 'codex:gpt-5.3-codex',
        allowPaidApiFallback: false
      }
    })

    await awaitingApproval
    const approved = coord.approveRun(run.id, {
      t2: { provider: 'gemini', accountId: 'gemini-1', modelId: 'gemini:gemini-2.5-pro' }
    })
    assert.equal(approved, true)

    const finished = await coord.waitForRun(run.id)
    assert.equal(finished?.status, 'completed')
    assert.deepEqual(seen['t1'], {
      provider: 'codex',
      accountId: 'codex-1',
      modelId: 'codex:gpt-5.3-codex'
    })
    assert.deepEqual(seen['t2'], {
      provider: 'gemini',
      accountId: 'gemini-1',
      modelId: 'gemini:gemini-2.5-pro'
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

interface FakeClock {
  now: () => number
  advance: (ms: number) => number
  set: (ms: number) => number
}

function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
  let current = startMs
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
      return current
    },
    set: (ms: number) => {
      current = ms
      return current
    }
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface FeatureFixture {
  projectDir: string
  acceptanceDir: string
  acceptanceTestPath: string
  baselineHead: string
  runExternalAcceptance: (dir?: string) => Promise<{ exitCode: number; output: string }>
  cleanup: () => Promise<void>
}

async function createFeatureFixture(): Promise<FeatureFixture> {
  const projectDir = await mkdtemp(join(tmpdir(), 'mya-s0-feature-'))
  const acceptanceDir = await mkdtemp(join(tmpdir(), 'mya-s0-accept-'))
  const acceptanceTestPath = join(acceptanceDir, 'acceptance.test.mjs')

  await mkdir(join(projectDir, 'src'), { recursive: true })
  await mkdir(join(projectDir, 'test'), { recursive: true })

  await writeFile(
    join(projectDir, 'src', 'math.ts'),
    ['export function add(a: number, b: number): number {', '  return a + b', '}', ''].join('\n')
  )
  await writeFile(
    join(projectDir, 'src', 'format.ts'),
    ['export function formatTitle(label: string): string {', '  return label.trim()', '}', ''].join('\n')
  )
  await writeFile(
    join(projectDir, 'test', 'baseline.test.mjs'),
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { add } from '../src/math.ts'",
      "import { formatTitle } from '../src/format.ts'",
      '',
      "test('add sums two numbers', () => {",
      '  assert.equal(add(2, 3), 5)',
      '})',
      '',
      "test('formatTitle trims surrounding whitespace', () => {",
      "  assert.equal(formatTitle('  hello  '), 'hello')",
      '})',
      ''
    ].join('\n')
  )

  const baselineHead = await initCleanGitRepo(projectDir, 'baseline')

  await writeFile(
    acceptanceTestPath,
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { join } from 'node:path'",
      "import { pathToFileURL } from 'node:url'",
      '',
      'const targetDir = process.env.MYA_FIXTURE_DIR || process.cwd()',
      '',
      "test('acceptance: clamp and formatPercent exports and boundaries', async () => {",
      "  const mathMod = await import(pathToFileURL(join(targetDir, 'src', 'math.ts')).href)",
      "  const formatMod = await import(pathToFileURL(join(targetDir, 'src', 'format.ts')).href)",
      "  assert.equal(typeof mathMod.clamp, 'function', 'clamp export must exist')",
      "  assert.equal(typeof formatMod.formatPercent, 'function', 'formatPercent export must exist')",
      '  assert.equal(mathMod.clamp(5, 0, 10), 5)',
      '  assert.equal(mathMod.clamp(-3, 0, 10), 0)',
      '  assert.equal(mathMod.clamp(15, 0, 10), 10)',
      '  assert.equal(mathMod.clamp(0, 0, 0), 0)',
      "  assert.equal(formatMod.formatPercent(0), '0%')",
      "  assert.equal(formatMod.formatPercent(0.25), '25%')",
      "  assert.equal(formatMod.formatPercent(1), '100%')",
      "  assert.equal(formatMod.formatPercent(0.125, 1), '12.5%')",
      '})',
      ''
    ].join('\n')
  )

  return {
    projectDir,
    acceptanceDir,
    acceptanceTestPath,
    baselineHead,
    async runExternalAcceptance(dir = projectDir): Promise<{ exitCode: number; output: string }> {
      const cleanEnv = { ...process.env, MYA_FIXTURE_DIR: dir }
      delete cleanEnv['NODE_TEST_CONTEXT']
      try {
        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          ['--test', '--test-reporter=spec', acceptanceTestPath],
          {
            cwd: acceptanceDir,
            env: cleanEnv
          }
        )
        return { exitCode: 0, output: `${stdout}\n${stderr}`.trim() }
      } catch (err) {
        const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string }
        const exitCode = typeof e.code === 'number' ? e.code : 1
        const output = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim()
        return { exitCode, output }
      }
    },
    async cleanup(): Promise<void> {
      await rm(projectDir, { recursive: true, force: true })
      await rm(acceptanceDir, { recursive: true, force: true })
    }
  }
}

interface AuditFixture {
  projectDir: string
  expectedFile: string
  defectDescription: string
  cleanup: () => Promise<void>
}

async function createAuditFixture(): Promise<AuditFixture> {
  const projectDir = await mkdtemp(join(tmpdir(), 'mya-s0-audit-'))
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await mkdir(join(projectDir, 'test'), { recursive: true })

  await writeFile(
    join(projectDir, 'src', 'currency.ts'),
    [
      "export function formatCurrency(amount: number, symbol = '$'): string {",
      "  if (!amount) return ''",
      '  const fixed = Math.abs(amount).toFixed(2)',
      '  return amount < 0 ? `-${symbol}${fixed}` : `${symbol}${fixed}`',
      '}',
      ''
    ].join('\n')
  )
  await writeFile(
    join(projectDir, 'test', 'currency.test.mjs'),
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { formatCurrency } from '../src/currency.ts'",
      '',
      "test('formatCurrency formats positive amounts', () => {",
      "  assert.equal(formatCurrency(12.5), '$12.50')",
      '})',
      ''
    ].join('\n')
  )

  return {
    projectDir,
    expectedFile: 'src/currency.ts',
    defectDescription: 'formatCurrency(0) returns empty string instead of "$0.00"',
    async cleanup(): Promise<void> {
      await rm(projectDir, { recursive: true, force: true })
    }
  }
}

test('S0.1: intention-only worker text does not become completed and triggers 0 downstream dependent invocations', async () => {
  const fixture = await createAuditFixture()
  const clock = createFakeClock(1_000)
  const invokedTasks: string[] = []
  try {
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      now: clock.now,
      listAccounts: async () => [acct('gemini-1', 'gemini', 'Gemini 1')],
      async runWorker(req) {
        invokedTasks.push(req.task.id)
        clock.advance(50)
        if (req.task.id === 'audit') {
          return {
            ok: true,
            outputText: `I will now inspect ${fixture.expectedFile} and summarize any formatting bugs I find.`
          }
        }
        return {
          ok: true,
          outputText:
            '```json\n{"status":"completed","summary":"Synthesized findings","changedFiles":[],"verificationEvidence":[],"blockers":[],"handoffNotes":"ok"}\n```'
        }
      }
    })

    const plan: OrchestrationPlan = {
      id: 's0-1',
      goal: `Audit ${fixture.expectedFile} for zero-value formatting bugs`,
      mode: 'delegated',
      reason: 'Audit then synthesize',
      invariants: ['Read-only audit'],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'audit',
          title: 'Audit currency formatting',
          objective: `Inspect ${fixture.expectedFile}`,
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: [],
          acceptanceCriteria: ['Report file path and defect'],
          relevantFiles: [fixture.expectedFile],
          target: { provider: 'gemini', accountId: 'gemini-1' }
        },
        {
          id: 'synthesize',
          title: 'Synthesize audit',
          objective: 'Consolidate audit findings',
          role: 'research_readonly',
          dependsOn: ['audit'],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'gemini', accountId: 'gemini-1' }
        }
      ]
    }

    coord.startRun({ chatId: 'c-s0-1', cwd: fixture.projectDir, goal: plan.goal, plan })
    const finalState = await coord.waitForRun('s0-1')
    assert.notEqual(finalState?.results['audit']?.status, 'completed')
    assert.equal(finalState?.results['audit']?.status, 'unverified')
    assert.deepEqual(invokedTasks, ['audit'])
    assert.equal(finalState?.results['synthesize']?.status, 'blocked')
    assert.equal(finalState?.status, 'failed')
  } finally {
    await fixture.cleanup()
  }
})

test('S0.2: invalid status in worker JSON becomes unverified and causes the overall run to fail', async () => {
  const fixture = await createAuditFixture()
  const clock = createFakeClock(2_000)
  try {
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      now: clock.now,
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      async runWorker() {
        clock.advance(25)
        return {
          ok: true,
          outputText: `\`\`\`json\n{"status":"almost_done","summary":"Checked ${fixture.expectedFile}: ${fixture.defectDescription}","changedFiles":[],"verificationEvidence":[],"blockers":[],"handoffNotes":""}\n\`\`\``
        }
      }
    })

    const plan: OrchestrationPlan = {
      id: 's0-2',
      goal: `Audit ${fixture.expectedFile}`,
      mode: 'delegated',
      reason: 'Single read-only audit',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'audit',
          title: 'Audit currency',
          objective: `Inspect ${fixture.expectedFile}`,
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: [],
          acceptanceCriteria: [],
          relevantFiles: [fixture.expectedFile],
          target: { provider: 'codex', accountId: 'codex-1' }
        }
      ]
    }

    coord.startRun({ chatId: 'c-s0-2', cwd: fixture.projectDir, goal: plan.goal, plan })
    const finalState = await coord.waitForRun('s0-2')
    assert.equal(finalState?.results['audit']?.status, 'unverified')
    assert.notEqual(finalState?.results['audit']?.status, 'completed')
    assert.equal(finalState?.status, 'failed')
  } finally {
    await fixture.cleanup()
  }
})

test('S0.3: aborted worker returning ok with empty output becomes cancelled and emits one stopped/cancelled lifecycle end event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-s0-abort-'))
  const clock = createFakeClock(3_000)
  const workerEntered = createDeferred<void>()
  const releaseWorker = createDeferred<void>()
  const lifecycleEvents: Array<{
    phase: 'start' | 'end'
    task: OrchestrationTaskSpec
    result?: TaskResult
  }> = []

  try {
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      now: clock.now,
      listAccounts: async () => [acct('claude-1', 'claude', 'Claude 1')],
      onTaskLifecycle(ev) {
        lifecycleEvents.push({ phase: ev.phase, task: ev.task, result: ev.result })
      },
      async runWorker() {
        workerEntered.resolve()
        await releaseWorker.promise
        clock.advance(100)
        return { ok: true, outputText: '' }
      }
    })

    const plan: OrchestrationPlan = {
      id: 's0-3',
      goal: 'Cancel active worker cleanly',
      mode: 'delegated',
      reason: 'Cancellation test',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 't1',
          title: 'Long running check',
          objective: 'Inspect project',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'claude', accountId: 'claude-1' }
        }
      ]
    }

    coord.startRun({ chatId: 'c-s0-3', cwd: dir, goal: plan.goal, plan })
    await workerEntered.promise
    assert.equal(coord.cancelRun('s0-3'), true)
    releaseWorker.resolve()

    const finalState = await coord.waitForRun('s0-3')
    const endEvents = lifecycleEvents.filter((e) => e.phase === 'end')

    assert.equal(finalState?.status, 'cancelled')
    assert.equal(finalState?.results['t1']?.status, 'cancelled')
    assert.notEqual(finalState?.results['t1']?.summary, '(no output)')
    assert.equal(endEvents.length, 1)
    assert.equal(endEvents[0]?.result?.status, 'cancelled')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('S0.4: workspace_edit worker returning completed JSON with zero actual workspace file changes does not satisfy the task or run', async () => {
  const fixture = await createFeatureFixture()
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-s0-4-stage-'))
  const clock = createFakeClock(4_000)
  try {
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      stagingRoot,
      now: clock.now,
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      async runWorker() {
        clock.advance(40)
        return {
          ok: true,
          outputText:
            '```json\n{"status":"completed","summary":"Added clamp to src/math.ts","changedFiles":["src/math.ts"],"verificationEvidence":[],"blockers":[],"handoffNotes":"clamp ready"}\n```'
        }
      }
    })

    const plan: OrchestrationPlan = {
      id: 's0-4',
      goal: 'Implement clamp in src/math.ts',
      mode: 'delegated',
      reason: 'Edit math module',
      invariants: ['Preserve existing add export'],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'edit-math',
          title: 'Add clamp export',
          objective: 'Implement clamp(value, min, max) in src/math.ts',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/math.ts'],
          acceptanceCriteria: ['src/math.ts exports clamp'],
          target: { provider: 'codex', accountId: 'codex-1' }
        }
      ]
    }

    coord.startRun({ chatId: 'c-s0-4', cwd: fixture.projectDir, goal: plan.goal, plan })
    const finalState = await coord.waitForRun('s0-4')
    assert.equal(finalState?.results['edit-math']?.status, 'unverified')
    assert.notEqual(finalState?.results['edit-math']?.status, 'completed')
    assert.equal(finalState?.status, 'failed')
  } finally {
    await fixture.cleanup()
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('S0.5: planner returning direct mode for an explicit coding/edit goal does not silently mark the run completed', async () => {
  const fixture = await createFeatureFixture()
  const clock = createFakeClock(5_000)
  try {
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      now: clock.now,
      listAccounts: async () => [acct('claude-1', 'claude', 'Claude 1')],
      async runPlanner() {
        clock.advance(30)
        return JSON.stringify({
          mode: 'direct',
          reason: 'I can explain how to implement clamp and formatPercent directly.',
          invariants: [],
          verificationCommands: [],
          tasks: []
        })
      },
      async runWorker() {
        throw new Error('No worker should run in direct mode')
      }
    })

    const run = coord.startRun({
      chatId: 'c-s0-5',
      cwd: fixture.projectDir,
      goal: 'Implement clamp in src/math.ts and formatPercent in src/format.ts',
      requireApproval: false
    })
    const finalState = await coord.waitForRun(run.id)
    assert.notEqual(finalState?.status, 'completed')
    assert.equal(finalState?.status, 'failed')
    assert.equal(Boolean(finalState?.modeChangeRequired), true)
  } finally {
    await fixture.cleanup()
  }
})

test('S0.6: green baseline tests on untouched checkout with missing exports fail feature delivery against external acceptance', async () => {
  const fixture = await createFeatureFixture()
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-s0-6-stage-'))
  const clock = createFakeClock(6_000)
  try {
    const baselineCmd = 'node --test --test-reporter=spec test/baseline.test.mjs'
    const cleanEnv = { ...process.env }
    delete cleanEnv['NODE_TEST_CONTEXT']
    const baselineRaw = await execFileAsync(
      process.execPath,
      ['--test', '--test-reporter=spec', 'test/baseline.test.mjs'],
      { cwd: fixture.projectDir, env: cleanEnv }
    )
    assert.match(baselineRaw.stdout, /ℹ tests 2/)
    assert.match(baselineRaw.stdout, /ℹ pass 2/)
    assert.match(baselineRaw.stdout, /ℹ fail 0/)

    const baselineCheck = await runVerificationChecks(fixture.projectDir, [baselineCmd])
    assert.equal(baselineCheck.passed, true)
    assert.equal(baselineCheck.checks[0]?.exitCode, 0)

    const externalBefore = await fixture.runExternalAcceptance()
    assert.notEqual(externalBefore.exitCode, 0)

    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      stagingRoot,
      now: clock.now,
      listAccounts: async () => [
        acct('codex-1', 'codex', 'Codex 1'),
        acct('gemini-1', 'gemini', 'Gemini 1')
      ],
      async runWorker(req) {
        clock.advance(25)
        return {
          ok: true,
          outputText: `\`\`\`json\n{"status":"completed","summary":"Reviewed ${req.task.ownedPaths.join(', ')}","changedFiles":[],"verificationEvidence":["baseline ok"],"blockers":[],"handoffNotes":""}\n\`\`\``
        }
      }
    })

    const plan: OrchestrationPlan = {
      id: 's0-6',
      goal: 'Implement clamp in src/math.ts and formatPercent in src/format.ts',
      mode: 'delegated',
      reason: 'Two-module feature delivery',
      invariants: ['Preserve baseline tests'],
      verificationCommands: [baselineCmd],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'edit-math',
          title: 'Implement clamp',
          objective: 'Export clamp from src/math.ts',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/math.ts'],
          acceptanceCriteria: ['Export clamp(value, min, max)'],
          target: { provider: 'codex', accountId: 'codex-1' }
        },
        {
          id: 'edit-format',
          title: 'Implement formatPercent',
          objective: 'Export formatPercent from src/format.ts',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/format.ts'],
          acceptanceCriteria: ['Export formatPercent(ratio, decimals)'],
          target: { provider: 'gemini', accountId: 'gemini-1' }
        }
      ]
    }

    coord.startRun({
      chatId: 'c-s0-6',
      cwd: fixture.projectDir,
      goal: plan.goal,
      plan,
      defaultVerificationCommands: [baselineCmd]
    })
    const finalState = await coord.waitForRun('s0-6')

    assert.equal(finalState?.verification?.passed, true)
    assert.equal(finalState?.delivery?.verdict, 'not_delivered')
    assert.equal(finalState?.delivery?.commandPassedCount, 1)
    assert.equal(finalState?.delivery?.appliedCount, 0)
    assert.equal(finalState?.status, 'failed')
  } finally {
    await fixture.cleanup()
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('S1: separates finalResponseText from progress outputText and enforces one terminal outcome/Inbox event on late worker finish', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-s1-final-'))
  try {
    await writeFile(join(dir, 'index.ts'), 'export const x = 1\n')

    // Case 1: finalResponseText is empty even though outputText has progress JSON -> unverified.
    const coord1 = createOrchestratorCoordinator({
      pool: new ExecutionPool(1),
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      runWorker: async () => ({
        ok: true,
        outputText: '```json\n{"status":"completed","summary":"progress only"}\n```',
        finalResponseText: ''
      })
    })
    const run1 = coord1.startRun({
      chatId: 'c-s1-a',
      cwd: dir,
      goal: 'Inspect index.ts',
      plan: {
        id: 's1-empty-final',
        goal: 'Inspect index.ts',
        mode: 'delegated',
        reason: 'audit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 't1',
            title: 'Inspect',
            objective: 'Inspect index.ts',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'codex', accountId: 'codex-1' }
          }
        ]
      }
    })
    const s1 = await coord1.waitForRun(run1.id)
    assert.equal(s1?.results['t1']?.status, 'unverified')
    assert.equal(s1?.status, 'failed')

    // Case 2: cancelRunAsync drains with timeout while hung worker resolves late -> 1 end event, never resurrected!
    const workerStarted = createDeferred<void>()
    const releaseLate = createDeferred<void>()
    const endEvents: Array<{ attemptId: string; status: string }> = []
    const coord2 = createOrchestratorCoordinator({
      pool: new ExecutionPool(1),
      listAccounts: async () => [acct('claude-1', 'claude', 'Claude 1')],
      onTaskLifecycle(ev) {
        if (ev.phase === 'end' && ev.result) {
          endEvents.push({ attemptId: ev.attemptId, status: ev.result.status })
        }
      },
      runWorker: async () => {
        workerStarted.resolve()
        await releaseLate.promise
        return {
          ok: true,
          finalResponseText: JSON.stringify({
            status: 'completed',
            summary: 'Late completion should be ignored',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['index.ts'],
              basis: 'Read index.ts',
              findings: []
            }
          }),
          outputText: ''
        }
      }
    })

    const run2 = coord2.startRun({
      chatId: 'c-s1-b',
      cwd: dir,
      goal: 'Inspect index.ts',
      plan: {
        id: 's1-late-cancel',
        goal: 'Inspect index.ts',
        mode: 'delegated',
        reason: 'audit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 't1',
            title: 'Inspect',
            objective: 'Inspect index.ts',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'claude', accountId: 'claude-1' }
          }
        ]
      }
    })

    await workerStarted.promise
    await coord2.cancelRunAsync(run2.id, 30)
    releaseLate.resolve()
    await new Promise((r) => setTimeout(r, 30))

    const s2 = coord2.getRun(run2.id)
    assert.equal(s2?.status, 'cancelled')
    assert.equal(s2?.results['t1']?.status, 'cancelled')
    assert.equal(Boolean(s2?.cleanupRequiredReason), true)
    assert.equal(endEvents.length, 1)
    assert.equal(endEvents[0]?.status, 'cancelled')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('S1: fabricated read-only evidence is rejected as unverified with zero dependent invocations; real evidence is accepted', async () => {
  const fixture = await createAuditFixture()
  try {
    const invokedBad: string[] = []
    const coordBad = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      listAccounts: async () => [acct('gemini-1', 'gemini', 'Gemini 1')],
      runWorker: async (req) => {
        invokedBad.push(req.task.id)
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Found defect',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['src/currency.ts'],
              findings: [
                {
                  path: 'src/currency.ts',
                  observation: 'Bug at line 999',
                  evidenceRef: 'L999'
                }
              ]
            }
          })
        }
      }
    })

    coordBad.startRun({
      chatId: 'c-ro-bad',
      cwd: fixture.projectDir,
      goal: 'Audit currency formatting',
      plan: {
        id: 's1-ro-bad',
        goal: 'Audit',
        mode: 'delegated',
        reason: 'Audit then synthesize',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 'audit',
            title: 'Audit',
            objective: 'Inspect src/currency.ts',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: ['src/currency.ts'],
            acceptanceCriteria: [],
            target: { provider: 'gemini', accountId: 'gemini-1' }
          },
          {
            id: 'synth',
            title: 'Synthesize',
            objective: 'Combine',
            role: 'research_readonly',
            dependsOn: ['audit'],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'gemini', accountId: 'gemini-1' }
          }
        ]
      }
    })
    const badRes = await coordBad.waitForRun('s1-ro-bad')
    assert.equal(badRes?.results['audit']?.status, 'unverified')
    assert.equal(badRes?.results['synth']?.status, 'blocked')
    assert.deepEqual(invokedBad, ['audit'])

    const coordGood = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      listAccounts: async () => [acct('gemini-1', 'gemini', 'Gemini 1')],
      runWorker: async (req) => {
        if (req.task.id === 'audit') {
          return {
            ok: true,
            outputText: JSON.stringify({
              status: 'completed',
              summary: 'Found zero formatting defect',
              changedFiles: [],
              verificationEvidence: [],
              blockers: [],
              handoffNotes: 'Line 2 returns empty string for 0',
              auditEvidence: {
                inspectedPaths: ['src/currency.ts'],
                findings: [
                  {
                    path: 'src/currency.ts',
                    observation: 'if (!amount) returns empty string for 0',
                    evidenceRef: 'L2'
                  }
                ]
              }
            })
          }
        }
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Synthesized audit finding',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['src/currency.ts'],
              basis: 'Synthesized accepted audit task findings',
              findings: [],
              predecessorRefs: ['audit']
            }
          })
        }
      }
    })
    coordGood.startRun({
      chatId: 'c-ro-good',
      cwd: fixture.projectDir,
      goal: 'Audit currency formatting',
      plan: {
        id: 's1-ro-good',
        goal: 'Audit',
        mode: 'delegated',
        reason: 'Audit then synthesize',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 'audit',
            title: 'Audit',
            objective: 'Inspect src/currency.ts',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: ['src/currency.ts'],
            acceptanceCriteria: [],
            target: { provider: 'gemini', accountId: 'gemini-1' }
          },
          {
            id: 'synth',
            title: 'Synthesize',
            objective: 'Combine',
            role: 'research_readonly',
            dependsOn: ['audit'],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'gemini', accountId: 'gemini-1' }
          }
        ]
      }
    })
    const goodRes = await coordGood.waitForRun('s1-ro-good')
    assert.equal(goodRes?.status, 'completed')
    assert.equal(goodRes?.results['audit']?.accepted, true)
    assert.equal(goodRes?.results['synth']?.accepted, true)
  } finally {
    await fixture.cleanup()
  }
})

test('S3: supplied-plan auto-command rejection executes ZERO host commands and approveRunChecked rejects stale digest/revision', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-s3-auth-'))
  try {
    await writeFile(join(dir, 'readme.txt'), 'ok\n')
    const executedCmds: string[] = []

    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      runWorker: async () => ({
        ok: true,
        outputText: JSON.stringify({
          status: 'completed',
          summary: 'Inspected readme',
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: '',
          auditEvidence: {
            inspectedPaths: ['readme.txt'],
            basis: 'Read readme.txt',
            findings: []
          }
        })
      }),
      runChecks: async (_cwd, cmds) => {
        executedCmds.push(...cmds)
        return { passed: true, checks: [] }
      }
    })

    // 1. Supplied plan with unapproved verificationCommands when defaultVerificationCommands is empty -> ZERO host invocations!
    const suppliedPlan: OrchestrationPlan = {
      id: 's3-supplied-reject',
      goal: 'Audit readme',
      mode: 'delegated',
      reason: 'Audit',
      invariants: [],
      verificationCommands: ['node -e "process.exit(0)"'],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 't1',
          title: 'Audit',
          objective: 'Inspect',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-1' }
        }
      ]
    }
    coord.startRun({
      chatId: 'c-s3-1',
      cwd: dir,
      goal: suppliedPlan.goal,
      plan: suppliedPlan,
      requireApproval: false
    })
    const res1 = await coord.waitForRun('s3-supplied-reject')
    assert.equal(executedCmds.length, 0)
    assert.equal(res1?.status, 'failed')
    assert.equal(res1?.verification?.passed, false)
    assert.equal(res1?.verification?.checks[0]?.exitCode, -1)

    // 2. approveRunChecked rejects stale digest & stale revision, accepts matching digest & revision
    let awaitingResolve!: () => void
    const awaiting = new Promise<void>((r) => {
      awaitingResolve = r
    })
    const coord2 = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      emitState: (st) => {
        if (st.status === 'awaiting_approval') awaitingResolve()
      },
      runWorker: async () => ({
        ok: true,
        outputText: JSON.stringify({
          status: 'completed',
          summary: 'Done',
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: '',
          auditEvidence: {
            inspectedPaths: ['readme.txt'],
            basis: 'Checked readme.txt',
            findings: []
          }
        })
      }),
      runChecks: async (_cwd, cmds) => {
        executedCmds.push(...cmds)
        return {
          passed: true,
          checks: cmds.map((c) => ({ command: c, exitCode: 0, passed: true, outputTail: '' }))
        }
      }
    })
    const reviewedPlan: OrchestrationPlan = {
      ...suppliedPlan,
      id: 's3-reviewed'
    }
    const startSnap = coord2.startRun({
      chatId: 'c-s3-2',
      cwd: dir,
      goal: reviewedPlan.goal,
      plan: reviewedPlan,
      requireApproval: true
    })
    await awaiting

    const badDigest = coord2.approveRunChecked('s3-reviewed', {
      expectedPlanDigest: 'stale-digest'
    })
    assert.equal(badDigest.ok, false)

    const badRev = coord2.approveRunChecked('s3-reviewed', {
      approvalRevision: 99
    })
    assert.equal(badRev.ok, false)

    const goodApprove = coord2.approveRunChecked('s3-reviewed', {
      expectedPlanDigest: startSnap.authority!.planDigest,
      approvalRevision: startSnap.authority!.approvalRevision
    })
    assert.equal(goodApprove.ok, true)

    const res2 = await coord2.waitForRun('s3-reviewed')
    assert.equal(res2?.status, 'completed')
    assert.deepEqual(executedCmds, ['node -e "process.exit(0)"'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('S3: interruption drill across lifecycle points and double reopen preserves wave 1, completes wave 2, and emits 1 Inbox record per attempt', async () => {
  const fixture = await createFeatureFixture()
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-s3-int-stage-'))
  const userDataDir = await mkdtemp(join(tmpdir(), 'mya-s3-int-store-'))
  const w2Gate = createDeferred<void>()
  let coord1Ref: ReturnType<typeof createOrchestratorCoordinator> | null = null
  try {
    const store = createOrchestrationStore(join(userDataDir, 'orch.json'))
    const accounts = [acct('codex-1', 'codex', 'Codex 1')]

    const twoWavePlan: OrchestrationPlan = {
      id: 's3-drill',
      goal: 'Implement clamp then verify in wave 2',
      mode: 'delegated',
      reason: 'Two waves',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'w1',
          title: 'Wave 1 edit',
          objective: 'Add clamp to src/math.ts',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/math.ts'],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-1' }
        },
        {
          id: 'w2',
          title: 'Wave 2 review',
          objective: 'Review math.ts',
          role: 'research_readonly',
          dependsOn: ['w1'],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-1' }
        }
      ]
    }

    // 1. Pre-dispatch interruption while awaiting_approval -> reopen -> still awaiting_approval, cannot bypass approval
    let awaitingResolve!: () => void
    const awaiting = new Promise<void>((r) => {
      awaitingResolve = r
    })
    const coordA = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store,
      stagingRoot,
      listAccounts: async () => accounts,
      emitState: (st) => {
        if (st.status === 'awaiting_approval') awaitingResolve()
      },
      runWorker: async () => {
        throw new Error('Should not run before approval')
      }
    })
    coordA.startRun({
      chatId: 'c-drill',
      cwd: fixture.projectDir,
      goal: twoWavePlan.goal,
      plan: twoWavePlan,
      requireApproval: true
    })
    await awaiting
    await coordA.flushCheckpoints()

    const coordB = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store,
      stagingRoot,
      listAccounts: async () => accounts,
      runWorker: async () => ({ ok: true, outputText: '{}' })
    })
    await coordB.initFromStore()
    const resumedBeforeApprove = await coordB.resumeRun('s3-drill')
    assert.equal(resumedBeforeApprove?.status, 'awaiting_approval')
    assert.equal(coordB.cancelRun('s3-drill'), true)
    await coordB.flushCheckpoints()

    // 2. Interruption during Wave 2 execution after Wave 1 committed durably, reopened twice
    const w2Entered = createDeferred<void>()
    const invoked1: string[] = []
    const inboxEndEvents: Array<{ taskId: string; attemptId: string; status: string }> = []

    const plan2: OrchestrationPlan = { ...twoWavePlan, id: 's3-drill-2' }
    const coord1 = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store,
      stagingRoot,
      listAccounts: async () => accounts,
      onTaskLifecycle(ev) {
        if (ev.phase === 'end' && ev.result) {
          inboxEndEvents.push({
            taskId: ev.task.id,
            attemptId: ev.attemptId,
            status: ev.result.status
          })
        }
      },
      runWorker: async (req) => {
        invoked1.push(req.task.id)
        if (req.task.id === 'w1') {
          await writeFile(
            join(req.cwd, 'src', 'math.ts'),
            'export function add(a: number, b: number) { return a + b }\nexport function clamp(v: number, min: number, max: number) { return Math.min(max, Math.max(min, v)) }\n'
          )
          return {
            ok: true,
            outputText:
              '```json\n{"status":"completed","summary":"Added clamp","changedFiles":["src/math.ts"],"verificationEvidence":[],"blockers":[],"handoffNotes":"clamp ok"}\n```'
          }
        }
        w2Entered.resolve()
        await w2Gate.promise
        return { ok: true, outputText: '' }
      }
    })

    coord1Ref = coord1
    coord1.startRun({
      chatId: 'c-drill-2',
      cwd: fixture.projectDir,
      goal: plan2.goal,
      plan: plan2
    })
    await w2Entered.promise
    await coord1.flushCheckpoints()
    // Simulate process close before w2 completes: reopen #1 (do not resolve w2Gate in coord1).
    const invoked2: string[] = []
    const coordReopen1 = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store,
      stagingRoot,
      listAccounts: async () => accounts,
      runWorker: async (req) => {
        invoked2.push(req.task.id)
        return { ok: true, outputText: '' }
      }
    })
    await coordReopen1.initFromStore()
    assert.equal(coordReopen1.getRun('s3-drill-2')?.status, 'paused')
    assert.equal(coordReopen1.getRun('s3-drill-2')?.results['w1']?.accepted, true)

    // Reopen #2 before resuming, then resume & finish Wave 2
    const coordReopen2 = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store,
      stagingRoot,
      listAccounts: async () => accounts,
      onTaskLifecycle(ev) {
        if (ev.phase === 'end' && ev.result) {
          inboxEndEvents.push({
            taskId: ev.task.id,
            attemptId: ev.attemptId,
            status: ev.result.status
          })
        }
      },
      runWorker: async (req) => {
        invoked2.push(req.task.id)
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Wave 2 verified clamp from w1',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['src/math.ts'],
              basis: 'Checked src/math.ts and w1 handoff',
              findings: [],
              predecessorRefs: ['w1']
            }
          })
        }
      }
    })
    await coordReopen2.initFromStore()
    await coordReopen2.resumeRun('s3-drill-2')
    const resumedDone = await coordReopen2.waitForRun('s3-drill-2')

    // Wave 1 preserved without re-running; Wave 2 ran accurately; staged for review (paused)
    assert.deepEqual(invoked1, ['w1', 'w2'])
    assert.deepEqual(invoked2, ['w2'])
    assert.equal(resumedDone?.status, 'paused')
    assert.equal(resumedDone?.delivery?.nextAction, 'review_staged_changes')
    assert.equal(inboxEndEvents.filter((e) => e.taskId === 'w1').length, 1)
    assert.deepEqual(inboxEndEvents.filter((e) => e.taskId === 'w2'), [
      { taskId: 'w2', attemptId: 'a1', status: 'cancelled' },
      { taskId: 'w2', attemptId: 'a2', status: 'completed' }
    ])
    assert.deepEqual(resumedDone?.attemptHistory?.['w2']?.map((attempt) => [attempt.attemptId, attempt.outcome]), [
      ['a1', 'cancelled'], ['a2', 'completed']
    ])

    // Reject resume on terminal cancelled/completed runs
    await coordReopen2.discardStagedRun('s3-drill-2')
    const afterDiscard = await coordReopen2.resumeRun('s3-drill-2')
    assert.equal(afterDiscard?.status, 'cancelled')

    // 3. Interruption after validation (during verifying) -> reopen twice -> preserved tasks do not re-run
    const verifyGate = createDeferred<void>()
    const verifyEntered = createDeferred<void>()
    const store3 = createOrchestrationStore(join(userDataDir, 'orch-verify.json'))
    const roPlan: OrchestrationPlan = {
      id: 's3-drill-verify',
      goal: 'Audit then verify',
      mode: 'delegated',
      reason: 'Verify interruption',
      invariants: [],
      verificationCommands: ['echo verify'],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'r1',
          title: 'Audit',
          objective: 'Inspect src/math.ts',
          role: 'research_readonly',
          dependsOn: [],
          ownedPaths: [],
          acceptanceCriteria: [],
          target: { provider: 'codex', accountId: 'codex-1' }
        }
      ]
    }
    const roInvoked: string[] = []
    const coordVerify1 = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store3,
      listAccounts: async () => accounts,
      runWorker: async (req) => {
        roInvoked.push(req.task.id)
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Read src/math.ts',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['src/math.ts'],
              basis: 'Read src/math.ts',
              findings: []
            }
          })
        }
      },
      runChecks: async () => {
        verifyEntered.resolve()
        await verifyGate.promise
        return { passed: true, checks: [{ command: 'echo verify', exitCode: 0, passed: true, outputTail: 'ok' }] }
      }
    })
    coordVerify1.startRun({
      chatId: 'c-v1',
      cwd: fixture.projectDir,
      goal: roPlan.goal,
      plan: roPlan,
      defaultVerificationCommands: ['echo verify']
    })
    await verifyEntered.promise
    await coordVerify1.flushCheckpoints()

    const coordVerifyReopenA = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store3,
      listAccounts: async () => accounts,
      runWorker: async (req) => {
        roInvoked.push(req.task.id)
        return { ok: true, outputText: '{}' }
      }
    })
    await coordVerifyReopenA.initFromStore()
    assert.equal(coordVerifyReopenA.getRun('s3-drill-verify')?.status, 'paused')

    const coordVerifyReopenB = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store3,
      listAccounts: async () => accounts,
      runWorker: async (req) => {
        roInvoked.push(req.task.id)
        return { ok: true, outputText: '{}' }
      },
      runChecks: async (_cwd, cmds) => ({
        passed: true,
        checks: cmds.map((c) => ({ command: c, exitCode: 0, passed: true, outputTail: 'ok' }))
      })
    })
    await coordVerifyReopenB.initFromStore()
    await coordVerifyReopenB.resumeRun('s3-drill-verify')
    const verifyResumed = await coordVerifyReopenB.waitForRun('s3-drill-verify')
    assert.equal(verifyResumed?.status, 'completed')
    assert.deepEqual(roInvoked, ['r1'])
    coordVerify1.cancelRun('s3-drill-verify')
    verifyGate.resolve()
    await coordVerify1.waitForRun('s3-drill-verify')

    // 4. Interruption before terminal notification (during onTaskLifecycle 'end') -> 1 Inbox record on reopen/cancel
    const endGate = createDeferred<void>()
    const endEntered = createDeferred<void>()
    const endRecords: string[] = []
    const store4 = createOrchestrationStore(join(userDataDir, 'orch-end.json'))
    const coordEnd = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store4,
      listAccounts: async () => accounts,
      onTaskLifecycle: async (ev) => {
        if (ev.phase === 'end') {
          endRecords.push(`${ev.task.id}:${ev.attemptId}:${ev.result?.status}`)
          endEntered.resolve()
          await endGate.promise
        }
      },
      runWorker: async () => ({
        ok: true,
        outputText: JSON.stringify({
          status: 'completed',
          summary: 'Checked src/math.ts',
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: '',
          auditEvidence: {
            inspectedPaths: ['src/math.ts'],
            basis: 'Read src/math.ts',
            findings: []
          }
        })
      })
    })
    coordEnd.startRun({
      chatId: 'c-end',
      cwd: fixture.projectDir,
      goal: 'Audit',
      plan: { ...roPlan, id: 's3-drill-end', verificationCommands: [] }
    })
    await endEntered.promise
    await coordEnd.flushCheckpoints()
    // Task result is already durably saved as completed+accepted BEFORE onTaskLifecycle('end')!
    const coordEndReopen = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      checkpointStore: store4,
      listAccounts: async () => accounts,
      runWorker: async () => {
        throw new Error('Completed task must not re-run')
      }
    })
    await coordEndReopen.initFromStore()
    await coordEndReopen.resumeRun('s3-drill-end')
    const endReopenedRes = await coordEndReopen.waitForRun('s3-drill-end')
    assert.equal(endReopenedRes?.status, 'completed')
    assert.equal(endRecords.length, 1)
    endGate.resolve()
    await coordEnd.waitForRun('s3-drill-end')
  } finally {
    coord1Ref?.cancelRun('s3-drill-2')
    w2Gate.resolve()
    await coord1Ref?.waitForRun('s3-drill-2')
    await fixture.cleanup()
    await rm(stagingRoot, { recursive: true, force: true })
    await rm(userDataDir, { recursive: true, force: true })
  }
})

test('S4: dirty and non-Git directories block mutating edits cleanly while allowing read-only missions; unsupported worker capability blocks without switching role', async () => {
  const nonGitDir = await mkdtemp(join(tmpdir(), 'mya-s4-nongit-'))
  const dirtyRepo = await mkdtemp(join(tmpdir(), 'mya-s4-dirty-'))
  try {
    await writeFile(join(nonGitDir, 'note.txt'), 'hello\n')
    await writeFile(join(dirtyRepo, 'tracked.txt'), 'v1\n')
    await initCleanGitRepo(dirtyRepo)
    await writeFile(join(dirtyRepo, 'tracked.txt'), 'dirty-uncommitted\n')

    let workerCalls = 0
    const coord = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      runWorker: async () => {
        workerCalls += 1
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Read-only inspection succeeded',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['note.txt'],
              basis: 'Read note.txt',
              findings: []
            }
          })
        }
      }
    })

    // 1. Mutating plan on non-Git dir -> blocked before worker dispatch
    coord.startRun({
      chatId: 'c-nongit-edit',
      cwd: nonGitDir,
      goal: 'Edit note.txt',
      plan: {
        id: 's4-nongit-edit',
        goal: 'Edit note.txt',
        mode: 'delegated',
        reason: 'Edit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 'e1',
            title: 'Edit',
            objective: 'Edit note.txt',
            role: 'workspace_edit',
            dependsOn: [],
            ownedPaths: ['note.txt'],
            acceptanceCriteria: [],
            target: { provider: 'codex', accountId: 'codex-1' }
          }
        ]
      }
    })
    const nonGitEditRes = await coord.waitForRun('s4-nongit-edit')
    assert.equal(nonGitEditRes?.status, 'failed')
    assert.equal(nonGitEditRes?.delivery?.verdict, 'not_delivered')
    assert.match(nonGitEditRes?.error ?? '', /clean Git/i)
    assert.equal(workerCalls, 0)

    // 2. Mutating plan on dirty Git dir -> blocked before worker dispatch, dirty edit preserved
    coord.startRun({
      chatId: 'c-dirty-edit',
      cwd: dirtyRepo,
      goal: 'Edit tracked.txt',
      plan: {
        id: 's4-dirty-edit',
        goal: 'Edit tracked.txt',
        mode: 'delegated',
        reason: 'Edit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 'e1',
            title: 'Edit',
            objective: 'Edit tracked.txt',
            role: 'workspace_edit',
            dependsOn: [],
            ownedPaths: ['tracked.txt'],
            acceptanceCriteria: [],
            target: { provider: 'codex', accountId: 'codex-1' }
          }
        ]
      }
    })
    const dirtyEditRes = await coord.waitForRun('s4-dirty-edit')
    assert.equal(dirtyEditRes?.status, 'failed')
    assert.equal(dirtyEditRes?.delivery?.verdict, 'not_delivered')
    assert.equal(workerCalls, 0)
    assert.equal(await readFile(join(dirtyRepo, 'tracked.txt'), 'utf8'), 'dirty-uncommitted\n')

    // 3. Read-only mission on non-Git dir -> succeeds cleanly
    coord.startRun({
      chatId: 'c-nongit-ro',
      cwd: nonGitDir,
      goal: 'Audit note.txt',
      plan: {
        id: 's4-nongit-ro',
        goal: 'Audit note.txt',
        mode: 'delegated',
        reason: 'Read-only audit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 'ro1',
            title: 'Inspect',
            objective: 'Read note.txt',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'codex', accountId: 'codex-1' }
          }
        ]
      }
    })
    const nonGitRoRes = await coord.waitForRun('s4-nongit-ro')
    assert.equal(nonGitRoRes?.status, 'completed')
    assert.equal(workerCalls, 1)

    // 4. checkWorkerCapability unsupported role -> blocked with choose_capable_worker without switching role/account
    const coordCap = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      listAccounts: async () => [acct('gemini-1', 'gemini', 'Gemini 1')],
      checkWorkerCapability: async ({ role }) => ({
        supported: false,
        reason: `Windows sandbox denied for ${role}`
      }),
      runWorker: async () => {
        throw new Error('Should not invoke unsupported worker')
      }
    })
    coordCap.startRun({
      chatId: 'c-cap',
      cwd: nonGitDir,
      goal: 'Audit note.txt',
      plan: {
        id: 's4-cap-block',
        goal: 'Audit note.txt',
        mode: 'delegated',
        reason: 'Audit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 'ro1',
            title: 'Inspect',
            objective: 'Read note.txt',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'gemini', accountId: 'gemini-1' }
          }
        ]
      }
    })
    const capRes = await coordCap.waitForRun('s4-cap-block')
    assert.equal(capRes?.status, 'failed')
    assert.equal(capRes?.results['ro1']?.status, 'blocked')
    assert.equal(capRes?.delivery?.nextAction, 'choose_capable_worker')
    assert.equal(capRes?.delivery?.blockingRole, 'research_readonly')
  } finally {
    await rm(nonGitDir, { recursive: true, force: true })
    await rm(dirtyRepo, { recursive: true, force: true })
  }
})

test('S5: two-module feature integration stages for review, promotes both files via promoteStagedRun, and surfaces external conflict without overwriting user edits', async () => {
  const fixture = await createFeatureFixture()
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mya-s5-stage-'))
  try {
    const cleanTestCmd = `node -e ${JSON.stringify(`delete process.env.NODE_TEST_CONTEXT; require('node:child_process').execFileSync(process.execPath, ['--test', '--test-reporter=spec', ${JSON.stringify(fixture.acceptanceTestPath)}], { stdio: 'inherit' })`)}`
    const baselineCmd = 'node --test --test-reporter=spec test/baseline.test.mjs'
    const accounts = [
      acct('codex-1', 'codex', 'Codex 1'),
      acct('gemini-1', 'gemini', 'Gemini 1')
    ]

    const makeCoordinator = (): ReturnType<typeof createOrchestratorCoordinator> =>
      createOrchestratorCoordinator({
        pool: new ExecutionPool(2),
        stagingRoot,
        listAccounts: async () => accounts,
        runWorker: async (req) => {
          if (req.task.id === 'edit-math') {
            await writeFile(
              join(req.cwd, 'src', 'math.ts'),
              [
                'export function add(a: number, b: number): number {',
                '  return a + b',
                '}',
                'export function clamp(value: number, min: number, max: number): number {',
                '  return Math.min(max, Math.max(min, value))',
                '}',
                ''
              ].join('\n')
            )
            return {
              ok: true,
              outputText:
                '```json\n{"status":"completed","summary":"Implemented clamp","changedFiles":["src/math.ts"],"verificationEvidence":[],"blockers":[],"handoffNotes":"clamp ready"}\n```'
            }
          }
          await writeFile(
            join(req.cwd, 'src', 'format.ts'),
            [
              'export function formatTitle(label: string): string {',
              '  return label.trim()',
              '}',
              'export function formatPercent(ratio: number, decimals = 0): string {',
              '  return `${(ratio * 100).toFixed(decimals)}%`',
              '}',
              ''
            ].join('\n')
          )
          return {
            ok: true,
            outputText:
              '```json\n{"status":"completed","summary":"Implemented formatPercent","changedFiles":["src/format.ts"],"verificationEvidence":[],"blockers":[],"handoffNotes":"formatPercent ready"}\n```'
          }
        }
      })

    const featurePlan = (id: string): OrchestrationPlan => ({
      id,
      goal: 'Implement clamp and formatPercent',
      mode: 'delegated',
      reason: 'Two disjoint feature modules',
      invariants: ['Preserve baseline tests'],
      verificationCommands: [baselineCmd],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 'edit-math',
          title: 'Implement clamp',
          objective: 'Export clamp',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/math.ts'],
          acceptanceCriteria: ['Export clamp'],
          target: { provider: 'codex', accountId: 'codex-1' }
        },
        {
          id: 'edit-format',
          title: 'Implement formatPercent',
          objective: 'Export formatPercent',
          role: 'workspace_edit',
          dependsOn: [],
          ownedPaths: ['src/format.ts'],
          acceptanceCriteria: ['Export formatPercent'],
          target: { provider: 'gemini', accountId: 'gemini-1' }
        }
      ]
    })

    // 1. Supervised staging (autoPromoteVerifiedEdits: false) -> pauses with stagedPromotion, target untouched
    const coord = makeCoordinator()
    coord.startRun({
      chatId: 'c-s5-1',
      cwd: fixture.projectDir,
      goal: 'Implement clamp and formatPercent',
      plan: featurePlan('s5-supervised'),
      defaultVerificationCommands: [baselineCmd],
      acceptanceChecks: [
        {
          id: 'immutable-feature',
          label: 'Immutable acceptance suite',
          source: 'immutable_harness',
          command: cleanTestCmd
        }
      ],
      autoPromoteVerifiedEdits: false
    })

    const stagedState = await coord.waitForRun('s5-supervised')
    assert.equal(stagedState?.status, 'paused')
    assert.equal(stagedState?.delivery?.verdict, 'staged_pending_promotion')
    assert.equal(stagedState?.delivery?.nextAction, 'review_staged_changes')
    assert.equal(stagedState?.delivery?.appliedCount, 0)
    assert.equal(stagedState?.results['edit-math']?.deliveryEvidence?.acceptanceChecks[0]?.baselinePassed, false)
    assert.equal(stagedState?.results['edit-math']?.deliveryEvidence?.acceptanceChecks[0]?.integrationPassed, true)
    assert.notEqual((await fixture.runExternalAcceptance()).exitCode, 0)

    // Promote staged run -> both files land, staging dir cleaned, external acceptance passes!
    const promoted = await coord.promoteStagedRun('s5-supervised')
    assert.equal(promoted.ok, true)
    assert.equal(promoted.state?.status, 'completed')
    assert.equal(promoted.state?.delivery?.verdict, 'delivered')
    assert.equal(promoted.state?.delivery?.appliedCount, 2)
    assert.equal((await fixture.runExternalAcceptance()).exitCode, 0)
    await assert.rejects(() => access(join(stagingRoot, 's5-supervised')))

    // 2. External user edit conflict preserves staging & journal and refuses overwrite
    await runGitCmd(fixture.projectDir, ['add', '-A'])
    await runGitCmd(fixture.projectDir, ['commit', '-m', 'reset baseline'])
    const fixture2 = await createFeatureFixture()
    try {
      const cleanTestCmd2 = `node -e ${JSON.stringify(`delete process.env.NODE_TEST_CONTEXT; require('node:child_process').execFileSync(process.execPath, ['--test', '--test-reporter=spec', ${JSON.stringify(fixture2.acceptanceTestPath)}], { stdio: 'inherit' })`)}`
      const coordConflict = makeCoordinator()
      coordConflict.startRun({
        chatId: 'c-s5-conflict',
        cwd: fixture2.projectDir,
        goal: 'Implement clamp and formatPercent',
        plan: featurePlan('s5-conflict'),
        defaultVerificationCommands: [baselineCmd],
        acceptanceChecks: [
          {
            id: 'immutable-feature-2',
            label: 'Immutable acceptance suite',
            source: 'immutable_harness',
            command: cleanTestCmd2
          }
        ],
        autoPromoteVerifiedEdits: false
      })
      const staged2 = await coordConflict.waitForRun('s5-conflict')
      assert.equal(staged2?.status, 'paused')

      // External user edits src/math.ts before promotion
      await writeFile(join(fixture2.projectDir, 'src', 'math.ts'), '// user manual edit\n')
      const conflictRes = await coordConflict.promoteStagedRun('s5-conflict')
      assert.equal(conflictRes.ok, false)
      assert.equal(conflictRes.state?.delivery?.verdict, 'conflict')
      assert.equal(conflictRes.state?.delivery?.nextAction, 'resolve_conflict')
      assert.deepEqual(conflictRes.state?.stagedPromotion?.conflictPaths, ['src/math.ts'])
      assert.equal(
        await readFile(join(fixture2.projectDir, 'src', 'math.ts'), 'utf8'),
        '// user manual edit\n'
      )
      // Staged bundle and journal preserved on conflict
      await access(conflictRes.state!.stagedPromotion!.journalPath)
    } finally {
      await fixture2.cleanup()
    }
  } finally {
    await fixture.cleanup()
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('S8: enforces capped 1 repair attempt for recoverable failures, 0 retries on quota/scope/cancel, and preserves 0 vs undefined usage with phase timings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-s8-'))
  try {
    await writeFile(join(dir, 'target.ts'), 'export const v = 1\n')
    const clock = createFakeClock(10_000)
    let mono = 100
    const nowMono = (): number => mono

    // 1. Recoverable failure gets exactly 1 repair attempt with diagnostic feedback & records both attempts' timings & zero usage
    const seenPrompts: string[] = []
    const coordRepair = createOrchestratorCoordinator({
      pool: new ExecutionPool(2),
      now: clock.now,
      nowMono,
      listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
      runWorker: async (req) => {
        seenPrompts.push(req.prompt)
        req.onActivity?.({ type: 'thinking_start' })
        clock.advance(5)
        mono += 5
        req.onActivity?.({ type: 'responding' })
        clock.advance(10)
        mono += 10
        if (seenPrompts.length === 1) {
          return {
            ok: false,
            outputText: '',
            error: 'Transient lint check failed on line 1',
            errorCode: 'tool_error',
            usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 }
          }
        }
        return {
          ok: true,
          outputText: JSON.stringify({
            status: 'completed',
            summary: 'Fixed after diagnostic',
            changedFiles: [],
            verificationEvidence: [],
            blockers: [],
            handoffNotes: '',
            auditEvidence: {
              inspectedPaths: ['target.ts'],
              basis: 'Read target.ts',
              findings: []
            }
          }),
          usage: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 30 }
        }
      }
    })

    coordRepair.startRun({
      chatId: 'c-s8-1',
      cwd: dir,
      goal: 'Inspect target.ts',
      plan: {
        id: 's8-repair',
        goal: 'Inspect target.ts',
        mode: 'delegated',
        reason: 'Audit',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 't1',
            title: 'Audit',
            objective: 'Inspect target.ts',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: [],
            target: { provider: 'codex', accountId: 'codex-1' }
          }
        ]
      }
    })
    const repaired = await coordRepair.waitForRun('s8-repair')
    assert.equal(repaired?.status, 'completed')
    assert.equal(seenPrompts.length, 2)
    assert.match(seenPrompts[1]!, /Transient lint check failed on line 1/)
    assert.equal(repaired?.attemptHistory?.['t1']?.length, 2)
    // First failed attempt preserved explicit zeros
    assert.deepEqual(repaired?.attemptHistory?.['t1']?.[0]?.usage, {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0
    })
    // Second attempt preserved cachedInputTokens separately from inputTokens and recorded all phase timings
    const t2 = repaired?.attemptHistory?.['t1']?.[1]
    assert.equal(t2?.usage?.inputTokens, 120)
    assert.equal(t2?.usage?.cachedInputTokens, 40)
    assert.equal(t2?.usage?.outputTokens, 30)
    assert.equal(t2?.usage?.costUsd, undefined)
    assert.equal(typeof t2?.queuedAt, 'number')
    assert.equal(typeof t2?.leaseGrantedAt, 'number')
    assert.equal(typeof t2?.spawnedAt, 'number')
    assert.equal(typeof t2?.firstActivityAt, 'number')
    assert.equal(typeof t2?.firstUsefulOutputAt, 'number')
    assert.equal(typeof t2?.completedAt, 'number')
    assert.equal(typeof t2?.verifiedAt, 'number')
    assert.equal(t2?.executionMs, 15)

    // 2. Non-retryable error codes (quota, invalid_credentials, scope_denied) trigger 0 retries
    for (const code of ['quota', 'invalid_credentials', 'scope_denied'] as const) {
      let calls = 0
      const coordNoRetry = createOrchestratorCoordinator({
        pool: new ExecutionPool(1),
        listAccounts: async () => [acct('codex-1', 'codex', 'Codex 1')],
        runWorker: async () => {
          calls += 1
          return {
            ok: false,
            outputText: '',
            error: `Blocked by ${code}`,
            errorCode: code
          }
        }
      })
      const r = coordNoRetry.startRun({
        chatId: `c-s8-${code}`,
        cwd: dir,
        goal: 'Inspect target.ts',
        plan: {
          id: `s8-no-retry-${code}`,
          goal: 'Inspect target.ts',
          mode: 'delegated',
          reason: 'Audit',
          invariants: [],
          verificationCommands: [],
          budgets: DEFAULT_ORCHESTRATION_BUDGETS,
          tasks: [
            {
              id: 't1',
              title: 'Audit',
              objective: 'Inspect target.ts',
              role: 'research_readonly',
              dependsOn: [],
              ownedPaths: [],
              acceptanceCriteria: [],
              target: { provider: 'codex', accountId: 'codex-1' }
            }
          ]
        }
      })
      const done = await coordNoRetry.waitForRun(r.id)
      assert.equal(calls, 1)
      assert.equal(done?.status, 'failed')
      assert.equal(done?.results['t1']?.usage, undefined)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
