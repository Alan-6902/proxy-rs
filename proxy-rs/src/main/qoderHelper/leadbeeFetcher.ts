import { updateAccountRecord } from './configStore'
import type { QoderFetchedMessage, QoderFetchMailResult } from '../../shared/qoderHelper'

const HEADERS = {
  'Content-Type': 'application/json',
  Origin: 'https://mail.leadbee.cn',
  Referer: 'https://mail.leadbee.cn/',
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
}

/** 从邮件主题或正文中提取 6 位验证码 */
export function extractOtpFromText(text?: string): string | undefined {
  if (!text) return undefined

  // 1. 优先匹配带提示词的验证码，如 "验证码 123456" 或 "code is 123456"
  const keywordMatch = /(?:验证码|校验码|动态码|code|otp|passcode)[^\d]{0,10}(\d{6})\b/i.exec(text)
  if (keywordMatch) return keywordMatch[1]

  // 2. 匹配通用的 6 位连续纯数字
  const matches = text.match(/\b\d{6}\b/g)
  if (matches && matches.length > 0) {
    return matches[0]
  }

  return undefined
}

export interface FetchLeadbeeInput {
  accountId?: string
  email: string
  clientId: string
  refreshToken: string
  folder?: string
}

interface RawLeadbeeResponse {
  success: boolean
  messages?: Array<{
    id?: string
    from?: string | { emailAddress?: { address?: string; name?: string } }
    subject?: string
    date?: string
    receivedDateTime?: string
    body?: string | { content?: string }
    bodyPreview?: string
  }>
  refreshToken?: string
  error?: {
    code?: string
    message?: string
  }
}

