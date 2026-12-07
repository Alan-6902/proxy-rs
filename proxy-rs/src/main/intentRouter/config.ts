import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  INTENT_AGENTS,
  INTENT_EFFORTS,
  INTENT_EVENT_PROMPT_CHARS,
  INTENT_EVOLVE_SCHEDULES,
  INTENT_EXAMPLE_LIMIT,
  INTENT_KEY_SOURCES,
  INTENT_OTHER,
  INTENT_PROTOCOLS,
  INTENT_ROUTER_CONFIG_VERSION,
  INTENT_TIER_IDS,
  INTENT_TIER_LABELS,
  defaultIntentRouterConfig,
  type IntentAgent,
  type IntentExample,
  type IntentModelEndpoint,
  type IntentModelEndpointInput,
  type IntentPolicy,
  type IntentRouterConfig,
  type IntentRouterConfigInput,
  type IntentRouterConfigView,
  type IntentTestCase,
  type IntentTierId,
  mergeIntentEdits,
  orcaCanDispatchEffort
} from '../../shared/intentRouter'

export const INTENT_ROUTER_CONFIG_FILE = 'intent-router.json'

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const TEXT_LIMIT = 2_000
const LIST_LIMIT = 200
const PORT_MIN = 1024
const PORT_MAX = 65535

export class IntentConfigError extends Error {}

function text(value: unknown, field: string, limit = TEXT_LIMIT): string {
  if (typeof value !== 'string') throw new IntentConfigError(`${field} 必须是字符串`)
  if (value.length > limit) throw new IntentConfigError(`${field} 过长`)
  return value.trim()
}

function oneOf<T extends string>(value: unknown, options: readonly T[], field: string): T {
  if (typeof value === 'string' && (options as readonly string[]).includes(value)) return value as T
  throw new IntentConfigError(`${field} 取值无效`)
}

function id(value: unknown, field: string): string {
  const result = text(value, field, 64)
  if (!ID_PATTERN.test(result)) throw new IntentConfigError(`${field} 只能用字母、数字、- 和 _`)
  return result
}

function bounded(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw new IntentConfigError(`${field} 必须在 ${min} 到 ${max} 之间`)
  return value
}

function list<T>(value: unknown, field: string): T[] {
  if (!Array.isArray(value) || value.length > LIST_LIMIT)
    throw new IntentConfigError(`${field} 必须是不超过 ${LIST_LIMIT} 项的列表`)
  return value as T[]
}

function baseUrl(value: unknown): string {
  const raw = text(value, 'baseUrl', 512).replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new IntentConfigError('baseUrl 不是有效地址')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new IntentConfigError('baseUrl 只支持 http 或 https')
  return raw
}

function endpoint(
  raw: IntentModelEndpointInput,
  previous?: IntentModelEndpoint
): IntentModelEndpoint {
  const keySource = oneOf(raw.keySource, INTENT_KEY_SOURCES, 'keySource')
  const result: IntentModelEndpoint = {
    id: id(raw.id, 'id'),
    label: text(raw.label, 'label', 80),
    protocol: oneOf(raw.protocol, INTENT_PROTOCOLS, 'protocol'),
    baseUrl: baseUrl(raw.baseUrl),
    model: text(raw.model, 'model', 200),
    keySource
  }
  if (!result.model) throw new IntentConfigError('model 不能为空')
  if (keySource === 'manual') {
    const key = raw.apiKey === undefined ? previous?.apiKey : text(raw.apiKey, 'apiKey', 1_000)
    if (key) result.apiKey = key
  }
  return result
}

/** 校验单条档位策略：id 必须是固定四档之一，label 固定为该档显示名 */
export function validatePolicy(raw: unknown): IntentPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new IntentConfigError('策略条目格式无效')
  const rec = raw as Record<string, unknown>
  const tierId = oneOf<IntentTierId>(rec.id, INTENT_TIER_IDS, 'intent.id')
  if (rec.label !== undefined) text(rec.label, 'intent.label', 80)
  const result: IntentPolicy = {
    id: tierId,
    label: INTENT_TIER_LABELS[tierId],
    description: text(rec.description, 'intent.description', 400),
    agent: oneOf<IntentAgent>(rec.agent, INTENT_AGENTS, 'intent.agent'),
    model: text(rec.model, 'intent.model', 200),
    effort: oneOf(rec.effort, INTENT_EFFORTS, 'intent.effort')
  }
  // Orca 要求 --effort 必须和 --model 一起给
  if (result.effort && !result.model)
    throw new IntentConfigError(`${result.label}：指定强度时必须指定模型`)
  if (!orcaCanDispatchEffort(result.agent, result.effort))
    throw new IntentConfigError(
      `${result.label}：Orca 不支持给 ${result.agent} 用 ${result.effort} 强度`
    )
  return result
}

function testCase(raw: IntentTestCase): IntentTestCase {
  const result = {
    expected: id(raw.expected, 'testCase.expected'),
    prompt: text(raw.prompt, 'testCase.prompt')
  }
  if (!result.prompt) throw new IntentConfigError('测试提示词不能为空')
  return result
}

