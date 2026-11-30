import { randomBytes } from 'node:crypto'
import { app, shell } from 'electron'
import { mkdir, unlink } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import type { AuthReadiness, ProviderAccountRecord, PublicAccountView } from '../shared/accounts'
import {
  BROWSER_CANCELLED_MESSAGE,
  SIGN_IN_TIMEOUT_MS,
  TIMEOUT_MESSAGE,
  cancelledInBrowser,
  keyRejectedMessage,
  type ProviderErrorCode
} from '../shared/logins'
import { PROVIDERS } from '../shared/providers'
import {
  classifyProbeFailureText,
  resolveProbePatch,
  sanitizeAccountError
} from './accountAuthHelpers'
import { defaultAccountRegistry } from './accountRegistry'
import { VaultCorruptError, VaultUnavailableError } from './credentialVault'
import { isObject, readJsonFile, writeJsonFile } from './jsonFile'
import {
  GEMINI_OAUTH_SCOPES,
  GEMINI_SIGN_IN_FAILURE_URL,
  GEMINI_SIGN_IN_SUCCESS_URL,
  augmentedEnv,
  decodeJwtPayload,
  detectCliVersion,
  fileMtimeMs,
  formatPlanName,
  nonEmptyString,
  resolveAgyBinary,
  resolveGeminiOAuthClient
} from './providerAuth'
import { claudeBinaryPath } from './sdk'
import { resolveWindowsExecutable, spawnSafeProcess, terminateProcessTree } from './winSpawn'

export interface AccountActionResult {
  ok: boolean
  error?: string
  code?: ProviderErrorCode | string
  authUrl?: string
  account?: PublicAccountView | null
}

const activeAccountCancels = new Map<string, () => void>()

interface CaptureResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  notInstalled?: boolean
}

async function spawnCommandCapture(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
  stdinInput?: string
): Promise<CaptureResult> {
  const resolved = await resolveWindowsExecutable(command, env)
  if (!resolved) {
    return {
      ok: false,
      code: null,
      stdout: '',
      stderr: `Executable not found: ${command}`,
      timedOut: false,
      notInstalled: true
    }
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const finish = (ok: boolean, code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok, code, stdout, stderr, timedOut })
    }
    const child = spawnSafeProcess(resolved, args, {
      env: env as NodeJS.ProcessEnv
    })
    const timer = setTimeout(() => {
      timedOut = true
      void terminateProcessTree(child)
      finish(false, null)
    }, timeoutMs)

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('error', (err) => {
      stderr += `\n${err.message}`
      finish(false, null)
    })
    child.on('close', (code) => finish(code === 0, code))

    if (child.stdin) {
      child.stdin.on('error', () => {})
      if (stdinInput !== undefined) {
        child.stdin.end(stdinInput, 'utf8')
      } else {
        child.stdin.end()
      }
    }
  })
}

async function readIsolatedCodexIdentity(authFilePath: string): Promise<{
  ok: boolean
  email?: string
  org?: string
  subscriptionType?: string
}> {
  const raw = await readJsonFile(authFilePath).catch(() => undefined)
  if (!isObject(raw)) return { ok: false }
  if (nonEmptyString(raw['OPENAI_API_KEY'])) {
    return { ok: true, subscriptionType: 'OpenAI API' }
  }
  if (!isObject(raw['tokens'])) return { ok: false }
  const tokens = raw['tokens']
  const hasToken =
    nonEmptyString(tokens['access_token']) !== null ||
    nonEmptyString(tokens['refresh_token']) !== null ||
    nonEmptyString(tokens['id_token']) !== null
  if (!hasToken) return { ok: false }

  const idClaims = decodeJwtPayload(tokens['id_token'])
  const accessClaims = decodeJwtPayload(tokens['access_token'])
  const profileClaims =
    accessClaims && isObject(accessClaims['https://api.openai.com/profile'])
      ? accessClaims['https://api.openai.com/profile']
      : null
  const idAuthClaims =
    idClaims && isObject(idClaims['https://api.openai.com/auth'])
      ? idClaims['https://api.openai.com/auth']
      : null
  const accessAuthClaims =
    accessClaims && isObject(accessClaims['https://api.openai.com/auth'])
      ? accessClaims['https://api.openai.com/auth']
      : null

  const email = nonEmptyString(idClaims?.['email']) ?? nonEmptyString(profileClaims?.['email']) ?? undefined
  const rawPlan =
    nonEmptyString(idAuthClaims?.['chatgpt_plan_type']) ??
    nonEmptyString(accessAuthClaims?.['chatgpt_plan_type'])
  const subscriptionType = formatPlanName(rawPlan) ?? 'ChatGPT Subscription'

  let org: string | undefined
  if (Array.isArray(idAuthClaims?.['organizations']) && idAuthClaims['organizations'].length > 0) {
    const orgs = idAuthClaims['organizations'].filter(isObject)
    const chosen = orgs.find((o) => o['is_default'] === true) ?? orgs[0]
    if (chosen) {
      const title = nonEmptyString(chosen['title'])
      const role = nonEmptyString(chosen['role'])
      org = title && role ? `${title} (${role})` : (title ?? role ?? undefined)
    }
  }

  return { ok: true, email, org, subscriptionType }
}

