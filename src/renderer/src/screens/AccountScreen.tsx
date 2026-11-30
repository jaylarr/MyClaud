import { useRef, useState } from 'react'
import {
  WINDOW_NAMES,
  barView,
  limitAlerts,
  rowResetLine,
  showsUsage,
  spokenUsage,
  usagePanelNote,
  usageRows,
  valueText,
  valueTone,
  type AccountState,
  type UsageRow
} from '../../../shared/account'
import type { ProviderId } from '../../../shared/models'
import { can } from '../../../shared/providers'
import ProviderAccount from '../components/ProviderAccount'
import SegmentBar from '../components/SegmentBar'
import { useAccounts } from '../hooks/useAccounts'
import type { AccountStore } from '../hooks/useAccount'
import './AccountScreen.css'

const APP_NAME = 'Mya'

type AccountScreenProps = {
  store: AccountStore
  // The open chat's provider. A provider that reports no usage shows its own account instead.
  provider: ProviderId
  onOpenLogins: () => void
}

function UsageRowView({ row, now }: { row: UsageRow; now: number }): React.JSX.Element {
  const names = WINDOW_NAMES[row.id]
  return (
    <div
      role="group"
      aria-label={`${names.spoken}: ${spokenUsage(row)}`}
      className="account__usage-row"
    >
      <div className="account__usage-head">
        <span className="account__usage-name">{names.screen}</span>
        <span className={`account__usage-value account__usage-value--${valueTone(row)}`}>
          {valueText(row, false)}
        </span>
      </div>
      <SegmentBar view={barView(row, 20)} segments={20} size="screen" />
      <span className="account__usage-reset">{rowResetLine(row, now)}</span>
    </div>
  )
}

function Fields({ account }: { account: AccountState }): React.JSX.Element | null {
  if (account.kind === 'signed_in') {
    return (
      <>
        <dl className="account__fields">
          <div className="account__field">
            <dt>EMAIL</dt>
            <dd className="account__email">{account.email ?? 'Not reported'}</dd>
          </div>
          <div className="account__field">
            <dt>PLAN</dt>
            <dd>
              <span className="account__plan">{account.plan}</span>
            </dd>
          </div>
          <div className="account__field">
            <dt>SIGNED IN WITH</dt>
            <dd>{account.signedInWith}</dd>
          </div>
        </dl>
        <p className="account__note">
          To switch accounts, open a terminal, run <code>claude</code>, and use <code>/login</code>.{' '}
          {APP_NAME} picks up the new account on its next run.
        </p>
      </>
    )
  }
  if (account.kind === 'api_key') {
    return (
      <>
        <dl className="account__fields account__fields--two">
          <div className="account__field">
            <dt>SIGNED IN WITH</dt>
            <dd>{account.signedInWith}</dd>
          </div>
          <div className="account__field">
            <dt>PLAN</dt>
            <dd>{account.plan}</dd>
          </div>
        </dl>
        <p className="account__note">
          {account.provider
            ? "Session and weekly limits don't apply, so the USAGE panel is hidden."
            : "Session and weekly limits don't apply. Usage is billed per token in the Claude Console, so the USAGE panel is hidden."}
        </p>
      </>
    )
  }
  return null
}

// The ACCOUNT screen from designs/13-account.html and 13b-account-states.html: who the
// agents run as, and how much of the session and weekly limits is used. Reached from the
// meter at the bottom of the sidebar.
function AccountScreen({ store, provider, onOpenLogins }: AccountScreenProps): React.JSX.Element {
  // Codex and Gemini report no usage: the screen is that provider's account (from LOGINS), then a
  // line saying so. Claude's is below, unchanged.
  if (!can(provider, 'usage')) {
    return <ProviderAccount provider={provider} onOpenLogins={onOpenLogins} />
  }
  return <ClaudeAccount store={store} onOpenLogins={onOpenLogins} />
}

