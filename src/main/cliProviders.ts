import { randomUUID } from 'crypto'
import type {
  AgentError,
  AgentEvent,
  AgentSummary,
  TaskAgent,
  TaskEndStatus
} from '../shared/ipc'
import type { TaskLoot, TaskXp } from '../shared/progression'
import { winningAgent } from '../shared/agentGate'
import { parseCall } from '../shared/callAgent'
import { isEffortLevel, providerOf, stripProvider, type ModelChoice } from '../shared/models'
import type { LiveActivityEvent } from '../shared/orchestration'
import { readAgent } from './agents'
import { defaultAccountRegistry } from './accountRegistry'
import { getChatSession, setChatSession, type CliProvider } from './chats'
import {
  buildAgyArgs,
  buildCodexArgs,
  buildGeminiArgs,
  type CliUsageStats,
  type PermissionRole
} from './cliArgs'
import {
  resolveGeminiAdapterRoute,
  runJsonlCliProcess,
  sanitizeCliDiagnostic,
  type CliStreamCallbacks,
  type CliToolReadRecord,
  type SanitizedCliDiagnostic,
  type TurnOutcome
} from './cliStreamParser'
import { providerChildEnv, resolveAgyBinary, shouldUseAgyForGemini } from './providerAuth'
import type { MessageTracker } from './runInput'
import { endTask, startTask, taskActivity } from './tasks'

export type { CliToolReadRecord, SanitizedCliDiagnostic, TurnOutcome }

export type CliRunContext = {
  requestId: string
  cwd: string
  // The chat this run is in. It holds the provider's own thread or session id.
  chatId: string
  accountId?: string | null
  role?: PermissionRole
  choice: ModelChoice
  abortController: AbortController
  agents: AgentSummary[]
  input: {
    close: () => void
    readonly closed: boolean
    readonly iterable: AsyncIterable<{ message: { content: unknown }; uuid?: string }>
  }
  messages: MessageTracker
  emit: (event: AgentEvent) => void
  onReplyText: (text: string) => void
  onUsage?: (usage: CliUsageStats) => void
  onActivity?: (event: LiveActivityEvent) => void
  onTaskEnded: (task: {
    taskId: string
    status: TaskEndStatus
    report: string
    agent: TaskAgent
    loot: TaskLoot | null
    xp: TaskXp | null
  }) => void
}

function lookOf(agents: AgentSummary[], name: string): TaskAgent {
  const file = winningAgent(agents, name)
  return file
    ? { name, scope: file.scope, filePath: file.filePath, icon: file.icon, role: file.role }
    : { name, scope: null, filePath: null, icon: null, role: null }
}

function makeStreamCallbacks(
  ctx: CliRunContext,
  taskId: string | null,
  onThreadOrSessionId: (id: string) => void
): CliStreamCallbacks {
  return {
    cwd: ctx.cwd,
    taskId,
    onThreadOrSessionId,
    onActivity: ctx.onActivity,
    onThought: (ms) => {
      if (!taskId) {
        ctx.emit({ requestId: ctx.requestId, type: 'thought', ms })
      }
    },
    onTextDelta: (text) => {
      if (!taskId) {
        ctx.emit({ requestId: ctx.requestId, type: 'text', text })
      }
    },
    onReplyText: (fullText) => {
      if (!taskId) {
        ctx.onReplyText(fullText)
      }
    },
    onToolStart: (ev) => {
      ctx.emit({
        requestId: ctx.requestId,
        type: 'tool_start',
        toolId: ev.toolId,
        name: ev.name,
        taskId
      })
      ctx.emit({
        requestId: ctx.requestId,
        type: 'tool_input',
        toolId: ev.toolId,
        input: ev.input,
        truncated: ev.truncated,
        taskId
      })
      if (taskId) {
        taskActivity(taskId, ev.toolId, ev.label, 'running')
      }
    },
    onToolEnd: (ev) => {
      if (ev.toolId) {
        ctx.emit({
          requestId: ctx.requestId,
          type: 'tool_end',
          toolId: ev.toolId,
          state: ev.state,
          taskId
        })
        if (taskId) taskActivity(taskId, ev.toolId, null, ev.state)
      }
    }
  }
}