async function readIsolatedGeminiIdentity(geminiDirPath: string): Promise<{
  ok: boolean
  email?: string
  org?: string
  subscriptionType?: string
}> {
  const raw = await readJsonFile(join(geminiDirPath, 'oauth_creds.json')).catch(() => undefined)
  if (!isObject(raw)) return { ok: false }
  const hasToken =
    nonEmptyString(raw['refresh_token']) !== null || nonEmptyString(raw['access_token']) !== null
  if (!hasToken) return { ok: false }

  const accounts = await readJsonFile(join(geminiDirPath, 'google_accounts.json')).catch(
    () => undefined
  )
  const activeAccount = isObject(accounts) ? nonEmptyString(accounts['active']) : null
  const idClaims = decodeJwtPayload(raw['id_token'])
  const email = activeAccount ?? nonEmptyString(idClaims?.['email']) ?? undefined
  const org = nonEmptyString(idClaims?.['hd']) ?? undefined
  const subscriptionType = org ? 'Google AI Pro / Workspace' : 'Google AI Pro'
  return { ok: true, email, org, subscriptionType }
}

interface ClaudeCliAuthResult {
  ok: boolean
  timedOut?: boolean
  notInstalled?: boolean
  authReadiness?: AuthReadiness
  errorMessage?: string
  email?: string
  org?: string
  subscriptionType?: string
}

async function readClaudeCliAuthStatus(
  env: Record<string, string | undefined>
): Promise<ClaudeCliAuthResult> {
  const bin = claudeBinaryPath()
  if (!bin) {
    return {
      ok: false,
      notInstalled: true,
      authReadiness: 'error',
      errorMessage: 'Bundled Claude Code executable could not be located.'
    }
  }
  const res = await spawnCommandCapture(bin, ['auth', 'status', '--json'], env, 10_000)
  if (res.timedOut) {
    return {
      ok: false,
      timedOut: true,
      errorMessage: 'Claude status check timed out.'
    }
  }
  if (res.notInstalled) {
    return {
      ok: false,
      notInstalled: true,
      authReadiness: 'error',
      errorMessage: 'Bundled Claude Code executable could not be located.'
    }
  }
  const combinedOutput = `${res.stderr}\n${res.stdout}`.trim()
  if (!res.ok && !res.stdout.trim()) {
    return {
      ok: false,
      authReadiness: classifyProbeFailureText(combinedOutput),
      errorMessage: sanitizeAccountError(combinedOutput) ?? 'Claude status check failed.'
    }
  }
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>
    const loggedIn = parsed['loggedIn'] === true
    if (!loggedIn) {
      return {
        ok: false,
        authReadiness: 'unauthenticated',
        errorMessage: 'Not logged in to Claude.'
      }
    }
    return {
      ok: true,
      email: nonEmptyString(parsed['email']) ?? undefined,
      org: nonEmptyString(parsed['orgName']) ?? undefined,
      subscriptionType: nonEmptyString(parsed['subscriptionType']) ?? 'Claude Subscription'
    }
  } catch {
    return {
      ok: false,
      authReadiness: classifyProbeFailureText(combinedOutput),
      errorMessage: sanitizeAccountError(combinedOutput) ?? 'Could not parse Claude auth status.'
    }
  }
}

export function cancelAccountLogin(accountId: string): { ok: boolean } {
  const cancel = activeAccountCancels.get(accountId)
  if (!cancel) return { ok: false }
  activeAccountCancels.delete(accountId)
  cancel()
  return { ok: true }
}

