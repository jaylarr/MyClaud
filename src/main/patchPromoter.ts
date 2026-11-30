import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, realpath, rm, unlink } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { writeFileSafely } from './safeWrite.ts'
import {
  isInsideRoot,
  normalizeRepoRelPath,
  sha256Buffer,
  type StagedPatchFileOp
} from './verificationGate.ts'

const execFileAsync = promisify(execFile)

export type PromotionPhase = 'prepared' | 'applying' | 'committed' | 'conflict' | 'failed'
export type PromotionFileStatus = 'pending' | 'applied' | 'conflict'

export interface PromotionJournalFileEntry {
  relPath: string
  op: 'add' | 'modify' | 'delete'
  preHash: string | null
  postHash: string | null
  status: PromotionFileStatus
  contentBase64?: string
}

export interface PromotionJournal {
  version: 1
  runId: string
  projectRoot: string
  baselineHead: string
  phase: PromotionPhase
  files: PromotionJournalFileEntry[]
  conflictPaths?: string[]
  error?: string
  updatedAt: number
}

export interface PromoteStagedPatchOptions {
  projectRoot: string
  runId: string
  baselineHead: string
  files: StagedPatchFileOp[]
  journalPath: string
  acquireExclusiveLease: () => Promise<() => void>
  writeFileFn?: typeof writeFileSafely
  unlinkFn?: (p: string) => Promise<void>
}

export interface ResumePromotionOptions {
  journalPath: string
  acquireExclusiveLease: () => Promise<() => void>
  writeFileFn?: typeof writeFileSafely
  unlinkFn?: (p: string) => Promise<void>
}

export interface PromotionResult {
  ok: boolean
  verdict: 'delivered' | 'conflict' | 'not_delivered'
  appliedPaths: string[]
  conflictPaths: string[]
  journalPath: string
  phase: PromotionPhase
  reason?: string
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  })
  return stdout.trim()
}

async function persistJournal(journalPath: string, journal: PromotionJournal): Promise<void> {
  await mkdir(dirname(journalPath), { recursive: true })
  await writeFileSafely(journalPath, `${JSON.stringify(journal, null, 2)}\n`)
}

async function hashLiveFile(
  projectRoot: string,
  rootReal: string,
  relPath: string
): Promise<{ ok: true; hash: string | null } | { ok: false; reason: string }> {
  const full = resolve(projectRoot, relPath)
  if (!isInsideRoot(projectRoot, full)) {
    return { ok: false, reason: `Path "${relPath}" escaped projectRoot.` }
  }
  const st = await lstat(full).catch(() => null)
  if (!st) {
    return { ok: true, hash: null }
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: `Target "${relPath}" is a symlink or non-regular file.` }
  }
  const real = await realpath(full).catch(() => null)
  if (!real || !isInsideRoot(rootReal, real)) {
    return { ok: false, reason: `Target "${relPath}" resolves outside projectRoot.` }
  }
  const buf = await readFile(full)
  return { ok: true, hash: sha256Buffer(buf) }
}

async function verifyGitCleanBaseline(
  projectRoot: string,
  baselineHead: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let currentHead: string
  try {
    currentHead = await runGit(projectRoot, ['rev-parse', 'HEAD'])
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `Failed to verify project HEAD: ${msg}` }
  }
  if (currentHead !== baselineHead) {
    return {
      ok: false,
      reason: `Project HEAD moved from ${baselineHead} to ${currentHead}.`
    }
  }
  let staged: string
  try {
    staged = await runGit(projectRoot, ['diff', '--cached', '--name-only'])
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `Failed to verify Git index cleanliness: ${msg}` }
  }
  if (staged.length > 0) {
    return {
      ok: false,
      reason: `Project Git index has staged changes: ${staged.split(/\r?\n/).join(', ')}`
    }
  }
  return { ok: true }
}

