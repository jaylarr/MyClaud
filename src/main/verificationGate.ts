import { exec, execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  AcceptanceCheckOutcome,
  AcceptanceOutcome,
  AuditEvidence,
  DeliveryEvidence,
  OrchestrationTaskSpec,
  ProjectVerificationProfile,
  VerificationCheckSummary,
  WorkerRole
} from '../shared/orchestration.ts'
import { parseTestRun } from '../shared/testRuns.ts'
import { redactCliSecrets } from './cliStreamParser.ts'

const execFileAsync = promisify(execFile)

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'out', '.vite'])
const MAX_BACKUP_BYTES = 512 * 1024

export interface FileSnapshotEntry {
  hash: string
  backupBytes: Buffer | null
}

export type WorkspaceSnapshot = Map<string, FileSnapshotEntry>

export interface WorkspaceDelta {
  modified: string[]
  created: string[]
  deleted: string[]
  allChanged: string[]
}

export function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function toRelPosix(cwd: string, fullPath: string): string {
  return relative(resolve(cwd), resolve(fullPath)).replace(/\\/g, '/')
}

async function walkFiles(root: string, dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkFiles(root, full, out)
    } else if (entry.isFile()) {
      out.push(toRelPosix(root, full))
    }
  }
}

export async function snapshotWorkspaceFiles(
  cwd: string,
  candidatePaths?: readonly string[]
): Promise<WorkspaceSnapshot> {
  const snap: WorkspaceSnapshot = new Map()
  const relPaths: string[] = []
  if (candidatePaths && candidatePaths.length > 0) {
    for (const p of candidatePaths) {
      const clean = p.trim().replace(/\\/g, '/').replace(/^\.\//, '')
      if (!clean) continue
      const full = resolve(cwd, clean)
      if (!isInsideRoot(cwd, full)) continue
      const st = await stat(full).catch(() => null)
      if (!st) continue
      if (st.isDirectory()) {
        await walkFiles(cwd, full, relPaths)
      } else if (st.isFile()) {
        relPaths.push(toRelPosix(cwd, full))
      }
    }
  } else {
    await walkFiles(cwd, cwd, relPaths)
  }

  for (const rel of relPaths) {
    const full = resolve(cwd, rel)
    if (!isInsideRoot(cwd, full)) continue
    try {
      const buf = await readFile(full)
      const hash = createHash('sha256').update(buf).digest('hex')
      snap.set(rel, {
        hash,
        backupBytes: buf.byteLength <= MAX_BACKUP_BYTES ? buf : null
      })
    } catch {
      // Skip unreadable file.
    }
  }
  return snap
}

export function computeWorkspaceDelta(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot
): WorkspaceDelta {
  const modified: string[] = []
  const created: string[] = []
  const deleted: string[] = []

  for (const [path, afterEntry] of after) {
    const prev = before.get(path)
    if (!prev) {
      created.push(path)
    } else if (prev.hash !== afterEntry.hash) {
      modified.push(path)
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) deleted.push(path)
  }

  modified.sort()
  created.sort()
  deleted.sort()
  return {
    modified,
    created,
    deleted,
    allChanged: [...modified, ...created, ...deleted].sort()
  }
}

function matchesOwnedPath(relPath: string, ownedPaths: readonly string[]): boolean {
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  for (const rawOwned of ownedPaths) {
    const owned = rawOwned.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
    if (!owned) continue
    if (owned === '.') return true
    if (cleanRel === owned || cleanRel.startsWith(`${owned}/`)) return true
  }
  return false
}

export function enforceOwnedPaths(
  delta: WorkspaceDelta,
  ownedPaths: readonly string[],
  role: WorkerRole
): { ok: boolean; violations: string[] } {
  if (role === 'research_readonly') {
    return delta.allChanged.length === 0
      ? { ok: true, violations: [] }
      : { ok: false, violations: delta.allChanged }
  }
  if (ownedPaths.length === 0) {
    return { ok: true, violations: [] }
  }
  const violations = delta.allChanged.filter((p) => !matchesOwnedPath(p, ownedPaths))
  return { ok: violations.length === 0, violations }
}

export async function rollbackDelta(
  cwd: string,
  before: WorkspaceSnapshot,
  delta: WorkspaceDelta,
  onlyPaths?: readonly string[]
): Promise<{ restored: string[]; removed: string[]; unrestored: string[] }> {
  const filterSet = onlyPaths ? new Set(onlyPaths) : null
  const restored: string[] = []
  const removed: string[] = []
  const unrestored: string[] = []

  for (const rel of delta.created) {
    if (filterSet && !filterSet.has(rel)) continue
    const full = resolve(cwd, rel)
    if (!isInsideRoot(cwd, full)) continue
    await unlink(full).catch(() => {})
    removed.push(rel)
  }
  for (const rel of [...delta.modified, ...delta.deleted]) {
    if (filterSet && !filterSet.has(rel)) continue
    const prior = before.get(rel)
    if (!prior?.backupBytes) {
      unrestored.push(rel)
      continue
    }
    const full = resolve(cwd, rel)
    if (!isInsideRoot(cwd, full)) continue
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, prior.backupBytes)
    restored.push(rel)
  }
  return { restored, removed, unrestored }
}

function killCheckTree(pid: number | undefined, fallbackKill: () => void): void {
  if (process.platform === 'win32' && pid) {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
      return
    } catch {
      // Fall through to child.kill()
    }
  }
  try {
    fallbackKill()
  } catch {
    // Ignore if already exited
  }
}

