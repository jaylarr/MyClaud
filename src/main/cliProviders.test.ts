import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanCliStderr,
  createCliStreamState,
  finalizeCliTurnOutcome,
  processCliStreamEvent,
  redactCliSecrets,
  resolveGeminiAdapterRoute,
  runJsonlCliProcess,
  sanitizeCliDiagnostic
} from './cliStreamParser.ts'

test('Codex stream separates pre-tool progress from finalResponseText, fixes toolId mismatch, and captures toolReads', () => {
  const state = createCliStreamState('codex')
  const starts: string[] = []
  const ends: Array<{ toolId: string; state: 'done' | 'failed' }> = []
  const thoughts: number[] = []

  const cb = {
    cwd: 'C:\\workspace\\proj',
    onThought: (ms: number) => thoughts.push(ms),
    onToolStart: (ev: { toolId: string }) => starts.push(ev.toolId),
    onToolEnd: (ev: { toolId: string; state: 'done' | 'failed' }) => ends.push(ev)
  }

  processCliStreamEvent({ type: 'item.started', item: { type: 'reasoning', text: 'Checking' } }, state, cb)
  processCliStreamEvent({ type: 'item.completed', item: { type: 'reasoning', text: 'Done' } }, state, cb)
  assert.equal(thoughts.length, 1)

  // Pre-tool progress message
  processCliStreamEvent(
    { type: 'item.completed', item: { type: 'agent_message', text: 'Let me inspect the file first.' } },
    state,
    cb
  )

  // Tool without explicit id on either started or completed -> must correlate cleanly
  processCliStreamEvent(
    {
      type: 'item.started',
      item: {
        type: 'mcp_tool_call',
        tool_name: 'read_file',
        arguments: { file_path: 'src/math.ts' }
      }
    },
    state,
    cb
  )
  assert.equal(state.finalResponseText, '')
  processCliStreamEvent(
    {
      type: 'item.completed',
      item: { type: 'mcp_tool_call', exit_code: 0 }
    },
    state,
    cb
  )

  // Shell read command via command_execution
  processCliStreamEvent(
    {
      type: 'item.started',
      item: {
        id: 'cmd-2',
        type: 'command_execution',
        command: 'Get-Content src/format.ts'
      }
    },
    state,
    cb
  )
  processCliStreamEvent(
    {
      type: 'item.completed',
      item: { id: 'cmd-2', type: 'command_execution', exit_code: 0 }
    },
    state,
    cb
  )

  processCliStreamEvent(
    {
      type: 'item.completed',
      item: { type: 'agent_message', text: '```json\n{"status":"completed","summary":"ok"}\n```' }
    },
    state,
    cb
  )
  processCliStreamEvent(
    {
      type: 'turn.completed',
      usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 25 }
    },
    state,
    cb
  )

  assert.equal(starts.length, 2)
  assert.equal(ends.length, 2)
  assert.equal(ends[0]!.toolId, starts[0])
  assert.equal(ends[1]!.toolId, 'cmd-2')
  assert.match(state.replyText, /Let me inspect the file first/)
  assert.equal(state.finalResponseText, '```json\n{"status":"completed","summary":"ok"}\n```')
  assert.deepEqual(state.toolReads, [
    { tool: 'Read', paths: ['src/math.ts'], ok: true },
    { tool: 'Read', paths: ['src/format.ts'], ok: true }
  ])
  assert.deepEqual(state.usage, {
    inputTokens: 100,
    cachedInputTokens: 40,
    outputTokens: 25,
    totalTokens: 125
  })
})

