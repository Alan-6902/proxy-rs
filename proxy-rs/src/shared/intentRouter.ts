import type { IpcResult } from './ipcResult'

/**
 * 意图路由：各宿主（Claude Code / Codex / Cursor / Kiro CLI）在用户提交消息时经 hook 调本机服务，
 * 服务用配置的模型识别意图，按策略表给主 agent 一条「自己做 / 经 Orca 派发 / 先问用户」的建议。
 * 建议只是参考：点名、护栏和最终决定都在主 agent 一侧。
 */

export const INTENT_ROUTER_CHANNEL = {
  snapshot: 'intent-router:snapshot',
  saveConfig: 'intent-router:save-config',
  testOnce: 'intent-router:test-once',
  benchmark: 'intent-router:benchmark',
  fetchModels: 'intent-router:fetch-models',
  discover: 'intent-router:discover',
  stats: 'intent-router:stats',
  labelEvent: 'intent-router:label-event',
  evolve: 'intent-router:evolve',
  startEvolveWorker: 'intent-router:start-evolve-worker',
  rollback: 'intent-router:rollback',
  removeExample: 'intent-router:remove-example',
  listWorktrees: 'intent-router:list-worktrees',
  agentModels: 'intent-router:agent-models',
  saveLearningCase: 'intent-router:save-learning-case',
  removeLearningCase: 'intent-router:remove-learning-case',
  evaluateProposal: 'intent-router:evaluate-proposal',
  applyProposal: 'intent-router:apply-proposal',
  dismissProposal: 'intent-router:dismiss-proposal',
  updateSampleSource: 'intent-router:update-sample-source'
} as const

export const INTENT_ROUTER_EVENT = {
  benchmarkProgress: 'intent-router:benchmark-progress'
} as const

export const INTENT_ROUTER_DEFAULT_PORT = 12895
/** 本机 JEV 预判服务的默认端口 */
export const INTENT_JEV_DEFAULT_PORT = 12896
/** JEV 判成「其他」或宿主自己做的意图、概率不低于此值时直接采用，不等 DeepSeek */
export const INTENT_JEV_DEFAULT_ACCEPT_ABOVE = 0.4
/** hook 随消息带上的上一轮助手回复末尾字数 */
export const INTENT_ROUTE_CONTEXT_CHARS = 500
/** hook 与服务共用的目录：hook 脚本、访问令牌、端口信息都放这里 */
export const INTENT_ROUTER_HOME_SEGMENTS = ['.local', 'share', 'proxy-rs', 'intent-router'] as const
export const INTENT_ROUTER_HOOK_FILE = 'intent-hook.py'
export const INTENT_ROUTER_TOKEN_FILE = 'token'
export const INTENT_ROUTER_ENDPOINT_FILE = 'endpoint.json'
export const INTENT_ROUTER_TOKEN_HEADER = 'x-intent-token'
export const INTENT_ROUTER_ROUTE_PATH = '/v1/route'
/** hook / 主 agent 回报反馈（先问的选择、派发的 dispatch） */
export const INTENT_ROUTER_FEEDBACK_PATH = '/v1/feedback'
/** 受信任 hook / 主代理回报决策意向、新派/续发回执 */
export const INTENT_ROUTER_DECISION_PATH = '/v1/decision'
/** 轻量人工纠正与学习案例入口 */
export const INTENT_ROUTER_CASE_PATH = '/v1/case'
/** 进化 worker 提交改写后的意图表（按行候选增量或整表转增量） */
export const INTENT_ROUTER_PROPOSAL_PATH = '/v1/proposal'
/** 建议 id 写进派发标题与询问文本的标记：[ir:<id>]；进化 worker 用 [ir-evolve:<id>] */
export const INTENT_TAG_PATTERN = /\[ir:([a-z0-9]{6,16})\]/
export const INTENT_EVOLVE_TAG_PATTERN = /\[ir-evolve:([a-z0-9]{6,16})\]/
/** 识别事件与反馈的保留天数 */
export const INTENT_EVENT_RETENTION_DAYS = 90
/** 事件里保存的提示词前缀长度 */
export const INTENT_EVENT_PROMPT_CHARS = 500
/** 同一会话里多久之内的下一条消息算作对上一条建议的反馈 */
export const INTENT_FOLLOWUP_WINDOW_MS = 30 * 60_000
export const INTENT_STATS_WINDOWS = [7, 30, 90] as const
export const INTENT_EXAMPLE_LIMIT = 200
/** 识别时拼进提示词的相似示例条数 */
export const INTENT_EXAMPLE_SHOTS = 3
export const INTENT_ROUTER_HEALTH_PATH = '/health'
/** 请求体上限：提示词超长时 hook 只发前面一段 */
export const INTENT_ROUTER_BODY_LIMIT = 64 * 1024
/** 送给识别模型的提示词最多这么多字符 */
export const INTENT_ROUTER_PROMPT_CHARS = 4000
export const INTENT_ROUTER_RECENT_LIMIT = 30
export const INTENT_ROUTER_PREVIEW_CHARS = 80
export const INTENT_ROUTER_REFRESH_MS = 5_000
export const INTENT_ROUTER_BENCH_MAX_REPEAT = 5
/** 没识别成任何一类时的意图 id */
export const INTENT_OTHER = 'other'
/** 模型 id 或所属 provider 命中即不列出：agy / Antigravity 不能当识别模型 */
export const INTENT_BANNED_MODEL_PATTERN = /(^|[^a-z])(agy|antigravity)([^a-z]|$)/i
/** Magpie 网关把自己的监听地址写在这个文件的 addr 字段 */
export const MAGPIE_GATEWAY_SEGMENTS = ['.config', 'magpie', 'gateway.json'] as const
export const MAGPIE_DEFAULT_ADDR = '127.0.0.1:3425'
/** 自动发现时每个来源拉模型列表的超时 */
export const INTENT_DISCOVER_TIMEOUT_MS = 4_000

/** 自动发现的来源：本机三个反代 + Magpie 网关 */
export type IntentSourceKind = 'kiro' | 'qoder' | 'aihub' | 'magpie'

export interface IntentDiscoveredModel {
  id: string
  label: string
}

export interface IntentDiscoveredSource {
  kind: IntentSourceKind
  label: string
  protocol: IntentProtocol
  baseUrl: string
  keySource: IntentKeySource
  online: boolean
  error?: string
  models: IntentDiscoveredModel[]
  /** 因 agy / Antigravity 被排除的模型数 */
  excluded: number
}

export type IntentProtocol = 'anthropic' | 'openai'
export type IntentKeySource = 'kiroConfig' | 'manual' | 'none'
export type IntentScale = 'small' | 'large'
export type IntentDecision = 'self' | 'dispatch' | 'ask' | 'none'
/** 发起请求的宿主；建议文本与「派给自己」的判断要用 */
export type IntentHost = 'claude' | 'codex' | 'cursor' | 'kiro' | 'unknown'

