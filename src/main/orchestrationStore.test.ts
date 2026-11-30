import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_ORCHESTRATION_BUDGETS,
  type OrchestrationRunState,
  type OrchestrationRunStatus,
  type WorkerRole
} from '../shared/orchestration.ts'
import {
  CURRENT_STORE_VERSION,
  MAX_STORED_RUNS,
  UnknownStoreVersionError,
  createOrchestrationStore
} from './orchestrationStore.ts'

function makeRun(
  id: string,
  overrides: Partial<OrchestrationRunState> & { role?: WorkerRole } = {}
): OrchestrationRunState {
  const { role = 'research_readonly', ...rest } = overrides
  return {
    id,
    chatId: 'c1',
    cwd: 'C:/tmp/proj',
    status: 'completed',
    startedAt: 1000,
    plan: {
      id,
      goal: `Goal for ${id}`,
      mode: 'delegated',
      reason: 'test',
      invariants: [],
      verificationCommands: [],
      budgets: DEFAULT_ORCHESTRATION_BUDGETS,
      tasks: [
        {
          id: 't1',
          title: 'Task 1',
          objective: 'Work',
          role,
          dependsOn: [],
          ownedPaths: role === 'research_readonly' ? [] : ['src/a.ts'],
          acceptanceCriteria: []
        }
      ]
    },
    taskStatuses: { t1: 'completed' },
    results: {},
    ...rest
  }
}