export async function fetchLeadbeeMails(input: FetchLeadbeeInput): Promise<QoderFetchMailResult> {
  const email = input.email.trim()
  const clientId = input.clientId.trim()
  const refreshToken = input.refreshToken.trim()
  const folder = input.folder || 'inbox'

  if (!email || !clientId || !refreshToken) {
    return {
      success: false,
      messages: [],
      error: '邮箱、clientId 与 refreshToken 不能为空'
    }
  }

  const payload = {
    email,
    clientId,
    refreshToken,
    folder,
    limit: 10
  }

  // 优先调 graph，失败尝试 imap
  const endpoints = ['https://mail.leadbee.cn/api/graph', 'https://mail.leadbee.cn/api/imap']

  let lastError = '取件服务无响应'

  // 1. 优先尝试飞宇接码接口 (https://fyui.top/api/fetch)
  try {
    const fyuiPayload = {
      email,
      clientId,
      refreshToken,
      mode: 'mixed',
      mailbox: 'both',
      top: 10,
      tenant: 'consumers',
      endpoint: 'mail-new',
      timeout: 40,
      includeBody: false,
      returnRefreshToken: true
    }

    const fyuiRes = await fetch('https://fyui.top/api/fetch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        origin: 'https://fyui.top',
        referer: 'https://fyui.top/',
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
      },
      body: JSON.stringify(fyuiPayload),
      signal: AbortSignal.timeout(20_000)
    })

    if (fyuiRes.ok) {
      const fyuiData = (await fyuiRes.json()) as any
      if (fyuiData && fyuiData.ok) {
        if (fyuiData.new_refresh_token && fyuiData.new_refresh_token !== refreshToken && input.accountId) {
          updateAccountRecord(input.accountId, { refreshToken: fyuiData.new_refresh_token })
        }

        const rawMsgs = Array.isArray(fyuiData.messages) ? fyuiData.messages : []
        const parsed: QoderFetchedMessage[] = []
        let latestOtp: string | undefined

        // 优先检查接口解析出的 codes 列表
        if (Array.isArray(fyuiData.codes) && fyuiData.codes.length > 0) {
          for (const c of fyuiData.codes) {
            if (c.code) {
              const otp = extractOtpFromText(c.code)
              if (otp) {
                latestOtp = otp
                break
              }
            }
          }
        }

        for (const m of rawMsgs) {
          const subject = m.subject || ''
          const body = m.preview || m.content || ''
          const otp = extractOtpFromText(`${subject} ${body}`)
          if (!latestOtp && otp) latestOtp = otp

          let fromStr = ''
          if (typeof m.from === 'string') fromStr = m.from
          else if (m.from?.address) fromStr = `${m.from.name || ''} <${m.from.address}>`.trim()

          parsed.push({
            id: String(m.index || m.id || ''),
            from: fromStr,
            subject,
            date: m.time || '',
            body,
            otp
          })
        }

        return {
          success: true,
          messages: parsed,
          newRefreshToken: fyuiData.new_refresh_token,
          latestOtp
        }
      }
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
  }

  // 2. 尝试 Leadbee 接口
  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000)
      })

      const data = (await res.json()) as RawLeadbeeResponse

      if (!res.ok || !data.success) {
        lastError = data.error?.message || `HTTP ${res.status}: 取件失败`
        continue
      }

      // 若服务返回了更新的 refreshToken，自动更新保存
      if (data.refreshToken && data.refreshToken !== refreshToken && input.accountId) {
        updateAccountRecord(input.accountId, { refreshToken: data.refreshToken })
      }

      const rawMessages = Array.isArray(data.messages) ? data.messages : []
      const parsedMessages: QoderFetchedMessage[] = []
      let latestOtp: string | undefined

      for (const msg of rawMessages) {
        let fromStr = ''
        if (typeof msg.from === 'string') {
          fromStr = msg.from
        } else if (msg.from?.emailAddress) {
          fromStr = msg.from.emailAddress.name
            ? `${msg.from.emailAddress.name} <${msg.from.emailAddress.address}>`
            : msg.from.emailAddress.address || ''
        }

        let bodyStr = ''
        if (typeof msg.body === 'string') {
          bodyStr = msg.body
        } else if (msg.body?.content) {
          bodyStr = msg.body.content
        } else if (msg.bodyPreview) {
          bodyStr = msg.bodyPreview
        }

        const dateStr = msg.date || msg.receivedDateTime || ''
        const subject = msg.subject || '（无主题）'
        const otp = extractOtpFromText(`${subject} ${bodyStr}`)

        if (!latestOtp && otp) {
          latestOtp = otp
        }

        parsedMessages.push({
          id: msg.id,
          from: fromStr,
          subject,
          date: dateStr,
          body: bodyStr,
          otp
        })
      }

      return {
        success: true,
        messages: parsedMessages,
        newRefreshToken: data.refreshToken,
        latestOtp
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
  }

  // 3. 兜底方案：直连微软官方 OAuth2 & Microsoft Graph API
  try {
    const tokenRes = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope: 'https://graph.microsoft.com/Mail.Read offline_access'
      }),
      signal: AbortSignal.timeout(15_000)
    })

    if (tokenRes.ok) {
      const tokenData = (await tokenRes.json()) as any
      const accessToken = tokenData.access_token
      const newRt = tokenData.refresh_token
      if (newRt && newRt !== refreshToken && input.accountId) {
        updateAccountRecord(input.accountId, { refreshToken: newRt })
      }

      if (accessToken) {
        const mailRes = await fetch(
          'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=5&$orderby=receivedDateTime%20desc',
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: 'application/json'
            },
            signal: AbortSignal.timeout(15_000)
          }
        )

        if (mailRes.ok) {
          const mailData = (await mailRes.json()) as any
          const list = Array.isArray(mailData.value) ? mailData.value : []
          const parsed: QoderFetchedMessage[] = []
          let latestOtp: string | undefined

          for (const m of list) {
            const subject = m.subject || ''
            const body = m.body?.content || m.bodyPreview || ''
            const otp = extractOtpFromText(`${subject} ${body}`)
            if (!latestOtp && otp) latestOtp = otp
            parsed.push({
              id: m.id,
              from: m.from?.emailAddress?.address || '',
              subject,
              date: m.receivedDateTime,
              body,
              otp
            })
          }

          return {
            success: true,
            messages: parsed,
            newRefreshToken: newRt,
            latestOtp
          }
        }
      }
    }
  } catch (err) {
    lastError = `直连微软 Graph 失败: ${err instanceof Error ? err.message : String(err)}`
  }

  return {
    success: false,
    messages: [],
    error: lastError
  }
}