export const INTENT_HOSTS: readonly IntentHost[] = ['claude', 'codex', 'cursor', 'kiro', 'unknown']
export const INTENT_PROTOCOLS: readonly IntentProtocol[] = ['anthropic', 'openai']
export const INTENT_KEY_SOURCES: readonly IntentKeySource[] = ['kiroConfig', 'manual', 'none']
/** Orca worker-start --agent 可选值里常用的几个 */
export const INTENT_AGENTS = ['antigravity', 'codex', 'claude', 'cursor'] as const
/** Orca worker-start --effort 可选值；空串表示不指定 */
/** 各家强度的并集（Orca 透传）；具体模型支持哪些以本机探测结果为准 */
export const INTENT_EFFORTS = [
  '',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
] as const
export type IntentAgent = (typeof INTENT_AGENTS)[number]

/**
 * Orca 的 --effort 对部分执行者只放行这些强度，其余直接拒绝
 * （antigravity 回 `does not support effort xhigh`，尽管 agy 自己有 xhigh 档）。没列出的执行者不限制。
 */
export const ORCA_AGENT_EFFORTS: Partial<Record<IntentAgent, readonly string[]>> = {
  antigravity: ['low', 'medium', 'high']
}

/**
 * 强度能写进模型 id 末尾的执行者：`agy models` 直接列出 gemini-4-neon-xhigh 这类 slug，
 * Orca 的 --model 原样接受，所以 --effort 不放行的档位改成 `--model <模型>-<强度>` 派发。
 */
const EFFORT_IN_MODEL_ID_AGENTS: readonly IntentAgent[] = ['antigravity']

/** 这个强度能否直接用 --effort 派给该执行者；空串（不指定）总是可以 */
export function orcaAllowsEffort(agent: IntentAgent, effort: string): boolean {
  const allowed = ORCA_AGENT_EFFORTS[agent]
  return !effort || !allowed || allowed.includes(effort)
}

/** 这个强度能否经 Orca 派给该执行者（含写进模型 id 的方式） */
export function orcaCanDispatchEffort(agent: IntentAgent, effort: string): boolean {
  return orcaAllowsEffort(agent, effort) || EFFORT_IN_MODEL_ID_AGENTS.includes(agent)
}

/** 换算成 Orca worker-start 实际要传的 --model / --effort */
export function orcaLaunchPreferences(
  agent: IntentAgent,
  model: string,
  effort: string
): { model: string; effort: string } {
  if (!model || !effort || orcaAllowsEffort(agent, effort)) return { model, effort }
  if (EFFORT_IN_MODEL_ID_AGENTS.includes(agent)) return { model: `${model}-${effort}`, effort: '' }
  return { model, effort }
}

/** 本机探测到的一个可派发模型 */
export interface IntentAgentModel {
  id: string
  label: string
  /** 支持的强度；空数组表示不能单独指定（Cursor 把强度写在模型 id 里） */
  efforts: string[]
}

/** 一个执行者的模型清单；探测失败时 models 为空、error 写原因 */
export interface IntentAgentCatalog {
  agent: IntentAgent
  models: IntentAgentModel[]
  /** 读自哪里：命令或文件路径 */
  source: string
  error: string | null
}

/** 宿主自身对应的 Orca agent id：派给自己没有意义 */
export const HOST_AGENT: Record<IntentHost, IntentAgent | null> = {
  claude: 'claude',
  codex: 'codex',
  cursor: 'cursor',
  kiro: null,
  unknown: null
}

export interface IntentModelEndpoint {
  id: string
  label: string
  protocol: IntentProtocol
  /** anthropic 协议填到端口为止（服务自己拼 /v1/messages）；openai 协议填到 /v1 */
  baseUrl: string
  model: string
  keySource: IntentKeySource
  /** 仅 manual 时使用；只存在主进程配置文件里，不回传渲染层 */
  apiKey?: string
}

/** 渲染层看到的端点：密钥只给是否已填 */
export type IntentModelEndpointView = Omit<IntentModelEndpoint, 'apiKey'> & { hasApiKey: boolean }

/** 渲染层保存端点时：apiKey 不传表示保留原值，传空串表示清除 */
export type IntentModelEndpointInput = Omit<IntentModelEndpoint, 'apiKey'> & { apiKey?: string }

export interface IntentPolicy {
  id: string
  label: string
  /** 给识别模型看的说明，也是页面上的说明 */
  description: string
  /** 执行者：等于当前会话的宿主就在当前会话做，否则经 Orca 派给它 */
  agent: IntentAgent
  model: string
  effort: string
  /** 写进建议里的补充条件 */
  note: string
  /** 预计规模小也照常派发：主 agent 自己做不了的任务（如桌面界面操作）打开 */
  dispatchSmall?: boolean
}

export interface IntentTestCase {
  expected: string
  prompt: string
}

export interface IntentRouterSettings {
  enabled: boolean
  /**
   * 逐条识别：每条消息调识别模型并注入建议。关着时服务只记录消息，
   * 派发由主代理按全局规则自己判断，记录留给自进化复盘
   */
  classifyEnabled: boolean
  port: number
  activeModelId: string | null
  /** 单次识别超时；hook 会在此基础上多等一点 */
  timeoutMs: number
  maxTokens: number
  /** 置信度低于此值时不建议派发 */
  minConfidence: number
  /** 置信度落在 [minConfidence, askBelow) 时先问用户用哪个执行者；不大于 minConfidence 即关闭 */
  askBelow: number
  /** 短于此字数的消息不识别（多是续答、确认） */
  minPromptChars: number
  /** 本机 JEV 预判：模型已准备好时常驻（约 10 GB 内存），与识别模型并行 */
  jevEnabled: boolean
  jevPort: number
  /** JEV 判成「其他」或宿主自己做的意图、概率不低于此值时直接采用 */
  jevAcceptAbove: number
  /** 进化 worker 用的 Orca 工作区（worktree 路径）；空串表示没选 */
  evolveWorktree: string
  /** 自进化定时复盘周期；off 表示关闭 */
  evolveSchedule: IntentEvolveSchedule
  /** 进化 worker 使用的执行者 */
  evolveAgent: IntentAgent
  /** 进化 worker 使用的模型；空串表示默认 */
  evolveModel: string
  /** 进化 worker 使用的强度；空串表示不指定 */
  evolveEffort: string
}

