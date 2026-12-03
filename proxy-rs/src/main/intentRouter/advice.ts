import {
  HOST_AGENT,
  INTENT_OTHER,
  type IntentAdvice,
  type IntentAgent,
  type IntentClassification,
  type IntentHost,
  type IntentPolicy,
  type IntentRouterConfig,
  type IntentSkipReason
} from '../../shared/intentRouter'

/** Orca 派给 worker 的前导语：worker 自己的消息不再识别 */
const WORKER_MARKERS = [
  'You are a dispatched worker',
  'You are working inside Orca, a multi-agent IDE'
]

/** 点名里的叫法 → Orca agent id */
const AGENT_ALIASES: Array<[RegExp, IntentAgent]> = [
  [/agy|antigravity|gemini/i, 'antigravity'],
  [/codex/i, 'codex'],
  [/claude/i, 'claude'],
  [/cursor/i, 'cursor']
]
// 不收「用 X」：像「用 claude 写的代码」这类说法会误判成点名
const DISPATCH_PATTERN =
  /(?:交给|派给|派发给|转给|丢给|让)\s*(agy|antigravity|gemini|codex|claude|cursor)/i
const SELF_PATTERN = /你自己(?:来)?(?:做|干|完成|处理|搞)|不要派|别派|不用派/

export function skipReason(prompt: string, minChars: number): IntentSkipReason | null {
  const trimmed = prompt.trim()
  if (WORKER_MARKERS.some((marker) => trimmed.includes(marker))) return 'workerPrompt'
  if (trimmed.startsWith('/')) return 'slashCommand'
  if ([...trimmed].length < minChars) return 'tooShort'
  return null
}

export type ExplicitChoice = { decision: 'self' } | { decision: 'dispatch'; agent: IntentAgent }

/** 用户点名优先于识别：命中就不调模型 */
export function explicitChoice(prompt: string): ExplicitChoice | null {
  if (SELF_PATTERN.test(prompt)) return { decision: 'self' }
  const match = DISPATCH_PATTERN.exec(prompt)
  if (!match) return null
  const alias = AGENT_ALIASES.find(([pattern]) => pattern.test(match[1]))
  return alias ? { decision: 'dispatch', agent: alias[1] } : null
}

export interface DecideContext {
  host: IntentHost
  inOrca: boolean
  latencyMs: number | null
  modelLabel: string | null
}

function emptyAdvice(
  context: DecideContext
): Omit<IntentAdvice, 'decision' | 'intent' | 'intentLabel' | 'text'> {
  return {
    confidence: null,
    scale: null,
    reason: '',
    explicit: false,
    agent: null,
    model: '',
    effort: '',
    downgrade: null,
    latencyMs: context.latencyMs,
    modelLabel: context.modelLabel
  }
}

/** 派发前置检查不过时降级成自己做，并写明原因 */
function dispatchBlocker(agent: IntentAgent, context: DecideContext): string | null {
  if (!context.inOrca) return '当前会话不在 Orca 里，无法经 Orca 派发'
  if (HOST_AGENT[context.host] === agent) return `执行者 ${agent} 就是当前宿主，派给自己没有意义`
  return null
}

export function decideFromClassification(
  config: Pick<IntentRouterConfig, 'intents' | 'minConfidence'>,
  classification: IntentClassification,
  context: DecideContext
): IntentAdvice {
  const policy = config.intents.find((item) => item.id === classification.intent)
  const base = {
    ...emptyAdvice(context),
    intent: classification.intent,
    intentLabel: policy?.label ?? '其他',
    confidence: classification.confidence,
    scale: classification.scale,
    reason: classification.reason
  }
  if (!policy || classification.intent === INTENT_OTHER)
    return finalize({ ...base, decision: 'none' }, policy)
  if (policy.executor === 'self') return finalize({ ...base, decision: 'self' }, policy)
  if (policy.executor === 'ask')
    return finalize(
      { ...base, decision: 'ask', agent: policy.agent, model: policy.model, effort: policy.effort },
      policy
    )
  const target = { agent: policy.agent, model: policy.model, effort: policy.effort }
  let downgrade: string | null = null
  if (classification.confidence < config.minConfidence)
    downgrade = `置信度 ${classification.confidence.toFixed(2)} 低于 ${config.minConfidence}`
  else if (classification.scale === 'small') downgrade = '预计规模小，派发的冷启动开销不划算'
  else downgrade = dispatchBlocker(policy.agent, context)
  return finalize(
    downgrade
      ? { ...base, ...target, decision: 'self', downgrade }
      : { ...base, ...target, decision: 'dispatch' },
    policy
  )
}

