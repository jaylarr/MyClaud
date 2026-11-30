import { createHash } from 'node:crypto'
import { constants as fsConstants, realpath as fsRealpath } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { WorkerRole } from '../shared/orchestration.ts'
import { writeFileSafely } from './safeWrite.ts'
import {
  resolveWindowsExecutable,
  spawnSafeProcess,
  terminateProcessTree,
  type ResolvedBinary
} from './winSpawn.ts'

export interface TaskPatchFileOp {
  relPath: string
  op: 'add' | 'modify' | 'delete'
  preHash: string | null
  postHash: string | null
  sizeBytes: number
  contentBase64?: string
}

export interface TaskPatchArtifact {
  runId: string
  taskId: string
  attemptNumber: number
  baselineHead: string
  ownedPaths: string[]
  files: TaskPatchFileOp[]
  collectedAt: number
}

export interface ProjectEditPreflightResult {
  eligible: boolean
  isGitRepo: boolean
  isDirty: boolean
  headSha?: string
  projectIdentity: string
  scopedHashes: Record<string, string>
  reason?: string
}

export interface AllocateTaskWorkspaceOptions {
  projectRoot: string
  runId: string
  taskId: string
  attemptNumber: number
  baselineHead: string
  role: WorkerRole
  ownedPaths: readonly string[]
  stagingRoot: string
  allowWholeRepoEdit?: boolean
}

export interface TaskWorkspaceHandle {
  runId: string
  taskId: string
  attemptNumber: number
  role: WorkerRole
  projectRoot: string
  stagingRoot: string
  attemptDir: string
  worktreePath: string
  manifestPath: string
  baselineHead: string
  ownedPaths: string[]
  allowWholeRepoEdit: boolean
  worktreeGitDir: string
  gitCommonDir: string
  gitPointerHash: string
  gitConfigHash: string | null
  gitHooksSnapshot: Record<string, string>
  allocatedAt: number
}

export interface CollectTaskPatchOptions {
  maxFileBytes?: number
  allowBinary?: boolean
}

export type CollectTaskPatchResult =
  | { ok: true; patch: TaskPatchArtifact }
  | { ok: false; reason: string; violations: string[] }

export interface DiscardTaskWorkspaceResult {
  ok: boolean
  detail: string
}

export interface WorkspaceManifestEntry {
  runId: string
  taskId: string
  attemptNumber: number
  role: WorkerRole
  projectRoot: string
  baselineHead: string
  ownedPaths: string[]
  attemptDir: string
  worktreePath: string
  worktreeGitDir: string
  gitCommonDir: string
  gitPointerHash: string
  status: 'active' | 'collected' | 'discarded' | 'cleanup_pending'
  allocatedAt: number
  updatedAt: number
}

export interface RunWorkspaceManifest {
  schemaVersion: 1
  runId: string
  projectRoot: string
  createdAt: number
  updatedAt: number
  entries: Record<string, WorkspaceManifestEntry>
}

export interface OrphanedWorkspaceRecoveryItem {
  runId: string
  taskId: string
  attemptNumber: number
  attemptDir: string
  worktreePath: string
  cleaned: boolean
  detail: string
}

export interface RecoverOrphanedWorkspacesOptions {
  activeRunIds?: readonly string[]
}

export interface RecoverOrphanedWorkspacesResult {
  scannedRuns: number
  recovered: OrphanedWorkspaceRecoveryItem[]
  failed: OrphanedWorkspaceRecoveryItem[]
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024 // 1 MiB
const GIT_TIMEOUT_MS = 30_000
const RM_RETRY_DELAYS_MS = [40, 80, 150, 300, 500]
const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'])
const GIT_OVERRIDE_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE'
]

const manifestLocks = new Map<string, Promise<void>>()

async function withManifestLock<T>(manifestPath: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? manifestPath.toLowerCase() : manifestPath
  const prev = manifestLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolvePromise) => {
    release = resolvePromise
  })
  const chained = prev.then(() => gate)
  manifestLocks.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (manifestLocks.get(key) === chained) {
      manifestLocks.delete(key)
    }
  }
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code
}