function example(raw: IntentExample): IntentExample {
  const result = {
    prompt: text(raw?.prompt, 'example.prompt', INTENT_EVENT_PROMPT_CHARS),
    intent: id(raw?.intent, 'example.intent'),
    at: bounded(raw?.at, 'example.at', 0, Number.MAX_SAFE_INTEGER)
  }
  if (!result.prompt) throw new IntentConfigError('示例提示词不能为空')
  return result
}

function unique<T>(items: T[], key: (item: T) => string, field: string): T[] {
  const seen = new Set<string>()
  for (const item of items) {
    const value = key(item)
    if (seen.has(value)) throw new IntentConfigError(`${field} 重复：${value}`)
    seen.add(value)
  }
  return items
}

/** 把一次保存合并进当前配置并整体校验；任何字段无效都整次拒绝 */
export function mergeIntentConfig(
  current: IntentRouterConfig,
  input: IntentRouterConfigInput
): IntentRouterConfig {
  const next: IntentRouterConfig = { ...current }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new IntentConfigError('enabled 必须是布尔值')
    next.enabled = input.enabled
  }
  if (input.classifyEnabled !== undefined) {
    if (typeof input.classifyEnabled !== 'boolean')
      throw new IntentConfigError('classifyEnabled 必须是布尔值')
    next.classifyEnabled = input.classifyEnabled
  }
  if (input.port !== undefined)
    next.port = Math.round(bounded(input.port, 'port', PORT_MIN, PORT_MAX))
  if (input.timeoutMs !== undefined)
    next.timeoutMs = Math.round(bounded(input.timeoutMs, 'timeoutMs', 500, 60_000))
  if (input.maxTokens !== undefined)
    next.maxTokens = Math.round(bounded(input.maxTokens, 'maxTokens', 32, 4_096))
  if (input.minConfidence !== undefined)
    next.minConfidence = bounded(input.minConfidence, 'minConfidence', 0, 1)
  if (input.askBelow !== undefined) next.askBelow = bounded(input.askBelow, 'askBelow', 0, 1)
  if (input.minPromptChars !== undefined)
    next.minPromptChars = Math.round(bounded(input.minPromptChars, 'minPromptChars', 0, 200))
  if (input.jevEnabled !== undefined) {
    if (typeof input.jevEnabled !== 'boolean')
      throw new IntentConfigError('jevEnabled 必须是布尔值')
    next.jevEnabled = input.jevEnabled
  }
  if (input.jevPort !== undefined)
    next.jevPort = Math.round(bounded(input.jevPort, 'jevPort', PORT_MIN, PORT_MAX))
  if (input.jevAcceptAbove !== undefined)
    next.jevAcceptAbove = bounded(input.jevAcceptAbove, 'jevAcceptAbove', 0, 1)
  if (next.jevEnabled && next.jevPort === next.port)
    throw new IntentConfigError('本机 JEV 的端口不能和意图路由服务相同')
  if (input.evolveWorktree !== undefined)
    next.evolveWorktree = text(input.evolveWorktree, 'evolveWorktree', 1_024)
  if (input.evolveSchedule !== undefined)
    next.evolveSchedule = oneOf(input.evolveSchedule, INTENT_EVOLVE_SCHEDULES, 'evolveSchedule')
  if (input.evolveAgent !== undefined)
    next.evolveAgent = oneOf<IntentAgent>(input.evolveAgent, INTENT_AGENTS, 'evolveAgent')
  if (input.evolveModel !== undefined)
    next.evolveModel = text(input.evolveModel, 'evolveModel', 200)
  if (input.evolveEffort !== undefined)
    next.evolveEffort = oneOf(input.evolveEffort, INTENT_EFFORTS, 'evolveEffort')
  // Orca 要求 --effort 必须和 --model 一起给
  if (next.evolveEffort && !next.evolveModel)
    throw new IntentConfigError('进化 worker：指定强度时必须指定模型')
  if (!orcaCanDispatchEffort(next.evolveAgent, next.evolveEffort))
    throw new IntentConfigError(
      `进化 worker：Orca 不支持给 ${next.evolveAgent} 用 ${next.evolveEffort} 强度`
    )
  if (input.examples !== undefined) {
    const items = list<IntentExample>(input.examples, 'examples').map(example)
    next.examples = items.slice(-INTENT_EXAMPLE_LIMIT)
  }
  if (input.models !== undefined) {
    const previous = new Map(current.models.map((item) => [item.id, item]))
    next.models = unique(
      list<IntentModelEndpointInput>(input.models, 'models').map((item) =>
        endpoint(item, previous.get(item?.id))
      ),
      (item) => item.id,
      '模型 id'
    )
  }
  if (input.intents !== undefined) {
    const mine = validatePolicies(input.intents)
    // 页面带了它依据的那一版：只收它动过的行，后台（进化 worker、回滚）刚改的行不被旧表盖回去
    next.intents =
      input.intentsBase === undefined
        ? mine
        : validatePolicies(
            mergeIntentEdits(validatePolicies(input.intentsBase), mine, current.intents)
          )
  }
  if (input.testCases !== undefined)
    next.testCases = list<IntentTestCase>(input.testCases, 'testCases').map(testCase)
  if (input.activeModelId !== undefined) {
    if (input.activeModelId !== null && typeof input.activeModelId !== 'string')
      throw new IntentConfigError('activeModelId 无效')
    next.activeModelId = input.activeModelId
  }
  if (next.activeModelId && !next.models.some((item) => item.id === next.activeModelId))
    next.activeModelId = null
  return next
}

