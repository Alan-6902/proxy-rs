/**
 * 主代理自主派发的复盘材料。
 *
 * 逐条识别关着时，hook 只把消息记下来（带 Orca 终端）。同步 Orca 时，把没有 [ir:…] 标记的任务
 * 按「创建它的终端 + 创建时间」挂回触发它的那条消息，写成派发反馈。这里再把消息和反馈
 * 串成按会话排列的证据、统计和给进化 worker 的任务说明。
 */
import {
  INTENT_FOLLOWUP_WINDOW_MS,
  type IntentChoice,
  type IntentDispatchStatus,
  type IntentDispatchWindow,
  type IntentFeedbackEvent,
  type IntentPolicy,
  type IntentRouteEvent
} from '../../shared/intentRouter'
import { explicitChoice } from './advice'
import { choiceOfExplicit, followUpSignal } from './feedback'
import type { OrcaTask } from './orca'
import { dispatchStatusOf } from './stats'

/** 派发一直没有结果时，最多在这么久以内把「你自己做」「别派」算作叫停 */
const STOP_WINDOW_MS = 2 * 3_600_000
const EVIDENCE_PROMPT_CHARS = 200
const EVIDENCE_REPORT_CHARS = 400
const SESSION_LABEL_CHARS = 8

/** Orca 的任务创建时间只精确到秒 */
const TASK_TIME_SLACK_MS = 999

/** 用户在 Orca 里发的、只记录没识别的消息；worker 提示词、系统消息、斜杠命令不算 */
export function isReviewable(event: IntentRouteEvent): boolean {
  return event.inOrca && event.skip === 'recordOnly'
}

/**
 * 把没有标记的 Orca 任务挂回触发它的消息：同一个终端里、任务创建之前最近的一条用户消息。
 * 返回 消息 id → 这条消息之后派出的任务（按创建时间）。
 */
export function linkTasks(routes: IntentRouteEvent[], tasks: OrcaTask[]): Map<string, OrcaTask[]> {
  const byTerminal = new Map<string, IntentRouteEvent[]>()
  for (const event of routes) {
    if (!event.terminal || !isReviewable(event)) continue
    const list = byTerminal.get(event.terminal) ?? []
    list.push(event)
    byTerminal.set(event.terminal, list)
  }
  const linked = new Map<string, OrcaTask[]>()
  const ordered = tasks
    .filter((task) => !task.tag && task.creator && task.createdAt !== undefined)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  for (const task of ordered) {
    const candidates = byTerminal.get(task.creator ?? '') ?? []
    let trigger: IntentRouteEvent | undefined
    for (const event of candidates) {
      if (event.at > (task.createdAt ?? 0) + TASK_TIME_SLACK_MS) break
      trigger = event
    }
    if (!trigger) continue
    linked.set(trigger.id, [...(linked.get(trigger.id) ?? []), task])
  }
  return linked
}

export interface ReviewMessage {
  event: IntentRouteEvent
  /** 主代理在这条消息之后派了 Orca 任务 */
  dispatched: boolean
  titles: string[]
  /** 最后一个任务的 id，用来取 worker 回报 */
  taskId: string | null
  status: IntentDispatchStatus | null
  /** 派发的任务交回结果（成功或失败）的时间；还没交回时为 null */
  settledAt: number | null
  attempts: number
  /** 用户在这条消息里点名的执行方式 */
  named: IntentChoice | null
  /** stopped：派发的任务还没交回时叫停、改成自己做；retry：要求重来或重发了相似的消息 */
  signal: 'stopped' | 'retry' | null
}

/** 从只记录时期的消息和派发反馈里，推出每条消息的派发情况与用户的反应 */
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
    const dispatches = feedback.filter((item) => item.kind === 'dispatched')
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
      // 一次派发只算一次叫停：接着再说「你自己做」是在交代别的事
      lastDispatchInSession.delete(event.session)
    } else if (
      !explicit &&
      previous &&
      event.at - previous.event.at <= INTENT_FOLLOWUP_WINDOW_MS &&
      followUpSignal(previous.event, event.prompt, null)?.kind === 'retry'
    )
      signal = 'retry'
    const message: ReviewMessage = {
      event,
      dispatched: dispatches.length > 0,
      titles: [
        ...new Set(dispatches.map((item) => item.note).filter((note): note is string => !!note))
      ],
      taskId: dispatches.at(-1)?.taskId ?? null,
      status: dispatchStatusOf(feedback),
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
  to: number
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
    at: string
    prompt: string
    action: 'dispatch' | 'self'
    named?: IntentChoice
    signal?: 'stopped' | 'retry'
    tasks?: string[]
    result?: IntentDispatchStatus | 'running'
    attempts?: number
    report?: string
  }>
}

/** 最近 limit 条消息，按会话分组、会话内按时间排列；reportOf 取 Orca 上还查得到的 worker 回报 */
export function buildDispatchEvidence(
  messages: ReviewMessage[],
  reportOf: (taskId: string) => string | undefined,
  limit: number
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
    session.messages.push({
      at: new Date(event.at).toISOString(),
      prompt: event.prompt.slice(0, EVIDENCE_PROMPT_CHARS),
      action: item.dispatched ? 'dispatch' : 'self',
      ...(item.named ? { named: item.named } : {}),
      ...(item.signal ? { signal: item.signal } : {}),
      ...(item.dispatched
        ? {
            tasks: item.titles,
            result: item.status ?? 'running',
            ...(item.attempts > 1 ? { attempts: item.attempts } : {}),
            ...(report ? { report: report.slice(0, EVIDENCE_REPORT_CHARS) } : {})
          }
        : {})
    })
    sessions.set(event.session, session)
  }
  return [...sessions.values()]
}

