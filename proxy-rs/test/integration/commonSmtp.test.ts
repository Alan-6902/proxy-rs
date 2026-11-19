import { describe, expect, it, vi } from 'vitest'
import { getCommonSmtpView, resolveCommonSmtp } from '../../src/main/commonSmtp/store'

vi.mock('../../src/main/kskAutomation/configStore', () => ({
  loadKskAutomationStore: vi.fn().mockResolvedValue({
    version: 1,
    tasks: [
      {
        id: 'task-1',
        name: '自动拉取 KSK',
        type: 'ksk_pull',
        enabled: true,
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        config: {
          smtpHost: 'smtp.qq.com',
          smtpPort: 465,
          smtpSecure: true,
          smtpUsername: 'bot@qq.com',
          smtpFrom: 'Proxy RS <bot@qq.com>',
          smtpTo: 'owner@example.com'
        },
        secrets: {
          smtpPassword: 'secret-smtp-auth-code'
        }
      }
    ]
  })
}))

describe('公共 SMTP 配置服务', () => {
  it('能自动从任务管理现有任务中解析出公共 SMTP 配置', async () => {
    const resolved = await resolveCommonSmtp()
    expect(resolved).not.toBeNull()
    expect(resolved?.host).toBe('smtp.qq.com')
    expect(resolved?.port).toBe(465)
    expect(resolved?.secure).toBe(true)
    expect(resolved?.username).toBe('bot@qq.com')
    expect(resolved?.from).toBe('Proxy RS <bot@qq.com>')
    expect(resolved?.password).toBe('secret-smtp-auth-code')
    expect(resolved?.source).toContain('自动拉取 KSK')
  })

  it('getCommonSmtpView 正确脱敏密码并暴露配置就绪状态', async () => {
    const view = await getCommonSmtpView()
    expect(view.configured).toBe(true)
    expect(view.host).toBe('smtp.qq.com')
    expect(view.hasPassword).toBe(true)
    expect(view.source).toContain('自动拉取 KSK')
    expect((view as unknown as Record<string, unknown>).password).toBeUndefined()
  })
})