/** 自进化定时复盘周期 */
export type IntentEvolveSchedule = 'off' | '6h' | 'daily' | 'weekly'
export const INTENT_EVOLVE_SCHEDULES: readonly IntentEvolveSchedule[] = [
  'off',
  '6h',
  'daily',
  'weekly'
]
const HOUR_MS = 3_600_000
/** 各定时复盘周期对应的毫秒间隔；off 为 null */
export const INTENT_EVOLVE_INTERVAL_MS: Record<IntentEvolveSchedule, number | null> = {
  off: null,
  '6h': 6 * HOUR_MS,
  daily: 24 * HOUR_MS,
  weekly: 7 * 24 * HOUR_MS
}

/** 用户确认过意图的样本：识别时取相似的几条当示例 */
export interface IntentExample {
  prompt: string
  intent: string
  at: number
}

/**
 * 配置版本。老版本读入时只补一次该版本新增的默认意图与测试用例，
 * 之后用户删掉也不会再被加回来。
 */
export const INTENT_ROUTER_CONFIG_VERSION = 5

/** 各版本新增的默认意图 id */
export const INTENT_ADDED_IN_VERSION: Record<number, string[]> = {
  2: ['desktopGui']
}

/**
 * 各版本改写过的默认描述：键是意图 id，值是改写前的旧默认描述。
 * 只有配置里的描述仍等于旧默认值（用户没改过）才换成新默认值。
 * 版本 3：换成 Magpie 路由组 X 整理过的描述（写明交付物、边界与「不属于此类」）。
 */
export const INTENT_DESCRIPTIONS_REPLACED_IN_VERSION: Record<number, Record<string, string>> = {
  3: {
    diagnose: '未知故障、偶发失败、性能异常，原因不明需要连续试探',
    impact: '只读盘点调用链、上下游、谁在用、改动波及范围',
    architecture: '比较技术方案、定迁移顺序与回滚办法',
    review: '评审代码的并发、事务、权限、跨模块契约问题',
    explain: '只读读码，解释类、模块、功能是怎么实现的',
    implement: '按明确的验收标准修改或新增功能',
    unittest: '新增或修复测试，业务代码不动',
    runChecks: '按步骤跑指定的测试、构建或 lint，汇报通过项与退出码',
    tidy: '写摘要、提交说明、标题、交接清单'
  }
}

export interface IntentRouterConfig extends IntentRouterSettings {
  version: number
  models: IntentModelEndpoint[]
  intents: IntentPolicy[]
  testCases: IntentTestCase[]
  examples: IntentExample[]
}

export interface IntentRouterConfigView extends IntentRouterSettings {
  models: IntentModelEndpointView[]
  intents: IntentPolicy[]
  testCases: IntentTestCase[]
  examples: IntentExample[]
}

export interface IntentRouterConfigInput extends Partial<IntentRouterSettings> {
  models?: IntentModelEndpointInput[]
  intents?: IntentPolicy[]
  /**
   * 页面改 intents 时依据的那一版策略表。带上后只收页面相对这一版动过的行，其余保持后台现在的值：
   * 页面手里的表可能已经旧了（进化 worker 刚改过）。不带则整表替换。
   */
  intentsBase?: IntentPolicy[]
  testCases?: IntentTestCase[]
  examples?: IntentExample[]
}

/** 比较两条策略是否相同用的键：不受属性顺序、首尾空白、dispatchSmall 写 false 还是不写的影响 */
export function intentPolicyKey(policy: IntentPolicy | undefined): string {
  if (!policy) return ''
  return JSON.stringify(
    Object.entries(policy)
      .filter(([, value]) => value !== undefined && value !== false)
      .map(([key, value]): [string, unknown] => [
        key,
        typeof value === 'string' ? value.trim() : value
      ])
      .sort(([a], [b]) => a.localeCompare(b))
  )
}

/**
 * 把页面上的策略表 mine 并到后台现在的 theirs 上，base 是页面动手前拿到的那一版。
 * 页面相对 base 动过的行（含增删）用页面的，其余用后台的；顺序谁动过用谁的，都动过用页面的。
 * 后台没变时结果就是 mine，页面没动时结果等同 theirs。
 */
export function mergeIntentEdits(
  base: IntentPolicy[],
  mine: IntentPolicy[],
  theirs: IntentPolicy[]
): IntentPolicy[] {
  const byId = (items: IntentPolicy[]): Map<string, IntentPolicy> =>
    new Map(items.map((item) => [item.id, item]))
  const [baseById, mineById, theirsById] = [byId(base), byId(mine), byId(theirs)]
  const pick = (id: string): IntentPolicy | undefined => {
    const baseKey = intentPolicyKey(baseById.get(id))
    const own = mineById.get(id)
    if (intentPolicyKey(own) !== baseKey) return own
    const latest = theirsById.get(id)
    return intentPolicyKey(latest) !== baseKey ? latest : own
  }
  const order = (items: IntentPolicy[]): string => items.map((item) => item.id).join('\n')
  const followTheirs = order(mine) === order(base) && order(theirs) !== order(base)
  const [first, rest] = followTheirs ? [theirs, mine] : [mine, theirs]
  const merged = [...new Set([...first, ...rest].map((item) => item.id))]
    .map(pick)
    .filter((item): item is IntentPolicy => item !== undefined)
  // 没有变化时返回 mine 本身：页面据此知道草稿不用换
  return merged.length === mine.length && merged.every((item, index) => item === mine[index])
    ? mine
    : merged
}

export interface IntentClassification {
  intent: string
  confidence: number
  /** 本机 JEV 不判断规模，为 null */
  scale: IntentScale | null
  reason: string
}

export interface IntentAdvice {
  decision: IntentDecision
  intent: string
  intentLabel: string
  confidence: number | null
  scale: IntentScale | null
  reason: string
  /** 点名命中时为 true：没有调模型 */
  explicit: boolean
  agent: IntentAgent | null
  model: string
  effort: string
  /** 降级说明，例如「不在 Orca」「置信度不足」 */
  downgrade: string | null
  latencyMs: number | null
  modelLabel: string | null
  /** 按用户过去在相似消息上的选择决定时为 true */
  learned: boolean
  /** 对应识别事件的 id；写进派发标题和询问文本，用来回收反馈 */
  id: string
  /** 注入给主 agent 的文本；decision 为 none 时为空串 */
  text: string
}

/** 自主派发四态决策意向：明确自己做 / 打算新派 / 续发原 worker / 未知 */
export const INTENT_RECORDED_ACTIONS = ['self', 'dispatch', 'follow_up', 'unknown'] as const
export type IntentRecordedAction = (typeof INTENT_RECORDED_ACTIONS)[number]

/** 样本来源隔离：真实业务 / 探针实测 / 规则维护 / 未知来源 */
export const INTENT_SAMPLE_SOURCES = ['business', 'probe', 'maintenance', 'unknown'] as const
export type IntentSampleSource = (typeof INTENT_SAMPLE_SOURCES)[number]