function normalizeForCompare(targetPath: string): string {
  const resolved = resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isSubPath(parentPath: string, childPath: string): boolean {
  const parentNorm = normalizeForCompare(parentPath)
  const childNorm = normalizeForCompare(childPath)
  if (parentNorm === childNorm) return false
  const prefix = parentNorm.endsWith(sep) ? parentNorm : `${parentNorm}${sep}`
  return childNorm.startsWith(prefix)
}

function isSameOrSubPath(parentPath: string, candidatePath: string): boolean {
  return (
    normalizeForCompare(parentPath) === normalizeForCompare(candidatePath) ||
    isSubPath(parentPath, candidatePath)
  )
}

function toPosixPath(relPath: string): string {
  return relPath.split(sep).join('/')
}

function validateSafeSegment(value: string, label: string): string {
  if (!value || value.trim() !== value) {
    throw new Error(`${label} must be a non-empty trimmed identifier.`)
  }
  if (value === '.' || value === '..') {
    throw new Error(`${label} cannot be "." or "..".`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f<>:"/\\|?*]/.test(value)) {
    throw new Error(`${label} contains illegal path characters: "${value}".`)
  }
  if (value.endsWith('.')) {
    throw new Error(`${label} cannot end with a trailing dot: "${value}".`)
  }
  return value
}

interface CanonicalRelPathCheck {
  ok: boolean
  relPath: string
  reason?: string
}

function validateAndCanonicalizeRelPath(
  rawPath: string,
  options: { allowDot?: boolean } = {}
): CanonicalRelPathCheck {
  if (!rawPath) {
    return { ok: false, relPath: '', reason: 'Path must be non-empty.' }
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(rawPath)) {
    return { ok: false, relPath: '', reason: `Control character rejected in path: ${rawPath}` }
  }
  if (rawPath.includes('\\')) {
    return { ok: false, relPath: '', reason: `Backslash rejected in canonical path: ${rawPath}` }
  }
  if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith('/') || isAbsolute(rawPath)) {
    return { ok: false, relPath: '', reason: `Absolute or drive-qualified path rejected: ${rawPath}` }
  }

  let candidate = rawPath
  if (options.allowDot && (candidate === '.' || candidate === './')) {
    return { ok: true, relPath: '.' }
  }
  if (candidate.startsWith('./')) {
    candidate = candidate.slice(2)
  }
  if (candidate.endsWith('/')) {
    return {
      ok: false,
      relPath: '',
      reason: `Directory or trailing-slash path rejected: ${rawPath}`
    }
  }
  if (!candidate) {
    return { ok: false, relPath: '', reason: `Empty relative path rejected: ${rawPath}` }
  }

  const segments = candidate.split('/')
  for (const seg of segments) {
    if (!seg) {
      return { ok: false, relPath: '', reason: `Empty path segment rejected: ${rawPath}` }
    }
    if (seg === '.' || seg === '..') {
      return { ok: false, relPath: '', reason: `Path traversal segment rejected: ${rawPath}` }
    }
    if (seg.toLowerCase() === '.git') {
      return { ok: false, relPath: '', reason: `Git metadata path rejected: ${rawPath}` }
    }
    if (/[<>:"|?*]/.test(seg)) {
      return { ok: false, relPath: '', reason: `Illegal filename character rejected: ${rawPath}` }
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return {
        ok: false,
        relPath: '',
        reason: `Trailing dot/space alias rejected: ${rawPath}`
      }
    }
  }

  return { ok: true, relPath: segments.join('/') }
}

function normalizeOwnedInputPath(rawPath: string): CanonicalRelPathCheck {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    return { ok: false, relPath: '', reason: 'Owned path must be non-empty.' }
  }
  if (trimmed.includes('\\')) {
    return {
      ok: false,
      relPath: '',
      reason: `Owned path must use POSIX forward slashes without backslashes: ${rawPath}`
    }
  }
  const withoutTrailing =
    trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.replace(/\/+$/, '') : trimmed
  return validateAndCanonicalizeRelPath(withoutTrailing, { allowDot: true })
}

function isPathWithinOwned(
  relPath: string,
  ownedPaths: readonly string[],
  allowWholeRepoEdit: boolean
): boolean {
  if (allowWholeRepoEdit && ownedPaths.includes('.')) {
    return true
  }
  const caseFold = process.platform === 'win32'
  const candidate = caseFold ? relPath.toLowerCase() : relPath
  for (const owned of ownedPaths) {
    const target = caseFold ? owned.toLowerCase() : owned
    if (target === '.') {
      if (allowWholeRepoEdit) return true
      continue
    }
    if (candidate === target || candidate.startsWith(`${target}/`)) {
      return true
    }
  }
  return false
}

let cachedGitResolution: { pathKey: string; binary: ResolvedBinary } | null = null

async function getGitBinary(): Promise<ResolvedBinary> {
  const pathKey = process.env.PATH ?? process.env.Path ?? ''
  if (cachedGitResolution && cachedGitResolution.pathKey === pathKey) {
    return cachedGitResolution.binary
  }
  const resolved = await resolveWindowsExecutable('git', process.env, process.platform)
  if (!resolved) {
    throw new Error('Git executable could not be resolved on PATH.')
  }
  cachedGitResolution = { pathKey, binary: resolved }
  return resolved
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (GIT_OVERRIDE_ENV_VARS.includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  return env
}

interface GitExecResult {
  code: number | null
  stdout: Buffer
  stderr: string
}

async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS
): Promise<GitExecResult> {
  const gitBin = await getGitBinary()
  const child = spawnSafeProcess(gitBin, args, {
    cwd,
    env: buildSanitizedGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe']
  })

  return new Promise<GitExecResult>((resolvePromise, reject) => {
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      void terminateProcessTree(child).finally(() => {
        reject(new Error(`Git command timed out after ${timeoutMs}ms: git ${args.join(' ')}`))
      })
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    })
  })
}

async function runGitOrThrow(cwd: string, args: readonly string[]): Promise<Buffer> {
  const res = await runGit(cwd, args)
  if (res.code !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (exit ${String(res.code)}): ${res.stderr.trim() || 'unknown error'}`
    )
  }
  return res.stdout
}

const realpathNativeAsync = promisify(fsRealpath.native)

async function realpathNativeSafe(targetPath: string): Promise<string> {
  return await realpathNativeAsync(targetPath)
}

async function assertNoSymlinkPrefixes(
  rootReal: string,
  relPath: string,
  options: { includeLeaf: boolean }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let rootStat
  try {
    rootStat = await lstat(rootReal)
  } catch {
    return { ok: false, reason: `Workspace root does not exist: ${rootReal}` }
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, reason: `Workspace root is not a real directory: ${rootReal}` }
  }

  const segments = relPath.split('/')
  const limit = options.includeLeaf ? segments.length : Math.max(0, segments.length - 1)
  let current = rootReal
  for (let i = 0; i < limit; i++) {
    current = join(current, segments[i]!)
    let info
    try {
      info = await lstat(current)
    } catch (err) {
      if (!options.includeLeaf && errorCode(err) === 'ENOENT') {
        // For deleted files, parent directories may also have been removed.
        break
      }
      return {
        ok: false,
        reason: `Path component missing or inaccessible (${segments.slice(0, i + 1).join('/')}): ${String(err)}`
      }
    }
    if (info.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Symlink or Windows junction rejected at "${segments.slice(0, i + 1).join('/')}"`
      }
    }
    const isLeaf = i === segments.length - 1
    if (!isLeaf && !info.isDirectory()) {
      return {
        ok: false,
        reason: `Non-directory parent rejected at "${segments.slice(0, i + 1).join('/')}"`
      }
    }
  }
  return { ok: true }
}

async function hashScopedFile(
  rootReal: string,
  relPath: string,
  out: Record<string, string>
): Promise<void> {
  const full = join(rootReal, ...relPath.split('/'))
  const prefixCheck = await assertNoSymlinkPrefixes(rootReal, relPath, { includeLeaf: true })
  if (!prefixCheck.ok) return

  let info
  try {
    info = await lstat(full)
  } catch {
    return
  }
  if (info.isSymbolicLink()) return

  let realTarget: string
  try {
    realTarget = await realpathNativeSafe(full)
  } catch {
    return
  }
  if (!isSubPath(rootReal, realTarget)) return

  if (info.isFile()) {
    const content = await readFile(realTarget)
    out[relPath] = sha256Hex(content)
    return
  }

  if (info.isDirectory()) {
    const entries = await readdir(realTarget, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name.toLowerCase() === '.git') continue
      if (entry.isSymbolicLink()) continue
      const childRel = `${relPath}/${entry.name}`
      await hashScopedFile(rootReal, childRel, out)
    }
  }
}

