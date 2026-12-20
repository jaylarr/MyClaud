import { is } from '@electron-toolkit/utils'
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMethodSupportedForProvider } from '../shared/accounts'
import {
  parseOrchestratorPlanObject,
  type OrchestrationApproveOptions,
  type TaskTargetOverride
} from '../shared/orchestration'
import {
  IpcChannel,
  type AgentSendResult,
  type ChatHistory,
  type CliProviderId,
  type ModelChoiceResult,
  type ModelsResult,
  type ProjectInfo
} from '../shared/ipc'
import type { ProviderId } from '../shared/models'
import { accountData, checkAccount, openUsagePage } from './account'
import { getActiveRunState } from './agent'
import { getAgentRouting, parseAgentExecutionConfig, saveAgentRouting } from './agentRouting'
import {
  cancelAccountLogin,
  loginAccountOAuth,
  logoutAccount,
  probeAccountStatus,
  saveAccountApiKey
} from './accountAuth'
import { defaultAccountRegistry } from './accountRegistry'
import {
  chatsCreate,
  chatsStarts,
  chatsExport,
  chatsFork,
  chatsHistory,
  chatsList,
  chatsOpen,
  chatsPin,
  chatsRemove,
  chatsRename,
  chatsSearch
} from './chatActions'
import { openInEditor } from './editor'
import {
  cancelProviderInstall,
  cancelProviderLogin,
  getProvidersStatus,
  installProviderCli,
  loginProviderOAuth,
  logoutProvider,
  saveProviderApiKey
} from './providerAuth'
import { chatChoice, listModels, saveChoice } from './modelChoice'
import { clearModelsCache, prefetchModels } from './models'
import {
  defaultVerificationCommandsFor,
  getOrchestratorCoordinator,
  getWorkerCapabilityStore
} from './orchestratorRuntime'
import { normalizePath } from './pathMap'
import { checkVerificationProfile, importVerificationProfile, loadVerificationProfile } from './projectVerificationProfiles'
import { dropUsageForAccount, getAllUsageByAccount } from './usage'
import { registerWindowIpc } from './windowControls'
import { resolveWorkspaceIdentity } from './workerCapability'
import {
  addTheme,
  listThemes,
  removeTheme,
  renameTheme,
  setThemeChoice,
  themeChoices
} from './themes'
import { answerPermission, applyChoiceToRun, isRunning, sendMessage, stopRun } from './agent'
import { readPastedImages } from './pastedImages'
import {
  getDialogueAutoCollapse,
  getOpenInEditor,
  getPartyPanel,
  getPopups,
  getProject,
  getTestCommand,
  setDialogueAutoCollapse,
  setOpenInEditor,
  setPartyPanel,
  setTestCommand,
  setPopups,
  setProject
} from './settings'
import { isPopupWebContents, setPopupsEnabled, showTestPopup } from './popupWindow'
import { agentStats, agentsSummary } from './progression'
import { bossIdsInFights, dismissFight, fightFor, fightOn } from './bosses'
import {
  createBoss,
  dropBossPicks,
  listBosses,
  pickBackground,
  pickIdle,
  removeBoss,
  setBossInPool,
  sliceIdle,
  updateBoss
} from './bossPacks'
import { achievementsData, equip, markAllSeen } from './progressionStore'
import { clearFinishedTasks, getTask, listTasks, markTaskSeen, removeTask } from './tasks'
import { createAgent, listAgents, readAgent, removeAgent, updateAgent } from './agents'
import { discardIcon, pickIcon } from './agentIcons'
import {
  createMascot,
  discardSheet,
  dropSources,
  getActiveMascot,
  listMascots,
  pickSheet,
  removeMascot,
  resetDefaultMascot,
  setActiveMascot,
  sliceSheet,
  updateMascot
} from './mascots'

const STARTUP_CLAUDE_CONFIG_DIR = process.env['CLAUDE_CONFIG_DIR']?.trim() || null
const ALLOWED_ORCHESTRATION_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'auto'])

/**
 * Verifies that an IPC invoke event originated from the trusted top-level main
 * BrowserWindow frame (never a popup window, subframe, or unexpected origin).
 */
export function assertTrustedMainSender(event: IpcMainInvokeEvent): void {
  if (!event.sender || event.sender.isDestroyed()) {
    throw new Error('Untrusted IPC sender: webContents is destroyed.')
  }
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) {
    throw new Error('Untrusted IPC sender: unknown BrowserWindow.')
  }
  if (isPopupWebContents(event.sender)) {
    throw new Error('Untrusted IPC sender: popup window cannot invoke main IPC.')
  }
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Untrusted IPC sender: subframe invocation rejected.')
  }
  const rawUrl = event.senderFrame.url || event.sender.getURL()
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new Error('Untrusted IPC sender: invalid frame URL.')
  }
  const devRendererUrl = is.dev ? process.env['ELECTRON_RENDERER_URL'] : undefined
  if (devRendererUrl) {
    const devOrigin = new URL(devRendererUrl).origin
    if (parsedUrl.origin !== devOrigin || parsedUrl.pathname.toLowerCase().endsWith('/popup.html')) {
      throw new Error('Untrusted IPC sender: unexpected development origin or page.')
    }
    return
  }
  if (parsedUrl.protocol !== 'file:') {
    throw new Error('Untrusted IPC sender: non-file protocol rejected.')
  }
  let actualHtml: string
  try {
    actualHtml = resolve(fileURLToPath(parsedUrl))
  } catch {
    throw new Error('Untrusted IPC sender: invalid file URL.')
  }
  const expectedHtml = resolve(__dirname, '../renderer/index.html')
  const sameEntry =
    process.platform === 'win32'
      ? actualHtml.toLowerCase() === expectedHtml.toLowerCase()
      : actualHtml === expectedHtml
  if (!sameEntry) {
    throw new Error('Untrusted IPC sender: unexpected renderer entry.')
  }
}

