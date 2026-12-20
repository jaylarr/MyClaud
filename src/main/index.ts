import { app, dialog, session, shell, BrowserWindow } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { IpcChannel } from '../shared/ipc'
import { startAccount } from './account'
import { probeAccountStatus } from './accountAuth'
import { defaultAccountRegistry } from './accountRegistry'
import { appIcon, windowIconOptions } from './appIcon'
import { stopRun } from './agent'
import { closePopups, setupPopups } from './popupWindow'
import { registerIpc } from './ipc'
import { prefetchModels } from './models'
import { getOrchestratorCoordinator } from './orchestratorRuntime'
import { getProvidersStatus, resolveAgyBinary } from './providerAuth'
import { getProject, loadProject } from './settings'
import { loadProgression, useProjectFrom } from './progressionStore'
import { loadBosses, watchConversations } from './bosses'
import { setFirstChatStart } from './chats'
import { firstChatStart } from './startChoice'
import { loadTasks } from './tasks'
import { flushUsage, loadUsage } from './usage'
import { watchWindow } from './windowControls'

// Matches --bg in the renderer tokens, so the window never flashes white on load.
const WINDOW_BACKGROUND = '#0B132B'

// The window's frame. The page draws its own title bar (TitleBar): on Windows and Linux
// there is no system frame and the bar has its own window buttons; on macOS the traffic
// lights stay, inset into the bar.
const frameOptions: Electron.BrowserWindowConstructorOptions =
  process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' } : { frame: false }

function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function createWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    title: 'Mya',
    backgroundColor: WINDOW_BACKGROUND,
    show: false,
    ...frameOptions,
    ...windowIconOptions,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: is.dev
    }
  })

  // Hide the default menu bar on Windows and Linux. macOS keeps its app menu.
  if (process.platform !== 'darwin') {
    mainWindow.setMenuBarVisibility(false)
  }

  // The title bar redraws when the window is maximized, restored, focused, or blurred.
  watchWindow(mainWindow)

  let preloadFailed = false
  mainWindow.webContents.on('preload-error', (_, __, error) => {
    if (preloadFailed) return
    preloadFailed = true
    const detail = error.message.replace(/[\r\n]+/g, ' ').slice(0, 300)
    console.error(`[startup] Mya ${app.getVersion()} main preload failed: ${detail}`)
    dialog.showErrorBox(
      'Mya could not start',
      'The desktop bridge failed to load. See the startup log for details.'
    )
    app.quit()
  })

  mainWindow.on('ready-to-show', () => {
    if (!preloadFailed) mainWindow.show()
  })

  // Reloads preserve execution. Orderly app exit pauses in-progress missions.
  mainWindow.on('close', (event) => {
    if (process.platform === 'darwin' || shutdownComplete) return
    event.preventDefault()
    beginShutdown()
  })
  mainWindow.on('closed', () => {
    closePopups()
  })

  // Links never open inside the app. An http or https link opens in the system
  // browser; any other kind is dropped.
  mainWindow.webContents.setWindowOpenHandler((details) => {
    if (isWebUrl(details.url)) shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Nothing may navigate or redirect the app window away from the app. A reload of
  // the same page (development) is allowed; webviews are always blocked.
  const guardNavigation = (event: Electron.Event & { url: string }): void => {
    if (event.url === mainWindow.webContents.getURL()) return
    event.preventDefault()
    if (isWebUrl(event.url)) void shell.openExternal(event.url)
  }
  mainWindow.webContents.on('will-navigate', guardNavigation)
  mainWindow.webContents.on('will-redirect', guardNavigation)
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  // Load the dev server URL in development, the built file in production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return mainWindow
}

app.whenReady().then(async () => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron.app')

  // Deny all browser permission requests/checks (camera, microphone, geolocation, etc.).
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false)
  })
  session.defaultSession.setPermissionCheckHandler(() => false)

  // A packaged macOS app gets its icon from the bundle; in development the dock
  // would otherwise show the default Electron icon.
  if (is.dev && process.platform === 'darwin') {
    app.dock?.setIcon(appIcon)
  }

  // F12 toggles DevTools in development; Ctrl/Cmd+R is ignored in production.
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  await loadProject()
  try {
    const registry = await defaultAccountRegistry()
    const mig = await registry.migrateLegacyAuthOnce()
    if (mig.warning) console.warn('[accounts]', mig.warning)
    // Auto-register Antigravity CLI (agy) as a discoverable account when installed;
    // readiness starts unknown and updates asynchronously after probing.
    const agyBin = await resolveAgyBinary().catch(() => null)
    if (agyBin) {
      const geminiAccounts = await registry.listRecords('gemini')
      const hasAgyAccount = geminiAccounts.some((acc) => acc.connectionMethod === 'agy_keyring')
      if (!hasAgyAccount) {
        const created = await registry.createAccount({
          provider: 'gemini',
          label: 'Antigravity CLI',
          connectionMethod: 'agy_keyring',
          status: 'not_signed_in',
          subscriptionType: 'Antigravity (Global Keyring)',
          maxConcurrency: 1,
          setAsDefault: false
        })
        await registry.updateAccount(created.id, {
          hasCredential: false,
          installState: 'installed',
          authReadiness: 'unknown'
        })
        void probeAccountStatus(created.id)
          .then(() => {
            for (const win of BrowserWindow.getAllWindows()) {
              if (!win.isDestroyed()) win.webContents.send(IpcChannel.AccountsChanged)
            }
          })
          .catch(() => {})
      }
    }
  } catch (err) {
    console.error('[accounts] Legacy auth migration failed:', err instanceof Error ? err.message : err)
  }
  // Start loading the model list and provider login status now, so both are ready in
  // memory when the window opens.
  prefetchModels(getProject()?.path ?? null)
  void getProvidersStatus()
  // Tasks cut off when the app last closed become stopped before anything reads them.
  await loadTasks()
  await getOrchestratorCoordinator()
    .initFromStore()
    .catch((err) => console.error('[orchestrator] Could not load checkpoints:', err))
  // XP and achievements. A corrupt progression.json is kept aside and the app starts.
  useProjectFrom(() => getProject()?.path ?? null)
  await loadProgression()
  // Boss fights, and the user's boss packs (a broken pack is skipped and logged).
  await loadBosses()
  watchConversations()
  // A project with no chat yet makes its first chat on the first provider that is signed in.
  setFirstChatStart(firstChatStart)
  // The saved usage numbers come back first; the account is read on its own after that.
  await loadUsage()
  registerIpc()
  startAccount()
  setupPopups(createWindow())

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) setupPopups(createWindow())
  })
})

let shuttingDown = false
let shutdownComplete = false

function beginShutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  let deadline: ReturnType<typeof setTimeout> | undefined
  void Promise.race([
    Promise.allSettled([
      Promise.resolve().then(() => closePopups()),
      Promise.resolve().then(() => stopRun()),
      Promise.resolve().then(() => getOrchestratorCoordinator().pauseAllActive(4000)),
      Promise.resolve().then(() => flushUsage(2500))
    ]),
    new Promise<void>((done) => { deadline = setTimeout(done, 5000) })
  ]).finally(() => {
    if (deadline !== undefined) clearTimeout(deadline)
    shutdownComplete = true
    app.exit(0)
  })
}

app.on('before-quit', (event) => {
  if (shutdownComplete) return
  event.preventDefault()
  beginShutdown()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
