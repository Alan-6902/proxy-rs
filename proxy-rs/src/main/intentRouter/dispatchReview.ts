/**
 * 主代理自主派发的复盘材料与任务归属对账。
 *
 * 原则：
 * 1. 优先使用可验证关联（[ir:id] tag > 受信任回执绑定的 taskId/dispatchId > 旧终端唯一 terminal）；
 * 2. 绝不按全局最近时间或相似标题猜派单；无法可靠归属的 Orca 任务单列为「可观测但未归属」，
 *    既不计为 self，也不当作失败去污染学习；
 * 3. 严格区分决策意向（self / dispatch / follow_up / unknown）、是否真派（true / false / null）、
 *    任务退出状态与人工验收/纠正；
 * 4. 隔离 probe / maintenance / unknown 来源与真实业务样本，且所有输出文本先经脱敏截断。
 */
import {
  INTENT_FOLLOWUP_WINDOW_MS,
  type IntentAgent,
  type IntentAttributionStatus,
  type IntentChoice,
  type IntentDeliveryOutcome,
  type IntentDispatchOverview,
  type IntentDispatchStatus,
  type IntentDispatchWindow,
  type IntentFeedbackEvent,
  type IntentHandoverTemplate,
  type IntentLearningCase,
  type IntentMatchBy,
  type IntentPolicy,
  type IntentPreContextTag,
  type IntentRecordedAction,
  type IntentReviewSampleItem,
  type IntentRouteEvent,
  type IntentSampleSource,
  type IntentUnlinkedGapReason,
  type IntentUnlinkedTask
} from '../../shared/intentRouter'
import { explicitChoice } from './advice'
import { choiceOfExplicit, followUpSignal } from './feedback'
import { dispatchStatusFromTask, type OrcaTask } from './orca'
import { classifySampleSource, policyVersionOf, sanitizeMultiline, sanitizeText } from './sanitize'
import { dispatchStatusOf } from './stats'

/** 派发一直没有结果时，最多在这么久以内把「你自己做」「别派」算作叫停 */
const STOP_WINDOW_MS = 2 * 3_600_000
const EVIDENCE_PROMPT_CHARS = 200
const EVIDENCE_REPORT_CHARS = 320
const SESSION_LABEL_CHARS = 8
/** Orca 的任务创建时间只精确到秒 */
const TASK_TIME_SLACK_MS = 999
/** 同一终端在此时间窗口内出现多个不同原生会话时，视为存在归属歧义，不做终端猜测 */
const TERMINAL_AMBIGUITY_WINDOW_MS = 30_000
const OVERVIEW_SAMPLE_LIMIT = 30

/** 用户在 Orca 里发的、只记录没识别的消息；worker 提示词、系统消息、斜杠命令不算 */
export function isReviewable(event: IntentRouteEvent): boolean {
  return event.inOrca && event.skip === 'recordOnly'
}

/** 取得一条路由事件生效的样本来源：人工覆盖 > 事件显式标记 > 特征判定（老记录缺省归 unknown） */
export function sampleSourceOf(
  event: IntentRouteEvent,
  feedback: IntentFeedbackEvent[]
): IntentSampleSource {
  for (let i = feedback.length - 1; i >= 0; i--) {
    if (feedback[i].kind === 'sampleSource' && feedback[i].sampleSource) {
      return feedback[i].sampleSource as IntentSampleSource
    }
  }
  if (event.sampleSource) return event.sampleSource
  const inferred = classifySampleSource({ prompt: event.prompt, host: 'unknown' })
  return inferred === 'probe' || inferred === 'maintenance' ? inferred : 'unknown'
}

export interface LinkedOrcaTask {
  task: OrcaTask
  eventId: string
  matchedBy: IntentMatchBy
}

export interface ReconcileTasksResult {
  linked: Map<string, LinkedOrcaTask[]>
  unlinked: IntentUnlinkedTask[]
}

