import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  INTENT_ADDED_IN_VERSION,
  INTENT_AGENTS,
  INTENT_DESCRIPTIONS_REPLACED_IN_VERSION,
  INTENT_EFFORTS,
  INTENT_EVENT_PROMPT_CHARS,
  INTENT_EVOLVE_SCHEDULES,
  INTENT_EXAMPLE_LIMIT,
  INTENT_KEY_SOURCES,
  INTENT_OTHER,
  INTENT_PROTOCOLS,
  INTENT_ROUTER_CONFIG_VERSION,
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

function policy(raw: IntentPolicy): IntentPolicy {
  const result: IntentPolicy = {
    id: id(raw.id, 'intent.id'),
    label: text(raw.label, 'intent.label', 80),
    description: text(raw.description, 'intent.description', 400),
    agent: oneOf<IntentAgent>(raw.agent, INTENT_AGENTS, 'intent.agent'),
    model: text(raw.model, 'intent.model', 200),
    effort: oneOf(raw.effort, INTENT_EFFORTS, 'intent.effort'),
    note: text(raw.note, 'intent.note', 400)
  }
  if (raw.dispatchSmall !== undefined) {
    if (typeof raw.dispatchSmall !== 'boolean')
      throw new IntentConfigError('intent.dispatchSmall 必须是布尔值')
    if (raw.dispatchSmall) result.dispatchSmall = true
  }
  if (result.id === INTENT_OTHER)
    throw new IntentConfigError(`意图 id 不能用保留字 ${INTENT_OTHER}`)
  if (!result.label) throw new IntentConfigError('意图名称不能为空')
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

/** 校验单条意图策略；进化 worker 的提案也走这里 */
export function validatePolicies(items: unknown): IntentPolicy[] {
  const result = unique(
    list<IntentPolicy>(items, 'intents').map(policy),
    (item) => item.id,
    '意图 id'
  )
  if (!result.length) throw new IntentConfigError('至少保留一类意图')
  return result
}

export function toConfigView(config: IntentRouterConfig): IntentRouterConfigView {
  const { version: _version, models, ...rest } = config
  return {
    ...rest,
    models: models.map(({ apiKey, ...item }) => ({ ...item, hasApiKey: Boolean(apiKey) }))
  }
}

/** 读配置；文件不存在用默认值，文件坏了抛错（不静默覆盖用户的配置） */
export function loadIntentConfig(dir: string): IntentRouterConfig {
  const file = join(dir, INTENT_ROUTER_CONFIG_FILE)
  const defaults = defaultIntentRouterConfig()
  if (!existsSync(file)) return defaults
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as IntentRouterConfigInput & {
    models?: IntentModelEndpoint[]
  }
  // 磁盘上的端点带着密钥，按原样回填，避免被当成「清除」
  return mergeIntentConfig(
    { ...defaults, models: parsed.models ?? [] },
    { ...migrate(parsed, defaults), models: parsed.models ?? [] }
  )
}

/**
 * 老版本配置补上之后版本新增的默认意图与对应测试用例，并把用户没改过的旧默认描述换成新默认描述。
 * 只看版本号做一次：升级后保存的配置带着新版本号，用户删掉或改掉的不会再被动。
 */
function migrate(
  parsed: IntentRouterConfigInput & { version?: unknown },
  defaults: IntentRouterConfig
): IntentRouterConfigInput {
  const from = typeof parsed.version === 'number' ? parsed.version : 1
  if (from >= INTENT_ROUTER_CONFIG_VERSION) return parsed
  const later = <T>(table: Record<number, T>): T[] =>
    Object.entries(table)
      .filter(([version]) => Number(version) > from)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([, value]) => value)
  const added = later(INTENT_ADDED_IN_VERSION).flat()
  const replaced = later(INTENT_DESCRIPTIONS_REPLACED_IN_VERSION)
  const defaultsById = new Map(defaults.intents.map((item) => [item.id, item]))
  let intents = parsed.intents
  let testCases = parsed.testCases
  if (Array.isArray(intents)) {
    // 版本 4 去掉了「执行方式」：原来「自己做」的策略在 Claude Code 里就是 Claude 自己，
    // 换算成执行者 claude、不指定模型；派发和先问保留原执行者
    if (from < 4)
      intents = intents.map((item) => {
        const legacy = item as IntentPolicy & { executor?: string }
        if (legacy?.executor !== 'self') return item
        return { ...item, agent: 'claude', model: '', effort: '' }
      })
    // 版本 5 曾把 antigravity 的 xhigh/max 降到 high；现在这些档位写进模型 id 派发，不再降档
    intents = intents.map((item) => {
      const fresh = item?.id ? defaultsById.get(item.id) : undefined
      const stale = replaced.some((table) => table[item?.id] === item?.description)
      return fresh && stale ? { ...item, description: fresh.description } : item
    })
    const have = new Set(intents.map((item) => item?.id))
    const missing = defaults.intents.filter((item) => added.includes(item.id) && !have.has(item.id))
    intents = [...intents, ...missing]
  }
  if (Array.isArray(testCases)) {
    const have = new Set(testCases.map((item) => item?.prompt))
    const missing = defaults.testCases.filter(
      (item) => added.includes(item.expected) && !have.has(item.prompt)
    )
    testCases = [...testCases, ...missing]
  }
  return { ...parsed, intents, testCases }
}

export function saveIntentConfig(dir: string, config: IntentRouterConfig): void {
  const file = join(dir, INTENT_ROUTER_CONFIG_FILE)
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}
