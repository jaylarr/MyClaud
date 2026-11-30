import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  allocateTaskWorkspace,
  collectAndValidateTaskPatch,
  discardTaskWorkspace,
  inspectProjectForEdits,
  recoverOrphanedWorkspaces,
  type RunWorkspaceManifest
} from './taskWorkspace.ts'

const execFileAsync = promisify(execFile)

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true })
  return stdout.trim()
}

interface RepoSnapshot {
  head: string
  statusPorcelain: string
  indexHash: string
  configHash: string
  files: Record<string, string>
}

async function walkFilesForSnapshot(
  root: string,
  currentDir: string,
  out: Record<string, string>
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.name === '.git') continue
    const full = join(currentDir, entry.name)
    const rel = relative(root, full).split(sep).join('/')
    if (entry.isSymbolicLink()) {
      out[rel] = 'SYMLINK'
    } else if (entry.isDirectory()) {
      await walkFilesForSnapshot(root, full, out)
    } else if (entry.isFile()) {
      out[rel] = sha256Hex(await readFile(full))
    }
  }
}

async function captureRepoSnapshot(repoRoot: string): Promise<RepoSnapshot> {
  const head = await gitCmd(repoRoot, ['rev-parse', 'HEAD'])
  const { stdout: statusPorcelain } = await execFileAsync(
    'git',
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v1'],
    { cwd: repoRoot, windowsHide: true }
  )
  const indexHash = sha256Hex(await readFile(join(repoRoot, '.git', 'index')))
  const configHash = sha256Hex(await readFile(join(repoRoot, '.git', 'config')))
  const files: Record<string, string> = {}
  await walkFilesForSnapshot(repoRoot, repoRoot, files)
  return {
    head,
    statusPorcelain,
    indexHash,
    configHash,
    files
  }
}

async function createTempGitRepo(initialFiles: Record<string, string | Buffer>): Promise<{
  root: string
  repo: string
  staging: string
  headSha: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'mya-s4-'))
  const repo = join(root, 'project')
  const staging = join(root, 'staging')
  await mkdir(repo, { recursive: true })
  await mkdir(staging, { recursive: true })

  await gitCmd(repo, ['init'])
  await gitCmd(repo, ['config', 'user.name', 'Mya Test'])
  await gitCmd(repo, ['config', 'user.email', 'mya-test@example.com'])
  await gitCmd(repo, ['config', 'core.autocrlf', 'false'])

  for (const [relPath, content] of Object.entries(initialFiles)) {
    const abs = join(repo, ...relPath.split('/'))
    await mkdir(join(abs, '..'), { recursive: true })
    await writeFile(abs, content)
  }

  await gitCmd(repo, ['add', '-A'])
  await gitCmd(repo, ['commit', '-m', 'baseline'])
  const headSha = await gitCmd(repo, ['rev-parse', 'HEAD'])
  return { root, repo, staging, headSha }
}

