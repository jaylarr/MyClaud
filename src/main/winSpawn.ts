import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'

export interface ResolvedBinary {
  command: string
  prefixArgs: string[]
  viaShim: boolean
  cmdShimPath?: string
}

function getEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key]
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

async function isExecutablePosix(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function windowsSearchDirs(env: NodeJS.ProcessEnv): string[] {
  const pathRaw = getEnvValue(env, 'PATH') ?? ''
  const appData = getEnvValue(env, 'APPDATA')
  const localAppData = getEnvValue(env, 'LOCALAPPDATA')
  const candidates = [
    ...pathRaw.split(';').map((s) => s.trim()),
    ...(appData ? [join(appData, 'npm')] : []),
    ...(localAppData ? [join(localAppData, 'agy', 'bin')] : [])
  ].filter(Boolean)

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of candidates) {
    const key = dir.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(dir)
  }
  return unique
}

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvValue(env, 'PATHEXT')
  const defaults = ['.exe', '.cmd', '.bat', '.com']
  if (!raw) return defaults
  const parsed = raw
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.'))
  if (parsed.length === 0) return defaults
  // Ensure common executable/shim extensions are present in deterministic preference.
  const out = [...parsed]
  for (const ext of defaults) {
    if (!out.includes(ext)) out.push(ext)
  }
  return out
}

const NPM_SHIM_JS_PATTERNS: RegExp[] = [
  // Quoted "%dp0%\node_modules\...\bin.js", "%dp0%node_modules\...\bin.js", or "%~dp0\...\bin.mjs"
  /"(?:%~?dp0%?)([\\/]?[^"\r\n]+\.(?:c|m)?js)"/gi,
  // Unquoted %dp0%\node_modules\...\bin.js or %dp0%node_modules\...\bin.js
  /(?:%~?dp0%?)([\\/]?[^\s"\r\n]+\.(?:c|m)?js)/gi
]

async function parseNpmNodeShim(cmdPath: string): Promise<string | null> {
  let text: string
  try {
    text = await readFile(cmdPath, 'utf8')
  } catch {
    return null
  }
  if (!/%~?dp0%?/i.test(text) && !/node_modules/i.test(text)) {
    return null
  }

  const shimDir = dirname(cmdPath)
  for (const pattern of NPM_SHIM_JS_PATTERNS) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      const relRaw = match[1]
      if (!relRaw) continue
      const normalizedRel = relRaw.replace(/^[\\/]+/, '')
      const targetScript = resolve(shimDir, normalizedRel)
      if (await isExistingFile(targetScript)) {
        return targetScript
      }
    }
  }
  return null
}

async function resolveNodeExecutable(
  shimDir: string,
  env: NodeJS.ProcessEnv
): Promise<string | null> {
  const besideShim = join(shimDir, 'node.exe')
  if (await isExistingFile(besideShim)) {
    return besideShim
  }

  for (const dir of windowsSearchDirs(env)) {
    const candidate = join(dir, 'node.exe')
    if (await isExistingFile(candidate)) {
      return candidate
    }
  }

  if (
    basename(process.execPath).toLowerCase() === 'node.exe' &&
    (await isExistingFile(process.execPath))
  ) {
    return process.execPath
  }

  return null
}

async function resolveWindowsCandidate(
  candidatePath: string,
  env: NodeJS.ProcessEnv
): Promise<ResolvedBinary | null> {
  const ext = extname(candidatePath).toLowerCase()
  if (ext === '.cmd' || ext === '.bat') {
    const scriptPath = await parseNpmNodeShim(candidatePath)
    if (scriptPath) {
      const nodeExe = await resolveNodeExecutable(dirname(candidatePath), env)
      if (nodeExe) {
        return {
          command: nodeExe,
          prefixArgs: [scriptPath],
          viaShim: true
        }
      }
    }
    const comSpec = getEnvValue(env, 'ComSpec') || 'cmd.exe'
    return {
      command: comSpec,
      prefixArgs: ['/d', '/s', '/c'],
      cmdShimPath: candidatePath,
      viaShim: true
    }
  }

  return {
    command: candidatePath,
    prefixArgs: [],
    viaShim: false
  }
}

