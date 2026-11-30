import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentExecutionConfig } from '../shared/routing.ts'
import { createAgentRoutingStore, normalizeRoutingPath } from './agentRoutingStore.ts'

test('createAgentRoutingStore handles save, get, scope move between global & project dirs, and delete', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-routing-'))
  try {
    const userDataDir = join(root, 'userData')
    const globalAgentsDir = join(root, 'global-home', '.claude', 'agents')
    const projectAgentsDir = join(root, 'project', '.claude', 'agents')
    await mkdir(userDataDir, { recursive: true })
    await mkdir(globalAgentsDir, { recursive: true })
    await mkdir(projectAgentsDir, { recursive: true })

    const routingFile = join(userDataDir, 'agent-routing.json')
    const store = createAgentRoutingStore(routingFile)

    const globalAgentPath = join(globalAgentsDir, 'reviewer.md')
    const projectAgentPath = join(projectAgentsDir, 'reviewer.md')
    const otherProjectAgentPath = join(projectAgentsDir, 'planner.md')

    const reviewerConfig: AgentExecutionConfig = {
      provider: 'codex',
      accountMode: 'specific',
      accountId: 'acc-codex-1',
      modelId: 'codex:gpt-5.3-codex',
      effort: 'high',
      allowPaidApiFallback: false
    }
    const plannerConfig: AgentExecutionConfig = {
      provider: 'claude',
      accountMode: 'pool',
      accountPoolIds: ['acc-claude-1', 'acc-claude-2'],
      allowPaidApiFallback: true,
      fallbackProvider: 'gemini',
      fallbackAccountId: 'acc-gem-1'
    }

    await store.save(globalAgentPath, reviewerConfig)
    await store.save(otherProjectAgentPath, plannerConfig)

    assert.deepEqual(await store.get(globalAgentPath), reviewerConfig)
    assert.deepEqual(await store.get(otherProjectAgentPath), plannerConfig)
    assert.equal(await store.get(projectAgentPath), null)

    // Move routing from global scope directory to project scope directory
    await store.move(globalAgentPath, projectAgentPath)
    assert.equal(await store.get(globalAgentPath), null)
    assert.deepEqual(await store.get(projectAgentPath), reviewerConfig)
    assert.deepEqual(await store.get(otherProjectAgentPath), plannerConfig)

    // Move back from project to global and verify persistence on fresh store instance
    await store.move(projectAgentPath, globalAgentPath)
    const reloaded = createAgentRoutingStore(routingFile)
    assert.deepEqual(await reloaded.get(globalAgentPath), reviewerConfig)
    assert.equal(await reloaded.get(projectAgentPath), null)

    // Forget deletes only target entry
    await reloaded.forget(globalAgentPath)
    assert.equal(await reloaded.get(globalAgentPath), null)
    assert.deepEqual(await reloaded.get(otherProjectAgentPath), plannerConfig)

    // Saving null also deletes entry
    await reloaded.save(otherProjectAgentPath, null)
    assert.deepEqual(await reloaded.loadAll(), {})

    const disk = JSON.parse(await readFile(routingFile, 'utf8'))
    assert.equal(disk.version, 1)
    assert.deepEqual(disk.entries, {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('createAgentRoutingStore serializes concurrent reads and writes without losing entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mya-routing-conc-'))
  try {
    const routingFile = join(root, 'agent-routing.json')
    const store = createAgentRoutingStore(routingFile)

    const paths = Array.from({ length: 20 }, (_, i) => join(root, 'agents', `agent-${i}.md`))
    await Promise.all(
      paths.map((p, i) =>
        store.save(p, {
          provider: i % 2 === 0 ? 'claude' : 'codex',
          accountMode: 'default',
          allowPaidApiFallback: false
        })
      )
    )

    const [all, single] = await Promise.all([
      store.loadAll(),
      store.get(paths[7]!)
    ])
    assert.equal(Object.keys(all).length, 20)
    assert.equal(single?.provider, 'codex')
    assert.ok(all[normalizeRoutingPath(paths[0]!)])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
