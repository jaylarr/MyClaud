export type PermissionRole =
  | 'research_readonly'
  | 'workspace_edit'
  | 'workspace_edit_and_shell'
  | 'interactive'

export const WINDOWS_CODEX_SANDBOX = 'mxc'

export interface CliUsageStats {
  inputTokens?: number
  cachedInputTokens?: number
  reportedInputTokens?: number
  cacheReadTokens?: number
  outputTokens?: number
  totalTokens?: number
}

export interface CodexArgsOptions {
  modelId?: string | null
  effort?: string | null
  threadId?: string | null
  cwd?: string | null
  role: PermissionRole
  ephemeral?: boolean
  outputSchemaPath?: string | null
  platform?: NodeJS.Platform
}

export interface GeminiArgsOptions {
  modelId?: string | null
  sessionId?: string | null
  role: PermissionRole
}

// Windows CreateProcessW enforces a 32,767 UTF-16 character limit on the full command line.
// Agy CLI (`agy -p <prompt>`) requires an inline `-p` string (it has no `--prompt-file` flag,
// and `--input-format stream-json` stays open waiting for NDJSON lines), so guard before spawn.
export const WINDOWS_AGY_MAX_ARGV_CHARS = 28_000

export interface AgyArgsOptions {
  modelId?: string | null
  effort?: string | null
  sessionId?: string | null
  prompt: string
  role: PermissionRole
  jsonSchema?: string | null
  platform?: NodeJS.Platform
  maxWindowsArgvChars?: number
}

function explicitModel(modelId?: string | null): string | null {
  const trimmed = modelId?.trim() ?? ''
  if (!trimmed || trimmed === 'auto' || trimmed === 'default') return null
  return trimmed
}

function estimateWindowsCommandLineChars(args: readonly string[]): number {
  let total = 'agy.exe'.length
  for (const arg of args) {
    // Account for separating space and potential surrounding quotes/escapes.
    total += arg.length + 3
  }
  return total
}

export function buildCodexArgs(opts: CodexArgsOptions): string[] {
  const args: string[] = ['exec']
  const cwd = opts.cwd?.trim() ?? ''
  if (cwd) {
    // `-C` is a `codex exec` option and must precede subcommands like `resume`.
    args.push('-C', cwd)
  }
  if (opts.threadId) {
    args.push('resume', opts.threadId)
  } else if (opts.ephemeral) {
    args.push('--ephemeral')
  }
  args.push('--json', '--skip-git-repo-check', '-c', 'cli_auth_credentials_store=file')

  const platform = opts.platform ?? process.platform
  if (opts.role === 'research_readonly') {
    if (platform === 'win32') args.push('-c', `windows.sandbox=${WINDOWS_CODEX_SANDBOX}`)
    args.push('-s', 'read-only')
  } else if (opts.role === 'workspace_edit') {
    if (platform === 'win32') args.push('-c', `windows.sandbox=${WINDOWS_CODEX_SANDBOX}`)
    args.push('-s', 'workspace-write')
  } else {
    args.push('--dangerously-bypass-approvals-and-sandbox')
  }

  const model = explicitModel(opts.modelId)
  if (model) args.push('-m', model)
  if (opts.effort && opts.effort !== 'auto') {
    args.push('-c', `model_reasoning_effort=${opts.effort}`)
  }
  if (opts.outputSchemaPath && !opts.threadId) {
    args.push('--output-schema', opts.outputSchemaPath)
  }
  args.push('-')
  return args
}

export function buildGeminiArgs(opts: GeminiArgsOptions): string[] {
  const args: string[] = ['--output-format', 'stream-json']
  if (opts.role === 'research_readonly') {
    args.push('--approval-mode', 'plan')
  } else if (opts.role === 'workspace_edit') {
    args.push('--approval-mode', 'auto_edit')
  } else {
    args.push('--approval-mode', 'yolo')
  }

  const model = explicitModel(opts.modelId)
  if (model) args.push('-m', model)
  if (opts.sessionId) args.push('--resume', opts.sessionId)
  return args
}

export function buildAgyArgs(opts: AgyArgsOptions): string[] {
  const args: string[] = ['--output-format', 'stream-json']
  if (opts.role === 'research_readonly') {
    args.push('--mode', 'plan', '--sandbox')
  } else if (opts.role === 'workspace_edit') {
    args.push('--sandbox')
  } else {
    args.push('--dangerously-skip-permissions')
  }

  const model = explicitModel(opts.modelId)
  if (model) args.push('--model', model)
  if (opts.effort && opts.effort !== 'auto') args.push('--effort', opts.effort)
  if (opts.sessionId) args.push('--conversation', opts.sessionId)
  if (opts.jsonSchema) args.push('--json-schema', opts.jsonSchema)
  args.push('-p', opts.prompt)

  const platform = opts.platform ?? process.platform
  const limit = opts.maxWindowsArgvChars ?? WINDOWS_AGY_MAX_ARGV_CHARS
  if (platform === 'win32') {
    const estimated = estimateWindowsCommandLineChars(args)
    if (estimated > limit) {
      throw new Error(
        `Agy CLI prompt exceeds Windows command-line limit (${estimated} > ${limit} chars) because agy requires inline -p without a prompt-file flag. Shorten the prompt or use Codex/Gemini CLI (stdin).`
      )
    }
  }
  return args
}

export function extractCliUsage(event: Record<string, unknown>, route?: 'agy'): CliUsageStats | null {
  const usage =
    event['usage'] && typeof event['usage'] === 'object' && !Array.isArray(event['usage'])
      ? (event['usage'] as Record<string, unknown>)
      : event['stats'] && typeof event['stats'] === 'object' && !Array.isArray(event['stats'])
        ? (event['stats'] as Record<string, unknown>)
        : null
  if (!usage) return null

  const num = (k: string): number | undefined =>
    typeof usage[k] === 'number' && Number.isFinite(usage[k]) && (usage[k] as number) >= 0
      ? (usage[k] as number)
      : undefined

  const inputTokens = num('input_tokens') ?? num('inputTokens')
  const cachedInputTokens =
    num('cached_input_tokens') ?? num('cache_read_tokens') ?? num('cachedTokens')
  const outputTokens = num('output_tokens') ?? num('outputTokens')
  if (route === 'agy') {
    const totalTokens = num('total_tokens') ?? num('totalTokens')
    if ([inputTokens, cachedInputTokens, outputTokens, totalTokens].every((value) => value === undefined)) return null
    return {
      ...(inputTokens !== undefined ? { reportedInputTokens: inputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cacheReadTokens: cachedInputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {})
    }
  }
  const totalTokens =
    num('total_tokens') ??
    (inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined)

  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return null
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {})
  }
}
