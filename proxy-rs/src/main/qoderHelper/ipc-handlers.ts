import { ipcMain } from 'electron'
import {
  QODER_HELPER_CHANNEL,
  type QoderHelperConfig,
  type QoderHelperSummary,
  type QoderImportedAccount,
  type QoderProxyStats,
  type QoderProxyTestResult,
  type QoderFetchMailResult,
  type QoderCreatorStartOptions,
  type QoderCreatorTaskStatus
} from '../../shared/qoderHelper'
import type { IpcResult } from '../../shared/ipcResult'
import type { KiroRsAdminTarget } from '../accountDb/adminApi'
import {
  clearAllImportedAccounts,
  importAccountLines,
  loadQoderHelperData,
  removeAccountById,
  updateQoderHelperConfig
} from './configStore'
import { checkLowStockAlert, checkProxyFailureAlert, sendEmailDirectly } from './emailNotifier'
import { testProxyConnection } from './proxyTester'
import { fetchQoderProxyStats, syncAccountToQoderPool } from './proxySync'
import { fetchLeadbeeMails, type FetchLeadbeeInput } from './leadbeeFetcher'
import { QoderCreatorPipeline } from './creator'

export interface QoderHelperIpcDeps {
  getQoderTarget: () => KiroRsAdminTarget | null
}

let checkTimer: ReturnType<typeof setInterval> | null = null

function calculateSummary(accounts: QoderImportedAccount[]): QoderHelperSummary {
  let pending = 0
  let inPool = 0
  let error = 0
  for (const a of accounts) {
    if (a.status === 'pending') pending++
    else if (a.status === 'in_pool') inPool++
    else if (a.status === 'error') error++
  }
  return {
    total: accounts.length,
    pending,
    inPool,
    error
  }
}