test('Agy stream aggregates step_update usage across steps and prefers result.response for finalResponseText', () => {
  const state = createCliStreamState('agy')

  processCliStreamEvent(
    {
      event: 'init',
      conversation_id: 'conv-1',
      init: { model: 'gemini-4-neon' }
    },
    state
  )

  processCliStreamEvent(
    {
      event: 'step_update',
      step_update: {
        step_index: 0,
        step_type: 'agent_response',
        state: 'ACTIVE',
        text_delta: 'Working on it... ',
        usage: { input_tokens: 50, output_tokens: 10 }
      }
    },
    state
  )

  processCliStreamEvent(
    {
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'grep_search',
        tool_info: { parameters: { SearchPath: 'src/currency.ts', Query: 'format' } },
        usage: { input_tokens: 80, output_tokens: 20 }
      }
    },
    state
  )
  processCliStreamEvent(
    {
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'tool',
        state: 'DONE',
        tool_name: 'grep_search',
        usage: { input_tokens: 80, output_tokens: 25 }
      }
    },
    state
  )

  // Before result arrives, usage aggregates step 0 + step 1 (updating step 1 in place, not overwriting step 0)
  assert.deepEqual(state.usage, {
    reportedInputTokens: 130,
    outputTokens: 35
  })

  processCliStreamEvent(
    {
      event: 'step_update',
      step_update: {
        step_index: 2,
        step_type: 'agent_response',
        state: 'ACTIVE',
        text_delta: 'partial delta '
      }
    },
    state
  )

  processCliStreamEvent(
    {
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'Canonical final response from result',
        usage: { input_tokens: 5_068, cached_input_tokens: 32_406, output_tokens: 0 }
      }
    },
    state
  )

  assert.equal(state.resolvedModel, 'gemini-4-neon')
  assert.equal(state.finalResponseText, 'Canonical final response from result')
  assert.match(state.replyText, /Working on it/)
  assert.deepEqual(state.toolReads, [{ tool: 'Grep', paths: ['src/currency.ts'], ok: true }])
  assert.deepEqual(state.usage, {
    reportedInputTokens: 5_068,
    cacheReadTokens: 32_406,
    outputTokens: 0
  })
})

test('Antigravity empty success keeps progress out of the canonical final result', () => {
  const state = createCliStreamState('agy')
  processCliStreamEvent({
    event: 'step_update',
    step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: '{"status":"completed"}' }
  }, state)
  processCliStreamEvent({
    event: 'step_update',
    step_update: { step_type: 'tool', step_index: 2, state: 'DENIED' }
  }, state)
  processCliStreamEvent({
    event: 'result',
    result: { status: 'SUCCESS', response: '', usage: { output_tokens: 0 } }
  }, state)
  const outcome = finalizeCliTurnOutcome({
    state, exitCode: 0, stderrText: '', aborted: false, notFoundMessage: '', notSignedInPrefix: ''
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.finalResponseText, '')
  assert.equal(outcome.usage?.outputTokens, 0)
  assert.match(outcome.diagnostic?.detail ?? '', /SUCCESS, 0 final bytes, 1 denied/)
})

test('Gemini stream isolates post-tool finalResponseText and records failed vs ok toolReads', () => {
  const state = createCliStreamState('gemini')

  processCliStreamEvent(
    { type: 'message', role: 'assistant', content: 'Pre-tool thought', delta: false },
    state
  )
  processCliStreamEvent(
    {
      type: 'tool_use',
      id: 't1',
      name: 'read_file',
      input: { path: 'src/a.ts' }
    },
    state
  )
  assert.equal(state.finalResponseText, '')
  processCliStreamEvent({ type: 'tool_result', tool_use_id: 't1', is_error: false }, state)

  processCliStreamEvent(
    {
      type: 'tool_use',
      id: 't2',
      name: 'read_file',
      input: { path: 'src/missing.ts' }
    },
    state
  )
  processCliStreamEvent({ type: 'tool_result', tool_use_id: 't2', is_error: true }, state)

  processCliStreamEvent(
    { type: 'message', role: 'assistant', content: 'Final ', delta: true },
    state
  )
  processCliStreamEvent(
    { type: 'message', role: 'assistant', content: 'Final answer', delta: false },
    state
  )

  assert.equal(state.finalResponseText, 'Final answer')
  assert.match(state.replyText, /Pre-tool thought/)
  assert.match(state.replyText, /Final answer/)
  assert.deepEqual(state.toolReads, [
    { tool: 'Read', paths: ['src/a.ts'], ok: true },
    { tool: 'Read', paths: ['src/missing.ts'], ok: false }
  ])
})