function terminalMatch(
  candidates: IntentRouteEvent[],
  createdAt: number
): { event?: IntentRouteEvent; ambiguous: boolean } {
  let trigger: IntentRouteEvent | undefined
  for (const event of candidates) {
    if (event.at > createdAt + TASK_TIME_SLACK_MS) break
    trigger = event
  }
  if (!trigger) return { ambiguous: false }
  const sessions = new Set<string>()
  for (const event of candidates) {
    if (event.at > createdAt + TASK_TIME_SLACK_MS) break
    if (
      event.sessionReliable &&
      createdAt - event.at <= TERMINAL_AMBIGUITY_WINDOW_MS &&
      event.at <= createdAt + TASK_TIME_SLACK_MS
    ) {
      sessions.add(event.session)
    }
  }
  if (sessions.size > 1) return { ambiguous: true }
  return { event: trigger, ambiguous: false }
}

/**
 * 兼容旧签名：按同一终端 + 创建时间匹配无标记任务（带同终端多会话歧义保护）。
 * 新的全量对账请使用 reconcileOrcaTasks。
 */
export function linkTasks(routes: IntentRouteEvent[], tasks: OrcaTask[]): Map<string, OrcaTask[]> {
  const byTerminal = new Map<string, IntentRouteEvent[]>()
  for (const event of routes) {
    if (!event.terminal || !isReviewable(event)) continue
    const list = byTerminal.get(event.terminal) ?? []
    list.push(event)
    byTerminal.set(event.terminal, list)
  }
  for (const list of byTerminal.values()) list.sort((a, b) => a.at - b.at)
  const linked = new Map<string, OrcaTask[]>()
  const ordered = tasks
    .filter((task) => !task.tag && task.creator && task.createdAt !== undefined)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  for (const task of ordered) {
    const candidates = byTerminal.get(task.creator ?? '') ?? []
    const match = terminalMatch(candidates, task.createdAt ?? 0)
    if (!match.event) continue
    linked.set(match.event.id, [...(linked.get(match.event.id) ?? []), task])
  }
  return linked
}

/**
 * 全量对账 Orca 任务：
 * 1. [ir:id] tag 精确归属；
 * 2. 已有受信任回执写入的 taskId / dispatchId / retryOf 直接归属（支持无终端结构化主会话）；
 * 3. 旧终端正常路径（同一 terminal 且无多会话歧义）；
 * 4. 其余一律进入 unlinked（可观测但未归属），写明精确 gapReason，绝不瞎猜。
 */
export function reconcileOrcaTasks(options: {
  routes: IntentRouteEvent[]
  tasks: OrcaTask[]
  eventIdByOrcaRef: (taskId?: string, dispatchId?: string) => string | undefined
  now: number
}): ReconcileTasksResult {
  const { routes, tasks, eventIdByOrcaRef, now } = options
  const routeIds = new Set(routes.map((item) => item.id))
  const byTerminal = new Map<string, IntentRouteEvent[]>()
  for (const event of routes) {
    if (!event.terminal || !isReviewable(event)) continue
    const list = byTerminal.get(event.terminal) ?? []
    list.push(event)
    byTerminal.set(event.terminal, list)
  }
  for (const list of byTerminal.values()) list.sort((a, b) => a.at - b.at)

  const linked = new Map<string, LinkedOrcaTask[]>()
  const unlinked: IntentUnlinkedTask[] = []
  const ordered = [...tasks]
    .filter((task) => !task.evolve)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))

  const pushLinked = (eventId: string, entry: LinkedOrcaTask): void => {
    const list = linked.get(eventId) ?? []
    if (!list.some((item) => item.task.taskId === entry.task.taskId)) list.push(entry)
    linked.set(eventId, list)
  }

  const pushUnlinked = (task: OrcaTask, gapReason: IntentUnlinkedGapReason): void => {
    const status = dispatchStatusFromTask(task.status) ?? 'running'
    unlinked.push({
      key: `orca:${task.taskId}`,
      at: task.createdAt ?? now,
      updatedAt: now,
      source: 'orca',
      attribution: 'observable_unattributed',
      gapReason,
      taskId: task.taskId,
      ...(task.dispatchId ? { dispatchId: task.dispatchId } : {}),
      ...(task.retryOf ? { followUpOf: task.retryOf } : {}),
      ...(task.runId ? { runId: task.runId } : {}),
      ...(task.creator ? { terminal: task.creator } : {}),
      ...(task.agent ? { agent: task.agent } : {}),
      ...(task.model ? { model: task.model } : {}),
      ...(task.title ? { titleSummary: sanitizeText(task.title, 120) } : {}),
      status,
      ...(task.createdAt !== undefined ? { createdAt: task.createdAt } : {}),
      ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {})
    })
  }

  for (const task of ordered) {
    // 1. 显式 [ir:id] tag
    if (task.tag) {
      if (routeIds.has(task.tag)) {
        pushLinked(task.tag, { task, eventId: task.tag, matchedBy: 'tag' })
      }
      continue
    }
    // 2. 已有受信任回执绑定的 taskId / dispatchId / retryOf（结构化主会话无终端仍可靠归属）
    const byTask = eventIdByOrcaRef(task.taskId, undefined)
    if (byTask && routeIds.has(byTask)) {
      pushLinked(byTask, { task, eventId: byTask, matchedBy: 'task_id' })
      continue
    }
    const byDispatch = task.dispatchId ? eventIdByOrcaRef(undefined, task.dispatchId) : undefined
    if (byDispatch && routeIds.has(byDispatch)) {
      pushLinked(byDispatch, { task, eventId: byDispatch, matchedBy: 'dispatch_id' })
      continue
    }
    // 3. 旧终端正常路径
    if (task.creator && task.createdAt !== undefined) {
      const candidates = byTerminal.get(task.creator) ?? []
      const match = terminalMatch(candidates, task.createdAt)
      if (match.event) {
        pushLinked(match.event.id, { task, eventId: match.event.id, matchedBy: 'terminal' })
      } else {
        pushUnlinked(
          task,
          match.ambiguous ? 'ambiguous_terminal_session' : 'unmatched_creator_terminal'
        )
      }
      continue
    }
    // 4. 结构化主会话缺 creator 且无受信任回执：明确记为可观测但未归属
    pushUnlinked(task, 'missing_creator_and_receipt')
  }

  return { linked, unlinked }
}

