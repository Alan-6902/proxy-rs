import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import {
  HOST_AGENT,
  INTENT_ROUTER_PREVIEW_CHARS,
  type IntentAgent,
  type IntentChoice,
  type IntentEffect,
  type IntentEffectWindow,
  type IntentEvolveRun,
  type IntentFeedbackEvent,
  type IntentHost,
  type IntentLearningCase,
  type IntentLedgerEntry,
  type IntentPolicy,
  type IntentProposal,
  type IntentProposalBlockReason,
  type IntentProposalEvalStatus,
  type IntentRouteEvent,
  type IntentSuggestion,
  type IntentTarget,
  type IntentUnlinkedTask
} from '../../shared/intentRouter'
import { dispatchWindow, reviewMessages } from './dispatchReview'
import { userChoiceOf } from './feedback'
import { dispatchStatusOf } from './stats'

export const INTENT_EVOLVE_FILE = 'intent-router-evolve.json'
/** 只追加、不截断的进化日志：每行一个 JSON 事件，供事后用 AI 分析进化历程 */
export const INTENT_EVOLVE_LOG_FILE = 'intent-router-evolve-log.jsonl'
const DAY_MS = 86_400_000
/** 执行者建议：至少这么多次用户选择、且这么高的一致率 */
const EXECUTOR_MIN_SAMPLES = 3
const EXECUTOR_MIN_RATIO = 0.7
/** 派发失败建议：至少这么多次有结果的派发、成功率低于这个值 */
const DISPATCH_MIN_RESULTS = 4
const DISPATCH_MIN_SUCCESS = 0.5
/** 改写建议：建议之后被重试或纠正的比例 */
const REWRITE_MIN_ADVISED = 5
const REWRITE_MIN_RATIO = 0.3
/** 标注与识别不一致至少这么多条，就建议改写意图描述 */
const MISLABEL_MIN = 2
const SAMPLE_LIMIT = 5
/** 效果对比最多看前后各这么多天 */
const EFFECT_MAX_DAYS = 14
const LIST_LIMIT = 100
const CASE_LIST_LIMIT = 300

export interface IntentEvolveState {
  proposals: IntentProposal[]
  ledger: IntentLedgerEntry[]
  runs: IntentEvolveRun[]
  cases: IntentLearningCase[]
  unlinked: IntentUnlinkedTask[]
}

export function loadEvolveState(dir: string): IntentEvolveState {
  const file = join(dir, INTENT_EVOLVE_FILE)
  if (!existsSync(file)) return { proposals: [], ledger: [], runs: [], cases: [], unlinked: [] }
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<IntentEvolveState>
  return {
    proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
    ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    cases: Array.isArray(parsed.cases) ? parsed.cases : [],
    unlinked: Array.isArray(parsed.unlinked) ? parsed.unlinked : []
  }
}

export type IntentEvolveLogEvent =
  | {
      type: 'start'
      runId: string
      trigger: string
      agent: string
      model: string
      effort: string
      worktree: string
      taskId: string | null
      specFile: string
      evidence: number
      hints: string[]
      basePolicyVersion?: string
    }
  | { type: 'startFailed'; trigger: string; agent: string; worktree: string; error: string }
  | {
      type: 'submit'
      runId: string | null
      proposalId: string
      outcome: 'applied' | 'candidate' | 'unchanged'
      summary: string
      ledgerId: string | null
      intentIds: string[]
      before: IntentPolicy[]
      after: IntentPolicy[]
      evalStatus?: IntentProposalEvalStatus
      blockedReasons?: IntentProposalBlockReason[]
    }
  | {
      type: 'evaluate'
      proposalId: string
      evalStatus: IntentProposalEvalStatus
      blockedReasons: IntentProposalBlockReason[]
      improved: number
      regressed: number
    }
  | {
      type: 'applyProposal'
      proposalId: string
      ledgerId: string
      intentIds: string[]
      manual: boolean
    }
  | { type: 'dismissProposal'; proposalId: string }
  | { type: 'status'; runId: string; status: string; taskId: string | null; report: string | null }
  | {
      type: 'rollback'
      ledgerId: string
      targetId: string
      runId: string | null
      intentIds: string[]
    }

