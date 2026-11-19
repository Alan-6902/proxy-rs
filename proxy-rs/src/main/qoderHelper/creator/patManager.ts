import type { Page } from 'playwright-core'

export interface CreatePatResult {
  status: number
  body: string
  token?: string
  error?: string
}

export class PatManager {
  /**
   * 通过已登录的浏览器会话创建 Personal Access Token (PAT)
   */
  static async create(page: Page, namePrefix = 'farm'): Promise<CreatePatResult> {
    try {
      const response = await page.evaluate(
        async ({ prefix }) => {
          const exp = new Date()
          exp.setHours(23, 59, 59, 999)
          exp.setMonth(exp.getMonth() + 12) // 有效期 1 年

          const csrf = (window as any).csrfToken || ''
          const res = await fetch('/api/v1/me/personal-access-tokens', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-CSRF-TOKEN': csrf,
              'x-requested-with': 'XMLHttpRequest'
            },
            credentials: 'include',
            body: JSON.stringify({
              name: `${prefix}-${Date.now()}`,
              expires_at: exp.valueOf()
            })
          })

          return {
            status: res.status,
            body: await res.text()
          }
        },
        { prefix: namePrefix }
      )

      const token = this.extractToken(response)
      return {
        status: response.status,
        body: response.body,
        token: token || undefined
      }
    } catch (e: any) {
      return {
        status: 0,
        body: '',
        error: e?.message || String(e)
      }
    }
  }

  /**
   * 从响应中提取有效的 pt-... Token
   */
  static extractToken(response: { status: number; body: string }): string | null {
    if (response.status !== 201 && response.status !== 200) {
      return null
    }

    try {
      const data = JSON.parse(response.body)
      const token = data.token
      if (token && typeof token === 'string' && token.length >= 64) {
        return token
      }
    } catch {
      // 忽略 JSON 解析错误，尝试正则匹配
    }

    const match = /"token"\s*:\s*"(pt-[A-Za-z0-9_\-]+)"/.exec(response.body)
    if (match && match[1] && match[1].length >= 64) {
      return match[1]
    }

    return null
  }
}