/** 任务归属状态：已可靠关联 / 可观测但未归属 / 未观测到任务 */
export const INTENT_ATTRIBUTION_STATES = [
  'resolved',
  'observable_unattributed',
  'unobserved'
] as const
export type IntentAttributionStatus = (typeof INTENT_ATTRIBUTION_STATES)[number]

/** 任务或回执的匹配依据 */
export const INTENT_MATCH_BY = [
  'tag',
  'explicit',
  'session_receipt',
  'task_id',
  'dispatch_id',
  'terminal',
  'unmatched'
] as const
export type IntentMatchBy = (typeof INTENT_MATCH_BY)[number]

/** 无法可靠归属时的精确缺口原因 */
export const INTENT_UNLINKED_GAP_REASONS = [
  'missing_creator_and_receipt',
  'no_matching_session_event',
  'missing_correlation_id',
  'ambiguous_terminal_session',
  'unmatched_creator_terminal'
] as const
export type IntentUnlinkedGapReason = (typeof INTENT_UNLINKED_GAP_REASONS)[number]

/** 决策前上下文标签 */
export const INTENT_PRE_CONTEXT_TAGS = [
  'plan_agreed',
  'worker_just_delivered',
  'discussing_only',
  'small_local_edit',
  'cross_module_work',
  'gui_required',
  'other'
] as const
export type IntentPreContextTag = (typeof INTENT_PRE_CONTEXT_TAGS)[number]

/** 交付验收与返工原因（与路由偏好、worker 退出状态严格分开） */
export const INTENT_DELIVERY_OUTCOMES = [
  'accepted_first_pass',
  'rework_quality',
  'scope_change',
  'env_failure',
  'unknown'
] as const
export type IntentDeliveryOutcome = (typeof INTENT_DELIVERY_OUTCOMES)[number]

export type IntentCaseSplit = 'train' | 'holdout'
export type IntentDispatchDeliveryMode = 'follow_up' | 'reopened' | 'started_fresh'

export interface IntentRouteRequest {
  prompt: string
  host: IntentHost
  inOrca: boolean
  cwd?: string
  /** 宿主的会话 id；没有时按宿主 + cwd 归并，但不视为可靠原生会话 id */
  session?: string
  /** 上一轮助手回复的末尾；空串表示会话第一条消息，缺省表示 hook 读不到 */
  context?: string
  /** 发消息的 Orca 终端（ORCA_TERMINAL_HANDLE）；结构化会话可能为空 */
  terminal?: string
  /** 发消息的 Orca 窗格键（ORCA_PANE_KEY / ORCA_AGENT_PANE）；结构化会话可能为空 */
  pane?: string
  /** 当前环境变量中可得的 Orca Run ID */
  orcaRunId?: string
  /** 显式标注样本来源（探针/维护/业务） */
  sampleSource?: IntentSampleSource
}

export type IntentSkipReason =
  | 'disabled'
  /** 逐条识别关着：只记录，不识别 */
  | 'recordOnly'
  | 'noModel'
  | 'tooShort'
  | 'slashCommand'
  | 'workerPrompt'
  | 'systemMessage'
  | 'classifyFailed'

export interface IntentRouteResponse {
  skip: IntentSkipReason | null
  advice: IntentAdvice | null
  /** 本条记录对应的事件 id，供受信任回执精确关联 */
  eventId?: string
  /** 记录发生时生效的策略表版本指纹 */
  policyVersion?: string
  error?: string
}

/** 统计口径：每条识别事件归入一类 */
export type IntentCategory =
  | 'dispatchAgy'
  | 'dispatchGpt'
  | 'dispatchOther'
  | 'self'
  | 'fallback'
  | 'ask'
  | 'failed'
  | 'skipped'

export const INTENT_CATEGORIES: readonly IntentCategory[] = [
  'dispatchAgy',
  'dispatchGpt',
  'dispatchOther',
  'self',
  'fallback',
  'ask',
  'failed',
  'skipped'
]

/** 一次识别（含跳过）落盘的记录 */
export interface IntentRouteEvent {
  type: 'route'
  id: string
  at: number
  host: IntentHost
  session: string
  /** session 是否来自宿主原生 session_id（而非 host:cwd 退化拼接） */
  sessionReliable?: boolean
  inOrca: boolean
  /** 发消息的 Orca 终端；结构化主会话和不在 Orca 里的没有 */
  terminal?: string
  /** 发消息的 Orca 窗格键；结构化主会话可能没有 */
  pane?: string
  /** 发消息时环境变量中的 Orca Run ID */
  orcaRunId?: string
  /** 脱敏后的工作区末端标识，用于样本来源与复盘核对 */
  cwdTag?: string
  /** 样本来源分级；历史老记录缺省，读出时按 unknown 隔离 */
  sampleSource?: IntentSampleSource
  /** 当时生效的策略表版本指纹 */
  policyVersion?: string
  /** 决策所依据的策略行 id（如有明确依据） */
  policyId?: string | null
  /** 脱敏后的上下文短摘要（最多 200 字，无隐藏推理） */
  contextSummary?: string
  prompt: string
  skip: IntentSkipReason | null
  error?: string
  decision: IntentDecision | null
  intent: string | null
  confidence: number | null
  scale: IntentScale | null
  agent: IntentAgent | null
  model: string
  effort: string
  downgrade: string | null
  explicit: boolean
  learned: boolean
  latencyMs: number | null
  modelLabel: string | null
}

/** 执行者选择：自己做或某个 agent */
export type IntentChoice = 'self' | IntentAgent
export const INTENT_CHOICES: readonly IntentChoice[] = ['self', ...INTENT_AGENTS]

export type IntentFeedbackKind =
  /** 先问时用户的选择 */
  | 'answer'
  /** 建议之后用户点名换了执行方式 */
  | 'correction'
  /** 建议之后用户要求重来，或重发了相似的消息 */
  | 'retry'
  /** 主 agent 按建议或自主派发了（带 taskId / dispatchId） */
  | 'dispatched'
  /** Orca 上派发任务的结果 */
  | 'dispatchResult'
  /** 用户在页面上标注了真实意图 */
  | 'label'
  /** 受信任入口显式记录的决策意向（明确自己做 / 打算新派 / 续发原 worker / 未知） */
  | 'decision'
  /** 人工修改样本来源分级 */
  | 'sampleSource'

export type IntentFeedbackSource = 'hook' | 'command' | 'message' | 'orca' | 'ui'
export type IntentDispatchStatus = 'succeeded' | 'failed' | 'stuck'

