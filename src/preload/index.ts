import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { AccountData } from '../shared/account'
import type { UnlockNotice } from '../shared/achievements'
import type { FightEvent } from '../shared/bosses'
import type { OrchestrationRunState } from '../shared/orchestration'
import {
  IpcChannel,
  type AgentEvent,
  type InstallProgress,
  type MyaApi,
  type PopupOpenTarget,
  type WindowState
} from '../shared/ipc'

// The only API the renderer gets. ipcRenderer itself is never exposed.
const api: MyaApi = {
  project: {
    get: () => ipcRenderer.invoke(IpcChannel.ProjectGet),
    open: () => ipcRenderer.invoke(IpcChannel.ProjectOpen)
  },
  agent: {
    send: (prompt, call, messageId, images) =>
      ipcRenderer.invoke(IpcChannel.AgentSend, prompt, call ?? null, messageId, images ?? []),
    stop: () => ipcRenderer.invoke(IpcChannel.AgentStop),
    answerPermission: (permissionId, decision) =>
      ipcRenderer.invoke(IpcChannel.AgentPermission, permissionId, decision),
    getActiveState: (chatId) => ipcRenderer.invoke(IpcChannel.RunsGetActiveState, chatId),
    onEvent: (callback) => {
      const listener = (_event: IpcRendererEvent, agentEvent: AgentEvent): void =>
        callback(agentEvent)
      ipcRenderer.on(IpcChannel.AgentEvent, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.AgentEvent, listener)
      }
    }
  },
  agents: {
    list: () => ipcRenderer.invoke(IpcChannel.AgentsList),
    read: (filePath) => ipcRenderer.invoke(IpcChannel.AgentsRead, filePath),
    create: (draft) => ipcRenderer.invoke(IpcChannel.AgentsCreate, draft),
    update: (filePath, draft, modifiedTime) =>
      ipcRenderer.invoke(IpcChannel.AgentsUpdate, filePath, draft, modifiedTime),
    remove: (filePath) => ipcRenderer.invoke(IpcChannel.AgentsRemove, filePath),
    pickIcon: () => ipcRenderer.invoke(IpcChannel.AgentsPickIcon),
    discardIcon: (token) => ipcRenderer.invoke(IpcChannel.AgentsDiscardIcon, token)
  },
  mascots: {
    list: () => ipcRenderer.invoke(IpcChannel.MascotsList),
    getActive: () => ipcRenderer.invoke(IpcChannel.MascotsGetActive),
    pickSheet: () => ipcRenderer.invoke(IpcChannel.MascotsPickSheet),
    discardSheet: (token) => ipcRenderer.invoke(IpcChannel.MascotsDiscardSheet, token),
    sliceSheet: (sourceToken, columns, rows, cells) =>
      ipcRenderer.invoke(IpcChannel.MascotsSliceSheet, sourceToken, columns, rows, cells),
    dropSources: () => ipcRenderer.invoke(IpcChannel.MascotsDropSources),
    create: (draft) => ipcRenderer.invoke(IpcChannel.MascotsCreate, draft),
    update: (id, draft) => ipcRenderer.invoke(IpcChannel.MascotsUpdate, id, draft),
    remove: (id) => ipcRenderer.invoke(IpcChannel.MascotsRemove, id),
    resetDefault: () => ipcRenderer.invoke(IpcChannel.MascotsResetDefault),
    setActive: (id) => ipcRenderer.invoke(IpcChannel.MascotsSetActive, id),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on(IpcChannel.MascotsChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.MascotsChanged, listener)
      }
    }
  },
  chat: {
    history: () => ipcRenderer.invoke(IpcChannel.ChatHistory),
    getModelChoice: () => ipcRenderer.invoke(IpcChannel.ChatGetModelChoice),
    setModelChoice: (change) => ipcRenderer.invoke(IpcChannel.ChatSetModelChoice, change)
  },
  chats: {
    list: () => ipcRenderer.invoke(IpcChannel.ChatsList),
    open: (id) => ipcRenderer.invoke(IpcChannel.ChatsOpen, id),
    create: (provider, accountId) => ipcRenderer.invoke(IpcChannel.ChatsCreate, provider, accountId),
    starts: () => ipcRenderer.invoke(IpcChannel.ChatsStarts),
    rename: (id, title) => ipcRenderer.invoke(IpcChannel.ChatsRename, id, title),
    pin: (id, pinned) => ipcRenderer.invoke(IpcChannel.ChatsPin, id, pinned),
    remove: (id) => ipcRenderer.invoke(IpcChannel.ChatsRemove, id),
    fork: (id) => ipcRenderer.invoke(IpcChannel.ChatsFork, id),
    export: (id) => ipcRenderer.invoke(IpcChannel.ChatsExport, id),
    search: (query) => ipcRenderer.invoke(IpcChannel.ChatsSearch, query),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on(IpcChannel.ChatsChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.ChatsChanged, listener)
      }
    }
  },
  models: {
    list: (accountId) => ipcRenderer.invoke(IpcChannel.ModelsList, accountId)
  },
  themes: {
    list: () => ipcRenderer.invoke(IpcChannel.ThemesList),
    add: () => ipcRenderer.invoke(IpcChannel.ThemesAdd),
    rename: (id, name) => ipcRenderer.invoke(IpcChannel.ThemesRename, id, name),
    remove: (id) => ipcRenderer.invoke(IpcChannel.ThemesRemove, id),
    getChoice: () => ipcRenderer.invoke(IpcChannel.ThemesGetChoice),
    setChoice: (change) => ipcRenderer.invoke(IpcChannel.ThemesSetChoice, change)
  },
  tasks: {
    list: () => ipcRenderer.invoke(IpcChannel.TasksList),
    get: (taskId) => ipcRenderer.invoke(IpcChannel.TasksGet, taskId),
    markSeen: (taskId) => ipcRenderer.invoke(IpcChannel.TasksMarkSeen, taskId),
    remove: (taskId) => ipcRenderer.invoke(IpcChannel.TasksRemove, taskId),
    clearFinished: () => ipcRenderer.invoke(IpcChannel.TasksClearFinished),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on(IpcChannel.TasksChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.TasksChanged, listener)
      }
    }
  },
  account: {
    get: () => ipcRenderer.invoke(IpcChannel.AccountGet),
    check: () => ipcRenderer.invoke(IpcChannel.AccountCheck),
    onChange: (callback) => {
      const listener = (_event: IpcRendererEvent, data: AccountData): void => callback(data)
      ipcRenderer.on(IpcChannel.AccountChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.AccountChanged, listener)
      }
    },
    openUsagePage: () => ipcRenderer.invoke(IpcChannel.AccountOpenUsagePage)
  },
  window: {
    minimize: () => ipcRenderer.invoke(IpcChannel.WindowMinimize),
    toggleMaximize: (source) => ipcRenderer.invoke(IpcChannel.WindowToggleMaximize, source),
    close: () => ipcRenderer.invoke(IpcChannel.WindowClose),
    getState: () => ipcRenderer.invoke(IpcChannel.WindowGetState),
    onState: (callback) => {
      const listener = (_event: IpcRendererEvent, state: WindowState): void => callback(state)
      ipcRenderer.on(IpcChannel.WindowState, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.WindowState, listener)
      }
    }
  },
  ui: {
    getPartyPanel: () => ipcRenderer.invoke(IpcChannel.UiGetPartyPanel),
    setPartyPanel: (mode) => ipcRenderer.invoke(IpcChannel.UiSetPartyPanel, mode),
    getDialogueAutoCollapse: () => ipcRenderer.invoke(IpcChannel.UiGetDialogueAutoCollapse),
    setDialogueAutoCollapse: (on) => ipcRenderer.invoke(IpcChannel.UiSetDialogueAutoCollapse, on),
    getPopups: () => ipcRenderer.invoke(IpcChannel.UiGetPopups),
    setPopups: (on) => ipcRenderer.invoke(IpcChannel.UiSetPopups, on),
    testPopup: () => ipcRenderer.invoke(IpcChannel.UiTestPopup),
    getOpenInEditor: () => ipcRenderer.invoke(IpcChannel.UiGetOpenInEditor),
    setOpenInEditor: (on) => ipcRenderer.invoke(IpcChannel.UiSetOpenInEditor, on),
    onOpen: (callback) => {
      const listener = (_event: IpcRendererEvent, target: PopupOpenTarget): void => callback(target)
      ipcRenderer.on(IpcChannel.UiOpen, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.UiOpen, listener)
      }
    }
  },
  progression: {
    agentStats: (filePath) => ipcRenderer.invoke(IpcChannel.ProgressionAgentStats, filePath),
    agentsSummary: () => ipcRenderer.invoke(IpcChannel.ProgressionAgentsSummary),
    achievements: () => ipcRenderer.invoke(IpcChannel.ProgressionAchievements),
    equip: (change) => ipcRenderer.invoke(IpcChannel.ProgressionEquip, change),
    markAchievementsSeen: () => ipcRenderer.invoke(IpcChannel.ProgressionMarkSeen),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on(IpcChannel.ProgressionChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.ProgressionChanged, listener)
      }
    },
    onUnlocked: (callback) => {
      const listener = (_event: IpcRendererEvent, notice: UnlockNotice): void => callback(notice)
      ipcRenderer.on(IpcChannel.ProgressionUnlocked, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.ProgressionUnlocked, listener)
      }
    }
  },
  bosses: {
    list: () => ipcRenderer.invoke(IpcChannel.BossesList),
    pickIdle: () => ipcRenderer.invoke(IpcChannel.BossesPickIdle),
    sliceIdle: (sourceToken, columns, rows, cells) =>
      ipcRenderer.invoke(IpcChannel.BossesSliceIdle, sourceToken, columns, rows, cells),
    dropSources: () => ipcRenderer.invoke(IpcChannel.BossesDropSources),
    pickBackground: () => ipcRenderer.invoke(IpcChannel.BossesPickBackground),
    create: (draft) => ipcRenderer.invoke(IpcChannel.BossesCreate, draft),
    update: (id, draft) => ipcRenderer.invoke(IpcChannel.BossesUpdate, id, draft),
    remove: (id) => ipcRenderer.invoke(IpcChannel.BossesRemove, id),
    setInPool: (id, on) => ipcRenderer.invoke(IpcChannel.BossesSetInPool, id, on),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on(IpcChannel.BossesChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.BossesChanged, listener)
      }
    },
    fight: () => ipcRenderer.invoke(IpcChannel.BossesFight),
    onFight: (callback) => {
      const listener = (_event: IpcRendererEvent, fight: FightEvent): void => callback(fight)
      ipcRenderer.on(IpcChannel.BossesFightEvent, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.BossesFightEvent, listener)
      }
    },
    fightOn: () => ipcRenderer.invoke(IpcChannel.BossesFightOn),
    dismiss: () => ipcRenderer.invoke(IpcChannel.BossesDismiss),
    getTestCommand: () => ipcRenderer.invoke(IpcChannel.BossesGetTestCommand),
    setTestCommand: (command) => ipcRenderer.invoke(IpcChannel.BossesSetTestCommand, command)
  },
  providers: {
    status: (force) => ipcRenderer.invoke(IpcChannel.ProvidersStatus, force === true),
    loginOAuth: (provider) => ipcRenderer.invoke(IpcChannel.ProvidersLoginOAuth, provider),
    cancelLogin: (provider) => ipcRenderer.invoke(IpcChannel.ProvidersCancelLogin, provider),
    saveApiKey: (provider, apiKey) =>
      ipcRenderer.invoke(IpcChannel.ProvidersSaveApiKey, provider, apiKey),
    logout: (provider) => ipcRenderer.invoke(IpcChannel.ProvidersLogout, provider),
    installCli: (provider) => ipcRenderer.invoke(IpcChannel.ProvidersInstallCli, provider),
    cancelInstall: (provider) => ipcRenderer.invoke(IpcChannel.ProvidersCancelInstall, provider),
    onInstallProgress: (callback) => {
      const listener = (_event: IpcRendererEvent, progress: InstallProgress): void =>
        callback(progress)
      ipcRenderer.on(IpcChannel.ProvidersInstallProgress, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.ProvidersInstallProgress, listener)
      }
    }
  },
  accounts: {
    list: (provider) => ipcRenderer.invoke(IpcChannel.AccountsList, provider),
    create: (input) => ipcRenderer.invoke(IpcChannel.AccountsCreate, input),
    rename: (accountId, label) => ipcRenderer.invoke(IpcChannel.AccountsRename, accountId, label),
    remove: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsRemove, accountId),
    setDefault: (provider, accountId) =>
      ipcRenderer.invoke(IpcChannel.AccountsSetDefault, provider, accountId),
    loginOAuth: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsLoginOAuth, accountId),
    cancelLogin: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsCancelLogin, accountId),
    saveApiKey: (accountId, apiKey) =>
      ipcRenderer.invoke(IpcChannel.AccountsSaveApiKey, accountId, apiKey),
    logout: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsLogout, accountId),
    probe: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsProbe, accountId),
    probeCapabilities: (accountId, workspacePath) =>
      ipcRenderer.invoke(IpcChannel.AccountsProbeCapabilities, accountId, workspacePath),
    refreshAll: () => ipcRenderer.invoke(IpcChannel.AccountsRefreshAll),
    usageAll: () => ipcRenderer.invoke(IpcChannel.AccountsUsageAll),
    onChanged: (callback) => {
      const listener = (): void => callback()
      ipcRenderer.on(IpcChannel.AccountsChanged, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.AccountsChanged, listener)
      }
    },
    onAuthUrl: (callback) => {
      const listener = (
        _event: IpcRendererEvent,
        payload: { accountId: string; url: string }
      ): void => callback(payload)
      ipcRenderer.on(IpcChannel.AccountsAuthUrl, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.AccountsAuthUrl, listener)
      }
    }
  },
  orchestration: {
    start: (input) => ipcRenderer.invoke(IpcChannel.OrchestrationStart, input),
    selectVerificationProfile: () => ipcRenderer.invoke(IpcChannel.OrchestrationSelectVerificationProfile),
    approve: (runId, taskOverridesOrOpts) =>
      ipcRenderer.invoke(IpcChannel.OrchestrationApprove, runId, taskOverridesOrOpts),
    resume: (runId) => ipcRenderer.invoke(IpcChannel.OrchestrationResume, runId),
    pause: (runId) => ipcRenderer.invoke(IpcChannel.OrchestrationPause, runId),
    cancel: (runId) => ipcRenderer.invoke(IpcChannel.OrchestrationCancel, runId),
    promoteStaged: (runId) => ipcRenderer.invoke(IpcChannel.OrchestrationPromoteStaged, runId),
    discardStaged: (runId) => ipcRenderer.invoke(IpcChannel.OrchestrationDiscardStaged, runId),
    list: (chatId) => ipcRenderer.invoke(IpcChannel.OrchestrationList, chatId),
    get: (runId) => ipcRenderer.invoke(IpcChannel.OrchestrationGet, runId),
    onEvent: (callback) => {
      const listener = (_event: IpcRendererEvent, state: OrchestrationRunState): void =>
        callback(state)
      ipcRenderer.on(IpcChannel.OrchestrationEvent, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.OrchestrationEvent, listener)
      }
    }
  },
  agentRouting: {
    get: (filePath) => ipcRenderer.invoke(IpcChannel.AgentRoutingGet, filePath),
    set: (filePath, config) => ipcRenderer.invoke(IpcChannel.AgentRoutingSet, filePath, config)
  }
}

contextBridge.exposeInMainWorld('mya', api)