export async function inspectProjectForEdits(
  projectCwd: string,
  scopedPaths?: readonly string[]
): Promise<ProjectEditPreflightResult> {
  let projectIdentity: string
  try {
    projectIdentity = await realpathNativeSafe(projectCwd)
    const dirInfo = await stat(projectIdentity)
    if (!dirInfo.isDirectory()) {
      return {
        eligible: false,
        isGitRepo: false,
        isDirty: false,
        projectIdentity,
        scopedHashes: {},
        reason:
          'Unattended editing requires a clean Git project directory. Normal chat and read-only missions remain available.'
      }
    }
  } catch {
    return {
      eligible: false,
      isGitRepo: false,
      isDirty: false,
      projectIdentity: resolve(projectCwd),
      scopedHashes: {},
      reason:
        'Project directory does not exist or is inaccessible. Unattended editing requires a clean Git project, while normal chat and read-only missions remain available.'
    }
  }

  const insideRes = await runGit(projectIdentity, ['rev-parse', '--is-inside-work-tree'])
  if (insideRes.code !== 0 || insideRes.stdout.toString('utf8').trim() !== 'true') {
    return {
      eligible: false,
      isGitRepo: false,
      isDirty: false,
      projectIdentity,
      scopedHashes: {},
      reason:
        'Unattended editing requires a clean Git project, but this folder is not a Git repository. Normal chat and read-only missions remain available.'
    }
  }

  const statusRes = await runGit(projectIdentity, [
    '-c',
    'core.quotepath=false',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all'
  ])
  if (statusRes.code !== 0) {
    return {
      eligible: false,
      isGitRepo: true,
      isDirty: true,
      projectIdentity,
      scopedHashes: {},
      reason:
        'Unable to verify Git working tree cleanliness. Unattended editing requires a clean Git project, while normal chat and read-only missions remain available.'
    }
  }
  const isDirty = statusRes.stdout.length > 0

  const headRes = await runGit(projectIdentity, ['rev-parse', '--verify', 'HEAD'])
  if (headRes.code !== 0) {
    return {
      eligible: false,
      isGitRepo: true,
      isDirty,
      projectIdentity,
      scopedHashes: {},
      reason:
        'Unattended editing requires a clean Git project with a committed HEAD baseline. Normal chat and read-only missions remain available.'
    }
  }
  const headSha = headRes.stdout.toString('utf8').trim()

  const scopedHashes: Record<string, string> = {}
  if (scopedPaths && scopedPaths.length > 0) {
    for (const raw of scopedPaths) {
      const check = normalizeOwnedInputPath(raw)
      if (!check.ok || check.relPath === '.') continue
      await hashScopedFile(projectIdentity, check.relPath, scopedHashes)
    }
  }

  if (isDirty) {
    return {
      eligible: false,
      isGitRepo: true,
      isDirty: true,
      headSha,
      projectIdentity,
      scopedHashes,
      reason:
        'Unattended editing requires a clean Git project, but uncommitted or untracked changes were detected. Commit or stash your changes first; normal chat and read-only missions remain available.'
    }
  }

  return {
    eligible: true,
    isGitRepo: true,
    isDirty: false,
    headSha,
    projectIdentity,
    scopedHashes
  }
}

async function snapshotFileHash(filePath: string): Promise<string | null> {
  try {
    const info = await lstat(filePath)
    if (!info.isFile() || info.isSymbolicLink()) return null
    return sha256Hex(await readFile(filePath))
  } catch {
    return null
  }
}

async function snapshotHooksDirectory(gitCommonDir: string): Promise<Record<string, string>> {
  const hooksDir = join(gitCommonDir, 'hooks')
  const snapshot: Record<string, string> = {}
  let entries
  try {
    entries = await readdir(hooksDir, { withFileTypes: true })
  } catch {
    return snapshot
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    const full = join(hooksDir, entry.name)
    if (entry.isSymbolicLink()) {
      snapshot[entry.name] = 'SYMLINK'
      continue
    }
    if (entry.isDirectory()) {
      snapshot[entry.name] = 'DIR'
      continue
    }
    if (entry.isFile()) {
      snapshot[entry.name] = sha256Hex(await readFile(full))
    }
  }
  return snapshot
}

function snapshotsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a).sort()
  const keysB = Object.keys(b).sort()
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!
    if (k !== keysB[i] || a[k] !== b[k]) return false
  }
  return true
}