function validatePatchEntries(
  files: readonly StagedPatchFileOp[]
): { ok: true; entries: PromotionJournalFileEntry[] } | { ok: false; reason: string } {
  const seen = new Set<string>()
  const entries: PromotionJournalFileEntry[] = []

  for (const file of files) {
    const norm = normalizeRepoRelPath(file.relPath)
    if (!norm.ok) return norm
    const key = norm.relPath.toLowerCase()
    if (seen.has(key)) {
      return { ok: false, reason: `Duplicate patch path "${norm.relPath}".` }
    }
    seen.add(key)

    if (file.op === 'add' || file.op === 'modify') {
      if (typeof file.contentBase64 !== 'string') {
        return { ok: false, reason: `Patch "${norm.relPath}" (${file.op}) missing contentBase64.` }
      }
      const buf = Buffer.from(file.contentBase64, 'base64')
      const digest = sha256Buffer(buf)
      if (file.postHash && file.postHash !== digest) {
        return { ok: false, reason: `Patch "${norm.relPath}" failed postHash verification.` }
      }
      entries.push({
        relPath: norm.relPath,
        op: file.op,
        preHash: file.preHash,
        postHash: file.postHash ?? digest,
        status: 'pending',
        contentBase64: file.contentBase64
      })
    } else {
      entries.push({
        relPath: norm.relPath,
        op: 'delete',
        preHash: file.preHash,
        postHash: null,
        status: 'pending'
      })
    }
  }

  return { ok: true, entries }
}

