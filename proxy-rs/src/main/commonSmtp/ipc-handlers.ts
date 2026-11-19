import { ipcMain } from 'electron'
import {
  COMMON_SMTP_CHANNEL,
  type CommonSmtpConfig,
  type CommonSmtpView
} from '../../shared/commonSmtp'
import type { IpcResult } from '../../shared/ipcResult'
import { getCommonSmtpView, saveCommonSmtp } from './store'
import { sendEmailWithCommonSmtp } from './sender'

export function registerCommonSmtpIpcHandlers(): void {
  ipcMain.handle(COMMON_SMTP_CHANNEL.getView, async (): Promise<IpcResult<CommonSmtpView>> => {
    try {
      const view = await getCommonSmtpView()
      return { success: true, data: view }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle(
    COMMON_SMTP_CHANNEL.saveConfig,
    async (_event, config: CommonSmtpConfig): Promise<IpcResult<CommonSmtpView>> => {
      try {
        await saveCommonSmtp(config)
        const view = await getCommonSmtpView()
        return { success: true, data: view }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )

  ipcMain.handle(
    COMMON_SMTP_CHANNEL.sendTestEmail,
    async (
      _event,
      to: string,
      overrideSmtp?: CommonSmtpConfig
    ): Promise<IpcResult<{ success: boolean; source?: string }>> => {
      try {
        const res = await sendEmailWithCommonSmtp({
          to,
          subject: '【Proxy RS】公共 SMTP 邮件发信测试',
          text: `您好，

这是一封来自 Proxy RS 的测试邮件。
如果您收到了这封邮件，说明公共 SMTP 发信配置正常有效！

- 发信时间：${new Date().toLocaleString('zh-CN')}
- 发信通道：${overrideSmtp ? '自定义临时测试' : '全局公共配置/任务管理共享通道'}`,
          overrideSmtp
        })

        if (!res.success) {
          return { success: false, error: res.error || '发送测试邮件失败' }
        }

        return { success: true, data: { success: true, source: res.source } }
      } catch (err) {
        return { success: false, error: String(err) }
      }
    }
  )
}