function handleMain<Args extends unknown[], Result>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => Result
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedMainSender(event)
    return handler(event, ...(args as Args))
  })
}

function isInsideFolder(folder: string, target: string): boolean {
  const normFolder = process.platform === 'win32' ? resolve(folder).toLowerCase() : resolve(folder)
  const normTarget = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target)
  const rel = relative(normFolder, normTarget)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function validateAgentRoutingPath(rawPath: unknown): Promise<string | null> {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null
  const candidate = resolve(rawPath)
  if (extname(candidate).toLowerCase() !== '.md') return null

  const allowedRoots: string[] = []
  const project = getProject()
  if (project) {
    allowedRoots.push(resolve(project.path, '.claude', 'agents'))
  }
  allowedRoots.push(resolve(homedir(), '.claude', 'agents'))
  if (STARTUP_CLAUDE_CONFIG_DIR) {
    allowedRoots.push(resolve(STARTUP_CLAUDE_CONFIG_DIR, 'agents'))
  }

  for (const root of allowedRoots) {
    if (!isInsideFolder(root, candidate)) continue
    const [realRoot, realCandidate] = await Promise.all([
      realpath(root).catch(() => null),
      realpath(candidate).catch(() => null)
    ])
    if (realRoot && realCandidate && !isInsideFolder(realRoot, realCandidate)) {
      return null
    }
    return candidate
  }
  return null
}

function parseTaskOverrides(
  rawOverrides: unknown
): { ok: true; overrides: Record<string, TaskTargetOverride> } | { ok: false; error: string } {
  if (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides)) {
    return { ok: false, error: 'Invalid task overrides payload.' }
  }
  const cleaned: Record<string, TaskTargetOverride> = {}
  for (const [taskId, rawTarget] of Object.entries(rawOverrides as Record<string, unknown>)) {
    if (!rawTarget || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
      return { ok: false, error: `Invalid override for task "${taskId}".` }
    }
    const obj = rawTarget as Record<string, unknown>
    const entry: TaskTargetOverride = {}
    if ('provider' in obj && obj['provider'] !== undefined) {
      const prov = obj['provider']
      if (prov !== 'claude' && prov !== 'codex' && prov !== 'gemini') {
        return { ok: false, error: `Invalid provider override for task "${taskId}".` }
      }
      entry.provider = prov
    }
    if ('accountId' in obj) {
      if (
        obj['accountId'] !== null &&
        obj['accountId'] !== undefined &&
        typeof obj['accountId'] !== 'string'
      ) {
        return { ok: false, error: `Invalid accountId override for task "${taskId}".` }
      }
      entry.accountId =
        typeof obj['accountId'] === 'string' && obj['accountId'].trim()
          ? obj['accountId'].trim()
          : null
    }
    if ('modelId' in obj) {
      if (
        obj['modelId'] !== null &&
        obj['modelId'] !== undefined &&
        typeof obj['modelId'] !== 'string'
      ) {
        return { ok: false, error: `Invalid modelId override for task "${taskId}".` }
      }
      entry.modelId =
        typeof obj['modelId'] === 'string' && obj['modelId'].trim() ? obj['modelId'].trim() : null
    }
    if ('effort' in obj) {
      const rawEffort = obj['effort']
      if (rawEffort === null || rawEffort === undefined) {
        entry.effort = null
      } else if (typeof rawEffort === 'string') {
        const trimmed = rawEffort.trim()
        if (!trimmed) {
          entry.effort = null
        } else if (ALLOWED_ORCHESTRATION_EFFORTS.has(trimmed)) {
          entry.effort = trimmed
        } else {
          return { ok: false, error: `Invalid effort "${trimmed}" for task "${taskId}".` }
        }
      } else {
        return { ok: false, error: `Invalid effort override for task "${taskId}".` }
      }
    }
    cleaned[taskId] = entry
  }
  return { ok: true, overrides: cleaned }
}

function isApproveOptionsPayload(raw: Record<string, unknown>): boolean {
  if ('expectedPlanDigest' in raw || 'approvalRevision' in raw) return true
  if ('taskOverrides' in raw) {
    const candidate = raw['taskOverrides']
    if (candidate === undefined) return true
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      !(
        'provider' in candidate ||
        'accountId' in candidate ||
        'modelId' in candidate ||
        'effort' in candidate
      )
    ) {
      return true
    }
  }
  return false
}

function getOwnedOrchestrationRun(
  runId: unknown
): { ok: true; runId: string } | { ok: false; error: string } {
  if (typeof runId !== 'string' || !runId.trim()) {
    return { ok: false, error: 'Invalid orchestration run id.' }
  }
  const project = getProject()
  if (!project) {
    return { ok: false, error: 'No project is open.' }
  }
  const run = getOrchestratorCoordinator().getRun(runId)
  if (!run) {
    return { ok: false, error: `Orchestration run "${runId}" not found.` }
  }
  if (normalizePath(run.cwd) !== normalizePath(project.path)) {
    return { ok: false, error: 'Orchestration run does not belong to the open project.' }
  }
  return { ok: true, runId }
}

