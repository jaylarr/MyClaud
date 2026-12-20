import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { ProjectVerificationProfile } from '../shared/orchestration'
import { resolveCodexSandboxLauncher, runCodexSandboxCommand } from './codexSandbox'
import { isObject, readJsonFile, writeJsonFile } from './jsonFile'
import type { AcceptanceCheckResult, ProfileAcceptanceRunner } from './verificationGate'
import { resolveWindowsExecutable } from './winSpawn'

const MAX_HARNESS_BYTES = 64 * 1024
const PROFILE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
const directory = (): string => join(app.getPath('userData'), 'verification-profiles')

async function projectKey(cwd: string): Promise<string> {
  const path = (await realpath(cwd)).replace(/\\/g, '/')
  return process.platform === 'win32' ? path.toLowerCase() : path
}

async function readHarness(path: string): Promise<Buffer> {
  const info = await lstat(path)
  if (!info.isFile() || info.size > MAX_HARNESS_BYTES || info.size === 0) {
    throw new Error('Choose a regular, non-empty Node .mjs file up to 64 KiB.')
  }
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(MAX_HARNESS_BYTES + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) throw new Error('The verification file changed while it was read.')
    const bytes = buffer.subarray(0, bytesRead)
    if (bytes.includes(0)) throw new Error('Use a UTF-8 Node .mjs file.')
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return bytes
  } finally {
    await file.close()
  }
}

export async function importVerificationProfile(cwd: string, path: string): Promise<ProjectVerificationProfile> {
  if (extname(path).toLowerCase() !== '.mjs') throw new Error('Choose a Node .mjs verification file.')
  const bytes = await readHarness(path)
  const id = randomUUID()
  const label = [...basename(path)].filter((char) => char >= ' ' && char.charCodeAt(0) !== 127).join('').slice(0, 120)
  const profile = { id, label, revision: 1, sha256: digest(bytes) }
  const blob = `${id}.mjs`
  const project = await projectKey(cwd)
  await mkdir(directory(), { recursive: true })
  await writeFile(join(directory(), blob), bytes, { flag: 'wx' })
  await writeJsonFile(join(directory(), `${id}.json`), { version: 1, project, blob, ...profile })
  return profile
}

export async function loadVerificationProfile(cwd: string, id: unknown): Promise<ProjectVerificationProfile> {
  if (typeof id !== 'string' || !PROFILE_ID.test(id)) throw new Error('Invalid verification profile.')
  const record = await readJsonFile(join(directory(), `${id}.json`))
  if (!isObject(record) || record.version !== 1 || record.id !== id ||
      record.blob !== `${id}.mjs` || record.project !== await projectKey(cwd) ||
      typeof record.label !== 'string' || record.revision !== 1 ||
      typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)) {
    throw new Error('The verification profile is unavailable for this project.')
  }
  const bytes = await readHarness(join(directory(), record.blob))
  if (digest(bytes) !== record.sha256) throw new Error('The saved verification harness has changed.')
  return { id, label: record.label, revision: record.revision, sha256: record.sha256 }
}

export async function checkVerificationProfile(cwd: string, expected: ProjectVerificationProfile): Promise<void> {
  const latest = await loadVerificationProfile(cwd, expected.id)
  if (latest.revision !== expected.revision || latest.sha256 !== expected.sha256) {
    throw new Error('The verification profile changed. Review the harness before continuing.')
  }
}

export const runVerificationProfile: ProfileAcceptanceRunner = async (input) => {
  const fail = (summary: string): AcceptanceCheckResult => ({
    passed: false,
    outcome: 'infrastructure_failure',
    summary
  })
  if (process.platform !== 'win32') return fail('The confined Node verifier is available on Windows.')
  try {
    await checkVerificationProfile(input.projectRoot, input.profile)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|systemroot|windir|systemdrive|comspec|appdata|localappdata|userprofile|homedrive|homepath|temp|tmp|programfiles(?:\(x86\))?)$/i.test(key)
    ))
    const [launcher, node] = await Promise.all([
      resolveCodexSandboxLauncher(env),
      resolveWindowsExecutable('node', env)
    ])
    if (!launcher || !node || node.prefixArgs.length || extname(node.command).toLowerCase() !== '.exe') {
      return fail('The confined verifier requires Codex MXC and an installed Node executable.')
    }
    const result = await runCodexSandboxCommand({
      binary: launcher.binary,
      cwd: input.cwd,
      env,
      role: 'workspace_edit',
      command: [node.command, join(directory(), `${input.profile.id}.mjs`), input.cwd],
      timeoutMs: Math.min(input.timeoutMs, 60_000),
      signal: input.signal
    })
    await checkVerificationProfile(input.projectRoot, input.profile)
    if (input.signal?.aborted || result.timedOut || !result.cleanupConfirmed) {
      return fail(result.timedOut ? 'Verification timed out.' : 'Verification was interrupted.')
    }
    const summary = result.output.trim().slice(-1_000)
    if (result.exitCode === 0) return { passed: true, outcome: 'passed', summary: summary || 'Assertions passed.' }
    if (result.exitCode === 10) return { passed: false, outcome: 'assertion_failure', summary: summary || 'An assertion failed.' }
    return fail(`Confined verifier exited with code ${result.exitCode ?? 'unknown'}. ${summary}`.trim())
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Could not run the verification harness.')
  }
}
