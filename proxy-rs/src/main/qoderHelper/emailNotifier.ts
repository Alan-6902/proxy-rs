import { loadQoderHelperData, saveQoderHelperData } from './configStore'
import { sendEmailWithCommonSmtp } from '../commonSmtp'
import type { QoderHelperConfig } from '../../shared/qoderHelper'

const ONE_HOUR_MS = 60 * 60 * 1000

export async function sendEmailDirectly(
  smtp: QoderHelperConfig['smtp'],
  to: string,
  subject: string,
  text: string
): Promise<{ success: boolean; error?: string }> {
  return sendEmailWithCommonSmtp({
    to,
    subject,
    text,
    overrideSmtp: smtp.host?.trim() ? smtp : undefined
  })
}

export async function checkLowStockAlert(
  config: QoderHelperConfig,
  pendingCount: number
): Promise<boolean> {
  if (!config.alertOnLowEmailStock) return false
  if (pendingCount >= config.lowEmailThreshold) return false

  const data = loadQoderHelperData()
  const now = Date.now()
  const lastAlert = data.lastAlerts?.lowStockAt || 0

  if (now - lastAlert < ONE_HOUR_MS) {
    // 处于 1 小时告警冷却期
    return false
  }

  const subject = `【Proxy RS 告警】Qoder 待处理邮箱库存不足（剩余 ${pendingCount} 个）`
  const text = `您好，

系统检测到 Qoder 助手待处理的邮箱库存不足：
- 当前可用待处理邮箱：${pendingCount} 个
- 告警阈值：${config.lowEmailThreshold} 个
- 检测时间：${new Date().toLocaleString('zh-CN')}

请及时补充新邮箱以确保后续任务正常流转。`

  const result = await sendEmailDirectly(config.smtp, config.alertRecipient, subject, text)
  if (result.success) {
    data.lastAlerts = { ...data.lastAlerts, lowStockAt: now }
    saveQoderHelperData(data)
    console.log('[QoderHelper] Low stock alert email sent to', config.alertRecipient)
    return true
  } else {
    console.warn('[QoderHelper] Failed to send low stock alert:', result.error)
    return false
  }
}

export async function checkProxyFailureAlert(
  config: QoderHelperConfig,
  errorDetail: string
): Promise<boolean> {
  if (!config.alertOnProxyFailure || !config.proxy.enabled || !config.proxy.url.trim()) return false

  const data = loadQoderHelperData()
  const now = Date.now()
  const lastAlert = data.lastAlerts?.proxyFailureAt || 0

  if (now - lastAlert < ONE_HOUR_MS) {
    return false
  }

  const subject = `【Proxy RS 告警】Qoder 动态代理连通性异常`
  const text = `您好，

系统检测到 Qoder 助手配置的动态代理连接失败：
- 代理网关：${config.proxy.url}
- 异常详情：${errorDetail}
- 检测时间：${new Date().toLocaleString('zh-CN')}

请检查住宅代理网关可用性、密码认证或流量余额。`

  const result = await sendEmailDirectly(config.smtp, config.alertRecipient, subject, text)
  if (result.success) {
    data.lastAlerts = { ...data.lastAlerts, proxyFailureAt: now }
    saveQoderHelperData(data)
    console.log('[QoderHelper] Proxy failure alert email sent to', config.alertRecipient)
    return true
  } else {
    console.warn('[QoderHelper] Failed to send proxy failure alert:', result.error)
    return false
  }
}