async function loginClaudeAccount(
  record: ProviderAccountRecord,
  onAuthUrl?: (url: string) => void
): Promise<AccountActionResult> {
  const bin = claudeBinaryPath()
  if (!bin) {
    return {
      ok: false,
      error: 'Bundled Claude Code executable could not be located.',
      code: 'not_installed'
    }
  }
  const registry = await defaultAccountRegistry()
  const env = await registry.buildAccountChildEnv(record, augmentedEnv())
  const resolved = (await resolveWindowsExecutable(bin, env)) ?? {
    command: bin,
    prefixArgs: [],
    viaShim: false
  }

  const outcome = await new Promise<{ ok: boolean; error?: string; code?: ProviderErrorCode; authUrl?: string }>(
    (resolve) => {
      let settled = false
      let capturedUrl: string | undefined
      let outputText = ''

      const finish = (res: { ok: boolean; error?: string; code?: ProviderErrorCode }): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        activeAccountCancels.delete(record.id)
        resolve({ ...res, authUrl: capturedUrl })
      }

      const child = spawnSafeProcess(resolved, ['auth', 'login', '--claudeai'], {
        env: env as NodeJS.ProcessEnv
      })

      activeAccountCancels.set(record.id, () => {
        void terminateProcessTree(child)
        finish({ ok: false, error: 'Sign-in was cancelled.', code: 'cancelled' })
      })

      const inspectChunk = (chunk: Buffer): void => {
        outputText += chunk.toString('utf8')
        if (!capturedUrl) {
          const match = /https:\/\/claude\.ai\/[^\s"'<>]+/.exec(outputText)
          if (match) {
            capturedUrl = match[0]
            onAuthUrl?.(capturedUrl)
          }
        }
      }

      child.stdout?.on('data', inspectChunk)
      child.stderr?.on('data', inspectChunk)

      const timeout = setTimeout(() => {
        void terminateProcessTree(child)
        finish({ ok: false, error: TIMEOUT_MESSAGE, code: 'timeout' })
      }, SIGN_IN_TIMEOUT_MS)

      child.on('error', (err) => finish({ ok: false, error: sanitizeAccountError(err.message) ?? err.message }))
      child.on('close', (code) => {
        if (code === 0) finish({ ok: true })
        else {
          const tail = sanitizeAccountError(outputText.trim().split(/\r?\n/).slice(-3).join(' '))
          finish({
            ok: false,
            error: tail || `Claude sign-in exited with code ${code ?? 'unknown'}.`,
            code: 'sign_in_failed'
          })
        }
      })
    }
  )

  if (!outcome.ok) {
    const safeError = sanitizeAccountError(outcome.error) ?? outcome.error
    await registry.updateAccount(record.id, { lastError: safeError })
    return {
      ok: false,
      error: safeError,
      code: outcome.code,
      authUrl: outcome.authUrl,
      account: await registry.getPublicAccount(record.id)
    }
  }

  const info = await readClaudeCliAuthStatus(env)
  if (!info.ok) {
    const errMsg = 'Claude sign-in exited, but status verification reported not logged in.'
    await registry.updateAccount(record.id, {
      status: 'not_signed_in',
      hasCredential: false,
      authReadiness: info.authReadiness ?? 'unauthenticated',
      lastError: errMsg
    })
    return {
      ok: false,
      error: errMsg,
      authUrl: outcome.authUrl,
      account: await registry.getPublicAccount(record.id)
    }
  }
  await registry.updateAccount(record.id, {
    status: 'signed_in',
    hasCredential: true,
    authReadiness: 'authenticated',
    installState: 'installed',
    email: info.email,
    org: info.org,
    subscriptionType: info.subscriptionType,
    lastError: undefined,
    lastProbeError: undefined,
    lastProbeTimedOut: false
  })
  return {
    ok: true,
    authUrl: outcome.authUrl,
    account: await registry.getPublicAccount(record.id)
  }
}