async function buildPromptWithAgent(
  rawPrompt: string,
  agents: AgentSummary[]
): Promise<{
  finalPrompt: string
  calledAgent: TaskAgent | null
  agentModel: string | null
  description: string
}> {
  const parsed = parseCall(rawPrompt)
  if (!parsed) {
    return { finalPrompt: rawPrompt, calledAgent: null, agentModel: null, description: '' }
  }
  const agent = lookOf(agents, parsed.agentName)
  let systemInstructions = ''
  let agentModel: string | null = null
  if (agent.filePath) {
    const detail = await readAgent(agent.filePath).catch(() => null)
    if (detail && detail.ok) {
      if (detail.agent.body.trim() !== '') systemInstructions = detail.agent.body.trim()
      agentModel = detail.agent.model
    }
  }
  const finalPrompt = systemInstructions
    ? `You are acting as the "${agent.name}" agent.\n\nAgent instructions:\n${systemInstructions}\n\nUser request:\n${parsed.text}`
    : parsed.text
  const description = parsed.text.split(/\r?\n/)[0].slice(0, 80) || 'Agent task'
  return { finalPrompt, calledAgent: agent, agentModel, description }
}

export async function executeCliProvider(
  ctx: CliRunContext
): Promise<{ outcome: 'done' | AgentError }> {
  const baseProvider = providerOf(ctx.choice.model) as CliProvider
  const baseModelId = stripProvider(ctx.choice.model)
  const effort = isEffortLevel(ctx.choice.effort) ? ctx.choice.effort : 'auto'

  // The chat is on one provider for good, so it holds one thread or session id: Codex's or
  // Gemini's. A called agent never uses it.
  let chatSession = await getChatSession(ctx.cwd, ctx.chatId)

  for await (const userMsg of ctx.input.iterable) {
    if (ctx.abortController.signal.aborted) break

    if (userMsg.uuid) {
      if (ctx.messages.started(userMsg.uuid)) {
        ctx.emit({
          requestId: ctx.requestId,
          type: 'message_state',
          messageId: userMsg.uuid,
          state: 'received'
        })
      }
    }

    const rawText = typeof userMsg.message?.content === 'string' ? userMsg.message.content : ''
    const { finalPrompt, calledAgent, agentModel, description } = await buildPromptWithAgent(
      rawText,
      ctx.agents
    )

    // Party agents whose file picks codex:* or gemini:* override the turn's provider/model.
    const agentProvider = agentModel ? providerOf(agentModel) : 'claude'
    const turnProvider: CliProvider =
      agentProvider !== 'claude' ? (agentProvider as CliProvider) : baseProvider
    const turnModelId =
      agentProvider !== 'claude' && agentModel ? stripProvider(agentModel) : baseModelId

    let taskId: string | null = null
    if (calledAgent) {
      taskId = randomUUID()
      ctx.emit({
        requestId: ctx.requestId,
        type: 'task_start',
        taskId,
        agent: calledAgent,
        description
      })
      await startTask({
        id: taskId,
        projectPath: ctx.cwd,
        sessionId: null,
        chatId: ctx.chatId,
        agent: { name: calledAgent.name, scope: calledAgent.scope, filePath: calledAgent.filePath },
        description,
        prompt: finalPrompt
      })
    } else {
      ctx.emit({
        requestId: ctx.requestId,
        type: 'reply_start',
        model: turnModelId,
        level: effort
      })
    }

    const turnResult =
      turnProvider === 'codex'
        ? await runCodexTurn({
            ctx,
            accountId: ctx.accountId,
            role: ctx.role ?? 'interactive',
            modelId: turnModelId,
            effort,
            prompt: finalPrompt,
            taskId,
            // Only resume the chat's own thread when talking in the main chat.
            threadId: calledAgent ? null : chatSession,
            onThreadId: (id) => {
              if (!calledAgent) {
                chatSession = id
                void setChatSession(ctx.cwd, ctx.chatId, id)
              }
            }
          })
        : await runGeminiTurn({
            ctx,
            accountId: ctx.accountId,
            role: ctx.role ?? 'interactive',
            modelId: turnModelId,
            effort,
            prompt: finalPrompt,
            taskId,
            sessionId: calledAgent ? null : chatSession,
            onSessionId: (id) => {
              if (!calledAgent) {
                chatSession = id
                void setChatSession(ctx.cwd, ctx.chatId, id)
              }
            }
          })
    if (turnResult.usage) {
      ctx.onUsage?.(turnResult.usage)
    }

    if (!turnResult.ok && !calledAgent) {
      const msg = turnResult.error.message
      if (
        /session.*not found|thread.*not found|conversation.*not found|not found.*conversation|no conversation|unknown thread|invalid session/i.test(
          msg
        )
      ) {
        chatSession = null
        await setChatSession(ctx.cwd, ctx.chatId, null)
      }
    }

    if (taskId && calledAgent) {
      const status: TaskEndStatus =
        ctx.abortController.signal.aborted || (!turnResult.ok && turnResult.aborted)
          ? 'stopped'
          : turnResult.ok
            ? 'done'
            : 'error'
      const report = turnResult.ok ? turnResult.replyText : turnResult.error.message
      const truncated = report.length > 20_000
      const agentFile = calledAgent.filePath ? { filePath: calledAgent.filePath, tools: null } : null
      const { loot, xp } = await endTask(
        taskId,
        status,
        status === 'stopped' ? null : report,
        agentFile
      )
      ctx.emit({
        requestId: ctx.requestId,
        type: 'task_end',
        taskId,
        status,
        report: truncated ? report.slice(0, 20_000) : report,
        truncated,
        loot,
        xp
      })
      ctx.onTaskEnded({ taskId, status, report, agent: calledAgent, loot, xp })

      if (turnResult.ok && turnResult.replyText.trim() !== '') {
        ctx.emit({
          requestId: ctx.requestId,
          type: 'reply_start',
          model: turnModelId,
          level: effort
        })
        ctx.emit({ requestId: ctx.requestId, type: 'text', text: turnResult.replyText })
        ctx.onReplyText(turnResult.replyText)
      }
    }

    if (!turnResult.ok) {
      if (turnResult.error.code === 'rate_limit' && ctx.accountId) {
        const resetAt = turnResult.rateLimitResetAt ?? Date.now() + 60_000
        void defaultAccountRegistry()
          .then((registry) =>
            registry.updateAccount(ctx.accountId!, {
              rateLimit: { resetAt, message: turnResult.error.message.slice(0, 200) }
            })
          )
          .catch(() => {})
      }
      const outcomeError: AgentError =
        turnResult.error.code === 'aborted'
          ? { code: 'sdk_error', message: turnResult.error.message }
          : { code: turnResult.error.code, message: turnResult.error.message }
      return { outcome: outcomeError }
    }

    if (userMsg.uuid) {
      for (const late of ctx.messages.answered([userMsg.uuid])) {
        ctx.emit({
          requestId: ctx.requestId,
          type: 'message_state',
          messageId: late,
          state: 'received'
        })
      }
    }

    // Close the queue once all currently queued messages have been processed.
    if (ctx.messages.waiting === 0) {
      ctx.input.close()
      break
    }
  }

  return { outcome: 'done' }
}

