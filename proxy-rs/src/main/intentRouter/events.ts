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
  INTENT_EVENT_RETENTION_DAYS,
  type IntentEventRecord,
  type IntentFeedbackEvent,
  type IntentRouteEvent
} from '../../shared/intentRouter'

export const INTENT_EVENTS_FILE = 'intent-router-events.jsonl'
const DAY_MS = 86_400_000

/**
 * 识别事件与反馈：追加写 JSONL（0600），启动时丢掉超过保留期的记录并重写一次。
 * 内存里按事件 id 建索引，统计和反馈关联都从这里读。
 */
export class IntentEventStore {
  private routes: IntentRouteEvent[] = []
  private feedback = new Map<string, IntentFeedbackEvent[]>()
  private dedupeKeys = new Set<string>()
  private taskToEvent = new Map<string, string>()
  private dispatchToEvent = new Map<string, string>()
  private readonly file: string

  constructor(
    dir: string,
    private readonly now: () => number = Date.now,
    private readonly retentionDays = INTENT_EVENT_RETENTION_DAYS
  ) {
    this.file = join(dir, INTENT_EVENTS_FILE)
    this.load()
  }

  private load(): void {
    if (!existsSync(this.file)) return
    const cutoff = this.now() - this.retentionDays * DAY_MS
    const kept: IntentEventRecord[] = []
    let dropped = 0
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let record: IntentEventRecord
      try {
        record = JSON.parse(line) as IntentEventRecord
      } catch {
        dropped++
        continue
      }
      if (typeof record?.at !== 'number' || record.at < cutoff) {
        dropped++
        continue
      }
      kept.push(record)
    }
    const ids = new Set<string>()
    for (const record of kept) if (record.type === 'route') ids.add(record.id)
    for (const record of kept) {
      if (record.type === 'route') this.routes.push(record)
      else if (record.type === 'feedback' && ids.has(record.id)) this.pushFeedback(record)
      else dropped++
    }
    this.routes.sort((a, b) => a.at - b.at)
    if (dropped) this.rewrite()
  }

  private rewrite(): void {
    const lines = [...this.routes, ...[...this.feedback.values()].flat()].map((record) =>
      JSON.stringify(record)
    )
    const temp = `${this.file}.tmp`
    writeFileSync(temp, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, this.file)
  }

  private append(record: IntentEventRecord): void {
    const exists = existsSync(this.file)
    appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    if (!exists) chmodSync(this.file, 0o600)
  }

  private pushFeedback(record: IntentFeedbackEvent): void {
    const list = this.feedback.get(record.id)
    if (list) list.push(record)
    else this.feedback.set(record.id, [record])
    if (record.dedupeKey) this.dedupeKeys.add(record.dedupeKey)
    if (record.dispatched !== false && !record.launchError) {
      if (record.taskId && !this.taskToEvent.has(record.taskId)) {
        this.taskToEvent.set(record.taskId, record.id)
      }
      if (record.dispatchId && !this.dispatchToEvent.has(record.dispatchId)) {
        this.dispatchToEvent.set(record.dispatchId, record.id)
      }
    }
  }

  addRoute(event: IntentRouteEvent): void {
    this.routes.push(event)
    this.append(event)
  }

  /** 识别事件不存在时忽略并返回 false；带相同 dedupeKey 时幂等跳过并返回 true */
  addFeedback(event: IntentFeedbackEvent): boolean {
    if (!this.route(event.id)) return false
    if (event.dedupeKey && this.dedupeKeys.has(event.dedupeKey)) return true
    this.pushFeedback(event)
    this.append(event)
    return true
  }

  /** 幂等写入反馈：区分新增、重复、目标事件不存在 */
  addFeedbackChecked(event: IntentFeedbackEvent): 'added' | 'duplicate' | 'missing' {
    if (!this.route(event.id)) return 'missing'
    if (event.dedupeKey && this.dedupeKeys.has(event.dedupeKey)) return 'duplicate'
    this.pushFeedback(event)
    this.append(event)
    return 'added'
  }

  /** 通过已绑定的 taskId 或 dispatchId 反查事件 id */
  eventIdByOrcaRef(taskId?: string, dispatchId?: string): string | undefined {
    if (taskId && this.taskToEvent.has(taskId)) return this.taskToEvent.get(taskId)
    if (dispatchId && this.dispatchToEvent.has(dispatchId))
      return this.dispatchToEvent.get(dispatchId)
    return undefined
  }

  /** 查找同一原生 session 内不晚于 at + slackMs 的最近一条用户可复盘消息 */
  latestUserEventInSession(
    session: string,
    at: number,
    slackMs = 1_500
  ): IntentRouteEvent | undefined {
    for (let i = this.routes.length - 1; i >= 0; i--) {
      const item = this.routes[i]
      if (item.session !== session) continue
      if (item.sessionReliable === false) continue
      if (
        item.skip &&
        item.skip !== 'recordOnly' &&
        item.skip !== 'noModel' &&
        item.skip !== 'classifyFailed'
      ) {
        continue
      }
      if (item.at <= at + slackMs) return item
    }
    return undefined
  }

  /** 查找是否已有任意已派发或未结案的 Orca 回执绑定（用于无终端结构化会话触发 syncOrca） */
  hasLinkedDispatchesSince(since: number): boolean {
    for (let i = this.routes.length - 1; i >= 0; i--) {
      const item = this.routes[i]
      if (item.at < since) break
      const fb = this.feedback.get(item.id)
      if (fb?.some((entry) => entry.kind === 'dispatched' || entry.taskId || entry.dispatchId))
        return true
    }
    return false
  }

  route(id: string): IntentRouteEvent | undefined {
    for (let i = this.routes.length - 1; i >= 0; i--)
      if (this.routes[i].id === id) return this.routes[i]
    return undefined
  }

  feedbackOf(id: string): IntentFeedbackEvent[] {
    return this.feedback.get(id) ?? []
  }

  /** 按时间从旧到新；since 为毫秒时间戳 */
  routesSince(since: number): IntentRouteEvent[] {
    return this.routes.filter((item) => item.at >= since)
  }

  latest(limit: number): IntentRouteEvent[] {
    return this.routes.slice(-limit).reverse()
  }

  /** 同一会话里 within 毫秒内、比 before 早的最近一条有建议的识别 */
  previousInSession(session: string, before: number, within: number): IntentRouteEvent | undefined {
    for (let i = this.routes.length - 1; i >= 0; i--) {
      const item = this.routes[i]
      if (item.at >= before) continue
      if (before - item.at > within) return undefined
      if (item.session === session && item.decision && item.decision !== 'none') return item
    }
    return undefined
  }
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function bigrams(text: string): Set<string> {
  const chars = [...normalize(text)]
  const result = new Set<string>()
  if (chars.length === 1) result.add(chars[0])
  for (let i = 0; i < chars.length - 1; i++) result.add(chars[i] + chars[i + 1])
  return result
}

/** 字符二元组 Jaccard 相似度：中英文混排都能用，不依赖向量模型 */
export function similarity(a: string, b: string): number {
  const left = bigrams(a)
  const right = bigrams(b)
  if (!left.size || !right.size) return 0
  let shared = 0
  for (const item of left) if (right.has(item)) shared++
  return shared / (left.size + right.size - shared)
}