export function appendEvolveLog(dir: string, at: number, event: IntentEvolveLogEvent): void {
  const file = join(dir, INTENT_EVOLVE_LOG_FILE)
  appendFileSync(file, `${JSON.stringify({ at: new Date(at).toISOString(), ...event })}\n`, {
    mode: 0o600
  })
}

export function saveEvolveState(dir: string, state: IntentEvolveState): void {
  const file = join(dir, INTENT_EVOLVE_FILE)
  const trimmed: IntentEvolveState = {
    proposals: state.proposals.slice(-LIST_LIMIT),
    ledger: state.ledger.slice(-LIST_LIMIT),
    runs: state.runs.slice(-LIST_LIMIT),
    cases: state.cases.slice(-CASE_LIST_LIMIT),
    unlinked: state.unlinked.slice(-LIST_LIMIT)
  }
  const temp = `${file}.tmp`
  writeFileSync(temp, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, file)
}

function preview(prompt: string): string {
  const flat = prompt.replace(/\s+/g, ' ').trim()
  return flat.length > INTENT_ROUTER_PREVIEW_CHARS
    ? `${flat.slice(0, INTENT_ROUTER_PREVIEW_CHARS)}…`
    : flat
}

/** 用户的选择换算成具体 agent：「自己做」就是那次会话的宿主；宿主不是 Orca agent 时无法换算 */
function agentOfChoice(choice: IntentChoice, host: IntentHost): IntentAgent | null {
  return choice === 'self' ? HOST_AGENT[host] : choice
}