export interface ReviewMessage {
  event: IntentRouteEvent
  sampleSource: IntentSampleSource
  /** 明确区分：明确自己做 / 打算新派 / 续发原 worker / 未知 */
  intendedAction: IntentRecordedAction
  /** 是否真的发起过 Orca 派发/续发；无证据时为 null（未知） */
  actuallyDispatched: boolean | null
  /** 兼容旧字段：等同 actuallyDispatched === true */
  dispatched: boolean
  /** 归属状态与匹配方式 */
  attribution: IntentAttributionStatus
  matchedBy: IntentMatchBy
  titles: string[]
  /** 最后一个任务的 id，用来取 worker 回报 */
  taskId: string | null
  taskIds: string[]
  dispatchIds: string[]
  followUpOf: string | null
  agent: IntentAgent | null
  model: string
  policyVersion: string | null
  policyId: string | null
  status: IntentDispatchStatus | null
  /** 完整任务结果（含运行中与启动失败） */
  taskOutcome: IntentDispatchStatus | 'running' | 'launch_failed' | null
  launchError: string | null
  /** 派发的任务交回结果（成功或失败）的时间；还没交回时为 null */
  settledAt: number | null
  attempts: number
  /** 用户在这条消息里点名的执行方式 */
  named: IntentChoice | null
  /** stopped：派发的任务还没交回时叫停、改成自己做；retry：要求重来或重发了相似的消息 */
  signal: 'stopped' | 'retry' | null
}

