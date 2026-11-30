import test from 'node:test'
import assert from 'node:assert/strict'
import { ExecutionPool, type LeaseGrantMeta } from './executionPool.ts'

function createFakeClock(startMs = 1000): { now: () => number; advance: (ms: number) => void } {
  let current = startMs
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms
    }
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: Error) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

test('ExecutionPool runs disjoint workspace_edit workers in parallel up to global cap and serializes overlaps', async () => {
  const pool = new ExecutionPool(3)

  const rel1 = await pool.acquire({
    runId: 'w1',
    accountId: 'acc-1',
    maxAccountConcurrency: 2,
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/a']
  })
  const rel2 = await pool.acquire({
    runId: 'w2',
    accountId: 'acc-2',
    maxAccountConcurrency: 2,
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/b']
  })
  assert.equal(pool.snapshot().activeCount, 2)

  // Overlapping path with w1 must wait in queue.
  let w3Started = false
  const p3 = pool
    .acquire({
      runId: 'w3',
      accountId: 'acc-3',
      maxAccountConcurrency: 2,
      workspacePath: '/repo',
      lockMode: 'write_disjoint',
      ownedPaths: ['src/a/file.ts']
    })
    .then((rel) => {
      w3Started = true
      return rel
    })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(w3Started, false)
  assert.equal(pool.snapshot().queuedCount, 1)

  rel1()
  const rel3 = await p3
  assert.equal(w3Started, true)
  rel2()
  rel3()
  assert.equal(pool.snapshot().activeCount, 0)
})

test('ExecutionPool serializes agy_keyring and enforces per-account concurrency', async () => {
  const pool = new ExecutionPool(4)
  const r1 = await pool.acquire({
    runId: 'g1',
    accountId: 'agy-1',
    connectionMethod: 'agy_keyring',
    maxAccountConcurrency: 5, // clamped to 1
    workspacePath: '/repo',
    lockMode: 'read'
  })

  let g2Started = false
  const p2 = pool
    .acquire({
      runId: 'g2',
      accountId: 'agy-1',
      connectionMethod: 'agy_keyring',
      maxAccountConcurrency: 5,
      workspacePath: '/repo',
      lockMode: 'read'
    })
    .then((rel) => {
      g2Started = true
      return rel
    })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(g2Started, false)
  r1()
  const r2 = await p2
  assert.equal(g2Started, true)
  r2()
})

test('ExecutionPool removes aborted queued waiters cleanly', async () => {
  const pool = new ExecutionPool(1)
  const r1 = await pool.acquire({
    runId: 'a1',
    accountId: 'acc-1',
    workspacePath: '/repo',
    lockMode: 'read'
  })

  const controller = new AbortController()
  const p2 = pool.acquire({
    runId: 'a2',
    accountId: 'acc-2',
    workspacePath: '/repo',
    lockMode: 'read',
    signal: controller.signal
  })
  controller.abort()
  await assert.rejects(() => p2, /cancelled/i)
  r1()
  assert.equal(pool.snapshot().activeCount, 0)
  assert.equal(pool.snapshot().queuedCount, 0)
})

test('ExecutionPool blocks concurrent read and write_exclusive slots in the same workspace', async () => {
  const pool = new ExecutionPool(4)
  const relWrite = await pool.acquire({
    runId: 'chat-write',
    accountId: 'acc-1',
    workspacePath: '/repo',
    lockMode: 'write_exclusive'
  })

  let readStarted = false
  const readPromise = pool
    .acquire({
      runId: 'ro-wave',
      accountId: 'acc-2',
      workspacePath: '/repo',
      lockMode: 'read'
    })
    .then((rel) => {
      readStarted = true
      return rel
    })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(readStarted, false)

  relWrite()
  const relRead = await readPromise
  assert.equal(readStarted, true)

  // Now while read is active, write_exclusive must wait.
  let write2Started = false
  const write2Promise = pool
    .acquire({
      runId: 'chat-write-2',
      accountId: 'acc-1',
      workspacePath: '/repo',
      lockMode: 'write_exclusive'
    })
    .then((rel) => {
      write2Started = true
      return rel
    })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(write2Started, false)

  relRead()
  const relWrite2 = await write2Promise
  assert.equal(write2Started, true)
  relWrite2()
})

