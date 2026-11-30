import test from 'node:test'
import assert from 'node:assert/strict'
import { buildClaudeChildEnv, toSdkAgents, withClaudeConfigDir } from './sdkHelpers.ts'

test('buildClaudeChildEnv scrubs ambient secrets and sets optional configDir/apiKey', () => {
  const base = {
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'ambient-key',
    ANTHROPIC_AUTH_TOKEN: 'ambient-token',
    CLAUDE_CONFIG_DIR: '/ambient/claude'
  }
  const oauthEnv = buildClaudeChildEnv(base, { configDir: '/accounts/claude/a1' })
  assert.equal(oauthEnv['ANTHROPIC_API_KEY'], undefined)
  assert.equal(oauthEnv['ANTHROPIC_AUTH_TOKEN'], undefined)
  assert.equal(oauthEnv['CLAUDE_CONFIG_DIR'], '/accounts/claude/a1')
  assert.equal(oauthEnv['CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS'], '3')

  const apiEnv = buildClaudeChildEnv(base, {
    configDir: '/accounts/claude/a2',
    apiKey: 'sk-ant-explicit'
  })
  assert.equal(apiEnv['ANTHROPIC_API_KEY'], 'sk-ant-explicit')
  assert.equal(apiEnv['CLAUDE_CONFIG_DIR'], '/accounts/claude/a2')
})

test('withClaudeConfigDir serializes process env swaps and restores previous value', async () => {
  const prev = process.env['CLAUDE_CONFIG_DIR']
  const seen: string[] = []
  try {
    process.env['CLAUDE_CONFIG_DIR'] = '/initial'
    await Promise.all([
      withClaudeConfigDir('/acc-1', async () => {
        seen.push(`start-1:${process.env['CLAUDE_CONFIG_DIR']}`)
        await new Promise((r) => setTimeout(r, 15))
        seen.push(`end-1:${process.env['CLAUDE_CONFIG_DIR']}`)
      }),
      withClaudeConfigDir('/acc-2', async () => {
        seen.push(`start-2:${process.env['CLAUDE_CONFIG_DIR']}`)
        await new Promise((r) => setTimeout(r, 5))
        seen.push(`end-2:${process.env['CLAUDE_CONFIG_DIR']}`)
      })
    ])
    assert.deepEqual(seen, [
      'start-1:/acc-1',
      'end-1:/acc-1',
      'start-2:/acc-2',
      'end-2:/acc-2'
    ])
    assert.equal(process.env['CLAUDE_CONFIG_DIR'], '/initial')
  } finally {
    if (prev === undefined) delete process.env['CLAUDE_CONFIG_DIR']
    else process.env['CLAUDE_CONFIG_DIR'] = prev
  }
})

test('toSdkAgents maps valid agent definitions and skips incomplete records', () => {
  const mapped = toSdkAgents([
    { id: 'reviewer', description: 'Reviews diffs', body: 'Check types and tests.', tools: ['Read'] },
    { id: 'empty', description: '', body: 'Missing description' }
  ])
  assert.deepEqual(Object.keys(mapped), ['reviewer'])
  assert.equal(mapped['reviewer']?.description, 'Reviews diffs')
  assert.deepEqual(mapped['reviewer']?.tools, ['Read'])
})