/** 从只记录时期的消息、决策回执与派发反馈里，推出每条消息的可追溯决策与结果 */
export function reviewMessages(
  routes: IntentRouteEvent[],
  feedbackOf: (id: string) => IntentFeedbackEvent[]
): ReviewMessage[] {
  const lastInSession = new Map<string, ReviewMessage>()
  const lastDispatchInSession = new Map<string, ReviewMessage>()
  const result: ReviewMessage[] = []
  for (const event of routes) {
    if (!isReviewable(event)) continue
    const feedback = feedbackOf(event.id)
    const sampleSource = sampleSourceOf(event, feedback)
    const dispatches = feedback.filter((item) => item.kind === 'dispatched')
    const decisions = feedback.filter((item) => item.kind === 'decision')
    const latestDecision = [...decisions].reverse().find((item) => item.intendedAction)
    const launchFailure = [...decisions, ...dispatches].reverse().find((item) => item.launchError)
    const settled = feedback.find(
      (item) =>
        item.kind === 'dispatchResult' && (item.status === 'succeeded' || item.status === 'failed')
    )
    const explicit = explicitChoice(event.prompt)
    const named = explicit ? choiceOfExplicit(explicit) : null
    const previous = lastInSession.get(event.session)
    const lastDispatch = lastDispatchInSession.get(event.session)
    let signal: ReviewMessage['signal'] = null
    // 叫停只认「任务还没交回」的时候：交回之后再说「你自己做」，多半是在交代另一件事
    if (
      named === 'self' &&
      lastDispatch &&
      (lastDispatch.settledAt === null || lastDispatch.settledAt > event.at) &&
      event.at - lastDispatch.event.at <= STOP_WINDOW_MS
    ) {
      signal = 'stopped'
      lastDispatchInSession.delete(event.session)
    } else if (
      !explicit &&
      previous &&
      event.at - previous.event.at <= INTENT_FOLLOWUP_WINDOW_MS &&
      followUpSignal(previous.event, event.prompt, null)?.kind === 'retry'
    ) {
      signal = 'retry'
    }

    const realDecisions = decisions.filter((item) => item.dispatched !== false && !item.launchError)
    const taskIds = [
      ...new Set(
        [...dispatches, ...realDecisions]
          .map((item) => item.taskId)
          .filter((value): value is string => Boolean(value))
      )
    ]
    const dispatchIds = [
      ...new Set(
        [...dispatches, ...realDecisions]
          .map((item) => item.dispatchId)
          .filter((value): value is string => Boolean(value))
      )
    ]
    const followUpOf =
      [...decisions, ...dispatches].reverse().find((item) => item.followUpOf)?.followUpOf ?? null

    const hasRealDispatch =
      dispatches.length > 0 || decisions.some((item) => item.dispatched === true)
    const hasExplicitNonDispatch =
      decisions.some((item) => item.dispatched === false) ||
      (named === 'self' && !hasRealDispatch) ||
      event.decision === 'self'

    const actuallyDispatched: boolean | null = hasRealDispatch
      ? true
      : hasExplicitNonDispatch
        ? false
        : null

    let intendedAction: IntentRecordedAction = 'unknown'
    if (latestDecision?.intendedAction && latestDecision.intendedAction !== 'unknown') {
      intendedAction = latestDecision.intendedAction
    } else if (followUpOf) {
      intendedAction = 'follow_up'
    } else if (hasRealDispatch) {
      intendedAction = 'dispatch'
    } else if (named === 'self') {
      intendedAction = 'self'
    }

    const status = dispatchStatusOf(feedback)
    const taskOutcome: ReviewMessage['taskOutcome'] = status
      ? status
      : launchFailure && !hasRealDispatch
        ? 'launch_failed'
        : hasRealDispatch
          ? 'running'
          : null

    const matchedBy: IntentMatchBy =
      [...dispatches, ...decisions].reverse().find((item) => item.matchedBy)?.matchedBy ??
      (hasRealDispatch
        ? dispatches.some((item) => item.source === 'hook')
          ? 'session_receipt'
          : 'terminal'
        : intendedAction === 'self'
          ? 'explicit'
          : 'unmatched')

    const attribution: IntentAttributionStatus =
      hasRealDispatch || latestDecision || intendedAction === 'self' ? 'resolved' : 'unobserved'

    const agent =
      [...decisions, ...dispatches].reverse().find((item) => item.agent)?.agent ??
      event.agent ??
      null
    const model =
      [...decisions, ...dispatches].reverse().find((item) => item.model)?.model ?? event.model ?? ''
    const policyVersion =
      [...decisions, ...dispatches].reverse().find((item) => item.policyVersion)?.policyVersion ??
      event.policyVersion ??
      null
    const policyId =
      [...decisions, ...dispatches].reverse().find((item) => item.policyId)?.policyId ??
      event.policyId ??
      null

    const message: ReviewMessage = {
      event,
      sampleSource,
      intendedAction,
      actuallyDispatched,
      dispatched: hasRealDispatch,
      attribution,
      matchedBy,
      titles: [
        ...new Set(
          [...dispatches, ...decisions]
            .map((item) => item.note)
            .filter((note): note is string => Boolean(note))
            .map((note) => sanitizeText(note, 160))
        )
      ],
      taskId: taskIds.at(-1) ?? null,
      taskIds,
      dispatchIds,
      followUpOf,
      agent,
      model,
      policyVersion,
      policyId,
      status,
      taskOutcome,
      launchError: launchFailure?.launchError ? sanitizeText(launchFailure.launchError, 160) : null,
      // 结果是定时同步来的：优先用任务实际结束的时间，旧记录没有时用同步到结果的时间
      settledAt: settled ? (settled.settledAt ?? settled.at) : null,
      attempts: feedback.reduce((max, item) => Math.max(max, item.attempts ?? 0), 0),
      named,
      signal
    }
    result.push(message)
    lastInSession.set(event.session, message)
    if (message.dispatched) lastDispatchInSession.set(event.session, message)
  }
  return result
}