test('resolveGeminiAdapterRoute never silently substitutes agy_keyring for gemini_oauth or api_key', () => {
  const oauthBlocked = resolveGeminiAdapterRoute({
    resolvedAccount: { id: 'acc-1', label: 'Google OAuth', connectionMethod: 'gemini_oauth' },
    hasAgy: true,
    agyBinary: 'agy',
    agyDecisionUseAgy: true,
    modelId: 'gemini-4-neon',
    isAgyExclusive: true
  })
  assert.equal(oauthBlocked.ok, false)
  if (!oauthBlocked.ok) {
    assert.match(oauthBlocked.error.message, /Google OAuth/)
  }

  const oauthGemini = resolveGeminiAdapterRoute({
    resolvedAccount: { id: 'acc-1', label: 'Google OAuth', connectionMethod: 'gemini_oauth' },
    hasAgy: true,
    agyBinary: 'agy',
    agyDecisionUseAgy: true,
    modelId: 'gemini-2.5-pro',
    isAgyExclusive: false
  })
  assert.deepEqual(oauthGemini, { ok: true, adapter: 'gemini', binary: 'gemini' })

  const apiKeyBlocked = resolveGeminiAdapterRoute({
    resolvedAccount: { id: 'acc-2', label: 'API Key', connectionMethod: 'api_key' },
    hasAgy: true,
    agyBinary: 'agy',
    agyDecisionUseAgy: true,
    modelId: 'claude-sonnet-4-5',
    isAgyExclusive: true
  })
  assert.equal(apiKeyBlocked.ok, false)

  const agyMissing = resolveGeminiAdapterRoute({
    resolvedAccount: { id: 'acc-3', label: 'Agy', connectionMethod: 'agy_keyring' },
    hasAgy: false,
    agyBinary: 'gemini',
    agyDecisionUseAgy: false,
    modelId: 'gemini-4-neon',
    isAgyExclusive: true
  })
  assert.equal(agyMissing.ok, false)
})

test('redactCliSecrets and sanitizeCliDiagnostic strip keys and user home paths', () => {
  const raw =
    'Error sk-ant-secret12345678 AIzaSyABCDEFGHIJKLMNO api_key=my_secret_value in C:\\Users\\alice\\project\\file.ts'
  const redacted = redactCliSecrets(raw)
  assert.equal(redacted.includes('secret12345678'), false)
  assert.equal(redacted.includes('AIzaSyABCDEFGHIJKLMNO'), false)
  assert.equal(redacted.includes('my_secret_value'), false)
  assert.equal(redacted.includes('alice'), false)

  const diag = sanitizeCliDiagnostic({
    operation: 'write_probe',
    provider: 'codex',
    role: 'workspace_edit',
    cwd: 'C:\\temp\\sandbox',
    osErrorCode: 'EACCES',
    exitCode: 1,
    stage: 'tool_execution',
    detail: raw
  })
  assert.equal(diag.pathCategory, 'system_temp')
  assert.equal(diag.detail?.includes('alice'), false)
  assert.equal(diag.detail?.includes('my_secret_value'), false)
  assert.match(cleanCliStderr('IneligibleTierError'), /Antigravity Keyring/)
})

test('finalizeCliTurnOutcome fails on non-zero exit even when partial progress text streamed', () => {
  const state = createCliStreamState('codex')
  state.replyText = 'Partial progress before crash'
  state.usage = { inputTokens: 120, outputTokens: 15, totalTokens: 135 }

  const out = finalizeCliTurnOutcome({
    state,
    exitCode: 1,
    stderrText: 'permission denied',
    aborted: false,
    notFoundMessage: 'missing',
    notSignedInPrefix: 'not signed in',
    role: 'workspace_edit',
    cwd: 'C:\\temp\\proj'
  })
  assert.equal(out.ok, false)
  if (!out.ok) {
    assert.equal(out.replyText, 'Partial progress before crash')
    assert.deepEqual(out.usage, { inputTokens: 120, outputTokens: 15, totalTokens: 135 })
    assert.equal(out.diagnostic?.exitCode, 1)
  }
})

