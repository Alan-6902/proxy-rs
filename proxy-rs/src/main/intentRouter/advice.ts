import {
  HOST_AGENT,
  INTENT_AGENTS,
  INTENT_OTHER,
  type IntentAdvice,
  type IntentAgent,
  type IntentClassification,
  type IntentHost,
  type IntentPolicy,
  type IntentRouterConfig,
  type IntentSkipReason,
  orcaLaunchPreferences
} from '../../shared/intentRouter'

/** Orca 派给 worker 的前导语：worker 自己的消息不再识别 */
const WORKER_MARKERS = [
  'You are a dispatched worker',
  'You are working inside Orca, a multi-agent IDE'
]

/**
 * 宿主或 Orca 自动发出的消息：编排唤醒、后台任务通知、系统通知，
 * 以及 Codex 会话结束后自己起的记忆整理代理的提示词（同样会走 UserPromptSubmit hook）。
 * 只认开头，用户在正文里贴了一段通知不受影响。
 */
const SYSTEM_MESSAGE_PATTERNS = [
  /^You have \d+ orchestration messages?\b/,
  /^<task-notification>/,
  /^\[SYSTEM NOTIFICATION/,
  /^<system-reminder>/,
  /^## Memory Writing Agent\b/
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
// 斜杠命令：首个词是 /名字，名字里不再有 /；以 /Users/... 这类绝对路径开头的消息不算
const SLASH_COMMAND_PATTERN = /^\/[^/\s]+(?:\s|$)/

export function skipReason(prompt: string, minChars: number): IntentSkipReason | null {
  const trimmed = prompt.trim()
  if (WORKER_MARKERS.some((marker) => trimmed.includes(marker))) return 'workerPrompt'
  if (SYSTEM_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'systemMessage'
  if (SLASH_COMMAND_PATTERN.test(trimmed)) return 'slashCommand'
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
  /** 识别事件 id：写进派发标题和询问文本 */
  id?: string
  /** hook 脚本路径：写进回报命令；没有时用默认安装位置 */
  hookPath?: string
}

/** 按过去选择决定时用到的偏好 */
export interface LearnedPreference {
  choice: IntentAgent | 'self'
  model: string
  votes: number
}

const DEFAULT_HOOK_PATH = '~/.local/share/proxy-rs/intent-router/intent-hook.py'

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
    modelLabel: context.modelLabel,
    learned: false,
    id: context.id ?? ''
  }
}

/** 策略表里第一条同 agent、配了模型的意图：点名或学到的偏好沿用它的模型与强度 */
function presetFor(intents: IntentPolicy[], agent: IntentAgent): { model: string; effort: string } {
  const preset = intents.find((item) => item.agent === agent && item.model)
  return { model: preset?.model ?? '', effort: preset?.effort ?? '' }
}

/** 派发前置检查不过时降级成自己做，并写明原因 */
function dispatchBlocker(agent: IntentAgent, context: DecideContext): string | null {
  if (!context.inOrca) return '当前会话不在 Orca 里，无法经 Orca 派发'
  if (HOST_AGENT[context.host] === agent) return `执行者 ${agent} 就是当前宿主，派给自己没有意义`
  return null
}

export function decideFromClassification(
  config: Pick<IntentRouterConfig, 'intents' | 'minConfidence'> &
    Partial<Pick<IntentRouterConfig, 'askBelow'>>,
  classification: IntentClassification,
  context: DecideContext,
  learned: LearnedPreference | null = null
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
    return finalize({ ...base, decision: 'none' }, context, policy)
  // 用户在相似消息上一致的选择优先于策略表
  if (learned) {
    const why = `你过去 ${learned.votes} 次在类似消息上选了${learned.choice === 'self' ? '自己做' : ` ${learned.choice}`}`
    if (learned.choice === 'self')
      return finalize({ ...base, decision: 'self', learned: true, reason: why }, context, policy)
    const preset =
      learned.choice === policy.agent
        ? { model: policy.model, effort: policy.effort }
        : presetFor(config.intents, learned.choice)
    const target = {
      agent: learned.choice,
      model: learned.model || preset.model,
      effort: learned.model && learned.model !== preset.model ? '' : preset.effort
    }
    if (HOST_AGENT[context.host] === learned.choice)
      return finalize(
        { ...base, ...target, decision: 'self', learned: true, reason: why },
        context,
        policy
      )
    const blocker = dispatchBlocker(learned.choice, context)
    return finalize(
      blocker
        ? { ...base, ...target, decision: 'self', downgrade: blocker, learned: true, reason: why }
        : { ...base, ...target, decision: 'dispatch', learned: true, reason: why },
      context,
      policy
    )
  }
  const target = { agent: policy.agent, model: policy.model, effort: policy.effort }
  // 执行者就是当前会话的宿主：直接在当前会话做，不算降级
  if (HOST_AGENT[context.host] === policy.agent)
    return finalize({ ...base, ...target, decision: 'self' }, context, policy)
  let downgrade: string | null = null
  if (classification.confidence < config.minConfidence)
    downgrade = `置信度 ${classification.confidence.toFixed(2)} 低于 ${config.minConfidence}`
  else if (classification.scale === 'small' && !policy.dispatchSmall)
    downgrade = '预计规模小，派发的冷启动开销不划算'
  else downgrade = dispatchBlocker(policy.agent, context)
  if (downgrade)
    return finalize({ ...base, ...target, decision: 'self', downgrade }, context, policy)
  // 中间档：能派发但没把握，先问用户用哪个执行者
  const askBelow = config.askBelow ?? 0
  if (askBelow > config.minConfidence && classification.confidence < askBelow)
    return finalize(
      {
        ...base,
        ...target,
        decision: 'ask',
        downgrade: `置信度 ${classification.confidence.toFixed(2)} 介于 ${config.minConfidence} 和 ${askBelow} 之间`
      },
      context,
      policy
    )
  return finalize({ ...base, ...target, decision: 'dispatch' }, context, policy)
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
  if (choice.decision === 'self') return finalize({ ...base, decision: 'self' }, context)
  const target = { agent: choice.agent, ...presetFor(config.intents, choice.agent) }
  const downgrade = dispatchBlocker(choice.agent, context)
  return finalize(
    downgrade
      ? { ...base, ...target, decision: 'self', downgrade }
      : { ...base, ...target, decision: 'dispatch' },
    context
  )
}

export function shellQuote(value: string): string {
  return /^[\w./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

export function dispatchCommand(
  agent: IntentAgent,
  model: string,
  effort: string,
  id = ''
): string {
  ;({ model, effort } = orcaLaunchPreferences(agent, model, effort))
  const parts = [
    'orca orchestration worker-start --environment local --worktree current',
    `--agent ${agent}`
  ]
  if (model) parts.push(`--model ${shellQuote(model)}`)
  if (model && effort) parts.push(`--effort ${effort}`)
  parts.push(`--task-title "<标题>${id ? ` [ir:${id}]` : ''}" --spec-file <任务说明文件> --json`)
  return parts.join(' ')
}

/** 先问时给的候选：策略目标排第一，其余 agent 去掉当前宿主自己 */
function askCandidates(advice: Omit<IntentAdvice, 'text'>, context: DecideContext): string[] {
  const self = HOST_AGENT[context.host]
  const agents = [advice.agent, ...INTENT_AGENTS].filter(
    (agent, index, all): agent is IntentAgent =>
      Boolean(agent) && agent !== self && all.indexOf(agent) === index
  )
  const describe = (agent: IntentAgent): string =>
    agent === advice.agent && advice.model
      ? `派 ${agent}（${[advice.model, advice.effort].filter(Boolean).join(' ')}）`
      : `派 ${agent}`
  return ['自己做', ...agents.map(describe)]
}

/**
 * agy 在登录完成前就报「可输入」，Orca 此时打进去的任务说明会被登录后的重绘吞掉，
 * 回执表现为 start-unconfirmed、屏幕停在空输入框。停掉重派只会再丢一次，补发才有效。
 */
const AGY_START_UNCONFIRMED_HINT =
  'agy 若回 start-unconfirmed（屏幕停在空输入框）：任务说明是在登录期间被吞掉的，确认已登录后用 `orca orchestration send --to dispatch:<dispatchId> --subject "任务说明" --body-file <同一说明文件>` 补发，不要停掉重派。'

function header(advice: Omit<IntentAdvice, 'text'>): string {
  const facts = [`意图：${advice.intentLabel}`]
  if (advice.confidence !== null) facts.push(`置信度 ${advice.confidence.toFixed(2)}`)
  if (advice.scale) facts.push(`规模 ${advice.scale === 'large' ? '大' : '小'}`)
  if (advice.latencyMs !== null) facts.push(`识别 ${(advice.latencyMs / 1000).toFixed(1)}s`)
  if (advice.modelLabel) facts.push(advice.modelLabel)
  return `【意图路由建议】${facts.join(' · ')}`
}

function finalize(
  advice: Omit<IntentAdvice, 'text'>,
  context: DecideContext,
  policy?: IntentPolicy
): IntentAdvice {
  if (advice.decision === 'none') return { ...advice, text: '' }
  const lines = [header(advice)]
  const reason = advice.reason ? `${advice.learned ? '依据' : '理由'}：${advice.reason}` : ''
  const note = policy?.note ? `条件：${policy.note}` : ''
  const tag = advice.id ? ` [ir:${advice.id}]` : ''
  if (advice.decision === 'self') {
    lines.push(`建议：自己完成${advice.downgrade ? `（${advice.downgrade}）` : ''}。`)
    if (reason) lines.push(reason)
  } else if (advice.decision === 'ask') {
    lines.push(
      `建议：先用结构化询问问用户用哪个执行者${advice.downgrade ? `（${advice.downgrade}）` : ''}。`
    )
    if (reason) lines.push(reason)
    if (note) lines.push(note)
    lines.push(
      `询问要求：问题文本末尾带上${tag || '建议编号'}；选项按顺序给「${askCandidates(advice, context).join('」「')}」，label 以「自己做」或「派 <agent>」开头。`
    )
    if (advice.id)
      lines.push(
        `用户选完后回报一次（Claude Code 会自动记录，可省略）：python3 "${context.hookPath ?? DEFAULT_HOOK_PATH}" feedback ${advice.id} <self|${INTENT_AGENTS.join('|')}>`
      )
    lines.push(
      `选了派发就按下面的命令模板派，标题末尾保留${tag || '建议编号'}：${dispatchCommand(advice.agent ?? 'antigravity', advice.model, advice.effort, advice.id)}`
    )
    if ((advice.agent ?? 'antigravity') === 'antigravity') lines.push(AGY_START_UNCONFIRMED_HINT)
  } else if (advice.agent) {
    const launch = orcaLaunchPreferences(advice.agent, advice.model, advice.effort)
    const target = [
      launch.model && `--model ${launch.model}`,
      launch.model && launch.effort && `--effort ${launch.effort}`
    ]
      .filter(Boolean)
      .join(' ')
    lines.push(
      `建议：经 Orca 派给 ${advice.agent}${target ? `（${target}）` : ''}，回传后由你验收。`
    )
    if (reason) lines.push(reason)
    if (note) lines.push(note)
    lines.push(
      '派发前自查：护栏（密钥、账号库、部署目录、需要 GUI 但执行者不是 codex、跨工作区、需要和用户来回确认）命中任一就自己做；先 `orca orchestration worker-list --environment local --json` 确认没有同类 worker 在跑。'
    )
    lines.push(
      `命令模板（标题末尾保留${tag || '建议编号'}，用来回收派发效果）：${dispatchCommand(advice.agent, advice.model, advice.effort, advice.id)}`
    )
    if (advice.agent === 'antigravity') lines.push(AGY_START_UNCONFIRMED_HINT)
    lines.push(
      `派发后结束本轮等 Orca 唤醒；回传后核对交付物，并${advice.agent === 'antigravity' ? '在 agy 日志里' : ''}核对实际模型。`
    )
  }
  lines.push('（这是 Proxy RS 意图识别的参考建议；用户点名和护栏优先，最终由你判断。）')
  return { ...advice, text: lines.join('\n') }
}
