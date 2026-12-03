import type { IntentRouterSnapshot } from '../../../../../shared/intentRouter'

export type Translate = (key: string, params?: Record<string, string | number>) => string

export function ms(value: number | null): string {
  return value === null ? '—' : value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value}ms`
}

export function time(at: number): string {
  return new Date(at).toLocaleTimeString()
}

export function dateTime(at: number): string {
  return new Date(at).toLocaleString()
}

/** 最近识别有新记录时变化的版本号：用来触发统计刷新 */
export function recentVersion(snapshot: IntentRouterSnapshot | null): string {
  const first = snapshot?.recent[0]
  return first ? `${first.id}:${first.feedback.length}:${first.dispatchStatus ?? ''}` : ''
}