function ClaudeAccount({
  store,
  onOpenLogins
}: {
  store: AccountStore
  onOpenLogins: () => void
}): React.JSX.Element {
  const { data, now, checking, check } = store
  const { account } = data
  const accountsStore = useAccounts()
  const claudeAccounts = accountsStore.accounts.filter((a) => a.provider === 'claude')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const inspected =
    claudeAccounts.find((a) => a.id === selectedId) ??
    claudeAccounts.find((a) => a.isDefault) ??
    null
  const effectiveUsage =
    inspected && accountsStore.usageByAccount[inspected.id]
      ? accountsStore.usageByAccount[inspected.id]!
      : data.usage
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [checked, setChecked] = useState('')

  async function handleCheck(): Promise<void> {
    if (checking) return
    const next = await check()
    if (next === null || next.account.kind === 'unreadable') {
      setChecked("Couldn't read the account from Claude Code.")
    } else if (next.account.kind === 'signed_out') {
      setChecked('Still not signed in.')
    } else {
      setChecked('')
      // CHECK AGAIN is gone now, so focus moves to the heading.
      titleRef.current?.focus()
    }
  }

  const rows = usageRows(effectiveUsage, now)
  const alerts = limitAlerts(rows, now)
  const canCheck = account.kind === 'signed_out' || account.kind === 'unreadable'

  return (
    <section className="account" aria-labelledby="account-title">
      <header className="account__head">
        <h1 id="account-title" ref={titleRef} tabIndex={-1} className="account__title">
          ACCOUNT
        </h1>
        <p className="account__subtitle">
          The Claude Code sign-in every agent in {APP_NAME} runs on.
        </p>
      </header>

      <div className="account__panels">
        <section className="account__panel" aria-label="Account">
          <div className="account__panel-head">
            <h2 className="account__panel-title">ACCOUNT</h2>
          </div>
          {account.kind === 'loading' && (
            <p className="account__text account__text--muted">Reading the account.</p>
          )}
          {account.kind === 'unreadable' && (
            <p className="account__text">Couldn&apos;t read the account from Claude Code.</p>
          )}
          {account.kind === 'signed_out' && (
            <>
              <p className="account__text">
                Not signed in to Claude Code, so Claude chats and workers can&apos;t run.
              </p>
              <ol className="account__steps">
                <li>Open a terminal.</li>
                <li>
                  Run <code>claude</code> and sign in with your Claude account.
                </li>
                <li>Come back and press CHECK AGAIN.</li>
              </ol>
            </>
          )}
          <Fields account={account} />
          {canCheck && (
            <div className="account__check-row">
              <button
                type="button"
                className="button button--primary account__check"
                aria-disabled={checking}
                onClick={() => void handleCheck()}
              >
                {checking ? 'CHECKING' : 'CHECK AGAIN'}
              </button>
              <p className="account__status" role="status">
                {checked}
              </p>
            </div>
          )}
        </section>

        {showsUsage(account) && (
          <section className="account__panel" aria-label="Usage">
            <div className="account__panel-head">
              <h2 className="account__panel-title">USAGE</h2>
              {claudeAccounts.length > 1 && (
                <select
                  className="account__select"
                  aria-label="Account for usage"
                  value={inspected?.id ?? ''}
                  onChange={(e) => setSelectedId(e.target.value || null)}
                >
                  {claudeAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.label}
                      {acc.isDefault ? ' (default)' : ''}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="account__link"
                onClick={() =>
                  void window.mya.account.openUsagePage().catch((err: unknown) => {
                    console.error('Could not open the usage page:', err)
                  })
                }
              >
                VIEW DETAILS ON CLAUDE.AI &gt;
              </button>
            </div>
            {alerts.map((alert) => (
              <div key={alert.id} role="alert" className="account__alert">
                <span className="account__alert-mark" aria-hidden="true" />
                <span>
                  {alert.before}
                  {alert.time !== null && <strong>{alert.time}</strong>}
                  {alert.after}
                </span>
              </div>
            ))}
            {rows.map((row) => (
              <UsageRowView key={row.id} row={row} now={now} />
            ))}
            <p className="account__usage-note">{usagePanelNote(rows, now)}</p>
          </section>
        )}

        {showsUsage(account) && (
          <div className="account__legend">
            <span className="account__legend-item">
              <span className="account__swatch account__swatch--accent" />
              Under 80%
            </span>
            <span className="account__legend-item">
              <span className="account__swatch account__swatch--waiting" />
              80% and up
            </span>
            <span className="account__legend-item">
              <span className="account__swatch account__swatch--error" />
              Limit reached
            </span>
          </div>
        )}

        <section className="account__panel" aria-label="Other providers">
          <div className="account__panel-head">
            <h2 className="account__panel-title">OTHER PROVIDERS</h2>
            <button type="button" className="account__link" onClick={onOpenLogins}>
              MANAGE ON LOGINS &gt;
            </button>
          </div>
          <dl className="account__fields account__fields--two">
            {(['codex', 'gemini'] as const).map((pid) => {
              const list = accountsStore.accounts.filter((a) => a.provider === pid)
              const ready = list.filter(
                (a) => a.status === 'signed_in' || a.authReadiness === 'authenticated'
              )
              const label = pid === 'codex' ? 'CODEX' : 'GEMINI'
              return (
                <div key={pid} className="account__field">
                  <dt>{label}</dt>
                  <dd>
                    {ready.length > 0
                      ? `Ready (${ready.map((a) => a.label).join(', ')})`
                      : list.length > 0
                        ? `${list.length} account(s) — not signed in`
                        : 'No accounts connected'}
                  </dd>
                </div>
              )
            })}
          </dl>
        </section>
      </div>
    </section>
  )
}

export default AccountScreen
