import { useState } from 'react'
import type { AccountState } from '../../../shared/account'
import { connectionMethodsForProvider, type ConnectionMethod } from '../../../shared/accounts'
import type { ProviderId } from '../../../shared/models'
import { PROVIDERS, PROVIDER_ORDER } from '../../../shared/providers'
import AccountRow from '../components/AccountRow'
import ClaudeLoginCard from '../components/ClaudeLoginCard'
import LoginCard from '../components/LoginCard'
import { useAccounts } from '../hooks/useAccounts'
import { useProvidersStatus } from '../hooks/useProvidersStatus'
import './LoginsScreen.css'

const METHOD_OPTION_LABELS: Record<ConnectionMethod, string> = {
  claude_oauth: 'Claude Subscription (OAuth)',
  codex_oauth: 'ChatGPT Subscription (OAuth)',
  gemini_oauth: 'Google Workspace (OAuth)',
  agy_keyring: 'Antigravity CLI (Single Keyring Slot)',
  api_key: 'API Key (Pay-as-you-go · Vault)'
}

type LoginsScreenProps = {
  // The Claude Code login, read by ACCOUNT. LOGINS also shows multi-account pools.
  claude: AccountState
  onCheckClaude?: () => Promise<unknown>
}

function LoginsScreen({ claude, onCheckClaude }: LoginsScreenProps): React.JSX.Element {
  const { status, reading, refresh } = useProvidersStatus(true)
  const accountsStore = useAccounts()
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [addingFor, setAddingFor] = useState<ProviderId | null>(null)
  const [newLabel, setNewLabel] = useState('')
  const [newMethod, setNewMethod] = useState<ConnectionMethod>('codex_oauth')
  const [addError, setAddError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const handleRefreshStatus = async (): Promise<void> => {
    if (reading || refreshingAll) return
    setRefreshingAll(true)
    try {
      await Promise.all([
        refresh(true),
        window.mya.accounts.refreshAll().then(() => accountsStore.refresh()),
        onCheckClaude?.()
      ])
    } finally {
      setRefreshingAll(false)
    }
  }

  const openAddForm = (provider: ProviderId): void => {
    const methods = connectionMethodsForProvider(provider)
    setAddingFor(provider)
    setNewLabel('')
    setNewMethod(methods[0])
    setAddError(null)
  }

  const handleCreate = async (provider: ProviderId, e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    setAddError(null)
    setCreating(true)
    try {
      const res = await accountsStore.create({
        provider,
        label: newLabel,
        connectionMethod: newMethod
      })
      if (!res.ok) {
        setAddError(res.error ?? 'Could not add account.')
      } else {
        setAddingFor(null)
        setNewLabel('')
      }
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="logins">
      <header className="logins__head">
        <div>
          <h1 className="logins__title" tabIndex={-1}>
            LOGINS
          </h1>
          <p className="logins__subtitle">
            Connect multiple isolated accounts per provider or manage CLI installations.
          </p>
        </div>
        <button
          type="button"
          className="button button--secondary button--small"
          disabled={reading || refreshingAll}
          onClick={() => void handleRefreshStatus()}
        >
          {reading || refreshingAll ? 'REFRESHING...' : 'REFRESH STATUS'}
        </button>
      </header>

      <div className="logins__cards">
        {PROVIDER_ORDER.map((provider) => {
          const list = accountsStore.accounts.filter((acc) => acc.provider === provider)
          const methods = connectionMethodsForProvider(provider)
          return (
            <section key={provider} className="logins__pool" aria-label={`${PROVIDERS[provider].name} accounts`}>
              <div className="logins__pool-head">
                <h2 className="logins__pool-title">
                  {PROVIDERS[provider].name.toUpperCase()} ACCOUNTS ({list.length})
                </h2>
                <button
                  type="button"
                  className="button button--primary button--small"
                  onClick={() =>
                    addingFor === provider ? setAddingFor(null) : openAddForm(provider)
                  }
                >
                  {addingFor === provider ? 'CLOSE' : '+ ADD ACCOUNT'}
                </button>
              </div>

              {addingFor === provider && (
                <form className="logins__add-form" onSubmit={(e) => void handleCreate(provider, e)}>
                  <input
                    type="text"
                    className="logins__input"
                    placeholder="Account label (e.g. Work, Sub 2)"
                    value={newLabel}
                    onChange={(e) => setNewLabel(e.target.value)}
                    aria-label="New account label"
                  />
                  <select
                    className="logins__select"
                    value={newMethod}
                    onChange={(e) => setNewMethod(e.target.value as ConnectionMethod)}
                    aria-label="Connection method"
                  >
                    {methods.map((m) => (
                      <option key={m} value={m}>
                        {METHOD_OPTION_LABELS[m]}
                      </option>
                    ))}
                  </select>
                  <button type="submit" className="button button--primary button--small" disabled={creating}>
                    {creating ? 'ADDING...' : 'CREATE'}
                  </button>
                  {addError && (
                    <p className="logins__error" role="alert">
                      {addError}
                    </p>
                  )}
                </form>
              )}

              {list.length === 0 ? (
                <p className="logins__empty">
                  No isolated {PROVIDERS[provider].name} accounts connected yet. Click + ADD ACCOUNT to add one.
                </p>
              ) : (
                list.map((acc) => (
                  <AccountRow
                    key={acc.id}
                    account={acc}
                    authUrl={accountsStore.authUrls[acc.id]}
                    onSetDefault={accountsStore.setDefault}
                    onLoginOAuth={accountsStore.loginOAuth}
                    onCancelLogin={accountsStore.cancelLogin}
                    onSaveApiKey={accountsStore.saveApiKey}
                    onLogout={accountsStore.logout}
                    onProbe={accountsStore.probe}
                    onRename={accountsStore.rename}
                    onRemove={accountsStore.remove}
                  />
                ))
              )}
            </section>
          )
        })}

        <ClaudeLoginCard account={claude} />
        <LoginCard provider="codex" status={status?.codex ?? null} />
        <LoginCard provider="gemini" status={status?.gemini ?? null} />
      </div>
    </div>
  )
}

export default LoginsScreen