async function applyJournalEntries(
  journal: PromotionJournal,
  journalPath: string,
  writeTarget: typeof writeFileSafely,
  unlinkTarget: (p: string) => Promise<void>
): Promise<PromotionResult> {
  const rootReal = await realpath(journal.projectRoot)
  journal.phase = 'applying'
  delete journal.error
  journal.updatedAt = Date.now()
  await persistJournal(journalPath, journal)

  for (const entry of journal.files) {
    if (entry.status === 'applied') continue

    const fullPath = resolve(journal.projectRoot, entry.relPath)
    const live = await hashLiveFile(journal.projectRoot, rootReal, entry.relPath)
    if (!live.ok) {
      entry.status = 'conflict'
      journal.phase = 'conflict'
      journal.conflictPaths = [entry.relPath]
      journal.updatedAt = Date.now()
      await persistJournal(journalPath, journal).catch(() => {})
      return {
        ok: false,
        verdict: 'conflict',
        appliedPaths: journal.files.filter((f) => f.status === 'applied').map((f) => f.relPath),
        conflictPaths: [entry.relPath],
        journalPath,
        phase: 'conflict',
        reason: live.reason
      }
    }

    if (live.hash !== entry.preHash) {
      if (live.hash === entry.postHash) {
        entry.status = 'applied'
        journal.updatedAt = Date.now()
        await persistJournal(journalPath, journal)
        continue
      }
      entry.status = 'conflict'
      journal.phase = 'conflict'
      journal.conflictPaths = [entry.relPath]
      journal.updatedAt = Date.now()
      await persistJournal(journalPath, journal).catch(() => {})
      return {
        ok: false,
        verdict: 'conflict',
        appliedPaths: journal.files.filter((f) => f.status === 'applied').map((f) => f.relPath),
        conflictPaths: [entry.relPath],
        journalPath,
        phase: 'conflict',
        reason: `External modification detected on "${entry.relPath}" during promotion.`
      }
    }

    try {
      if (entry.op === 'add' || entry.op === 'modify') {
        await mkdir(dirname(fullPath), { recursive: true })
        const parentReal = await realpath(dirname(fullPath))
        if (!isInsideRoot(rootReal, parentReal)) {
          throw new Error(`Parent directory for "${entry.relPath}" escaped projectRoot.`)
        }
        const buf = Buffer.from(entry.contentBase64 ?? '', 'base64')
        await writeTarget(fullPath, buf)
      } else {
        await unlinkTarget(fullPath)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      journal.phase = 'failed'
      journal.error = msg
      journal.updatedAt = Date.now()
      await persistJournal(journalPath, journal).catch(() => {})
      return {
        ok: false,
        verdict: 'not_delivered',
        appliedPaths: journal.files.filter((f) => f.status === 'applied').map((f) => f.relPath),
        conflictPaths: [],
        journalPath,
        phase: 'failed',
        reason: msg
      }
    }

    entry.status = 'applied'
    journal.updatedAt = Date.now()
    await persistJournal(journalPath, journal)
  }

  journal.phase = 'committed'
  delete journal.conflictPaths
  delete journal.error
  journal.updatedAt = Date.now()
  await persistJournal(journalPath, journal)

  return {
    ok: true,
    verdict: 'delivered',
    appliedPaths: journal.files.map((f) => f.relPath),
    conflictPaths: [],
    journalPath,
    phase: 'committed'
  }
}

/**
 * Promotes a validated staged patch into the target project under an exclusive project lease,
 * verifying HEAD, Git index cleanliness, and live pre-image hashes before writing a durable
 * promotion journal and applying each file atomically.
 */
export async function promoteStagedPatch(
  opts: PromoteStagedPatchOptions
): Promise<PromotionResult> {
  const validated = validatePatchEntries(opts.files)
  if (!validated.ok) {
    return {
      ok: false,
      verdict: 'not_delivered',
      appliedPaths: [],
      conflictPaths: [],
      journalPath: opts.journalPath,
      phase: 'failed',
      reason: validated.reason
    }
  }

  const release = await opts.acquireExclusiveLease()
  try {
    const gitCheck = await verifyGitCleanBaseline(opts.projectRoot, opts.baselineHead)
    if (!gitCheck.ok) {
      const journal: PromotionJournal = {
        version: 1,
        runId: opts.runId,
        projectRoot: opts.projectRoot,
        baselineHead: opts.baselineHead,
        phase: 'conflict',
        files: validated.entries,
        conflictPaths: [],
        error: gitCheck.reason,
        updatedAt: Date.now()
      }
      await persistJournal(opts.journalPath, journal).catch(() => {})
      return {
        ok: false,
        verdict: 'conflict',
        appliedPaths: [],
        conflictPaths: [],
        journalPath: opts.journalPath,
        phase: 'conflict',
        reason: gitCheck.reason
      }
    }

    const rootReal = await realpath(opts.projectRoot)
    const conflictPaths: string[] = []

    for (const entry of validated.entries) {
      const live = await hashLiveFile(opts.projectRoot, rootReal, entry.relPath)
      if (!live.ok || live.hash !== entry.preHash) {
        entry.status = 'conflict'
        conflictPaths.push(entry.relPath)
      }
    }

    if (conflictPaths.length > 0) {
      const reason = `Live target differs from staged preHash on: ${conflictPaths.join(', ')}`
      const journal: PromotionJournal = {
        version: 1,
        runId: opts.runId,
        projectRoot: opts.projectRoot,
        baselineHead: opts.baselineHead,
        phase: 'conflict',
        files: validated.entries,
        conflictPaths,
        error: reason,
        updatedAt: Date.now()
      }
      await persistJournal(opts.journalPath, journal)
      return {
        ok: false,
        verdict: 'conflict',
        appliedPaths: [],
        conflictPaths,
        journalPath: opts.journalPath,
        phase: 'conflict',
        reason
      }
    }

    const journal: PromotionJournal = {
      version: 1,
      runId: opts.runId,
      projectRoot: opts.projectRoot,
      baselineHead: opts.baselineHead,
      phase: 'prepared',
      files: validated.entries,
      updatedAt: Date.now()
    }
    await persistJournal(opts.journalPath, journal)

    const writeTarget = opts.writeFileFn ?? writeFileSafely
    const unlinkTarget = opts.unlinkFn ?? unlink
    return await applyJournalEntries(journal, opts.journalPath, writeTarget, unlinkTarget)
  } finally {
    release()
  }
}

/**
 * Resumes an interrupted or failed promotion from its durable journal, distinguishing already-applied
 * postimages, unambiguous preimages, and external destination conflicts.
 */
export async function resumePromotion(opts: ResumePromotionOptions): Promise<PromotionResult> {
  const release = await opts.acquireExclusiveLease()
  try {
    let journal: PromotionJournal
    try {
      const raw = await readFile(opts.journalPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        (parsed as { version?: unknown }).version !== 1 ||
        !Array.isArray((parsed as { files?: unknown }).files)
      ) {
        throw new Error('Invalid promotion journal format.')
      }
      journal = parsed as PromotionJournal
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        verdict: 'not_delivered',
        appliedPaths: [],
        conflictPaths: [],
        journalPath: opts.journalPath,
        phase: 'failed',
        reason: `Failed to load promotion journal: ${msg}`
      }
    }

    if (journal.phase === 'committed') {
      return {
        ok: true,
        verdict: 'delivered',
        appliedPaths: journal.files.map((f) => f.relPath),
        conflictPaths: [],
        journalPath: opts.journalPath,
        phase: 'committed'
      }
    }

    const gitCheck = await verifyGitCleanBaseline(journal.projectRoot, journal.baselineHead)
    if (!gitCheck.ok) {
      journal.phase = 'conflict'
      journal.error = gitCheck.reason
      journal.updatedAt = Date.now()
      await persistJournal(opts.journalPath, journal).catch(() => {})
      return {
        ok: false,
        verdict: 'conflict',
        appliedPaths: journal.files.filter((f) => f.status === 'applied').map((f) => f.relPath),
        conflictPaths: [],
        journalPath: opts.journalPath,
        phase: 'conflict',
        reason: gitCheck.reason
      }
    }

    const rootReal = await realpath(journal.projectRoot)
    const conflictPaths: string[] = []

    for (const entry of journal.files) {
      const norm = normalizeRepoRelPath(entry.relPath)
      if (!norm.ok) {
        entry.status = 'conflict'
        conflictPaths.push(entry.relPath)
        continue
      }
      entry.relPath = norm.relPath

      const live = await hashLiveFile(journal.projectRoot, rootReal, entry.relPath)
      if (!live.ok) {
        entry.status = 'conflict'
        conflictPaths.push(entry.relPath)
        continue
      }

      if (live.hash === entry.postHash) {
        entry.status = 'applied'
      } else if (live.hash === entry.preHash) {
        entry.status = 'pending'
      } else {
        entry.status = 'conflict'
        conflictPaths.push(entry.relPath)
      }
    }

    if (conflictPaths.length > 0) {
      const reason = `External edits conflict with staged promotion on: ${conflictPaths.join(', ')}`
      journal.phase = 'conflict'
      journal.conflictPaths = conflictPaths
      journal.error = reason
      journal.updatedAt = Date.now()
      await persistJournal(opts.journalPath, journal)
      return {
        ok: false,
        verdict: 'conflict',
        appliedPaths: journal.files.filter((f) => f.status === 'applied').map((f) => f.relPath),
        conflictPaths,
        journalPath: opts.journalPath,
        phase: 'conflict',
        reason
      }
    }

    const writeTarget = opts.writeFileFn ?? writeFileSafely
    const unlinkTarget = opts.unlinkFn ?? unlink
    return await applyJournalEntries(journal, opts.journalPath, writeTarget, unlinkTarget)
  } finally {
    release()
  }
}

