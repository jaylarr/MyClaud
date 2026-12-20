import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type { ProviderAccountRecord } from '../shared/accounts.ts'
import type { AgentErrorCode, ToolInput } from '../shared/ipc.ts'
import type { LiveActivityEvent } from '../shared/orchestration.ts'
import { parseRateLimitReset } from '../shared/rateLimits.ts'
import { toolLabel, type ToolLabel } from '../shared/toolLabel.ts'
import type { CliUsageStats, PermissionRole } from './cliArgs.ts'
import { extractCliUsage } from './cliArgs.ts'
import { forIpc } from './ipcInput.ts'
import {
  resolveWindowsExecutable,
  spawnSafeProcess,
  terminateProcessTree
} from './winSpawn.ts'

export type CliStreamProvider = 'codex' | 'gemini' | 'agy'

export type CliToolReadRecord = {
  tool: string
  paths: string[]
  ok: boolean
}

export type CliDiagnosticStage =
  | 'pre_spawn'
  | 'startup'
  | 'tool_execution'
  | 'stream'
  | 'abort'
  | 'exit'
  | 'unknown'

export type CliPathCategory =
  | 'user_temp'
  | 'system_temp'
  | 'user_home'
  | 'drive_root'
  | 'workspace'
  | 'unknown'

export interface SanitizedCliDiagnostic {
  operation: string
  provider: CliStreamProvider
  cliVersion?: string | null
  role?: PermissionRole
  pathCategory?: CliPathCategory
  osErrorCode?: string
  exitCode?: number | null
  stage: CliDiagnosticStage
  detail?: string
}

export type CliTurnErrorCode = AgentErrorCode | 'aborted'

export interface CliTurnError {
  code: CliTurnErrorCode
  message: string
}

export type TurnOutcome =
  | {
      ok: true
      replyText: string
      finalResponseText?: string
      toolReads?: CliToolReadRecord[]
      usage?: CliUsageStats
      resolvedModel?: string | null
      diagnostic?: SanitizedCliDiagnostic
    }
  | {
      ok: false
      error: CliTurnError
      aborted?: boolean
      cleanupConfirmed?: boolean
      replyText?: string
      finalResponseText?: string
      toolReads?: CliToolReadRecord[]
      usage?: CliUsageStats
      resolvedModel?: string | null
      rateLimitResetAt?: number
      diagnostic?: SanitizedCliDiagnostic
    }

export interface CliStreamCallbacks {
  cwd?: string
  taskId?: string | null
  onThreadOrSessionId?: (id: string) => void
  onModel?: (modelId: string) => void
  onUsage?: (usage: CliUsageStats) => void
  onActivity?: (event: LiveActivityEvent) => void
  onThought?: (ms: number) => void
  onTextDelta?: (text: string) => void
  onReplyText?: (fullText: string) => void
  onToolStart?: (ev: {
    toolId: string
    name: string
    input: ToolInput
    truncated: boolean
    label: ToolLabel
  }) => void
  onToolEnd?: (ev: { toolId: string; state: 'done' | 'failed' }) => void
}