function runShellCheck(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ exitCode: number; output: string }> {
  if (signal?.aborted) return Promise.resolve({ exitCode: -1, output: 'Verification was cancelled.' })
  return new Promise((resolvePromise) => {
    const child = exec(
      command,
      { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim()
        if (!err) {
          resolvePromise({ exitCode: 0, output })
        } else {
          const code =
            typeof (err as { code?: unknown }).code === 'number'
              ? (err as { code: number }).code
              : 1
          resolvePromise({ exitCode: code, output })
        }
      }
    )
    if (signal) {
      const onAbort = (): void => {
        killCheckTree(child.pid, () => child.kill())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      child.on('close', () => signal.removeEventListener('abort', onAbort))
    }
  })
}

export async function runVerificationChecks(
  cwd: string,
  commands: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<{ passed: boolean; checks: VerificationCheckSummary[] }> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const checks: VerificationCheckSummary[] = []
  let allPassed = true

  for (const cmd of commands) {
    const trimmed = cmd.trim()
    if (!trimmed) continue
    const res = await runShellCheck(cwd, trimmed, timeoutMs, options.signal)
    const parsed = parseTestRun(trimmed, res.output, res.exitCode)
    const parsedFailed = typeof parsed.failed === 'number' ? parsed.failed : 0
    const passed = res.exitCode === 0 && parsedFailed === 0
    if (!passed) allPassed = false
    checks.push({
      command: trimmed,
      exitCode: res.exitCode,
      passed,
      outputTail: redactCommandOutput(res.output.split(/\r?\n/).slice(-12).join('\n')),
      ...(parsed.passed !== null ? { passedCount: parsed.passed } : {}),
      ...(parsedFailed > 0 ? { failedCount: parsedFailed } : {})
    })
  }

  return { passed: allPassed, checks }
}

const OUTPUT_SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bsk-ant-[A-Za-z0-9_-]{6,}\b/g, replacement: '[redacted]' },
  { re: /\bsk-[A-Za-z0-9_-]{6,}\b/g, replacement: '[redacted]' },
  { re: /\bAIza[A-Za-z0-9_-]{8,}\b/g, replacement: '[redacted]' },
  { re: /\bgh[pous]_[A-Za-z0-9_]{8,}\b/g, replacement: '[redacted]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, replacement: '[redacted]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, replacement: 'Bearer [redacted]' },
  { re: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?\b/g, replacement: '[redacted]' },
  { re: /\beyJ[A-Za-z0-9_-]{12,}\b/g, replacement: '[redacted]' },
  {
    re: /\b([A-Za-z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|REFRESH[_-]?TOKEN|SESSION[_-]?TOKEN|ID[_-]?TOKEN|SECRET[_-]?KEY|_TOKEN|_SECRET|_PASSWORD)\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;'"`]+)/gi,
    replacement: '$1[redacted]'
  }
]

/**
 * Scrubs common API keys, bearer tokens, JWTs, and secret env assignments from command output.
 */
export function redactCommandOutput(raw: string): string {
  let out = raw
  for (const { re, replacement } of OUTPUT_SECRET_PATTERNS) {
    out = out.replace(re, replacement)
  }
  return out
}

export interface StagedPatchFileOp {
  relPath: string
  op: 'add' | 'modify' | 'delete'
  preHash: string | null
  postHash: string | null
  sizeBytes: number
  contentBase64?: string
}

export interface StagedTaskPatch {
  runId: string
  taskId: string
  attemptNumber: number
  baselineHead: string
  ownedPaths: string[]
  files: StagedPatchFileOp[]
  collectedAt: number
}

export interface ToolReadRecord {
  tool: string
  paths: string[]
  ok: boolean
}

export interface ReadOnlyEvidenceValidationResult {
  ok: boolean
  reason?: string
  verifiedPaths: string[]
}

interface AcceptanceCheckIdentity {
  id: string
  label: string
  source: 'project_setting' | 'reviewed_plan' | 'immutable_harness'
}

export type AcceptanceCheckSpec = AcceptanceCheckIdentity & (
  | { command: string }
  | { source: 'immutable_harness'; profile: ProjectVerificationProfile }
)

export interface AcceptanceCheckResult {
  passed: boolean
  summary: string
  outcome?: AcceptanceOutcome
}

export type ProfileAcceptanceRunner = (input: {
  cwd: string
  projectRoot: string
  profile: ProjectVerificationProfile
  timeoutMs: number
  signal?: AbortSignal
}) => Promise<AcceptanceCheckResult>

export interface VerifyIntegratedPatchesOptions {
  projectRoot: string
  baselineHead: string
  stagingRoot: string
  runId: string
  patches: StagedTaskPatch[]
  approvedCommands: readonly string[]
  acceptanceChecks?: AcceptanceCheckSpec[]
  runAcceptanceProfile?: ProfileAcceptanceRunner
  taskDependencyOrder?: readonly string[]
  baselineCheckCache?: Map<string, { passed: boolean; summary: string }>
  timeoutMs?: number
  signal?: AbortSignal
}