export function registerIpc(): void {
  registerWindowIpc()

  handleMain(IpcChannel.ProjectGet, (): ProjectInfo | null => getProject())

  handleMain(IpcChannel.ProjectOpen, async (event): Promise<ProjectInfo | null> => {
    // The run belongs to the open project; it cannot change under it.
    if (isRunning()) return null

    const window = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.OpenDialogOptions = {
      title: 'Open project',
      properties: ['openDirectory']
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0 || isRunning()) return null

    const previousProject = getProject()
    const opened = await setProject(result.filePaths[0])
    const capStore = getWorkerCapabilityStore()
    if (previousProject) {
      capStore.invalidateByWorkspace(await resolveWorkspaceIdentity(previousProject.path))
    }
    capStore.invalidateByWorkspace(await resolveWorkspaceIdentity(opened.path))
    // The new folder's model list starts loading now.
    prefetchModels(opened.path)
    if (await getOpenInEditor()) openInEditor(opened.path)
    return opened
  })

  // `call` is { scope, filePath } of an agent from the list; agent.ts checks it again.
  // `messageId` is the window's UUID for this message; agent.ts checks its shape.
  // `images` are pasted images as { bytes }; they are checked here. A message needs text
  // that is not blank or at least one image.
  handleMain(
    IpcChannel.AgentSend,
    async (
      event,
      prompt: unknown,
      call: unknown,
      messageId: unknown,
      images: unknown
    ): Promise<AgentSendResult> => {
      const pasted = readPastedImages(images)
      if (!pasted.ok) {
        return { ok: false, error: { code: 'invalid_image', message: pasted.message } }
      }
      if (typeof prompt !== 'string' || (prompt.trim() === '' && pasted.images.length === 0)) {
        return {
          ok: false,
          error: { code: 'invalid_prompt', message: 'The prompt must be non-empty text.' }
        }
      }
      const project = getProject()
      if (!project) {
        return { ok: false, error: { code: 'no_project', message: 'No project is open.' } }
      }
      return sendMessage(prompt, call, messageId, project.path, event.sender, pasted.images)
    }
  )

  handleMain(IpcChannel.AgentStop, (): void => {
    stopRun()
  })

  handleMain(
    IpcChannel.AgentPermission,
    (_event, permissionId: unknown, decision: unknown): { ok: boolean } => {
      if (typeof permissionId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
        return { ok: false }
      }
      return { ok: answerPermission(permissionId, decision) }
    }
  )

  // Agent files. Every handler validates its arguments again in agents.ts.
  handleMain(IpcChannel.AgentsList, () => listAgents())
  handleMain(IpcChannel.AgentsRead, (_event, filePath: unknown) => readAgent(filePath))
  handleMain(IpcChannel.AgentsCreate, (_event, draft: unknown) => createAgent(draft))
  handleMain(
    IpcChannel.AgentsUpdate,
    (_event, filePath: unknown, draft: unknown, modifiedTime: unknown) =>
      updateAgent(filePath, draft, modifiedTime)
  )
  handleMain(IpcChannel.AgentsRemove, (_event, filePath: unknown) => removeAgent(filePath))
  // The renderer never sends an icon path: main opens the picker itself.
  handleMain(IpcChannel.AgentsPickIcon, (event) =>
    pickIcon(BrowserWindow.fromWebContents(event.sender))
  )
  handleMain(IpcChannel.AgentsDiscardIcon, (_event, token: unknown) => {
    if (typeof token === 'string') discardIcon(token)
  })

  // Mascots. The renderer names a mascot by id only; mascots.ts checks every argument again.
  handleMain(IpcChannel.MascotsList, () => listMascots())
  handleMain(IpcChannel.MascotsGetActive, () => getActiveMascot())
  handleMain(IpcChannel.MascotsPickSheet, (event) =>
    pickSheet(BrowserWindow.fromWebContents(event.sender))
  )
  handleMain(IpcChannel.MascotsDiscardSheet, (_event, token: unknown) => {
    if (typeof token === 'string') discardSheet(token)
  })
  // The renderer sends a source token and numbers only; mascots.ts checks the slice again.
  handleMain(
    IpcChannel.MascotsSliceSheet,
    (_event, sourceToken: unknown, columns: unknown, rows: unknown, cells: unknown) =>
      sliceSheet(sourceToken, columns, rows, cells)
  )
  handleMain(IpcChannel.MascotsDropSources, () => dropSources())
  handleMain(IpcChannel.MascotsCreate, (_event, draft: unknown) => createMascot(draft))
  handleMain(IpcChannel.MascotsUpdate, (_event, id: unknown, draft: unknown) =>
    updateMascot(id, draft)
  )
  handleMain(IpcChannel.MascotsRemove, (_event, id: unknown) => removeMascot(id))
  handleMain(IpcChannel.MascotsResetDefault, () => resetDefaultMascot())
  handleMain(IpcChannel.MascotsSetActive, (_event, id: unknown) => setActiveMascot(id))

  // The open project's open chat: its saved conversation.
  handleMain(
    IpcChannel.ChatHistory,
    async (): Promise<ChatHistory> => chatsHistory(getProject()?.path ?? null)
  )

  // The open project's chats. The window names a chat by id only; chatActions.ts checks it.
  handleMain(IpcChannel.ChatsList, () => chatsList(getProject()?.path ?? null))
  handleMain(IpcChannel.ChatsOpen, (_event, id: unknown) =>
    chatsOpen(getProject()?.path ?? null, id)
  )
  handleMain(IpcChannel.ChatsCreate, (_event, provider: unknown, accountId: unknown) =>
    chatsCreate(getProject()?.path ?? null, provider, accountId)
  )
  handleMain(IpcChannel.ChatsStarts, () => chatsStarts(getProject()?.path ?? null))
  handleMain(IpcChannel.ChatsRename, (_event, id: unknown, title: unknown) =>
    chatsRename(getProject()?.path ?? null, id, title)
  )
  handleMain(IpcChannel.ChatsPin, (_event, id: unknown, pinned: unknown) =>
    chatsPin(getProject()?.path ?? null, id, pinned)
  )
  handleMain(IpcChannel.ChatsRemove, (_event, id: unknown) =>
    chatsRemove(getProject()?.path ?? null, id)
  )
  handleMain(IpcChannel.ChatsFork, (_event, id: unknown) =>
    chatsFork(getProject()?.path ?? null, id)
  )
  handleMain(IpcChannel.ChatsExport, (event, id: unknown) =>
    chatsExport(getProject()?.path ?? null, id, BrowserWindow.fromWebContents(event.sender))
  )
  handleMain(IpcChannel.ChatsSearch, (_event, query: unknown) =>
    chatsSearch(getProject()?.path ?? null, query)
  )

  // The chat's model and thinking choice, and the models the account can use. The
  // window names no folder: main uses the open project.
  const noProject = { ok: false, error: { message: 'No project is open.' } } as const
  handleMain(IpcChannel.ChatGetModelChoice, async (): Promise<ModelChoiceResult> => {
    const project = getProject()
    return project ? chatChoice(project.path) : noProject
  })
  handleMain(
    IpcChannel.ChatSetModelChoice,
    async (_event, change: unknown): Promise<ModelChoiceResult> => {
      const project = getProject()
      if (!project) return noProject
      const saved = await saveChoice(project.path, change)
      // During a run the pick applies from the next message.
      if (saved.ok) await applyChoiceToRun(saved.choice)
      return saved
    }
  )
  // Chat themes. The window names a theme by id only; themes.ts checks every id.
  handleMain(IpcChannel.ThemesList, () => listThemes())
  handleMain(IpcChannel.ThemesAdd, (event) =>
    addTheme(BrowserWindow.fromWebContents(event.sender))
  )
  handleMain(IpcChannel.ThemesRename, (_event, id: unknown, name: unknown) =>
    renameTheme(id, name)
  )
  handleMain(IpcChannel.ThemesRemove, (_event, id: unknown) =>
    removeTheme(id, getProject()?.path ?? null)
  )
  handleMain(IpcChannel.ThemesGetChoice, () => themeChoices(getProject()?.path ?? null))
  handleMain(IpcChannel.ThemesSetChoice, (_event, change: unknown) =>
    setThemeChoice(getProject()?.path ?? null, change)
  )

  handleMain(
    IpcChannel.ModelsList,
    async (_event, accountId?: unknown): Promise<ModelsResult> => {
      const project = getProject()
      const acct = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
      return project
        ? listModels(project.path, acct)
        : { ok: false, message: "Couldn't load the model list." }
    }
  )

  // Tasks. The renderer names a task by id only; tasks.ts checks it is one it knows.
  handleMain(IpcChannel.TasksList, () => listTasks(getProject()?.path ?? null))
  handleMain(IpcChannel.TasksGet, (_event, id: unknown) =>
    getTask(id, getProject()?.path ?? null)
  )
  handleMain(IpcChannel.TasksMarkSeen, (_event, id: unknown) => markTaskSeen(id))
  handleMain(IpcChannel.TasksRemove, (_event, id: unknown) => removeTask(id))
  handleMain(IpcChannel.TasksClearFinished, () =>
    clearFinishedTasks(getProject()?.path ?? null)
  )

  // The account and usage. None of these takes an argument from the window: the page
  // that opens is a fixed address in account.ts, and a read asks Claude Code only for
  // what it knows from starting up.
  handleMain(IpcChannel.AccountGet, () => accountData())
  handleMain(IpcChannel.AccountCheck, () => checkAccount())
  handleMain(IpcChannel.AccountOpenUsagePage, () => openUsagePage())

  // The party panel's open or rail choice, kept in settings.json.
  handleMain(IpcChannel.UiGetPartyPanel, () => getPartyPanel())
  handleMain(IpcChannel.UiSetPartyPanel, async (_event, mode: unknown) => {
    if (mode !== 'open' && mode !== 'rail') return { ok: false }
    try {
      await setPartyPanel(mode)
      return { ok: true }
    } catch (err) {
      console.error('Could not save settings:', err instanceof Error ? err.message : err)
      return { ok: false }
    }
  })

  // AUTO on the dialogue box (collapse while I scroll back), kept in settings.json.
  handleMain(IpcChannel.UiGetDialogueAutoCollapse, () => getDialogueAutoCollapse())
  handleMain(IpcChannel.UiSetDialogueAutoCollapse, async (_event, on: unknown) => {
    if (typeof on !== 'boolean') return { ok: false }
    try {
      await setDialogueAutoCollapse(on)
      return { ok: true }
    } catch (err) {
      console.error('Could not save settings:', err instanceof Error ? err.message : err)
      return { ok: false }
    }
  })

  // Popups on or off, kept in settings.json, and TEST POPUP.
  handleMain(IpcChannel.UiGetPopups, () => getPopups())
  handleMain(IpcChannel.UiSetPopups, async (_event, on: unknown) => {
    if (typeof on !== 'boolean') return { ok: false }
    // Takes effect at once, even if saving fails.
    setPopupsEnabled(on)
    try {
      await setPopups(on)
      return { ok: true }
    } catch (err) {
      console.error('Could not save settings:', err instanceof Error ? err.message : err)
      return { ok: false }
    }
  })
  handleMain(IpcChannel.UiTestPopup, () => showTestPopup())

  // Progression. The window names an agent by a listed file path only; progression.ts
  // checks it against the list, and equip checks the reward is unlocked.
  handleMain(IpcChannel.ProgressionAgentsSummary, () => agentsSummary())
  handleMain(IpcChannel.ProgressionAgentStats, (_event, filePath: unknown) =>
    agentStats(filePath)
  )
  handleMain(IpcChannel.ProgressionAchievements, () => achievementsData())
  handleMain(IpcChannel.ProgressionEquip, async (_event, change: unknown) => ({
    ok: await equip(change)
  }))
  handleMain(IpcChannel.ProgressionMarkSeen, () => markAllSeen())

  // Boss battles. The window never sends a path: main uses the open project and its
  // conversation. The test command is checked and trimmed in settings.ts.
  // The boss manager: ids, tokens, and numbers only. bossPacks.ts checks every field again and
  // builds every path itself.
  handleMain(IpcChannel.BossesList, async () => listBosses(await bossIdsInFights()))
  handleMain(IpcChannel.BossesPickIdle, (event) =>
    pickIdle(BrowserWindow.fromWebContents(event.sender))
  )
  handleMain(
    IpcChannel.BossesSliceIdle,
    (_event, sourceToken: unknown, columns: unknown, rows: unknown, cells: unknown) =>
      sliceIdle(sourceToken, columns, rows, cells)
  )
  handleMain(IpcChannel.BossesDropSources, () => dropBossPicks())
  handleMain(IpcChannel.BossesPickBackground, (event) =>
    pickBackground(BrowserWindow.fromWebContents(event.sender))
  )
  handleMain(IpcChannel.BossesCreate, (_event, draft: unknown) => createBoss(draft))
  handleMain(IpcChannel.BossesUpdate, (_event, id: unknown, draft: unknown) =>
    updateBoss(id, draft)
  )
  handleMain(IpcChannel.BossesRemove, (_event, id: unknown) => removeBoss(id))
  handleMain(IpcChannel.BossesSetInPool, (_event, id: unknown, on: unknown) =>
    setBossInPool(id, on)
  )
  handleMain(IpcChannel.BossesFight, () => fightFor(getProject()?.path ?? null))
  handleMain(IpcChannel.BossesFightOn, () => fightOn(getProject()?.path ?? null))
  handleMain(IpcChannel.BossesDismiss, () => dismissFight(getProject()?.path ?? null))
  handleMain(IpcChannel.BossesGetTestCommand, async () => {
    const project = getProject()
    return project ? getTestCommand(project.path) : ''
  })
  handleMain(IpcChannel.BossesSetTestCommand, async (_event, command: unknown) => {
    const project = getProject()
    if (!project) return { ok: false, command: '' }
    try {
      const saved = await setTestCommand(project.path, command)
      return saved === null ? { ok: false, command: '' } : { ok: true, command: saved }
    } catch (err) {
      console.error('Could not save settings:', err instanceof Error ? err.message : err)
      return { ok: false, command: '' }
    }
  })

  // OPEN IN EDITOR on or off, kept in settings.json. Takes effect on the next OPEN/CHANGE.
  handleMain(IpcChannel.UiGetOpenInEditor, () => getOpenInEditor())
  handleMain(IpcChannel.UiSetOpenInEditor, async (_event, on: unknown) => {
    if (typeof on !== 'boolean') return { ok: false }
    try {
      await setOpenInEditor(on)
      return { ok: true }
    } catch (err) {
      console.error('Could not save settings:', err instanceof Error ? err.message : err)
      return { ok: false }
    }
  })

  const isCliProvider = (v: unknown): v is CliProviderId => v === 'codex' || v === 'gemini'

  handleMain(IpcChannel.ProvidersStatus, (_event, force: unknown) =>
    getProvidersStatus(force === true)
  )
  handleMain(IpcChannel.ProvidersLoginOAuth, async (_event, provider: unknown) => {
    if (!isCliProvider(provider)) {
      return { ok: false, error: 'Unknown provider.', status: await getProvidersStatus() }
    }
    return loginProviderOAuth(provider)
  })
  handleMain(IpcChannel.ProvidersCancelLogin, (_event, provider: unknown) => {
    if (!isCliProvider(provider)) return { ok: false }
    return cancelProviderLogin(provider)
  })
  handleMain(
    IpcChannel.ProvidersSaveApiKey,
    async (_event, provider: unknown, apiKey: unknown) => {
      if (!isCliProvider(provider) || typeof apiKey !== 'string') {
        return {
          ok: false,
          error: 'Invalid provider or API key.',
          status: await getProvidersStatus()
        }
      }
      return saveProviderApiKey(provider, apiKey)
    }
  )
  handleMain(IpcChannel.ProvidersLogout, async (_event, provider: unknown) => {
    if (!isCliProvider(provider)) {
      return { ok: false, error: 'Unknown provider.', status: await getProvidersStatus() }
    }
    return logoutProvider(provider)
  })
  handleMain(IpcChannel.ProvidersInstallCli, async (event, provider: unknown) => {
    if (!isCliProvider(provider)) {
      return { ok: false, error: 'Unknown provider.', status: await getProvidersStatus() }
    }
    return installProviderCli(provider, (stage) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(IpcChannel.ProvidersInstallProgress, { provider, stage })
      }
    })
  })
  handleMain(IpcChannel.ProvidersCancelInstall, (_event, provider: unknown) => {
    if (!isCliProvider(provider)) return { ok: false }
    return cancelProviderInstall(provider)
  })

  const broadcastAccounts = (): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IpcChannel.AccountsChanged)
    }
  }
  const isProvider = (v: unknown): v is ProviderId =>
    v === 'claude' || v === 'codex' || v === 'gemini'

  handleMain(IpcChannel.AccountsList, async (_event, provider?: unknown) => {
    const registry = await defaultAccountRegistry()
    return registry.listAccounts(isProvider(provider) ? provider : undefined)
  })

  handleMain(IpcChannel.AccountsCreate, async (_event, raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Invalid account payload.' }
    }
    const input = raw as Record<string, unknown>
    if (!isProvider(input['provider'])) {
      return { ok: false, error: 'Unknown provider.' }
    }
    if (typeof input['connectionMethod'] !== 'string') {
      return { ok: false, error: 'Missing connection method.' }
    }
    if (!isMethodSupportedForProvider(input['provider'], input['connectionMethod'] as never)) {
      return { ok: false, error: 'Unsupported connection method for this provider.' }
    }
    try {
      const registry = await defaultAccountRegistry()
      const created = await registry.createAccount({
        provider: input['provider'],
        label: typeof input['label'] === 'string' ? input['label'] : '',
        connectionMethod: input['connectionMethod'] as never,
        maxConcurrency:
          typeof input['maxConcurrency'] === 'number' ? input['maxConcurrency'] : undefined,
        setAsDefault: input['setAsDefault'] === true
      })
      broadcastAccounts()
      return { ok: true, account: await registry.getPublicAccount(created.id) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not add account.' }
    }
  })

  handleMain(IpcChannel.AccountsRename, async (_event, accountId: unknown, label: unknown) => {
    if (typeof accountId !== 'string' || typeof label !== 'string') {
      return { ok: false, error: 'Invalid account or label.' }
    }
    try {
      const registry = await defaultAccountRegistry()
      await registry.updateAccount(accountId, { label })
      broadcastAccounts()
      return { ok: true, account: await registry.getPublicAccount(accountId) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not rename account.' }
    }
  })

  handleMain(IpcChannel.AccountsRemove, async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      return { ok: false, error: 'Invalid account id.' }
    }
    try {
      const registry = await defaultAccountRegistry()
      const ok = await registry.removeAccount(accountId)
      if (ok) {
        getWorkerCapabilityStore().invalidateByAccount(accountId)
        await dropUsageForAccount(accountId).catch(() => {})
        clearModelsCache()
        broadcastAccounts()
      }
      return { ok }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not remove account.' }
    }
  })

  handleMain(
    IpcChannel.AccountsSetDefault,
    async (_event, provider: unknown, accountId: unknown) => {
      if (!isProvider(provider) || typeof accountId !== 'string') {
        return { ok: false, error: 'Invalid provider or account.' }
      }
      try {
        const registry = await defaultAccountRegistry()
        await registry.setDefaultAccount(provider, accountId)
        clearModelsCache()
        broadcastAccounts()
        return { ok: true }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Could not set default account.'
        }
      }
    }
  )

  handleMain(IpcChannel.AccountsLoginOAuth, async (event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      return { ok: false, error: 'Invalid account id.' }
    }
    const res = await loginAccountOAuth(accountId, (url) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(IpcChannel.AccountsAuthUrl, { accountId, url })
      }
    })
    getWorkerCapabilityStore().invalidateByAccount(accountId)
    clearModelsCache()
    broadcastAccounts()
    return res
  })

  handleMain(IpcChannel.AccountsCancelLogin, (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) return { ok: false }
    return cancelAccountLogin(accountId)
  })

  handleMain(
    IpcChannel.AccountsSaveApiKey,
    async (_event, accountId: unknown, apiKey: unknown) => {
      if (typeof accountId !== 'string' || typeof apiKey !== 'string') {
        return { ok: false, error: 'Invalid account or API key.' }
      }
      const res = await saveAccountApiKey(accountId, apiKey)
      getWorkerCapabilityStore().invalidateByAccount(accountId)
      clearModelsCache()
      broadcastAccounts()
      return res
    }
  )

  handleMain(IpcChannel.AccountsLogout, async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      return { ok: false, error: 'Invalid account id.' }
    }
    const res = await logoutAccount(accountId)
    getWorkerCapabilityStore().invalidateByAccount(accountId)
    clearModelsCache()
    broadcastAccounts()
    return res
  })

  handleMain(IpcChannel.AccountsProbe, async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      return { ok: false, error: 'Invalid account id.' }
    }
    const res = await probeAccountStatus(accountId)
    broadcastAccounts()
    return res
  })

  handleMain(
    IpcChannel.AccountsProbeCapabilities,
    async (_event, accountId: unknown, workspacePath?: unknown) => {
      if (typeof accountId !== 'string' || !accountId.trim()) {
        return { ok: false, error: 'Invalid account id.' }
      }
      const registry = await defaultAccountRegistry()
      const existing = await registry.getAccount(accountId)
      if (!existing) {
        return { ok: false, error: `Account "${accountId}" was not found.` }
      }
      const capStore = getWorkerCapabilityStore()
      capStore.invalidateByAccount(accountId)
      const project = getProject()
      if (
        typeof workspacePath === 'string' &&
        workspacePath.trim() &&
        project &&
        normalizePath(workspacePath) === normalizePath(project.path)
      ) {
        capStore.invalidateByWorkspace(await resolveWorkspaceIdentity(project.path))
      }
      const res = await probeAccountStatus(accountId)
      broadcastAccounts()
      return res
    }
  )

  handleMain(IpcChannel.AccountsRefreshAll, async () => {
    const registry = await defaultAccountRegistry()
    const records = await registry.listRecords()
    await Promise.allSettled([
      checkAccount(),
      ...records.map((rec) => probeAccountStatus(rec.id))
    ])
    broadcastAccounts()
    return registry.listAccounts()
  })

  handleMain(IpcChannel.AccountsUsageAll, () => getAllUsageByAccount())

  handleMain(IpcChannel.RunsGetActiveState, (_event, chatId?: unknown) =>
    getActiveRunState(typeof chatId === 'string' ? chatId : null)
  )

  handleMain(IpcChannel.AgentRoutingGet, async (_event, filePath: unknown) => {
    const validPath = await validateAgentRoutingPath(filePath)
    if (!validPath) return null
    return getAgentRouting(validPath)
  })

  handleMain(IpcChannel.AgentRoutingSet, async (_event, filePath: unknown, config: unknown) => {
    const validPath = await validateAgentRoutingPath(filePath)
    if (!validPath) return { ok: false }
    const validated = config === null ? null : parseAgentExecutionConfig(config)
    if (config !== null && !validated) return { ok: false }
    try {
      await saveAgentRouting(validPath, validated)
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })

  handleMain(IpcChannel.OrchestrationSelectVerificationProfile, async (event) => {
    const project = getProject()
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!project || !window) return { ok: false, error: 'Open the project before choosing a verification file.' }
    const selection = await dialog.showOpenDialog(window, {
      title: 'Choose an independent Node verification harness',
      defaultPath: project.path,
      properties: ['openFile'],
      filters: [{ name: 'Node verification harness', extensions: ['mjs'] }]
    })
    if (selection.canceled || !selection.filePaths[0]) return { ok: true, profile: null }
    if (getProject()?.path !== project.path) return { ok: false, error: 'The active project changed.' }
    try {
      return { ok: true, profile: await importVerificationProfile(project.path, selection.filePaths[0]) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not import the verification file.' }
    }
  })

  handleMain(IpcChannel.OrchestrationStart, async (_event, raw: unknown) => {
    const project = getProject()
    if (!project) return { ok: false, error: 'No project is open.' }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Invalid orchestration request.' }
    }
    const input = raw as Record<string, unknown>
    const goal = typeof input['goal'] === 'string' ? input['goal'].trim() : ''
    const chatId =
      typeof input['chatId'] === 'string' && input['chatId'].trim()
        ? input['chatId'].trim()
        : 'default'

    let validatedPlan = undefined as ReturnType<typeof parseOrchestratorPlanObject> | undefined
    if (input['plan'] !== undefined && input['plan'] !== null) {
      validatedPlan = parseOrchestratorPlanObject(input['plan'], {
        id: '',
        goal: goal || 'Orchestration plan'
      })
      if (!validatedPlan) {
        return { ok: false, error: 'Invalid orchestration plan payload.' }
      }
    }

    let validatedConfig = undefined as ReturnType<typeof parseAgentExecutionConfig> | undefined
    if (input['orchestratorConfig'] !== undefined && input['orchestratorConfig'] !== null) {
      validatedConfig = parseAgentExecutionConfig(input['orchestratorConfig'])
      if (!validatedConfig) {
        return { ok: false, error: 'Invalid orchestrator execution configuration.' }
      }
    }

    let validatedWorkerConfig = undefined as ReturnType<typeof parseAgentExecutionConfig> | undefined
    if (input['workerDefaultConfig'] !== undefined && input['workerDefaultConfig'] !== null) {
      validatedWorkerConfig = parseAgentExecutionConfig(input['workerDefaultConfig'])
      if (!validatedWorkerConfig) {
        return { ok: false, error: 'Invalid executor execution configuration.' }
      }
    }

    if (!goal && !validatedPlan) {
      return { ok: false, error: 'Orchestration goal cannot be empty.' }
    }
    try {
      const defaultVerificationCommands = await defaultVerificationCommandsFor(project.path)
      const acceptanceProfile = input['verificationProfileId'] === undefined
        ? undefined
        : await loadVerificationProfile(project.path, input['verificationProfileId'])
      if (getProject()?.path !== project.path) return { ok: false, error: 'The active project changed.' }
      const state = getOrchestratorCoordinator().startRun({
        chatId,
        cwd: project.path,
        goal: goal || validatedPlan?.goal || 'Orchestration plan',
        ...(validatedPlan ? { plan: validatedPlan } : {}),
        ...(validatedConfig ? { orchestratorConfig: validatedConfig } : {}),
        ...(validatedWorkerConfig ? { workerDefaultConfig: validatedWorkerConfig } : {}),
        requireApproval: input['requireApproval'] === true,
        acceptanceProfile,
        defaultVerificationCommands
      })
      return { ok: true, state }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not start orchestration.'
      }
    }
  })

  handleMain(
    IpcChannel.OrchestrationApprove,
    async (_event, runId: unknown, rawOverridesOrOpts?: unknown) => {
      const owned = getOwnedOrchestrationRun(runId)
      if (!owned.ok) {
        return { ok: false, error: owned.error }
      }

      let opts: OrchestrationApproveOptions | undefined
      if (rawOverridesOrOpts !== undefined && rawOverridesOrOpts !== null) {
        if (typeof rawOverridesOrOpts !== 'object' || Array.isArray(rawOverridesOrOpts)) {
          return { ok: false, error: 'Invalid orchestration approval payload.' }
        }
        const obj = rawOverridesOrOpts as Record<string, unknown>
        if (isApproveOptionsPayload(obj)) {
          const parsedOpts: OrchestrationApproveOptions = {}
          if ('expectedPlanDigest' in obj && obj['expectedPlanDigest'] !== undefined) {
            if (typeof obj['expectedPlanDigest'] !== 'string' || !obj['expectedPlanDigest'].trim()) {
              return { ok: false, error: 'Invalid expectedPlanDigest.' }
            }
            parsedOpts.expectedPlanDigest = obj['expectedPlanDigest'].trim()
          }
          if ('approvalRevision' in obj && obj['approvalRevision'] !== undefined) {
            const rev = obj['approvalRevision']
            if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) {
              return { ok: false, error: 'Invalid approvalRevision.' }
            }
            parsedOpts.approvalRevision = rev
          }
          if ('taskOverrides' in obj && obj['taskOverrides'] !== undefined) {
            const parsedOverrides = parseTaskOverrides(obj['taskOverrides'])
            if (!parsedOverrides.ok) {
              return { ok: false, error: parsedOverrides.error }
            }
            parsedOpts.taskOverrides = parsedOverrides.overrides
          }
          opts = parsedOpts
        } else {
          const parsedOverrides = parseTaskOverrides(rawOverridesOrOpts)
          if (!parsedOverrides.ok) {
            return { ok: false, error: parsedOverrides.error }
          }
          opts = { taskOverrides: parsedOverrides.overrides }
        }
      }

      const run = getOrchestratorCoordinator().getRun(owned.runId)
      if (run?.acceptanceProfile) {
        try {
          await checkVerificationProfile(run.cwd, run.acceptanceProfile)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Review the verification profile.' }
        }
        const current = getOwnedOrchestrationRun(runId)
        if (!current.ok) return { ok: false, error: current.error }
      }
      return getOrchestratorCoordinator().approveRunChecked(owned.runId, opts)
    }
  )

  handleMain(IpcChannel.OrchestrationPromoteStaged, async (_event, runId: unknown) => {
    const owned = getOwnedOrchestrationRun(runId)
    if (!owned.ok) return { ok: false, error: owned.error }
    return getOrchestratorCoordinator().promoteStagedRun(owned.runId)
  })

  handleMain(IpcChannel.OrchestrationDiscardStaged, async (_event, runId: unknown) => {
    const owned = getOwnedOrchestrationRun(runId)
    if (!owned.ok) return { ok: false, error: owned.error }
    return getOrchestratorCoordinator().discardStagedRun(owned.runId)
  })

  handleMain(IpcChannel.OrchestrationResume, async (_event, runId: unknown) => {
    const owned = getOwnedOrchestrationRun(runId)
    if (!owned.ok) return null
    return getOrchestratorCoordinator().resumeRun(owned.runId)
  })

  handleMain(IpcChannel.OrchestrationPause, async (_event, runId: unknown) => {
    const owned = getOwnedOrchestrationRun(runId)
    if (!owned.ok) return { ok: false, error: owned.error }
    try {
      return { ok: await getOrchestratorCoordinator().pauseRun(owned.runId, 4000) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not pause the mission.' }
    }
  })

  handleMain(IpcChannel.OrchestrationCancel, async (_event, runId: unknown) => {
    const owned = getOwnedOrchestrationRun(runId)
    if (!owned.ok) return { ok: false }
    return { ok: await getOrchestratorCoordinator().cancelRunAsync(owned.runId, 4000) }
  })

  handleMain(IpcChannel.OrchestrationList, (_event, chatId?: unknown) => {
    const runs = getOrchestratorCoordinator().listRuns(
      typeof chatId === 'string' ? chatId : undefined
    )
    const project = getProject()
    if (!project) return runs
    const projectKey = normalizePath(project.path)
    return runs.filter((run) => normalizePath(run.cwd) === projectKey)
  })

  handleMain(IpcChannel.OrchestrationGet, (_event, runId: unknown) => {
    const owned = getOwnedOrchestrationRun(runId)
    if (!owned.ok) return null
    return getOrchestratorCoordinator().getRun(owned.runId)
  })
}
