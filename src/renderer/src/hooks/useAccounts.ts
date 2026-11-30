import { useCallback, useEffect, useState } from 'react'
import type { UsageData } from '../../../shared/account'
import type { ConnectionMethod, PublicAccountView } from '../../../shared/accounts'
import type { AccountMutationResult } from '../../../shared/ipc'
import type { ProviderId } from '../../../shared/models'

export type AccountsStore = {
  accounts: PublicAccountView[]
  usageByAccount: Record<string, UsageData>
  authUrls: Record<string, string>
  loading: boolean
  refresh: () => Promise<void>
  create: (input: {
    provider: ProviderId
    label: string
    connectionMethod: ConnectionMethod
    setAsDefault?: boolean
  }) => Promise<AccountMutationResult>
  rename: (accountId: string, label: string) => Promise<AccountMutationResult>
  remove: (accountId: string) => Promise<{ ok: boolean; error?: string }>
  setDefault: (provider: ProviderId, accountId: string) => Promise<{ ok: boolean; error?: string }>
  loginOAuth: (accountId: string) => Promise<AccountMutationResult>
  cancelLogin: (accountId: string) => Promise<{ ok: boolean }>
  saveApiKey: (accountId: string, apiKey: string) => Promise<AccountMutationResult>
  logout: (accountId: string) => Promise<AccountMutationResult>
  probe: (accountId: string) => Promise<AccountMutationResult>
}

export function useAccounts(): AccountsStore {
  const [accounts, setAccounts] = useState<PublicAccountView[]>([])
  const [usageByAccount, setUsageByAccount] = useState<Record<string, UsageData>>({})
  const [authUrls, setAuthUrls] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    try {
      const [list, usage] = await Promise.all([
        window.mya.accounts.list(),
        window.mya.accounts.usageAll()
      ])
      setAccounts(list)
      setUsageByAccount(usage)
    } catch (err) {
      console.error('Could not load accounts:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    void Promise.all([window.mya.accounts.list(), window.mya.accounts.usageAll()])
      .then(([list, usage]) => {
        if (!active) return
        setAccounts(list)
        setUsageByAccount(usage)
      })
      .catch((err) => console.error('Could not load accounts:', err))
      .finally(() => {
        if (active) setLoading(false)
      })
    const offChanged = window.mya.accounts.onChanged(() => {
      void refresh()
    })
    const offUrl = window.mya.accounts.onAuthUrl(({ accountId, url }) => {
      setAuthUrls((cur) => ({ ...cur, [accountId]: url }))
    })
    return () => {
      active = false
      offChanged()
      offUrl()
    }
  }, [refresh])

  const create = useCallback(
    async (input: {
      provider: ProviderId
      label: string
      connectionMethod: ConnectionMethod
      setAsDefault?: boolean
    }) => {
      const res = await window.mya.accounts.create(input)
      await refresh()
      return res
    },
    [refresh]
  )

  const rename = useCallback(
    async (accountId: string, label: string) => {
      const res = await window.mya.accounts.rename(accountId, label)
      await refresh()
      return res
    },
    [refresh]
  )

  const remove = useCallback(
    async (accountId: string) => {
      const res = await window.mya.accounts.remove(accountId)
      await refresh()
      return res
    },
    [refresh]
  )

  const setDefault = useCallback(
    async (provider: ProviderId, accountId: string) => {
      const res = await window.mya.accounts.setDefault(provider, accountId)
      await refresh()
      return res
    },
    [refresh]
  )

  const loginOAuth = useCallback(
    async (accountId: string) => {
      const res = await window.mya.accounts.loginOAuth(accountId)
      if (res.ok) {
        setAuthUrls((cur) => {
          const next = { ...cur }
          delete next[accountId]
          return next
        })
      }
      await refresh()
      return res
    },
    [refresh]
  )

  const cancelLogin = useCallback(async (accountId: string) => {
    const res = await window.mya.accounts.cancelLogin(accountId)
    setAuthUrls((cur) => {
      const next = { ...cur }
      delete next[accountId]
      return next
    })
    return res
  }, [])

  const saveApiKey = useCallback(
    async (accountId: string, apiKey: string) => {
      const res = await window.mya.accounts.saveApiKey(accountId, apiKey)
      await refresh()
      return res
    },
    [refresh]
  )

  const logout = useCallback(
    async (accountId: string) => {
      const res = await window.mya.accounts.logout(accountId)
      await refresh()
      return res
    },
    [refresh]
  )

  const probe = useCallback(
    async (accountId: string) => {
      const res = await window.mya.accounts.probe(accountId)
      await refresh()
      return res
    },
    [refresh]
  )

  return {
    accounts,
    usageByAccount,
    authUrls,
    loading,
    refresh,
    create,
    rename,
    remove,
    setDefault,
    loginOAuth,
    cancelLogin,
    saveApiKey,
    logout,
    probe
  }
}
