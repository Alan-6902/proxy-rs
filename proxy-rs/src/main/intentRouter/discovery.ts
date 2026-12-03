import { readFileSync } from 'node:fs'
import {
  INTENT_DISCOVER_TIMEOUT_MS,
  MAGPIE_DEFAULT_ADDR,
  type IntentDiscoveredSource,
  type IntentKeySource,
  type IntentModelEndpoint,
  type IntentSourceKind
} from '../../shared/intentRouter'
import { isBannedModel, listModelEntries, readKiroClientKey } from './classifier'

/** kiro-rs 配置读不出来时按默认端口探测 */
const DEFAULT_PORTS = { kiro: 12888, qoder: 12890, aihub: 12891 } as const
const SOURCE_LABELS: Record<IntentSourceKind, string> = {
  kiro: 'Kiro RS',
  qoder: 'Qoder RS',
  aihub: 'AIHub RS',
  magpie: 'Magpie'
}
/** 只认本机 host:port，避免 gateway.json 被改成外部地址后把提示词发出去 */
const LOOPBACK_ADDR = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/

interface SourcePlan {
  kind: IntentSourceKind
  baseUrl: string
  keySource: IntentKeySource
  apiKey: string | null
  /** 计划阶段就已知的问题（如配置读不出） */
  note?: string
}

export interface DiscoverOptions {
  kiroConfigPath: string
  magpieGatewayPath: string
  timeoutMs?: number
}

/** 读 Magpie 网关地址；文件不在或地址不是本机时退回默认地址 */
export function readMagpieAddr(gatewayPath: string): string {
  try {
    const addr = (JSON.parse(readFileSync(gatewayPath, 'utf8')) as { addr?: unknown }).addr
    if (typeof addr === 'string' && LOOPBACK_ADDR.test(addr.trim())) return addr.trim()
  } catch {
    // 网关没跑过时没有这个文件，按默认地址试
  }
  return MAGPIE_DEFAULT_ADDR
}

function plans(options: DiscoverOptions): SourcePlan[] {
  let ports: { kiro: number; qoder: number; aihub: number } = { ...DEFAULT_PORTS }
  let apiKey: string | null = null
  let note: string | undefined
  try {
    const config = readKiroClientKey(options.kiroConfigPath)
    ports = { kiro: config.port, qoder: config.qoderPort, aihub: config.aihubPort }
    apiKey = config.apiKey
  } catch (error) {
    note = (error as Error).message
  }
  const local = (['kiro', 'qoder', 'aihub'] as const).map(
    (kind): SourcePlan => ({
      kind,
      baseUrl: `http://127.0.0.1:${ports[kind]}`,
      keySource: 'kiroConfig',
      apiKey,
      ...(note ? { note } : {})
    })
  )
  return [
    ...local,
    {
      kind: 'magpie',
      baseUrl: `http://${readMagpieAddr(options.magpieGatewayPath)}`,
      // Magpie 网关在本机不校验调用方密钥
      keySource: 'none',
      apiKey: null
    }
  ]
}

async function probe(plan: SourcePlan, timeoutMs: number): Promise<IntentDiscoveredSource> {
  const base = {
    kind: plan.kind,
    label: SOURCE_LABELS[plan.kind],
    protocol: 'anthropic' as const,
    baseUrl: plan.baseUrl,
    keySource: plan.keySource
  }
  const endpoint: IntentModelEndpoint = {
    id: plan.kind,
    label: base.label,
    protocol: base.protocol,
    baseUrl: plan.baseUrl,
    model: '-',
    keySource: plan.keySource
  }
  try {
    const entries = await listModelEntries(endpoint, plan.apiKey, timeoutMs)
    const allowed = entries.filter((entry) => !isBannedModel(entry))
    return {
      ...base,
      online: true,
      ...(plan.note ? { error: plan.note } : {}),
      models: allowed.map(({ id, label }) => ({ id, label })),
      excluded: entries.length - allowed.length
    }
  } catch (error) {
    return {
      ...base,
      online: false,
      error: plan.note ?? (error as Error).message,
      models: [],
      excluded: 0
    }
  }
}

/** 并行探测本机反代与 Magpie 网关的模型列表；单个来源失败只标离线 */
export function discoverSources(options: DiscoverOptions): Promise<IntentDiscoveredSource[]> {
  const timeoutMs = options.timeoutMs ?? INTENT_DISCOVER_TIMEOUT_MS
  return Promise.all(plans(options).map((plan) => probe(plan, timeoutMs)))
}