test('ExecutionPool acquireLease records serializedByKeyring and exact queueWaitMs with fake clock', async () => {
  const clock = createFakeClock(500)
  const pool = new ExecutionPool(4)
  const grantedEvents: LeaseGrantMeta[] = []

  const h1 = await pool.acquireLease({
    runId: 'run-k',
    taskId: 'task-1',
    attemptNumber: 1,
    accountId: 'agy-1',
    connectionMethod: 'agy_keyring',
    maxAccountConcurrency: 4,
    workspacePath: '/repo-a',
    lockMode: 'read',
    nowMono: clock.now,
    onGranted: (meta) => grantedEvents.push(meta)
  })

  assert.equal(h1.meta.leaseKey, 'run-k:task-1:1')
  assert.equal(h1.meta.runId, 'run-k')
  assert.equal(h1.meta.taskId, 'task-1')
  assert.equal(h1.meta.attemptNumber, 1)
  assert.equal(h1.meta.queuedAtMono, 500)
  assert.equal(h1.meta.grantedAtMono, 500)
  assert.equal(h1.meta.queueWaitMs, 0)
  assert.equal(h1.meta.serializedByKeyring, false)

  clock.advance(40)
  let h2Granted = false
  const p2 = pool
    .acquireLease({
      runId: 'run-k',
      taskId: 'task-2',
      attemptNumber: 1,
      accountId: 'agy-2',
      connectionMethod: 'agy_keyring',
      workspacePath: '/repo-b',
      lockMode: 'read',
      nowMono: clock.now,
      onGranted: (meta) => grantedEvents.push(meta)
    })
    .then((handle) => {
      h2Granted = true
      return handle
    })

  // Also ensure a non-keyring request runs immediately and records serializedByKeyring: false.
  clock.advance(10)
  const h3 = await pool.acquireLease({
    runId: 'run-k',
    taskId: 'task-3',
    attemptNumber: 1,
    accountId: 'codex-1',
    workspacePath: '/repo-c',
    lockMode: 'read',
    nowMono: clock.now
  })
  assert.equal(h3.meta.serializedByKeyring, false)
  assert.equal(h3.meta.queueWaitMs, 0)

  await flushMicrotasks()
  assert.equal(h2Granted, false)
  assert.equal(pool.snapshot().queuedCount, 1)

  clock.advance(125)
  h1.release()
  // Release twice to verify idempotency.
  h1.release()

  const h2 = await p2
  assert.equal(h2Granted, true)
  assert.equal(h2.meta.leaseKey, 'run-k:task-2:1')
  assert.equal(h2.meta.queuedAtMono, 540)
  assert.equal(h2.meta.grantedAtMono, 675)
  assert.equal(h2.meta.queueWaitMs, 135)
  assert.equal(h2.meta.serializedByKeyring, true)
  assert.equal(grantedEvents.length, 2)
  assert.deepEqual(grantedEvents[1], h2.meta)

  h2.release()
  h3.release()
  assert.equal(pool.snapshot().activeCount, 0)
})

test('ExecutionPool serializes colliding write_disjoint directories while disjoint paths run concurrently', async () => {
  const clock = createFakeClock(100)
  const pool = new ExecutionPool(4)
  const gateA = createDeferred<void>()

  const h1 = await pool.acquireLease({
    runId: 'run-d',
    taskId: 'edit-a',
    attemptNumber: 1,
    accountId: 'acc-1',
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/features/auth'],
    nowMono: clock.now
  })

  const h2 = await pool.acquireLease({
    runId: 'run-d',
    taskId: 'edit-b',
    attemptNumber: 1,
    accountId: 'acc-2',
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/features/billing'],
    nowMono: clock.now
  })

  assert.equal(pool.snapshot().activeCount, 2)

  clock.advance(25)
  let collidingGranted = false
  const pColliding = pool
    .acquireLease({
      runId: 'run-d',
      taskId: 'edit-a-child',
      attemptNumber: 1,
      accountId: 'acc-3',
      workspacePath: '/repo',
      lockMode: 'write_disjoint',
      ownedPaths: ['src/features/auth/token.ts'],
      nowMono: clock.now
    })
    .then(async (handle) => {
      collidingGranted = true
      await gateA.promise
      return handle
    })

  await flushMicrotasks()
  assert.equal(collidingGranted, false)
  assert.equal(pool.snapshot().queuedCount, 1)

  clock.advance(75)
  h1.release()
  await flushMicrotasks()
  assert.equal(collidingGranted, true)
  gateA.resolve()

  const h3 = await pColliding
  assert.equal(h3.meta.queueWaitMs, 75)
  assert.equal(h3.meta.serializedByKeyring, false)

  h2.release()
  h3.release()
  assert.equal(pool.snapshot().activeCount, 0)
})

