import { extractOtpFromText } from '../leadbeeFetcher'

export interface TempmailMessage {
  id?: string
  subject?: string
  body?: string
  from?: string
  receivedAt?: string
}

export class TempikClient {
  private baseUrl: string
  private sessionId?: string
  private domains: string[] = []

  constructor(baseUrl = 'https://tempik.example.com/api') {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
  }

  private async fetchDomains(): Promise<string[]> {
    if (this.domains.length > 0) return this.domains
    try {
      const res = await fetch(`${this.baseUrl}/config`, {
        headers: {
          Accept: 'application/json',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36'
        }
      })
      if (res.ok) {
        const data: any = await res.json()
        this.domains = data.mailDomains || [data.mailDomain || 'exse7en.fr']
        return this.domains
      }
    } catch {
      // 忽略
    }
    this.domains = ['exse7en.fr']
    return this.domains
  }

  async initSession(): Promise<string> {
    if (this.sessionId) return this.sessionId
    const res = await fetch(`${this.baseUrl}/session`, {
      headers: {
        Accept: 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36'
      }
    })
    const data: any = await res.json()
    this.sessionId = data.sessionId || data.id || data.session_id
    if (!this.sessionId) {
      throw new Error('未能从临时邮箱服务获取有效 session_id')
    }
    return this.sessionId
  }

  async createInbox(domainChoice?: string): Promise<string> {
    await this.initSession()
    const domains = await this.fetchDomains()
    const domain = domainChoice || domains[Math.floor(Math.random() * domains.length)]

    const res = await fetch(`${this.baseUrl}/inboxes`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-session-id': this.sessionId!,
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36'
      },
      body: JSON.stringify({ domain })
    })

    const data: any = await res.json()
    const address = data.address || data.email || data.inbox
    if (!address) {
      throw new Error(`创建临时邮箱失败: ${JSON.stringify(data)}`)
    }
    return address
  }

  async waitForOtp(
    email: string,
    maxWaitSec = 120,
    intervalSec = 4,
    onPoll?: (secondsLeft: number) => void
  ): Promise<string | null> {
    const startTime = Date.now()
    const deadline = startTime + maxWaitSec * 1000

    while (Date.now() < deadline) {
      const left = Math.round((deadline - Date.now()) / 1000)
      onPoll?.(left)

      try {
        const res = await fetch(`${this.baseUrl}/inboxes/${encodeURIComponent(email)}/messages`, {
          headers: {
            Accept: 'application/json',
            'x-session-id': this.sessionId || '',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36'
          }
        })
        if (res.ok) {
          const messages: any[] = await res.json()
          if (Array.isArray(messages) && messages.length > 0) {
            for (const msg of messages) {
              const text = `${msg.subject || ''} ${msg.body || ''}`
              const otp = extractOtpFromText(text)
              if (otp) {
                return otp
              }
            }
          }
        }
      } catch {
        // 继续等待
      }

      await new Promise((r) => setTimeout(r, intervalSec * 1000))
    }

    return null
  }
}
