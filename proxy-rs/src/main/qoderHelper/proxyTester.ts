import { fetch, ProxyAgent } from 'undici'
import type { QoderProxyTestResult } from '../../shared/qoderHelper'

export function normalizeProxyUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''

  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('socks5://')
  ) {
    return trimmed
  }

  // 格式 host:port:user:pass
  const parts = trimmed.split(':')
  if (parts.length === 4) {
    const [host, port, user, pass] = parts
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`
  }

  // 格式 host:port
  if (parts.length === 2) {
    return `http://${parts[0]}:${parts[1]}`
  }

  return trimmed
}

export async function testProxyConnection(rawUrl: string): Promise<QoderProxyTestResult> {
  const proxyUrl = normalizeProxyUrl(rawUrl)
  if (!proxyUrl) {
    return { success: false, error: '未输入代理地址' }
  }

  const startTime = Date.now()
  let agent: ProxyAgent | null = null

  try {
    agent = new ProxyAgent(proxyUrl)
    const response = await fetch('https://api.ipify.org?format=json', {
      dispatcher: agent as never,
      signal: AbortSignal.timeout(12_000)
    })

    if (!response.ok) {
      return {
        success: false,
        error: `代理响应异常 HTTP ${response.status}: ${response.statusText}`
      }
    }

    const json = (await response.json()) as { ip?: string }
    const latencyMs = Date.now() - startTime
    return {
      success: true,
      ip: json.ip || '未知 IP',
      latencyMs
    }
  } catch (err) {
    const latencyMs = Date.now() - startTime
    const message = err instanceof Error ? err.message : String(err)
    return {
      success: false,
      latencyMs,
      error: `代理连接失败 (${latencyMs}ms): ${message}`
    }
  } finally {
    if (agent) {
      try {
        await agent.close()
      } catch {
        // ignore
      }
    }
  }
}