export function dispatchWindow(
  messages: ReviewMessage[],
  from: number,
  to: number,
  options?: { businessOnly?: boolean }
): IntentDispatchWindow {
  const result: IntentDispatchWindow = {
    messages: 0,
    dispatched: 0,
    ok: 0,
    fail: 0,
    stopped: 0,
    named: 0,
    retries: 0
  }
  for (const item of messages) {
    if (item.event.at < from || item.event.at >= to) continue
    if (options?.businessOnly && item.sampleSource !== 'business') continue
    result.messages++
    if (item.dispatched) result.dispatched++
    if (item.status === 'succeeded') result.ok++
    if (item.status === 'failed' || item.status === 'stuck') result.fail++
    if (item.signal === 'stopped') result.stopped++
    if (item.signal === 'retry') result.retries++
    if (item.named && item.named !== 'self') result.named++
  }
  return result
}

export interface DispatchEvidenceSession {
  session: string
  host: string
  messages: Array<{
    eventId: string
    at: string
    prompt: string
    sampleSource: IntentSampleSource
    /** 四态决策意向，绝不把缺少证据的消息写成 self */
    action: IntentRecordedAction
    actuallyDispatched: boolean | null
    attribution: IntentAttributionStatus
    matchedBy: IntentMatchBy
    policyVersion?: string
    policyId?: string
    contextSummary?: string
    named?: IntentChoice
    signal?: 'stopped' | 'retry'
    tasks?: string[]
    taskIds?: string[]
    dispatchIds?: string[]
    followUpOf?: string
    agent?: IntentAgent
    result?: IntentDispatchStatus | 'running' | 'launch_failed'
    launchError?: string
    attempts?: number
    report?: string
    humanExpectedAction?: IntentRecordedAction
    deliveryOutcome?: IntentDeliveryOutcome
    preContext?: IntentPreContextTag[]
  }>
}

/** 最近 limit 条消息，按会话分组、会话内按时间排列；文本统一脱敏截断 */
export function buildDispatchEvidence(
  messages: ReviewMessage[],
  reportOf: (taskId: string) => string | undefined,
  limit: number,
  casesByEventId: Map<string, IntentLearningCase> = new Map()
): DispatchEvidenceSession[] {
  const sessions = new Map<string, DispatchEvidenceSession>()
  for (const item of messages.slice(-limit)) {
    const { event } = item
    const session = sessions.get(event.session) ?? {
      session: event.session.slice(0, SESSION_LABEL_CHARS),
      host: event.host,
      messages: []
    }
    const report = item.taskId ? reportOf(item.taskId) : undefined
    const learned = casesByEventId.get(event.id)
    session.messages.push({
      eventId: event.id,
      at: new Date(event.at).toISOString(),
      prompt: sanitizeText(event.prompt, EVIDENCE_PROMPT_CHARS),
      sampleSource: item.sampleSource,
      action: item.intendedAction,
      actuallyDispatched: item.actuallyDispatched,
      attribution: item.attribution,
      matchedBy: item.matchedBy,
      ...(item.policyVersion ? { policyVersion: item.policyVersion } : {}),
      ...(item.policyId ? { policyId: item.policyId } : {}),
      ...(event.contextSummary ? { contextSummary: sanitizeText(event.contextSummary, 160) } : {}),
      ...(item.named ? { named: item.named } : {}),
      ...(item.signal ? { signal: item.signal } : {}),
      ...(item.dispatched || item.taskOutcome === 'launch_failed'
        ? {
            tasks: item.titles,
            ...(item.taskIds.length ? { taskIds: item.taskIds } : {}),
            ...(item.dispatchIds.length ? { dispatchIds: item.dispatchIds } : {}),
            ...(item.followUpOf ? { followUpOf: item.followUpOf } : {}),
            ...(item.agent ? { agent: item.agent } : {}),
            result: item.taskOutcome ?? 'running',
            ...(item.launchError ? { launchError: item.launchError } : {}),
            ...(item.attempts > 1 ? { attempts: item.attempts } : {}),
            ...(report ? { report: sanitizeMultiline(report, EVIDENCE_REPORT_CHARS) } : {})
          }
        : {}),
      ...(learned
        ? {
            humanExpectedAction: learned.expectedAction,
            deliveryOutcome: learned.deliveryOutcome,
            ...(learned.preContext.length ? { preContext: learned.preContext } : {})
          }
        : {})
    })
    sessions.set(event.session, session)
  }
  return [...sessions.values()]
}