test('runJsonlCliProcess handles pre-spawn abort, mid-run abort cleanup, and non-zero exit without DEP0190', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya-cliprov-'))
  const warnings: Error[] = []
  const onWarning = (w: Error): void => {
    warnings.push(w)
  }
  process.on('warning', onWarning)

  try {
    // 1. Pre-spawn abort never spawns
    const preAc = new AbortController()
    preAc.abort()
    const preRes = await runJsonlCliProcess({
      provider: 'codex',
      binary: process.execPath,
      args: ['-e', 'process.exit(0)'],
      env: process.env,
      stdinText: '',
      cwd: dir,
      role: 'research_readonly',
      signal: preAc.signal,
      notFoundMessage: 'missing',
      notSignedInPrefix: 'auth'
    })
    assert.equal(preRes.ok, false)
    if (!preRes.ok) {
      assert.equal(preRes.aborted, true)
      assert.equal(preRes.cleanupConfirmed, true)
      assert.equal(preRes.error.code, 'aborted')
    }

    // 2. Mid-run abort terminates child process tree and preserves streamed usage
    const midAc = new AbortController()
    let sawUsage = false
    const midScript = join(dir, 'slow-agy.mjs')
    await writeFile(
      midScript,
      [
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 0, step_type: "agent_response", state: "ACTIVE", text_delta: "partial", usage: { input_tokens: 40, output_tokens: 5 } } }));',
        'setInterval(() => {}, 1000);'
      ].join('\n'),
      'utf8'
    )
    const midRes = await runJsonlCliProcess({
      provider: 'agy',
      binary: process.execPath,
      args: [midScript],
      env: process.env,
      stdinText: '',
      cwd: dir,
      role: 'workspace_edit',
      signal: midAc.signal,
      notFoundMessage: 'missing',
      notSignedInPrefix: 'auth',
      callbacks: {
        onTextDelta: () => {
          sawUsage = true
          midAc.abort()
        }
      }
    })
    assert.equal(sawUsage, true)
    assert.equal(midRes.ok, false)
    if (!midRes.ok) {
      assert.equal(midRes.aborted, true)
      assert.equal(midRes.cleanupConfirmed, true)
      assert.equal(midRes.error.code, 'aborted')
      assert.deepEqual(midRes.usage, { reportedInputTokens: 40, outputTokens: 5 })
    }

    // 3. Non-zero exit with partial output fails cleanly
    const failScript = join(dir, 'fail-codex.mjs')
    await writeFile(
      failScript,
      [
        'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Started..." } }));',
        'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }));',
        'console.error("EACCES write failed");',
        'process.exit(2);'
      ].join('\n'),
      'utf8'
    )
    const failRes = await runJsonlCliProcess({
      provider: 'codex',
      binary: process.execPath,
      args: [failScript],
      env: process.env,
      stdinText: '',
      cwd: dir,
      role: 'workspace_edit',
      signal: new AbortController().signal,
      notFoundMessage: 'missing',
      notSignedInPrefix: 'auth'
    })
    assert.equal(failRes.ok, false)
    if (!failRes.ok) {
      assert.equal(failRes.aborted, undefined)
      assert.equal(failRes.replyText, 'Started...')
      assert.deepEqual(failRes.usage, { inputTokens: 10, outputTokens: 2, totalTokens: 12 })
      assert.equal(failRes.diagnostic?.exitCode, 2)
    }

    const dep0190 = warnings.filter((w) =>
      String((w as { code?: unknown }).code ?? w.message).includes('DEP0190')
    )
    assert.equal(dep0190.length, 0)
  } finally {
    process.removeListener('warning', onWarning)
    await rm(dir, { recursive: true, force: true })
  }
})