export interface VerifyIntegratedPatchesResult {
  deliveryEvidence: DeliveryEvidence
  commandReport: {
    passed: boolean
    checks: VerificationCheckSummary[]
  }
  mergedFiles: StagedPatchFileOp[]
  diffPreview?: string
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Normalizes a workspace-relative POSIX path and rejects traversal, absolute paths, and `.git` metadata writes.
 */
export function normalizeRepoRelPath(rawPath: string): { ok: true; relPath: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, reason: 'Path must be non-empty and free of null bytes.' }
  }
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/')) {
    return { ok: false, reason: `Path "${rawPath}" must be project-relative, not absolute.` }
  }
  const slashNorm = trimmed.replace(/\\/g, '/')
  const rawSegments = slashNorm.split('/')
  const parts: string[] = []
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!
    if (!seg || seg === '.') continue
    if (seg === '..') {
      return { ok: false, reason: `Path "${rawPath}" contains disallowed ".." traversal.` }
    }
    parts.push(seg)
  }
  if (parts.length === 0) {
    return { ok: false, reason: `Path "${rawPath}" does not resolve to a file or directory.` }
  }
  if (parts[0]!.toLowerCase() === '.git') {
    return { ok: false, reason: `Path "${rawPath}" targets protected .git metadata.` }
  }
  return { ok: true, relPath: parts.join('/') }
}

async function resolveProjectScopedPath(
  cwd: string,
  rootReal: string,
  rawPath: string,
  ownedPaths: readonly string[]
): Promise<{ ok: true; relPath: string; fullPath: string; isFile: boolean } | { ok: false; reason: string }> {
  const norm = normalizeRepoRelPath(rawPath)
  if (!norm.ok) return norm

  const fullPath = resolve(cwd, norm.relPath)
  if (!isInsideRoot(cwd, fullPath)) {
    return { ok: false, reason: `Path "${rawPath}" escapes project root.` }
  }

  const st = await stat(fullPath).catch(() => null)
  if (!st) {
    return { ok: false, reason: `Path "${rawPath}" does not exist in workspace.` }
  }

  const realTarget = await realpath(fullPath).catch(() => null)
  if (!realTarget || !isInsideRoot(rootReal, realTarget)) {
    return { ok: false, reason: `Path "${rawPath}" resolves outside project root.` }
  }

  const canonicalRel = toRelPosix(cwd, fullPath)
  if (ownedPaths.length > 0 && !matchesOwnedPath(canonicalRel, ownedPaths)) {
    return {
      ok: false,
      reason: `Path "${canonicalRel}" is outside permitted read scope (${ownedPaths.join(', ')}).`
    }
  }

  return { ok: true, relPath: canonicalRel, fullPath, isFile: st.isFile() }
}

export interface AuditFileSnippet {
  path: string
  content: string
  endLine: number
}

const AUDIT_EXTENSIONS = new Set(['.mjs', '.js', '.ts', '.md', '.txt'])

