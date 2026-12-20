import { app, BrowserWindow } from 'electron'
import { constants as fsConstants } from 'node:fs'
import { access, lstat, mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Options, PermissionResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { IpcChannel, type TaskEndStatus } from '../shared/ipc'
import { stripProvider, type ProviderId } from '../shared/models'
import type { RoleCapabilityResult } from '../shared/accounts'
import {
  normalizeTokenUsage,
  type LiveActivityEvent,
  type TokenUsageSummary
} from '../shared/orchestration'
import { parseRateLimitReset } from '../shared/rateLimits'
import { toolLabel } from '../shared/toolLabel'
import { noteRateLimit } from './account'
import { defaultAccountRegistry } from './accountRegistry'
import { loadAgentRoutings } from './agentRouting'
import {
  runCodexTurn,
  runGeminiTurn,
  type CliRunContext,
  type CliToolReadRecord,
  type TurnOutcome
} from './cliProviders'
import { extractToolReadPaths, normalizeCliToolName, type CliDiagnosticStage } from './cliStreamParser'
import { resolveCodexSandboxLauncher, runCodexSandboxCommand } from './codexSandbox'
import { sharedExecutionPool } from './executionPool'
import {
  createOrchestratorCoordinator,
  type OrchestratorCoordinator,
  type WorkerRunResponse
} from './orchestrator'
import { createOrchestrationStore } from './orchestrationStore'
import { checkVerificationProfile, runVerificationProfile } from './projectVerificationProfiles'
import { providerChildEnv } from './providerAuth'
import { createInputQueue, createMessageTracker } from './runInput'
import { childEnv, claudeExecutable, loadSdk } from './sdk'
import { getTestCommand } from './settings'
import { getOrchestrationAttemptFloor, projectOrchestrationTask } from './tasks'
import {
  capabilityCacheKey,
  createWorkerCapabilityStore,
  evaluateLocalCapability,
  probeWorkerCapability,
  resolveWorkspaceIdentity,
  type WorkerCapabilityStore
} from './workerCapability'

function mapRoleToClaudeTools(
  role: 'research_readonly' | 'workspace_edit' | 'workspace_edit_and_shell'
): string[] {
  if (role === 'research_readonly') return ['Read', 'Grep', 'Glob']
  if (role === 'workspace_edit') return ['Read', 'Grep', 'Glob', 'Edit', 'Write']
  return ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']
}

const DESTRUCTIVE_SHELL_PATTERN =
  /(?:^|\s|;|&|\|)(?:rm\s+-[a-z]*r[a-z]*f\s+\/|rm\s+-rf\s+~|mkfs\.|dd\s+if=|shutdown\b|reboot\b|format\s+[a-z]:|del\s+\/[a-z]*s[a-z]*q\s+[a-z]:\\)/i

const CAPABILITY_PROBE_TIMEOUT_MS = 60_000
const STAGING_ROOT = join(tmpdir(), 'mya-orch-staging')
const PERMISSION_FAILURE_RE =
  /elevated windows sandbox|windows sandbox failed|createprocessasuserw|capability sid|access is denied|permission denied|eacces|eperm|rejected writes/i

function hasGitPathSegment(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return segments.some((seg) => seg.toLowerCase() === '.git')
}

function isInsideCanonicalRoot(rootReal: string, candidateCanonical: string): boolean {
  const normRoot = process.platform === 'win32' ? resolve(rootReal).toLowerCase() : resolve(rootReal)
  const normTarget =
    process.platform === 'win32' ? resolve(candidateCanonical).toLowerCase() : resolve(candidateCanonical)
  const rel = relative(normRoot, normTarget)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

async function resolveCanonicalWithAncestors(targetPath: string): Promise<string | null> {
  const absTarget = resolve(targetPath)
  const leafStat = await lstat(absTarget).catch(() => null)
  if (leafStat?.isSymbolicLink()) {
    const realLeaf = await realpath(absTarget).catch(() => null)
    if (!realLeaf) return null
    return realLeaf
  }

  let current = absTarget
  const missingSegments: string[] = []
  while (true) {
    try {
      const real = await realpath(current)
      return missingSegments.length > 0 ? join(real, ...missingSegments.reverse()) : real
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null
      }
      const parent = dirname(current)
      if (parent === current) return null
      missingSegments.push(basename(current))
      current = parent
    }
  }
}

async function isPathAllowedForWrite(
  cwd: string,
  targetPath: string,
  ownedPaths?: readonly string[]
): Promise<boolean> {
  if (!targetPath || !targetPath.trim() || targetPath.includes('\0')) return false

  const rootResolved = resolve(cwd)
  const candidateResolved = resolve(rootResolved, targetPath)
  const logicalRel = relative(rootResolved, candidateResolved)
  if (!logicalRel || logicalRel.startsWith('..') || isAbsolute(logicalRel)) return false
  if (hasGitPathSegment(logicalRel)) return false

  const rootReal = await realpath(rootResolved).catch(() => null)
  if (!rootReal) return false

  const canonicalTarget = await resolveCanonicalWithAncestors(candidateResolved)
  if (!canonicalTarget) return false
  if (!isInsideCanonicalRoot(rootReal, canonicalTarget)) return false

  const normRootReal = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
  const normCanonical = process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget
  const canonicalRel = relative(normRootReal, normCanonical)
  if (!canonicalRel || canonicalRel.startsWith('..') || isAbsolute(canonicalRel)) return false
  if (hasGitPathSegment(canonicalRel)) return false

  if (!ownedPaths || ownedPaths.length === 0) return true

  const matchesOwned = (rel: string): boolean => {
    const posixRel = rel.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
    for (const rawOwned of ownedPaths) {
      const owned = rawOwned
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/\/+$/, '')
        .toLowerCase()
      if (!owned) continue
      if (owned === '.' || posixRel === owned || posixRel.startsWith(`${owned}/`)) return true
    }
    return false
  }

  return matchesOwned(logicalRel) && matchesOwned(canonicalRel)
}

