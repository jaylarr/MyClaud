import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  cleanupStagingArtifacts,
  promoteStagedPatch,
  resumePromotion,
  type PromotionJournal
} from './patchPromoter.ts'
import { writeFileSafely } from './safeWrite.ts'
import type { StagedPatchFileOp } from './verificationGate.ts'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout.trim()
}

function sha256Text(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

function makeMutex(): () => Promise<() => void> {
  let locked = false
  return async () => {
    assert.equal(locked, false, 'Exclusive project lease must not overlap')
    locked = true
    return () => {
      locked = false
    }
  }
}

async function setupGitProject(root: string): Promise<{
  projectRoot: string
  stagingRoot: string
  baselineHead: string
}> {
  const projectRoot = join(root, 'project')
  const stagingRoot = join(root, 'staging')
  await mkdir(join(projectRoot, 'src'), { recursive: true })
  await mkdir(stagingRoot, { recursive: true })

  await writeFile(join(projectRoot, 'src', 'a.ts'), 'export const a = 1\n')
  await writeFile(join(projectRoot, 'src', 'b.ts'), 'export const b = 1\n')
  await writeFile(join(projectRoot, 'src', 'old.ts'), 'export const old = true\n')

  await git(projectRoot, ['init'])
  await git(projectRoot, ['config', 'core.autocrlf', 'false'])
  await git(projectRoot, ['config', 'user.email', 'test@example.com'])
  await git(projectRoot, ['config', 'user.name', 'Test User'])
  await git(projectRoot, ['add', '.'])
  await git(projectRoot, ['commit', '-m', 'init'])
  const baselineHead = await git(projectRoot, ['rev-parse', 'HEAD'])

  return { projectRoot, stagingRoot, baselineHead }
}

function modifyOp(relPath: string, before: string, after: string): StagedPatchFileOp {
  return {
    relPath,
    op: 'modify',
    preHash: sha256Text(before),
    postHash: sha256Text(after),
    sizeBytes: Buffer.byteLength(after),
    contentBase64: Buffer.from(after, 'utf8').toString('base64')
  }
}

function addOp(relPath: string, after: string): StagedPatchFileOp {
  return {
    relPath,
    op: 'add',
    preHash: null,
    postHash: sha256Text(after),
    sizeBytes: Buffer.byteLength(after),
    contentBase64: Buffer.from(after, 'utf8').toString('base64')
  }
}

function deleteOp(relPath: string, before: string): StagedPatchFileOp {
  return {
    relPath,
    op: 'delete',
    preHash: sha256Text(before),
    postHash: null,
    sizeBytes: 0
  }
}

test('promoteStagedPatch applies add/modify/delete atomically under exclusive lease and commits journal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-promote-clean-'))
  try {
    const { projectRoot, stagingRoot, baselineHead } = await setupGitProject(root)
    const journalPath = join(stagingRoot, 'run-1', 'journal.json')
    let leaseCount = 0
    const acquireExclusiveLease = async (): Promise<() => void> => {
      leaseCount += 1
      return () => {
        leaseCount -= 1
      }
    }

    const files: StagedPatchFileOp[] = [
      modifyOp('src/a.ts', 'export const a = 1\n', 'export const a = 2\n'),
      addOp('src/new.ts', 'export const added = true\n'),
      deleteOp('src/old.ts', 'export const old = true\n')
    ]

    const res = await promoteStagedPatch({
      projectRoot,
      runId: 'run-1',
      baselineHead,
      files,
      journalPath,
      acquireExclusiveLease
    })

    assert.equal(leaseCount, 0)
    assert.equal(res.ok, true)
    assert.equal(res.verdict, 'delivered')
    assert.equal(res.phase, 'committed')
    assert.deepEqual(res.appliedPaths, ['src/a.ts', 'src/new.ts', 'src/old.ts'])
    assert.equal(await readFile(join(projectRoot, 'src', 'a.ts'), 'utf8'), 'export const a = 2\n')
    assert.equal(
      await readFile(join(projectRoot, 'src', 'new.ts'), 'utf8'),
      'export const added = true\n'
    )
    assert.equal(await stat(join(projectRoot, 'src', 'old.ts')).catch(() => null), null)

    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as PromotionJournal
    assert.equal(journal.phase, 'committed')
    assert.equal(
      journal.files.every((f) => f.status === 'applied'),
      true
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('interrupted mid-promotion resumes cleanly via resumePromotion without reapplying file 1', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-promote-resume-'))
  try {
    const { projectRoot, stagingRoot, baselineHead } = await setupGitProject(root)
    const journalPath = join(stagingRoot, 'run-crash', 'journal.json')
    const mutex = makeMutex()

    const files: StagedPatchFileOp[] = [
      modifyOp('src/a.ts', 'export const a = 1\n', 'export const a = 10\n'),
      modifyOp('src/b.ts', 'export const b = 1\n', 'export const b = 20\n')
    ]

    let writes = 0
    const crashAfterFirst: typeof writeFileSafely = async (target, data, mode) => {
      writes += 1
      if (writes === 2) {
        throw new Error('Simulated crash after file 1')
      }
      await writeFileSafely(target, data, mode)
    }

    const failed = await promoteStagedPatch({
      projectRoot,
      runId: 'run-crash',
      baselineHead,
      files,
      journalPath,
      acquireExclusiveLease: mutex,
      writeFileFn: crashAfterFirst
    })

    assert.equal(failed.ok, false)
    assert.equal(failed.phase, 'failed')
    assert.deepEqual(failed.appliedPaths, ['src/a.ts'])
    assert.equal(await readFile(join(projectRoot, 'src', 'a.ts'), 'utf8'), 'export const a = 10\n')
    assert.equal(await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'), 'export const b = 1\n')

    const midJournal = JSON.parse(await readFile(journalPath, 'utf8')) as PromotionJournal
    assert.equal(midJournal.phase, 'failed')
    assert.equal(midJournal.files[0]?.status, 'applied')
    assert.equal(midJournal.files[1]?.status, 'pending')

    // Resume on restart: file 1 matches postHash, file 2 matches preHash -> completes cleanly
    const resumed = await resumePromotion({
      journalPath,
      acquireExclusiveLease: mutex
    })
    assert.equal(resumed.ok, true)
    assert.equal(resumed.verdict, 'delivered')
    assert.equal(resumed.phase, 'committed')
    assert.equal(await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'), 'export const b = 20\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('ENOSPC full-disk failure preserves journal and clean files, and retry succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-promote-enospc-'))
  try {
    const { projectRoot, stagingRoot, baselineHead } = await setupGitProject(root)
    const journalPath = join(stagingRoot, 'run-enospc', 'journal.json')
    const mutex = makeMutex()

    const files: StagedPatchFileOp[] = [
      modifyOp('src/a.ts', 'export const a = 1\n', 'export const a = 99\n'),
      modifyOp('src/b.ts', 'export const b = 1\n', 'export const b = 99\n')
    ]

    const enospcWrite: typeof writeFileSafely = async () => {
      const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
      err.code = 'ENOSPC'
      throw err
    }

    const failed = await promoteStagedPatch({
      projectRoot,
      runId: 'run-enospc',
      baselineHead,
      files,
      journalPath,
      acquireExclusiveLease: mutex,
      writeFileFn: enospcWrite
    })

    assert.equal(failed.ok, false)
    assert.equal(failed.verdict, 'not_delivered')
    assert.equal(failed.phase, 'failed')
    assert.match(failed.reason ?? '', /ENOSPC/)
    assert.equal(await readFile(join(projectRoot, 'src', 'a.ts'), 'utf8'), 'export const a = 1\n')
    assert.equal(await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'), 'export const b = 1\n')

    const retried = await resumePromotion({
      journalPath,
      acquireExclusiveLease: mutex
    })
    assert.equal(retried.ok, true)
    assert.equal(retried.phase, 'committed')
    assert.equal(await readFile(join(projectRoot, 'src', 'a.ts'), 'utf8'), 'export const a = 99\n')
    assert.equal(await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'), 'export const b = 99\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('externally modified destination produces conflict, preserves user edit and staging journal, and blocks moved HEAD/dirty index', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-promote-conflict-'))
  try {
    const { projectRoot, stagingRoot, baselineHead } = await setupGitProject(root)
    const journalPath = join(stagingRoot, 'run-conflict', 'journal.json')
    const mutex = makeMutex()

    const files: StagedPatchFileOp[] = [
      modifyOp('src/a.ts', 'export const a = 1\n', 'export const a = 2\n'),
      modifyOp('src/b.ts', 'export const b = 1\n', 'export const b = 2\n')
    ]

    // External user edit on src/b.ts before promotion
    await writeFile(join(projectRoot, 'src', 'b.ts'), 'export const b = 777 // user edit\n')

    const conflictRes = await promoteStagedPatch({
      projectRoot,
      runId: 'run-conflict',
      baselineHead,
      files,
      journalPath,
      acquireExclusiveLease: mutex
    })

    assert.equal(conflictRes.ok, false)
    assert.equal(conflictRes.verdict, 'conflict')
    assert.equal(conflictRes.phase, 'conflict')
    assert.deepEqual(conflictRes.conflictPaths, ['src/b.ts'])
    // Neither file was overwritten; user edit and clean a.ts are preserved, and journal remains
    assert.equal(await readFile(join(projectRoot, 'src', 'a.ts'), 'utf8'), 'export const a = 1\n')
    assert.equal(
      await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'),
      'export const b = 777 // user edit\n'
    )
    const conflictJournal = JSON.parse(await readFile(journalPath, 'utf8')) as PromotionJournal
    assert.equal(conflictJournal.phase, 'conflict')
    assert.deepEqual(conflictJournal.conflictPaths, ['src/b.ts'])

    // Also test conflict detected on resume after mid-promotion external edit
    await writeFile(join(projectRoot, 'src', 'b.ts'), 'export const b = 1\n')
    const resumeJournalPath = join(stagingRoot, 'run-resume-conflict', 'journal.json')
    let count = 0
    await promoteStagedPatch({
      projectRoot,
      runId: 'run-resume-conflict',
      baselineHead,
      files,
      journalPath: resumeJournalPath,
      acquireExclusiveLease: mutex,
      writeFileFn: async (target, data, mode) => {
        count += 1
        if (count === 2) throw new Error('crash')
        await writeFileSafely(target, data, mode)
      }
    })
    // User edits src/b.ts while paused/failed
    await writeFile(join(projectRoot, 'src', 'b.ts'), 'export const b = 888 // concurrent edit\n')
    const resumeConflict = await resumePromotion({
      journalPath: resumeJournalPath,
      acquireExclusiveLease: mutex
    })
    assert.equal(resumeConflict.ok, false)
    assert.equal(resumeConflict.verdict, 'conflict')
    assert.deepEqual(resumeConflict.conflictPaths, ['src/b.ts'])
    assert.equal(
      await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'),
      'export const b = 888 // concurrent edit\n'
    )

    // Restore clean files and test dirty Git index rejection
    await git(projectRoot, ['checkout', '--', 'src/a.ts', 'src/b.ts'])
    await writeFile(join(projectRoot, 'src', 'a.ts'), 'export const a = 555\n')
    await git(projectRoot, ['add', 'src/a.ts'])
    const dirtyIndexRes = await promoteStagedPatch({
      projectRoot,
      runId: 'run-dirty-index',
      baselineHead,
      files: [modifyOp('src/b.ts', 'export const b = 1\n', 'export const b = 2\n')],
      journalPath: join(stagingRoot, 'run-dirty-index', 'journal.json'),
      acquireExclusiveLease: mutex
    })
    assert.equal(dirtyIndexRes.ok, false)
    assert.equal(dirtyIndexRes.verdict, 'conflict')
    assert.equal(await readFile(join(projectRoot, 'src', 'b.ts'), 'utf8'), 'export const b = 1\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanupStagingArtifacts removes only run-owned directory and rejects unsafe paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-cleanup-'))
  try {
    const stagingRoot = join(root, 'staging')
    const run1Dir = join(stagingRoot, 'run-1')
    const run2Dir = join(stagingRoot, 'run-2')
    const outsideDir = join(root, 'outside')
    await mkdir(run1Dir, { recursive: true })
    await mkdir(run2Dir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(run1Dir, 'patch.json'), '{}')
    await writeFile(join(run2Dir, 'patch.json'), '{}')
    await writeFile(join(outsideDir, 'keep.txt'), 'keep')

    const removed = await cleanupStagingArtifacts(stagingRoot, 'run-1')
    assert.equal(removed.removed, true)
    assert.equal(await stat(run1Dir).catch(() => null), null)
    assert.equal((await stat(run2Dir)).isDirectory(), true)
    assert.equal(await readFile(join(outsideDir, 'keep.txt'), 'utf8'), 'keep')

    await assert.rejects(() => cleanupStagingArtifacts(stagingRoot, '../outside'))
    await assert.rejects(() => cleanupStagingArtifacts(stagingRoot, '.'))
    await assert.rejects(() => cleanupStagingArtifacts(stagingRoot, 'a/b'))

    // Symlink/junction escape check
    const linkPath = join(stagingRoot, 'escape-link')
    await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(() => cleanupStagingArtifacts(stagingRoot, 'escape-link'))
    assert.equal(await readFile(join(outsideDir, 'keep.txt'), 'utf8'), 'keep')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