export interface IntentFeedbackEvent {
  type: 'feedback'
  /** 对应的识别事件 id */
  id: string
  at: number
  kind: IntentFeedbackKind
  source: IntentFeedbackSource
  choice?: IntentChoice
  agent?: IntentAgent
  model?: string
  effort?: string
  dispatchId?: string
  taskId?: string
  /** 续发原 worker 时指向的前序 dispatchId */
  followUpOf?: string
  /** 续发/重开投递形态 */
  delivery?: IntentDispatchDeliveryMode
  /** 明确记录的决策意向 */
  intendedAction?: IntentRecordedAction
  /** 是否真的发起了 Orca 派发/续发 */
  dispatched?: boolean
  /** 派发启动阶段环境/模型失败原因（不扣成派发偏好） */
  launchError?: string
  /** 归属匹配方式 */
  matchedBy?: IntentMatchBy
  /** 当时策略版本与策略行 */
  policyVersion?: string
  policyId?: string
  /** 样本来源覆盖 */
  sampleSource?: IntentSampleSource
  /** 幂等去重键 */
  dedupeKey?: string
  status?: IntentDispatchStatus
  /** 同一建议在 Orca 上派过几次（含重试） */
  attempts?: number
  /** dispatchResult 专用：任务在 Orca 里实际结束的时间；结果是定时同步来的，at 会比它晚 */
  settledAt?: number
  intent?: string
  note?: string
}

export type IntentEventRecord = IntentRouteEvent | IntentFeedbackEvent

export interface IntentRecentItem {
  id: string
  at: number
  host: IntentHost
  preview: string
  skip: IntentSkipReason | null
  decision: IntentDecision | null
  intent: string | null
  agent: IntentAgent | null
  category: IntentCategory
  confidence: number | null
  latencyMs: number | null
  learned: boolean
  feedback: IntentFeedbackKind[]
  /** 最近一次 Orca 派发结果 */
  dispatchStatus: IntentDispatchStatus | null
  labeled: string | null
  error?: string
}

export type IntentCategoryCounts = Record<IntentCategory, number>

export interface IntentIntentStats {
  intent: string
  label: string
  total: number
  dispatch: number
  ask: number
  self: number
  fallback: number
  corrections: number
  retries: number
  answers: number
  dispatchOk: number
  dispatchFail: number
}

export interface IntentStats {
  days: number
  total: number
  counts: IntentCategoryCounts
  daily: Array<{ day: string; counts: IntentCategoryCounts }>
  byIntent: IntentIntentStats[]
  byHost: Array<{ host: IntentHost; total: number }>
  latency: { p50: number | null; p95: number | null }
  feedback: {
    answers: number
    corrections: number
    retries: number
    dispatchOk: number
    dispatchFail: number
    dispatchStuck: number
    repeated: number
  }
}

/** 执行者目标：直接写进策略表的那一部分 */
export interface IntentTarget {
  agent: IntentAgent
  model: string
  effort: string
}

export type IntentSuggestionKind = 'executor' | 'rewrite'

export interface IntentSuggestion {
  id: string
  kind: IntentSuggestionKind
  intent: string
  intentLabel: string
  title: string
  /** 支撑这条建议的数字说明 */
  detail: string
  /** 相关样本的提示词预览 */
  samples: string[]
  /** executor 类建议的推荐目标；rewrite 类没有 */
  target?: IntentTarget
}

export type IntentPolicyDeltaOp = 'update' | 'add' | 'remove'

/** 按行的候选策略增量 */
export interface IntentPolicyDelta {
  op: IntentPolicyDeltaOp
  id: string
  base?: IntentPolicy
  after?: IntentPolicy
  reason?: string
}

export type IntentEvalCaseVerdict =
  | 'improved'
  | 'regressed'
  | 'counter_example_violated'
  | 'unchanged_pass'
  | 'unchanged_fail'
  | 'unknown'

export interface IntentEvalDecisionSnapshot {
  action: IntentRecordedAction
  policyId: string | null
  agent: IntentAgent | null
  reason: string
}

export interface IntentProposalEvalCase {
  caseId: string
  promptSummary: string
  preContext: IntentPreContextTag[]
  isHoldout: boolean
  isCounterExample: boolean
  expectedAction: IntentRecordedAction
  expectedAgent: IntentAgent | null
  expectedPolicyId: string | null
  oldDecision: IntentEvalDecisionSnapshot
  candidateDecision: IntentEvalDecisionSnapshot
  verdict: IntentEvalCaseVerdict
}

export type IntentProposalEvalStatus = 'unevaluated' | 'passed' | 'blocked'

export type IntentProposalBlockReason =
  | 'no_judge_model'
  | 'judge_failed'
  | 'evaluation_interrupted'
  | 'rule_conflict'
  | 'stale_evaluation'
  | 'insufficient_cases'
  | 'insufficient_holdout'
  | 'no_trusted_expectations'
  | 'missing_no_dispatch_protection'
  | 'unscored_holdout_or_counter'
  | 'counter_example_regression'
  | 'regression'
  | 'no_improvement'
  | 'no_holdout_improvement'
  | 'unverified_model_or_effort_change'

export interface IntentProposalEvaluation {
  evaluatedAt: number
  status: IntentProposalEvalStatus
  judgeLabel: string | null
  basePolicyVersion: string
  currentPolicyVersion: string
  conflictIds: string[]
  totalCases: number
  holdoutCases: number
  noDispatchCases: number
  improved: number
  regressed: number
  counterExampleViolations: number
  unchangedPass: number
  unchangedFail: number
  unknown: number
  holdoutImproved: number
  holdoutRegressed: number
  blockedReasons: IntentProposalBlockReason[]
  cases: IntentProposalEvalCase[]
}

export interface IntentLearningCounterExample {
  promptSummary: string
  preContext: IntentPreContextTag[]
  preContextNote?: string
  expectedAction: IntentRecordedAction
  expectedAgent?: IntentAgent | null
  note?: string
}

/** 轻量人工纠正/标例形成的学习案例（脱敏、最小必要字段） */
export interface IntentLearningCase {
  id: string
  at: number
  eventId?: string
  sampleSource: IntentSampleSource
  host: IntentHost
  inOrca: boolean
  promptSummary: string
  preContext: IntentPreContextTag[]
  preContextNote?: string
  actualAction: IntentRecordedAction
  expectedAction: IntentRecordedAction
  expectedPolicyId?: string | null
  expectedAgent?: IntentAgent | null
  expectedModel?: string
  deliveryOutcome: IntentDeliveryOutcome
  counterExample?: IntentLearningCounterExample
  split?: IntentCaseSplit
  note?: string
  sourcePolicyVersion?: string
}

