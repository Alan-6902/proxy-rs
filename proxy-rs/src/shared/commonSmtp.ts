export interface CommonSmtpConfig {
  host: string
  port: number
  secure: boolean
  username: string
  password?: string
  from: string
  to?: string
}

export interface CommonSmtpView {
  configured: boolean
  host?: string
  port?: number
  secure?: boolean
  username?: string
  from?: string
  source?: string
  hasPassword?: boolean
}

export const COMMON_SMTP_CHANNEL = {
  getView: 'common-smtp:get-view',
  saveConfig: 'common-smtp:save-config',
  sendTestEmail: 'common-smtp:send-test-email'
} as const
