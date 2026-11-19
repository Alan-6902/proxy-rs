import { describe, expect, it } from 'vitest'
import { parseAccountLine } from '../../src/main/qoderHelper/configStore'
import { normalizeProxyUrl } from '../../src/main/qoderHelper/proxyTester'

describe('Qoder 助手账号解析与代理测试', () => {
  it('正确解析四段发货格式：邮箱----密码----clientId----refreshToken', () => {
    const line = 'user@outlook.com----pwd123----client-guid-456----rt-token-789'
    const parsed = parseAccountLine(line)
    expect(parsed).toEqual({
      email: 'user@outlook.com',
      password: 'pwd123',
      clientId: 'client-guid-456',
      refreshToken: 'rt-token-789'
    })
  })

  it('正确解析三段格式：邮箱----clientId----refreshToken', () => {
    const line = 'dev@outlook.com----client-guid-456----rt-token-789'
    const parsed = parseAccountLine(line)
    expect(parsed).toEqual({
      email: 'dev@outlook.com',
      clientId: 'client-guid-456',
      refreshToken: 'rt-token-789'
    })
  })

  it('正确解析独立 PAT 格式', () => {
    const line = 'pt-8c6e215d5a50d0ee8c6e215d5a50d0ee'
    const parsed = parseAccountLine(line)
    expect(parsed?.pat).toBe('pt-8c6e215d5a50d0ee8c6e215d5a50d0ee')
    expect(parsed?.email).toContain('pat_')
  })

  it('正确解析 邮箱----PAT 格式', () => {
    const line = 'alice@example.com----pt-8c6e215d5a50d0ee8c6e215d5a50d0ee'
    const parsed = parseAccountLine(line)
    expect(parsed).toEqual({
      email: 'alice@example.com',
      pat: 'pt-8c6e215d5a50d0ee8c6e215d5a50d0ee'
    })
  })

  it('空行或注释行返回 null', () => {
    expect(parseAccountLine('')).toBeNull()
    expect(parseAccountLine('   ')).toBeNull()
    expect(parseAccountLine('# 这是一行注释')).toBeNull()
  })

  it('normalizeProxyUrl 正确转换 host:port:user:pass 格式', () => {
    const raw = 'gate.smartproxy.com:7000:myuser:mypass'
    expect(normalizeProxyUrl(raw)).toBe('http://myuser:mypass@gate.smartproxy.com:7000')
  })

  it('normalizeProxyUrl 保留已有 http/https 协议前缀', () => {
    const raw = 'http://user:pass@127.0.0.1:8080'
    expect(normalizeProxyUrl(raw)).toBe(raw)
  })
})