test('ExecutionPool project_promote excludes same-workspace read and write_disjoint while allowing other workspaces', async () => {
  const clock = createFakeClock(200)
  const pool = new ExecutionPool(4)

  const hRead = await pool.acquireLease({
    runId: 'run-p',
    taskId: 'scan',
    attemptNumber: 1,
    accountId: 'acc-1',
    workspacePath: '/repo-main',
    lockMode: 'read',
    nowMono: clock.now
  })

  let promoteGranted = false
  const pPromote = pool
    .acquireLease({
      runId: 'run-p',
      taskId: 'promote',
      attemptNumber: 1,
      accountId: 'acc-2',
      workspacePath: '/repo-main',
      lockMode: 'project_promote',
      nowMono: clock.now
    })
    .then((handle) => {
      promoteGranted = true
      return handle
    })

  // Queued read on the SAME workspace must not jump ahead of pending project_promote.
  let queuedReadGranted = false
  const pSameWsRead = pool
    .acquireLease({
      runId: 'run-p',
      taskId: 'late-read',
      attemptNumber: 1,
      accountId: 'acc-3',
      workspacePath: '/repo-main',
      lockMode: 'read',
      nowMono: clock.now
    })
    .then((handle) => {
      queuedReadGranted = true
      return handle
    })

  // Concurrent work on a DIFFERENT workspace must still proceed immediately.
  const hOtherWs = await pool.acquireLease({
    runId: 'run-other',
    taskId: 'edit',
    attemptNumber: 1,
    accountId: 'acc-4',
    workspacePath: '/repo-secondary',
    lockMode: 'write_disjoint',
    ownedPaths: ['src'],
    nowMono: clock.now
  })
  assert.equal(hOtherWs.meta.queueWaitMs, 0)

  await flushMicrotasks()
  assert.equal(promoteGranted, false)
  assert.equal(queuedReadGranted, false)

  clock.advance(50)
  hRead.release()
  const hPromote = await pPromote
  assert.equal(promoteGranted, true)
  assert.equal(hPromote.meta.queueWaitMs, 50)

  // While project_promote is active, same-workspace read and write_disjoint stay blocked.
  let blockedDisjointGranted = false
  const pDisjoint = pool
    .acquireLease({
      runId: 'run-p',
      taskId: 'disjoint',
      attemptNumber: 1,
      accountId: 'acc-5',
      workspacePath: '/repo-main',
      lockMode: 'write_disjoint',
      ownedPaths: ['docs'],
      nowMono: clock.now
    })
    .then((handle) => {
      blockedDisjointGranted = true
      return handle
    })

  // Meanwhile, another workspace can still acquire while project_promote runs on /repo-main.
  const hOtherWs2 = await pool.acquireLease({
    runId: 'run-other',
    taskId: 'read-2',
    attemptNumber: 1,
    accountId: 'acc-6',
    workspacePath: '/repo-secondary',
    lockMode: 'read',
    nowMono: clock.now
  })

  await flushMicrotasks()
  assert.equal(queuedReadGranted, false)
  assert.equal(blockedDisjointGranted, false)

  hPromote.release()
  const [hSameWsRead, hDisjoint] = await Promise.all([pSameWsRead, pDisjoint])
  assert.equal(queuedReadGranted, true)
  assert.equal(blockedDisjointGranted, true)

  hOtherWs.release()
  hOtherWs2.release()
  hSameWsRead.release()
  hDisjoint.release()
  assert.equal(pool.snapshot().activeCount, 0)
})