test('inspectProjectForEdits rejects non-Git, unborn HEAD, and dirty repos with clear operator guidance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-preflight-'))
  try {
    // 1. Non-Git folder
    const plainDir = join(root, 'plain')
    await mkdir(plainDir, { recursive: true })
    await writeFile(join(plainDir, 'notes.txt'), 'hello', 'utf8')
    const nonGit = await inspectProjectForEdits(plainDir, ['notes.txt'])
    assert.equal(nonGit.eligible, false)
    assert.equal(nonGit.isGitRepo, false)
    assert.equal(nonGit.isDirty, false)
    assert.match(nonGit.reason ?? '', /clean Git project/i)
    assert.match(nonGit.reason ?? '', /normal chat and read-only missions remain available/i)

    // 2. Unborn Git repo (no commits)
    const unbornDir = join(root, 'unborn')
    await mkdir(unbornDir, { recursive: true })
    await gitCmd(unbornDir, ['init'])
    const unborn = await inspectProjectForEdits(unbornDir)
    assert.equal(unborn.eligible, false)
    assert.equal(unborn.isGitRepo, true)
    assert.match(unborn.reason ?? '', /normal chat and read-only missions remain available/i)

    // 3. Clean Git repo -> eligible with scopedHashes
    const gitDir = join(root, 'gitrepo')
    await mkdir(join(gitDir, 'src'), { recursive: true })
    await gitCmd(gitDir, ['init'])
    await gitCmd(gitDir, ['config', 'user.name', 'Mya Test'])
    await gitCmd(gitDir, ['config', 'user.email', 'mya-test@example.com'])
    await gitCmd(gitDir, ['config', 'core.autocrlf', 'false'])
    await writeFile(join(gitDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    await writeFile(join(gitDir, 'src', 'b.ts'), 'export const b = 2\n', 'utf8')
    await gitCmd(gitDir, ['add', '-A'])
    await gitCmd(gitDir, ['commit', '-m', 'init'])

    const clean = await inspectProjectForEdits(gitDir, ['src'])
    assert.equal(clean.eligible, true)
    assert.equal(clean.isGitRepo, true)
    assert.equal(clean.isDirty, false)
    assert.ok(clean.headSha && clean.headSha.length >= 40)
    assert.equal(clean.scopedHashes['src/a.ts'], sha256Hex('export const a = 1\n'))
    assert.equal(clean.scopedHashes['src/b.ts'], sha256Hex('export const b = 2\n'))

    // 4. Dirty tracked working tree modification
    await writeFile(join(gitDir, 'src', 'a.ts'), 'export const a = 99\n', 'utf8')
    const dirtyTracked = await inspectProjectForEdits(gitDir, ['src/a.ts'])
    assert.equal(dirtyTracked.eligible, false)
    assert.equal(dirtyTracked.isGitRepo, true)
    assert.equal(dirtyTracked.isDirty, true)
    assert.match(dirtyTracked.reason ?? '', /clean Git project/i)
    assert.match(dirtyTracked.reason ?? '', /normal chat and read-only missions remain available/i)

    // 5. Dirty staged index change
    await gitCmd(gitDir, ['checkout', '--', 'src/a.ts'])
    await writeFile(join(gitDir, 'src', 'staged.ts'), 'export const s = 1\n', 'utf8')
    await gitCmd(gitDir, ['add', 'src/staged.ts'])
    const dirtyStaged = await inspectProjectForEdits(gitDir)
    assert.equal(dirtyStaged.eligible, false)
    assert.equal(dirtyStaged.isDirty, true)

    // 6. Dirty untracked file
    await gitCmd(gitDir, ['reset', 'HEAD', 'src/staged.ts'])
    const dirtyUntracked = await inspectProjectForEdits(gitDir)
    assert.equal(dirtyUntracked.eligible, false)
    assert.equal(dirtyUntracked.isDirty, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('allocateTaskWorkspace enforces ownership, staging containment, and read-only view invariants', async () => {
  const { root, repo, staging, headSha } = await createTempGitRepo({
    'src/owned/base.ts': 'export const base = 1\n',
    'src/other/secret.ts': 'export const secret = 2\n'
  })

  try {
    // Reject empty ownedPaths on mutating role
    await assert.rejects(
      allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-1',
        taskId: 'task-empty',
        attemptNumber: 1,
        baselineHead: headSha,
        role: 'workspace_edit',
        ownedPaths: [],
        stagingRoot: staging
      }),
      /non-empty ownedPaths/i
    )

    // Reject '.' unless allowWholeRepoEdit is true
    await assert.rejects(
      allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-1',
        taskId: 'task-dot',
        attemptNumber: 1,
        baselineHead: headSha,
        role: 'workspace_edit_and_shell',
        ownedPaths: ['.'],
        stagingRoot: staging
      }),
      /Whole-repository ownership/i
    )

    // Reject stagingRoot inside projectRoot
    await assert.rejects(
      allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-1',
        taskId: 'task-bad-stage',
        attemptNumber: 1,
        baselineHead: headSha,
        role: 'workspace_edit',
        ownedPaths: ['src/owned'],
        stagingRoot: join(repo, '.tmp-staging')
      }),
      /strictly outside projectRoot/i
    )

    // Reject traversal or .git in ownedPaths
    await assert.rejects(
      allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-1',
        taskId: 'task-git',
        attemptNumber: 1,
        baselineHead: headSha,
        role: 'workspace_edit',
        ownedPaths: ['.git/hooks'],
        stagingRoot: staging
      }),
      /Git metadata/i
    )

    // Read-only baseline worktree succeeds when unmodified and rejects any write
    const roHandle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-ro',
      taskId: 'audit-1',
      attemptNumber: 1,
      baselineHead: headSha,
      role: 'research_readonly',
      ownedPaths: [],
      stagingRoot: staging
    })
    const roClean = await collectAndValidateTaskPatch(roHandle)
    assert.equal(roClean.ok, true)
    if (roClean.ok) {
      assert.equal(roClean.patch.files.length, 0)
    }

    await writeFile(join(roHandle.worktreePath, 'src', 'owned', 'illegal.ts'), 'nope\n', 'utf8')
    const roDirty = await collectAndValidateTaskPatch(roHandle)
    assert.equal(roDirty.ok, false)
    if (!roDirty.ok) {
      assert.match(roDirty.reason, /Read-only/i)
      assert.ok(roDirty.violations.length >= 1)
    }
    const discardRo = await discardTaskWorkspace(roHandle)
    assert.equal(discardRo.ok, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('concurrent disjoint edit worktrees produce independent TaskPatchArtifacts and atomic manifest entries', async () => {
  const { root, repo, staging, headSha } = await createTempGitRepo({
    'src/alpha/a.ts': 'export const alpha = 1\n',
    'src/beta/b.ts': 'export const beta = 1\n',
    'src/shared/unchanged.ts': 'export const shared = true\n'
  })

  try {
    const beforeSnap = await captureRepoSnapshot(repo)

    const [hAlpha, hBeta] = await Promise.all([
      allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-parallel',
        taskId: 'task-alpha',
        attemptNumber: 1,
        baselineHead: headSha,
        role: 'workspace_edit',
        ownedPaths: ['src/alpha'],
        stagingRoot: staging
      }),
      allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-parallel',
        taskId: 'task-beta',
        attemptNumber: 1,
        baselineHead: headSha,
        role: 'workspace_edit_and_shell',
        ownedPaths: ['src/beta'],
        stagingRoot: staging
      })
    ])

    // Both entries persisted in manifest without race overwrite
    const manifestRaw = await readFile(hAlpha.manifestPath, 'utf8')
    const manifest = JSON.parse(manifestRaw) as RunWorkspaceManifest
    assert.ok(manifest.entries['task-alpha-a1'])
    assert.ok(manifest.entries['task-beta-a1'])
    assert.equal(manifest.entries['task-alpha-a1']?.status, 'active')
    assert.equal(manifest.entries['task-beta-a1']?.status, 'active')

    // Concurrently mutate each disjoint worktree
    await Promise.all([
      (async () => {
        await writeFile(
          join(hAlpha.worktreePath, 'src', 'alpha', 'a.ts'),
          'export const alpha = 2\n',
          'utf8'
        )
        await writeFile(
          join(hAlpha.worktreePath, 'src', 'alpha', 'new-alpha.ts'),
          'export const extra = 3\n',
          'utf8'
        )
      })(),
      writeFile(
        join(hBeta.worktreePath, 'src', 'beta', 'b.ts'),
        'export const beta = 42\n',
        'utf8'
      )
    ])

    const [resAlpha, resBeta] = await Promise.all([
      collectAndValidateTaskPatch(hAlpha),
      collectAndValidateTaskPatch(hBeta)
    ])

    assert.equal(resAlpha.ok, true)
    assert.equal(resBeta.ok, true)
    if (resAlpha.ok && resBeta.ok) {
      assert.equal(resAlpha.patch.runId, 'run-parallel')
      assert.equal(resAlpha.patch.taskId, 'task-alpha')
      assert.equal(resAlpha.patch.baselineHead, headSha)
      assert.deepEqual(resAlpha.patch.ownedPaths, ['src/alpha'])
      assert.deepEqual(
        resAlpha.patch.files.map((f) => [f.relPath, f.op]),
        [
          ['src/alpha/a.ts', 'modify'],
          ['src/alpha/new-alpha.ts', 'add']
        ]
      )
      const modAlpha = resAlpha.patch.files[0]!
      assert.equal(modAlpha.preHash, sha256Hex('export const alpha = 1\n'))
      assert.equal(modAlpha.postHash, sha256Hex('export const alpha = 2\n'))
      assert.equal(
        Buffer.from(modAlpha.contentBase64 ?? '', 'base64').toString('utf8'),
        'export const alpha = 2\n'
      )
      const addAlpha = resAlpha.patch.files[1]!
      assert.equal(addAlpha.preHash, null)
      assert.equal(addAlpha.postHash, sha256Hex('export const extra = 3\n'))

      assert.deepEqual(
        resBeta.patch.files.map((f) => [f.relPath, f.op]),
        [['src/beta/b.ts', 'modify']]
      )
      assert.equal(resBeta.patch.files[0]!.preHash, sha256Hex('export const beta = 1\n'))
      assert.equal(resBeta.patch.files[0]!.postHash, sha256Hex('export const beta = 42\n'))
    }

    // Target checkout untouched
    const afterSnap = await captureRepoSnapshot(repo)
    assert.deepEqual(afterSnap, beforeSnap)

    assert.equal((await discardTaskWorkspace(hAlpha)).ok, true)
    assert.equal((await discardTaskWorkspace(hBeta)).ok, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('handles spaces in filenames, Unicode paths, nested paths, owned renames, deletions, and untracked files', async () => {
  const spacePath = 'src/owned/dir with spaces/old name.txt'
  const unicodePath = 'src/owned/café 日本語/résumé.md'
  const nestedDeletePath = 'src/owned/deep/nested/obsolete.ts'

  const { root, repo, staging, headSha } = await createTempGitRepo({
    [spacePath]: 'original space content\n',
    [unicodePath]: 'initial unicode\n',
    [nestedDeletePath]: 'export const obsolete = true\n'
  })

  try {
    const handle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-paths',
      taskId: 'task-paths',
      attemptNumber: 1,
      baselineHead: headSha,
      role: 'workspace_edit',
      ownedPaths: ['src/owned'],
      stagingRoot: staging
    })

    // Staged git mv with spaces
    const renamedSpacePath = 'src/owned/dir with spaces/new name.txt'
    await gitCmd(handle.worktreePath, ['mv', spacePath, renamedSpacePath])

    // Modify Unicode file
    await writeFile(
      join(handle.worktreePath, ...unicodePath.split('/')),
      'updated café 日本語\n',
      'utf8'
    )

    // Delete nested file
    await rm(join(handle.worktreePath, ...nestedDeletePath.split('/')))

    // Untracked nested Unicode + spaces addition
    const untrackedPath = 'src/owned/nested dir/sub/hello 世界.ts'
    const untrackedAbs = join(handle.worktreePath, ...untrackedPath.split('/'))
    await mkdir(join(untrackedAbs, '..'), { recursive: true })
    await writeFile(untrackedAbs, 'export const greeting = "世界"\n', 'utf8')

    const res = await collectAndValidateTaskPatch(handle)
    assert.equal(res.ok, true, res.ok ? '' : res.reason)
    if (res.ok) {
      const byPath = new Map(res.patch.files.map((f) => [f.relPath, f]))

      const renameTarget = byPath.get(renamedSpacePath)
      assert.ok(renameTarget)
      assert.equal(renameTarget.op, 'add')
      assert.equal(renameTarget.preHash, null)
      assert.equal(renameTarget.postHash, sha256Hex('original space content\n'))

      const renameSource = byPath.get(spacePath)
      assert.ok(renameSource)
      assert.equal(renameSource.op, 'delete')
      assert.equal(renameSource.preHash, sha256Hex('original space content\n'))
      assert.equal(renameSource.postHash, null)
      assert.equal(renameSource.contentBase64, undefined)

      const uniOp = byPath.get(unicodePath)
      assert.ok(uniOp)
      assert.equal(uniOp.op, 'modify')
      assert.equal(uniOp.preHash, sha256Hex('initial unicode\n'))
      assert.equal(uniOp.postHash, sha256Hex('updated café 日本語\n'))

      const delOp = byPath.get(nestedDeletePath)
      assert.ok(delOp)
      assert.equal(delOp.op, 'delete')
      assert.equal(delOp.preHash, sha256Hex('export const obsolete = true\n'))
      assert.equal(delOp.postHash, null)
      assert.equal(delOp.sizeBytes, 0)
      assert.equal(delOp.contentBase64, undefined)

      const addOp = byPath.get(untrackedPath)
      assert.ok(addOp)
      assert.equal(addOp.op, 'add')
      assert.equal(addOp.preHash, null)
      assert.equal(addOp.postHash, sha256Hex('export const greeting = "世界"\n'))
    }

    assert.equal((await discardTaskWorkspace(handle)).ok, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects binary, oversized, symlink/junction escapes, .git tampering, unowned edits, ambiguous renames, and keeps target repo byte-identical', async () => {
  const { root, repo, staging, headSha } = await createTempGitRepo({
    'src/owned/code.ts': 'export const ok = 1\n',
    'src/owned/move-me.ts': 'export const moveMe = 1\n',
    'src/other/keep.ts': 'export const keep = 1\n'
  })
  const outsideDir = join(root, 'outside-secret')
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET_DATA', 'utf8')

  try {
    const baselineSnap = await captureRepoSnapshot(repo)
    let attempt = 0

    const runRejectedCase = async (
      mutate: (worktreePath: string) => Promise<void>,
      expectedPattern: RegExp,
      collectOpts?: { maxFileBytes?: number; allowBinary?: boolean }
    ): Promise<void> => {
      attempt++
      const handle = await allocateTaskWorkspace({
        projectRoot: repo,
        runId: 'run-rejects',
        taskId: 'reject-case',
        attemptNumber: attempt,
        baselineHead: headSha,
        role: 'workspace_edit_and_shell',
        ownedPaths: ['src/owned'],
        stagingRoot: staging
      })
      try {
        await mutate(handle.worktreePath)
        const res = await collectAndValidateTaskPatch(handle, collectOpts)
        assert.equal(res.ok, false, `Expected rejection matching ${String(expectedPattern)}`)
        if (!res.ok) {
          assert.ok(
            expectedPattern.test(res.reason) ||
              res.violations.some((v) => expectedPattern.test(v)),
            `Expected ${String(expectedPattern)}, got reason="${res.reason}" violations=${JSON.stringify(res.violations)}`
          )
        }
      } finally {
        await discardTaskWorkspace(handle)
        const afterSnap = await captureRepoSnapshot(repo)
        assert.deepEqual(afterSnap, baselineSnap)
      }
    }

    // 1. Binary file (NUL byte)
    await runRejectedCase(async (wt) => {
      await writeFile(join(wt, 'src', 'owned', 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]))
    }, /Binary file rejected/i)

    // 2. Oversized file
    await runRejectedCase(
      async (wt) => {
        await writeFile(join(wt, 'src', 'owned', 'big.txt'), 'x'.repeat(1024), 'utf8')
      },
      /exceeds maxFileBytes/i,
      { maxFileBytes: 256 }
    )

    // 3. Windows NTFS junction escape inside ownedPaths
    if (process.platform === 'win32') {
      await runRejectedCase(async (wt) => {
        const juncPath = join(wt, 'src', 'owned', 'escape-junc')
        await execFileAsync('cmd', ['/c', 'mklink', '/J', juncPath, outsideDir], {
          windowsHide: true
        })
      }, /Symlink or Windows junction rejected/i)
    }

    // 4. Cross-task / unowned file edit
    await runRejectedCase(async (wt) => {
      await writeFile(join(wt, 'src', 'other', 'keep.ts'), 'export const keep = 999\n', 'utf8')
    }, /Unowned path modification rejected/i)

    // 5. Case-folded alias targeting unowned file
    await runRejectedCase(async (wt) => {
      await writeFile(join(wt, 'SRC', 'OTHER', 'keep.ts'), 'export const keep = 888\n', 'utf8')
    }, /Unowned path modification rejected/i)

    // 6. Ambiguous rename where target is outside ownedPaths
    await runRejectedCase(async (wt) => {
      await gitCmd(wt, ['mv', 'src/owned/move-me.ts', 'src/other/moved-out.ts'])
    }, /rename outside ownedPaths/i)

    // 7. Ambiguous rename where source is outside ownedPaths
    await runRejectedCase(async (wt) => {
      await gitCmd(wt, ['mv', 'src/other/keep.ts', 'src/owned/stolen.ts'])
    }, /rename outside ownedPaths/i)

    // 8. .git pointer tampering inside worktree (unlink first since Windows marks .git hidden)
    await runRejectedCase(async (wt) => {
      await rm(join(wt, '.git'), { force: true })
      await writeFile(join(wt, '.git'), 'gitdir: C:/evil/.git\n', 'utf8')
    }, /\.git pointer/i)

    // 9. Advancing HEAD via git commit inside worktree
    await runRejectedCase(async (wt) => {
      await writeFile(join(wt, 'src', 'owned', 'code.ts'), 'export const ok = 2\n', 'utf8')
      await gitCmd(wt, ['add', 'src/owned/code.ts'])
      await gitCmd(wt, ['commit', '-m', 'worker committed illegally'])
    }, /HEAD changed from baseline/i)

    // 10. Nested .git directory inside ownedPaths
    await runRejectedCase(async (wt) => {
      const nestedRepo = join(wt, 'src', 'owned', 'nested-repo')
      await mkdir(nestedRepo, { recursive: true })
      await gitCmd(nestedRepo, ['init'])
      await writeFile(join(nestedRepo, 'inner.txt'), 'hi\n', 'utf8')
    }, /Directory or trailing-slash|Git metadata|nested/i)

    // 11. Staged gitlink (160000) rejection
    await runRejectedCase(async (wt) => {
      // Create a gitlink entry in index via update-index --cacheinfo 160000,<commit>,src/owned/submod
      await gitCmd(wt, [
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${headSha},src/owned/submod`
      ])
    }, /Unexpected staged Git entry mode|Unexpected non-regular|Path component missing/i)

    // Also verify allowBinary: true permits binary when explicitly requested
    attempt++
    const binHandle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-rejects',
      taskId: 'allow-bin',
      attemptNumber: attempt,
      baselineHead: headSha,
      role: 'workspace_edit',
      ownedPaths: ['src/owned'],
      stagingRoot: staging
    })
    await writeFile(join(binHandle.worktreePath, 'src', 'owned', 'ok.bin'), Buffer.from([1, 0, 2]))
    const binOk = await collectAndValidateTaskPatch(binHandle, { allowBinary: true })
    assert.equal(binOk.ok, true)
    await discardTaskWorkspace(binHandle)
    assert.deepEqual(await captureRepoSnapshot(repo), baselineSnap)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserves concurrent user edits and Git index in target checkout across collection and discard', async () => {
  const { root, repo, staging, headSha } = await createTempGitRepo({
    'src/owned/worker.ts': 'export const w = 1\n',
    'src/user/app.ts': 'export const u = 1\n'
  })

  try {
    const handle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-concurrent-user',
      taskId: 'task-w',
      attemptNumber: 1,
      baselineHead: headSha,
      role: 'workspace_edit',
      ownedPaths: ['src/owned'],
      stagingRoot: staging
    })

    // User concurrently modifies target checkout AND stages a change in target index
    await writeFile(join(repo, 'src', 'user', 'app.ts'), 'export const u = 999 // user wip\n', 'utf8')
    await writeFile(join(repo, 'src', 'owned', 'worker.ts'), 'export const w = 555 // user edit\n', 'utf8')
    await gitCmd(repo, ['add', 'src/owned/worker.ts'])

    const userSnapBefore = await captureRepoSnapshot(repo)

    // Worker edits inside its isolated worktree
    await writeFile(join(handle.worktreePath, 'src', 'owned', 'worker.ts'), 'export const w = 2\n', 'utf8')
    const patchRes = await collectAndValidateTaskPatch(handle)
    assert.equal(patchRes.ok, true)
    if (patchRes.ok) {
      assert.equal(patchRes.patch.files[0]?.preHash, sha256Hex('export const w = 1\n'))
      assert.equal(patchRes.patch.files[0]?.postHash, sha256Hex('export const w = 2\n'))
    }

    assert.equal((await discardTaskWorkspace(handle)).ok, true)

    // User's concurrent edits and staged index must be completely untouched
    const userSnapAfter = await captureRepoSnapshot(repo)
    assert.deepEqual(userSnapAfter, userSnapBefore)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('handles locked/busy files during discardTaskWorkspace and cleans up orphans via recoverOrphanedWorkspaces', async () => {
  const { root, repo, staging, headSha } = await createTempGitRepo({
    'src/owned/locked.txt': 'lock me\n'
  })

  try {
    const repoSnapBefore = await captureRepoSnapshot(repo)

    // 1. Transient cwd lock that exits shortly after discard starts
    const transientHandle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-lock-transient',
      taskId: 'task-lock',
      attemptNumber: 1,
      baselineHead: headSha,
      role: 'workspace_edit',
      ownedPaths: ['src/owned'],
      stagingRoot: staging
    })
    const transientLocker = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => process.exit(0), 150)'],
      { cwd: transientHandle.worktreePath, stdio: 'ignore', windowsHide: true }
    )
    await new Promise<void>((resolvePromise, reject) => {
      transientLocker.once('spawn', () => resolvePromise())
      transientLocker.once('error', reject)
    })

    try {
      const transientDiscard = await discardTaskWorkspace(transientHandle)
      assert.equal(transientDiscard.ok, true)
    } finally {
      if (transientLocker.exitCode === null) {
        transientLocker.kill()
      }
      await new Promise<void>((resolvePromise) => {
        if (transientLocker.exitCode !== null) return resolvePromise()
        transientLocker.once('close', () => resolvePromise())
      })
    }

    // 2. Persistent cwd lock during discardTaskWorkspace -> fails gracefully, preserves target repo,
    //    and recovers cleanly once lock is released
    const persistentHandle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-orphan-crashed',
      taskId: 'task-stuck',
      attemptNumber: 1,
      baselineHead: headSha,
      role: 'workspace_edit',
      ownedPaths: ['src/owned'],
      stagingRoot: staging
    })
    const activeHandle = await allocateTaskWorkspace({
      projectRoot: repo,
      runId: 'run-active-keep',
      taskId: 'task-live',
      attemptNumber: 1,
      baselineHead: headSha,
      role: 'workspace_edit',
      ownedPaths: ['src/owned'],
      stagingRoot: staging
    })

    const stuckLocker = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { cwd: persistentHandle.worktreePath, stdio: 'ignore', windowsHide: true }
    )
    await new Promise<void>((resolvePromise, reject) => {
      stuckLocker.once('spawn', () => resolvePromise())
      stuckLocker.once('error', reject)
    })
    try {
      const failedDiscard = await discardTaskWorkspace(persistentHandle)
      if (process.platform === 'win32') {
        assert.equal(failedDiscard.ok, false)
        const manifest = JSON.parse(
          await readFile(persistentHandle.manifestPath, 'utf8')
        ) as RunWorkspaceManifest
        assert.equal(manifest.entries['task-stuck-a1']?.status, 'cleanup_pending')
      }
    } finally {
      stuckLocker.kill()
      await new Promise<void>((resolvePromise) => {
        if (stuckLocker.exitCode !== null) return resolvePromise()
        stuckLocker.once('close', () => resolvePromise())
      })
    }

    // Target repo unaffected
    assert.deepEqual(await captureRepoSnapshot(repo), repoSnapBefore)

    // Recover orphaned workspaces while skipping activeRunIds
    const recovery = await recoverOrphanedWorkspaces(staging, {
      activeRunIds: ['run-active-keep']
    })
    assert.equal(recovery.failed.length, 0)
    assert.ok(recovery.recovered.some((item) => item.runId === 'run-orphan-crashed'))

    // Orphaned attemptDir is gone, active run is still intact
    await assert.rejects(lstat(persistentHandle.attemptDir))
    const activeStat = await stat(activeHandle.worktreePath)
    assert.equal(activeStat.isDirectory(), true)

    // Clean up active run as well
    assert.equal((await discardTaskWorkspace(activeHandle)).ok, true)
    await recoverOrphanedWorkspaces(staging)
    assert.deepEqual(await captureRepoSnapshot(repo), repoSnapBefore)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