test('createOrchestrationStore persists checkpoints and marks interrupted runs paused cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-store-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const store = createOrchestrationStore(file)

    const running: OrchestrationRunState = {
      id: 'run-1',
      chatId: 'c1',
      cwd: dir,
      status: 'running',
      startedAt: 1000,
      plan: {
        id: 'run-1',
        goal: 'Persist DAG',
        mode: 'delegated',
        reason: 'Two waves',
        invariants: [],
        verificationCommands: [],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 't1',
            title: 'Done task',
            objective: 'Already ran',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: []
          },
          {
            id: 't2',
            title: 'Active task',
            objective: 'Was running',
            role: 'workspace_edit',
            dependsOn: ['t1'],
            ownedPaths: ['src/a.ts'],
            acceptanceCriteria: []
          }
        ]
      },
      taskStatuses: { t1: 'completed', t2: 'running' },
      results: {
        t1: {
          taskId: 't1',
          status: 'completed',
          summary: 'Wave 1 done',
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: 'go',
          durationMs: 25
        }
      }
    }

    await store.saveRun(running)

    const restarted = createOrchestrationStore(file)
    const recovered = await restarted.markInterruptedAsPaused()
    assert.equal(recovered.length, 1)
    assert.equal(recovered[0]?.status, 'paused')
    assert.equal(recovered[0]?.formatVersion, CURRENT_STORE_VERSION)
    assert.equal(recovered[0]?.taskStatuses['t1'], 'completed')
    assert.equal(recovered[0]?.taskStatuses['t2'], 'pending')
    assert.equal(recovered[0]?.results['t1']?.summary, 'Wave 1 done')
    assert.ok(recovered[0]?.requiresReviewReason)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy version 1 completed run loads with legacyEvidenceUnavailable: true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-v1-done-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const legacyRun = makeRun('legacy-done', {
      status: 'completed',
      results: {
        t1: {
          taskId: 't1',
          status: 'completed',
          summary: 'Legacy completed task',
          changedFiles: ['src/legacy.ts'],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: '',
          durationMs: 50
        },
        t2: {
          taskId: 't2',
          status: 'failed',
          summary: 'Legacy failed task',
          changedFiles: [],
          verificationEvidence: [],
          blockers: ['boom'],
          handoffNotes: '',
          durationMs: 12
        }
      }
    })
    await writeFile(file, JSON.stringify({ version: 1, runs: [legacyRun] }, null, 2), 'utf8')

    const store = createOrchestrationStore(file)
    const loaded = await store.loadAll()
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]?.formatVersion, 1)
    assert.deepEqual(loaded[0]?.results['t1']?.deliveryEvidence, {
      schemaVersion: 1,
      validatedChangedPaths: ['src/legacy.ts'],
      acceptanceChecks: [],
      verdict: 'delivered',
      legacyEvidenceUnavailable: true
    })
    assert.equal(loaded[0]?.results['t2']?.deliveryEvidence, undefined)

    const single = await store.getRun('legacy-done')
    assert.equal(single?.results['t1']?.deliveryEvidence?.legacyEvidenceUnavailable, true)
    assert.deepEqual(store.getDiagnostics(), {
      recoveryWarning: null,
      unknownVersionLocked: false
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy version 1 interrupted edit run returns to awaiting_approval while readonly pauses cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-v1-int-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const legacyEdit = makeRun('legacy-edit', {
      status: 'running',
      startedAt: 2000,
      plan: {
        id: 'legacy-edit',
        goal: 'Edit files',
        mode: 'delegated',
        reason: 'edit',
        invariants: [],
        verificationCommands: ['npm test'],
        budgets: DEFAULT_ORCHESTRATION_BUDGETS,
        tasks: [
          {
            id: 't1',
            title: 'Inspect',
            objective: 'Read',
            role: 'research_readonly',
            dependsOn: [],
            ownedPaths: [],
            acceptanceCriteria: []
          },
          {
            id: 't2',
            title: 'Edit',
            objective: 'Write',
            role: 'workspace_edit',
            dependsOn: ['t1'],
            ownedPaths: ['src/a.ts'],
            acceptanceCriteria: []
          }
        ]
      },
      taskStatuses: { t1: 'completed', t2: 'running' },
      results: {
        t1: {
          taskId: 't1',
          status: 'completed',
          summary: 'Inspected',
          changedFiles: [],
          verificationEvidence: [],
          blockers: [],
          handoffNotes: 'done',
          durationMs: 10
        }
      }
    })

    const legacyReadonly = makeRun('legacy-ro', {
      status: 'running',
      startedAt: 1000,
      role: 'research_readonly',
      taskStatuses: { t1: 'queued' }
    })

    await writeFile(
      file,
      JSON.stringify({ version: 1, runs: [legacyEdit, legacyReadonly] }, null, 2),
      'utf8'
    )

    const store = createOrchestrationStore(file)
    const recovered = await store.markInterruptedAsPaused()
    const editRun = recovered.find((r) => r.id === 'legacy-edit')
    const roRun = recovered.find((r) => r.id === 'legacy-ro')

    assert.equal(editRun?.status, 'awaiting_approval')
    assert.equal(
      editRun?.requiresReviewReason,
      'Legacy interrupted edit run requires plan and command review before resuming.'
    )
    assert.equal(editRun?.taskStatuses['t1'], 'completed')
    assert.equal(editRun?.taskStatuses['t2'], 'pending')
    assert.equal(editRun?.results['t1']?.deliveryEvidence?.legacyEvidenceUnavailable, true)

    assert.equal(roRun?.status, 'paused')
    assert.equal(roRun?.taskStatuses['t1'], 'pending')

    // Reopening a second time must keep awaiting_approval intact.
    const secondRestart = createOrchestrationStore(file)
    const secondRecovered = await secondRestart.markInterruptedAsPaused()
    const editRunAgain = secondRecovered.find((r) => r.id === 'legacy-edit')
    assert.equal(editRunAgain?.status, 'awaiting_approval')
    assert.equal(
      editRunAgain?.requiresReviewReason,
      'Legacy interrupted edit run requires plan and command review before resuming.'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('corrupt or partial JSON file is preserved in a .bak recovery file without data loss', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-corrupt-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const partialBytes = '{"version": 2, "runs": [{"id": "truncated-run"'
    await writeFile(file, partialBytes, 'utf8')

    const store = createOrchestrationStore(file)
    const loaded = await store.loadAll()
    assert.deepEqual(loaded, [])

    const diag = store.getDiagnostics()
    assert.equal(diag.unknownVersionLocked, false)
    assert.ok(diag.recoveryWarning && diag.recoveryWarning.includes('.bak'))

    const entries = await readdir(dir)
    const bakName = entries.find((name) => /^orchestrations\.json\.corrupt-\d+.*\.bak$/.test(name))
    assert.ok(bakName, `Expected .corrupt-*.bak file in ${entries.join(', ')}`)
    const backedUp = await readFile(join(dir, bakName), 'utf8')
    assert.equal(backedUp, partialBytes)

    // Subsequent saves succeed cleanly into a fresh v2 file.
    await store.saveRun(makeRun('fresh-1'))
    const reloaded = await createOrchestrationStore(file).loadAll()
    assert.equal(reloaded.length, 1)
    assert.equal(reloaded[0]?.id, 'fresh-1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unknown future schema version preserves original bytes untouched and rejects destructive writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-future-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const futureContent = JSON.stringify(
      {
        version: 99,
        futureMetadata: { keep: true },
        runs: [makeRun('future-run')]
      },
      null,
      2
    )
    await writeFile(file, futureContent, 'utf8')

    const store = createOrchestrationStore(file)
    const loaded = await store.loadAll()
    assert.deepEqual(loaded, [])

    const diag = store.getDiagnostics()
    assert.equal(diag.unknownVersionLocked, true)
    assert.ok(diag.recoveryWarning && diag.recoveryWarning.includes('99'))

    await assert.rejects(
      () => store.saveRun(makeRun('overwrite-attempt')),
      (err: unknown) => err instanceof UnknownStoreVersionError && err.foundVersion === 99
    )
    assert.deepEqual(await store.markInterruptedAsPaused(), [])

    const diskAfter = await readFile(file, 'utf8')
    assert.equal(diskAfter, futureContent)
    const entries = await readdir(dir)
    assert.deepEqual(entries, ['orchestrations.json'])

    // Direct saveRun without loadAll first must also refuse to overwrite.
    const directStore = createOrchestrationStore(file)
    await assert.rejects(
      () => directStore.saveRun(makeRun('direct-overwrite')),
      UnknownStoreVersionError
    )
    assert.equal(await readFile(file, 'utf8'), futureContent)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('smart 50-record retention preserves active, paused, staged, and recovery-required runs while pruning oldest terminal runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-retention-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const store = createOrchestrationStore(file)

    const pinnedStatuses: OrchestrationRunStatus[] = [
      'planning',
      'awaiting_approval',
      'running',
      'verifying',
      'paused'
    ]
    const pinnedRuns: OrchestrationRunState[] = pinnedStatuses.map((status, i) =>
      makeRun(`pinned-status-${status}`, {
        status,
        startedAt: i + 1
      })
    )
    pinnedRuns.push(
      makeRun('pinned-cleanup', {
        status: 'completed',
        startedAt: 10,
        cleanupRequiredReason: 'Child PID still stopping'
      }),
      makeRun('pinned-staged', {
        status: 'failed',
        startedAt: 11,
        stagedPromotion: {
          patchBundlePath: 'C:/tmp/patch.diff',
          journalPath: 'C:/tmp/journal.json',
          changedPaths: ['src/a.ts']
        }
      })
    )

    const terminalRuns: OrchestrationRunState[] = []
    for (let i = 0; i < 48; i++) {
      const statuses: OrchestrationRunStatus[] = ['completed', 'failed', 'cancelled']
      terminalRuns.push(
        makeRun(`terminal-${i}`, {
          status: statuses[i % statuses.length]!,
          startedAt: 100 + i
        })
      )
    }

    // 7 pinned + 48 terminal = 55 runs total.
    for (const run of [...pinnedRuns, ...terminalRuns]) {
      await store.saveRun(run)
    }

    const reloaded = await createOrchestrationStore(file).loadAll()
    assert.equal(reloaded.length, MAX_STORED_RUNS)

    const ids = new Set(reloaded.map((r) => r.id))
    for (const pinned of pinnedRuns) {
      assert.ok(ids.has(pinned.id), `Expected pinned run ${pinned.id} to be preserved`)
    }
    // 50 - 7 pinned = 43 newest terminal runs kept; oldest 5 (terminal-0..4) evicted.
    for (let i = 0; i < 5; i++) {
      assert.ok(!ids.has(`terminal-${i}`), `Expected old terminal-${i} to be evicted`)
    }
    for (let i = 5; i < 48; i++) {
      assert.ok(ids.has(`terminal-${i}`), `Expected newer terminal-${i} to be retained`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('saveTelemetry coalesces rapid updates, saveRun cancels stale pending telemetry, and flush awaits durability', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-orch-telemetry-'))
  try {
    const file = join(dir, 'orchestrations.json')
    const store = createOrchestrationStore(file, { telemetryDebounceMs: 60 })

    const baseRun = makeRun('run-tel', {
      status: 'running',
      startedAt: 5000
    })
    await store.saveRun(baseRun)

    // Rapid telemetry deltas coalesce to the latest snapshot.
    for (let i = 1; i <= 5; i++) {
      store.saveTelemetry({
        ...baseRun,
        liveActivity: {
          t1: {
            phase: 'thinking',
            startedAt: 5000,
            thoughtMs: i * 10,
            thoughts: `step-${i}`,
            recentTools: []
          }
        }
      })
    }

    // Immediately before debounce fires, disk still has baseRun without liveActivity.
    const beforeFlush = JSON.parse(await readFile(file, 'utf8')) as {
      runs: OrchestrationRunState[]
    }
    assert.equal(beforeFlush.runs[0]?.liveActivity, undefined)

    await store.flush()
    const afterFlush = await createOrchestrationStore(file).getRun('run-tel')
    assert.equal(afterFlush?.liveActivity?.['t1']?.thoughts, 'step-5')

    // Stale saveTelemetry must be cancelled when saveRun commits a newer checkpoint.
    store.saveTelemetry({
      ...baseRun,
      status: 'running',
      liveActivity: {
        t1: {
          phase: 'tool',
          startedAt: 5000,
          thoughtMs: 99,
          thoughts: 'stale-telemetry',
          recentTools: []
        }
      }
    })
    await store.saveRun({
      ...baseRun,
      status: 'completed',
      finalSummary: 'Checkpoint won',
      liveActivity: {
        t1: {
          phase: 'idle',
          startedAt: 5000,
          thoughtMs: 120,
          thoughts: 'final-checkpoint',
          recentTools: []
        }
      }
    })

    // Wait past debounce interval + flush to prove cancelled telemetry never overwrites checkpoint.
    await new Promise((resolve) => setTimeout(resolve, 90))
    await store.flush()

    const verified = await createOrchestrationStore(file).getRun('run-tel')
    assert.equal(verified?.status, 'completed')
    assert.equal(verified?.finalSummary, 'Checkpoint won')
    assert.equal(verified?.liveActivity?.['t1']?.thoughts, 'final-checkpoint')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
