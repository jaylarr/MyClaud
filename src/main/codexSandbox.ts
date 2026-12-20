import { stat } from 'node:fs/promises'
import { WINDOWS_CODEX_SANDBOX } from './cliArgs.ts'
import { redactCliSecrets } from './cliStreamParser.ts'
import {
  resolveWindowsExecutable,
  spawnSafeProcess,
  terminateProcessTree,
  type ResolvedBinary
} from './winSpawn.ts'

export type CodexSandboxScope = 'research_readonly' | 'workspace_edit'

export async function resolveCodexSandboxLauncher(env: NodeJS.ProcessEnv): Promise<{
  binary: ResolvedBinary
  identity: string
} | null> {
  const binary = await resolveWindowsExecutable('codex', env)
  if (!binary) return null
  const paths = [binary.command, ...binary.prefixArgs]
  const identities = await Promise.all(
    paths.map(async (path) => {
      const info = await stat(path).catch(() => null)
      return [path, info?.size, info?.mtimeMs]
    })
  )
  return { binary, identity: JSON.stringify([WINDOWS_CODEX_SANDBOX, identities]) }
}

export async function runCodexSandboxCommand(options: {
  binary: ResolvedBinary
  cwd: string
  env: NodeJS.ProcessEnv
  role: CodexSandboxScope
  command: readonly string[]
  timeoutMs: number
  signal?: AbortSignal
}): Promise<{ exitCode: number | null; output: string; timedOut: boolean; cleanupConfirmed: boolean }> {
  const { binary, cwd, env, role, command, timeoutMs, signal } = options
  if (signal?.aborted) {
    return { exitCode: null, output: '', timedOut: false, cleanupConfirmed: true }
  }
  return new Promise((resolve) => {
    let output = ''
    let stopping = false
    let settled = false
    const child = spawnSafeProcess(binary, [
      '-c', `windows.sandbox=${WINDOWS_CODEX_SANDBOX}`,
      'sandbox', '--include-managed-config', '--permission-profile',
      role === 'research_readonly' ? ':read-only' : ':workspace',
      '-C', cwd, '--', ...command
    ], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })

    const append = (chunk: Buffer | string): void => {
      output = (output + chunk.toString()).slice(-12_000)
    }
    const finish = (exitCode: number | null, timedOut: boolean, cleanupConfirmed: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ exitCode, output: redactCliSecrets(output), timedOut, cleanupConfirmed })
    }
    const stop = async (timedOut: boolean): Promise<void> => {
      if (stopping || settled) return
      stopping = true
      const result = await terminateProcessTree(child, 2_000).catch(() => ({ exited: false }))
      finish(null, timedOut, result.exited)
    }
    const onAbort = (): void => { void stop(false) }
    const timer = setTimeout(() => { void stop(true) }, timeoutMs)
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.once('error', (error) => {
      append(error.message)
      if (!stopping) finish(null, false, true)
    })
    child.once('close', (code) => {
      if (!stopping) finish(code, false, true)
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}
