import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WINDOWS_AGY_MAX_ARGV_CHARS,
  buildAgyArgs,
  buildCodexArgs,
  buildGeminiArgs,
  extractCliUsage
} from './cliArgs.ts'

test('buildCodexArgs scopes permissions by role and preserves gpt-5.3-codex model', () => {
  const ro = buildCodexArgs({
    modelId: 'gpt-5.3-codex',
    effort: 'medium',
    role: 'research_readonly',
    ephemeral: true,
    outputSchemaPath: '/tmp/schema.json',
    platform: 'win32'
  })
  assert.equal(ro.includes('-s'), true)
  assert.equal(ro.includes('read-only'), true)
  assert.equal(ro.includes('windows.sandbox=unelevated'), true)
  assert.equal(ro.includes('--dangerously-bypass-approvals-and-sandbox'), false)
  assert.equal(ro.includes('gpt-5.3-codex'), true)
  assert.equal(ro.includes('--ephemeral'), true)
  assert.equal(ro.includes('--output-schema'), true)
  assert.equal(ro.includes('cli_auth_credentials_store=file'), true)

  const roLinux = buildCodexArgs({ role: 'research_readonly', platform: 'linux' })
  assert.equal(roLinux.includes('windows.sandbox=unelevated'), false)

  const edit = buildCodexArgs({ role: 'workspace_edit', modelId: 'auto', platform: 'win32' })
  assert.equal(edit.includes('workspace-write'), true)
  assert.equal(edit.includes('windows.sandbox=unelevated'), true)
  assert.equal(edit.includes('-m'), false)

  const full = buildCodexArgs({ role: 'interactive', threadId: 'th-1' })
  assert.equal(full.includes('--dangerously-bypass-approvals-and-sandbox'), true)
  assert.equal(full.includes('resume'), true)
  assert.equal(full.includes('--ephemeral'), false)
})

test('buildGeminiArgs and buildAgyArgs scope modes and preserve exact model names', () => {
  const gemRo = buildGeminiArgs({ role: 'research_readonly', modelId: 'gemini-2.5-pro' })
  assert.deepEqual(gemRo.slice(0, 4), ['--output-format', 'stream-json', '--approval-mode', 'plan'])
  assert.equal(gemRo.includes('gemini-2.5-pro'), true)
  assert.equal(gemRo.includes('--yolo'), false)

  const agyEdit = buildAgyArgs({
    role: 'workspace_edit',
    modelId: 'gemini-2.5-flash',
    prompt: 'Inspect'
  })
  assert.equal(agyEdit.includes('--sandbox'), true)
  assert.equal(agyEdit.includes('--dangerously-skip-permissions'), false)
  assert.equal(agyEdit.includes('gemini-2.5-flash'), true)
  assert.equal(agyEdit.includes('gemini-3.8-flash-high'), false)
})

test('extractCliUsage reads Codex turn.completed usage and Gemini stats', () => {
  const codex = extractCliUsage({
    type: 'turn.completed',
    usage: { input_tokens: 1200, cached_input_tokens: 300, output_tokens: 450 }
  })
  assert.deepEqual(codex, {
    inputTokens: 1200,
    cachedInputTokens: 300,
    outputTokens: 450,
    totalTokens: 1650
  })

  const gemini = extractCliUsage({
    type: 'result',
    stats: { input_tokens: 800, output_tokens: 120, total_tokens: 920 }
  })
  assert.deepEqual(gemini, {
    inputTokens: 800,
    outputTokens: 120,
    totalTokens: 920
  })
})

test('buildCodexArgs forwards -C <cwd> before resume and preserves sandbox flags', () => {
  const fresh = buildCodexArgs({
    role: 'workspace_edit',
    cwd: 'C:\\temp\\my-proj',
    ephemeral: true,
    platform: 'win32'
  })
  assert.deepEqual(fresh.slice(0, 4), ['exec', '-C', 'C:\\temp\\my-proj', '--ephemeral'])
  assert.equal(fresh.includes('windows.sandbox=unelevated'), true)
  assert.equal(fresh.includes('workspace-write'), true)
  assert.equal(fresh.includes('--dangerously-bypass-approvals-and-sandbox'), false)

  const resumed = buildCodexArgs({
    role: 'interactive',
    cwd: '  C:\\Users\\user\\repo  ',
    threadId: 'th-42',
    platform: 'win32'
  })
  assert.deepEqual(resumed.slice(0, 5), ['exec', '-C', 'C:\\Users\\user\\repo', 'resume', 'th-42'])

  const blankCwd = buildCodexArgs({ role: 'research_readonly', cwd: '   ', platform: 'win32' })
  assert.equal(blankCwd.includes('-C'), false)
})

test('buildAgyArgs rejects oversized Windows prompts while allowing them on POSIX', () => {
  const hugePrompt = 'x'.repeat(WINDOWS_AGY_MAX_ARGV_CHARS + 500)
  assert.throws(
    () =>
      buildAgyArgs({
        role: 'research_readonly',
        prompt: hugePrompt,
        platform: 'win32'
      }),
    /Windows command-line limit/
  )

  const linuxArgs = buildAgyArgs({
    role: 'research_readonly',
    prompt: hugePrompt,
    platform: 'linux'
  })
  assert.equal(linuxArgs[linuxArgs.length - 1], hugePrompt)

  const okWin = buildAgyArgs({
    role: 'workspace_edit',
    prompt: 'Short prompt',
    platform: 'win32'
  })
  assert.equal(okWin.includes('--sandbox'), true)
  assert.equal(okWin.includes('--dangerously-skip-permissions'), false)
})
