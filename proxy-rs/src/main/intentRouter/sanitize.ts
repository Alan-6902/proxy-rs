import { createHash } from 'node:crypto'
import {
  intentPolicyKey,
  type IntentHost,
  type IntentPolicy,
  type IntentSampleSource
} from '../../shared/intentRouter'

const HIDDEN_REASONING_PATTERNS: readonly RegExp[] = [
  /<(thinking|thought|antThinking|reasoning)>[\s\S]*?<\/\1>/gi,
  /<(thinking|thought|antThinking|reasoning)>[\s\S]*$/gi
]

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '<redacted-key>'
  ],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}\b/gi, '$1<redacted>'],
  [
    /\b(sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    '<redacted-secret>'
  ],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|cookie)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
    '$1<redacted>'
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>'],
  [/\/Users\/[^/\s"'`]+/g, '~']
]

const PROBE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:tmp|temp|var\/folders|private\/var\/folders)(?:\/|$)/i,
  /(?:^|\/)dispatch-e2e(?:\/|$)/i,
  /(?:^|\/)test-project(?:\/|$)/i,
  /(?:^|\/)__tests?__\/fixtures?(?:\/|$)/i
]

const PROBE_TEXT_PATTERNS: readonly RegExp[] = [
  /\[(?:probe|e2e|smoke|test-probe)\]/i,
  /\bdispatch-e2e\b/i,
  /探针验证|链路实测探针|合成夹具探针/
]

const MAINTENANCE_PATH_PATTERNS: readonly RegExp[] = [
  /@AI\/rules(?:\/|$)/i,
  /sparrow-doc\/@AI(?:\/|$)/i
]

const MAINTENANCE_TEXT_PATTERNS: readonly RegExp[] = [
  /\[ir-evolve:[a-z0-9]{6,16}\]/i,
  /@AI\/rules\b/i,
  /\bauto-subagents\.md\b/i,
  /\bmagpie-router-evolution\b/i,
  /(?:^|\s)\/(?:add-rule|magpie-router-evolution)(?:\s|$)/i
]

/** 清除隐藏推理块、密钥/凭据、邮箱与本机用户名路径，并按上限截断 */
export function sanitizeText(raw: string, maxChars?: number): string {
  let cleaned = raw
  for (const pattern of HIDDEN_REASONING_PATTERNS) cleaned = cleaned.replace(pattern, ' ')
  for (const [pattern, replacement] of SECRET_PATTERNS)
    cleaned = cleaned.replace(pattern, replacement)
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  if (maxChars && maxChars > 0 && cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars)}…`
  }
  return cleaned
}

/** 保留换行的轻量脱敏（用于任务报告或长文本），同时清除隐藏推理、密钥与账户信息 */
export function sanitizeMultiline(raw: string, maxChars?: number): string {
  let cleaned = raw
  for (const pattern of HIDDEN_REASONING_PATTERNS) cleaned = cleaned.replace(pattern, '')
  for (const [pattern, replacement] of SECRET_PATTERNS)
    cleaned = cleaned.replace(pattern, replacement)
  cleaned = cleaned.replace(/\r\n/g, '\n').trim()
  if (maxChars && maxChars > 0 && cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars)}…`
  }
  return cleaned
}

/** 工作区路径脱敏标签：不保存完整本机路径，只留仓库/目录末端标识用于核对 */
export function sanitizeCwdTag(cwd: string | undefined): string | undefined {
  if (!cwd || !cwd.trim()) return undefined
  const normalized = sanitizeText(cwd.trim()).replace(/\/+$/, '')
  const segments = normalized.split('/').filter(Boolean)
  if (!segments.length) return undefined
  return segments.slice(-2).join('/')
}

/**
 * 按客观信号判定样本来源：
 * - 显式指定的来源优先；
 * - 命中探针路径或探针标记 -> probe；
 * - 命中全局规则/自进化维护路径或标记 -> maintenance；
 * - 具备非空工作区路径且来自已知宿主 -> business；
 * - 其余（历史老记录无 cwd 或未知宿主）一律归 unknown，不自动当作真实业务训练证据。
 */
export function classifySampleSource(input: {
  explicit?: IntentSampleSource
  cwd?: string
  prompt?: string
  title?: string
  host?: IntentHost
}): IntentSampleSource {
  if (input.explicit) return input.explicit
  const cwd = input.cwd?.trim() ?? ''
  const text = `${input.prompt ?? ''}\n${input.title ?? ''}`
  if (
    (cwd && PROBE_PATH_PATTERNS.some((pattern) => pattern.test(cwd))) ||
    PROBE_TEXT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return 'probe'
  }
  if (
    (cwd && MAINTENANCE_PATH_PATTERNS.some((pattern) => pattern.test(cwd))) ||
    MAINTENANCE_TEXT_PATTERNS.some((pattern) => pattern.test(text))
  ) {
    return 'maintenance'
  }
  if (cwd && input.host && input.host !== 'unknown') return 'business'
  return 'unknown'
}

/** 计算策略表的确定性版本指纹，用于追溯与候选提案冲突检查 */
export function policyVersionOf(intents: IntentPolicy[]): string {
  const canonical = intents.map((item) => intentPolicyKey(item)).join('\n')
  return `pv-${createHash('sha256').update(canonical).digest('hex').slice(0, 10)}`
}
