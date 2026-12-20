/* eslint-disable @typescript-eslint/explicit-function-return-type -- This runner executes as plain JavaScript in Node. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const electron = require('electron')
const preloads = resolve('out/preload')
const scratch = await mkdtemp(join(tmpdir(), 'mya-smoke-'))

const fixtureMain = String.raw`
const assert = require('node:assert/strict')
const { app, BrowserWindow, ipcMain } = require('electron')
const { join } = require('node:path')

app.setPath('userData', join(__dirname, 'profile'))
app.setPath('sessionData', join(__dirname, 'profile'))
app.on('window-all-closed', () => {})

app.whenReady().then(async () => {
  ipcMain.handle('project:get', () => ({ name: 'QA fixture' }))
  ipcMain.handle('popup:get-state', () => ({ id: 'smoke-popup' }))
  const entries = [
    ['index.js', 'window.mya.project.get().then(value => value.name === "QA fixture")'],
    ['popup.js', 'window.myaPopup.getState().then(value => value.id === "smoke-popup")']
  ]
  for (const [file, evaluate] of entries) {
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: join(process.env.MYA_SMOKE_PRELOADS, file),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    const errors = []
    window.webContents.on('preload-error', (_event, _file, error) => errors.push(error.message))
    await window.loadFile(join(__dirname, 'smoke.html'))
    assert.deepEqual(errors, [])
    assert.equal(await window.webContents.executeJavaScript('typeof require'), 'undefined')
    assert.equal(await window.webContents.executeJavaScript(evaluate), true)
    console.log(file + ' sandboxed IPC roundtrip passed')
    window.destroy()
  }

  const negative = new BrowserWindow({
    show: false,
    webPreferences: { preload: join(__dirname, 'absent-preload.js'), sandbox: true }
  })
  let missing = false
  negative.webContents.on('preload-error', () => { missing = true })
  await negative.loadFile(join(__dirname, 'smoke.html'))
  assert.equal(missing, true)
  assert.equal(await negative.webContents.executeJavaScript('typeof window.mya'), 'undefined')
  console.log('Missing preload was detected')
  app.exit(0)
}).catch(error => {
  console.error(error.message)
  app.exit(1)
})
`

async function smokePreloads() {
  for (const file of ['index.js', 'popup.js']) {
    const contents = await readFile(join(preloads, file), 'utf8')
    const requires = [...contents.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)]
    assert.deepEqual(requires.map(([, , dependency]) => dependency), ['electron'])
  }

  const entry = join(scratch, 'smoke.cjs')
  await mkdir(join(scratch, 'profile'))
  await writeFile(entry, fixtureMain)
  await writeFile(join(scratch, 'smoke.html'), '<!doctype html><title>Mya preload smoke</title>')
  const result = spawnSync(electron, [entry], {
    encoding: 'utf8',
    env: { ...process.env, MYA_SMOKE_PRELOADS: preloads },
    timeout: 20_000,
    windowsHide: true
  })
  process.stdout.write(result.stdout ?? '')
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr || 'Sandboxed smoke did not finish')
  for (const message of ['index.js sandboxed IPC roundtrip passed', 'popup.js sandboxed IPC roundtrip passed', 'Missing preload was detected']) {
    assert(result.stdout?.includes(message), 'Smoke exited before its final assertion: ' + message)
  }
}

function inspectArchive(executable) {
  const archive = join(dirname(executable), 'resources', 'app.asar')
  const asar = require('@electron/asar')
  const entries = new Set(asar.listPackage(archive).map(path => path.replace(/^[\\/]/, '').replaceAll('\\', '/')))
  const roots = new Set(['out', 'resources', 'package.json', 'node_modules'])
  for (const path of entries) {
    assert(roots.has(path.split('/')[0]), 'Unexpected archive entry: ' + path)
  }
  for (const name of ['out/main/index.js', 'out/preload/index.js', 'out/preload/popup.js', 'out/renderer/index.html', 'out/renderer/popup.html', 'resources/icon.png']) {
    assert(entries.has(name), 'Missing archive entry: ' + name)
  }
  console.log('Packaged file allowlist and runtime entries passed')
}

async function until(check, deadline, description) {
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await wait(150)
  }
  throw Error('Timed out waiting for ' + description)
}

async function evaluate(target, expression) {
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Renderer IPC timed out')), 3_000)
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true }
      })), { once: true })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(Error('Lost the QA renderer connection'))
      }, { once: true })
      socket.addEventListener('close', () => {
        clearTimeout(timer)
        resolve(false)
      }, { once: true })
      socket.addEventListener('message', event => {
        const reply = JSON.parse(event.data)
        if (reply.id !== 1) return
        clearTimeout(timer)
        if (reply.error || reply.result?.exceptionDetails) return resolve(false)
        resolve(reply.result?.result?.value)
      })
    })
  } finally {
    socket.close()
  }
}

async function seedRecovery(profile, project) {
  const now = Date.now()
  const tasks = ['accepted', 'interrupted'].map((id, index) => ({
    id, title: id, objective: 'Smoke fixture', role: 'research_readonly',
    dependsOn: index ? ['accepted'] : [], ownedPaths: [], acceptanceCriteria: []
  }))
  const result = {
    status: 'completed', accepted: true, summary: 'Fixture evidence saved', taskId: 'accepted',
    changedFiles: [], verificationEvidence: [], blockers: [], handoffNotes: '', durationMs: 1,
    attemptNumber: 1, attemptId: 'a1'
  }
  const inbox = { provider: 'codex', accountId: 'smoke', accountLabel: 'Smoke', startedAt: now }
  const attempt = { attemptId: 'a1', attemptNumber: 1, reservedAt: now, spawnedAt: now }
  const budgets = { maxWorkers: 2, maxConcurrent: 1, maxDepth: 2, maxRunDurationMs: 10_000 }
  await writeFile(join(profile, 'orchestrations.json'), JSON.stringify({
    version: 2,
    runs: [{
      id: 'smoke-recovery', chatId: 'smoke', cwd: project, status: 'running', startedAt: now,
      plan: {
        id: 'smoke-recovery', goal: 'Recover two Inbox rows', mode: 'delegated', reason: '',
        tasks, invariants: [], verificationCommands: [],
        budgets
      },
      taskStatuses: { accepted: 'completed', interrupted: 'running' },
      results: { accepted: result },
      attemptHistory: {
        accepted: [{ ...attempt, outcome: 'completed', completedAt: now, inbox: { ...inbox, result } }],
        interrupted: [{ ...attempt, inbox }]
      }
    }, {
      id: 'smoke-legacy', chatId: 'smoke', cwd: project, status: 'completed', startedAt: now - 2_000,
      formatVersion: 1, taskStatuses: { accepted: 'completed' }, results: { accepted: result },
      plan: {
        id: 'smoke-legacy', goal: 'Historical audit', mode: 'delegated', reason: '',
        tasks: [tasks[0]], invariants: [], verificationCommands: [], budgets
      }
    }]
  }))
  await writeFile(join(profile, 'tasks.json'), JSON.stringify({
    version: 1,
    tasks: tasks.map(({ id }) => ({
      id: `orch:smoke-recovery:${id}:a1`, projectPath: join(project, 'former-private-worktree'),
      chatId: 'smoke', status: 'running', agent: { name: 'Smoke' }, startedAt: now
    }))
  }))
}

async function smokeApp(executable, { dev = false } = {}) {
  const profile = join(scratch, 'desktop-profile')
  const project = join(scratch, 'Mya startup fixture')
  await mkdir(profile)
  await mkdir(project)
  await writeFile(join(profile, 'settings.json'), JSON.stringify({ projectPath: project }))
  // The QA profile needs neither legacy credential imports nor provider sign-in.
  await writeFile(join(profile, 'accounts.json'), JSON.stringify({
    version: 1, accounts: [], defaultAccountByProvider: {}, legacyMigrated: true
  }))
  await seedRecovery(profile, project)

  const switches = [
    '--user-data-dir=' + profile,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--enable-logging=stderr'
  ]
  const child = spawn(executable, dev ? [resolve('node_modules/electron-vite/bin/electron-vite.js'), 'dev', '--', ...switches] : switches, {
    cwd: dev ? process.cwd() : dirname(executable),
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(dev ? { env: { ...process.env, ELECTRON_CLI_ARGS: JSON.stringify(switches), NO_SANDBOX: '0' } } : {})
  })
  let logs = ''
  let exit
  let spawnError
  const closed = new Promise(resolve => {
    child.once('exit', (code) => { exit = code; resolve() })
    child.once('error', error => { spawnError = error })
  })
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', buffer => { logs = (logs + buffer.toString('utf8')).slice(-24_000) })
  }

  try {
    const deadline = Date.now() + 40_000
    const port = await until(async () => {
      if (spawnError) throw spawnError
      if (exit !== undefined) throw Error('Mya exited before opening its QA window')
      const advertised = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(logs)?.[1]
      if (advertised) return advertised
      const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
      return /^([1-9]\d*)\r?\n/.exec(portFile)?.[1]
    }, deadline, 'the loopback renderer')

    const getTarget = name => new Promise(resolve => {
      const request = get({ host: '127.0.0.1', port, path: '/json/list', agent: false }, response => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', chunk => { body += chunk })
        response.on('error', () => resolve(undefined))
        response.on('end', () => {
          if (response.statusCode !== 200) return resolve(undefined)
          const targets = JSON.parse(body)
          resolve(targets.find(target => target.type === 'page' && target.url.endsWith('/' + name)))
        })
      })
      request.setTimeout(2_000, () => request.destroy())
      request.on('error', () => resolve(undefined))
    })
    const main = await until(() => getTarget(dev ? '' : 'index.html'), deadline, 'the main window')
    const expectedName = JSON.stringify(basename(project))
    await until(() => evaluate(main,
      'typeof require === "undefined" && window.mya?.project.get().then(p => p?.name === ' + expectedName + ' && !!document.querySelector("nav"))'
    ).catch(() => false), deadline, 'the mounted project UI in the isolated profile')
    await until(() => evaluate(main, `Promise.all([
      window.mya.orchestration.get("smoke-recovery"), window.mya.tasks.list(),
      window.mya.orchestration.get("smoke-legacy")
    ]).then(([run, inbox, legacy]) => {
      const accepted = inbox.tasks?.filter(task => task.id === "orch:smoke-recovery:accepted:a1");
      const interrupted = inbox.tasks?.filter(task => task.id === "orch:smoke-recovery:interrupted:a1");
      return run?.status === "paused" && run.results.accepted.accepted
        && run.taskStatuses.interrupted === "pending"
        && run.attemptHistory.accepted[0].inboxProjectedAt > 0
        && run.attemptHistory.interrupted[0].inboxProjectedAt > 0
        && legacy?.status === "completed"
        && legacy.results.accepted.deliveryEvidence?.legacyEvidenceUnavailable
        && accepted?.length === 1 && accepted[0].status === "done"
        && interrupted?.length === 1 && interrupted[0].status === "stopped";
    })`).catch(() => false), deadline, 'replay of saved mission and Inbox records')
    console.log('Saved result and interrupted attempt reconciled with the project Inbox. Legacy result loaded.')
    await until(() => evaluate(main, 'window.mya.ui.testPopup().then(() => true)').catch(() => false),
      deadline, 'the synthetic popup request')
    const popup = await until(() => getTarget('popup.html'), deadline, 'the popup window')
    await until(() => evaluate(popup,
      'typeof require === "undefined" && window.myaPopup?.getState().then(state => !!state)'
    ).catch(() => false), deadline, 'the synthetic notification')
    assert(!/preload failed|Unable to load preload script/i.test(logs), 'Electron reported a preload error')
    console.log('Real application main and popup bridges passed')
    assert(await evaluate(main, 'window.mya.window.getState().then(state => Boolean(state))'), 'Missing window control IPC')
    const closeStartedAt = Date.now()
    const closeResult = await evaluate(main, 'window.mya.window.close().then(() => "acknowledged", error => error.message)').catch(() => null)
    if (closeResult && closeResult !== 'acknowledged') throw Error('Window close IPC failed: ' + closeResult)
    try {
      await until(() => exit !== undefined || child.exitCode !== null, closeStartedAt + 15_000, 'orderly application shutdown')
    } catch (error) {
      const mainStillOpen = Boolean(await getTarget(dev ? '' : 'index.html'))
      const popupStillOpen = Boolean(await getTarget('popup.html'))
      let processStatus = 'unavailable'
      if (child.pid) {
        try {
          process.kill(child.pid, 0)
          processStatus = 'alive'
        } catch (probeError) {
          processStatus = probeError.code ?? 'unavailable'
        }
      }
      throw Error(`${error.message} (close request ${closeResult ?? 'response unavailable'}, main target ${mainStillOpen ? 'open' : 'gone'}, popup target ${popupStillOpen ? 'open' : 'gone'}, process ${processStatus})`, { cause: error })
    }
    assert.equal(exit ?? child.exitCode, 0)
    console.log(`Orderly application shutdown passed in ${Date.now() - closeStartedAt} ms`)
  } catch (error) {
    const failures = logs.split(/\r?\n/).filter(line =>
      /preload failed|Unable to load preload script|DevTools listening|Address already in use|Local:|start dev server/i.test(line)
    ).map(line => line.slice(0, 300))
    throw Error([error.message, ...failures].join('\n'), { cause: error })
  } finally {
    if (exit === undefined) {
      if (dev && process.platform === 'win32' && child.pid) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 2_000 })
      } else {
        child.kill()
      }
      await Promise.race([closed, wait(2_000)])
    }
  }
}

try {
  const [mode, path] = process.argv.slice(2)
  if (mode === '--app' && path) {
    const executable = resolve(path)
    inspectArchive(executable)
    await smokeApp(executable)
  } else if (mode === '--dev') {
    await smokeApp(process.execPath, { dev: true })
  } else if (mode === undefined) {
    await smokePreloads()
  } else {
    throw Error('Usage: npm run smoke:electron [-- --dev | -- --app path-to-unpacked-executable]')
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 4 })
}