/** 一组事件里最常见的宿主 agent */
function commonHostAgent(events: IntentRouteEvent[]): IntentAgent | null {
  const counts = new Map<IntentAgent, number>()
  for (const event of events) {
    const agent = HOST_AGENT[event.host]
    if (agent) counts.set(agent, (counts.get(agent) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

function labelOf(event: IntentFeedbackEvent[]): string | null {
  for (let i = event.length - 1; i >= 0; i--)
    if (event[i].kind === 'label') return event[i].intent ?? null
  return null
}

/**
 * 从近期事件里算出进化建议：
 * - executor：用户在某类意图上一致地选了别的执行者（「自己做」按那次会话的宿主换算）；
 * - executor（改为主 agent）：某类意图派发成功率太低，建议交回最常用的宿主自己做；
 * - rewrite：建议之后频繁被重试/纠正，或标注与识别不一致，意图描述需要改写。
 */
export function computeSuggestions(
  routes: IntentRouteEvent[],
  feedbackOf: (id: string) => IntentFeedbackEvent[],
  intents: IntentPolicy[]
): IntentSuggestion[] {
  const suggestions: IntentSuggestion[] = []
  const byId = new Map(intents.map((item) => [item.id, item]))
  const grouped = new Map<string, IntentRouteEvent[]>()
  const mislabeled = new Map<string, IntentRouteEvent[]>()
  for (const event of routes) {
    if (event.skip || event.explicit || !event.intent) continue
    const list = grouped.get(event.intent) ?? []
    list.push(event)
    grouped.set(event.intent, list)
    const label = labelOf(feedbackOf(event.id))
    if (label && label !== event.intent) {
      for (const key of [event.intent, label]) {
        const bucket = mislabeled.get(key) ?? []
        bucket.push(event)
        mislabeled.set(key, bucket)
      }
    }
  }
  for (const [intent, events] of grouped) {
    const policy = byId.get(intent)
    if (!policy) continue
    // 用户的选择
    const votes = new Map<IntentAgent, { count: number; models: string[]; samples: string[] }>()
    let picked = 0
    for (const event of events) {
      const choice = userChoiceOf(feedbackOf(event.id))
      if (!choice) continue
      const agent = agentOfChoice(choice.choice, event.host)
      if (!agent) continue
      picked++
      const entry = votes.get(agent) ?? { count: 0, models: [], samples: [] }
      entry.count++
      if (choice.model) entry.models.push(choice.model)
      if (entry.samples.length < SAMPLE_LIMIT) entry.samples.push(preview(event.prompt))
      votes.set(agent, entry)
    }
    const top = [...votes.entries()].sort((a, b) => b[1].count - a[1].count)[0]
    if (
      top &&
      picked >= EXECUTOR_MIN_SAMPLES &&
      top[1].count / picked >= EXECUTOR_MIN_RATIO &&
      top[0] !== policy.agent
    ) {
      const [agent, entry] = top
      const target: IntentTarget = { agent, model: entry.models.at(-1) ?? '', effort: '' }
      suggestions.push({
        id: `executor:${intent}:${agent}`,
        kind: 'executor',
        intent,
        intentLabel: policy.label,
        title: `「${policy.label}」改为 ${agent}`,
        detail: `${picked} 次选择里 ${entry.count} 次选了 ${agent}`,
        samples: entry.samples,
        target
      })
    }
    // 派发结果
    const results = events
      .map((event) => dispatchStatusOf(feedbackOf(event.id)))
      .filter((status): status is NonNullable<typeof status> => status !== null)
    const ok = results.filter((status) => status === 'succeeded').length
    const home = commonHostAgent(events)
    if (
      home &&
      home !== policy.agent &&
      results.length >= DISPATCH_MIN_RESULTS &&
      ok / results.length < DISPATCH_MIN_SUCCESS
    ) {
      suggestions.push({
        id: `executor:${intent}:${home}`,
        kind: 'executor',
        intent,
        intentLabel: policy.label,
        title: `「${policy.label}」派发成功率低，改为主 agent ${home} 自己做`,
        detail: `${results.length} 次派发只成功 ${ok} 次`,
        samples: events.slice(-SAMPLE_LIMIT).map((event) => preview(event.prompt)),
        target: { agent: home, model: '', effort: '' }
      })
    }
    // 重试与纠正
    const advised = events.filter((event) => event.decision && event.decision !== 'none')
    const unhappy = advised.filter((event) =>
      feedbackOf(event.id).some((item) => item.kind === 'retry' || item.kind === 'correction')
    )
    const wrong = mislabeled.get(intent) ?? []
    if (
      (advised.length >= REWRITE_MIN_ADVISED &&
        unhappy.length / advised.length >= REWRITE_MIN_RATIO) ||
      wrong.length >= MISLABEL_MIN
    ) {
      const parts: string[] = []
      if (unhappy.length) parts.push(`${advised.length} 次建议里 ${unhappy.length} 次被重试或纠正`)
      if (wrong.length) parts.push(`${wrong.length} 条标注和识别不一致`)
      suggestions.push({
        id: `rewrite:${intent}`,
        kind: 'rewrite',
        intent,
        intentLabel: policy.label,
        title: `改写「${policy.label}」的意图描述`,
        detail: parts.join('；'),
        samples: [...wrong, ...unhappy].slice(0, SAMPLE_LIMIT).map((event) => preview(event.prompt))
      })
    }
  }
  return suggestions
}

/** 回滚：只把这条台账涉及的意图恢复成改动前的样子，其余保持现状 */
export function rollbackIntents(intents: IntentPolicy[], entry: IntentLedgerEntry): IntentPolicy[] {
  const before = new Map(entry.before.map((item) => [item.id, item]))
  const restored = intents.map((item) => before.get(item.id) ?? item)
  // 改动里删掉的意图补回来，新增的意图去掉
  const added = new Set(entry.after.map((item) => item.id).filter((id) => !before.has(id)))
  const present = new Set(restored.map((item) => item.id))
  return [
    ...restored.filter((item) => !added.has(item.id)),
    ...entry.before.filter((item) => !present.has(item.id))
  ]
}

function windowStats(
  routes: IntentRouteEvent[],
  feedbackOf: (id: string) => IntentFeedbackEvent[],
  intentIds: Set<string>,
  from: number,
  to: number
): IntentEffectWindow {
  const result: IntentEffectWindow = {
    advised: 0,
    corrections: 0,
    retries: 0,
    dispatchOk: 0,
    dispatchFail: 0
  }
  for (const event of routes) {
    if (event.at < from || event.at >= to || !event.intent || !intentIds.has(event.intent)) continue
    if (!event.decision || event.decision === 'none') continue
    result.advised++
    const items = feedbackOf(event.id)
    result.corrections += items.filter((item) => item.kind === 'correction').length
    result.retries += items.filter((item) => item.kind === 'retry').length
    const status = dispatchStatusOf(items)
    if (status === 'succeeded') result.dispatchOk++
    if (status === 'failed' || status === 'stuck') result.dispatchFail++
  }
  return result
}

/** 每条未回滚的台账：改动前后同样长度的窗口对比 */
export function computeEffects(
  ledger: IntentLedgerEntry[],
  routes: IntentRouteEvent[],
  feedbackOf: (id: string) => IntentFeedbackEvent[],
  now: number
): IntentEffect[] {
  const messages = reviewMessages(routes, feedbackOf)
  return ledger
    .filter((entry) => entry.kind !== 'rollback' && !entry.rolledBack)
    .map((entry) => {
      const days = Math.max(1, Math.min(EFFECT_MAX_DAYS, Math.ceil((now - entry.at) / DAY_MS)))
      const span = days * DAY_MS
      const ids = new Set(entry.intentIds)
      const dispatch = {
        before: dispatchWindow(messages, entry.at - span, entry.at),
        after: dispatchWindow(messages, entry.at, entry.at + span)
      }
      return {
        entryId: entry.id,
        days,
        before: windowStats(routes, feedbackOf, ids, entry.at - span, entry.at),
        after: windowStats(routes, feedbackOf, ids, entry.at, entry.at + span),
        ...(dispatch.before.messages || dispatch.after.messages ? { dispatch } : {})
      }
    })
}

/** 给进化 worker 的任务说明：证据、现有意图表、提交方式与边界 */
export function buildEvolveSpec(options: {
  evolveId: string
  hints: IntentSuggestion[]
  intents: IntentPolicy[]
  evidence: Array<{
    prompt: string
    intent: string | null
    decision: string | null
    feedback: string[]
    label: string | null
  }>
  hookPath: string
}): string {
  const { evolveId, hints, intents, evidence, hookPath } = options
  const proposalFile = `/tmp/intent-proposal-${evolveId}.json`
  return [
    '# 意图路由进化：改写意图策略表',
    '',
    '你在为 Proxy RS 的意图路由改写意图描述与策略。只做下面要求的事，不改任何仓库文件、不提交、不 push。',
    '',
    '## 目标',
    '根据下面的证据全面复盘意图表，让识别更准、建议更合用户心意。',
    '',
    ...(hints.length
      ? [
          '## 统计线索（按固定阈值算出，只作参考，要不要改由你结合证据判断）',
          ...hints.map((item) => `- ${item.title}：${item.detail}`),
          ''
        ]
      : []),
    '## 证据（最近的识别记录，提示词已截断）',
    '```json',
    JSON.stringify(evidence, null, 2),
    '```',
    '',
    '字段：intent 是识别结果；decision 是给出的建议；feedback 里 correction=用户纠正了执行者、retry=用户要求重来或重发、answer=先问时用户的选择、dispatchResult=派发结果；label 是用户在页面上标注的真实意图（有就以它为准）。',
    '',
    '## 现有意图表',
    '```json',
    JSON.stringify(intents, null, 2),
    '```',
    '',
    '## 先判断值不值得改',
    '提交即直接生效，没有人工审核。先对照证据自己判断：只有证据清楚指向识别错、建议不合用户心意，且改动能纠正它时才改；证据太少、只是措辞偏好或拿不准的，不要提交，在 worker_done 里说明为什么舍弃。宁可少改，不要为了有产出而改。',
    '',
    '## 要求',
    '1. 保留每条意图的 id；可以改 label、description、note，以及 agent（等于当前会话宿主就在当前会话做，否则经 Orca 派发）、model、effort、dispatchSmall（布尔，规模小也照常派发，主 agent 自己做不了的任务才开）。effort 非空时 model 必须非空。',
    '2. description 写清这类任务的交付物和边界，并用「不属于此类：…」排除容易混淆的说法；每条不超过 400 字。',
    '3. 不能新增 id 为 other 的意图；不要删除意图，除非证据明确表明它从未被用到且和别的重复。',
    `4. 把完整的新意图表写成 JSON 文件 ${proposalFile}，格式：{"summary":"<一句话说明改了什么、为什么>","intents":[...]}`,
    `5. 提交：python3 "${hookPath}" propose ${proposalFile} --tag ${evolveId}`,
    '   命令会校验并返回结果；校验失败就按提示修正后重新提交。校验通过即生效并记入进化台账，可回滚。',
    '6. 用 worker_done 回报：改了哪几条、每条的理由、提交命令的输出；决定不提交时说明舍弃理由。',
    ''
  ].join('\n')
}