async function readManifest(manifestPath: string): Promise<RunWorkspaceManifest | null> {
  try {
    const raw = await readFile(manifestPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const obj = parsed as Partial<RunWorkspaceManifest>
    if (obj.schemaVersion !== 1 || typeof obj.runId !== 'string' || !obj.entries) return null
    return obj as RunWorkspaceManifest
  } catch {
    return null
  }
}

async function upsertManifestEntry(
  manifestPath: string,
  runId: string,
  projectRoot: string,
  entry: WorkspaceManifestEntry
): Promise<void> {
  await withManifestLock(manifestPath, async () => {
    const now = Date.now()
    const existing = await readManifest(manifestPath)
    const manifest: RunWorkspaceManifest = existing ?? {
      schemaVersion: 1,
      runId,
      projectRoot,
      createdAt: now,
      updatedAt: now,
      entries: {}
    }
    const key = `${entry.taskId}-a${entry.attemptNumber}`
    manifest.entries[key] = entry
    manifest.updatedAt = now
    await writeFileSafely(manifestPath, JSON.stringify(manifest, null, 2))
  })
}

async function updateManifestEntryStatus(
  manifestPath: string,
  taskId: string,
  attemptNumber: number,
  status: WorkspaceManifestEntry['status']
): Promise<void> {
  await withManifestLock(manifestPath, async () => {
    const existing = await readManifest(manifestPath)
    if (!existing) return
    const key = `${taskId}-a${attemptNumber}`
    const current = existing.entries[key]
    if (!current) return
    const now = Date.now()
    existing.entries[key] = {
      ...current,
      status,
      updatedAt: now
    }
    existing.updatedAt = now
    await writeFileSafely(manifestPath, JSON.stringify(existing, null, 2))
  })
}

export async function allocateTaskWorkspace(
  opts: AllocateTaskWorkspaceOptions
): Promise<TaskWorkspaceHandle> {
  const runId = validateSafeSegment(opts.runId, 'runId')
  const taskId = validateSafeSegment(opts.taskId, 'taskId')
  if (!Number.isInteger(opts.attemptNumber) || opts.attemptNumber < 1) {
    throw new Error(`attemptNumber must be a positive integer, got ${String(opts.attemptNumber)}.`)
  }
  const baselineHead = opts.baselineHead.trim()
  if (!/^[0-9a-f]{7,64}$/i.test(baselineHead)) {
    throw new Error(`baselineHead must be a valid hex commit SHA, got "${opts.baselineHead}".`)
  }

  const projectRootReal = await realpathNativeSafe(opts.projectRoot)
  await mkdir(opts.stagingRoot, { recursive: true })
  const stagingRootReal = await realpathNativeSafe(opts.stagingRoot)

  if (
    isSameOrSubPath(projectRootReal, stagingRootReal) ||
    isSubPath(stagingRootReal, projectRootReal)
  ) {
    throw new Error(
      'stagingRoot must be strictly outside projectRoot and must not contain projectRoot.'
    )
  }

  const allowWholeRepoEdit = opts.allowWholeRepoEdit === true
  const normalizedOwned: string[] = []
  for (const raw of opts.ownedPaths) {
    const check = normalizeOwnedInputPath(raw)
    if (!check.ok) {
      throw new Error(`Invalid ownedPath "${raw}": ${check.reason ?? 'invalid path'}`)
    }
    if (check.relPath === '.' && !allowWholeRepoEdit) {
      throw new Error(
        'Whole-repository ownership (".") is rejected for parallel unattended edits unless explicitly flagged.'
      )
    }
    if (!normalizedOwned.includes(check.relPath)) {
      normalizedOwned.push(check.relPath)
    }
  }

  if (opts.role !== 'research_readonly' && normalizedOwned.length === 0) {
    throw new Error(
      `Role "${opts.role}" requires explicit non-empty ownedPaths for unattended edits.`
    )
  }

  // Verify baseline commit exists in projectRoot
  const commitOut = await runGitOrThrow(projectRootReal, [
    'rev-parse',
    '--verify',
    `${baselineHead}^{commit}`
  ])
  const resolvedBaselineHead = commitOut.toString('utf8').trim()

  const runRoot = join(stagingRootReal, runId)
  const attemptDir = join(runRoot, `${taskId}-a${opts.attemptNumber}`)
  const worktreePath = join(attemptDir, 'worktree')
  const manifestPath = join(runRoot, 'manifest.json')

  if (!isSubPath(stagingRootReal, attemptDir) || !isSubPath(attemptDir, worktreePath)) {
    throw new Error('Allocated workspace paths escaped stagingRoot.')
  }

  let existingWorktree: boolean
  try {
    await lstat(worktreePath)
    existingWorktree = true
  } catch {
    existingWorktree = false
  }
  if (existingWorktree) {
    throw new Error(`Workspace attempt directory already exists: ${worktreePath}`)
  }

  await mkdir(attemptDir, { recursive: true })
  try {
    await runGitOrThrow(projectRootReal, [
      'worktree',
      'add',
      '--detach',
      worktreePath,
      resolvedBaselineHead
    ])
  } catch (err) {
    await rm(attemptDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  const gitPointerPath = join(worktreePath, '.git')
  const gitPointerStat = await lstat(gitPointerPath)
  if (gitPointerStat.isSymbolicLink() || !gitPointerStat.isFile()) {
    await runGit(projectRootReal, ['worktree', 'remove', '--force', worktreePath]).catch(() => {})
    await rm(attemptDir, { recursive: true, force: true }).catch(() => {})
    throw new Error('Allocated worktree .git pointer is not a regular file.')
  }
  const gitPointerHash = sha256Hex(await readFile(gitPointerPath))

  const gitDirRaw = (
    await runGitOrThrow(worktreePath, ['rev-parse', '--git-dir'])
  ).toString('utf8').trim()
  const gitCommonRaw = (
    await runGitOrThrow(worktreePath, ['rev-parse', '--git-common-dir'])
  ).toString('utf8').trim()

  const worktreeGitDir = await realpathNativeSafe(resolve(worktreePath, gitDirRaw))
  const gitCommonDir = await realpathNativeSafe(resolve(worktreePath, gitCommonRaw))
  const gitConfigHash = await snapshotFileHash(join(gitCommonDir, 'config'))
  const gitHooksSnapshot = await snapshotHooksDirectory(gitCommonDir)

  const allocatedAt = Date.now()
  const handle: TaskWorkspaceHandle = {
    runId,
    taskId,
    attemptNumber: opts.attemptNumber,
    role: opts.role,
    projectRoot: projectRootReal,
    stagingRoot: stagingRootReal,
    attemptDir,
    worktreePath,
    manifestPath,
    baselineHead: resolvedBaselineHead,
    ownedPaths: normalizedOwned,
    allowWholeRepoEdit,
    worktreeGitDir,
    gitCommonDir,
    gitPointerHash,
    gitConfigHash,
    gitHooksSnapshot,
    allocatedAt
  }

  await upsertManifestEntry(manifestPath, runId, projectRootReal, {
    runId,
    taskId,
    attemptNumber: opts.attemptNumber,
    role: opts.role,
    projectRoot: projectRootReal,
    baselineHead: resolvedBaselineHead,
    ownedPaths: normalizedOwned,
    attemptDir,
    worktreePath,
    worktreeGitDir,
    gitCommonDir,
    gitPointerHash,
    status: 'active',
    allocatedAt,
    updatedAt: allocatedAt
  })

  return handle
}

interface PorcelainEntry {
  x: string
  y: string
  path: string
  origPath?: string
}

function parsePorcelainZ(buf: Buffer): PorcelainEntry[] {
  if (buf.length === 0) return []
  const raw = buf.toString('utf8')
  const parts = raw.split('\0')
  const entries: PorcelainEntry[] = []
  let i = 0
  while (i < parts.length) {
    const token = parts[i]!
    i++
    if (!token) continue
    if (token.length < 4 || token[2] !== ' ') {
      throw new Error(`Malformed git status -z token: ${JSON.stringify(token)}`)
    }
    const x = token[0]!
    const y = token[1]!
    const path = token.slice(3)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = parts[i] ?? ''
      i++
      entries.push({ x, y, path, origPath })
    } else {
      entries.push({ x, y, path })
    }
  }
  return entries
}

interface GitTreeObjectEntry {
  mode: string
  type: string
  oid: string
}

async function readBaselineTreeMap(
  worktreePath: string,
  baselineHead: string
): Promise<Map<string, GitTreeObjectEntry>> {
  const out = await runGitOrThrow(worktreePath, [
    '-c',
    'core.quotepath=false',
    'ls-tree',
    '-r',
    '-z',
    baselineHead
  ])
  const map = new Map<string, GitTreeObjectEntry>()
  const records = out.toString('utf8').split('\0')
  for (const rec of records) {
    if (!rec) continue
    const tabIdx = rec.indexOf('\t')
    if (tabIdx === -1) continue
    const meta = rec.slice(0, tabIdx).split(' ')
    const filePath = rec.slice(tabIdx + 1)
    if (meta.length >= 3) {
      map.set(filePath, { mode: meta[0]!, type: meta[1]!, oid: meta[2]! })
    }
  }
  return map
}

async function readStagedIndexMap(
  worktreePath: string
): Promise<Map<string, { mode: string; oid: string }>> {
  const out = await runGitOrThrow(worktreePath, [
    '-c',
    'core.quotepath=false',
    'ls-files',
    '--stage',
    '-z'
  ])
  const map = new Map<string, { mode: string; oid: string }>()
  const records = out.toString('utf8').split('\0')
  for (const rec of records) {
    if (!rec) continue
    const tabIdx = rec.indexOf('\t')
    if (tabIdx === -1) continue
    const meta = rec.slice(0, tabIdx).split(' ')
    const filePath = rec.slice(tabIdx + 1)
    if (meta.length >= 2) {
      map.set(filePath, { mode: meta[0]!, oid: meta[1]! })
    }
  }
  return map
}

async function computeBaselineFileHash(
  worktreePath: string,
  relPath: string,
  oid: string
): Promise<string> {
  const filtered = await runGit(worktreePath, ['cat-file', '--filters', `--path=${relPath}`, oid])
  if (filtered.code === 0) {
    return sha256Hex(filtered.stdout)
  }
  const rawBlob = await runGitOrThrow(worktreePath, ['cat-file', 'blob', oid])
  return sha256Hex(rawBlob)
}

async function verifyWorkspaceGitIntegrity(handle: TaskWorkspaceHandle): Promise<string[]> {
  const violations: string[] = []

  let stagingReal: string
  let worktreeReal: string
  try {
    stagingReal = await realpathNativeSafe(handle.stagingRoot)
    const wtStat = await lstat(handle.worktreePath)
    if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
      violations.push('Task worktree root is missing or was replaced with a symlink/non-directory.')
      return violations
    }
    worktreeReal = await realpathNativeSafe(handle.worktreePath)
  } catch (err) {
    violations.push(`Task worktree path verification failed: ${String(err)}`)
    return violations
  }

  if (!isSubPath(stagingReal, worktreeReal)) {
    violations.push('Task worktree resolved outside stagingRoot.')
    return violations
  }

  const pointerPath = join(worktreeReal, '.git')
  try {
    const ptrStat = await lstat(pointerPath)
    if (ptrStat.isSymbolicLink() || !ptrStat.isFile()) {
      violations.push('Worktree .git pointer was tampered with (not a regular file).')
      return violations
    }
    const actualHash = sha256Hex(await readFile(pointerPath))
    if (actualHash !== handle.gitPointerHash) {
      violations.push('Worktree .git pointer content hash changed.')
      return violations
    }
  } catch (err) {
    violations.push(`Worktree .git pointer missing or unreadable: ${String(err)}`)
    return violations
  }

  const headRes = await runGit(worktreeReal, ['rev-parse', '--verify', 'HEAD'])
  if (headRes.code !== 0 || headRes.stdout.toString('utf8').trim() !== handle.baselineHead) {
    violations.push(
      `Worktree HEAD changed from baseline ${handle.baselineHead} (got ${headRes.stdout.toString('utf8').trim() || 'error'}).`
    )
  }

  const gitDirRes = await runGit(worktreeReal, ['rev-parse', '--git-dir'])
  if (gitDirRes.code !== 0) {
    violations.push('Unable to resolve worktree git-dir.')
  } else {
    try {
      const actualGitDir = await realpathNativeSafe(
        resolve(worktreeReal, gitDirRes.stdout.toString('utf8').trim())
      )
      if (normalizeForCompare(actualGitDir) !== normalizeForCompare(handle.worktreeGitDir)) {
        violations.push('Worktree git-dir diverged from allocated baseline.')
      }
    } catch {
      violations.push('Worktree git-dir realpath resolution failed.')
    }
  }

  const commonDirRes = await runGit(worktreeReal, ['rev-parse', '--git-common-dir'])
  if (commonDirRes.code !== 0) {
    violations.push('Unable to resolve worktree git-common-dir.')
  } else {
    try {
      const actualCommonDir = await realpathNativeSafe(
        resolve(worktreeReal, commonDirRes.stdout.toString('utf8').trim())
      )
      if (normalizeForCompare(actualCommonDir) !== normalizeForCompare(handle.gitCommonDir)) {
        violations.push('Worktree git-common-dir diverged from allocated baseline.')
      }
    } catch {
      violations.push('Worktree git-common-dir realpath resolution failed.')
    }
  }

  const currentConfigHash = await snapshotFileHash(join(handle.gitCommonDir, 'config'))
  if (currentConfigHash !== handle.gitConfigHash) {
    violations.push('Shared repository .git/config was modified during task execution.')
  }

  const currentHooks = await snapshotHooksDirectory(handle.gitCommonDir)
  if (!snapshotsEqual(currentHooks, handle.gitHooksSnapshot)) {
    violations.push('Shared repository .git/hooks was modified during task execution.')
  }

  return violations
}

function isAllowedRegularGitMode(mode: string): boolean {
  return mode === '100644' || mode === '100755'
}

export async function collectAndValidateTaskPatch(
  handle: TaskWorkspaceHandle,
  opts?: CollectTaskPatchOptions
): Promise<CollectTaskPatchResult> {
  const maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const allowBinary = opts?.allowBinary ?? false

  const integrityViolations = await verifyWorkspaceGitIntegrity(handle)
  if (integrityViolations.length > 0) {
    return {
      ok: false,
      reason: integrityViolations[0]!,
      violations: integrityViolations
    }
  }

  const worktreeReal = await realpathNativeSafe(handle.worktreePath)
  const statusBuf = await runGitOrThrow(worktreeReal, [
    '-c',
    'core.quotepath=false',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all'
  ])
  const entries = parsePorcelainZ(statusBuf)

  if (handle.role === 'research_readonly') {
    if (entries.length > 0) {
      const violations = entries.map((e) =>
        e.origPath
          ? `Read-only task modified workspace (${e.x}${e.y}): ${e.origPath} -> ${e.path}`
          : `Read-only task modified workspace (${e.x}${e.y}): ${e.path}`
      )
      return {
        ok: false,
        reason: 'Read-only task modified the workspace.',
        violations
      }
    }
    await updateManifestEntryStatus(
      handle.manifestPath,
      handle.taskId,
      handle.attemptNumber,
      'collected'
    )
    return {
      ok: true,
      patch: {
        runId: handle.runId,
        taskId: handle.taskId,
        attemptNumber: handle.attemptNumber,
        baselineHead: handle.baselineHead,
        ownedPaths: [],
        files: [],
        collectedAt: Date.now()
      }
    }
  }

  const baselineTree = await readBaselineTreeMap(worktreeReal, handle.baselineHead)
  const stagedIndex = await readStagedIndexMap(worktreeReal)

  const violations: string[] = []

  // Verify ownedPath prefixes themselves were not replaced with symlinks/junctions
  for (const owned of handle.ownedPaths) {
    if (owned === '.') continue
    const ownedAbs = join(worktreeReal, ...owned.split('/'))
    try {
      await lstat(ownedAbs)
      const check = await assertNoSymlinkPrefixes(worktreeReal, owned, { includeLeaf: true })
      if (!check.ok) {
        violations.push(check.reason)
      }
    } catch {
      // Owned path may not exist yet or may have been deleted; ancestor check still applies per op.
    }
  }

  // Reject any newly staged or modified non-regular index entries (symlinks 120000, gitlinks 160000)
  for (const [stagedPath, stagedMeta] of stagedIndex) {
    if (!isAllowedRegularGitMode(stagedMeta.mode)) {
      const baseMeta = baselineTree.get(stagedPath)
      if (!baseMeta || baseMeta.mode !== stagedMeta.mode || baseMeta.oid !== stagedMeta.oid) {
        violations.push(
          `Unexpected staged Git entry mode (${stagedMeta.mode}) rejected for "${stagedPath}".`
        )
      }
    }
  }

  interface PendingFileChange {
    relPath: string
    op: 'add' | 'modify' | 'delete'
  }
  const pendingOps = new Map<string, PendingFileChange>()

  const recordCandidate = (relPath: string, op: 'add' | 'modify' | 'delete'): void => {
    const existing = pendingOps.get(relPath)
    if (!existing) {
      pendingOps.set(relPath, { relPath, op })
      return
    }
    // Prefer delete/modify consistency against baseline
    if (existing.op !== op) {
      pendingOps.set(relPath, { relPath, op })
    }
  }

  for (const entry of entries) {
    const { x, y, path: rawPath, origPath: rawOrig } = entry
    if (x === 'T' || y === 'T') {
      violations.push(`Unexpected file type change (e.g. symlink/regular swap) on "${rawPath}".`)
      continue
    }
    if (x === 'U' || y === 'U') {
      violations.push(`Unmerged conflict entry rejected: "${rawPath}".`)
      continue
    }

    if (x === 'R' || y === 'R') {
      const fromCheck = validateAndCanonicalizeRelPath(rawOrig ?? '')
      const toCheck = validateAndCanonicalizeRelPath(rawPath)
      if (!fromCheck.ok) {
        violations.push(fromCheck.reason ?? `Invalid rename source path: ${rawOrig ?? ''}`)
        continue
      }
      if (!toCheck.ok) {
        violations.push(toCheck.reason ?? `Invalid rename target path: ${rawPath}`)
        continue
      }
      if (
        !isPathWithinOwned(fromCheck.relPath, handle.ownedPaths, handle.allowWholeRepoEdit) ||
        !isPathWithinOwned(toCheck.relPath, handle.ownedPaths, handle.allowWholeRepoEdit)
      ) {
        violations.push(
          `Ambiguous or cross-task rename outside ownedPaths rejected: "${fromCheck.relPath}" -> "${toCheck.relPath}".`
        )
        continue
      }
      if (baselineTree.has(fromCheck.relPath)) {
        recordCandidate(fromCheck.relPath, 'delete')
      }
      if (y === 'D') {
        if (baselineTree.has(toCheck.relPath)) {
          recordCandidate(toCheck.relPath, 'delete')
        }
      } else {
        recordCandidate(toCheck.relPath, baselineTree.has(toCheck.relPath) ? 'modify' : 'add')
      }
      continue
    }

    if (x === 'C' || y === 'C') {
      const fromCheck = validateAndCanonicalizeRelPath(rawOrig ?? '')
      const toCheck = validateAndCanonicalizeRelPath(rawPath)
      if (!fromCheck.ok || !toCheck.ok) {
        violations.push(`Invalid copy path: ${rawOrig ?? ''} -> ${rawPath}`)
        continue
      }
      if (
        !isPathWithinOwned(fromCheck.relPath, handle.ownedPaths, handle.allowWholeRepoEdit) ||
        !isPathWithinOwned(toCheck.relPath, handle.ownedPaths, handle.allowWholeRepoEdit)
      ) {
        violations.push(
          `Cross-task copy outside ownedPaths rejected: "${fromCheck.relPath}" -> "${toCheck.relPath}".`
        )
        continue
      }
      if (y === 'D') {
        if (baselineTree.has(toCheck.relPath)) {
          recordCandidate(toCheck.relPath, 'delete')
        }
      } else {
        recordCandidate(toCheck.relPath, baselineTree.has(toCheck.relPath) ? 'modify' : 'add')
      }
      continue
    }

    const pathCheck = validateAndCanonicalizeRelPath(rawPath)
    if (!pathCheck.ok) {
      violations.push(pathCheck.reason ?? `Invalid path: ${rawPath}`)
      continue
    }
    const relPath = pathCheck.relPath

    if (!isPathWithinOwned(relPath, handle.ownedPaths, handle.allowWholeRepoEdit)) {
      violations.push(`Unowned path modification rejected: "${relPath}".`)
      continue
    }

    if (x === 'D' || y === 'D') {
      if (baselineTree.has(relPath)) {
        recordCandidate(relPath, 'delete')
      } else {
        // Added to index then deleted in working tree before baseline existed -> no net baseline op,
        // still ensure parent path had no symlink escapes.
        const prefixCheck = await assertNoSymlinkPrefixes(worktreeReal, relPath, {
          includeLeaf: false
        })
        if (!prefixCheck.ok) violations.push(prefixCheck.reason)
      }
      continue
    }

    if (x === '?' && y === '?') {
      recordCandidate(relPath, baselineTree.has(relPath) ? 'modify' : 'add')
      continue
    }

    recordCandidate(relPath, baselineTree.has(relPath) ? 'modify' : 'add')
  }

  const fileOps: TaskPatchFileOp[] = []
  const sortedPending = Array.from(pendingOps.values()).sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  )

  for (const item of sortedPending) {
    const { relPath, op } = item
    const baselineEntry = baselineTree.get(relPath)
    const stagedEntry = stagedIndex.get(relPath)

    if (baselineEntry && !isAllowedRegularGitMode(baselineEntry.mode)) {
      violations.push(
        `Unexpected baseline Git entry mode (${baselineEntry.mode}) rejected for "${relPath}".`
      )
      continue
    }
    if (stagedEntry && !isAllowedRegularGitMode(stagedEntry.mode)) {
      violations.push(
        `Unexpected staged Git entry mode (${stagedEntry.mode}) rejected for "${relPath}".`
      )
      continue
    }

    if (op === 'delete') {
      const prefixCheck = await assertNoSymlinkPrefixes(worktreeReal, relPath, {
        includeLeaf: false
      })
      if (!prefixCheck.ok) {
        violations.push(prefixCheck.reason)
        continue
      }
      if (!baselineEntry) {
        violations.push(`Delete operation missing baseline entry for "${relPath}".`)
        continue
      }
      const preHash = await computeBaselineFileHash(worktreeReal, relPath, baselineEntry.oid)
      fileOps.push({
        relPath,
        op: 'delete',
        preHash,
        postHash: null,
        sizeBytes: 0
      })
      continue
    }

    // 'add' or 'modify'
    const prefixCheck = await assertNoSymlinkPrefixes(worktreeReal, relPath, { includeLeaf: true })
    if (!prefixCheck.ok) {
      violations.push(prefixCheck.reason)
      continue
    }

    const targetAbs = join(worktreeReal, ...relPath.split('/'))
    let targetStat
    try {
      targetStat = await lstat(targetAbs)
    } catch (err) {
      violations.push(`Changed file missing or inaccessible "${relPath}": ${String(err)}`)
      continue
    }

    if (targetStat.isSymbolicLink()) {
      violations.push(`Symlink or Windows junction rejected at "${relPath}".`)
      continue
    }
    if (!targetStat.isFile()) {
      violations.push(`Unexpected non-regular file type rejected at "${relPath}".`)
      continue
    }

    let realTarget: string
    try {
      realTarget = await realpathNativeSafe(targetAbs)
    } catch (err) {
      violations.push(`Canonical realpath check failed for "${relPath}": ${String(err)}`)
      continue
    }

    if (!isSubPath(worktreeReal, realTarget)) {
      violations.push(`File resolves outside worktree boundary: "${relPath}".`)
      continue
    }

    const realRel = toPosixPath(relative(worktreeReal, realTarget))
    const realRelCheck = validateAndCanonicalizeRelPath(realRel)
    if (!realRelCheck.ok) {
      violations.push(realRelCheck.reason ?? `Canonical path rejected: "${realRel}".`)
      continue
    }
    if (!isPathWithinOwned(realRelCheck.relPath, handle.ownedPaths, handle.allowWholeRepoEdit)) {
      violations.push(
        `Canonical resolved path "${realRelCheck.relPath}" escapes ownedPaths for "${relPath}".`
      )
      continue
    }

    if (targetStat.size > maxFileBytes) {
      violations.push(
        `File exceeds maxFileBytes (${targetStat.size} > ${maxFileBytes}): "${relPath}".`
      )
      continue
    }

    const buf = await readFile(realTarget)
    if (buf.length > maxFileBytes) {
      violations.push(
        `File exceeds maxFileBytes (${buf.length} > ${maxFileBytes}): "${relPath}".`
      )
      continue
    }

    if (!allowBinary && buf.includes(0)) {
      violations.push(`Binary file rejected (NUL byte detected): "${relPath}".`)
      continue
    }

    const postHash = sha256Hex(buf)
    const preHash = baselineEntry
      ? await computeBaselineFileHash(worktreeReal, relPath, baselineEntry.oid)
      : null

    fileOps.push({
      relPath,
      op,
      preHash,
      postHash,
      sizeBytes: buf.length,
      contentBase64: buf.toString('base64')
    })
  }

  if (violations.length > 0) {
    return {
      ok: false,
      reason: violations[0]!,
      violations
    }
  }

  await updateManifestEntryStatus(
    handle.manifestPath,
    handle.taskId,
    handle.attemptNumber,
    'collected'
  )

  return {
    ok: true,
    patch: {
      runId: handle.runId,
      taskId: handle.taskId,
      attemptNumber: handle.attemptNumber,
      baselineHead: handle.baselineHead,
      ownedPaths: [...handle.ownedPaths],
      files: fileOps,
      collectedAt: Date.now()
    }
  }
}

