import type { ProjectInfo, TaskSummary } from '../../../shared/ipc'
import type { ProviderId } from '../../../shared/models'
import type { MascotsTab } from '../screens/mascotsTabIds'
import type { Screen } from '../screens/types'

export type Crumb = {
  // The screen's name in capitals.
  screen: string
  // The item in view, or null for the screen alone. `rest` is the quieter tail, like the
  // project after a chat title. `provider` is the chat's: its glyph and name sit between the title
  // and the project.
  item: { main: string; rest: string | null; provider?: ProviderId } | null
}

const SCREEN_NAMES: Record<Screen, string> = {
  chat: 'CHAT',
  orchestrate: 'ORCHESTRATE',
  inbox: 'INBOX',
  agents: 'AGENTS',
  mascots: 'MASCOTS',
  achievements: 'ACHIEVEMENTS',
  logins: 'LOGINS',
  account: 'ACCOUNT'
}

// What the title bar's breadcrumb shows. On CHAT it is the open chat's title and its project; on INBOX with a thread open it is that thread's title (the heading its
// detail shows); on MASCOTS it is "Bosses" while the BOSSES tab is selected; anywhere else the
// screen name alone.
export function titleBarCrumb(
  screen: Screen,
  chatTitle: string,
  project: ProjectInfo | null,
  openTask: TaskSummary | null,
  mascotsTab: MascotsTab = 'mascots',
  provider: ProviderId | null = null
): Crumb {
  const name = SCREEN_NAMES[screen]
  if (screen === 'chat' && project) {
    return {
      screen: name,
      item: {
        main: chatTitle,
        rest: project.name,
        ...(provider ? { provider } : {})
      }
    }
  }
  if (screen === 'orchestrate' && project) {
    return { screen: name, item: { main: project.name, rest: null } }
  }
  if (screen === 'inbox' && openTask) {
    return { screen: name, item: { main: openTask.agent.name, rest: null } }
  }
  if (screen === 'mascots' && mascotsTab === 'bosses') {
    return { screen: name, item: { main: 'Bosses', rest: null } }
  }
  return { screen: name, item: null }
}
