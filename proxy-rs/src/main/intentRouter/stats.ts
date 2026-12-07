import {
  INTENT_CATEGORIES,
  INTENT_ROUTER_PREVIEW_CHARS,
  type IntentCategory,
  type IntentCategoryCounts,
  type IntentDispatchStatus,
  type IntentFeedbackEvent,
  type IntentHost,
  type IntentIntentStats,
  type IntentPolicy,
  type IntentRecentItem,
  type IntentRouteEvent,
  type IntentStats
} from '../../shared/intentRouter'
import { percentile } from './benchmark'

const DAY_MS = 86_400_000

/**
 * 统计口径：
 * - 派发按执行者分 agy / GPT（codex）/ 其它；
 * - 「自己做」是策略或点名本来就要自己做；
 * - 「兜底」是本想派发却被降级（置信度、规模、不在 Orca、派给自己），或没识别成任何一类；
 * - 「识别失败」是模型超时、报错；其余跳过（太短、斜杠命令、worker 消息、关闭、没选模型）归「跳过」。
 */
export function categoryOf(
  event: Pick<IntentRouteEvent, 'skip' | 'decision' | 'agent' | 'downgrade'>
): IntentCategory {
  if (event.skip === 'classifyFailed') return 'failed'
  if (event.skip) return 'skipped'
  switch (event.decision) {
    case 'dispatch':
      return event.agent === 'antigravity'
        ? 'dispatchAgy'
        : event.agent === 'codex'
          ? 'dispatchGpt'
          : 'dispatchOther'
    case 'ask':
      return 'ask'
    case 'self':
      return event.downgrade ? 'fallback' : 'self'
    default:
      return 'fallback'
  }
}

export function emptyCounts(): IntentCategoryCounts {
  return Object.fromEntries(INTENT_CATEGORIES.map((key) => [key, 0])) as IntentCategoryCounts
}

/** 本地时区的日期键 YYYY-MM-DD */
export function dayKey(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 一条建议最终的派发结果：取最后一次 Orca 结果 */
export function dispatchStatusOf(feedback: IntentFeedbackEvent[]): IntentDispatchStatus | null {
  for (let i = feedback.length - 1; i >= 0; i--)
    if (feedback[i].kind === 'dispatchResult' && feedback[i].status)
      return feedback[i].status ?? null
  return null
}

function attemptsOf(feedback: IntentFeedbackEvent[]): number {
  return feedback.reduce((max, item) => Math.max(max, item.attempts ?? 0), 0)
}

export function computeStats(
  routes: IntentRouteEvent[],
  feedbackOf: (id: string) => IntentFeedbackEvent[],
  intents: IntentPolicy[],
  days: number,
  now: number
): IntentStats {
  const counts = emptyCounts()
  const daily = new Map<string, IntentCategoryCounts>()
  // 先把窗口内每一天都铺上，没有数据的日子显示为 0
  for (let i = days - 1; i >= 0; i--) daily.set(dayKey(now - i * DAY_MS), emptyCounts())
  const byIntent = new Map<string, IntentIntentStats>()
  const byHost = new Map<IntentHost, number>()
  const latencies: number[] = []
  const feedback = {
    answers: 0,
    corrections: 0,
    retries: 0,
    dispatchOk: 0,
    dispatchFail: 0,
    dispatchStuck: 0,
    repeated: 0
  }
  const labels = new Map<string, string>(intents.map((item) => [item.id, item.label]))
  for (const event of routes) {
    const category = categoryOf(event)
    counts[category]++
    const bucket = daily.get(dayKey(event.at))
    if (bucket) bucket[category]++
    byHost.set(event.host, (byHost.get(event.host) ?? 0) + 1)
    if (event.latencyMs !== null && !event.explicit && !event.skip) latencies.push(event.latencyMs)
    const items = feedbackOf(event.id)
    const answers = items.filter((item) => item.kind === 'answer').length
    const corrections = items.filter((item) => item.kind === 'correction').length
    const retries = items.filter((item) => item.kind === 'retry').length
    const status = dispatchStatusOf(items)
    feedback.answers += answers
    feedback.corrections += corrections
    feedback.retries += retries
    if (status === 'succeeded') feedback.dispatchOk++
    if (status === 'failed') feedback.dispatchFail++
    if (status === 'stuck') feedback.dispatchStuck++
    if (attemptsOf(items) > 1) feedback.repeated++
    if (event.skip || !event.intent || event.explicit) continue
    const row = byIntent.get(event.intent) ?? {
      intent: event.intent,
      label: labels.get(event.intent) ?? event.intent,
      total: 0,
      dispatch: 0,
      ask: 0,
      self: 0,
      fallback: 0,
      corrections: 0,
      retries: 0,
      answers: 0,
      dispatchOk: 0,
      dispatchFail: 0
    }
    row.total++
    if (category === 'ask') row.ask++
    else if (category === 'self') row.self++
    else if (category === 'fallback') row.fallback++
    else row.dispatch++
    row.corrections += corrections
    row.retries += retries
    row.answers += answers
    if (status === 'succeeded') row.dispatchOk++
    if (status === 'failed' || status === 'stuck') row.dispatchFail++
    byIntent.set(event.intent, row)
  }
  latencies.sort((a, b) => a - b)
  return {
    days,
    total: routes.length,
    counts,
    daily: [...daily.entries()].map(([day, value]) => ({ day, counts: value })),
    byIntent: [...byIntent.values()].sort((a, b) => b.total - a.total),
    byHost: [...byHost.entries()]
      .map(([host, total]) => ({ host, total }))
      .sort((a, b) => b.total - a.total),
    latency: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    feedback
  }
}

function preview(prompt: string): string {
  const flat = prompt.replace(/\s+/g, ' ').trim()
  return flat.length > INTENT_ROUTER_PREVIEW_CHARS
    ? `${flat.slice(0, INTENT_ROUTER_PREVIEW_CHARS)}…`
    : flat
}

export function toRecentItem(
  event: IntentRouteEvent,
  feedback: IntentFeedbackEvent[]
): IntentRecentItem {
  const label = [...feedback].reverse().find((item) => item.kind === 'label')
  return {
    id: event.id,
    at: event.at,
    host: event.host,
    preview: preview(event.prompt),
    skip: event.skip,
    decision: event.decision,
    intent: event.intent,
    agent: event.agent,
    category: categoryOf(event),
    confidence: event.confidence,
    latencyMs: event.latencyMs,
    learned: event.learned,
    feedback: [
      ...new Set(
        feedback
          .map((item) => item.kind)
          .filter((kind) => kind !== 'decision' && kind !== 'sampleSource')
      )
    ],
    dispatchStatus: dispatchStatusOf(feedback),
    labeled: label?.intent ?? null,
    ...(event.error ? { error: event.error } : {})
  }
}
