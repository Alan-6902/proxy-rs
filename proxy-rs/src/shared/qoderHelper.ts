export const QODER_HELPER_CHANNEL = {
  getConfig: 'qoder-helper:get-config',
  saveConfig: 'qoder-helper:save-config',
  listAccounts: 'qoder-helper:list-accounts',
  importAccounts: 'qoder-helper:import-accounts',
  deleteAccount: 'qoder-helper:delete-account',
  clearAccounts: 'qoder-helper:clear-accounts',
  syncAccountToPool: 'qoder-helper:sync-account-to-pool',
  syncAllPendingToPool: 'qoder-helper:sync-all-pending-to-pool',
  testProxy: 'qoder-helper:test-proxy',
  testEmail: 'qoder-helper:test-email',
  getProxyStats: 'qoder-helper:get-proxy-stats',
  fetchMails: 'qoder-helper:fetch-mails'
} as const

export interface QoderHelperConfig {
  /** 创建/导入账号后自动同步至 Qoder 反代池 */
  autoSyncToProxy: boolean
  /** 接收告警的邮箱，默认 1059857233@qq.com */
  alertRecipient: string
  /** 邮箱库存少于阈值时发送告警 */
  alertOnLowEmailStock: boolean
  /** 低库存告警阈值，默认 10 */
  lowEmailThreshold: number
  /** 动态住宅代理失效时发送告警 */
  alertOnProxyFailure: boolean
  /** 代理配置 */
  proxy: {
    enabled: boolean
    url: string
  }
  /** SMTP 配置（用于发送告警邮件） */
  smtp: {
    host: string
    port: number
    secure: boolean
    username: string
    password?: string
    from: string
  }
}

export type QoderImportAccountStatus = 'pending' | 'in_pool' | 'error'

export interface QoderImportedAccount {
  id: string
  email: string
  password?: string
  clientId?: string
  refreshToken?: string
  pat?: string
  status: QoderImportAccountStatus
  error?: string
  importedAt: number
  updatedAt: number
}

export interface QoderHelperSummary {
  total: number
  pending: number
  inPool: number
  error: number
}

export interface QoderProxyTestResult {
  success: boolean
  ip?: string
  latencyMs?: number
  error?: string
}

export interface QoderProxyStats {
  availableCredits: number
  usedCredits: number
  expiringCredits: number
  totalAccounts: number
  availableAccounts: number
}

export interface QoderFetchedMessage {
  id?: string
  from?: string
  subject?: string
  date?: string
  body?: string
  otp?: string
}

export interface QoderFetchMailResult {
  success: boolean
  messages: QoderFetchedMessage[]
  newRefreshToken?: string
  latestOtp?: string
  error?: string
}

export const DEFAULT_QODER_HELPER_CONFIG: QoderHelperConfig = {
  autoSyncToProxy: true,
  alertRecipient: '1059857233@qq.com',
  alertOnLowEmailStock: true,
  lowEmailThreshold: 10,
  alertOnProxyFailure: true,
  proxy: {
    enabled: false,
    url: ''
  },
  smtp: {
    host: '',
    port: 465,
    secure: true,
    username: '',
    password: '',
    from: ''
  }
}