export async function resolveWindowsExecutable(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<ResolvedBinary | null> {
  const trimmed = binary.trim()
  if (!trimmed) return null

  if (platform !== 'win32') {
    if (trimmed.includes('/') || isAbsolute(trimmed)) {
      const abs = resolve(trimmed)
      return (await isExecutablePosix(abs))
        ? { command: abs, prefixArgs: [], viaShim: false }
        : null
    }
    const pathRaw = getEnvValue(env, 'PATH') ?? ''
    for (const dir of pathRaw.split(delimiter).filter(Boolean)) {
      const candidate = join(dir, trimmed)
      if (await isExecutablePosix(candidate)) {
        return { command: candidate, prefixArgs: [], viaShim: false }
      }
    }
    return null
  }

  const pathext = windowsPathExts(env)
  const hasExplicitExt = extname(trimmed) !== ''

  // Direct path (absolute or containing directory separator)
  if (isAbsolute(trimmed) || trimmed.includes('\\') || trimmed.includes('/')) {
    const abs = resolve(trimmed)
    if (hasExplicitExt) {
      if (await isExistingFile(abs)) {
        return resolveWindowsCandidate(abs, env)
      }
      return null
    }
    for (const ext of pathext) {
      const withExt = `${abs}${ext}`
      if (await isExistingFile(withExt)) {
        return resolveWindowsCandidate(withExt, env)
      }
    }
    if (await isExistingFile(abs)) {
      return resolveWindowsCandidate(abs, env)
    }
    return null
  }

  // Search PATH + standard npm / agy directories honoring PATHEXT
  const dirs = windowsSearchDirs(env)
  for (const dir of dirs) {
    if (hasExplicitExt) {
      const candidate = join(dir, trimmed)
      if (await isExistingFile(candidate)) {
        return resolveWindowsCandidate(candidate, env)
      }
      continue
    }
    for (const ext of pathext) {
      const candidate = join(dir, `${trimmed}${ext}`)
      if (await isExistingFile(candidate)) {
        return resolveWindowsCandidate(candidate, env)
      }
    }
  }

  return null
}

function quoteCmdToken(arg: string): string {
  // Neutralize cmd.exe metacharacters and quote whitespace/special chars safely.
  if (arg.length === 0) return '""'
  const escaped = arg.replace(/"/g, '""').replace(/%/g, '%%')
  if (/[\s"&|<>^()%!]/.test(arg)) {
    return `"${escaped}"`
  }
  return escaped
}

export function spawnSafeProcess(
  resolved: ResolvedBinary,
  args: readonly string[],
  options: Omit<SpawnOptions, 'shell'>
): ChildProcess {
  const isWin = process.platform === 'win32'
  const baseOptions: SpawnOptions = {
    ...options,
    shell: false,
    ...(isWin ? { windowsHide: true } : {})
  }

  if (resolved.cmdShimPath) {
    const commandLine = [resolved.cmdShimPath, ...args].map(quoteCmdToken).join(' ')
    const cmdArgs = [...resolved.prefixArgs, `"${commandLine}"`]
    return spawn(resolved.command, cmdArgs, {
      ...baseOptions,
      windowsVerbatimArguments: true
    })
  }

  return spawn(resolved.command, [...resolved.prefixArgs, ...args], baseOptions)
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true)
  }
  return new Promise<boolean>((resolvePromise) => {
    let settled = false
    const onDone = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('exit', onDone)
      child.removeListener('close', onDone)
      resolvePromise(true)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.removeListener('exit', onDone)
      child.removeListener('close', onDone)
      resolvePromise(false)
    }, Math.max(10, timeoutMs))

    child.once('exit', onDone)
    child.once('close', onDone)
  })
}

export async function terminateProcessTree(
  child: ChildProcess,
  timeoutMs = 5_000
): Promise<{ exited: boolean; detail: string }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exited: true, detail: 'Process already exited.' }
  }

  const pid = child.pid
  if (!pid) {
    try {
      child.kill()
    } catch {
      // Ignore kill errors when pid is absent.
    }
    const exited = await waitForChildExit(child, timeoutMs)
    return {
      exited,
      detail: exited ? 'Process exited without PID.' : 'Process without PID did not exit in time.'
    }
  }

  if (process.platform === 'win32') {
    const killerError = await new Promise<string | null>((resolveKill) => {
      let done = false
      const finish = (errMsg: string | null): void => {
        if (done) return
        done = true
        resolveKill(errMsg)
      }
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      })
      killer.on('error', (err) => {
        finish(err.message)
      })
      killer.on('exit', (code) => {
        finish(code === 0 ? null : `taskkill exited with code ${String(code)}`)
      })
    })

    if (killerError) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore fallback kill error.
      }
    }

    const exited = await waitForChildExit(child, timeoutMs)
    return {
      exited,
      detail: exited
        ? killerError
          ? `Process exited after fallback kill (${killerError}).`
          : `Terminated process tree ${pid} via taskkill.`
        : `Process ${pid} did not exit within ${timeoutMs}ms.`
    }
  }

  // POSIX: SIGTERM then escalate to SIGKILL if needed.
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore if already exiting.
    }
  }

  const termBudget = Math.min(timeoutMs, Math.max(200, Math.floor(timeoutMs * 0.6)))
  if (await waitForChildExit(child, termBudget)) {
    return { exited: true, detail: `Process ${pid} exited on SIGTERM.` }
  }

  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // Ignore if already exiting.
    }
  }

  const remaining = Math.max(50, timeoutMs - termBudget)
  const exited = await waitForChildExit(child, remaining)
  return {
    exited,
    detail: exited
      ? `Process ${pid} exited on SIGKILL.`
      : `Process ${pid} did not exit within ${timeoutMs}ms.`
  }
}
