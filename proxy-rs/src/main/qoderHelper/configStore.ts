import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_QODER_HELPER_CONFIG,
  type QoderHelperConfig,
  type QoderImportedAccount
} from '../../shared/qoderHelper'

interface StoredData {
  config: QoderHelperConfig
  accounts: QoderImportedAccount[]
  lastAlerts?: {
    lowStockAt?: number
    proxyFailureAt?: number
  }
}

function getStorePath(): string {
  try {
    const electron = require('electron')
    if (electron?.app && typeof electron.app.getPath === 'function') {
      return join(electron.app.getPath('userData'), 'qoder-helper-data.json')
    }
  } catch {
    // 忽略未在 Electron 上下文中运行时的错误
  }
  return join(homedir(), '.proxy-rs', 'qoder-helper-data.json')
}

let cachedData: StoredData | null = null

export function loadQoderHelperData(): StoredData {
  if (cachedData) return cachedData
  const path = getStorePath()
  if (existsSync(path)) {
    try {
      const content = readFileSync(path, 'utf8')
      const parsed = JSON.parse(content) as Partial<StoredData>
      cachedData = {
        config: {
          ...DEFAULT_QODER_HELPER_CONFIG,
          ...(parsed.config || {}),
          proxy: { ...DEFAULT_QODER_HELPER_CONFIG.proxy, ...(parsed.config?.proxy || {}) },
          smtp: { ...DEFAULT_QODER_HELPER_CONFIG.smtp, ...(parsed.config?.smtp || {}) }
        },
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
        lastAlerts: parsed.lastAlerts || {}
      }
      return cachedData
    } catch (e) {
      console.warn('[QoderHelper] Failed to read config, using default:', e)
    }
  }

  cachedData = {
    config: { ...DEFAULT_QODER_HELPER_CONFIG },
    accounts: [],
    lastAlerts: {}
  }
  return cachedData
}

export function saveQoderHelperData(data: StoredData): void {
  cachedData = data
  try {
    writeFileSync(getStorePath(), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  } catch (e) {
    console.error('[QoderHelper] Failed to save config:', e)
  }
}

export function updateQoderHelperConfig(patch: Partial<QoderHelperConfig>): QoderHelperConfig {
  const data = loadQoderHelperData()
  data.config = {
    ...data.config,
    ...patch,
    proxy: { ...data.config.proxy, ...(patch.proxy || {}) },
    smtp: { ...data.config.smtp, ...(patch.smtp || {}) }
  }
  saveQoderHelperData(data)
  return data.config
}

export function parseAccountLine(line: string): Partial<QoderImportedAccount> | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return null

  // 1. 独立 PAT: pt-...
  if (trimmed.startsWith('pt-') && trimmed.length >= 20) {
    return {
      email: `pat_${trimmed.slice(-8)}@qoder.user`,
      pat: trimmed
    }
  }

  // 2. 分隔符解析（支持 ---- 或 --- 或 , 或 \t）
  const parts = trimmed.split(/----+|\t|,/).map((p) => p.trim())

  // email----password----clientId----refreshToken
  if (parts.length >= 4) {
    return {
      email: parts[0],
      password: parts[1],
      clientId: parts[2],
      refreshToken: parts[3]
    }
  }

  // email----clientId----refreshToken
  if (parts.length === 3) {
    // 检查是否有 pt- 标记
    if (parts[1].startsWith('pt-')) {
      return {
        email: parts[0],
        pat: parts[1],
        password: parts[2]
      }
    }
    return {
      email: parts[0],
      clientId: parts[1],
      refreshToken: parts[2]
    }
  }

  // email----pat 或者 email----password
  if (parts.length === 2) {
    if (parts[1].startsWith('pt-')) {
      return {
        email: parts[0],
        pat: parts[1]
      }
    }
    return {
      email: parts[0],
      password: parts[1]
    }
  }

  // 只有邮箱
  if (parts.length === 1 && parts[0].includes('@')) {
    return {
      email: parts[0]
    }
  }

  return null
}

export function importAccountLines(rawText: string): {
  imported: QoderImportedAccount[]
  totalParsed: number
} {
  const lines = rawText.split('\n')
  const data = loadQoderHelperData()
  const existingMap = new Map<string, QoderImportedAccount>()
  for (const acc of data.accounts) {
    const key = acc.pat || acc.email.toLowerCase()
    existingMap.set(key, acc)
  }

  const newAccounts: QoderImportedAccount[] = []
  let parsedCount = 0

  const now = Date.now()
  for (const line of lines) {
    const parsed = parseAccountLine(line)
    if (!parsed || !parsed.email) continue
    parsedCount += 1

    const key = parsed.pat || parsed.email.toLowerCase()
    const existing = existingMap.get(key)
    if (existing) {
      // 更新现有账号字段
      if (parsed.password && !existing.password) existing.password = parsed.password
      if (parsed.clientId && !existing.clientId) existing.clientId = parsed.clientId
      if (parsed.refreshToken && !existing.refreshToken) existing.refreshToken = parsed.refreshToken
      if (parsed.pat && !existing.pat) {
        existing.pat = parsed.pat
        if (existing.status === 'pending') existing.status = 'pending'
      }
      existing.updatedAt = now
    } else {
      const created: QoderImportedAccount = {
        id: randomUUID(),
        email: parsed.email,
        password: parsed.password,
        clientId: parsed.clientId,
        refreshToken: parsed.refreshToken,
        pat: parsed.pat,
        status: 'pending',
        importedAt: now,
        updatedAt: now
      }
      existingMap.set(key, created)
      data.accounts.push(created)
      newAccounts.push(created)
    }
  }

  saveQoderHelperData(data)
  return { imported: newAccounts, totalParsed: parsedCount }
}

export function removeAccountById(id: string): boolean {
  const data = loadQoderHelperData()
  const initialLength = data.accounts.length
  data.accounts = data.accounts.filter((a) => a.id !== id)
  if (data.accounts.length !== initialLength) {
    saveQoderHelperData(data)
    return true
  }
  return false
}

export function clearAllImportedAccounts(): void {
  const data = loadQoderHelperData()
  data.accounts = []
  saveQoderHelperData(data)
}

export function updateAccountRecord(id: string, patch: Partial<QoderImportedAccount>): void {
  const data = loadQoderHelperData()
  const target = data.accounts.find((a) => a.id === id)
  if (target) {
    Object.assign(target, patch, { updatedAt: Date.now() })
    saveQoderHelperData(data)
  }
}

export function saveSingleAccount(acc: QoderImportedAccount): void {
  const data = loadQoderHelperData()
  const idx = data.accounts.findIndex(
    (a) =>
      a.id === acc.id ||
      (acc.pat && a.pat === acc.pat) ||
      a.email.toLowerCase() === acc.email.toLowerCase()
  )
  if (idx >= 0) {
    data.accounts[idx] = { ...data.accounts[idx], ...acc, updatedAt: Date.now() }
  } else {
    data.accounts.push(acc)
  }
  saveQoderHelperData(data)
}