export async function runCodexTurn(opts: {
  ctx: CliRunContext
  accountId?: string | null
  role?: PermissionRole
  ephemeral?: boolean
  outputSchemaPath?: string | null
  modelId: string
  effort: string
  prompt: string
  taskId: string | null
  threadId: string | null
  onThreadId: (id: string) => void
}): Promise<TurnOutcome> {
  const { ctx, accountId, role, ephemeral, outputSchemaPath, modelId, effort, prompt, taskId, threadId, onThreadId } = opts
  const effectiveRole: PermissionRole = role ?? 'interactive'
  const args = buildCodexArgs({
    modelId,
    effort,
    threadId,
    cwd: ctx.cwd,
    role: effectiveRole,
    ephemeral,
    outputSchemaPath
  })

  const env = await providerChildEnv('codex', accountId)
  return runJsonlCliProcess({
    provider: 'codex',
    binary: 'codex',
    args,
    env,
    stdinText: prompt,
    cwd: ctx.cwd,
    role: effectiveRole,
    signal: ctx.abortController.signal,
    notFoundMessage:
      'CODEX_LOGIN: OpenAI Codex CLI is not installed. Open the LOGINS screen in the sidebar to install and sign in to Codex.',
    notSignedInPrefix:
      'CODEX_LOGIN: Not signed in to Codex. Open the LOGINS screen in the sidebar to sign in.',
    callbacks: makeStreamCallbacks(ctx, taskId, onThreadId)
  })
}

function isAgyExclusiveModel(modelId: string): boolean {
  const clean = stripProvider(modelId).trim()
  return /^(?:gemini-(?:4|3\.8)-|gemini-pro-orchestrator|claude-|gpt-oss-)/i.test(clean)
}