export interface IntentLearningCaseInput {
  id?: string
  eventId?: string
  sampleSource?: IntentSampleSource
  host?: IntentHost
  inOrca?: boolean
  promptSummary?: string
  preContext?: IntentPreContextTag[]
  preContextNote?: string
  actualAction?: IntentRecordedAction
  expectedAction: IntentRecordedAction
  expectedPolicyId?: string | null
  expectedAgent?: IntentAgent | null
  expectedModel?: string
  deliveryOutcome?: IntentDeliveryOutcome
  counterExample?: IntentLearningCounterExample | null
  split?: IntentCaseSplit
  note?: string
}

/** 可观测但尚未可靠归属到具体用户消息的任务/回执 */
export interface IntentUnlinkedTask {
  key: string
  at: number
  updatedAt: number
  source: 'orca' | 'hook' | 'command'
  attribution: 'observable_unattributed'
  gapReason: IntentUnlinkedGapReason
  taskId?: string
  dispatchId?: string
  followUpOf?: string
  runId?: string
  session?: string
  terminal?: string
  host?: IntentHost
  agent?: IntentAgent
  model?: string
  titleSummary?: string
  status?: IntentDispatchStatus | 'running' | 'launch_failed'
  createdAt?: number
  completedAt?: number
  launchError?: string
}

export interface IntentHandoverEvidenceSource {
  eventId: string
  taskId?: string
  summary: string
  outcome: string
}

/** 重复任务沉淀的可复用简短任务单建议（只读参考，不自动改规则或执行） */
export interface IntentHandoverTemplate {
  id: string
  title: string
  category: string
  occurrences: number
  reworkCount: number
  commands: string[]
  acceptance: string[]
  boundaries: string[]
  evidenceSources: IntentHandoverEvidenceSource[]
  markdown: string
}

export interface IntentReviewSampleItem {
  eventId: string
  at: number
  host: IntentHost
  sessionLabel: string
  promptSummary: string
  sampleSource: IntentSampleSource
  intendedAction: IntentRecordedAction
  actuallyDispatched: boolean | null
  taskOutcome: IntentDispatchStatus | 'running' | 'launch_failed' | null
  attribution: IntentAttributionStatus
  matchedBy: IntentMatchBy
  policyVersion: string | null
  policyId: string | null
  taskIds: string[]
  dispatchIds: string[]
  followUpOf: string | null
  named: IntentChoice | null
  signal: 'stopped' | 'retry' | null
  caseId: string | null
  expectedAction: IntentRecordedAction
  deliveryOutcome: IntentDeliveryOutcome
  preContext: IntentPreContextTag[]
  needsReview: boolean
}

export interface IntentDispatchOverview {
  samples: {
    total: number
    business: number
    probe: number
    maintenance: number
    unknown: number
  }
  attribution: {
    resolved: number
    unlinkedTasks: number
    unknownDecision: number
  }
  routing: {
    labeledCases: number
    matchedPreference: number
    corrected: number
    unknown: number
  }
  delivery: {
    succeededExitPendingReview: number
    acceptedFirstPass: number
    reworkQuality: number
    scopeChange: number
    envFailure: number
    unknown: number
  }
  reviewSamples: IntentReviewSampleItem[]
}

export interface IntentProposal {
  id: string
  at: number
  /** 来自哪次进化 worker */
  runId: string | null
  summary: string
  intents: IntentPolicy[]
  /** 依据的策略表版本指纹 */
  basePolicyVersion?: string
  /** 按行候选增量 */
  deltas?: IntentPolicyDelta[]
  /** 本次复盘给提案作者看过（参与改规则）的案例 id */
  trainingCaseIds?: string[]
  /** 本次复盘冻结的独立留出验证案例 id */
  holdoutCaseIds?: string[]
  /** 本次复盘暴露给提案作者的消息事件 id（不得再算作该轮留出） */
  exposedEventIds?: string[]
  /** 独立离线评估结果 */
  evaluation?: IntentProposalEvaluation
  /** candidate：保留为候选等待验证或人工确认；applied：已生效；rejected：无差异或已舍弃；pending：旧记录 */
  status: 'candidate' | 'pending' | 'applied' | 'rejected'
}

export interface IntentLedgerEntry {
  id: string
  at: number
  kind: 'executor' | 'rewrite' | 'rollback'
  summary: string
  intentIds: string[]
  before: IntentPolicy[]
  after: IntentPolicy[]
  rolledBack: boolean
  /** 由哪次进化 worker 产生；旧记录和回滚没有 */
  runId?: string | null
}

export interface IntentEffectWindow {
  advised: number
  corrections: number
  retries: number
  dispatchOk: number
  dispatchFail: number
}

/** 主代理自主派发的效果窗口：不分意图，按整张表算 */
export interface IntentDispatchWindow {
  /** Orca 里用户发的消息数 */
  messages: number
  /** 其中主代理派发了 Orca 任务的消息数 */
  dispatched: number
  ok: number
  fail: number
  /** 派发的任务还没交回时用户叫停（「你自己做」「别派」） */
  stopped: number
  /** 用户点名派给某个执行者 */
  named: number
  /** 用户要求重来或重发相似消息 */
  retries: number
}

export interface IntentEffect {
  entryId: string
  days: number
  before: IntentEffectWindow
  after: IntentEffectWindow
  /** 主代理自主派发的前后对比；窗口里没有这类记录时没有 */
  dispatch?: { before: IntentDispatchWindow; after: IntentDispatchWindow }
}

export interface IntentEvolveRun {
  id: string
  at: number
  agent: IntentAgent
  model: string
  effort: string
  worktree: string
  taskId: string | null
  dispatchId: string | null
  status: 'started' | 'running' | 'succeeded' | 'failed' | 'stuck'
  /** 手动点「立即复盘」还是定时触发；旧记录没有 */
  trigger?: IntentEvolveTrigger
  /** 复盘发起时的策略表版本指纹 */
  basePolicyVersion?: string
  /** 复盘发起时的策略表基线快照（供重启后精确行级冲突校验） */
  baseIntents?: IntentPolicy[]
  /** 本次复盘放进证据里的学习案例 id（留出集排除在外） */
  trainingCaseIds?: string[]
  /** 为本次复盘留出的验证集案例 id */
  holdoutCaseIds?: string[]
  /** 本次复盘暴露给 worker 的真实业务消息事件 id（不可被重划为该轮留出） */
  exposedEventIds?: string[]
  /** worker 的 worker_done 回报（标题 + 正文），从 Orca 同步回来 */
  report?: string
}

/** 复盘还没结束：已派发或进行中 */
export function isEvolveRunActive(run: Pick<IntentEvolveRun, 'status'>): boolean {
  return run.status === 'started' || run.status === 'running'
}

export type IntentEvolveTrigger = 'manual' | 'schedule'