export interface CliStreamState {
  provider: CliStreamProvider
  replyText: string
  finalResponseText: string
  turnBuffer: string
  sawDelta: boolean
  thinkingStart: number | null
  lastReasoningText: string
  errorMessage: string | null
  usage?: CliUsageStats
  resolvedModel?: string | null
  toolReads: CliToolReadRecord[]
  activeTools: Map<string, { tool: string; paths: string[] }>
  pendingCodexToolIds: string[]
  agyStepUsages: Map<string, CliUsageStats>
  agySawResultUsage: boolean
  agyResultStatus?: string
  agyTerminalText?: string
  agyFailedTools: Set<string>
  agyDeniedTools: Set<string>
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{10,}\b/gi,
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*)([^\s,;'"`]+)/gi
]

export function redactCliSecrets(text: string): string {
  let out = text
  for (let i = 0; i < SECRET_PATTERNS.length; i++) {
    const re = SECRET_PATTERNS[i]!
    if (i === SECRET_PATTERNS.length - 1) {
      out = out.replace(re, '$1[redacted]')
    } else {
      out = out.replace(re, '[redacted]')
    }
  }
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/gi, '<USER_HOME>')
  out = out.replace(/\/(?:Users|home)\/[^/\s"'`]+/g, '<USER_HOME>')
  return out
}

export function classifyPathCategory(
  targetPath?: string | null,
  env: NodeJS.ProcessEnv = process.env
): CliPathCategory {
  if (!targetPath || !targetPath.trim()) return 'unknown'
  const norm = resolve(targetPath).replace(/\//g, '\\').toLowerCase()
  const normSysTemp = 'c:\\temp'
  if (norm === normSysTemp || norm.startsWith(`${normSysTemp}\\`) || norm.startsWith('/tmp/') || norm === '/tmp') {
    return 'system_temp'
  }
  const userTmp = (env['TEMP'] ?? env['TMP'] ?? tmpdir()).replace(/\//g, '\\').toLowerCase()
  if (userTmp && (norm === userTmp || norm.startsWith(`${userTmp}\\`))) {
    return 'user_temp'
  }
  const home = (env['USERPROFILE'] ?? env['HOME'] ?? homedir()).replace(/\//g, '\\').toLowerCase()
  if (home && (norm === home || norm.startsWith(`${home}\\`))) {
    return 'user_home'
  }
  if (/^[a-z]:\\?$/i.test(norm) || norm === '/') {
    return 'drive_root'
  }
  return 'workspace'
}

export function sanitizeCliDiagnostic(input: {
  operation: string
  provider: CliStreamProvider
  cliVersion?: string | null
  role?: PermissionRole
  cwd?: string | null
  pathCategory?: CliPathCategory
  osErrorCode?: string
  exitCode?: number | null
  stage: CliDiagnosticStage
  detail?: string
}): SanitizedCliDiagnostic {
  const cleanedDetail = input.detail
    ? redactCliSecrets(input.detail)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 320)
    : undefined
  return {
    operation: input.operation,
    provider: input.provider,
    ...(input.cliVersion !== undefined ? { cliVersion: input.cliVersion } : {}),
    ...(input.role ? { role: input.role } : {}),
    pathCategory: input.pathCategory ?? classifyPathCategory(input.cwd),
    ...(input.osErrorCode ? { osErrorCode: input.osErrorCode } : {}),
    ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    stage: input.stage,
    ...(cleanedDetail ? { detail: cleanedDetail } : {})
  }
}

export function cleanCliStderr(stderr: string): string {
  if (!stderr) return ''
  if (/IneligibleTierError/i.test(stderr)) {
    return 'Google has retired consumer Google OAuth sign-in on standalone @google/gemini-cli ("This client is no longer supported for Gemini Code Assist for individuals — migrate to Antigravity"). To use Gemini in MyClaud, paste a Gemini API key from Google AI Studio (aistudio.google.com/apikey) or sign in with an Antigravity Keyring account in LOGINS.'
  }
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l !== '' &&
        !l.startsWith('Warning: 256-color') &&
        !l.startsWith('YOLO mode is enabled') &&
        !l.startsWith('Ripgrep is not available') &&
        !l.startsWith('Skill conflict detected:') &&
        !l.startsWith('at ')
    )
  return redactCliSecrets(lines.join('\n') || stderr)
}

export function normalizeCliToolName(rawName: string): string {
  const lower = rawName.toLowerCase()
  if (lower === 'read_file' || lower === 'read' || lower === 'view_file') return 'Read'
  if (
    lower === 'write_file' ||
    lower === 'write' ||
    lower === 'create_file' ||
    lower === 'write_to_file'
  ) {
    return 'Write'
  }
  if (
    lower === 'edit_file' ||
    lower === 'replace' ||
    lower === 'edit' ||
    lower === 'patch' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'sed_file'
  ) {
    return 'Edit'
  }
  if (
    lower === 'run_shell_command' ||
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'shell' ||
    lower === 'command_execution'
  ) {
    return 'Bash'
  }
  if (
    lower === 'grep' ||
    lower === 'grep_search' ||
    lower === 'search_file_content' ||
    lower === 'ripgrep'
  ) {
    return 'Grep'
  }
  if (lower === 'glob' || lower === 'find_by_name' || lower === 'list_dir') return 'Glob'
  return rawName
}

export function normalizeCliToolInput(toolName: string, raw: Record<string, unknown>): ToolInput {
  if (toolName === 'Read' || toolName === 'Edit' || toolName === 'Write') {
    const filePath =
      raw.file_path ??
      raw.path ??
      raw.Path ??
      raw.TargetFile ??
      raw.target_file ??
      raw.filename ??
      raw.file ??
      ''
    return { ...raw, file_path: typeof filePath === 'string' ? filePath : '' }
  }
  if (toolName === 'Bash') {
    const command = raw.command ?? raw.CommandLine ?? raw.cmd ?? raw.script ?? ''
    return { ...raw, command: typeof command === 'string' ? command : '' }
  }
  if (toolName === 'Grep' || toolName === 'Glob') {
    const pattern =
      raw.pattern ??
      raw.Pattern ??
      raw.query ??
      raw.Query ??
      raw.DirectoryPath ??
      raw.glob ??
      ''
    return { ...raw, pattern: typeof pattern === 'string' ? pattern : '' }
  }
  return raw
}

function addUniquePath(out: string[], candidate: unknown): void {
  if (typeof candidate !== 'string') return
  const trimmed = candidate.trim()
  if (!trimmed || out.includes(trimmed)) return
  out.push(trimmed)
}

function extractShellReadInfo(command: string): { tool: string; paths: string[] } | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  // Only treat pure read/search shell invocations without redirections as read evidence.
  if (/[><]/.test(trimmed)) return null
  const firstSegment = trimmed.split(/&&|\|\||;|\|/)[0]?.trim() ?? ''
  const tokens = firstSegment.match(/(?:"[^"]+"|'[^']+'|\S+)/g) ?? []
  if (tokens.length < 2) return null
  const cmd = tokens[0]!.replace(/^['"]|['"]$/g, '').toLowerCase()
  const isReadCmd = cmd === 'cat' || cmd === 'head' || cmd === 'tail' || cmd === 'type' || cmd === 'get-content' || cmd === 'gc'
  const isSearchCmd = cmd === 'rg' || cmd === 'grep' || cmd === 'findstr' || cmd === 'select-string' || cmd === 'ls' || cmd === 'dir'
  if (!isReadCmd && !isSearchCmd) return null

  const paths: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!.replace(/^['"]|['"]$/g, '')
    if (!tok || tok.startsWith('-')) continue
    if (isSearchCmd && i === 1 && !tok.includes('/') && !tok.includes('\\') && !tok.includes('.')) {
      continue
    }
    if (tok.includes('/') || tok.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(tok)) {
      addUniquePath(paths, tok)
    }
  }
  if (paths.length === 0) return null
  return { tool: isReadCmd ? 'Read' : cmd === 'ls' || cmd === 'dir' ? 'Glob' : 'Grep', paths }
}

export function extractToolReadPaths(
  toolName: string,
  rawInput: Record<string, unknown>
): { readTool: string; paths: string[] } | null {
  if (toolName === 'Read' || toolName === 'Grep' || toolName === 'Glob') {
    const paths: string[] = []
    for (const key of [
      'file_path',
      'path',
      'Path',
      'TargetFile',
      'target_file',
      'filename',
      'file',
      'DirectoryPath',
      'SearchPath',
      'search_path',
      'directory'
    ]) {
      addUniquePath(paths, rawInput[key])
    }
    if (Array.isArray(rawInput['paths'])) {
      for (const item of rawInput['paths']) addUniquePath(paths, item)
    }
    if (toolName === 'Glob' && paths.length === 0) {
      addUniquePath(paths, rawInput['pattern'] ?? rawInput['Pattern'] ?? rawInput['glob'])
    }
    return paths.length > 0 ? { readTool: toolName, paths } : null
  }
  if (toolName === 'Bash') {
    const command = rawInput['command'] ?? rawInput['CommandLine'] ?? rawInput['cmd'] ?? ''
    if (typeof command === 'string') {
      const info = extractShellReadInfo(command)
      if (info) return { readTool: info.tool, paths: info.paths }
    }
  }
  return null
}

export function createCliStreamState(provider: CliStreamProvider): CliStreamState {
  return {
    provider,
    replyText: '',
    finalResponseText: '',
    turnBuffer: '',
    sawDelta: false,
    thinkingStart: null,
    lastReasoningText: '',
    errorMessage: null,
    toolReads: [],
    activeTools: new Map(),
    pendingCodexToolIds: [],
    agyStepUsages: new Map(),
    agySawResultUsage: false,
    agyFailedTools: new Set(),
    agyDeniedTools: new Set()
  }
}

function emitUsage(usage: CliUsageStats, cb: CliStreamCallbacks): void {
  cb.onUsage?.(usage)
  cb.onActivity?.({
    type: 'usage',
    usage: {
      ...(usage.reportedInputTokens !== undefined ? { reportedInputTokens: usage.reportedInputTokens } : {}),
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.cachedInputTokens !== undefined
        ? { cachedInputTokens: usage.cachedInputTokens }
        : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {})
    }
  })
}

function sumAgyStepUsages(steps: Map<string, CliUsageStats>): CliUsageStats | undefined {
  const totals: CliUsageStats = {}
  for (const usage of steps.values()) {
    for (const key of ['reportedInputTokens', 'cacheReadTokens', 'outputTokens', 'totalTokens'] as const) {
      const value = usage[key]
      if (value !== undefined) totals[key] = (totals[key] ?? 0) + value
    }
  }
  return Object.keys(totals).length > 0 ? totals : undefined
}

function extractCodexItemId(item: Record<string, unknown>): string {
  for (const key of ['id', 'call_id', 'item_id']) {
    const val = item[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return ''
}

function processCodexEvent(
  event: Record<string, unknown>,
  state: CliStreamState,
  cb: CliStreamCallbacks
): void {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'thread.started' && typeof event.thread_id === 'string') {
    cb.onThreadOrSessionId?.(event.thread_id)
    return
  }
  if (type === 'turn.completed') {
    const usage = extractCliUsage(event)
    if (usage) {
      state.usage = usage
      emitUsage(usage, cb)
    }
    return
  }
  if (type === 'item.started' && typeof event.item === 'object' && event.item !== null) {
    const item = event.item as Record<string, unknown>
    const explicitId = extractCodexItemId(item)
    const itemId = explicitId || randomUUID()
    const itemType = typeof item.type === 'string' ? item.type : ''
    if (itemType === 'reasoning') {
      state.thinkingStart = Date.now()
      state.lastReasoningText = ''
      cb.onActivity?.({ type: 'thinking_start' })
      if (typeof item.text === 'string' && item.text) {
        state.lastReasoningText = item.text
        cb.onActivity?.({ type: 'thinking_delta', text: item.text })
      }
      return
    }
    if (
      itemType === 'command_execution' ||
      itemType === 'file_change' ||
      itemType === 'mcp_tool_call'
    ) {
      // Any earlier agent_message was pre-tool progress, not the final response.
      state.finalResponseText = ''
      if (!explicitId) {
        state.pendingCodexToolIds.push(itemId)
      }
      const toolName =
        itemType === 'command_execution'
          ? 'Bash'
          : itemType === 'file_change'
            ? 'Edit'
            : normalizeCliToolName(typeof item.tool_name === 'string' ? item.tool_name : 'Tool')
      const rawInput: Record<string, unknown> =
        itemType === 'command_execution'
          ? { command: typeof item.command === 'string' ? item.command : '' }
          : itemType === 'file_change'
            ? {
                file_path:
                  Array.isArray(item.changes) && item.changes[0]
                    ? String((item.changes[0] as Record<string, unknown>).path ?? '')
                    : ''
              }
            : typeof item.arguments === 'object' && item.arguments !== null
              ? (item.arguments as Record<string, unknown>)
              : {}
      const readInfo = extractToolReadPaths(toolName, rawInput)
      state.activeTools.set(itemId, {
        tool: readInfo?.readTool ?? toolName,
        paths: readInfo?.paths ?? []
      })
      const shown = forIpc(normalizeCliToolInput(toolName, rawInput))
      const lbl = toolLabel(toolName, shown.input, cb.cwd ?? '')
      cb.onActivity?.({
        type: 'tool_start',
        label: lbl.target ? `${lbl.verb} ${lbl.target}` : lbl.verb
      })
      cb.onToolStart?.({
        toolId: itemId,
        name: toolName,
        input: shown.input,
        truncated: shown.truncated,
        label: lbl
      })
    }
    return
  }
  if (type === 'item.updated' && typeof event.item === 'object' && event.item !== null) {
    const item = event.item as Record<string, unknown>
    if (item.type === 'reasoning' && typeof item.text === 'string') {
      const prev = state.lastReasoningText ?? ''
      const delta = item.text.startsWith(prev) ? item.text.slice(prev.length) : item.text
      state.lastReasoningText = item.text
      if (delta) cb.onActivity?.({ type: 'thinking_delta', text: delta })
    }
    return
  }
  if (type === 'item.completed' && typeof event.item === 'object' && event.item !== null) {
    const item = event.item as Record<string, unknown>
    const itemType = typeof item.type === 'string' ? item.type : ''
    if (itemType === 'reasoning') {
      const ms = state.thinkingStart !== null ? Date.now() - state.thinkingStart : 0
      const text = typeof item.text === 'string' ? item.text : undefined
      cb.onActivity?.({ type: 'thinking_end', ms, ...(text ? { text } : {}) })
      if (state.thinkingStart !== null) {
        cb.onThought?.(ms)
      }
      state.thinkingStart = null
      state.lastReasoningText = ''
      return
    }
    if (itemType === 'agent_message' && typeof item.text === 'string' && item.text !== '') {
      cb.onActivity?.({ type: 'responding' })
      const chunk = state.replyText === '' ? item.text : `\n\n${item.text}`
      state.replyText += chunk
      state.finalResponseText = item.text
      cb.onTextDelta?.(chunk)
      cb.onReplyText?.(state.replyText)
      return
    }
    if (
      itemType === 'command_execution' ||
      itemType === 'file_change' ||
      itemType === 'mcp_tool_call'
    ) {
      const explicitId = extractCodexItemId(item)
      let itemId = explicitId
      if (itemId) {
        const queuedIdx = state.pendingCodexToolIds.indexOf(itemId)
        if (queuedIdx >= 0) state.pendingCodexToolIds.splice(queuedIdx, 1)
      } else {
        itemId = state.pendingCodexToolIds.shift() ?? ''
      }
      const failed =
        (typeof item.exit_code === 'number' && item.exit_code !== 0) ||
        item.status === 'failed' ||
        item.is_error === true
      const endState = failed ? 'failed' : 'done'
      const active = itemId ? state.activeTools.get(itemId) : undefined
      if (itemId) state.activeTools.delete(itemId)
      if (active && active.paths.length > 0 && (active.tool === 'Read' || active.tool === 'Grep' || active.tool === 'Glob')) {
        state.toolReads.push({ tool: active.tool, paths: active.paths, ok: !failed })
      }
      cb.onActivity?.({ type: 'tool_end', failed })
      cb.onToolEnd?.({ toolId: itemId, state: endState })
    }
    return
  }
  if (type === 'turn.failed' || type === 'error') {
    const errObj = (
      typeof event.error === 'object' && event.error !== null ? event.error : event
    ) as Record<string, unknown>
    const msg = typeof errObj.message === 'string' ? errObj.message : 'Codex run failed.'
    state.errorMessage = msg
  }
}

function processAgyEvent(
  event: Record<string, unknown>,
  state: CliStreamState,
  cb: CliStreamCallbacks
): void {
  const evName = typeof event.event === 'string' ? event.event : ''
  if (evName === 'init') {
    if (typeof event.conversation_id === 'string') {
      cb.onThreadOrSessionId?.(event.conversation_id)
    }
    const initObj =
      typeof event.init === 'object' && event.init !== null
        ? (event.init as Record<string, unknown>)
        : null
    if (initObj && typeof initObj.model === 'string' && initObj.model.trim()) {
      const modelId = initObj.model.trim()
      state.resolvedModel = modelId
      cb.onModel?.(modelId)
      cb.onActivity?.({ type: 'model', modelId })
    }
    return
  }
  if (
    evName === 'step_update' &&
    typeof event.step_update === 'object' &&
    event.step_update !== null
  ) {
    const step = event.step_update as Record<string, unknown>
    const stepType = typeof step.step_type === 'string' ? step.step_type : ''
    const stepState = typeof step.state === 'string' ? step.state : ''
    const stepIdx = typeof step.step_index === 'number' ? String(step.step_index) : '0'
    const stepUsage = extractCliUsage(step, 'agy')
    if (stepUsage) {
      state.agyStepUsages.set(stepIdx, stepUsage)
      if (!state.agySawResultUsage) {
        const aggregated = sumAgyStepUsages(state.agyStepUsages)
        if (aggregated) {
          state.usage = aggregated
          emitUsage(aggregated, cb)
        }
      }
    }
    if (stepType === 'thinking' || stepType === 'thought' || stepType === 'reasoning') {
      const delta =
        typeof step.text_delta === 'string'
          ? step.text_delta
          : typeof step.text === 'string'
            ? step.text
            : ''
      if (stepState === 'ACTIVE') {
        cb.onActivity?.({ type: 'thinking_start' })
        if (delta) cb.onActivity?.({ type: 'thinking_delta', text: delta })
      } else if (stepState === 'DONE') {
        cb.onActivity?.({ type: 'thinking_end', ...(delta ? { text: delta } : {}) })
      }
      return
    }
    if (stepType === 'agent_response') {
      const delta = typeof step.text_delta === 'string' ? step.text_delta : ''
      if (delta !== '') {
        cb.onActivity?.({ type: 'responding' })
        state.sawDelta = true
        state.replyText += delta
        state.finalResponseText += delta
        cb.onTextDelta?.(delta)
        cb.onReplyText?.(state.replyText)
      }
      return
    }
    if (stepType === 'tool') {
      const toolId = `agy-tool-${stepIdx}`
      const rawName = typeof step.tool_name === 'string' ? step.tool_name : 'Tool'
      const toolName = normalizeCliToolName(rawName)
      const toolInfo =
        typeof step.tool_info === 'object' && step.tool_info !== null
          ? (step.tool_info as Record<string, unknown>)
          : {}
      const rawParams =
        typeof toolInfo.parameters === 'object' && toolInfo.parameters !== null
          ? (toolInfo.parameters as Record<string, unknown>)
          : {}
      const readInfo = extractToolReadPaths(toolName, rawParams)
      if (stepState === 'ACTIVE') {
        state.finalResponseText = ''
        state.activeTools.set(toolId, {
          tool: readInfo?.readTool ?? toolName,
          paths: readInfo?.paths ?? []
        })
        const shown = forIpc(normalizeCliToolInput(toolName, rawParams))
        const lbl = toolLabel(toolName, shown.input, cb.cwd ?? '')
        cb.onActivity?.({
          type: 'tool_start',
          label: lbl.target ? `${lbl.verb} ${lbl.target}` : lbl.verb
        })
        cb.onToolStart?.({
          toolId,
          name: toolName,
          input: shown.input,
          truncated: shown.truncated,
          label: lbl
        })
      } else if (['DONE', 'ERROR', 'FAILED', 'DENIED', 'REJECTED'].includes(stepState)) {
        const endState = stepState === 'DONE' ? 'done' : 'failed'
        if (stepState === 'DENIED' || stepState === 'REJECTED') state.agyDeniedTools.add(toolId)
        else if (endState === 'failed') state.agyFailedTools.add(toolId)
        const active = state.activeTools.get(toolId) ?? (readInfo ? { tool: readInfo.readTool, paths: readInfo.paths } : undefined)
        state.activeTools.delete(toolId)
        if (active && active.paths.length > 0 && (active.tool === 'Read' || active.tool === 'Grep' || active.tool === 'Glob')) {
          state.toolReads.push({ tool: active.tool, paths: active.paths, ok: endState === 'done' })
        }
        cb.onActivity?.({ type: 'tool_end', failed: endState === 'failed' })
        cb.onToolEnd?.({ toolId, state: endState })
      }
    }
    return
  }
  if (evName === 'result' && typeof event.result === 'object' && event.result !== null) {
    const res = event.result as Record<string, unknown>
    state.agyResultStatus = typeof res.status === 'string' && /^[A-Z_]{1,40}$/.test(res.status)
      ? res.status
      : 'UNKNOWN'
    const resUsage = extractCliUsage(res, 'agy')
    if (resUsage) {
      state.agySawResultUsage = true
      state.usage = resUsage
      emitUsage(resUsage, cb)
    }
    if (['ERROR', 'FAILED', 'CANCELLED', 'DENIED'].includes(state.agyResultStatus)) {
      state.errorMessage =
        typeof res.error === 'string' ? res.error : 'Gemini (agy) reported an error.'
    } else {
      state.agyTerminalText = typeof res.response === 'string'
        ? res.response
        : res.response !== null && typeof res.response === 'object'
          ? JSON.stringify(res.response)
          : ''
      state.finalResponseText = state.agyTerminalText
      if (!state.sawDelta && state.agyTerminalText) {
        state.replyText += state.agyTerminalText
        cb.onTextDelta?.(state.agyTerminalText)
        cb.onReplyText?.(state.replyText)
      }
    }
  }
}

function processGeminiEvent(
  event: Record<string, unknown>,
  state: CliStreamState,
  cb: CliStreamCallbacks
): void {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'init') {
    const sid =
      typeof event.session_id === 'string'
        ? event.session_id
        : typeof event.sessionId === 'string'
          ? event.sessionId
          : ''
    if (sid) cb.onThreadOrSessionId?.(sid)
    if (typeof event.model === 'string' && event.model.trim()) {
      const modelId = event.model.trim()
      state.resolvedModel = modelId
      cb.onModel?.(modelId)
      cb.onActivity?.({ type: 'model', modelId })
    }
    return
  }
  if (type === 'thought' || type === 'thinking') {
    const thoughtText =
      typeof event.content === 'string'
        ? event.content
        : typeof event.text === 'string'
          ? event.text
          : ''
    cb.onActivity?.({ type: 'thinking_start' })
    if (thoughtText) cb.onActivity?.({ type: 'thinking_delta', text: thoughtText })
    return
  }
  if (type === 'message') {
    const role = typeof event.role === 'string' ? event.role : 'assistant'
    const content = typeof event.content === 'string' ? event.content : ''
    if (role === 'assistant' && content !== '') {
      cb.onActivity?.({ type: 'responding' })
      if (event.delta === true) {
        state.sawDelta = true
        state.turnBuffer += content
        state.replyText += content
        state.finalResponseText += content
        cb.onTextDelta?.(content)
        cb.onReplyText?.(state.replyText)
      } else if (state.sawDelta) {
        const suffix = content.startsWith(state.turnBuffer)
          ? content.slice(state.turnBuffer.length)
          : ''
        state.sawDelta = false
        state.turnBuffer = ''
        state.finalResponseText = content
        if (suffix !== '') {
          state.replyText += suffix
          cb.onTextDelta?.(suffix)
          cb.onReplyText?.(state.replyText)
        }
      } else {
        const chunk = state.replyText === '' ? content : `\n\n${content}`
        state.replyText += chunk
        state.finalResponseText = content
        cb.onTextDelta?.(chunk)
        cb.onReplyText?.(state.replyText)
      }
    }
    return
  }
  if (type === 'tool_use') {
    state.sawDelta = false
    state.turnBuffer = ''
    state.finalResponseText = ''
    const toolId =
      typeof event.id === 'string'
        ? event.id
        : typeof event.tool_id === 'string'
          ? event.tool_id
          : randomUUID()
    const rawName =
      typeof event.name === 'string'
        ? event.name
        : typeof event.tool_name === 'string'
          ? event.tool_name
          : 'Tool'
    const toolName = normalizeCliToolName(rawName)
    const rawInput =
      typeof event.input === 'object' && event.input !== null
        ? (event.input as Record<string, unknown>)
        : typeof event.parameters === 'object' && event.parameters !== null
          ? (event.parameters as Record<string, unknown>)
          : {}
    const readInfo = extractToolReadPaths(toolName, rawInput)
    state.activeTools.set(toolId, {
      tool: readInfo?.readTool ?? toolName,
      paths: readInfo?.paths ?? []
    })
    const shown = forIpc(normalizeCliToolInput(toolName, rawInput))
    const lbl = toolLabel(toolName, shown.input, cb.cwd ?? '')
    cb.onActivity?.({
      type: 'tool_start',
      label: lbl.target ? `${lbl.verb} ${lbl.target}` : lbl.verb
    })
    cb.onToolStart?.({
      toolId,
      name: toolName,
      input: shown.input,
      truncated: shown.truncated,
      label: lbl
    })
    return
  }
  if (type === 'tool_result') {
    state.sawDelta = false
    state.turnBuffer = ''
    const toolId =
      typeof event.tool_use_id === 'string'
        ? event.tool_use_id
        : typeof event.tool_id === 'string'
          ? event.tool_id
          : ''
    const failed = event.is_error === true || event.status === 'error'
    const endState = failed ? 'failed' : 'done'
    const active = toolId ? state.activeTools.get(toolId) : undefined
    if (toolId) state.activeTools.delete(toolId)
    if (active && active.paths.length > 0 && (active.tool === 'Read' || active.tool === 'Grep' || active.tool === 'Glob')) {
      state.toolReads.push({ tool: active.tool, paths: active.paths, ok: !failed })
    }
    cb.onActivity?.({ type: 'tool_end', failed })
    if (toolId) {
      cb.onToolEnd?.({ toolId, state: endState })
    }
    return
  }
  if (type === 'result') {
    const usage = extractCliUsage(event)
    if (usage) {
      state.usage = usage
      emitUsage(usage, cb)
    }
  }
  if (type === 'error' || (type === 'result' && event.status === 'error')) {
    const msg =
      typeof event.message === 'string'
        ? event.message
        : typeof (event.error as { message?: unknown } | undefined)?.message === 'string'
          ? (event.error as { message: string }).message
          : 'Gemini CLI reported an error.'
    state.errorMessage = msg
  }
}

export function processCliStreamEvent(
  event: Record<string, unknown>,
  state: CliStreamState,
  cb: CliStreamCallbacks = {}
): void {
  if (state.provider === 'codex') {
    processCodexEvent(event, state, cb)
  } else if (state.provider === 'agy') {
    processAgyEvent(event, state, cb)
  } else {
    processGeminiEvent(event, state, cb)
  }
}

export function finalizeCliTurnOutcome(params: {
  state: CliStreamState
  exitCode: number | null
  stderrText: string
  aborted: boolean
  cleanupConfirmed?: boolean
  notFoundMessage: string
  notSignedInPrefix: string
  role?: PermissionRole
  cwd?: string
  cliVersion?: string | null
}): TurnOutcome {
  const {
    state,
    exitCode,
    stderrText,
    aborted,
    cleanupConfirmed,
    notFoundMessage,
    notSignedInPrefix,
    role,
    cwd,
    cliVersion
  } = params

  const commonExtras = {
    ...(state.toolReads.length > 0 ? { toolReads: state.toolReads } : {}),
    ...(state.usage ? { usage: state.usage } : {}),
    ...(state.resolvedModel !== undefined ? { resolvedModel: state.resolvedModel } : {})
  }

  if (aborted) {
    return {
      ok: false,
      aborted: true,
      cleanupConfirmed: cleanupConfirmed ?? false,
      error: { code: 'aborted', message: 'Worker execution cancelled.' },
      ...(state.replyText ? { replyText: state.replyText } : {}),
      ...(state.finalResponseText ? { finalResponseText: state.finalResponseText } : {}),
      ...commonExtras,
      diagnostic: sanitizeCliDiagnostic({
        operation: 'cli_turn',
        provider: state.provider,
        cliVersion,
        role,
        cwd,
        exitCode,
        stage: 'abort',
        detail: cleanupConfirmed ? 'Cancelled and process tree terminated.' : 'Cancelled; cleanup unconfirmed.'
      })
    }
  }

  const trimmedErr = stderrText.trim()
  if (
    exitCode !== 0 &&
    /is not recognized as an internal or external command|command not found|ENOENT/i.test(trimmedErr)
  ) {
    return {
      ok: false,
      error: { code: 'not_signed_in', message: notFoundMessage },
      ...(state.replyText ? { replyText: state.replyText } : {}),
      ...(state.finalResponseText ? { finalResponseText: state.finalResponseText } : {}),
      ...commonExtras,
      diagnostic: sanitizeCliDiagnostic({
        operation: 'cli_turn',
        provider: state.provider,
        cliVersion,
        role,
        cwd,
        osErrorCode: 'ENOENT',
        exitCode,
        stage: 'startup',
        detail: trimmedErr
      })
    }
  }

  // Non-zero exit code MUST fail even if partial progress text streamed.
  if (state.errorMessage || exitCode !== 0) {
    const rawErr =
      (state.errorMessage ?? cleanCliStderr(trimmedErr)) ||
      `Exited with code ${exitCode ?? 'unknown'}`
    const safeErr = redactCliSecrets(rawErr)
    const isAuth =
      /\b(please run .*login|unauthorized|status 401|not logged in|not signed in|missing api key|os credential manager unavailable)\b/i.test(
        safeErr
      )
    const rate = parseRateLimitReset(safeErr)
    const code: CliTurnErrorCode = isAuth
      ? 'not_signed_in'
      : rate.isRateLimit
        ? 'rate_limit'
        : 'sdk_error'
    return {
      ok: false,
      error: {
        code,
        message: isAuth ? notSignedInPrefix : safeErr
      },
      ...(rate.isRateLimit && rate.resetAt ? { rateLimitResetAt: rate.resetAt } : {}),
      ...(state.replyText ? { replyText: state.replyText } : {}),
      ...(state.finalResponseText ? { finalResponseText: state.finalResponseText } : {}),
      ...commonExtras,
      diagnostic: sanitizeCliDiagnostic({
        operation: 'cli_turn',
        provider: state.provider,
        cliVersion,
        role,
        cwd,
        exitCode,
        stage: state.replyText ? 'tool_execution' : 'exit',
        detail: safeErr
      })
    }
  }

  return {
    ok: true,
    replyText: state.replyText,
    finalResponseText: state.provider === 'agy' ? state.agyTerminalText ?? '' : state.finalResponseText,
    ...(state.provider === 'agy' ? {
      diagnostic: sanitizeCliDiagnostic({
        operation: 'cli_turn',
        provider: 'agy',
        cliVersion,
        role,
        cwd,
        exitCode,
        stage: 'exit',
        detail: `Antigravity result ${state.agyResultStatus ?? 'missing'}, ${Buffer.byteLength(state.agyTerminalText ?? '')} final bytes, ${state.agyDeniedTools.size} denied and ${state.agyFailedTools.size} failed tools.`
      })
    } : {}),
    ...commonExtras
  }
}

export type GeminiAdapterRoute =
  | { ok: true; adapter: 'agy' | 'gemini'; binary: string }
  | { ok: false; error: CliTurnError }

export function resolveGeminiAdapterRoute(params: {
  resolvedAccount: Pick<ProviderAccountRecord, 'id' | 'label' | 'connectionMethod'> | null
  hasAgy: boolean
  agyBinary: string
  agyDecisionUseAgy: boolean
  modelId: string
  isAgyExclusive: boolean
}): GeminiAdapterRoute {
  const { resolvedAccount, hasAgy, agyBinary, agyDecisionUseAgy, modelId, isAgyExclusive } = params

  if (resolvedAccount) {
    if (resolvedAccount.connectionMethod === 'agy_keyring') {
      if (!hasAgy) {
        return {
          ok: false,
          error: {
            code: 'not_signed_in',
            message:
              'GEMINI_LOGIN: Google Antigravity CLI (agy) is not installed. Open the LOGINS screen in the sidebar to install and sign in.'
          }
        }
      }
      return { ok: true, adapter: 'agy', binary: agyBinary }
    }

    if (resolvedAccount.connectionMethod === 'gemini_oauth') {
      if (isAgyExclusive) {
        return {
          ok: false,
          error: {
            code: 'agent_unavailable',
            message: `Account "${resolvedAccount.label}" uses Google OAuth (@google/gemini-cli) and cannot run Antigravity-hosted model "${modelId}". Select an Antigravity Keyring account or a Gemini CLI model.`
          }
        }
      }
      return { ok: true, adapter: 'gemini', binary: 'gemini' }
    }

    // api_key account
    if (isAgyExclusive) {
      return {
        ok: false,
        error: {
          code: 'agent_unavailable',
          message: `Account "${resolvedAccount.label}" uses a Gemini API key and cannot run Antigravity-hosted model "${modelId}". Select an Antigravity Keyring account or a Gemini CLI model.`
        }
      }
    }
    return { ok: true, adapter: 'gemini', binary: 'gemini' }
  }

  // Legacy fallback when no explicit account registry record exists:
  if (hasAgy && (isAgyExclusive || agyDecisionUseAgy)) {
    return { ok: true, adapter: 'agy', binary: agyBinary }
  }
  return { ok: true, adapter: 'gemini', binary: 'gemini' }
}

export interface RunJsonlCliProcessOptions {
  provider: CliStreamProvider
  binary: string
  args: string[]
  env: NodeJS.ProcessEnv
  stdinText: string
  cwd: string
  role?: PermissionRole
  cliVersion?: string | null
  signal: AbortSignal
  abortKillTimeoutMs?: number
  notFoundMessage: string
  notSignedInPrefix: string
  callbacks?: CliStreamCallbacks
  onEvent?: (event: Record<string, unknown>, state: CliStreamState) => void
}

export async function runJsonlCliProcess(
  opts: RunJsonlCliProcessOptions
): Promise<TurnOutcome> {
  const state = createCliStreamState(opts.provider)
  const killTimeoutMs = opts.abortKillTimeoutMs ?? 4_000

  if (opts.signal.aborted) {
    return {
      ok: false,
      aborted: true,
      cleanupConfirmed: true,
      error: { code: 'aborted', message: 'Worker execution cancelled.' },
      diagnostic: sanitizeCliDiagnostic({
        operation: 'pre_spawn_abort_check',
        provider: opts.provider,
        cliVersion: opts.cliVersion,
        role: opts.role,
        cwd: opts.cwd,
        stage: 'pre_spawn',
        detail: 'Aborted before spawning child process.'
      })
    }
  }

  const resolved = await resolveWindowsExecutable(opts.binary, opts.env)
  if (!resolved) {
    return {
      ok: false,
      error: { code: 'not_signed_in', message: opts.notFoundMessage },
      diagnostic: sanitizeCliDiagnostic({
        operation: 'resolve_executable',
        provider: opts.provider,
        cliVersion: opts.cliVersion,
        role: opts.role,
        cwd: opts.cwd,
        osErrorCode: 'ENOENT',
        stage: 'pre_spawn',
        detail: `Binary "${opts.binary}" not found.`
      })
    }
  }

  if (opts.signal.aborted) {
    return {
      ok: false,
      aborted: true,
      cleanupConfirmed: true,
      error: { code: 'aborted', message: 'Worker execution cancelled.' },
      diagnostic: sanitizeCliDiagnostic({
        operation: 'post_resolve_abort_check',
        provider: opts.provider,
        cliVersion: opts.cliVersion,
        role: opts.role,
        cwd: opts.cwd,
        stage: 'pre_spawn',
        detail: 'Aborted after executable resolution before spawn.'
      })
    }
  }

  return new Promise<TurnOutcome>((resolvePromise) => {
    let stderrText = ''
    let settled = false
    let abortPromise: Promise<boolean> | null = null
    let rl: ReadlineInterface | null = null
    let rlClosedPromise: Promise<void> = Promise.resolve()

    const child = spawnSafeProcess(resolved, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const finish = (result: TurnOutcome): void => {
      if (settled) return
      settled = true
      opts.signal.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }

    const triggerAbort = (): Promise<boolean> => {
      if (!abortPromise) {
        rl?.close()
        abortPromise = terminateProcessTree(child, killTimeoutMs).then((term) => term.exited)
      }
      return abortPromise
    }

    const onAbort = (): void => {
      void triggerAbort().then((cleanupConfirmed) => {
        finish(
          finalizeCliTurnOutcome({
            state,
            exitCode: child.exitCode,
            stderrText,
            aborted: true,
            cleanupConfirmed,
            notFoundMessage: opts.notFoundMessage,
            notSignedInPrefix: opts.notSignedInPrefix,
            role: opts.role,
            cwd: opts.cwd,
            cliVersion: opts.cliVersion
          })
        )
      })
    }
    opts.signal.addEventListener('abort', onAbort, { once: true })

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before stdin finishes writing.
      })
      child.stdin.end(opts.stdinText, 'utf8')
    }

    if (child.stdout) {
      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl = reader
      rlClosedPromise = new Promise<void>((resRl) => {
        reader.once('close', () => resRl())
      })
      reader.on('line', (line) => {
        if (opts.signal.aborted) return
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) return
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const eventObj = parsed as Record<string, unknown>
            if (opts.onEvent) {
              opts.onEvent(eventObj, state)
            } else {
              processCliStreamEvent(eventObj, state, opts.callbacks ?? {})
            }
          }
        } catch {
          // Ignore non-JSON lines on stdout.
        }
      })
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8')
      })
    }

    child.on('error', (err: NodeJS.ErrnoException) => {
      rl?.close()
      if (opts.signal.aborted) {
        void triggerAbort().then((cleanupConfirmed) => {
          finish(
            finalizeCliTurnOutcome({
              state,
              exitCode: child.exitCode,
              stderrText,
              aborted: true,
              cleanupConfirmed,
              notFoundMessage: opts.notFoundMessage,
              notSignedInPrefix: opts.notSignedInPrefix,
              role: opts.role,
              cwd: opts.cwd,
              cliVersion: opts.cliVersion
            })
          )
        })
        return
      }
      if (err.code === 'ENOENT') {
        finish({
          ok: false,
          error: { code: 'not_signed_in', message: opts.notFoundMessage },
          ...(state.usage ? { usage: state.usage } : {}),
          diagnostic: sanitizeCliDiagnostic({
            operation: 'spawn_process',
            provider: opts.provider,
            cliVersion: opts.cliVersion,
            role: opts.role,
            cwd: opts.cwd,
            osErrorCode: err.code,
            stage: 'startup',
            detail: err.message
          })
        })
      } else {
        finish({
          ok: false,
          error: { code: 'sdk_error', message: redactCliSecrets(err.message) },
          ...(state.usage ? { usage: state.usage } : {}),
          diagnostic: sanitizeCliDiagnostic({
            operation: 'spawn_process',
            provider: opts.provider,
            cliVersion: opts.cliVersion,
            role: opts.role,
            cwd: opts.cwd,
            osErrorCode: err.code,
            stage: 'startup',
            detail: err.message
          })
        })
      }
    })

    child.on('close', (code) => {
      void (async () => {
        await rlClosedPromise
        if (opts.signal.aborted || abortPromise) {
          const cleanupConfirmed = await triggerAbort()
          finish(
            finalizeCliTurnOutcome({
              state,
              exitCode: code,
              stderrText,
              aborted: true,
              cleanupConfirmed,
              notFoundMessage: opts.notFoundMessage,
              notSignedInPrefix: opts.notSignedInPrefix,
              role: opts.role,
              cwd: opts.cwd,
              cliVersion: opts.cliVersion
            })
          )
          return
        }
        finish(
          finalizeCliTurnOutcome({
            state,
            exitCode: code,
            stderrText,
            aborted: false,
            notFoundMessage: opts.notFoundMessage,
            notSignedInPrefix: opts.notSignedInPrefix,
            role: opts.role,
            cwd: opts.cwd,
            cliVersion: opts.cliVersion
          })
        )
      })()
    })
  })
}