async function runClaudeScopedTurn(params: {
  cwd: string
  prompt: string
  role: 'research_readonly' | 'workspace_edit' | 'workspace_edit_and_shell'
  ownedPaths?: readonly string[]
  accountId: string
  modelId: string | null
  effort: string | null
  signal: AbortSignal
  onActivity?: (event: LiveActivityEvent) => void
}): Promise<WorkerRunResponse> {
  if (params.signal.aborted) {
    return {
      ok: false,
      outputText: '',
      finalResponseText: '',
      aborted: true,
      cleanupConfirmed: true,
      errorCode: 'aborted',
      error: 'Worker execution cancelled.'
    }
  }

  const registry = await defaultAccountRegistry()
  const account = await registry.getAccount(params.accountId)
  const env = account
    ? await registry.buildAccountChildEnv(account, childEnv())
    : childEnv()
  const sdk = await loadSdk()
  const input = createInputQueue<SDKUserMessage>()
  input.push({
    type: 'user',
    message: { role: 'user', content: params.prompt },
    parent_tool_use_id: null
  } as SDKUserMessage)
  input.close()

  const abortController = new AbortController()
  let activeQuery: ReturnType<typeof sdk.query> | null = null
  const onAbort = (): void => {
    abortController.abort()
    try {
      activeQuery?.close()
    } catch {
      // Ignore close errors during abort
    }
  }
  params.signal.addEventListener('abort', onAbort, { once: true })

  const tools = mapRoleToClaudeTools(params.role)
  const allowedSet = new Set(tools)
  const canUseTool = async (
    toolName: string,
    toolInput: Record<string, unknown>
  ): Promise<PermissionResult> => {
    if (!allowedSet.has(toolName)) {
      return {
        behavior: 'deny',
        message: `Tool "${toolName}" is not permitted for role "${params.role}".`
      }
    }
    if (toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob') {
      return { behavior: 'allow', updatedInput: toolInput }
    }
    if (toolName === 'Edit' || toolName === 'Write') {
      if (params.role === 'research_readonly') {
        return { behavior: 'deny', message: 'Read-only workers cannot edit or write files.' }
      }
      const rawPath =
        typeof toolInput['file_path'] === 'string'
          ? toolInput['file_path']
          : typeof toolInput['path'] === 'string'
            ? toolInput['path']
            : ''
      if (!rawPath || !(await isPathAllowedForWrite(params.cwd, rawPath, params.ownedPaths))) {
        return {
          behavior: 'deny',
          message: `Write to "${rawPath || '(missing path)'}" is outside this worker's owned workspace paths.`
        }
      }
      return { behavior: 'allow', updatedInput: toolInput }
    }
    if (toolName === 'Bash') {
      if (params.role !== 'workspace_edit_and_shell') {
        return { behavior: 'deny', message: 'Shell execution is not permitted for this worker role.' }
      }
      const cmd = typeof toolInput['command'] === 'string' ? toolInput['command'] : ''
      if (!cmd.trim() || DESTRUCTIVE_SHELL_PATTERN.test(cmd)) {
        return {
          behavior: 'deny',
          message: 'Blocked potentially destructive shell command in unattended worker.'
        }
      }
      return { behavior: 'allow', updatedInput: toolInput }
    }
    return { behavior: 'deny', message: `Tool "${toolName}" is not permitted.` }
  }

  const options: Options = {
    cwd: params.cwd,
    includePartialMessages: true,
    tools,
    allowedTools: ['Read', 'Grep', 'Glob'],
    permissionMode: 'default',
    canUseTool,
    strictMcpConfig: true,
    persistSession: false,
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project'],
    abortController,
    env,
    ...claudeExecutable(),
    ...(params.modelId && params.modelId !== 'auto' ? { model: stripProvider(params.modelId) } : {}),
    ...(params.effort &&
    (params.effort === 'low' ||
      params.effort === 'medium' ||
      params.effort === 'high' ||
      params.effort === 'xhigh' ||
      params.effort === 'max')
      ? { effort: params.effort }
      : {})
  }

  let replyText = ''
  let finalResponseText = ''
  let costUsd: number | undefined
  let inputTokens: number | undefined
  let cachedInputTokens: number | undefined
  let outputTokens: number | undefined
  let resolvedModel: string | null = null
  let errorMsg: string | undefined
  let thinkingBlockIdx: number | null = null
  let streamedThinkingChars = 0
  const toolReads: CliToolReadRecord[] = []
  const activeReadTools = new Map<string, { tool: string; paths: string[] }>()
  const pendingReadToolIds: string[] = []

  const buildUsage = (): TokenUsageSummary | undefined =>
    normalizeTokenUsage({
      ...(inputTokens !== undefined ? { reportedInputTokens: inputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cacheReadTokens: cachedInputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {})
    })

  try {
    const query = sdk.query({ prompt: input.iterable, options })
    activeQuery = query
    for await (const msg of query) {
      if (params.signal.aborted) break
      if (msg.type === 'rate_limit_event') {
        noteRateLimit(msg.rate_limit_info, params.accountId)
      } else if (msg.type === 'stream_event') {
        const ev = msg.event
        if (ev.type === 'message_start') {
          if (typeof ev.message.model === 'string' && ev.message.model.trim()) {
            resolvedModel = ev.message.model.trim()
            params.onActivity?.({ type: 'model', modelId: resolvedModel })
          }
          const u = ev.message.usage as unknown as Record<string, unknown> | undefined
          if (u) {
            if (typeof u['input_tokens'] === 'number') inputTokens = u['input_tokens']
            if (typeof u['cache_read_input_tokens'] === 'number') {
              cachedInputTokens = u['cache_read_input_tokens']
            }
            if (typeof u['output_tokens'] === 'number') outputTokens = u['output_tokens']
            const partialUsage = buildUsage()
            if (partialUsage) params.onActivity?.({ type: 'usage', usage: partialUsage })
          }
        } else if (ev.type === 'message_delta') {
          const u = ev.usage as unknown as Record<string, unknown> | undefined
          if (u && typeof u['output_tokens'] === 'number') {
            outputTokens = u['output_tokens']
            params.onActivity?.({ type: 'usage', usage: { outputTokens } })
          }
        } else if (ev.type === 'content_block_start') {
          if (
            ev.content_block.type === 'thinking' ||
            ev.content_block.type === 'redacted_thinking'
          ) {
            thinkingBlockIdx = ev.index
            params.onActivity?.({ type: 'thinking_start' })
          } else if (ev.content_block.type === 'tool_use') {
            finalResponseText = ''
            params.onActivity?.({ type: 'tool_start', label: ev.content_block.name })
          } else if (ev.content_block.type === 'text') {
            params.onActivity?.({ type: 'responding' })
          }
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
            streamedThinkingChars += ev.delta.thinking.length
            params.onActivity?.({ type: 'thinking_delta', text: ev.delta.thinking })
          } else if (ev.delta.type === 'text_delta') {
            params.onActivity?.({ type: 'responding' })
          }
        } else if (ev.type === 'content_block_stop') {
          if (thinkingBlockIdx !== null && ev.index === thinkingBlockIdx) {
            params.onActivity?.({ type: 'thinking_end' })
            thinkingBlockIdx = null
          }
        }
      } else if (msg.type === 'assistant') {
        const content = msg.message?.content
        if (Array.isArray(content)) {
          let turnText = ''
          let sawToolUse = false
          for (const part of content) {
            if (!part || typeof part !== 'object') continue
            if (part.type === 'text' && typeof part.text === 'string') {
              replyText += part.text
              turnText += part.text
            } else if (
              part.type === 'thinking' &&
              typeof (part as { thinking?: unknown }).thinking === 'string' &&
              streamedThinkingChars === 0
            ) {
              const t = (part as { thinking: string }).thinking
              if (t) params.onActivity?.({ type: 'thinking_end', text: t })
            } else if (part.type === 'tool_use' && typeof part.name === 'string') {
              sawToolUse = true
              turnText = ''
              finalResponseText = ''
              const normalizedTool = normalizeCliToolName(part.name)
              const rawInput =
                part.input && typeof part.input === 'object'
                  ? (part.input as Record<string, unknown>)
                  : {}
              const readInfo = extractToolReadPaths(normalizedTool, rawInput)
              if (readInfo && readInfo.paths.length > 0) {
                const rawId = (part as { id?: unknown }).id
                const toolId = typeof rawId === 'string' && rawId.trim() ? rawId : ''
                if (toolId) {
                  activeReadTools.set(toolId, { tool: readInfo.readTool, paths: readInfo.paths })
                } else {
                  const fallbackId = `claude-read-${pendingReadToolIds.length}`
                  pendingReadToolIds.push(fallbackId)
                  activeReadTools.set(fallbackId, { tool: readInfo.readTool, paths: readInfo.paths })
                }
              }
              const lbl = toolLabel(part.name, rawInput, params.cwd)
              params.onActivity?.({
                type: 'tool_start',
                label: lbl.target ? `${lbl.verb} ${lbl.target}` : lbl.verb
              })
            }
          }
          if (turnText) {
            finalResponseText = turnText
          } else if (sawToolUse) {
            finalResponseText = ''
          }
        }
      } else if (msg.type === 'user') {
        let anyFailed = false
        const content = (msg as { message?: { content?: unknown } }).message?.content
        if (Array.isArray(content)) {
          for (const part of content) {
            if (!part || typeof part !== 'object') continue
            const rec = part as Record<string, unknown>
            if (rec['type'] !== 'tool_result') continue
            const failed = rec['is_error'] === true
            if (failed) anyFailed = true
            const rawUseId = rec['tool_use_id']
            let key = typeof rawUseId === 'string' && rawUseId.trim() ? rawUseId : ''
            if (!key && pendingReadToolIds.length > 0) {
              key = pendingReadToolIds.shift() ?? ''
            }
            const active = key ? activeReadTools.get(key) : undefined
            if (key) activeReadTools.delete(key)
            if (active && active.paths.length > 0) {
              toolReads.push({ tool: active.tool, paths: active.paths, ok: !failed })
            }
          }
        }
        // Tool results returning to Claude mark the end of the active tool call.
        params.onActivity?.({ type: 'tool_end', failed: anyFailed })
      } else if (msg.type === 'result') {
        if (typeof msg.total_cost_usd === 'number') costUsd = msg.total_cost_usd
        const u = (msg as { usage?: Record<string, unknown> }).usage
        if (u) {
          if (typeof u['input_tokens'] === 'number') inputTokens = u['input_tokens']
          if (typeof u['cache_read_input_tokens'] === 'number') {
            cachedInputTokens = u['cache_read_input_tokens']
          }
          if (typeof u['output_tokens'] === 'number') outputTokens = u['output_tokens']
        }
        if (msg.subtype === 'success' && !msg.is_error) {
          if (typeof msg.result === 'string' && msg.result) {
            if (!finalResponseText) finalResponseText = msg.result
            if (!replyText) replyText = msg.result
          }
        } else if (msg.subtype === 'success' && msg.is_error) {
          errorMsg =
            typeof msg.result === 'string' && msg.result.trim()
              ? msg.result.trim()
              : 'Claude worker returned an error result.'
        } else if ('errors' in msg && Array.isArray(msg.errors)) {
          errorMsg = msg.errors.join('\n')
        } else {
          errorMsg = `Claude worker ended with ${msg.subtype}.`
        }
      }
    }
    const aborted = params.signal.aborted
    const parsedRate = errorMsg ? parseRateLimitReset(errorMsg) : { isRateLimit: false, resetAt: null }
    const usage = buildUsage()
    if (usage) params.onActivity?.({ type: 'usage', usage })
    const ok = !errorMsg && !aborted
    const finalError = aborted ? errorMsg || 'Worker execution cancelled.' : errorMsg
    const errorCode = aborted
      ? 'aborted'
      : parsedRate.isRateLimit
        ? 'rate_limit'
        : finalError
          ? /\b(not logged in|not signed in|unauthorized|401)\b/i.test(finalError)
            ? 'not_signed_in'
            : 'sdk_error'
          : undefined
    return {
      ok,
      outputText: replyText,
      finalResponseText,
      ...(toolReads.length > 0 ? { toolReads } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(aborted ? { aborted: true, cleanupConfirmed: true } : {}),
      ...(finalError ? { error: finalError } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(parsedRate.isRateLimit
        ? {
            isRateLimit: true,
            ...(parsedRate.resetAt ? { rateLimitResetAt: parsedRate.resetAt } : {})
          }
        : {}),
      ...(usage ? { usage } : {})
    }
  } catch (err) {
    const aborted = params.signal.aborted
    const errText = err instanceof Error ? err.message : String(err)
    const parsedRate = parseRateLimitReset(errText)
    const usage = buildUsage()
    if (usage) params.onActivity?.({ type: 'usage', usage })
    const finalError = aborted ? 'Worker execution cancelled.' : errText
    const errorCode = aborted
      ? 'aborted'
      : parsedRate.isRateLimit
        ? 'rate_limit'
        : /\b(not logged in|not signed in|unauthorized|401)\b/i.test(finalError)
          ? 'not_signed_in'
          : 'sdk_error'
    return {
      ok: false,
      outputText: replyText,
      ...(finalResponseText ? { finalResponseText } : {}),
      ...(toolReads.length > 0 ? { toolReads } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(aborted ? { aborted: true, cleanupConfirmed: true } : {}),
      error: finalError,
      errorCode,
      ...(parsedRate.isRateLimit
        ? {
            isRateLimit: true,
            ...(parsedRate.resetAt ? { rateLimitResetAt: parsedRate.resetAt } : {})
          }
        : {}),
      ...(usage ? { usage } : {})
    }
  } finally {
    params.signal.removeEventListener('abort', onAbort)
    try {
      activeQuery?.close()
    } catch {
      // Ignore close errors
    }
  }
}

function makeCliCtx(params: {
  runId: string
  cwd: string
  accountId: string
  signal: AbortSignal
  onActivity?: (event: LiveActivityEvent) => void
}): { ctx: CliRunContext; cleanup: () => void } {
  const ac = new AbortController()
  const onAbort = (): void => ac.abort()
  params.signal.addEventListener('abort', onAbort, { once: true })
  return {
    ctx: {
      requestId: params.runId,
      cwd: params.cwd,
      chatId: '',
      accountId: params.accountId,
      choice: { model: 'auto', effort: 'auto' },
      abortController: ac,
      agents: [],
      input: createInputQueue(),
      messages: createMessageTracker(),
      emit: () => {},
      onReplyText: () => {},
      onActivity: params.onActivity,
      onTaskEnded: () => {}
    },
    cleanup: () => params.signal.removeEventListener('abort', onAbort)
  }
}

function turnOutcomeToWorkerResponse(res: TurnOutcome): WorkerRunResponse {
  const usage = normalizeTokenUsage(res.usage)
  const toolReads = res.toolReads && res.toolReads.length > 0 ? res.toolReads : undefined
  const hasResolvedModel = res.resolvedModel !== undefined

  if (!res.ok) {
    return {
      ok: false,
      outputText: res.replyText ?? '',
      ...(res.finalResponseText !== undefined ? { finalResponseText: res.finalResponseText } : {}),
      ...(toolReads ? { toolReads } : {}),
      ...(res.aborted ? { aborted: true } : {}),
      ...(res.cleanupConfirmed !== undefined ? { cleanupConfirmed: res.cleanupConfirmed } : {}),
      error: res.error.message,
      errorCode: res.error.code,
      ...(res.error.code === 'rate_limit'
        ? {
            isRateLimit: true,
            ...(res.rateLimitResetAt ? { rateLimitResetAt: res.rateLimitResetAt } : {})
          }
        : {}),
      ...(hasResolvedModel ? { resolvedModel: res.resolvedModel } : {}),
      ...(usage ? { usage } : {})
    }
  }

  return {
    ok: true,
    outputText: res.replyText,
    ...(res.finalResponseText !== undefined ? { finalResponseText: res.finalResponseText } : {}),
    ...(toolReads ? { toolReads } : {}),
    ...(res.diagnostic?.provider === 'agy' && !res.finalResponseText?.trim() && res.diagnostic.detail
      ? { finalResultIssue: `${res.diagnostic.detail} Narrow the read scope or choose a different worker.` }
      : {}),
    ...(hasResolvedModel ? { resolvedModel: res.resolvedModel } : {}),
    ...(usage ? { usage } : {})
  }
}

let cachedCoordinator: OrchestratorCoordinator | null = null
const AUDIT_RESULT_SCHEMA = JSON.stringify({
  type: 'object',
  required: ['status', 'summary', 'changedFiles', 'verificationEvidence', 'blockers', 'handoffNotes', 'auditEvidence'],
  properties: {
    status: { type: 'string', enum: ['completed', 'failed', 'blocked'] },
    summary: { type: 'string' },
    changedFiles: { type: 'array', items: { type: 'string' }, maxItems: 0 },
    verificationEvidence: { type: 'array', items: { type: 'string' } },
    blockers: { type: 'array', items: { type: 'string' } },
    handoffNotes: { type: 'string' },
    auditEvidence: {
      type: 'object',
      required: ['inspectedPaths', 'findings', 'basis', 'predecessorRefs'],
      properties: {
        inspectedPaths: { type: 'array', items: { type: 'string' } },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'observation', 'evidenceRef'],
            properties: {
              path: { type: 'string' },
              observation: { type: 'string' },
              evidenceRef: { type: 'string' }
            }
          }
        },
        basis: { type: 'string' },
        predecessorRefs: { type: 'array', items: { type: 'string' } }
      }
    }
  }
})
let sharedCapabilityStore: WorkerCapabilityStore | null = null
const inFlightCapabilityChecks = new Map<
  string,
  Promise<{
    supported: boolean
    reason?: string
    enforcedIsolation?: boolean
    usage?: TokenUsageSummary
    probeMs?: number
    retryable?: boolean
    cleanupConfirmed?: boolean
  }>