export interface IntentEvolveSnapshot {
  /** 当前策略表版本指纹 */
  policyVersion: string
  ledger: IntentLedgerEntry[]
  effects: IntentEffect[]
  runs: IntentEvolveRun[]
  proposals: IntentProposal[]
  cases: IntentLearningCase[]
  unlinked: IntentUnlinkedTask[]
  overview: IntentDispatchOverview
  handoverTemplates: IntentHandoverTemplate[]
  examples: IntentExample[]
  orcaAvailable: boolean
  /** 下一次定时复盘的预计时间戳（毫秒）；未开启、未配工作区或 Orca 不可用时为 null */
  nextScheduledReviewAt: number | null
  /** 只追加的进化日志（JSONL），供事后分析 */
  logFile: string
}

export interface IntentEvolveWorkerInput {
  agent: IntentAgent
  model: string
  effort: string
  worktree: string
}

/** 本机 JEV 预判服务的状态：off 关闭，missing 模型或环境没准备好 */
export type IntentJevState = 'off' | 'missing' | 'starting' | 'ready' | 'failed'

export interface IntentJevStatus {
  state: IntentJevState
  detail: string | null
}

/** 策略表生成全局规则派发表的同步状态；off 表示没配规则文件 */
export interface IntentDispatchRulesStatus {
  file: string | null
  state: 'off' | 'pending' | 'synced' | 'failed' | 'missing'
  at: number | null
  message: string | null
}

export interface IntentRouterStatus {
  listening: boolean
  port: number
  error: string | null
  hookPath: string
  hookInstalled: boolean
  homeDir: string
  jev: IntentJevStatus
  dispatchRules: IntentDispatchRulesStatus
}

export interface IntentRouterSnapshot {
  config: IntentRouterConfigView
  status: IntentRouterStatus
  recent: IntentRecentItem[]
}

export interface IntentTestResult {
  classification: IntentClassification | null
  latencyMs: number
  rawText: string
  error?: string
  advice: IntentAdvice | null
}

export interface IntentBenchCase {
  index: number
  expected: string
  got: string | null
  ok: boolean
  latencyMs: number | null
  error?: string
}

export interface IntentBenchModelResult {
  modelId: string
  label: string
  total: number
  correct: number
  errors: number
  accuracy: number
  avgMs: number | null
  p50Ms: number | null
  p95Ms: number | null
  minMs: number | null
  maxMs: number | null
  cases: IntentBenchCase[]
}

export interface IntentBenchResult {
  startedAt: number
  finishedAt: number
  repeat: number
  models: IntentBenchModelResult[]
}

export interface IntentBenchProgress {
  done: number
  total: number
  modelId: string
}

export interface IntentRouterApi {
  snapshot(): Promise<IpcResult<IntentRouterSnapshot>>
  saveConfig(input: IntentRouterConfigInput): Promise<IpcResult<IntentRouterSnapshot>>
  testOnce(modelId: string, prompt: string): Promise<IpcResult<IntentTestResult>>
  benchmark(modelIds: string[], repeat: number): Promise<IpcResult<IntentBenchResult>>
  fetchModels(input: IntentModelEndpointInput): Promise<IpcResult<string[]>>
  discover(): Promise<IpcResult<IntentDiscoveredSource[]>>
  stats(days: number): Promise<IpcResult<IntentStats>>
  /** 标注真实意图：写入示例记忆；addToTests 为 true 时同时加进测试集 */
  labelEvent(
    eventId: string,
    intent: string,
    addToTests: boolean
  ): Promise<IpcResult<IntentRouterSnapshot>>
  evolve(): Promise<IpcResult<IntentEvolveSnapshot>>
  startEvolveWorker(input: IntentEvolveWorkerInput): Promise<IpcResult<IntentEvolveSnapshot>>
  rollback(entryId: string): Promise<IpcResult<IntentEvolveSnapshot>>
  removeExample(at: number): Promise<IpcResult<IntentEvolveSnapshot>>
  saveLearningCase(input: IntentLearningCaseInput): Promise<IpcResult<IntentEvolveSnapshot>>
  removeLearningCase(caseId: string): Promise<IpcResult<IntentEvolveSnapshot>>
  evaluateProposal(proposalId: string): Promise<IpcResult<IntentEvolveSnapshot>>
  applyProposal(proposalId: string): Promise<IpcResult<IntentEvolveSnapshot>>
  dismissProposal(proposalId: string): Promise<IpcResult<IntentEvolveSnapshot>>
  updateSampleSource(
    eventId: string,
    sampleSource: IntentSampleSource
  ): Promise<IpcResult<IntentEvolveSnapshot>>
  listWorktrees(): Promise<IpcResult<string[]>>
  /** 各执行者本机可用的模型与强度；refresh 为 true 时跳过缓存重新探测 */
  agentModels(refresh: boolean): Promise<IpcResult<IntentAgentCatalog[]>>
  onBenchmarkProgress(listener: (progress: IntentBenchProgress) => void): () => void
}