test('ExecutionPool project_promote prioritizes ahead of queued write_disjoint on same workspace', async () => {
  const pool = new ExecutionPool(2)
  const hActive = await pool.acquireLease({
    runId: 'run-prio',
    taskId: 'active-edit',
    attemptNumber: 1,
    accountId: 'acc-1',
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/a']
  })

  const order: string[] = []
  const pQueuedDisjoint = pool
    .acquireLease({
      runId: 'run-prio',
      taskId: 'queued-edit',
      attemptNumber: 1,
      accountId: 'acc-2',
      workspacePath: '/repo',
      lockMode: 'write_disjoint',
      ownedPaths: ['src/a/file.ts'],
      onGranted: () => order.push('write_disjoint')
    })
  const pQueuedPromote = pool
    .acquireLease({
      runId: 'run-prio',
      taskId: 'promote',
      attemptNumber: 1,
      accountId: 'acc-3',
      workspacePath: '/repo',
      lockMode: 'project_promote',
      onGranted: () => order.push('project_promote')
    })

  await flushMicrotasks()
  assert.equal(pool.snapshot().queuedCount, 2)

  hActive.release()
  const hPromote = await pQueuedPromote
  assert.deepEqual(order, ['project_promote'])

  hPromote.release()
  const hDisjoint = await pQueuedDisjoint
  assert.deepEqual(order, ['project_promote', 'write_disjoint'])
  hDisjoint.release()
})

test('ExecutionPool aborting queued lease removes queue entry immediately with zero leaked active slots', async () => {
  const pool = new ExecutionPool(1)
  const h1 = await pool.acquireLease({
    runId: 'run-abort',
    taskId: 'holder',
    attemptNumber: 1,
    accountId: 'acc-1',
    workspacePath: '/repo',
    lockMode: 'read'
  })

  const controller = new AbortController()
  let onGrantedCalled = false
  const pQueued = pool.acquireLease({
    runId: 'run-abort',
    taskId: 'waiter',
    attemptNumber: 1,
    accountId: 'acc-2',
    workspacePath: '/repo',
    lockMode: 'project_promote',
    signal: controller.signal,
    onGranted: () => {
      onGrantedCalled = true
    }
  })

  assert.equal(pool.snapshot().queuedCount, 1)
  assert.equal(pool.snapshot().activeCount, 1)

  controller.abort()
  await assert.rejects(() => pQueued, /cancelled/i)

  assert.equal(onGrantedCalled, false)
  assert.equal(pool.snapshot().queuedCount, 0)
  assert.deepEqual(pool.listActiveForRun('run-abort:'), ['run-abort:holder:1'])

  h1.release()
  assert.equal(pool.snapshot().activeCount, 0)
  assert.equal(pool.snapshot().queuedCount, 0)
  assert.deepEqual(pool.listActiveForRun('run-abort:'), [])
})

test('ExecutionPool listActiveForRun and waitForRunDrain resolve true on drain and false on timeout', async () => {
  const pool = new ExecutionPool(4)

  // Immediate true when no matching active slots exist.
  assert.equal(await pool.waitForRunDrain('run-empty:'), true)
  assert.deepEqual(pool.listActiveForRun('run-empty:'), [])

  const h1 = await pool.acquireLease({
    runId: 'run-1',
    taskId: 't1',
    attemptNumber: 1,
    accountId: 'acc-1',
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/a']
  })
  const h2 = await pool.acquireLease({
    runId: 'run-1',
    taskId: 't2',
    attemptNumber: 2,
    accountId: 'acc-2',
    workspacePath: '/repo',
    lockMode: 'write_disjoint',
    ownedPaths: ['src/b']
  })
  const hOther = await pool.acquireLease({
    runId: 'run-2',
    taskId: 't1',
    attemptNumber: 1,
    accountId: 'acc-3',
    workspacePath: '/other',
    lockMode: 'read'
  })

  assert.deepEqual(pool.listActiveForRun('run-1:').sort(), ['run-1:t1:1', 'run-1:t2:2'])
  assert.deepEqual(pool.listActiveForRun('run-2:'), ['run-2:t1:1'])

  // Timeout elapses while slots remain active -> resolves false.
  const timedOut = await pool.waitForRunDrain('run-1:', 15)
  assert.equal(timedOut, false)

  // Wait for drain while releasing sequentially; must stay pending until last matching slot releases.
  let drained = false
  const drainPromise = pool.waitForRunDrain('run-1:', 5000).then((ok) => {
    drained = ok
    return ok
  })

  h1.release()
  await flushMicrotasks()
  assert.equal(drained, false)
  assert.deepEqual(pool.listActiveForRun('run-1:'), ['run-1:t2:2'])

  h2.release()
  assert.equal(await drainPromise, true)
  assert.equal(drained, true)
  assert.deepEqual(pool.listActiveForRun('run-1:'), [])
  // Unrelated run-2 remains active.
  assert.deepEqual(pool.listActiveForRun('run-2:'), ['run-2:t1:1'])

  hOther.release()
  assert.equal(await pool.waitForRunDrain('run-2:'), true)
})
