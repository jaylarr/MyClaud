import { useState } from 'react'
import type {
  AuthReadiness,
  InstallState,
  PublicAccountView,
  RoleCapabilityKey
} from '../../../shared/accounts'
import type { AccountMutationResult } from '../../../shared/ipc'
import type { ProviderId } from '../../../shared/models'
import { useNow } from '../hooks/useNow'
import './AccountRow.css'

const METHOD_LABEL: Record<PublicAccountView['connectionMethod'], string> = {
  claude_oauth: 'CLAUDE OAUTH',
  codex_oauth: 'CHATGPT OAUTH',
  gemini_oauth: 'WORKSPACE OAUTH',
  agy_keyring: 'AGY KEYRING',
  api_key: 'API KEY'
}

const INSTALL_LABEL: Record<InstallState, string> = {
  installed: 'CLI OK',
  missing: 'CLI MISSING',
  unknown: 'CLI UNKNOWN'
}

const READINESS_LABEL: Record<AuthReadiness, string> = {
  authenticated: 'AUTH READY',
  unauthenticated: 'NOT SIGNED IN',
  expired: 'EXPIRED',
  keyring_unavailable: 'KEYRING UNAVAILABLE',
  quota_exhausted: 'QUOTA EXHAUSTED',
  error: 'AUTH ERROR',
  unknown: 'AUTH UNKNOWN'
}

const ROLE_LABELS: Record<RoleCapabilityKey, string> = {
  research_readonly: 'Read-only',
  workspace_edit: 'Edit files',
  workspace_edit_and_shell: 'Edit + Shell'
}