/**
 * Deletes only the run-owned staging directory inside stagingRoot.
 * Call only after promotion is committed or an operator explicitly discards staged changes.
 */
export async function cleanupStagingArtifacts(
  stagingRoot: string,
  runId: string
): Promise<{ removed: boolean; targetPath: string }> {
  const trimmed = runId.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    throw new Error(`Refusing staging cleanup for unsafe runId "${runId}".`)
  }

  const rootAbs = resolve(stagingRoot)
  const targetAbs = resolve(rootAbs, trimmed)
  if (
    !isInsideRoot(rootAbs, targetAbs) ||
    targetAbs === rootAbs ||
    dirname(targetAbs) !== rootAbs ||
    basename(targetAbs) !== trimmed
  ) {
    throw new Error(`Staging target "${targetAbs}" is not strictly inside "${rootAbs}".`)
  }

  const st = await lstat(targetAbs).catch(() => null)
  if (!st) {
    return { removed: false, targetPath: targetAbs }
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to delete symlinked staging directory "${targetAbs}".`)
  }

  const rootReal = await realpath(rootAbs)
  const targetReal = await realpath(targetAbs)
  if (targetReal === rootReal || !isInsideRoot(rootReal, targetReal)) {
    throw new Error(`Resolved staging target "${targetReal}" escaped "${rootReal}".`)
  }

  await rm(targetAbs, { recursive: true, force: true })
  return { removed: true, targetPath: targetAbs }
}