/** 计算复盘总览：明确样本来源分母、未关联任务、路由偏好与交付一次通过双轨统计 */
export function buildDispatchOverview(options: {
  messages: ReviewMessage[]
  cases: IntentLearningCase[]
  unlinked: IntentUnlinkedTask[]
}): IntentDispatchOverview {
  const { messages, cases, unlinked } = options
  const casesByEventId = new Map<string, IntentLearningCase>()
  for (const item of cases) {
    if (item.eventId) casesByEventId.set(item.eventId, item)
  }

  const samples = {
    total: messages.length,
    business: 0,
    probe: 0,
    maintenance: 0,
    unknown: 0
  }
  const attribution = {
    resolved: 0,
    unlinkedTasks: unlinked.length,
    unknownDecision: 0
  }
  const delivery = {
    succeededExitPendingReview: 0,
    acceptedFirstPass: 0,
    reworkQuality: 0,
    scopeChange: 0,
    envFailure: 0,
    unknown: 0
  }

  for (const item of messages) {
    samples[item.sampleSource]++
    if (item.attribution === 'resolved') attribution.resolved++
    if (item.intendedAction === 'unknown') attribution.unknownDecision++
    const learned = casesByEventId.get(item.event.id)
    if (item.sampleSource === 'business') {
      if (learned) {
        if (learned.deliveryOutcome === 'accepted_first_pass') delivery.acceptedFirstPass++
        else if (learned.deliveryOutcome === 'rework_quality') delivery.reworkQuality++
        else if (learned.deliveryOutcome === 'scope_change') delivery.scopeChange++
        else if (learned.deliveryOutcome === 'env_failure') delivery.envFailure++
        else if (item.status === 'succeeded') delivery.succeededExitPendingReview++
        else delivery.unknown++
      } else if (item.taskOutcome === 'launch_failed') {
        delivery.envFailure++
      } else if (item.status === 'succeeded') {
        delivery.succeededExitPendingReview++
      } else if (item.dispatched) {
        delivery.unknown++
      }
    }
  }

  // 路由偏好统计基于真实业务学习案例（含独立录入的业务案例）
  const routing = {
    labeledCases: 0,
    matchedPreference: 0,
    corrected: 0,
    unknown: 0
  }
  for (const item of cases) {
    if (item.sampleSource !== 'business') continue
    if (!item.eventId) {
      if (item.deliveryOutcome === 'accepted_first_pass') delivery.acceptedFirstPass++
      else if (item.deliveryOutcome === 'rework_quality') delivery.reworkQuality++
      else if (item.deliveryOutcome === 'scope_change') delivery.scopeChange++
      else if (item.deliveryOutcome === 'env_failure') delivery.envFailure++
      else delivery.unknown++
    }
    if (item.deliveryOutcome === 'env_failure' || item.deliveryOutcome === 'scope_change') continue
    if (item.expectedAction === 'unknown') {
      routing.unknown++
      continue
    }
    routing.labeledCases++
    if (item.actualAction === 'unknown') routing.unknown++
    else if (item.actualAction === item.expectedAction) routing.matchedPreference++
    else routing.corrected++
  }

  const reviewSamples: IntentReviewSampleItem[] = messages
    .slice(-OVERVIEW_SAMPLE_LIMIT)
    .reverse()
    .map((item) => {
      const learned = casesByEventId.get(item.event.id)
      const expectedAction = learned?.expectedAction ?? 'unknown'
      const deliveryOutcome: IntentDeliveryOutcome =
        learned?.deliveryOutcome ??
        (item.taskOutcome === 'launch_failed' ? 'env_failure' : 'unknown')
      const needsReview =
        item.intendedAction === 'unknown' ||
        item.sampleSource === 'unknown' ||
        item.signal !== null ||
        (item.status === 'succeeded' && deliveryOutcome === 'unknown') ||
        (expectedAction !== 'unknown' && expectedAction !== item.intendedAction)
      return {
        eventId: item.event.id,
        at: item.event.at,
        host: item.event.host,
        sessionLabel: item.event.session.slice(0, SESSION_LABEL_CHARS),
        promptSummary: sanitizeText(item.event.prompt, 120),
        sampleSource: item.sampleSource,
        intendedAction: item.intendedAction,
        actuallyDispatched: item.actuallyDispatched,
        taskOutcome: item.taskOutcome,
        attribution: item.attribution,
        matchedBy: item.matchedBy,
        policyVersion: item.policyVersion,
        policyId: item.policyId,
        taskIds: item.taskIds,
        dispatchIds: item.dispatchIds,
        followUpOf: item.followUpOf,
        named: item.named,
        signal: item.signal,
        caseId: learned?.id ?? null,
        expectedAction,
        deliveryOutcome,
        preContext: learned?.preContext ?? [],
        needsReview
      }
    })

  return { samples, attribution, routing, delivery, reviewSamples }
}