/** 校验整张策略表：必须恰好包含固定四档（强 / 中 / 弱 / 界面），按固定顺序返回 */
export function validatePolicies(items: unknown): IntentPolicy[] {
  const parsed = unique(
    list<unknown>(items, 'intents').map(validatePolicy),
    (item) => item.id,
    '意图 id'
  )
  const byId = new Map(parsed.map((item) => [item.id, item]))
  const missing = INTENT_TIER_IDS.filter((tierId) => !byId.has(tierId))
  if (missing.length > 0)
    throw new IntentConfigError(`策略表必须包含固定四档，缺少：${missing.join('、')}`)
  return INTENT_TIER_IDS.map((tierId) => byId.get(tierId)!)
}

export function toConfigView(config: IntentRouterConfig): IntentRouterConfigView {
  const { version: _version, models, ...rest } = config
  return {
    ...rest,
    models: models.map(({ apiKey, ...item }) => ({ ...item, hasApiKey: Boolean(apiKey) }))
  }
}

function isTierPolicies(intents: unknown): boolean {
  if (!Array.isArray(intents) || intents.length !== INTENT_TIER_IDS.length) return false
  const seen = new Set<string>()
  for (const item of intents) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const rawId = (item as Record<string, unknown>).id
    if (typeof rawId !== 'string' || !(INTENT_TIER_IDS as readonly string[]).includes(rawId))
      return false
    if (seen.has(rawId)) return false
    seen.add(rawId)
  }
  return seen.size === INTENT_TIER_IDS.length
}

function hasOnlyTierTestCases(cases: unknown): boolean {
  if (!Array.isArray(cases)) return false
  const valid = new Set<string>([...INTENT_TIER_IDS, INTENT_OTHER])
  return cases.every(
    (item) =>
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      typeof (item as Record<string, unknown>).expected === 'string' &&
      valid.has((item as Record<string, unknown>).expected as string)
  )
}

function backupTimestamp(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function backupLegacyConfig(dir: string, rawText: string, at: number): string {
  const stamp = backupTimestamp(at)
  const baseName = `intent-router.bak-${stamp}`
  let candidate = join(dir, `${baseName}.json`)
  let suffix = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${baseName}-${suffix}.json`)
    suffix++
  }
  writeFileSync(candidate, rawText, { mode: 0o600 })
  chmodSync(candidate, 0o600)
  return candidate
}

/** 读配置；文件不存在用默认值，文件坏了抛错（不静默覆盖用户的配置）。旧格式自动备份并迁移为固定四档 */
export function loadIntentConfig(dir: string, now: () => number = Date.now): IntentRouterConfig {
  const file = join(dir, INTENT_ROUTER_CONFIG_FILE)
  const defaults = defaultIntentRouterConfig()
  if (!existsSync(file)) return defaults
  const rawText = readFileSync(file, 'utf8')
  const parsed = JSON.parse(rawText) as IntentRouterConfigInput & {
    version?: unknown
    models?: IntentModelEndpoint[]
  }
  const { input, migrated } = migrate(parsed, defaults)
  // 磁盘上的端点带着密钥，按原样回填，避免被当成「清除」
  const loaded = mergeIntentConfig(
    { ...defaults, models: parsed.models ?? [] },
    { ...input, models: parsed.models ?? [] }
  )
  if (migrated) {
    backupLegacyConfig(dir, rawText, now())
    saveIntentConfig(dir, loaded)
  }
  return loaded
}

/**
 * 旧格式（版本低于 6，多行任务类型）迁移到固定四档默认值；已是新格式则原样返回。
 */
function migrate(
  parsed: IntentRouterConfigInput & { version?: unknown },
  defaults: IntentRouterConfig
): { input: IntentRouterConfigInput; migrated: boolean } {
  const from = typeof parsed.version === 'number' ? parsed.version : 1
  if (from >= INTENT_ROUTER_CONFIG_VERSION) return { input: parsed, migrated: false }
  const intents = isTierPolicies(parsed.intents) ? parsed.intents : defaults.intents
  const testCases =
    parsed.testCases === undefined || hasOnlyTierTestCases(parsed.testCases)
      ? parsed.testCases
      : defaults.testCases
  return {
    input: { ...parsed, intents, testCases },
    migrated: true
  }
}

export function saveIntentConfig(dir: string, config: IntentRouterConfig): void {
  const file = join(dir, INTENT_ROUTER_CONFIG_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, file)
}
