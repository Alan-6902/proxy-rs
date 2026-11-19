import { app, safeStorage } from 'electron'
import { existsSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { loadKskAutomationStore } from '../kskAutomation/configStore'
import type { CommonSmtpConfig, CommonSmtpView } from '../../shared/commonSmtp'

interface StoredSmtpEnvelope {
  encrypted?: boolean
  data: string
}

function storePath(): string {
  return join(app.getPath('userData'), 'common-smtp.json')
}

let cachedResolvedConfig: (CommonSmtpConfig & { source: string }) | null = null

export async function saveCommonSmtp(config: CommonSmtpConfig): Promise<void> {
  const json = JSON.stringify(config)
  let payload: StoredSmtpEnvelope

  try {
    const isAvailable = await safeStorage.isAsyncEncryptionAvailable()
    if (isAvailable) {
      const encrypted = await safeStorage.encryptStringAsync(json)
      payload = {
        encrypted: true,
        data: encrypted.toString('base64')
      }
    } else {
      payload = {
        encrypted: false,
        data: json
      }
    }
  } catch {
    payload = {
      encrypted: false,
      data: json
    }
  }

  await fs.writeFile(storePath(), JSON.stringify(payload, null, 2), { mode: 0o600 })
  cachedResolvedConfig = null
}

async function loadExplicitCommonSmtp(): Promise<CommonSmtpConfig | null> {
  const path = storePath()
  if (!existsSync(path)) return null

  try {
    const raw = await fs.readFile(path, 'utf8')
    const envelope = JSON.parse(raw) as StoredSmtpEnvelope
    if (envelope.encrypted) {
      const buffer = Buffer.from(envelope.data, 'base64')
      const { result: decrypted } = await safeStorage.decryptStringAsync(buffer)
      return JSON.parse(decrypted) as CommonSmtpConfig
    }
    return JSON.parse(envelope.data) as CommonSmtpConfig
  } catch (err) {
    console.warn('[CommonSmtp] Failed to load explicit common SMTP:', err)
    return null
  }
}

/**
 * 解析当前可用的公共 SMTP 配置：
 * 1. 优先使用全局已保存的公共配置
 * 2. 否则自动回退读取任务管理（KSK 自动化）中已配置的 SMTP 任务
 */
export async function resolveCommonSmtp(): Promise<(CommonSmtpConfig & { source: string }) | null> {
  if (cachedResolvedConfig) return cachedResolvedConfig

  // 1. 检查全局配置
  const explicit = await loadExplicitCommonSmtp()
  if (explicit && explicit.host?.trim()) {
    cachedResolvedConfig = {
      ...explicit,
      source: '系统公共 SMTP 配置'
    }
    return cachedResolvedConfig
  }

  // 2. 从任务管理中寻找已有配置的任务
  try {
    const kskStore = await loadKskAutomationStore()
    const taskWithSmtp = kskStore.tasks.find(
      (t) => t.config.smtpHost?.trim() && (t.secrets.smtpPassword || t.config.smtpUsername)
    )

    if (taskWithSmtp) {
      cachedResolvedConfig = {
        host: taskWithSmtp.config.smtpHost.trim(),
        port: taskWithSmtp.config.smtpPort || 465,
        secure: taskWithSmtp.config.smtpSecure !== false,
        username: taskWithSmtp.config.smtpUsername?.trim() || '',
        password: taskWithSmtp.secrets.smtpPassword || '',
        from: taskWithSmtp.config.smtpFrom?.trim() || '',
        to: taskWithSmtp.config.smtpTo?.trim() || '',
        source: `任务管理：“${taskWithSmtp.name}”`
      }
      return cachedResolvedConfig
    }
  } catch (err) {
    console.warn('[CommonSmtp] Failed to inspect tasks for SMTP fallback:', err)
  }

  return null
}

export function invalidateCommonSmtpCache(): void {
  cachedResolvedConfig = null
}

export async function getCommonSmtpView(): Promise<CommonSmtpView> {
  const resolved = await resolveCommonSmtp()
  if (!resolved || !resolved.host) {
    return { configured: false }
  }

  return {
    configured: true,
    host: resolved.host,
    port: resolved.port,
    secure: resolved.secure,
    username: resolved.username,
    from: resolved.from,
    source: resolved.source,
    hasPassword: Boolean(resolved.password)
  }
}
