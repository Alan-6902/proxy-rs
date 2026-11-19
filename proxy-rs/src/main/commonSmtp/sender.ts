import nodemailer from 'nodemailer'
import { resolveCommonSmtp } from './store'
import type { CommonSmtpConfig } from '../../shared/commonSmtp'

export interface SendEmailOptions {
  to: string
  subject: string
  text: string
  html?: string
  overrideSmtp?: CommonSmtpConfig
}

export async function sendEmailWithCommonSmtp(
  options: SendEmailOptions
): Promise<{ success: boolean; error?: string; source?: string }> {
  const to = options.to.trim()
  if (!to) {
    return { success: false, error: '收件邮箱不能为空' }
  }

  const smtp = options.overrideSmtp?.host?.trim()
    ? { ...options.overrideSmtp, source: '自定义配置' }
    : await resolveCommonSmtp()

  if (!smtp || !smtp.host?.trim() || !smtp.from?.trim()) {
    return {
      success: false,
      error: '未找到可用的发信配置，请在任务管理或设置中配置 SMTP 发件邮箱'
    }
  }

  const transporter = nodemailer.createTransport({
    host: smtp.host.trim(),
    port: smtp.port || 465,
    secure: smtp.secure !== false,
    requireTLS: smtp.secure === false,
    auth: smtp.username?.trim()
      ? { user: smtp.username.trim(), pass: smtp.password || '' }
      : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000
  })

  try {
    await transporter.sendMail({
      from: smtp.from.trim(),
      to,
      subject: options.subject,
      text: options.text,
      html: options.html
    })
    return { success: true, source: smtp.source }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { success: false, error: msg, source: smtp.source }
  } finally {
    transporter.close()
  }
}