export function decideFromExplicit(
  config: Pick<IntentRouterConfig, 'intents'>,
  choice: ExplicitChoice,
  context: DecideContext
): IntentAdvice {
  const base = {
    ...emptyAdvice(context),
    explicit: true,
    intent: 'explicit',
    intentLabel: '用户点名',
    reason: '消息里点名了执行方式'
  }
  if (choice.decision === 'self') return finalize({ ...base, decision: 'self' })
  // 点名的 agent 沿用策略表里第一条同 agent 的模型与强度
  const preset = config.intents.find((item) => item.agent === choice.agent && item.model)
  const target = { agent: choice.agent, model: preset?.model ?? '', effort: preset?.effort ?? '' }
  const downgrade = dispatchBlocker(choice.agent, context)
  return finalize(
    downgrade
      ? { ...base, ...target, decision: 'self', downgrade }
      : { ...base, ...target, decision: 'dispatch' }
  )
}

function shellQuote(value: string): string {
  return /^[\w./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

export function dispatchCommand(agent: IntentAgent, model: string, effort: string): string {
  const parts = [
    'orca orchestration worker-start --environment local --worktree current',
    `--agent ${agent}`
  ]
  if (model) parts.push(`--model ${shellQuote(model)}`)
  if (model && effort) parts.push(`--effort ${effort}`)
  parts.push('--task-title "<标题>" --spec-file <任务说明文件> --json')
  return parts.join(' ')
}

function header(advice: Omit<IntentAdvice, 'text'>): string {
  const facts = [`意图：${advice.intentLabel}`]
  if (advice.confidence !== null) facts.push(`置信度 ${advice.confidence.toFixed(2)}`)
  if (advice.scale) facts.push(`规模 ${advice.scale === 'large' ? '大' : '小'}`)
  if (advice.latencyMs !== null) facts.push(`识别 ${(advice.latencyMs / 1000).toFixed(1)}s`)
  if (advice.modelLabel) facts.push(advice.modelLabel)
  return `【意图路由建议】${facts.join(' · ')}`
}

function finalize(advice: Omit<IntentAdvice, 'text'>, policy?: IntentPolicy): IntentAdvice {
  if (advice.decision === 'none') return { ...advice, text: '' }
  const lines = [header(advice)]
  const reason = advice.reason ? `理由：${advice.reason}` : ''
  const note = policy?.note ? `条件：${policy.note}` : ''
  if (advice.decision === 'self') {
    lines.push(`建议：自己完成${advice.downgrade ? `（${advice.downgrade}）` : ''}。`)
    if (reason) lines.push(reason)
  } else if (advice.decision === 'ask') {
    const target = [advice.agent, advice.model, advice.effort].filter(Boolean).join(' ')
    lines.push(`建议：先用结构化询问问用户是自己做还是经 Orca 派给 ${target}。`)
    if (reason) lines.push(reason)
    if (note) lines.push(note)
  } else if (advice.agent) {
    const target = [
      advice.model && `--model ${advice.model}`,
      advice.model && advice.effort && `--effort ${advice.effort}`
    ]
      .filter(Boolean)
      .join(' ')
    lines.push(
      `建议：经 Orca 派给 ${advice.agent}${target ? `（${target}）` : ''}，回传后由你验收。`
    )
    if (reason) lines.push(reason)
    if (note) lines.push(note)
    lines.push(
      '派发前自查：护栏（密钥、账号库、部署目录、GUI、跨工作区、需要和用户来回确认）命中任一就自己做；先 `orca orchestration worker-list --environment local --json` 确认没有同类 worker 在跑。'
    )
    lines.push(`命令模板：${dispatchCommand(advice.agent, advice.model, advice.effort)}`)
    lines.push('派发后结束本轮等 Orca 唤醒；回传后核对交付物，并在 agy 日志里核对实际模型。')
  }
  lines.push('（这是 Proxy RS 意图识别的参考建议；用户点名和护栏优先，最终由你判断。）')
  return { ...advice, text: lines.join('\n') }
}
