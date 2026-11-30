// Loading the Claude Agent SDK and the environment it runs in. The SDK stays in the
// main process: the renderer and preloads never import it.
import { app } from 'electron'
import { existsSync, readdirSync } from 'fs'
import { dirname, join } from 'path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { buildClaudeChildEnv, toSdkAgents, withClaudeConfigDir } from './sdkHelpers'

export { buildClaudeChildEnv, toSdkAgents, withClaudeConfigDir }

// The SDK is an ES module and the main bundle is CommonJS, so it is loaded
// with a dynamic import on first use and kept external to the bundle.
export type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
let sdkPromise: Promise<Sdk> | null = null

export function loadSdk(): Promise<Sdk> {
  sdkPromise ??= import('@anthropic-ai/claude-agent-sdk').catch((err) => {
    sdkPromise = null
    throw err
  })
  return sdkPromise
}

// The app runs on the Claude Code login, never on an API key. `env` replaces the
// child environment entirely, so pass a full copy minus the variables that would
// switch Claude Code to API billing. Agents run in the foreground, one level deep,
// at most three at once, and never as forks of the conversation.
export function childEnv(
  options?: { configDir?: string | null; apiKey?: string | null }
): Record<string, string | undefined> {
  return buildClaudeChildEnv(process.env, options)
}

function findBinaryInScope(scope: string): string | null {
  const file = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const platform = `claude-agent-sdk-${process.platform}-${process.arch}`
  let names: string[]
  try {
    names = readdirSync(scope)
  } catch {
    return null
  }
  const matches = names
    .filter((name) => name === platform || name.startsWith(`${platform}-`))
    .sort((a, b) => a.length - b.length)
  for (const name of matches) {
    const path = join(scope, name, file)
    if (existsSync(path)) return path
  }
  return null
}

let unpackedBinary: string | null | undefined

function findUnpackedBinary(): string | null {
  const scope = join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@anthropic-ai')
  return findBinaryInScope(scope)
}

export function claudeBinaryPath(): string | null {
  if (app.isPackaged) {
    unpackedBinary ??= findUnpackedBinary()
    return unpackedBinary
  }
  const devScope = join(app.getAppPath(), 'node_modules', '@anthropic-ai')
  const direct = findBinaryInScope(devScope)
  if (direct) return direct
  try {
    const sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk')
    return findBinaryInScope(dirname(dirname(sdkEntry)))
  } catch {
    return null
  }
}

// Spread into the options of every `query()`. Empty when not packaged, or when no
// unpacked binary is found (the SDK's own lookup then runs, as before).
export function claudeExecutable(): Pick<Options, 'pathToClaudeCodeExecutable'> {
  if (!app.isPackaged) return {}
  unpackedBinary ??= findUnpackedBinary()
  if (unpackedBinary === null) {
    console.error('[sdk] No unpacked Claude Code binary was found in app.asar.unpacked.')
    return {}
  }
  return { pathToClaudeCodeExecutable: unpackedBinary }
}