const DISPATCH_HIGH = { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' } as const
const DISPATCH_LIGHT = {
  agent: 'antigravity',
  model: 'gemini-4-hydrogen',
  effort: 'medium'
} as const

/** 默认策略表：沿用 2026-12-03 规划图图 3 的默认选择 */
export const DEFAULT_INTENTS: IntentPolicy[] = [
  {
    id: 'diagnose',
    label: '根因诊断',
    description:
      '定位未知故障、偶发失败或性能异常。跑测或看日志是线索，交付是根因、证据和修复方向。',
    agent: 'claude',
    model: '',
    effort: '',
    note: '上下文不能断，自己连续排查'
  },
  {
    id: 'impact',
    label: '跨模块影响分析',
    description:
      '只读盘点跨模块调用链、上下游依赖、消费者与测试，交付影响清单和证据，范围止于说明哪些地方受影响。',
    ...DISPATCH_HIGH,
    note: 'agy 出清单和证据，主 agent 用 Serena 抽查后再下结论'
  },
  {
    id: 'architecture',
    label: '架构方案与兼容迁移',
    description:
      '比较方案、选定策略、制定迁移顺序和回滚步骤，或实际实施跨模块重构、接口契约变更。交付是方案或实现。',
    agent: 'claude',
    model: '',
    effort: '',
    note: '方案要和用户讨论拍板'
  },
  {
    id: 'review',
    label: '深度评审',
    description:
      '审查并发、事务、权限或跨模块契约的正确性，判断能否合入并指出具体缺陷。短 diff 也可属于深度评审。',
    ...DISPATCH_HIGH,
    note: 'agy 独立评审当第二意见，主 agent 复核高危项再汇总'
  },
  {
    id: 'explain',
    label: '解释实现',
    description: '只读阅读代码并解释单个类、模块或功能如何工作。交付是实现说明和行为边界。',
    ...DISPATCH_LIGHT,
    note: '读码量大、结果容易核对'
  },
  {
    id: 'implement',
    label: '明确范围的实现',
    description:
      '根据明确验收标准修改或新增功能，可以顺带补测。交付包括业务实现改动，范围不涉及跨模块迁移或未知根因。',
    ...DISPATCH_HIGH,
    note: '须有验收标准；预计改 3 个以上文件才派'
  },
  {
    id: 'unittest',
    label: '编写单元测试',
    description: '主要交付新增、修复或完善测试代码和断言，业务实现保持原样。',
    ...DISPATCH_HIGH,
    note: '以测试跑通为验收证据'
  },
  {
    id: 'runChecks',
    label: '执行测试、构建或静态检查',
    description:
      '用户本人要求只按指定步骤执行测试、构建、接口联调或静态检查，或按给定日志汇报通过项、失败项和退出码。不属于此类：系统自动发出的编排唤醒消息（如 You have N orchestration message / orca orchestration check）和后台任务进度通知（如 <task-notification> / Monitor event）。',
    ...DISPATCH_LIGHT,
    note: '长跑或日志很长才派，几十秒能跑完的自己跑'
  },
  {
    id: 'desktopGui',
    label: '桌面界面操作',
    description:
      '操作本机 macOS 桌面应用或外部浏览器窗口：点击、输入、读取界面状态、截图核对；只有 CLI、接口或文件做不到时才算',
    agent: 'codex',
    model: '',
    effort: '',
    dispatchSmall: true,
    note: '主 agent 不能抢焦点，再小也交给 codex 用 cua_repl 后台操作。已有 live 的 codex worker 用 send 复用，没有才 worker-start 并加 --keep-open。spec 写清应用名与 Bundle ID、步骤、要回报的界面状态、只读还是可改；发送、提交、支付、删除、改权限等高风险动作先结构化询问拿到授权再写进 spec；禁止 osascript、System Events、cliclick、前台 open -a。'
  },
  {
    id: 'tidy',
    label: '轻量整理',
    description:
      '用户本人要求仅根据给定事实写简短摘要、提交说明、标题或交接清单，范围限定于已有信息。不属于此类：系统自动发出的消息（后台任务完成通知、用户离开时自动生成的会话回顾、环境变更提示），以及对上文结论的追问或确认（如“已经修复了对吧”“所以是 X 导致的是吧”）。',
    agent: 'claude',
    model: '',
    effort: '',
    note: '太小，冷启动一个 agy 会话不值'
  }
]

/** 默认批量测试集：每类两三条，外加闲聊与操作指令 */
export const DEFAULT_TEST_CASES: IntentTestCase[] = [
  { expected: 'diagnose', prompt: '反代偶尔返回 502，日志里看不出规律，帮我查一下到底什么原因' },
  { expected: 'diagnose', prompt: '最近账号列表页打开特别慢，以前不这样，帮我找找卡在哪' },
  {
    expected: 'impact',
    prompt:
      '我想改 AccountDbRow 的 credentialId 字段类型，先帮我看看都有哪些地方在用、会波及哪些模块'
  },
  {
    expected: 'impact',
    prompt: '梳理一下 localAdminClient 的上下游，谁在调它，它又依赖了哪些接口'
  },
  {
    expected: 'architecture',
    prompt: '账号库想从 SQLite 换成支持多机同步的方案，帮我比较几种做法，顺便想好迁移和回滚'
  },
  {
    expected: 'architecture',
    prompt: 'kiro-rs 的凭据刷新要不要拆成独立进程？给我几个方案对比一下利弊'
  },
  {
    expected: 'review',
    prompt: '帮我深度评审一下 accountStoreCoordinator 的并发写入逻辑，看有没有竞态和事务问题'
  },
  { expected: 'review', prompt: '评审这次 Admin API 的权限校验改动，重点看跨模块契约有没有被破坏' },
  { expected: 'explain', prompt: '解释一下 kiro-rs 的号池调度是怎么实现的，从请求进来到选中账号' },
  { expected: 'explain', prompt: 'Serena 页面的服务状态是怎么采集出来的？给我讲讲这块代码' },
  {
    expected: 'implement',
    prompt: '按这个验收标准实现：设置页加一个开关控制托盘图标显示，关掉后托盘消失，重启保持'
  },
  {
    expected: 'implement',
    prompt: '给 Qoder 反代加上按账号限速，每个账号每分钟最多 20 次，超了排队，要有单元测试'
  },
  {
    expected: 'unittest',
    prompt: '给 readKiroRsConnection 补单元测试，覆盖缺 adminApiKey 和端口缺省两种情况'
  },
  {
    expected: 'unittest',
    prompt: 'kiroRsProcess.test.ts 有两个用例挂了，帮我把测试修好，业务代码别动'
  },
  {
    expected: 'runChecks',
    prompt: '把 proxy-rs 的 typecheck、lint 和单元测试全跑一遍，告诉我哪些没过'
  },
  {
    expected: 'runChecks',
    prompt: '跑一下 kiro-rs-src 的 cargo test --no-default-features，把失败的用例和退出码报给我'
  },
  {
    expected: 'desktopGui',
    prompt: '打开飞书桌面版，看看左侧最新一条未读消息是谁发的，截图给我'
  },
  {
    expected: 'desktopGui',
    prompt: '在 Proxy RS 窗口里点到意图路由页，看看统计卡上派 GPT 的数字是多少'
  },
  { expected: 'tidy', prompt: '帮我把今天这几个提交整理成一段提交说明' },
  { expected: 'tidy', prompt: '把上面的讨论总结成一份交接清单' },
  { expected: INTENT_OTHER, prompt: '好的，继续' },
  { expected: INTENT_OTHER, prompt: '现在几点了' },
  { expected: INTENT_OTHER, prompt: '帮我把 Magpie 的默认模型切到 Opus' }
]

export function defaultIntentRouterConfig(): IntentRouterConfig {
  return {
    version: INTENT_ROUTER_CONFIG_VERSION,
    enabled: true,
    classifyEnabled: false,
    port: INTENT_ROUTER_DEFAULT_PORT,
    activeModelId: null,
    timeoutMs: 6_000,
    maxTokens: 300,
    minConfidence: 0.6,
    askBelow: 0.85,
    minPromptChars: 8,
    jevEnabled: true,
    jevPort: INTENT_JEV_DEFAULT_PORT,
    jevAcceptAbove: INTENT_JEV_DEFAULT_ACCEPT_ABOVE,
    evolveWorktree: '',
    evolveSchedule: 'off',
    evolveAgent: 'claude',
    evolveModel: '',
    evolveEffort: '',
    models: [],
    intents: DEFAULT_INTENTS.map((item) => ({ ...item })),
    testCases: DEFAULT_TEST_CASES.map((item) => ({ ...item })),
    examples: []
  }
}
