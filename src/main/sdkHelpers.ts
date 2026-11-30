import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk'
import { serialQueue } from './jsonFile.ts'

const claudeConfigDirQueue = serialQueue()

export interface ClaudeChildEnvOptions {
  configDir?: string | null
  apiKey?: string | null
}

export function buildClaudeChildEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  options: ClaudeChildEnvOptions = {}
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv }
  delete env['ANTHROPIC_API_KEY']
  delete env['ANTHROPIC_AUTH_TOKEN']
  delete env['CLAUDE_CONFIG_DIR']

  if (options.configDir?.trim()) {
    env['CLAUDE_CONFIG_DIR'] = options.configDir.trim()
  }
  if (options.apiKey?.trim()) {
    env['ANTHROPIC_API_KEY'] = options.apiKey.trim()
  }

  env['CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'] = '1'
  env['CLAUDE_CODE_FORK_SUBAGENT'] = '0'
  env['CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH'] = '1'
  env['CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS'] = '3'
  return env
}

// SDK helpers like getSessionInfo/getSessionMessages/forkSession resolve transcripts via
// process.env.CLAUDE_CONFIG_DIR in the main process. Serialize temporary overrides so concurrent
// calls never read or fork from another account's config directory.
export function withClaudeConfigDir<T>(
  configDir: string | null | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!configDir?.trim()) return fn()
  const target = configDir.trim()
  return claudeConfigDirQueue(async () => {
    const prev = process.env['CLAUDE_CONFIG_DIR']
    process.env['CLAUDE_CONFIG_DIR'] = target
    try {
      return await fn()
    } finally {
      if (prev === undefined) {
        delete process.env['CLAUDE_CONFIG_DIR']
      } else {
        process.env['CLAUDE_CONFIG_DIR'] = prev
      }
    }
  })
}

export interface AgentPromptLike {
  id: string
  description?: string | null
  body?: string | null
  model?: string | null
  tools?: string[]
}

export function toSdkAgents(agents: AgentPromptLike[]): Record<string, AgentDefinition> {
  const result: Record<string, AgentDefinition> = {}
  for (const agent of agents) {
    const name = agent.id.trim()
    const prompt = agent.body?.trim()
    const description = agent.description?.trim()
    if (!name || !prompt || !description) continue
    result[name] = {
      description,
      prompt,
      ...(agent.tools && agent.tools.length > 0 ? { tools: agent.tools } : {})
    }
  }
  return result
}