export function registerQoderHelperIpcHandlers(deps: QoderHelperIpcDeps): void {
  // 获取配置
  ipcMain.handle(
    QODER_HELPER_CHANNEL.getConfig,
    async (): Promise<IpcResult<QoderHelperConfig>> => {
      try {
        const data = loadQoderHelperData()
        return { success: true, data: data.config }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 保存配置
  ipcMain.handle(
    QODER_HELPER_CHANNEL.saveConfig,
    async (_event, patch: Partial<QoderHelperConfig>): Promise<IpcResult<QoderHelperConfig>> => {
      try {
        const updated = updateQoderHelperConfig(patch)
        return { success: true, data: updated }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 获取导入列表及统计
  ipcMain.handle(
    QODER_HELPER_CHANNEL.listAccounts,
    async (): Promise<
      IpcResult<{ accounts: QoderImportedAccount[]; summary: QoderHelperSummary }>
    > => {
      try {
        const data = loadQoderHelperData()
        return {
          success: true,
          data: {
            accounts: data.accounts,
            summary: calculateSummary(data.accounts)
          }
        }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 批量导入账号文本
  ipcMain.handle(
    QODER_HELPER_CHANNEL.importAccounts,
    async (
      _event,
      rawText: string
    ): Promise<
      IpcResult<{
        importedCount: number
        totalParsed: number
        syncedCount: number
        summary: QoderHelperSummary
      }>
    > => {
      try {
        const { imported, totalParsed } = importAccountLines(rawText)
        const data = loadQoderHelperData()
        let syncedCount = 0

        // 若开启自动同步，且账号有 PAT，则直接入 Qoder 反代池
        if (data.config.autoSyncToProxy) {
          const target = deps.getQoderTarget()
          for (const acc of imported) {
            if (acc.pat && acc.status === 'pending') {
              const res = await syncAccountToQoderPool(acc, target)
              if (res.success) syncedCount++
            }
          }
        }

        const summary = calculateSummary(data.accounts)

        // 检查低库存告警
        void checkLowStockAlert(data.config, summary.pending)

        return {
          success: true,
          data: {
            importedCount: imported.length,
            totalParsed,
            syncedCount,
            summary
          }
        }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 删除单个账号
  ipcMain.handle(
    QODER_HELPER_CHANNEL.deleteAccount,
    async (_event, id: string): Promise<IpcResult<boolean>> => {
      try {
        const ok = removeAccountById(id)
        return { success: true, data: ok }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 清空所有导入的账号
  ipcMain.handle(QODER_HELPER_CHANNEL.clearAccounts, async (): Promise<IpcResult<boolean>> => {
    try {
      clearAllImportedAccounts()
      return { success: true, data: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  // 同步单个账号至 Qoder 反代池
  ipcMain.handle(
    QODER_HELPER_CHANNEL.syncAccountToPool,
    async (_event, id: string): Promise<IpcResult<boolean>> => {
      try {
        const data = loadQoderHelperData()
        const targetAccount = data.accounts.find((a) => a.id === id)
        if (!targetAccount) return { success: false, error: '账号不存在' }

        const res = await syncAccountToQoderPool(targetAccount, deps.getQoderTarget())
        if (!res.success) return { success: false, error: res.error || '推入反代池失败' }
        return { success: true, data: true }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 批量同步所有待同步账号至 Qoder 反代池
  ipcMain.handle(
    QODER_HELPER_CHANNEL.syncAllPendingToPool,
    async (): Promise<IpcResult<{ total: number; success: number; failed: number }>> => {
      try {
        const data = loadQoderHelperData()
        const target = deps.getQoderTarget()
        const pendings = data.accounts.filter((a) => a.status === 'pending' && a.pat)

        let success = 0
        let failed = 0

        for (const acc of pendings) {
          const res = await syncAccountToQoderPool(acc, target)
          if (res.success) success++
          else failed++
        }

        return {
          success: true,
          data: { total: pendings.length, success, failed }
        }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 测试代理
  ipcMain.handle(
    QODER_HELPER_CHANNEL.testProxy,
    async (_event, proxyUrl?: string): Promise<IpcResult<QoderProxyTestResult>> => {
      try {
        const data = loadQoderHelperData()
        const urlToTest = proxyUrl || data.config.proxy.url
        const res = await testProxyConnection(urlToTest)
        if (!res.success && res.error) {
          // 触发代理异常告警
          void checkProxyFailureAlert(data.config, res.error)
        }
        return { success: true, data: res }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 发送测试邮件
  ipcMain.handle(
    QODER_HELPER_CHANNEL.testEmail,
    async (_event, recipient?: string): Promise<IpcResult<boolean>> => {
      try {
        const data = loadQoderHelperData()
        const to = recipient || data.config.alertRecipient || '1059857233@qq.com'
        const subject = '【Proxy RS】Qoder 助手邮件通知测试'
        const text = `您好，

这是一封来自 Proxy RS Qoder 助手的测试邮件。
如果您收到了这封邮件，说明 SMTP 发信配置正确。

- 发信时间：${new Date().toLocaleString('zh-CN')}
- 告警监控项：待处理邮箱不足 10 个告警、动态住宅代理失效告警`

        const res = await sendEmailDirectly(data.config.smtp, to, subject, text)
        if (!res.success) return { success: false, error: res.error || '发送测试邮件失败' }
        return { success: true, data: true }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 获取 Qoder 反代池整体统计
  ipcMain.handle(
    QODER_HELPER_CHANNEL.getProxyStats,
    async (): Promise<IpcResult<QoderProxyStats>> => {
      try {
        const res = await fetchQoderProxyStats(deps.getQoderTarget())
        if (!res.success || !res.stats) {
          return { success: false, error: res.error || '无法获取 Qoder 反代统计' }
        }
        return { success: true, data: res.stats }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 在线取件与提取验证码 (Leadbee / Graph)
  ipcMain.handle(
    QODER_HELPER_CHANNEL.fetchMails,
    async (_event, input: FetchLeadbeeInput): Promise<IpcResult<QoderFetchMailResult>> => {
      try {
        const res = await fetchLeadbeeMails(input)
        if (!res.success) {
          return { success: false, error: res.error || '取件失败' }
        }
        return { success: true, data: res }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // ------------------ Qoder Creator 自动化批量造号 ------------------
  const pipeline = QoderCreatorPipeline.getInstance()
  pipeline.setQoderTargetGetter(deps.getQoderTarget)

  ipcMain.handle(QODER_HELPER_CHANNEL.creatorDetectBrowser, async () => {
    try {
      const data = pipeline.detectEnvironment()
      return { success: true, data }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle(
    QODER_HELPER_CHANNEL.creatorStart,
    async (event, options: QoderCreatorStartOptions): Promise<IpcResult<boolean>> => {
      try {
        const res = await pipeline.start(options, (progress) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send('qoder-creator:progress', progress)
          }
        })
        if (!res.success) {
          return { success: false, error: res.error || '启动失败' }
        }
        return { success: true, data: true }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  ipcMain.handle(QODER_HELPER_CHANNEL.creatorStop, async (): Promise<IpcResult<boolean>> => {
    try {
      pipeline.stop()
      return { success: true, data: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle(
    QODER_HELPER_CHANNEL.creatorGetStatus,
    async (): Promise<IpcResult<QoderCreatorTaskStatus>> => {
      try {
        const status = pipeline.getStatus()
        return { success: true, data: status }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  // 启动后台定时巡检（每 10 分钟一次）
  if (!checkTimer) {
    checkTimer = setInterval(
      () => {
        try {
          const data = loadQoderHelperData()
          const summary = calculateSummary(data.accounts)
          // 1. 低库存告警
          void checkLowStockAlert(data.config, summary.pending)

          // 2. 代理连通性检测告警
          if (
            data.config.alertOnProxyFailure &&
            data.config.proxy.enabled &&
            data.config.proxy.url.trim()
          ) {
            void testProxyConnection(data.config.proxy.url).then((res) => {
              if (!res.success && res.error) {
                void checkProxyFailureAlert(data.config, res.error)
              }
            })
          }
        } catch (err) {
          console.warn('[QoderHelper] Scheduled check error:', err)
        }
      },
      10 * 60 * 1000
    )
  }
}