function formatCheckedAge(ts: number, now: number): string {
  const diff = Math.max(0, now - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

function formatCooldownEta(resetAt: number, now: number): string {
  const diff = resetAt - now
  if (diff <= 0) return 'resets soon'
  const mins = Math.ceil(diff / 60_000)
  if (mins < 60) return `resets in ${mins}m`
  const hrs = Math.floor(mins / 60)
  const rem = mins % 60
  return `resets in ${hrs}h ${rem}m`
}

type AccountRowProps = {
  account: PublicAccountView
  authUrl?: string
  onSetDefault: (provider: ProviderId, id: string) => Promise<{ ok: boolean; error?: string }>
  onLoginOAuth: (id: string) => Promise<AccountMutationResult>
  onCancelLogin: (id: string) => Promise<{ ok: boolean }>
  onSaveApiKey: (id: string, key: string) => Promise<AccountMutationResult>
  onLogout: (id: string) => Promise<AccountMutationResult>
  onProbe: (id: string) => Promise<AccountMutationResult>
  onRename: (id: string, label: string) => Promise<AccountMutationResult>
  onRemove: (id: string) => Promise<{ ok: boolean; error?: string }>
}

function AccountRow({
  account,
  authUrl,
  onSetDefault,
  onLoginOAuth,
  onCancelLogin,
  onSaveApiKey,
  onLogout,
  onProbe,
  onRename,
  onRemove
}: AccountRowProps): React.JSX.Element {
  const now = useNow()
  const [busy, setBusy] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [editingKey, setEditingKey] = useState(false)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [labelDraft, setLabelDraft] = useState(account.label)
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const rateLimited = Boolean(account.rateLimit && account.rateLimit.resetAt > now)
  const unsupportedCaps = account.capabilities
    ? Object.values(account.capabilities).filter((cap) => !cap.supported)
    : []

  const runAction = async (fn: () => Promise<{ ok: boolean; error?: string }>): Promise<void> => {
    setError(null)
    setBusy(true)
    try {
      const res = await fn()
      if (!res.ok && res.error) setError(res.error)
    } finally {
      setBusy(false)
    }
  }

  const handleOAuth = async (): Promise<void> => {
    setError(null)
    setSigningIn(true)
    try {
      const res = await onLoginOAuth(account.id)
      if (!res.ok && res.error) setError(res.error)
    } finally {
      setSigningIn(false)
    }
  }

  const handleSaveKey = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    await runAction(async () => {
      const res = await onSaveApiKey(account.id, apiKeyDraft)
      if (res.ok) {
        setApiKeyDraft('')
        setEditingKey(false)
      }
      return res
    })
  }

  const handleRename = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    await runAction(async () => {
      const res = await onRename(account.id, labelDraft)
      if (res.ok) setRenaming(false)
      return res
    })
  }

  const copySignInUrl = async (): Promise<void> => {
    if (!authUrl) return
    try {
      await navigator.clipboard.writeText(authUrl)
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
    } catch {
      setError('Could not copy sign-in link to clipboard.')
    }
  }

  return (
    <div className="acct-row">
      <div className="acct-row__top">
        <div className="acct-row__identity">
          <span
            className={`acct-row__dot acct-row__dot--${account.status}`}
            aria-label={`Status: ${account.status}`}
          />
          {renaming ? (
            <form className="acct-row__form" onSubmit={(e) => void handleRename(e)}>
              <input
                type="text"
                className="acct-row__input"
                value={labelDraft}
                onChange={(e) => setLabelDraft(e.target.value)}
                aria-label="Account label"
              />
              <button type="submit" className="button button--primary button--small" disabled={busy}>
                SAVE
              </button>
              <button
                type="button"
                className="button button--secondary button--small"
                onClick={() => {
                  setRenaming(false)
                  setLabelDraft(account.label)
                }}
              >
                CANCEL
              </button>
            </form>
          ) : (
            <span className="acct-row__label">{account.label}</span>
          )}
          <span
            className={`acct-row__badge ${account.billingKind === 'api_key' ? 'acct-row__badge--api' : ''}`}
          >
            {METHOD_LABEL[account.connectionMethod]}
          </span>
          {account.isDefault && (
            <span className="acct-row__badge acct-row__badge--default">DEFAULT</span>
          )}
          {account.installState && (
            <span
              className={`acct-row__badge ${
                account.installState === 'installed'
                  ? 'acct-row__badge--default'
                  : account.installState === 'missing'
                    ? 'acct-row__badge--api'
                    : ''
              }`}
            >
              {INSTALL_LABEL[account.installState]}
            </span>
          )}
          {account.authReadiness && (
            <span
              className={`acct-row__badge ${
                account.authReadiness === 'authenticated'
                  ? 'acct-row__badge--default'
                  : account.authReadiness !== 'unknown'
                    ? 'acct-row__badge--api'
                    : ''
              }`}
            >
              {READINESS_LABEL[account.authReadiness]}
            </span>
          )}
        </div>

        <div className="acct-row__actions">
          {!account.isDefault && (
            <button
              type="button"
              className="button button--secondary button--small"
              disabled={busy || signingIn}
              onClick={() => void runAction(() => onSetDefault(account.provider, account.id))}
            >
              MAKE DEFAULT
            </button>
          )}
          {account.connectionMethod !== 'api_key' ? (
            signingIn ? (
              <>
                <button
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => void onCancelLogin(account.id)}
                >
                  CANCEL SIGN-IN
                </button>
                {authUrl && (
                  <button
                    type="button"
                    className="button button--secondary button--small"
                    onClick={() => void copySignInUrl()}
                  >
                    {copiedUrl ? 'COPIED LINK' : 'COPY SIGN-IN LINK'}
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="button button--primary button--small"
                disabled={busy}
                onClick={() => void handleOAuth()}
              >
                {account.status === 'signed_in' ? 'RE-AUTH' : 'SIGN IN'}
              </button>
            )
          ) : (
            <button
              type="button"
              className="button button--primary button--small"
              disabled={busy}
              onClick={() => setEditingKey((v) => !v)}
            >
              {account.hasCredential ? 'REPLACE KEY' : 'ENTER KEY'}
            </button>
          )}
          <button
            type="button"
            className="button button--secondary button--small"
            disabled={busy || signingIn}
            onClick={() => void runAction(() => onProbe(account.id))}
          >
            CHECK
          </button>
          {!renaming && (
            <button
              type="button"
              className="button button--secondary button--small"
              disabled={busy || signingIn}
              onClick={() => {
                setLabelDraft(account.label)
                setRenaming(true)
              }}
            >
              RENAME
            </button>
          )}
          {account.status === 'signed_in' && (
            <button
              type="button"
              className="button button--secondary button--small"
              disabled={busy || signingIn}
              onClick={() => void runAction(() => onLogout(account.id))}
            >
              SIGN OUT
            </button>
          )}
          <button
            type="button"
            className="button button--secondary button--small"
            disabled={busy || signingIn}
            onClick={() => void runAction(() => onRemove(account.id))}
          >
            REMOVE
          </button>
        </div>
      </div>

      <div className="acct-row__meta">
        <span>Status: {account.status.replace(/_/g, ' ')}</span>
        {account.email && <span>Email: {account.email}</span>}
        {account.subscriptionType && <span>Plan: {account.subscriptionType}</span>}
        {account.org && <span>Org: {account.org}</span>}
        {account.keyHint && <span>Key: {account.keyHint}</span>}
        {account.binaryVersion && <span>CLI: {account.binaryVersion}</span>}
        <span>Concurrency: {account.maxConcurrency}</span>
        {typeof account.lastCheckedAt === 'number' && (
          <span>Checked: {formatCheckedAge(account.lastCheckedAt, now)}</span>
        )}
        {rateLimited && account.rateLimit && (
          <span>
            Cooldown: {formatCooldownEta(account.rateLimit.resetAt, now)}
            {account.rateLimit.message ? ` (${account.rateLimit.message})` : ''}
          </span>
        )}
      </div>

      {editingKey && (
        <form className="acct-row__form" onSubmit={(e) => void handleSaveKey(e)}>
          <input
            type="password"
            className="acct-row__input"
            placeholder="Paste API key..."
            value={apiKeyDraft}
            onChange={(e) => setApiKeyDraft(e.target.value)}
            aria-label="API Key"
          />
          <button type="submit" className="button button--primary button--small" disabled={busy}>
            SAVE TO VAULT
          </button>
          <button
            type="button"
            className="button button--secondary button--small"
            onClick={() => {
              setEditingKey(false)
              setApiKeyDraft('')
            }}
          >
            CANCEL
          </button>
        </form>
      )}

      {unsupportedCaps.length > 0 && (
        <div className="acct-row__error" role="status">
          Unsupported roles:{' '}
          {unsupportedCaps
            .map((cap) => `${ROLE_LABELS[cap.role]} (${cap.reason ?? 'unsupported'})`)
            .join(' · ')}
        </div>
      )}

      {account.lastProbeError && (
        <p className="acct-row__error" role="status">
          {account.lastProbeTimedOut
            ? `Probe timed out (previous status preserved): ${account.lastProbeError}`
            : `Last probe error: ${account.lastProbeError}`}
        </p>
      )}

      {(error ?? account.lastError) && (
        <p className="acct-row__error" role="alert">
          {error ?? account.lastError}
        </p>
      )}
    </div>
  )
}

export default AccountRow