>()

export function getWorkerCapabilityStore(): WorkerCapabilityStore {
  sharedCapabilityStore ??= createWorkerCapabilityStore()
  return sharedCapabilityStore
}

export function getOrchestratorCoordinator(): OrchestratorCoordinator {
  cachedCoordinator ??= createOrchestratorCoordinator({
    pool: sharedExecutionPool,
    checkpointStore: createOrchestrationStore(join(app.getPath('userData'), 'orchestrations.json')),
    stagingRoot: STAGING_ROOT,
    nowMono: () => Math.round(performance.now()),
    listAccounts: async () => (await defaultAccountRegistry()).listRecords(),
    markAccountRateLimited: async (accountId, resetAt, message) => {
      const reg = await defaultAccountRegistry()
      await reg
        .updateAccount(accountId, {
          rateLimit: { resetAt, ...(message ? { message: message.slice(0, 200) } : {}) }
        })
        .catch(() => {})
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IpcChannel.AccountsChanged)
      }
    },
    checkWorkerCapability: async (req) => {
      if (req.signal.aborted) {
        return { supported: false, reason: 'Capability check cancelled.', enforcedIsolation: false }
      }
      if (req.role === 'workspace_edit_and_shell') {
        return {
          supported: false,
          enforcedIsolation: false,
          reason: 'Shell-capable executors are unavailable for missions. Use a scoped editor and reviewed host checks.'
        }
      }
      const role = req.role
      const store = getWorkerCapabilityStore()
      const workspaceIdentity = await resolveWorkspaceIdentity(req.cwd)
      const binaryVersion = req.account.binaryVersion ?? null
      let workspaceWritable = true
      if (req.role !== 'research_readonly') {
        try {
          await access(req.cwd, fsConstants.W_OK)
        } catch {
          workspaceWritable = false
        }
      }

      const local = evaluateLocalCapability({
        account: req.account,
        role: req.role,
        binaryVersion,
        workspaceIdentity,
        workspaceWritable
      })
      const windowsCodex = process.platform === 'win32' && req.provider === 'codex'
      const env = windowsCodex ? await providerChildEnv('codex', req.account.id) : null
      const launcher = env ? await resolveCodexSandboxLauncher(env) : null
      const keyInput = {
        provider: req.provider,
        binaryVersion,
        accountId: req.account.id,
        role: req.role,
        workspaceIdentity,
        launcherIdentity: launcher?.identity,
        modelId: req.modelId ? stripProvider(req.modelId) : 'auto'
      }
      if (!local.supported) {
        return {
          supported: false,
          reason: local.reason,
          enforcedIsolation: false
        }
      }

      const cached = store.get(keyInput)
      if (cached) {
        return {
          supported: cached.supported,
          ...(cached.reason ? { reason: cached.reason } : {}),
          enforcedIsolation: windowsCodex && cached.supported,
          retryable: cached.timedOut === true
        }
      }

      if (!windowsCodex) {
        if (process.platform === 'win32' && req.role === 'workspace_edit') {
          return {
            supported: false,
            enforcedIsolation: false,
            reason: 'Windows scoped editing is available through a qualified Codex account.'
          }
        }
        return { supported: true }
      }
      if (!launcher || !env) {
        return { supported: false, reason: 'Codex CLI could not be resolved for this account.' }
      }

      const cacheKey = `${req.runId}:${capabilityCacheKey(keyInput)}`
      const existingFlight = inFlightCapabilityChecks.get(cacheKey)
      if (existingFlight) {
        const shared = await existingFlight
        return {
          supported: shared.supported,
          reason: shared.reason,
          enforcedIsolation: shared.enforcedIsolation,
          retryable: shared.retryable,
          cleanupConfirmed: shared.cleanupConfirmed
        }
      }

      const probePromise = (async () => {
        const startedAt = performance.now()
        const duration = (): number => Math.round(performance.now() - startedAt)
        const started = await runCodexSandboxCommand({
          binary: launcher.binary,
          cwd: req.cwd,
          env,
          role,
          command: ['cmd.exe', '/d', '/c', 'echo', 'MYA_WORKER_START'],
          timeoutMs: 5_000,
          signal: req.signal
        })
        const ready = started.exitCode === 0 &&
          started.output.split(/\r?\n/).some((line) => line.trim() === 'MYA_WORKER_START')
        if (!ready || req.role === 'research_readonly') {
          const supported = ready && !req.signal.aborted
          const reason = supported ? undefined
            : req.signal.aborted ? 'Capability check cancelled.'
            : started.timedOut ? 'Codex MXC launcher timed out. Retry the capability check.'
            : `Codex MXC launch failed: ${started.output.trim().slice(-400) || 'no startup marker returned'}`
          if (!req.signal.aborted) {
            store.set(keyInput, {
              ...local,
              stage: 'startup',
              supported,
              reason,
              timedOut: started.timedOut,
              expiresAt: Date.now() + (supported ? 600_000 : 30_000)
            })
          }
          return {
            supported,
            reason,
            enforcedIsolation: supported,
            retryable: started.timedOut && started.cleanupConfirmed,
            cleanupConfirmed: started.cleanupConfirmed,
            probeMs: duration()
          }
        }
        const probeParentDir = join(STAGING_ROOT, 'capability')
        await mkdir(probeParentDir, { recursive: true })

        const outcome = await probeWorkerCapability({
          account: req.account,
          role: req.role,
          workspaceDir: req.cwd,
          probeParentDir,
          sentinelParentDir: tmpdir(),
          binaryVersion,
          workspaceIdentity,
          workspaceWritable,
          timeoutMs: CAPABILITY_PROBE_TIMEOUT_MS,
          runner: async (probeReq) => {
            const { ctx, cleanup } = makeCliCtx({
              runId: `cap-probe:${probeReq.account.id}`,
              cwd: probeReq.probeDir,
              accountId: probeReq.account.id,
              signal: AbortSignal.any([req.signal, probeReq.signal])
            })
            try {
              const res = await runCodexTurn({
                ctx,
                accountId: probeReq.account.id,
                role: probeReq.role,
                ephemeral: true,
                modelId: req.modelId ? stripProvider(req.modelId) : 'auto',
                effort: 'low',
                prompt: probeReq.prompt,
                taskId: null,
                threadId: null,
                onThreadId: () => {}
              })
              const usage = normalizeTokenUsage(res.usage)
              const rawStage: CliDiagnosticStage | undefined = res.diagnostic?.stage
              const stage: RoleCapabilityResult['stage'] =
                rawStage === 'pre_spawn' || rawStage === 'startup' || rawStage === 'tool_execution'
                  ? rawStage
                  : 'unknown'
              return {
                ok: res.ok,
                outputText: res.finalResponseText ?? res.replyText ?? '',
                ...(!res.ok ? { error: res.error.message, errorCode: res.error.code } : {}),
                stage,
                ...(res.diagnostic?.osErrorCode ? { osErrorCode: res.diagnostic.osErrorCode } : {}),
                ...(res.diagnostic?.exitCode !== undefined ? { exitCode: res.diagnostic.exitCode } : {}),
                ...(res.toolReads ? { toolReads: res.toolReads } : {}),
                ...(usage ? { usage } : {}),
                timedOut: probeReq.signal.aborted && !req.signal.aborted
              }
            } finally {
              cleanup()
            }
          }
        })

        if (!req.signal.aborted) {
          store.set(keyInput, {
            ...outcome.result,
            expiresAt: Date.now() + (outcome.result.supported ? 600_000 : 30_000)
          })
        }
        return {
          supported: outcome.result.supported,
          ...(outcome.result.reason ? { reason: outcome.result.reason } : {}),
          enforcedIsolation: outcome.result.supported,
          retryable: outcome.result.timedOut === true,
          probeMs: duration(),
          ...(outcome.usage ? { usage: outcome.usage } : {})
        }
      })().finally(() => {
        inFlightCapabilityChecks.delete(cacheKey)
      })

      inFlightCapabilityChecks.set(cacheKey, probePromise)
      return probePromise
    },
    getInboxAttemptFloor: getOrchestrationAttemptFloor,
    validateAcceptanceProfile: checkVerificationProfile,
    runAcceptanceProfile: runVerificationProfile,
    onTaskLifecycle: async (ev) => {
      const inboxTaskId = `orch:${ev.runId}:${ev.task.id}:${ev.attemptId}`
      const provider: ProviderId | undefined = ev.provider ?? ev.task.target?.provider
      const agentName = ev.task.target?.agentName || `${provider ?? 'worker'} (${ev.accountLabel})`
      let terminal: { status: TaskEndStatus; report: string | null } | undefined
      if (ev.phase === 'end' && ev.result) {
        const endStatus: TaskEndStatus =
          ev.result.status === 'completed' && ev.result.accepted !== false
            ? 'done'
            : ev.result.status === 'cancelled'
              ? 'stopped'
              : 'error'
        const rawReport =
          ev.result.parseReason && !ev.result.summary.includes(ev.result.parseReason)
            ? ev.result.summary
              ? `${ev.result.summary} (${ev.result.parseReason})`
              : ev.result.parseReason
            : ev.result.summary || ev.result.parseReason || ''
        const report = rawReport.length > 2_000 ? `${rawReport.slice(0, 1_997)}...` : rawReport
        terminal = { status: endStatus, report: endStatus === 'stopped' ? null : report }
      }
      await projectOrchestrationTask({
        id: inboxTaskId,
        projectPath: ev.cwd,
        sessionId: null,
        chatId: ev.chatId || null,
        ...(provider ? { provider } : {}),
        agent: { name: agentName, scope: null, filePath: null },
        description: ev.task.title,
        prompt: ev.task.objective
      }, ev.createdAt, terminal)
    },
    getAgentRoutings: () => loadAgentRoutings(),
    defaultAccountByProvider: async () => {
      const reg = await defaultAccountRegistry()
      const all = await reg.listAccounts()
      const out: Partial<Record<'claude' | 'codex' | 'gemini', string>> = {}
      for (const a of all) {
        if (a.isDefault) out[a.provider] = a.id
      }
      return out
    },
    emitState: (state) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send(IpcChannel.OrchestrationEvent, state)
        }
      }
    },
    async runPlanner(req) {
      const release = await sharedExecutionPool.acquire({
        runId: `${req.runId}:planner`,
        accountId: req.account.id,
        connectionMethod: req.account.connectionMethod,
        maxAccountConcurrency: req.account.maxConcurrency,
        workspacePath: req.cwd,
        lockMode: 'read',
        signal: req.signal
      })
      try {
        if (req.provider === 'claude') {
          const res = await runClaudeScopedTurn({
            cwd: req.cwd,
            prompt: req.prompt,
            role: 'research_readonly',
            accountId: req.account.id,
            modelId: req.modelId,
            effort: req.effort ?? null,
            signal: req.signal,
            onActivity: req.onActivity
          })
          if (!res.ok) throw new Error(res.error || 'Planner failed')
          return {
            text: res.finalResponseText || res.outputText,
            ...(res.usage ? { usage: res.usage } : {}),
            ...(res.resolvedModel !== undefined ? { resolvedModel: res.resolvedModel } : {})
          }
        }
        const { ctx, cleanup } = makeCliCtx({
          runId: req.runId,
          cwd: req.cwd,
          accountId: req.account.id,
          signal: req.signal,
          onActivity: req.onActivity
        })
        try {
          const modelId = req.modelId ? stripProvider(req.modelId) : 'auto'
          const plannerEffort = req.effort ?? 'auto'
          const res =
            req.provider === 'codex'
              ? await runCodexTurn({
                  ctx,
                  accountId: req.account.id,
                  role: 'research_readonly',
                  ephemeral: true,
                  modelId,
                  effort: plannerEffort,
                  prompt: req.prompt,
                  taskId: null,
                  threadId: null,
                  onThreadId: () => {}
                })
              : await runGeminiTurn({
                  ctx,
                  accountId: req.account.id,
                  role: 'research_readonly',
                  modelId,
                  effort: plannerEffort,
                  prompt: req.prompt,
                  taskId: null,
                  sessionId: null,
                  onSessionId: () => {}
                })
          if (!res.ok) throw new Error(res.error.message)
          const usage = normalizeTokenUsage(res.usage)
          return {
            text: res.finalResponseText || res.replyText,
            ...(usage ? { usage } : {}),
            ...(res.resolvedModel !== undefined ? { resolvedModel: res.resolvedModel } : {})
          }
        } finally {
          cleanup()
        }
      } finally {
        release()
      }
    },
    async runWorker(req) {
      if (req.provider === 'claude') {
        const res = await runClaudeScopedTurn({
          cwd: req.cwd,
          prompt: req.prompt,
          role: req.task.role,
          ownedPaths: req.task.ownedPaths,
          accountId: req.account.id,
          modelId: req.modelId,
          effort: req.effort,
          signal: req.signal,
          onActivity: req.onActivity
        })
        if (!res.ok && res.error && PERMISSION_FAILURE_RE.test(res.error)) {
          getWorkerCapabilityStore().invalidateOnPermissionFailure({
            provider: req.provider,
            accountId: req.account.id,
            role: req.task.role,
            binaryVersion: req.account.binaryVersion ?? null,
            workspaceIdentity: await resolveWorkspaceIdentity(req.cwd),
            reason: res.error
          })
        }
        return res
      }
      const { ctx, cleanup } = makeCliCtx({
        runId: req.runId,
        cwd: req.cwd,
        accountId: req.account.id,
        signal: req.signal,
        onActivity: req.onActivity
      })
      try {
        const modelId = req.modelId ? stripProvider(req.modelId) : 'auto'
        const res =
          req.provider === 'codex'
            ? await runCodexTurn({
                ctx,
                accountId: req.account.id,
                role: req.task.role,
                ephemeral: true,
                modelId,
                effort: req.effort ?? 'auto',
                prompt: req.prompt,
                taskId: null,
                threadId: null,
                onThreadId: () => {}
              })
            : await runGeminiTurn({
                ctx,
                accountId: req.account.id,
                role: req.task.role,
                ...(req.account.connectionMethod === 'agy_keyring' && req.task.role === 'research_readonly'
                  ? { jsonSchema: AUDIT_RESULT_SCHEMA }
                  : {}),
                modelId,
                effort: req.effort ?? 'auto',
                prompt: req.prompt,
                taskId: null,
                sessionId: null,
                onSessionId: () => {}
              })
        if (
          !res.ok &&
          (res.diagnostic?.osErrorCode === 'EACCES' ||
            res.diagnostic?.osErrorCode === 'EPERM' ||
            PERMISSION_FAILURE_RE.test(res.error.message))
        ) {
          getWorkerCapabilityStore().invalidateOnPermissionFailure({
            provider: req.provider,
            accountId: req.account.id,
            role: req.task.role,
            binaryVersion: req.account.binaryVersion ?? null,
            workspaceIdentity: await resolveWorkspaceIdentity(req.cwd),
            reason: res.error.message
          })
        }
        return turnOutcomeToWorkerResponse(res)
      } finally {
        cleanup()
      }
    }
  })
  return cachedCoordinator
}

export async function defaultVerificationCommandsFor(cwd: string): Promise<string[]> {
  const custom = await getTestCommand(cwd).catch(() => '')
  return custom.trim() ? [custom.trim()] : []
}
