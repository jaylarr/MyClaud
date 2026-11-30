import { app } from 'electron'
import { join } from 'node:path'
import type { AgentExecutionConfig } from '../shared/routing'
import {
  createAgentRoutingStore,
  parseAgentExecutionConfig,
  type AgentRoutingStore
} from './agentRoutingStore'

const FILE_NAME = 'agent-routing.json'
let cachedStore: AgentRoutingStore | null = null

function routingFilePath(): string {
  return join(app.getPath('userData'), FILE_NAME)
}

function getStore(): AgentRoutingStore {
  cachedStore ??= createAgentRoutingStore(routingFilePath())
  return cachedStore
}

export { parseAgentExecutionConfig }

export function loadAgentRoutings(): Promise<Record<string, AgentExecutionConfig>> {
  return getStore().loadAll()
}

export function getAgentRouting(filePath: string): Promise<AgentExecutionConfig | null> {
  return getStore().get(filePath)
}

export function saveAgentRouting(
  filePath: string,
  config: AgentExecutionConfig | null
): Promise<void> {
  return getStore().save(filePath, config)
}

export function forgetAgentRouting(filePath: string): Promise<void> {
  return getStore().forget(filePath)
}

export function moveAgentRouting(fromPath: string, toPath: string): Promise<void> {
  return getStore().move(fromPath, toPath)
}