async function loginCodexAccount(
  record: ProviderAccountRecord,
  onAuthUrl?: (url: string) => void
): Promise<AccountActionResult> {
  const cli = await detectCliVersion('codex')
  if (!cli.installed) {
    return {
      ok: false,
      error: 'OpenAI Codex CLI is not installed yet. Click INSTALL CLI first.',
      code: 'not_installed'
    }
  }
  const registry = await defaultAccountRegistry()
  const isolatedDir = registry.resolveAccountDir(record)
  const authFilePath = join(isolatedDir, 'auth.json')
  const beforeMtime = await fileMtimeMs(authFilePath)
  const env = await registry.buildAccountChildEnv(record, augmentedEnv({ BROWSER: 'echo' }))
  const resolved = await resolveWindowsExecutable('codex', env)
  if (!resolved) {
    return {
      ok: false,
      error: 'OpenAI Codex CLI is not installed yet. Click INSTALL CLI first.',
      code: 'not_installed'
    }
  }

  const outcome = await new Promise<{ ok: boolean; error?: string; code?: ProviderErrorCode; authUrl?: string }>(
    (resolve) => {
      let settled = false
      let openedUrl = false
      let cancelled = false
      let capturedUrl: string | undefined
      let outputText = ''

      const finish = (res: { ok: boolean; error?: string; code?: ProviderErrorCode }): void => {
        if (settled) return
        settled = true
        clearInterval(poller)
        clearTimeout(timeout)
        activeAccountCancels.delete(record.id)
        resolve({ ...res, authUrl: capturedUrl })
      }

      const child = spawnSafeProcess(
        resolved,
        ['-c', 'cli_auth_credentials_store=file', 'login'],
        { env: env as NodeJS.ProcessEnv }
      )

      activeAccountCancels.set(record.id, () => {
        cancelled = true
        void terminateProcessTree(child)
        finish({ ok: false, error: 'Sign-in was cancelled.', code: 'cancelled' })
      })

      const inspectChunk = (chunk: Buffer): void => {
        outputText += chunk.toString('utf8')
        if (!openedUrl) {
          const match = /https:\/\/auth\.openai\.com\/[^\s"'<>]+/.exec(outputText)
          if (match) {
            openedUrl = true
            const sep = match[0].includes('?') ? '&' : '?'
            const authUrl = match[0].includes('prompt=')
              ? match[0]
              : `${match[0]}${sep}prompt=login`
            capturedUrl = authUrl
            onAuthUrl?.(authUrl)
            void shell.openExternal(authUrl)
          }
        }
      }

      child.stdout?.on('data', inspectChunk)
      child.stderr?.on('data', inspectChunk)

      const poller = setInterval(() => {
        void (async () => {
          const nowMtime = await fileMtimeMs(authFilePath)
          if (nowMtime !== null && (beforeMtime === null || nowMtime > beforeMtime + 100)) {
            const check = await readIsolatedCodexIdentity(authFilePath)
            if (check.ok) {
              void terminateProcessTree(child)
              finish({ ok: true })
            }
          }
        })()
      }, 1_000)

      const timeout = setTimeout(() => {
        void terminateProcessTree(child)
        finish({ ok: false, error: TIMEOUT_MESSAGE, code: 'timeout' })
      }, SIGN_IN_TIMEOUT_MS)

      child.on('error', (err) => finish({ ok: false, error: sanitizeAccountError(err.message) ?? err.message }))
      child.on('close', (code) => {
        void (async () => {
          if (cancelled) {
            finish({ ok: false, error: 'Sign-in was cancelled.', code: 'cancelled' })
            return
          }
          const nowMtime = await fileMtimeMs(authFilePath)
          const updated = nowMtime !== null && (beforeMtime === null || nowMtime > beforeMtime + 100)
          const check = await readIsolatedCodexIdentity(authFilePath)
          if ((code === 0 || updated) && check.ok) {
            finish({ ok: true })
            return
          }
          if (cancelledInBrowser(outputText)) {
            finish({ ok: false, error: BROWSER_CANCELLED_MESSAGE, code: 'browser_cancelled' })
            return
          }
          const cleanErr = sanitizeAccountError(outputText.trim().split(/\r?\n/).slice(-3).join(' '))
          finish({
            ok: false,
            error: cleanErr || `Browser sign-in did not complete (exit code ${code ?? 'unknown'}).`,
            code: 'sign_in_failed'
          })
        })()
      })
    }
  )

  if (!outcome.ok) {
    const safeError = sanitizeAccountError(outcome.error) ?? outcome.error
    await registry.updateAccount(record.id, { lastError: safeError })
    return {
      ok: false,
      error: safeError,
      code: outcome.code,
      authUrl: outcome.authUrl,
      account: await registry.getPublicAccount(record.id)
    }
  }

  const info = await readIsolatedCodexIdentity(authFilePath)
  await registry.updateAccount(record.id, {
    status: 'signed_in',
    hasCredential: true,
    email: info.email,
    org: info.org,
    subscriptionType: info.subscriptionType,
    lastError: undefined
  })
  return {
    ok: true,
    authUrl: outcome.authUrl,
    account: await registry.getPublicAccount(record.id)
  }
}

async function loginGeminiOAuthAccount(
  record: ProviderAccountRecord,
  onAuthUrl?: (url: string) => void
): Promise<AccountActionResult> {
  const oauthClient = await resolveGeminiOAuthClient()
  if (!oauthClient) {
    return {
      ok: false,
      error: 'Google Workspace OAuth requires @google/gemini-cli to be installed globally.',
      code: 'not_installed'
    }
  }

  const registry = await defaultAccountRegistry()
  const geminiDirPath = join(registry.resolveAccountDir(record), '.gemini')
  await mkdir(geminiDirPath, { recursive: true })
  const state = randomBytes(24).toString('hex')

  const outcome = await new Promise<{ ok: boolean; error?: string; code?: ProviderErrorCode; authUrl?: string }>(
    (resolve) => {
      let settled = false
      let server: Server | null = null
      let capturedUrl: string | undefined

      const finish = (res: { ok: boolean; error?: string; code?: ProviderErrorCode }): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        activeAccountCancels.delete(record.id)
        try {
          server?.close()
        } catch {
          // Ignore server close error.
        }
        resolve({ ...res, authUrl: capturedUrl })
      }

      activeAccountCancels.set(record.id, () => {
        finish({ ok: false, error: 'Sign-in was cancelled.', code: 'cancelled' })
      })

      const timeout = setTimeout(() => {
        finish({ ok: false, error: TIMEOUT_MESSAGE, code: 'timeout' })
      }, SIGN_IN_TIMEOUT_MS)

      server = createServer((req, res) => {
        void (async () => {
          try {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1')
            if (url.pathname !== '/oauth2callback') {
              res.writeHead(404)
              res.end('Not found')
              return
            }
            const errParam = url.searchParams.get('error')
            if (errParam) {
              res.writeHead(301, { Location: GEMINI_SIGN_IN_FAILURE_URL })
              res.end()
              if (errParam === 'access_denied') {
                finish({ ok: false, error: BROWSER_CANCELLED_MESSAGE, code: 'browser_cancelled' })
              } else {
                finish({
                  ok: false,
                  error: `Google sign-in failed (${errParam}).`,
                  code: 'sign_in_failed'
                })
              }
              return
            }
            if (url.searchParams.get('state') !== state) {
              res.writeHead(301, { Location: GEMINI_SIGN_IN_FAILURE_URL })
              res.end()
              finish({ ok: false, error: 'OAuth state mismatch.' })
              return
            }
            const code = url.searchParams.get('code')
            const addr = server?.address()
            const port = addr && typeof addr === 'object' ? addr.port : 0
            if (!code || !port) {
              res.writeHead(301, { Location: GEMINI_SIGN_IN_FAILURE_URL })
              res.end()
              finish({ ok: false, error: 'No authorization code received from Google.' })
              return
            }

            const redirectUri = `http://127.0.0.1:${port}/oauth2callback`
            const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({
                client_id: oauthClient.clientId,
                client_secret: oauthClient.clientSecret,
                code,
                grant_type: 'authorization_code',
                redirect_uri: redirectUri
              }).toString()
            })

            if (!tokenRes.ok) {
              res.writeHead(301, { Location: GEMINI_SIGN_IN_FAILURE_URL })
              res.end()
              finish({
                ok: false,
                error: `Token exchange failed (${tokenRes.status} ${tokenRes.statusText}).`
              })
              return
            }

            const tokens = (await tokenRes.json()) as Record<string, unknown>
            const expiresIn = typeof tokens['expires_in'] === 'number' ? tokens['expires_in'] : 3600
            await writeJsonFile(join(geminiDirPath, 'oauth_creds.json'), {
              access_token: tokens['access_token'],
              refresh_token: tokens['refresh_token'],
              scope: tokens['scope'],
              token_type: tokens['token_type'] ?? 'Bearer',
              id_token: tokens['id_token'],
              expiry_date: Date.now() + expiresIn * 1000
            })

            if (typeof tokens['access_token'] === 'string') {
              try {
                const infoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
                  headers: { Authorization: `Bearer ${tokens['access_token']}` }
                })
                if (infoRes.ok) {
                  const info = (await infoRes.json()) as Record<string, unknown>
                  if (typeof info['email'] === 'string' && info['email'].trim()) {
                    await writeJsonFile(join(geminiDirPath, 'google_accounts.json'), {
                      active: info['email'].trim(),
                      old: []
                    })
                  }
                }
              } catch {
                // Non-fatal; id_token may still carry email.
              }
            }

            await writeJsonFile(join(geminiDirPath, 'settings.json'), {
              selectedAuthType: 'oauth-personal',
              security: { auth: { selectedType: 'oauth-personal' } }
            })

            res.writeHead(301, { Location: GEMINI_SIGN_IN_SUCCESS_URL })
            res.end()
            finish({ ok: true })
          } catch (err) {
            finish({
              ok: false,
              error: err instanceof Error ? err.message : 'Google OAuth sign-in failed.'
            })
          }
        })()
      })

      server.on('error', (err) => {
        finish({ ok: false, error: `Could not start local OAuth server: ${err.message}` })
      })

      server.listen(0, '127.0.0.1', () => {
        const addr = server?.address()
        const port = addr && typeof addr === 'object' ? addr.port : 0
        if (!port) {
          finish({ ok: false, error: 'Could not bind local OAuth callback port.' })
          return
        }
        const redirectUri = `http://127.0.0.1:${port}/oauth2callback`
        const params = new URLSearchParams({
          client_id: oauthClient.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          access_type: 'offline',
          prompt: 'select_account consent',
          scope: GEMINI_OAUTH_SCOPES.join(' '),
          state
        })
        const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`
        capturedUrl = authUrl
        onAuthUrl?.(authUrl)
        void shell.openExternal(authUrl)
      })
    }
  )

  if (!outcome.ok) {
    await registry.updateAccount(record.id, { lastError: outcome.error })
    return {
      ok: false,
      error: outcome.error,
      code: outcome.code,
      authUrl: outcome.authUrl,
      account: await registry.getPublicAccount(record.id)
    }
  }

  const info = await readIsolatedGeminiIdentity(geminiDirPath)
  await registry.updateAccount(record.id, {
    status: 'signed_in',
    hasCredential: true,
    email: info.email,
    org: info.org,
    subscriptionType: info.subscriptionType,
    lastError: undefined
  })
  return {
    ok: true,
    authUrl: outcome.authUrl,
    account: await registry.getPublicAccount(record.id)
  }
}

export async function loginAccountOAuth(
  accountId: string,
  onAuthUrl?: (url: string) => void
): Promise<AccountActionResult> {
  // Cancel any in-flight login attempt for this account so child processes/servers never leak.
  cancelAccountLogin(accountId)
  const registry = await defaultAccountRegistry()
  const record = await registry.getAccount(accountId)
  if (!record) return { ok: false, error: `Account "${accountId}" was not found.` }

  if (record.connectionMethod === 'claude_oauth') {
    return loginClaudeAccount(record, onAuthUrl)
  }
  if (record.connectionMethod === 'codex_oauth') {
    return loginCodexAccount(record, onAuthUrl)
  }
  if (record.connectionMethod === 'gemini_oauth') {
    return loginGeminiOAuthAccount(record, onAuthUrl)
  }
  if (record.connectionMethod === 'agy_keyring') {
    const agyBin = await resolveAgyBinary()
    if (!agyBin) {
      return {
        ok: false,
        error: 'Antigravity CLI (agy) was not found on PATH.',
        code: 'not_installed'
      }
    }
    const check = await spawnCommandCapture(agyBin, ['models'], augmentedEnv(), 10_000)
    if (check.ok) {
      await registry.updateAccount(record.id, {
        status: 'signed_in',
        hasCredential: true,
        subscriptionType: 'Antigravity (Global Keyring)',
        lastError: undefined
      })
      return { ok: true, account: await registry.getPublicAccount(record.id) }
    }
    return {
      ok: false,
      error:
        'Antigravity CLI uses the OS global keyring. Sign in via `agy auth login` or open Antigravity once, then click CHECK STATUS.',
      account: await registry.getPublicAccount(record.id)
    }
  }

  return {
    ok: false,
    error: `Account "${record.label}" uses an API key, not OAuth.`,
    account: await registry.getPublicAccount(record.id)
  }
}

export async function saveAccountApiKey(
  accountId: string,
  rawKey: string
): Promise<AccountActionResult> {
  const registry = await defaultAccountRegistry()
  const record = await registry.getAccount(accountId)
  if (!record) return { ok: false, error: `Account "${accountId}" was not found.` }
  if (record.connectionMethod !== 'api_key') {
    return { ok: false, error: `Account "${record.label}" is not configured for API key auth.` }
  }
  const trimmed = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (!trimmed) return { ok: false, error: 'Enter a non-empty API key.' }
  if (/[\r\n]/.test(trimmed)) return { ok: false, error: 'API key cannot contain line breaks.' }

  if (record.provider === 'codex') {
    const cli = await detectCliVersion('codex')
    if (cli.installed) {
      const env = await registry.buildAccountChildEnv(record, augmentedEnv(), trimmed)
      const check = await spawnCommandCapture(
        'codex',
        ['-c', 'cli_auth_credentials_store=file', 'login', '--with-api-key'],
        env,
        10_000,
        `${trimmed}\n`
      )
      // Remove codex's plain auth.json copy so only encrypted vault stores the secret.
      await unlink(join(registry.resolveAccountDir(record), 'auth.json')).catch(() => {})
      if (!check.ok) {
        return {
          ok: false,
          error: keyRejectedMessage(PROVIDERS.codex.name),
          code: 'key_rejected'
        }
      }
    }
  }

  try {
    await registry.setApiKeySecret(accountId, trimmed)
    return { ok: true, account: await registry.getPublicAccount(accountId) }
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? (sanitizeAccountError(err.message) ?? 'Could not store API key securely.')
          : 'Could not store API key securely.'
    }
  }
}

export async function logoutAccount(accountId: string): Promise<AccountActionResult> {
  cancelAccountLogin(accountId)
  const registry = await defaultAccountRegistry()
  const record = await registry.getAccount(accountId)
  if (!record) return { ok: false, error: `Account "${accountId}" was not found.` }

  const isolatedDir = registry.resolveAccountDir(record)
  if (record.connectionMethod === 'claude_oauth') {
    const bin = claudeBinaryPath()
    if (bin) {
      const env = await registry.buildAccountChildEnv(record, augmentedEnv())
      await spawnCommandCapture(bin, ['auth', 'logout'], env, 8_000).catch(() => {})
    }
  } else if (record.connectionMethod === 'codex_oauth') {
    const env = await registry.buildAccountChildEnv(record, augmentedEnv())
    await spawnCommandCapture(
      'codex',
      ['-c', 'cli_auth_credentials_store=file', 'logout'],
      env,
      8_000
    ).catch(() => {})
    await unlink(join(isolatedDir, 'auth.json')).catch(() => {})
  } else if (record.connectionMethod === 'gemini_oauth') {
    await unlink(join(isolatedDir, '.gemini', 'oauth_creds.json')).catch(() => {})
    await unlink(join(isolatedDir, '.gemini', 'google_accounts.json')).catch(() => {})
  } else if (record.connectionMethod === 'api_key') {
    await registry.vault.deleteSecret(record.id)
  }

  await registry.updateAccount(record.id, {
    status: 'not_signed_in',
    hasCredential: false,
    authReadiness: 'unauthenticated',
    ...(record.connectionMethod === 'api_key'
      ? { keyHint: undefined, credentialRef: undefined }
      : {}),
    lastError: undefined,
    lastProbeError: undefined,
    lastProbeTimedOut: false
  })
  return { ok: true, account: await registry.getPublicAccount(record.id) }
}

export async function probeAccountStatus(accountId: string): Promise<AccountActionResult> {
  const registry = await defaultAccountRegistry()
  const record = await registry.getAccount(accountId)
  if (!record) return { ok: false, error: `Account "${accountId}" was not found.` }

  const now = Date.now()

  if (record.connectionMethod === 'claude_oauth') {
    const bin = claudeBinaryPath()
    if (!bin) {
      await registry.updateAccount(
        record.id,
        resolveProbePatch(
          record,
          {
            installState: 'missing',
            binaryVersion: null,
            authenticated: false,
            authReadiness: 'error',
            errorMessage: 'Bundled Claude Code executable could not be located.'
          },
          now
        )
      )
    } else {
      const env = await registry.buildAccountChildEnv(record, augmentedEnv())
      const info = await readClaudeCliAuthStatus(env)
      const patch = info.timedOut
        ? resolveProbePatch(
            record,
            {
              installState: 'installed',
              timedOut: true,
              errorMessage: info.errorMessage
            },
            now
          )
        : info.notInstalled
          ? resolveProbePatch(
              record,
              {
                installState: 'missing',
                binaryVersion: null,
                authenticated: false,
                authReadiness: 'error',
                errorMessage: info.errorMessage
              },
              now
            )
          : info.ok
            ? resolveProbePatch(
                record,
                {
                  installState: 'installed',
                  authenticated: true,
                  email: info.email,
                  org: info.org,
                  subscriptionType: info.subscriptionType
                },
                now
              )
            : resolveProbePatch(
                record,
                {
                  installState: 'installed',
                  authenticated: false,
                  authReadiness: info.authReadiness,
                  errorMessage: info.errorMessage
                },
                now
              )
      await registry.updateAccount(record.id, patch)
    }
  } else if (record.connectionMethod === 'codex_oauth') {
    const [cli, info] = await Promise.all([
      detectCliVersion('codex'),
      readIsolatedCodexIdentity(join(registry.resolveAccountDir(record), 'auth.json'))
    ])
    const patch = resolveProbePatch(
      record,
      {
        installState: cli.installed ? 'installed' : 'missing',
        binaryVersion: cli.version,
        authenticated: info.ok,
        authReadiness: info.ok ? 'authenticated' : 'unauthenticated',
        email: info.email,
        org: info.org,
        subscriptionType: info.subscriptionType,
        ...(info.ok ? {} : { errorMessage: cli.installed ? undefined : 'OpenAI Codex CLI is not installed.' })
      },
      now
    )
    await registry.updateAccount(record.id, patch)
  } else if (record.connectionMethod === 'gemini_oauth') {
    const [cli, info] = await Promise.all([
      detectCliVersion('gemini'),
      readIsolatedGeminiIdentity(join(registry.resolveAccountDir(record), '.gemini'))
    ])
    const patch = resolveProbePatch(
      record,
      {
        installState: cli.installed ? 'installed' : 'missing',
        binaryVersion: cli.version,
        authenticated: info.ok,
        authReadiness: info.ok ? 'authenticated' : 'unauthenticated',
        email: info.email,
        org: info.org,
        subscriptionType: info.subscriptionType,
        ...(info.ok ? {} : { errorMessage: cli.installed ? undefined : 'Gemini CLI is not installed.' })
      },
      now
    )
    await registry.updateAccount(record.id, patch)
  } else if (record.connectionMethod === 'agy_keyring') {
    const agyBin = await resolveAgyBinary()
    if (!agyBin) {
      await registry.updateAccount(
        record.id,
        resolveProbePatch(
          record,
          {
            installState: 'missing',
            binaryVersion: null,
            authenticated: false,
            authReadiness: 'error',
            errorMessage: 'Antigravity CLI (agy) is not installed.'
          },
          now
        )
      )
    } else {
      const check = await spawnCommandCapture(agyBin, ['models'], augmentedEnv(), 10_000)
      const patch = check.timedOut
        ? resolveProbePatch(
            record,
            {
              installState: 'installed',
              timedOut: true,
              errorMessage: 'Antigravity CLI status check timed out.'
            },
            now
          )
        : check.ok
          ? resolveProbePatch(
              record,
              {
                installState: 'installed',
                authenticated: true,
                subscriptionType: 'Antigravity (Global Keyring)',
                hasCredential: true
              },
              now
            )
          : (() => {
              const combined = `${check.stderr}\n${check.stdout}`.trim()
              const readiness = combined ? classifyProbeFailureText(combined) : 'unauthenticated'
              return resolveProbePatch(
                record,
                {
                  installState: 'installed',
                  authenticated: false,
                  authReadiness: readiness,
                  outputText: combined,
                  errorMessage: combined || 'Not signed in on global keyring.'
                },
                now
              )
            })()
      await registry.updateAccount(record.id, patch)
    }
  } else if (record.connectionMethod === 'api_key') {
    let patch
    try {
      const hasSecret = await registry.vault.hasSecret(record.id)
      patch = resolveProbePatch(
        record,
        {
          installState: 'installed',
          authenticated: hasSecret,
          authReadiness: hasSecret ? 'authenticated' : 'unauthenticated',
          hasCredential: hasSecret
        },
        now
      )
    } catch (err) {
      const readiness: AuthReadiness =
        err instanceof VaultUnavailableError ? 'keyring_unavailable' : 'error'
      const msg =
        err instanceof VaultCorruptError || err instanceof Error
          ? err.message
          : 'Could not read credential vault.'
      patch = resolveProbePatch(
        record,
        {
          installState: 'installed',
          authenticated: false,
          authReadiness: readiness,
          errorMessage: msg
        },
        now
      )
    }
    await registry.updateAccount(record.id, patch)
  }

  void app // keep Electron main boundary explicit
  return { ok: true, account: await registry.getPublicAccount(accountId) }
}