/** 统计的文字版：写进任务说明和进化日志 */
export function dispatchSummary(window: IntentDispatchWindow): string[] {
  const running = window.dispatched - window.ok - window.fail
  return [
    `Orca 里的用户消息 ${window.messages} 条，主代理派发 ${window.dispatched} 条（成功 ${window.ok}，失败或卡住 ${window.fail}，还没结果 ${Math.max(0, running)}）`,
    `任务还没交回就被用户叫停 ${window.stopped} 次；用户点名派给某个执行者 ${window.named} 次；要求重来或重发 ${window.retries} 次`
  ]
}

/** 给进化 worker 的任务说明：主代理自主派发的复盘 */
export function buildDispatchSpec(options: {
  evolveId: string
  summary: string[]
  intents: IntentPolicy[]
  evidence: DispatchEvidenceSession[]
  hookPath: string
  /** 全局规则里派发指南所在的文件；没有配置时不提 */
  rulesFile: string | null
}): string {
  const { evolveId, summary, intents, evidence, hookPath, rulesFile } = options
  const proposalFile = `/tmp/intent-proposal-${evolveId}.json`
  return [
    '# 派发策略复盘：改写策略表',
    '',
    '你在为 Proxy RS 的策略表做复盘。只做下面要求的事，不改任何仓库文件、不提交、不 push。',
    '',
    '## 背景',
    '主代理（Claude Code、Codex、agy 等）在 Orca 里收到用户消息后，按全局规则里的「派发指南」自己判断：自己做，还是经 Orca 派给别的执行者。指南里的派发表由这张策略表自动生成。',
    '主代理只看得到每条的 label、description 的第一句（到第一个「。」为止）、派发参数（agent、model、effort）和 note（表里的「条件」列）。description 第一句之后的内容主代理看不到。',
    ...(rulesFile
      ? [`派发指南全文在 ${rulesFile} 的「按派发指南自主派发（Orca）」一节，可以读，不要改。`]
      : []),
    '',
    '## 目标',
    '让主代理的派发判断更合用户心意：该派的派，不该派的不派，派给合适的执行者和模型。',
    '',
    '## 统计',
    ...summary.map((line) => `- ${line}`),
    '',
    '## 证据（按会话分组、会话内按时间排列，提示词已截断）',
    '```json',
    JSON.stringify(evidence, null, 2),
    '```',
    '',
    '字段：action=dispatch 表示主代理在这条消息之后派了 Orca 任务，self 表示没派；tasks 是任务标题；result 是任务结果（running 表示还没结果）；attempts 是同一条消息派了几次；report 是 worker 回报的开头；named 是用户在这条消息里点名的执行方式（self 表示让主代理自己做）；signal=stopped 表示派发的任务还没交回结果时，用户叫停、改成自己做，signal=retry 表示用户要求重来或重发了相似的消息。',
    '',
    '怎么读：',
    '- 派发后出现 signal=stopped，或 result 是 failed、stuck：这次多半不该派，或派错了执行者、模型。',
    '- 任务交回之后用户点名自己做（named=self、没有 signal）：结合原话判断，可能是对结果不满意，也可能只是在交代另一件小事。',
    '- 用户点名派给某个执行者（named 是 agent 名），而同一会话里同类任务主代理之前自己做了：多半是该派没派。',
    '- 没派、用户也没有意见的消息是正常情况，不算问题。',
    '',
    '## 现有策略表',
    '```json',
    JSON.stringify(intents, null, 2),
    '```',
    '',
    '## 先判断值不值得改',
    '提交即直接生效，没有人工审核，并且会立刻改写所有宿主的全局规则。先对照证据自己判断：只有证据清楚指向派发判断不合用户心意，且改动能纠正它时才改；证据太少、只是措辞偏好或拿不准的，不要提交，在 worker_done 里说明为什么舍弃。宁可少改，不要为了有产出而改。',
    '',
    '## 要求',
    '1. 保留每条的 id；可以改 label、description、note，以及 agent（和当前会话宿主不同时经 Orca 派发；相同时，model 为空由主代理自己做，model 非空且和主代理当前模型不同就照样派一个该模型的 worker）、model、effort、dispatchSmall。effort 非空时 model 必须非空。',
    '2. 想影响主代理的判断，只有改 description 的第一句和 note 才有用：第一句写清这类任务的交付物和边界，note 写清什么情况派、什么情况自己做。description 每条不超过 400 字。',
    '3. 不能新增 id 为 other 的条目；不要删除条目，除非证据明确表明它从未被用到且和别的重复。',
    `4. 把完整的新策略表写成 JSON 文件 ${proposalFile}，格式：{"summary":"<一句话说明改了什么、为什么>","intents":[...]}`,
    `5. 提交：python3 "${hookPath}" propose ${proposalFile} --tag ${evolveId}`,
    '   命令会校验并返回结果；校验失败就按提示修正后重新提交。校验通过即生效并记入进化台账，可回滚。',
    '6. 用 worker_done 回报：改了哪几条、每条的理由、提交命令的输出；决定不提交时说明舍弃理由。',
    '7. 回报里另起一节「对派发指南正文的建议」：指南里不在这张表里的部分（什么时候才派的几条条件、护栏、派发与验收步骤），证据表明需要调整时，写出具体的修改建议和依据；这部分你不要自己改，由用户决定。没有就写「无」。',
    ''
  ].join('\n')
}