async function clearReadonlyAttributesRecursive(dirPath: string): Promise<void> {
  let info
  try {
    info = await lstat(dirPath)
  } catch {
    return
  }
  if (info.isSymbolicLink()) return
  if (info.isFile()) {
    await chmod(dirPath, info.mode | fsConstants.S_IWUSR).catch(() => {})
    return
  }
  if (info.isDirectory()) {
    await chmod(dirPath, info.mode | fsConstants.S_IWUSR).catch(() => {})
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      await clearReadonlyAttributesRecursive(join(dirPath, entry.name))
    }
  }
}

async function rmWithRetry(targetDir: string): Promise<{ ok: boolean; detail: string }> {
  for (let attempt = 0; attempt <= RM_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rm(targetDir, { recursive: true, force: true })
      return { ok: true, detail: `Removed ${targetDir}.` }
    } catch (err) {
      const code = errorCode(err)
      if (code === 'ENOENT') {
        return { ok: true, detail: `Already absent: ${targetDir}.` }
      }
      if (code === 'EPERM' || code === 'EACCES') {
        await clearReadonlyAttributesRecursive(targetDir)
      }
      if (!code || !RETRYABLE_RM_CODES.has(code) || attempt >= RM_RETRY_DELAYS_MS.length) {
        return {
          ok: false,
          detail: `Failed to remove ${targetDir}: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      await new Promise((resolvePromise) =>
        setTimeout(resolvePromise, RM_RETRY_DELAYS_MS[attempt]!)
      )
    }
  }
  return { ok: false, detail: `Failed to remove ${targetDir}.` }
}

async function safeVerifyStagingContainment(
  stagingRoot: string,
  candidateDir: string
): Promise<{ ok: true; stagingReal: string; resolvedCandidate: string } | { ok: false; reason: string }> {
  let stagingReal: string
  try {
    stagingReal = await realpathNativeSafe(stagingRoot)
  } catch {
    return { ok: false, reason: `stagingRoot does not exist: ${stagingRoot}` }
  }

  const resolvedCandidate = resolve(candidateDir)
  if (!isSubPath(stagingReal, resolvedCandidate)) {
    return {
      ok: false,
      reason: `Refusing to delete path outside stagingRoot: ${resolvedCandidate}`
    }
  }

  // Ensure no parent segment between stagingReal and resolvedCandidate is a symlink/junction.
  const rel = toPosixPath(relative(stagingReal, resolvedCandidate))
  const check = validateAndCanonicalizeRelPath(rel)
  if (!check.ok) {
    return { ok: false, reason: check.reason ?? `Unsafe cleanup relative path: ${rel}` }
  }
  const symlinkCheck = await assertNoSymlinkPrefixes(stagingReal, check.relPath, {
    includeLeaf: false
  })
  if (!symlinkCheck.ok) {
    return { ok: false, reason: symlinkCheck.reason }
  }

  try {
    const candidateStat = await lstat(resolvedCandidate)
    if (candidateStat.isSymbolicLink()) {
      return { ok: false, reason: `Refusing to follow symlink/junction at ${resolvedCandidate}` }
    }
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      return { ok: false, reason: `Unable to inspect ${resolvedCandidate}: ${String(err)}` }
    }
  }

  return { ok: true, stagingReal, resolvedCandidate }
}

async function cleanupAttemptDirectory(
  projectRoot: string,
  stagingRoot: string,
  attemptDir: string,
  worktreePath: string
): Promise<DiscardTaskWorkspaceResult> {
  const attemptContain = await safeVerifyStagingContainment(stagingRoot, attemptDir)
  if (!attemptContain.ok) {
    return { ok: false, detail: attemptContain.reason }
  }
  const worktreeContain = await safeVerifyStagingContainment(stagingRoot, worktreePath)
  if (!worktreeContain.ok) {
    return { ok: false, detail: worktreeContain.reason }
  }
  if (!isSubPath(attemptContain.resolvedCandidate, worktreeContain.resolvedCandidate)) {
    return {
      ok: false,
      detail: `worktreePath (${worktreePath}) is not inside attemptDir (${attemptDir}).`
    }
  }

  // Best-effort git worktree removal + prune if projectRoot is still a valid git repo.
  try {
    const projStat = await stat(projectRoot)
    if (projStat.isDirectory()) {
      await runGit(projectRoot, ['worktree', 'remove', '--force', worktreePath]).catch(() => {})
      await runGit(projectRoot, ['worktree', 'prune']).catch(() => {})
    }
  } catch {
    // projectRoot may no longer exist during orphan recovery; proceed with staging cleanup.
  }

  const rmRes = await rmWithRetry(attemptContain.resolvedCandidate)
  return rmRes
}

export async function discardTaskWorkspace(
  handle: TaskWorkspaceHandle
): Promise<DiscardTaskWorkspaceResult> {
  const res = await cleanupAttemptDirectory(
    handle.projectRoot,
    handle.stagingRoot,
    handle.attemptDir,
    handle.worktreePath
  )
  await updateManifestEntryStatus(
    handle.manifestPath,
    handle.taskId,
    handle.attemptNumber,
    res.ok ? 'discarded' : 'cleanup_pending'
  ).catch(() => {})
  return res
}

export async function recoverOrphanedWorkspaces(
  stagingRoot: string,
  opts?: RecoverOrphanedWorkspacesOptions
): Promise<RecoverOrphanedWorkspacesResult> {
  const activeRunIds = new Set(opts?.activeRunIds ?? [])
  const result: RecoverOrphanedWorkspacesResult = {
    scannedRuns: 0,
    recovered: [],
    failed: []
  }

  let stagingReal: string
  try {
    stagingReal = await realpathNativeSafe(stagingRoot)
    const st = await lstat(stagingReal)
    if (!st.isDirectory() || st.isSymbolicLink()) return result
  } catch {
    return result
  }

  const runDirs = await readdir(stagingReal, { withFileTypes: true })
  for (const dirent of runDirs) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue
    const runId = dirent.name
    if (activeRunIds.has(runId)) continue

    const runDir = join(stagingReal, runId)
    const manifestPath = join(runDir, 'manifest.json')
    const manifest = await readManifest(manifestPath)
    if (!manifest) continue

    result.scannedRuns++
    let allCleaned = true

    for (const entry of Object.values(manifest.entries)) {
      const cleanup = await cleanupAttemptDirectory(
        entry.projectRoot,
        stagingReal,
        entry.attemptDir,
        entry.worktreePath
      )
      const item: OrphanedWorkspaceRecoveryItem = {
        runId: entry.runId,
        taskId: entry.taskId,
        attemptNumber: entry.attemptNumber,
        attemptDir: entry.attemptDir,
        worktreePath: entry.worktreePath,
        cleaned: cleanup.ok,
        detail: cleanup.detail
      }
      if (cleanup.ok) {
        result.recovered.push(item)
      } else {
        allCleaned = false
        result.failed.push(item)
      }
    }

    if (allCleaned) {
      await rmWithRetry(runDir)
    }
  }

  return result
}