export async function collectAuditFileSnippets(
  cwd: string,
  task: OrchestrationTaskSpec
): Promise<AuditFileSnippet[]> {
  if (task.ownedPaths.length === 0) return []
  const root = await realpath(cwd)
  const snippets: AuditFileSnippet[] = []
  const seen = new Set<string>()
  let remaining = 12_000
  for (const candidate of [...task.ownedPaths, ...(task.relevantFiles ?? [])].slice(0, 24)) {
    if (remaining < 1 || snippets.length >= 6) break
    const resolved = await resolveProjectScopedPath(root, root, candidate, task.ownedPaths)
    if (
      !resolved.ok ||
      !resolved.isFile ||
      !AUDIT_EXTENSIONS.has(extname(resolved.relPath).toLowerCase()) ||
      seen.has(resolved.relPath.toLowerCase())
    ) continue

    const parts = resolved.relPath.split('/')
    if (parts.some((part) => /^(?:\.|node_modules$|env$|private$)|credential|secret|password/i.test(part))) continue
    let path = root
    let regular = true
    for (const part of parts) {
      path = join(path, part)
      const entry = await lstat(path).catch(() => null)
      if (!entry || entry.isSymbolicLink()) {
        regular = false
        break
      }
    }
    if (!regular) continue

    const file = await open(resolved.fullPath, 'r').catch(() => null)
    if (!file) continue
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1) continue
      const limit = Math.min(2_400, remaining)
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      const truncated = bytesRead > limit
      let content = new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, Math.min(bytesRead, limit)),
        { stream: truncated }
      ).replace(/\r\n/g, '\n')
      if (truncated) content = content.slice(0, Math.max(0, content.lastIndexOf('\n')))
      if (!content.trim() || content.includes('\0') || /-----BEGIN [^-]*PRIVATE KEY-----/.test(content)) continue
      if (redactCliSecrets(content) !== content) continue
      seen.add(resolved.relPath.toLowerCase())
      remaining -= content.length
      snippets.push({ path: resolved.relPath, content, endLine: content.split('\n').length })
    } catch {
      // Binary, unreadable or concurrently removed files cannot supply audit evidence.
    } finally {
      await file.close()
    }
  }
  return snippets
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function summaryMentionsTaskId(summary: string | undefined, taskId: string): boolean {
  if (!summary || !summary.trim()) return false
  const re = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegExp(taskId)}($|[^A-Za-z0-9_-])`, 'i')
  return re.test(summary)
}

function normalizeToolPath(cwd: string, rawPath: string): string | null {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  if (isAbsolute(trimmed)) {
    if (!isInsideRoot(cwd, trimmed)) return null
    return toRelPosix(cwd, trimmed)
  }
  const norm = normalizeRepoRelPath(trimmed)
  return norm.ok ? norm.relPath : null
}

function extractLineRange(evidenceRef: string): { startLine: number; endLine?: number } | null {
  const trimmed = evidenceRef.trim()
  const lMatch = /(?:^|[:#\s])L(\d+)(?:\s*[-–]\s*L?(\d+))?(?=$|[:\s,)])/i.exec(trimmed)
  if (lMatch) {
    const startLine = Number.parseInt(lMatch[1]!, 10)
    const endLine = lMatch[2] ? Number.parseInt(lMatch[2], 10) : undefined
    return { startLine, ...(endLine !== undefined ? { endLine } : {}) }
  }
  const wordsMatch = /(?:^|\b)lines?\s+(\d+)(?:\s*[-–]\s*(\d+))?\b/i.exec(trimmed)
  if (wordsMatch) {
    const startLine = Number.parseInt(wordsMatch[1]!, 10)
    const endLine = wordsMatch[2] ? Number.parseInt(wordsMatch[2], 10) : undefined
    return { startLine, ...(endLine !== undefined ? { endLine } : {}) }
  }
  const colonLineMatch = /^[^:\s]+:(\d+)(?::\d+)?$/.exec(trimmed)
  if (colonLineMatch) {
    return { startLine: Number.parseInt(colonLineMatch[1]!, 10) }
  }
  return null
}

function extractRefFilePrefix(evidenceRef: string): string | null {
  const trimmed = evidenceRef.trim()
  // Ignore Windows drive prefixes or explicit non-path labels like symbol:, tool:, line:.
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0) return null
  const prefix = trimmed.slice(0, colonIdx).trim()
  if (!prefix.includes('/') && !prefix.includes('\\') && !prefix.includes('.')) return null
  return prefix.replace(/\\/g, '/').replace(/^\.\//, '')
}

function stripEvidencePrefix(evidenceRef: string, canonicalRel: string): string {
  let text = evidenceRef.trim()
  const base = basename(canonicalRel)
  for (const prefix of [`${canonicalRel}:`, `${base}:`, 'symbol:', 'fn:', 'function:', 'const:', 'class:', 'ref:']) {
    if (text.toLowerCase().startsWith(prefix.toLowerCase())) {
      text = text.slice(prefix.length).trim()
      break
    }
  }
  if (
    (text.startsWith('`') && text.endsWith('`')) ||
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim()
  }
  return text
}

function hasToolReadForPath(
  cwd: string,
  canonicalRel: string,
  toolReads: readonly ToolReadRecord[] | undefined
): ToolReadRecord[] {
  if (!toolReads || toolReads.length === 0) return []
  const targetLower = canonicalRel.toLowerCase()
  return toolReads.filter(
    (rec) =>
      rec.ok &&
      rec.paths.some((p) => {
        const norm = normalizeToolPath(cwd, p)
        return norm !== null && norm.toLowerCase() === targetLower
      })
  )
}

function resolveFindingEvidenceRef(
  cwd: string,
  canonicalRel: string,
  fileContent: string | null,
  evidenceRef: string,
  toolReads: readonly ToolReadRecord[] | undefined
): { ok: true } | { ok: false; reason: string } {
  const trimmedRef = evidenceRef.trim()
  if (!trimmedRef) {
    return { ok: false, reason: `Finding on "${canonicalRel}" has empty evidenceRef.` }
  }

  const refPrefix = extractRefFilePrefix(trimmedRef)
  if (refPrefix && refPrefix.toLowerCase() !== canonicalRel.toLowerCase() && refPrefix.toLowerCase() !== basename(canonicalRel).toLowerCase()) {
    return {
      ok: false,
      reason: `Finding on "${canonicalRel}" cites mismatched file "${refPrefix}" in evidenceRef.`
    }
  }

  const lineRange = extractLineRange(trimmedRef)
  if (lineRange && fileContent !== null) {
    const lines = fileContent.split(/\r?\n/)
    const validStart = lineRange.startLine >= 1 && lineRange.startLine <= lines.length
    const validEnd =
      lineRange.endLine === undefined ||
      (lineRange.endLine >= lineRange.startLine && lineRange.endLine <= lines.length)
    if (!validStart || !validEnd) {
      return {
        ok: false,
        reason: `Finding on "${canonicalRel}" references out-of-range line (${trimmedRef}; file has ${lines.length} lines).`
      }
    }
    return { ok: true }
  }

  if (fileContent !== null) {
    const candidateNeedle = stripEvidencePrefix(trimmedRef, canonicalRel)
    if (candidateNeedle.length >= 2 && fileContent.includes(candidateNeedle)) {
      return { ok: true }
    }
  }

  const matchingReads = hasToolReadForPath(cwd, canonicalRel, toolReads)
  if (matchingReads.length > 0 && !lineRange) {
    const refLower = trimmedRef.toLowerCase()
    const baseLower = basename(canonicalRel).toLowerCase()
    const relLower = canonicalRel.toLowerCase()
    const matchesToolOrPath =
      refLower === relLower ||
      refLower === baseLower ||
      refLower.startsWith('tool:') ||
      refLower.startsWith('tool_read') ||
      matchingReads.some((r) => refLower.includes(r.tool.toLowerCase()))
    if (matchesToolOrPath) {
      return { ok: true }
    }
  }

  return {
    ok: false,
    reason: `Could not resolve evidenceRef "${trimmedRef}" against "${canonicalRel}" or recorded toolReads.`
  }
}

/**
 * Validates S1 read-only audit and synthesis evidence against workspace paths, file contents,
 * recorded tool reads, and accepted upstream predecessors.
 */
export async function validateReadOnlyEvidence(opts: {
  cwd: string
  task: OrchestrationTaskSpec
  evidence?: AuditEvidence
  toolReads?: ToolReadRecord[]
  suppliedSnippets?: readonly AuditFileSnippet[]
  acceptedPredecessors?: string[]
  summary?: string
}): Promise<ReadOnlyEvidenceValidationResult> {
  if (!opts.evidence) {
    return {
      ok: false,
      reason: 'Missing auditEvidence for read-only task.',
      verifiedPaths: []
    }
  }

  const rootReal = await realpath(opts.cwd).catch(() => resolve(opts.cwd))
  const verifiedSet = new Set<string>()
  const contentCache = new Map<string, string | null>()
  const snippetByPath = opts.suppliedSnippets
    ? new Map(opts.suppliedSnippets.map((snippet) => [snippet.path, snippet]))
    : undefined

  const getFileContent = async (fullPath: string, isFile: boolean): Promise<string | null> => {
    if (!isFile) return null
    if (contentCache.has(fullPath)) return contentCache.get(fullPath) ?? null
    const text = await readFile(fullPath, 'utf8').catch(() => null)
    contentCache.set(fullPath, text)
    return text
  }

  // Validate synthesis predecessor references if task has dependencies.
  if (opts.task.dependsOn.length > 0) {
    const acceptedSet = new Set(opts.acceptedPredecessors ?? opts.task.dependsOn)
    if (acceptedSet.size === 0) {
      return {
        ok: false,
        reason: 'Synthesis task has no accepted upstream predecessors.',
        verifiedPaths: []
      }
    }
    for (const dep of opts.task.dependsOn) {
      if (!acceptedSet.has(dep)) {
        return {
          ok: false,
          reason: `Synthesis task depends on unaccepted predecessor "${dep}".`,
          verifiedPaths: []
        }
      }
    }
    const refs = opts.evidence.predecessorRefs ?? []
    for (const ref of refs) {
      if (!acceptedSet.has(ref)) {
        return {
          ok: false,
          reason: `predecessorRefs cites unaccepted or unknown predecessor "${ref}".`,
          verifiedPaths: []
        }
      }
    }
    const refSet = new Set(refs)
    for (const dep of opts.task.dependsOn) {
      if (!refSet.has(dep) && !summaryMentionsTaskId(opts.summary, dep)) {
        return {
          ok: false,
          reason: `Synthesis task must reference accepted predecessor "${dep}" in predecessorRefs or summary.`,
          verifiedPaths: []
        }
      }
    }
  }

  // Validate every inspectedPath (if provided).
  for (const rawInspected of opts.evidence.inspectedPaths) {
    const resolved = await resolveProjectScopedPath(
      opts.cwd,
      rootReal,
      rawInspected,
      opts.task.ownedPaths
    )
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason, verifiedPaths: [] }
    }
    if (snippetByPath && !snippetByPath.has(resolved.relPath)) {
      return { ok: false, reason: `No excerpt was supplied for "${resolved.relPath}".`, verifiedPaths: [] }
    }
    verifiedSet.add(resolved.relPath)
  }

  // Validate every finding's path and evidenceRef.
  for (const finding of opts.evidence.findings) {
    const resolved = await resolveProjectScopedPath(
      opts.cwd,
      rootReal,
      finding.path,
      opts.task.ownedPaths
    )
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason, verifiedPaths: [] }
    }
    const predecessorCitation = /^([a-z\d_-]+),\s+(.+)$/i.exec(finding.evidenceRef.trim())
    const predecessor = predecessorCitation?.[1]
    if (predecessor && (!opts.task.dependsOn.includes(predecessor) ||
        !(opts.acceptedPredecessors ?? opts.task.dependsOn).includes(predecessor))) {
      return { ok: false, reason: `Finding on "${resolved.relPath}" cites an unaccepted predecessor "${predecessor}".`, verifiedPaths: [] }
    }
    const evidenceRef = predecessorCitation?.[2] ?? finding.evidenceRef
    const snippet = snippetByPath?.get(resolved.relPath)
    if (snippetByPath && (!snippet || !extractLineRange(evidenceRef))) {
      return {
        ok: false,
        reason: `Finding on "${resolved.relPath}" must cite lines in a supplied excerpt.`,
        verifiedPaths: []
      }
    }
    const fileContent = snippet?.content ?? await getFileContent(resolved.fullPath, resolved.isFile)
    const refCheck = resolveFindingEvidenceRef(
      opts.cwd,
      resolved.relPath,
      fileContent,
      evidenceRef,
      opts.toolReads
    )
    if (!refCheck.ok) {
      return { ok: false, reason: refCheck.reason, verifiedPaths: [] }
    }
    verifiedSet.add(resolved.relPath)
  }

  // Clean audit (zero findings): require non-empty inspectedPaths + basis (unless pure synthesis with predecessorRefs + basis/summary).
  if (opts.evidence.findings.length === 0) {
    const hasBasis = typeof opts.evidence.basis === 'string' && opts.evidence.basis.trim().length > 0
    if (!hasBasis) {
      return {
        ok: false,
        reason: 'Clean audit with empty findings requires non-empty auditEvidence.basis.',
        verifiedPaths: []
      }
    }
    if (opts.evidence.inspectedPaths.length === 0 && opts.task.dependsOn.length === 0) {
      return {
        ok: false,
        reason: 'Clean audit with empty findings requires non-empty auditEvidence.inspectedPaths.',
        verifiedPaths: []
      }
    }
  }

  return {
    ok: true,
    verifiedPaths: Array.from(verifiedSet).sort()
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  })
  return stdout.trim()
}

function sortPatchesInDependencyOrder(
  patches: readonly StagedTaskPatch[],
  dependencyOrder?: readonly string[]
): StagedTaskPatch[] {
  if (!dependencyOrder || dependencyOrder.length === 0) {
    return [...patches]
  }
  const rank = new Map<string, number>()
  dependencyOrder.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx)
  })
  return patches
    .map((patch, idx) => ({ patch, idx, order: rank.get(patch.taskId) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.idx - b.idx))
    .map((entry) => entry.patch)
}

function validateAndMergePatches(
  patches: readonly StagedTaskPatch[],
  baselineHead: string,
  dependencyOrder?: readonly string[]
): { ok: true; mergedFiles: StagedPatchFileOp[] } | { ok: false; reason: string } {
  const ordered = sortPatchesInDependencyOrder(patches, dependencyOrder)
  const seenPaths = new Map<string, { taskId: string; relPath: string }>()
  const mergedFiles: StagedPatchFileOp[] = []

  for (const patch of ordered) {
    if (patch.baselineHead && patch.baselineHead !== baselineHead) {
      return {
        ok: false,
        reason: `Patch for task "${patch.taskId}" targets baselineHead ${patch.baselineHead}, expected ${baselineHead}.`
      }
    }
    for (const file of patch.files) {
      const norm = normalizeRepoRelPath(file.relPath)
      if (!norm.ok) {
        return { ok: false, reason: `Invalid patch path in task "${patch.taskId}": ${norm.reason}` }
      }
      if (patch.ownedPaths.length > 0 && !matchesOwnedPath(norm.relPath, patch.ownedPaths)) {
        return {
          ok: false,
          reason: `Patch path "${norm.relPath}" in task "${patch.taskId}" is outside ownedPaths.`
        }
      }
      const key = norm.relPath.toLowerCase()
      const prev = seenPaths.get(key)
      if (prev) {
        return {
          ok: false,
          reason: `Conflicting patch path "${norm.relPath}" modified by both "${prev.taskId}" and "${patch.taskId}".`
        }
      }
      seenPaths.set(key, { taskId: patch.taskId, relPath: norm.relPath })

      if (file.op === 'add' || file.op === 'modify') {
        if (typeof file.contentBase64 !== 'string') {
          return {
            ok: false,
            reason: `Patch entry "${norm.relPath}" (${file.op}) is missing contentBase64.`
          }
        }
        const buf = Buffer.from(file.contentBase64, 'base64')
        const actualHash = sha256Buffer(buf)
        if (file.postHash && file.postHash !== actualHash) {
          return {
            ok: false,
            reason: `Patch entry "${norm.relPath}" failed postHash integrity check.`
          }
        }
      }

      mergedFiles.push({
        ...file,
        relPath: norm.relPath
      })
    }
  }

  return { ok: true, mergedFiles }
}

async function applyMergedFilesToWorktree(
  worktreeDir: string,
  mergedFiles: readonly StagedPatchFileOp[]
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const worktreeReal = await realpath(worktreeDir)
  for (const file of mergedFiles) {
    const full = resolve(worktreeDir, file.relPath)
    if (!isInsideRoot(worktreeDir, full)) {
      return { ok: false, reason: `Integration write escaped worktree: ${file.relPath}` }
    }
    const existingStat = await lstat(full).catch(() => null)
    if (existingStat?.isSymbolicLink()) {
      return { ok: false, reason: `Refusing to write through symlink: ${file.relPath}` }
    }
    if (file.op === 'add') {
      if (existingStat) {
        return { ok: false, reason: `Baseline already contains file for add op: ${file.relPath}` }
      }
      await mkdir(dirname(full), { recursive: true })
      const parentReal = await realpath(dirname(full))
      if (!isInsideRoot(worktreeReal, parentReal)) {
        return { ok: false, reason: `Parent directory escaped worktree: ${file.relPath}` }
      }
      await writeFile(full, Buffer.from(file.contentBase64 ?? '', 'base64'))
    } else if (file.op === 'modify') {
      if (!existingStat || !existingStat.isFile()) {
        return { ok: false, reason: `Baseline missing file for modify op: ${file.relPath}` }
      }
      if (file.preHash !== null) {
        const liveHash = sha256Buffer(await readFile(full))
        if (liveHash !== file.preHash) {
          return { ok: false, reason: `Baseline hash mismatch on ${file.relPath}` }
        }
      }
      await writeFile(full, Buffer.from(file.contentBase64 ?? '', 'base64'))
    } else if (file.op === 'delete') {
      if (!existingStat || !existingStat.isFile()) {
        return { ok: false, reason: `Baseline missing file for delete op: ${file.relPath}` }
      }
      if (file.preHash !== null) {
        const liveHash = sha256Buffer(await readFile(full))
        if (liveHash !== file.preHash) {
          return { ok: false, reason: `Baseline hash mismatch on ${file.relPath}` }
        }
      }
      await unlink(full)
    }
  }
  return { ok: true }
}

async function runAcceptanceCommand(
  cwd: string,
  spec: AcceptanceCheckIdentity & { command: string },
  timeoutMs: number,
  signal?: AbortSignal
): Promise<AcceptanceCheckResult> {
  const res = await runShellCheck(cwd, spec.command, timeoutMs, signal)
  const parsed = parseTestRun(spec.command, res.output, res.exitCode)
  const parsedFailed = typeof parsed.failed === 'number' ? parsed.failed : 0
  const passed = res.exitCode === 0 && parsedFailed === 0
  const tail = redactCommandOutput(res.output.split(/\r?\n/).slice(-8).join('\n')).trim()
  const summary = tail
    ? `exit=${res.exitCode}: ${tail}`
    : `exit=${res.exitCode} (${passed ? 'passed' : 'failed'})`
  return { passed, summary }
}

function isSafeRunId(runId: string): boolean {
  const trimmed = runId.trim()
  return (
    trimmed.length > 0 &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !trimmed.includes('/') &&
    !trimmed.includes('\\') &&
    !trimmed.includes('..')
  )
}

/**
 * S5 Integration Worktree Verification: assembles staged patches in dependency order in a
 * temporary Git worktree at baselineHead, runs approved commands and executable acceptance checks,
 * and emits host-owned DeliveryEvidence distinguishing baseline satisfaction from delivery.
 */
export async function verifyIntegratedPatches(
  opts: VerifyIntegratedPatchesOptions
): Promise<VerifyIntegratedPatchesResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000
  const runAcceptance = (cwd: string, check: AcceptanceCheckSpec): Promise<AcceptanceCheckResult> =>
    'profile' in check
      ? opts.runAcceptanceProfile?.({
          cwd, projectRoot: opts.projectRoot, profile: check.profile, timeoutMs, signal: opts.signal
        }) ?? Promise.resolve({
          passed: false, outcome: 'infrastructure_failure', summary: 'The confined verifier is unavailable.'
        })
      : runAcceptanceCommand(cwd, check, timeoutMs, opts.signal)
  const emptyFail = (reason: string): VerifyIntegratedPatchesResult => ({
    deliveryEvidence: {
      schemaVersion: 1,
      baselineRevision: opts.baselineHead,
      validatedChangedPaths: [],
      acceptanceChecks: [],
      verdict: 'not_delivered',
      reason
    },
    commandReport: { passed: false, checks: [] },
    mergedFiles: []
  })

  if (opts.signal?.aborted) {
    return emptyFail('Integration verification aborted before start.')
  }
  if (!isSafeRunId(opts.runId)) {
    return emptyFail(`Invalid runId "${opts.runId}" for integration staging.`)
  }

  const mergeRes = validateAndMergePatches(
    opts.patches,
    opts.baselineHead,
    opts.taskDependencyOrder
  )
  if (!mergeRes.ok) {
    return emptyFail(mergeRes.reason)
  }

  const mergedFiles = mergeRes.mergedFiles
  const validatedChangedPaths = mergedFiles.map((f) => f.relPath)
  const stagingRootAbs = resolve(opts.stagingRoot)
  const runStageDir = resolve(stagingRootAbs, opts.runId)
  const integrationDir = resolve(runStageDir, 'integration')

  if (!isInsideRoot(stagingRootAbs, runStageDir) || !isInsideRoot(runStageDir, integrationDir)) {
    return emptyFail('Integration worktree path escaped stagingRoot.')
  }

  await mkdir(runStageDir, { recursive: true })
  await rm(integrationDir, { recursive: true, force: true }).catch(() => {})
  await runGit(opts.projectRoot, ['worktree', 'prune']).catch(() => '')

  try {
    try {
      await runGit(opts.projectRoot, [
        'worktree',
        'add',
        '--detach',
        integrationDir,
        opts.baselineHead
      ])
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return emptyFail(`Failed to create integration worktree at ${opts.baselineHead}: ${msg}`)
    }

    const acceptanceSpecs = opts.acceptanceChecks ?? []
    const baselineResults = new Map<string, AcceptanceCheckResult>()

    for (const check of acceptanceSpecs) {
      if (opts.signal?.aborted) {
        return emptyFail('Integration verification aborted during baseline checks.')
      }
      const cached = 'command' in check ? opts.baselineCheckCache?.get(check.id) : undefined
      if (cached) {
        baselineResults.set(check.id, cached)
      } else {
        const baseRes = await runAcceptance(integrationDir, check)
        baselineResults.set(check.id, baseRes)
        if ('command' in check) opts.baselineCheckCache?.set(check.id, baseRes)
      }
    }

    if (acceptanceSpecs.length > 0) {
      // Ensure clean baseline state in case a baseline check emitted temp artifacts.
      await runGit(integrationDir, ['reset', '--hard', opts.baselineHead]).catch(() => '')
      await runGit(integrationDir, ['clean', '-fd']).catch(() => '')
    }

    if (mergedFiles.length > 0) {
      const applyRes = await applyMergedFilesToWorktree(integrationDir, mergedFiles)
      if (!applyRes.ok) {
        return {
          deliveryEvidence: {
            schemaVersion: 1,
            baselineRevision: opts.baselineHead,
            validatedChangedPaths,
            acceptanceChecks: [],
            verdict: 'not_delivered',
            reason: applyRes.reason
          },
          commandReport: { passed: false, checks: [] },
          mergedFiles
        }
      }
    }
    const trackedPreview = mergedFiles.length
      ? await runGit(integrationDir, ['diff', '--no-ext-diff', '--no-textconv', '--unified=2', 'HEAD', '--']).catch(() => '')
      : ''
    const addedPreview = mergedFiles.filter((op) => op.op === 'add').map((op) => {
      const bytes = Buffer.from(op.contentBase64 ?? '', 'base64').subarray(0, 1_200)
      return bytes.includes(0)
        ? `New binary file ${op.relPath}`
        : `+++ ${op.relPath}\n${bytes.toString('utf8').split(/\r?\n/, 12).map((line) => `+${line}`).join('\n')}`
    })
    const diff = redactCliSecrets([trackedPreview, ...addedPreview].filter(Boolean).join('\n\n'))
    const diffPreview = diff.length > 5_000 ? `${diff.slice(0, 5_000)}\n… Preview shortened` : diff || undefined

    const profiled = acceptanceSpecs.some((check) => 'profile' in check)
    const fingerprint = async (): Promise<string> => {
      const [tracked, index, ...paths] = await Promise.all([
        runGit(integrationDir, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--']),
        runGit(integrationDir, ['ls-files', '--stage', '-z']),
        ...mergedFiles.map(async (op) => {
          const file = resolve(integrationDir, op.relPath)
          const info = await lstat(file).catch(() => null)
          if (op.op === 'delete' && !info) return [op.relPath, null]
          const exact = info?.isFile() && relative(file, await realpath(file)) === ''
          if (!exact) throw new Error(`A staged file became unavailable: ${op.relPath}`)
          const hash = sha256Buffer(await readFile(file))
          if (hash !== op.postHash) throw new Error(`A staged file changed during verification: ${op.relPath}`)
          return [op.relPath, hash]
        })
      ])
      return sha256Buffer(Buffer.from(JSON.stringify([tracked, index, paths])))
    }
    let integrationFingerprint: string | undefined
    if (profiled) {
      try {
        integrationFingerprint = await fingerprint()
      } catch (error) {
        return emptyFail(error instanceof Error ? error.message : 'Could not fingerprint the integration tree.')
      }
    }

    const commandReport =
      opts.approvedCommands.length > 0
        ? await runVerificationChecks(integrationDir, opts.approvedCommands, {
            timeoutMs,
            signal: opts.signal
          })
        : { passed: true, checks: [] }

    const acceptanceOutcomes: AcceptanceCheckOutcome[] = []
    for (const check of acceptanceSpecs) {
      if (opts.signal?.aborted) {
        return {
          deliveryEvidence: {
            schemaVersion: 1,
            baselineRevision: opts.baselineHead,
            validatedChangedPaths,
            acceptanceChecks: acceptanceOutcomes,
            verdict: 'not_delivered',
            reason: 'Integration verification aborted during acceptance checks.'
          },
          commandReport,
          mergedFiles
        }
      }
      const baseRes = baselineResults.get(check.id)
      const intRes = await runAcceptance(integrationDir, check)
      acceptanceOutcomes.push({
        id: check.id,
        label: check.label,
        source: check.source,
        ...(baseRes && baseRes.outcome !== 'infrastructure_failure' ? { baselinePassed: baseRes.passed } : {}),
        integrationPassed: intRes.passed,
        summary: intRes.summary,
        ...(baseRes?.outcome ? { baselineOutcome: baseRes.outcome } : {}),
        ...(intRes.outcome ? { integrationOutcome: intRes.outcome } : {})
      })
    }
    if (integrationFingerprint !== undefined) {
      try {
        if (await fingerprint() !== integrationFingerprint) {
          return emptyFail('Verification changed the tracked integration tree or Git index.')
        }
      } catch (error) {
        return emptyFail(error instanceof Error ? error.message : 'Could not confirm the tested patch.')
      }
    }

    let verdict: DeliveryEvidence['verdict']
    let reason: string

    if (!commandReport.passed) {
      verdict = 'not_delivered'
      reason = 'One or more approved verification commands failed on the integration worktree.'
    } else if (acceptanceOutcomes.some((check) => check.integrationOutcome === 'infrastructure_failure' ||
      check.baselineOutcome === 'infrastructure_failure')) {
      verdict = mergedFiles.length > 0 ? 'needs_human_verification' : 'not_delivered'
      reason = 'Independent acceptance could not run to completion. Review the verifier details before delivery.'
    } else if (acceptanceOutcomes.length > 0) {
      const failedIntegration = acceptanceOutcomes.filter((c) => !c.integrationPassed)
      if (failedIntegration.length > 0) {
        verdict = 'not_delivered'
        reason = `Acceptance check(s) failed on integration worktree: ${failedIntegration.map((c) => c.id).join(', ')}.`
      } else {
        const allBaselinePassed = acceptanceOutcomes.every((c) => c.baselinePassed === true)
        if (allBaselinePassed) {
          verdict = 'baseline_satisfied'
          reason = `Baseline already satisfied all ${acceptanceOutcomes.length} executable acceptance check(s); verified on baseline (${opts.baselineHead}) and integration worktree.`
        } else if (mergedFiles.length === 0) {
          verdict = 'not_delivered'
          reason = 'Empty patch did not remediate failing baseline acceptance checks.'
        } else {
          verdict = 'staged_pending_promotion'
          reason = `Validated ${mergedFiles.length} patch file(s); baseline failed and integration worktree passed all ${acceptanceOutcomes.length} acceptance check(s).`
        }
      }
    } else if (mergedFiles.length === 0) {
      verdict = 'not_delivered'
      reason = 'Empty patch with no executable acceptance checks proving baseline satisfaction.'
    } else {
      verdict = 'needs_human_verification'
      reason =
        'Validated non-empty patch passed approved commands, but no executable acceptance checks were provided; human verification required.'
    }

    return {
      deliveryEvidence: {
        schemaVersion: 1,
        baselineRevision: opts.baselineHead,
        validatedChangedPaths,
        acceptanceChecks: acceptanceOutcomes,
        verdict,
        reason
      },
      commandReport,
      mergedFiles,
      diffPreview
    }
  } finally {
    await runGit(opts.projectRoot, ['worktree', 'remove', '--force', integrationDir]).catch(
      () => ''
    )
    await rm(integrationDir, { recursive: true, force: true }).catch(() => {})
    await runGit(opts.projectRoot, ['worktree', 'prune']).catch(() => '')
  }
}
