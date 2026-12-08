import type {
  IntentRouterConfigView,
  IntentRouterSnapshot
} from '../../../../../shared/intentRouter'

export type Translate = (key: string, params?: Record<string, string | number>) => string

export const INTENT_ROUTER_TABS = ['service', 'models', 'policies', 'evolve'] as const
export type IntentRouterTab = (typeof INTENT_ROUTER_TABS)[number]
export const DEFAULT_INTENT_ROUTER_TAB: IntentRouterTab = 'service'

/** 归一化页签值：刷新、重开或恢复旧选中状态（如已移除的 bench）时回落到可见默认页签 */
export function normalizeIntentRouterTab(value: unknown): IntentRouterTab {
  return typeof value === 'string' && (INTENT_ROUTER_TABS as readonly string[]).includes(value)
    ? (value as IntentRouterTab)
    : DEFAULT_INTENT_ROUTER_TAB
}

export function ms(value: number | null): string {
  return value === null ? '—' : value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value}ms`
}

export function time(at: number): string {
  return new Date(at).toLocaleTimeString()
}

export function dateTime(at: number): string {
  return new Date(at).toLocaleString()
}

/**
 * 把定时刷新拿到的快照并进页面：状态和最近记录每次都换；策略表在后台改过（进化 worker 提案、回滚）才换。
 * 其余配置不动、引用不变，各页签没保存的表单草稿不受影响。
 */
export function mergeRefreshedSnapshot(
  current: IntentRouterSnapshot,
  fresh: IntentRouterSnapshot
): IntentRouterSnapshot {
  const intentsChanged =
    JSON.stringify(current.config.intents) !== JSON.stringify(fresh.config.intents)
  return {
    ...current,
    status: fresh.status,
    recent: fresh.recent,
    ...(intentsChanged ? { config: { ...current.config, intents: fresh.config.intents } } : {})
  }
}

/** 两版配置除了策略表以外是不是同一份（连引用都没变）：mergeRefreshedSnapshot 只换策略表时成立 */
export function sameExceptIntents(
  previous: IntentRouterConfigView,
  next: IntentRouterConfigView
): boolean {
  return (Object.keys(next) as (keyof IntentRouterConfigView)[]).every(
    (key) => key === 'intents' || previous[key] === next[key]
  )
}

/** 最近识别有新记录时变化的版本号：用来触发统计刷新 */
export function recentVersion(snapshot: IntentRouterSnapshot | null): string {
  const first = snapshot?.recent[0]
  return first ? `${first.id}:${first.feedback.length}:${first.dispatchStatus ?? ''}` : ''
}
