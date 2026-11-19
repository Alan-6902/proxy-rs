import type { KiroRsAdminTarget } from '../accountDb/adminApi'
import type { QoderImportedAccount, QoderProxyStats } from '../../shared/qoderHelper'
import { updateAccountRecord } from './configStore'

const EXPIRING_DAYS = 7
const DAY_MS = 86_400_000

export async function syncAccountToQoderPool(
  account: QoderImportedAccount,
  target: KiroRsAdminTarget | null
): Promise<{ success: boolean; error?: string }> {
  if (!target || !target.baseUrl) {
    return { success: false, error: 'Qoder 反代服务未运行，无法同步' }
  }

  const pat = account.pat?.trim()
  if (!pat || !pat.startsWith('pt-')) {
    return { success: false, error: '缺少有效的 Personal Access Token (PAT，以 pt- 开头)' }
  }

  const adminBase = target.baseUrl.replace(/\/$/, '')
  const endpoint = `${adminBase}/qoder/accounts`

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${target.adminApiKey}`
      },
      body: JSON.stringify({ pat }),
      signal: AbortSignal.timeout(15_000)
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText)
      updateAccountRecord(account.id, { status: 'error', error: errText })
      return { success: false, error: `添加失败 HTTP ${res.status}: ${errText}` }
    }

    updateAccountRecord(account.id, { status: 'in_pool', error: undefined })
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    updateAccountRecord(account.id, { status: 'error', error: message })
    return { success: false, error: message }
  }
}

interface RawQoderAccount {
  id: number
  disabled: boolean
  limitReached?: boolean
  spendLimit: number | null
  limitUsed: number
  consumedTotal: number
  personalCredits?: {
    remaining: number
    expiresAtMs: number | null
  } | null
}

export async function fetchQoderProxyStats(
  target: KiroRsAdminTarget | null
): Promise<{ success: boolean; stats?: QoderProxyStats; error?: string }> {
  if (!target || !target.baseUrl) {
    return { success: false, error: 'Qoder 反代服务未运行' }
  }

  const adminBase = target.baseUrl.replace(/\/$/, '')
  const endpoint = `${adminBase}/qoder/accounts`

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${target.adminApiKey}`
      },
      signal: AbortSignal.timeout(10_000)
    })

    if (!res.ok) {
      return { success: false, error: `获取数据失败 HTTP ${res.status}` }
    }

    const json = (await res.json()) as { accounts?: RawQoderAccount[] }
    const accounts = Array.isArray(json.accounts) ? json.accounts : []

    const now = Date.now()
    const deadline = now + EXPIRING_DAYS * DAY_MS

    let availableCredits = 0
    let usedCredits = 0
    let expiringCredits = 0
    let availableAccounts = 0

    for (const a of accounts) {
      usedCredits += a.consumedTotal || 0
      if (a.disabled || a.limitReached) continue
      availableAccounts += 1

      const pc = a.personalCredits
      if (!pc) continue
      const { remaining, expiresAtMs } = pc
      if (expiresAtMs !== null && expiresAtMs <= now) continue

      const spendLeft =
        a.spendLimit === null
          ? remaining
          : Math.min(remaining, Math.max(0, a.spendLimit - a.limitUsed))

      availableCredits += spendLeft
      if (expiresAtMs !== null && expiresAtMs <= deadline) {
        expiringCredits += spendLeft
      }
    }

    return {
      success: true,
      stats: {
        availableCredits,
        usedCredits,
        expiringCredits,
        totalAccounts: accounts.length,
        availableAccounts
      }
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}