/** 统计的文字版：写进任务说明和进化日志 */
export function dispatchSummary(
  window: IntentDispatchWindow,
  extra?: {
    isolatedCount?: number
    unknownSourceCount?: number
    unlinkedCount?: number
    holdoutCount?: number
  }
): string[] {
  const running = window.dispatched - window.ok - window.fail
  const lines = [
    `Orca 里的真实业务用户消息 ${window.messages} 条，主代理派发 ${window.dispatched} 条（成功 ${window.ok}，失败或卡住 ${window.fail}，还没结果 ${Math.max(0, running)}；成功仅指 worker 退出，不等同于用户验收通过）`,
    `任务还没交回就被用户叫停 ${window.stopped} 次；用户点名派给某个执行者 ${window.named} 次；要求重来或重发 ${window.retries} 次`
  ]
  if (extra) {
    lines.push(
      `已隔离探针/维护样本 ${extra.isolatedCount ?? 0} 条、来源未知样本 ${extra.unknownSourceCount ?? 0} 条、可观测但未归属任务 ${extra.unlinkedCount ?? 0} 条（均未混入训练证据），留出验证案例 ${extra.holdoutCount ?? 0} 条`
    )
  }
  return lines
}

/** 给进化 worker 的任务说明：主代理自主派发的复盘（候选增量提交，受留出集与反例保护） */
export function buildDispatchSpec(options: {
  evolveId: string
  basePolicyVersion?: string
  summary: string[]
  intents: IntentPolicy[]
  evidence: DispatchEvidenceSession[]
  trainingCases?: IntentLearningCase[]
  handoverTemplates?: IntentHandoverTemplate[]
  hookPath: string
  /** 全局规则里派发指南所在的文件；没有配置时不提 */
  rulesFile: string | null
}): string {
  const {
    evolveId,
    summary,
    intents,
    evidence,
    trainingCases = [],
    handoverTemplates = [],
    hookPath,
    rulesFile
  } = options
  const basePolicyVersion = options.basePolicyVersion || policyVersionOf(intents)
  const proposalFile = `/tmp/intent-proposal-${evolveId}.json`
  return [
    '# 派发策略复盘：生成按行候选增量',
    '',
    '你在为 Proxy RS 的策略表做复盘。只做下面要求的事，不改任何仓库文件、不提交、不 push，不自动改全局规则或安装技能。',
    '',
    '## 背景',
    '主代理（Claude Code、Codex、agy 等）在 Orca 里收到用户消息后，按全局规则里的「派发指南」自己判断：明确自己做、打算新派或续发原 worker。指南里的派发表由这张策略表自动生成。',
    '主代理只看得到每条的 label、description 的第一句（到第一个「。」为止）、派发参数（agent、model、effort）和 note（表里的「条件」列）。description 第一句之后的内容主代理看不到。',
    `当前策略表依据版本：${basePolicyVersion}。`,
    ...(rulesFile
      ? [`派发指南全文在 ${rulesFile} 的「按派发指南自主派发（Orca）」一节，可以读，不要改。`]
      : []),
    '',
    '## 目标',
    '让主代理的派发判断更合用户心意：该派的派，不该派的不派，派给合适的执行者和模型；严禁破坏已确认不该派的反例。',
    '',
    '## 统计',
    ...summary.map((line) => `- ${line}`),
    '',
    '## 脱敏真实业务证据（按会话分组、会话内按时间排列，已隔离探针/维护/未知与未归属任务）',
    '```json',
    JSON.stringify(evidence, null, 2),
    '```',
    '',
    '字段说明：action 区分 self（明确自己做）/ dispatch（打算新派）/ follow_up（续发原 worker）/ unknown（缺少决策证据，勿当作 self）；actuallyDispatched 表示是否真派；result 是 worker 退出状态（成功退出不等于一次通过）；launchError 为启动/环境故障（不要扣成派发偏好）；humanExpectedAction 与 deliveryOutcome 来自人工纠正（scope_change 是换需求，env_failure 是环境故障，均不扣派发偏好）。',
    '',
    ...(trainingCases.length
      ? [
          '## 人工纠正学习案例（训练集，另有一组未展示的留出验证集将独立检验你的提案）',
          '```json',
          JSON.stringify(
            trainingCases.map((item) => ({
              id: item.id,
              host: item.host,
              promptSummary: item.promptSummary,
              preContext: item.preContext,
              preContextNote: item.preContextNote,
              actualAction: item.actualAction,
              expectedAction: item.expectedAction,
              expectedAgent: item.expectedAgent,
              deliveryOutcome: item.deliveryOutcome,
              note: item.note
            })),
            null,
            2
          ),
          '```',
          ''
        ]
      : []),
    ...(handoverTemplates.length
      ? [
          '## 重复任务的可复用任务单建议（只读参考，勿自动改全局规则、勿安装技能、勿执行）',
          ...handoverTemplates.flatMap((tpl) => [
            `### ${tpl.title}（出现 ${tpl.occurrences} 次，返工/续发 ${tpl.reworkCount} 次）`,
            tpl.markdown,
            ''
          ])
        ]
      : []),
    '## 现有策略表',
    '```json',
    JSON.stringify(intents, null, 2),
    '```',
    '',
    '## 先判断值不值得改',
    '系统会把你提交的按行增量先存为候选，并在留出验证集与不该派反例上独立做离线路由验证（不派发 worker、不采信提案自报结论）。案例不足、无可用裁判、存在退化或版本冲突时会保留为候选，不会悄悄覆盖线上规则。只有真实业务证据明确指向路由问题且改动能纠正时才提交；宁可少改，不要为了有产出而改。',
    '',
    '## 要求',
    '1. 保留每条的 id；尽量只改有证据支撑的少数行（按行增量）。effort 非空时 model 必须非空。',
    '2. 想影响主代理的判断，只有改 description 的第一句和 note 才有用：第一句写清这类任务的交付物和边界，note 写清什么情况派、什么情况自己做、何时续发原 worker。description 每条不超过 400 字。',
    '3. 不能新增 id 为 other 的条目；不要无依据删除条目。',
    `4. 把候选写入 JSON 文件 ${proposalFile}，格式：{"summary":"<一句话说明改了什么、为什么>","basePolicyVersion":"${basePolicyVersion}","intents":[...]}（也可用 "deltas":[...] 仅提交改动行）。`,
    `5. 提交：python3 "${hookPath}" propose ${proposalFile} --tag ${evolveId} --base-version ${basePolicyVersion}`,
    '   命令会做校验与独立候选评估并返回结果（可能保留为候选待审/待验证，或通过全部门禁后生效）。',
    '6. 用 worker_done 回报：改了哪几条、每条的理由、提交命令的输出；决定不提交时说明舍弃理由。',
    '7. 回报里另起一节「对派发指南正文的建议」：指南里不在这张表里的部分（什么时候才派的几条条件、护栏、派发与验收步骤），证据表明需要调整时，写出具体的修改建议和依据；这部分你不要自己改，由用户决定。没有就写「无」。',
    ''
  ].join('\n')
}