export async function runGeminiTurn(opts: {
  ctx: CliRunContext
  accountId?: string | null
  role?: PermissionRole
  jsonSchema?: string | null
  modelId: string
  effort: string
  prompt: string
  taskId: string | null
  sessionId: string | null
  onSessionId: (id: string) => void
}): Promise<TurnOutcome> {
  const { ctx, accountId, role, jsonSchema, modelId, effort, prompt, taskId, sessionId, onSessionId } = opts
  const effectiveRole: PermissionRole = role ?? 'interactive'
  const registry = await defaultAccountRegistry().catch(() => null)
  const resolvedAccount =
    registry && accountId ? await registry.getAccount(accountId) : null
  const [agyDecision, detectedAgy] = await Promise.all([
    shouldUseAgyForGemini(),
    resolveAgyBinary()
  ])
  const agyBinary = detectedAgy ?? agyDecision.agyBinary
  const hasAgy = detectedAgy !== null

  const route = resolveGeminiAdapterRoute({
    resolvedAccount,
    hasAgy,
    agyBinary,
    agyDecisionUseAgy: agyDecision.useAgy,
    modelId,
    isAgyExclusive: isAgyExclusiveModel(modelId)
  })
  if (!route.ok) {
    return {
      ok: false,
      error: route.error,
      diagnostic: sanitizeCliDiagnostic({
        operation: 'resolve_gemini_adapter',
        provider: 'gemini',
        role: effectiveRole,
        cwd: ctx.cwd,
        stage: 'pre_spawn',
        detail: route.error.message
      })
    }
  }

  const env = await providerChildEnv('gemini', accountId)

  if (route.adapter === 'agy') {
    let args: string[]
    try {
      args = buildAgyArgs({
        modelId,
        effort,
        sessionId,
        prompt,
        role: effectiveRole,
        jsonSchema
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid prompt for Agy CLI.'
      return {
        ok: false,
        error: { code: 'invalid_prompt', message: msg },
        diagnostic: sanitizeCliDiagnostic({
          operation: 'build_agy_args',
          provider: 'agy',
          role: effectiveRole,
          cwd: ctx.cwd,
          stage: 'pre_spawn',
          detail: msg
        })
      }
    }

    return runJsonlCliProcess({
      provider: 'agy',
      binary: route.binary,
      args,
      env,
      stdinText: '',
      cwd: ctx.cwd,
      role: effectiveRole,
      signal: ctx.abortController.signal,
      notFoundMessage:
        'GEMINI_LOGIN: Google Antigravity CLI (agy) is not installed. Open the LOGINS screen in the sidebar to install and sign in.',
      notSignedInPrefix:
        'GEMINI_LOGIN: Not signed in to Google Gemini. Open the LOGINS screen in the sidebar to sign in.',
      callbacks: makeStreamCallbacks(ctx, taskId, onSessionId)
    })
  }

  const args = buildGeminiArgs({
    modelId,
    sessionId,
    role: effectiveRole
  })

  const geminiOutcome = await runJsonlCliProcess({
    provider: 'gemini',
    binary: route.binary,
    args,
    env,
    stdinText: prompt,
    cwd: ctx.cwd,
    role: effectiveRole,
    signal: ctx.abortController.signal,
    notFoundMessage:
      'GEMINI_LOGIN: Google Gemini CLI is not installed. Open the LOGINS screen in the sidebar to install and sign in to Gemini.',
    notSignedInPrefix:
      'GEMINI_LOGIN: Not signed in to Gemini. Open the LOGINS screen in the sidebar to sign in.',
    callbacks: makeStreamCallbacks(ctx, taskId, onSessionId)
  })

  // Never silently switch a gemini_oauth (or api_key) account to agy_keyring.
  if (
    !geminiOutcome.ok &&
    /no longer supported for gemini code assist|migrate to antigravity/i.test(
      geminiOutcome.error.message
    )
  ) {
    return {
      ...geminiOutcome,
      error: {
        code: geminiOutcome.error.code,
        message:
          'This Google OAuth account is not supported on standalone @google/gemini-cli ("migrate to Antigravity"). Add or select an Antigravity Keyring account or a Gemini API key in LOGINS instead of silently switching accounts.'
      }
    }
  }
  return geminiOutcome
}
