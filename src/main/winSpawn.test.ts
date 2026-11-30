import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveWindowsExecutable,
  spawnSafeProcess,
  terminateProcessTree
} from './winSpawn.ts'

async function collectOutput(
  child: ReturnType<typeof spawnSafeProcess>
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolvePromise({ code, stdout, stderr })
    })
  })
}

test('resolveWindowsExecutable unwraps synthetic npm .cmd shim and preserves spaces/quotes/Unicode without DEP0190', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya winspawn-'))
  const warnings: Error[] = []
  const onWarning = (w: Error): void => {
    warnings.push(w)
  }
  process.on('warning', onWarning)

  try {
    const pkgBinDir = join(dir, 'node_modules', 'demo-cli', 'bin')
    await mkdir(pkgBinDir, { recursive: true })
    const entryJs = join(pkgBinDir, 'demo.js')
    await writeFile(
      entryJs,
      'console.log(JSON.stringify(process.argv.slice(2)))\n',
      'utf8'
    )

    const cmdPath = join(dir, 'demo-cli.cmd')
    await writeFile(
      cmdPath,
      [
        '@ECHO off',
        'SETLOCAL',
        'SET dp0=%~dp0',
        '"%dp0%\\node_modules\\demo-cli\\bin\\demo.js" %*'
      ].join('\r\n'),
      'utf8'
    )

    // Also create a trailing-slash-free %~dp0 pattern variant
    const cmdNoSlashPath = join(dir, 'demo-noslash.cmd')
    await writeFile(
      cmdNoSlashPath,
      '@IF EXIST "%~dp0node.exe" (\r\n  "%~dp0node.exe" "%~dp0node_modules\\demo-cli\\bin\\demo.js" %*\r\n) ELSE (\r\n  node "%~dp0node_modules\\demo-cli\\bin\\demo.js" %*\r\n)\r\n',
      'utf8'
    )

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: dir,
      PATHEXT: '.EXE;.CMD;.BAT;.COM'
    }

    const resolved = await resolveWindowsExecutable('demo-cli', env, 'win32')
    assert.ok(resolved)
    assert.equal(resolved.viaShim, true)
    assert.equal(resolved.cmdShimPath, undefined)
    assert.deepEqual(resolved.prefixArgs, [entryJs])

    const resolvedNoSlash = await resolveWindowsExecutable('demo-noslash', env, 'win32')
    assert.ok(resolvedNoSlash)
    assert.equal(resolvedNoSlash.viaShim, true)
    assert.deepEqual(resolvedNoSlash.prefixArgs, [entryJs])

    const testArgs = [
      'hello world',
      'quoted "value" inside',
      'Unicode café 日本語 🚀',
      'chars & | < > %PATH%'
    ]
    const child = spawnSafeProcess(resolved, testArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
    assert.ok(typeof child.pid === 'number' && child.pid > 0)
    const res = await collectOutput(child)
    assert.equal(res.code, 0)
    assert.deepEqual(JSON.parse(res.stdout.trim()), testArgs)

    const dep0190 = warnings.filter((w) =>
      String((w as { code?: unknown }).code ?? w.message).includes('DEP0190')
    )
    assert.equal(dep0190.length, 0)
  } finally {
    process.removeListener('warning', onWarning)
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveWindowsExecutable resolves direct .exe and non-Node .bat/.cmd shims without DEP0190', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mya winspawn-bat-'))
  const warnings: Error[] = []
  const onWarning = (w: Error): void => {
    warnings.push(w)
  }
  process.on('warning', onWarning)

  try {
    // Direct .exe resolution (process.execPath is node.exe on Windows)
    const directExe = await resolveWindowsExecutable(process.execPath, process.env, 'win32')
    assert.ok(directExe)
    assert.equal(directExe.viaShim, false)
    assert.equal(directExe.command, process.execPath)
    assert.deepEqual(directExe.prefixArgs, [])

    // Non-Node .bat shim
    const batPath = join(dir, 'echo-args.bat')
    await writeFile(batPath, '@echo off\r\nchcp 65001 >nul\r\necho [%~1][%~2]\r\n', 'utf8')

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: dir,
      PATHEXT: '.EXE;.CMD;.BAT;.COM'
    }
    const resolvedBat = await resolveWindowsExecutable('echo-args', env, 'win32')
    assert.ok(resolvedBat)
    assert.equal(resolvedBat.viaShim, true)
    assert.equal(resolvedBat.cmdShimPath, batPath)
    assert.deepEqual(resolvedBat.prefixArgs, ['/d', '/s', '/c'])

    if (process.platform === 'win32') {
      const child = spawnSafeProcess(resolvedBat, ['hello world', 'café'], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
      const res = await collectOutput(child)
      assert.equal(res.code, 0)
      assert.equal(res.stdout.trim(), '[hello world][café]')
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

test('resolveWindowsExecutable returns null for missing binaries', async () => {
  const missing = await resolveWindowsExecutable('definitely-not-installed-binary-xyz', {
    PATH: '',
    PATHEXT: '.EXE;.CMD'
  })
  assert.equal(missing, null)
})

test('terminateProcessTree terminates a running child process tree cleanly', async () => {
  const resolved = await resolveWindowsExecutable(process.execPath, process.env)
  assert.ok(resolved)

  const child = spawnSafeProcess(
    resolved,
    ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )

  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('Child did not become ready')), 5_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('ready')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      rejectReady(err)
    })
  })

  const result = await terminateProcessTree(child, 5_000)
  assert.equal(result.exited, true)
  assert.ok(child.exitCode !== null || child.signalCode !== null)

  // Calling again on an already-exited child is idempotent.
  const second = await terminateProcessTree(child, 1_000)
  assert.equal(second.exited, true)
})
