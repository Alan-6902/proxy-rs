/**
 * 候选规则按行增量、版本冲突检测与独立离线路由验证。
 *
 * 核心原则：
 * - 系统提案一律先拆成按行增量并绑定 basePolicyVersion；
 * - 旧规则与候选规则在完全相同的脱敏学习案例与决策前上下文上，只做路由判断（不派 worker、不执行原任务）；
 * - 强制留出一组未参与该次改规则的真实业务案例（holdout）以及已确认不该派的反例保护；
 * - 无可用裁判模型时如实标为 unevaluated，绝不采用提案作者自报结果或伪造放行；
 * - 案例不足、无可信预期、有退化、反例破防或规则冲突时一律保留候选及原因，绝不悄悄覆盖。
 */
import {
  INTENT_AGENTS,
  INTENT_RECORDED_ACTIONS,
  intentPolicyKey,
  type IntentAgent,
  type IntentEvalCaseVerdict,
  type IntentEvalDecisionSnapshot,
  type IntentHost,
  type IntentLearningCase,
  type IntentModelEndpoint,
  type IntentPolicy,
  type IntentPolicyDelta,
  type IntentPreContextTag,
  type IntentProposalBlockReason,
  type IntentProposalEvalCase,
  type IntentProposalEvaluation,
  type IntentRecordedAction
} from '../../shared/intentRouter'
import { completeModelText, isBannedModel } from './classifier'
import { validatePolicies } from './config'
import { renderDispatchTable } from './dispatchRules'
import { policyVersionOf, sanitizeText } from './sanitize'

export const CANDIDATE_MIN_TOTAL_CASES = 4
export const CANDIDATE_MIN_HOLDOUT_CASES = 2
export const CANDIDATE_MIN_NO_DISPATCH_CASES = 1
const HOLDOUT_RATIO = 0.3
const CANDIDATE_EVAL_TIMEOUT_MS = 90_000

export interface RouteJudgeSample {
  promptSummary: string
  preContext: IntentPreContextTag[]
  preContextNote?: string
  host: IntentHost
  inOrca: boolean
}

export interface RouteJudge {
  readonly label: string
  judge(
    intents: IntentPolicy[],
    sample: RouteJudgeSample,
    signal?: AbortSignal
  ): Promise<IntentEvalDecisionSnapshot>
}

const PRE_CONTEXT_TEXT: Record<IntentPreContextTag, string> = {
  plan_agreed: '方案已定，准备按方案实施',
  worker_just_delivered: '原 worker 刚交付，本轮针对其交付继续跟进',
  discussing_only: '仅在讨论方案或追问确认，尚未要求执行',
  small_local_edit: '局部小改动或小修小改',
  cross_module_work: '跨模块或多文件独立工作',
  gui_required: '必须操作本机桌面应用或外部浏览器界面',
  other: '其他上下文'
}

/** 比较 base 与 target 两份策略表，抽出按行增量 */
export function diffPolicyDeltas(
  base: IntentPolicy[],
  target: IntentPolicy[]
): IntentPolicyDelta[] {
  const baseById = new Map(base.map((item) => [item.id, item]))
  const targetById = new Map(target.map((item) => [item.id, item]))
  const deltas: IntentPolicyDelta[] = []
  for (const item of target) {
    const prev = baseById.get(item.id)
    if (!prev) {
      deltas.push({ op: 'add', id: item.id, after: item })
    } else if (intentPolicyKey(prev) !== intentPolicyKey(item)) {
      deltas.push({ op: 'update', id: item.id, base: prev, after: item })
    }
  }
  for (const prev of base) {
    if (!targetById.has(prev.id)) {
      deltas.push({ op: 'remove', id: prev.id, base: prev })
    }
  }
  return deltas
}

/** 检测按行增量相对当前线上策略表是否存在版本/行冲突 */
export function detectDeltaConflicts(options: {
  deltas: IntentPolicyDelta[]
  currentIntents: IntentPolicy[]
  basePolicyVersion: string
  currentPolicyVersion: string
}): string[] {
  const { deltas, currentIntents, basePolicyVersion, currentPolicyVersion } = options
  const currentById = new Map<string, IntentPolicy>(currentIntents.map((item) => [item.id, item]))
  const conflicts: string[] = []
  for (const delta of deltas) {
    const current = currentById.get(delta.id)
    if (delta.op === 'add') {
      if (current) conflicts.push(delta.id)
      continue
    }
    if (delta.op === 'remove' || delta.op === 'update') {
      if (!current) {
        conflicts.push(delta.id)
        continue
      }
      if (delta.base) {
        if (intentPolicyKey(current) !== intentPolicyKey(delta.base)) conflicts.push(delta.id)
      } else if (basePolicyVersion !== currentPolicyVersion) {
        // 没有行级基线且整表版本已漂移：保守判冲突，不悄悄覆盖
        conflicts.push(delta.id)
      }
    }
  }
  return [...new Set(conflicts)]
}

/** 按行增量安全合并到当前策略表，保留未改动行 */
export function applyPolicyDeltas(
  currentIntents: IntentPolicy[],
  deltas: IntentPolicyDelta[]
): IntentPolicy[] {
  const next = currentIntents.map((item) => ({ ...item }))
  const indexOf = (id: string): number => next.findIndex((item) => item.id === id)
  for (const delta of deltas) {
    const idx = indexOf(delta.id)
    if (delta.op === 'remove') {
      if (idx >= 0) next.splice(idx, 1)
    } else if (delta.op === 'add' && delta.after) {
      if (idx >= 0) next[idx] = { ...delta.after }
      else next.push({ ...delta.after })
    } else if (delta.op === 'update' && delta.after) {
      if (idx >= 0) next[idx] = { ...delta.after }
      else next.push({ ...delta.after })
    }
  }
  return validatePolicies(next)
}

/** 判断一条学习案例是否具备可信的路由验证预期（排除探针/维护/未知来源、环境故障、换需求与未表态） */
export function isEligibleRoutingCase(item: IntentLearningCase): boolean {
  if (item.sampleSource !== 'business') return false
  if (item.expectedAction === 'unknown') return false
  if (item.deliveryOutcome === 'env_failure' || item.deliveryOutcome === 'scope_change') {
    return false
  }
  return Boolean(item.promptSummary.trim())
}

/** 检出改动了 model 或 effort 的策略行：现有离线裁判只评估动作/策略行/执行者，未评估模型与强度效果 */
export function unverifiedModelOrEffortIds(
  deltas: IntentPolicyDelta[],
  currentIntents: IntentPolicy[]
): string[] {
  const currentById = new Map<string, IntentPolicy>(currentIntents.map((item) => [item.id, item]))
  const changed: string[] = []
  for (const delta of deltas) {
    if (delta.op === 'add') {
      if (delta.after && (delta.after.model.trim() || delta.after.effort.trim())) {
        changed.push(delta.id)
      }
      continue
    }
    if (delta.op === 'update' && delta.after) {
      const ref = delta.base ?? currentById.get(delta.id)
      const baseModel = (ref?.model ?? '').trim()
      const baseEffort = (ref?.effort ?? '').trim()
      const nextModel = delta.after.model.trim()
      const nextEffort = delta.after.effort.trim()
      if (baseModel !== nextModel || baseEffort !== nextEffort) {
        changed.push(delta.id)
      }
    }
  }
  return [...new Set(changed)]
}

/** 确定性划分训练集与留出验证集：优先保留显式 split=holdout，其次按时间留出尾部约 30%（至少 2 条） */
export function partitionLearningCases(cases: IntentLearningCase[]): {
  training: IntentLearningCase[]
  holdout: IntentLearningCase[]
} {
  const eligible = cases.filter(isEligibleRoutingCase).sort((a, b) => a.at - b.at)
  if (eligible.length === 0) return { training: [], holdout: [] }
  const explicitHoldout = eligible.filter((item) => item.split === 'holdout')
  const explicitTrain = eligible.filter((item) => item.split === 'train')
  const unassigned = eligible.filter((item) => !item.split)

  const targetHoldout =
    eligible.length >= CANDIDATE_MIN_TOTAL_CASES
      ? Math.max(CANDIDATE_MIN_HOLDOUT_CASES, Math.ceil(eligible.length * HOLDOUT_RATIO))
      : Math.min(eligible.length, explicitHoldout.length)

  const holdout = [...explicitHoldout]
  const remaining = [...unassigned]

  // 如果留出集里还没有已确认不该派的反例，优先挑一条进入留出集以防过拟合
  if (holdout.length < targetHoldout && !holdout.some((item) => item.expectedAction === 'self')) {
    const idx = remaining.findLastIndex((item) => item.expectedAction === 'self')
    if (idx >= 0) holdout.push(remaining.splice(idx, 1)[0])
  }
  while (holdout.length < targetHoldout && remaining.length > 0) {
    const picked = remaining.pop()
    if (picked) holdout.push(picked)
  }

  const holdoutIds = new Set(holdout.map((item) => item.id))
  const training = [...explicitTrain, ...remaining].filter((item) => !holdoutIds.has(item.id))
  return {
    training: training.sort((a, b) => a.at - b.at),
    holdout: holdout.sort((a, b) => a.at - b.at)
  }
}

interface ExpandedEvalItem {
  caseId: string
  isHoldout: boolean
  isCounterExample: boolean
  sample: RouteJudgeSample
  expectedAction: IntentRecordedAction
  expectedAgent: IntentAgent | null
  expectedPolicyId: string | null
}

export interface FrozenSplitContext {
  trainingCaseIds?: string[]
  holdoutCaseIds?: string[]
  exposedEventIds?: string[]
}

function expandEvalCases(
  cases: IntentLearningCase[],
  frozen?: FrozenSplitContext
): { items: ExpandedEvalItem[]; hasTrustedExpectations: boolean } {
  const eligible = cases.filter(isEligibleRoutingCase)
  const hasTrustedExpectations = eligible.length > 0
  if (!eligible.length) return { items: [], hasTrustedExpectations: false }

  const hasFrozenContext = Boolean(
    frozen &&
    (frozen.trainingCaseIds !== undefined ||
      frozen.holdoutCaseIds !== undefined ||
      frozen.exposedEventIds !== undefined)
  )

  let holdoutSet: Set<string>
  if (hasFrozenContext) {
    // 严格以该轮冻结的训练/留出依据为准：任何交给提案作者的案例或事件绝不可被重划为该轮留出
    const trained = new Set(frozen?.trainingCaseIds ?? [])
    const exposedEvents = new Set(frozen?.exposedEventIds ?? [])
    if (frozen?.holdoutCaseIds !== undefined) {
      const frozenHoldout = new Set(frozen.holdoutCaseIds)
      holdoutSet = new Set(
        eligible
          .filter(
            (item) =>
              frozenHoldout.has(item.id) &&
              !trained.has(item.id) &&
              !(item.eventId && exposedEvents.has(item.eventId))
          )
          .map((item) => item.id)
      )
    } else {
      const unexposed = eligible.filter(
        (item) => !trained.has(item.id) && !(item.eventId && exposedEvents.has(item.eventId))
      )
      const partitioned = partitionLearningCases(unexposed)
      holdoutSet = new Set(partitioned.holdout.map((item) => item.id))
    }
  } else {
    const partitioned = partitionLearningCases(eligible)
    holdoutSet = new Set(partitioned.holdout.map((item) => item.id))
  }

  const items: ExpandedEvalItem[] = []
  for (const item of eligible) {
    const isHoldout = holdoutSet.has(item.id)
    items.push({
      caseId: item.id,
      isHoldout,
      isCounterExample: false,
      sample: {
        promptSummary: sanitizeText(item.promptSummary, 200),
        preContext: item.preContext,
        ...(item.preContextNote ? { preContextNote: sanitizeText(item.preContextNote, 120) } : {}),
        host: item.host,
        inOrca: item.inOrca
      },
      expectedAction: item.expectedAction,
      expectedAgent: item.expectedAgent ?? null,
      expectedPolicyId: item.expectedPolicyId ?? null
    })
    if (item.counterExample && item.counterExample.expectedAction !== 'unknown') {
      items.push({
        caseId: `${item.id}#counter`,
        isHoldout,
        isCounterExample: true,
        sample: {
          promptSummary: sanitizeText(item.counterExample.promptSummary, 200),
          preContext: item.counterExample.preContext,
          ...(item.counterExample.preContextNote
            ? { preContextNote: sanitizeText(item.counterExample.preContextNote, 120) }
            : {}),
          host: item.host,
          inOrca: item.inOrca
        },
        expectedAction: item.counterExample.expectedAction,
        expectedAgent: item.counterExample.expectedAgent ?? null,
        expectedPolicyId: null
      })
    }
  }
  return { items, hasTrustedExpectations }
}

function decisionMatchesExpectation(
  decision: IntentEvalDecisionSnapshot,
  expected: Pick<ExpandedEvalItem, 'expectedAction' | 'expectedAgent' | 'expectedPolicyId'>
): boolean {
  if (decision.action !== expected.expectedAction) return false
  if (
    expected.expectedAction === 'dispatch' &&
    expected.expectedAgent &&
    decision.agent &&
    decision.agent !== expected.expectedAgent
  ) {
    return false
  }
  if (
    expected.expectedPolicyId &&
    decision.policyId &&
    decision.policyId !== expected.expectedPolicyId
  ) {
    return false
  }
  return true
}

function classifyVerdict(
  item: ExpandedEvalItem,
  oldDecision: IntentEvalDecisionSnapshot,
  candidateDecision: IntentEvalDecisionSnapshot
): IntentEvalCaseVerdict {
  if (
    candidateDecision.action !== 'unknown' &&
    (item.expectedAction === 'self' || item.isCounterExample) &&
    !decisionMatchesExpectation(candidateDecision, item)
  ) {
    return 'counter_example_violated'
  }
  if (oldDecision.action === 'unknown' || candidateDecision.action === 'unknown') {
    return 'unknown'
  }
  const oldOk = decisionMatchesExpectation(oldDecision, item)
  const candOk = decisionMatchesExpectation(candidateDecision, item)
  if (!oldOk && candOk) return 'improved'
  if (oldOk && !candOk) {
    return item.isCounterExample ? 'counter_example_violated' : 'regressed'
  }
  return candOk ? 'unchanged_pass' : 'unchanged_fail'
}

/** 使用已配置的非 agy 识别模型端点构造离线路由裁判（仅按需评估候选，不用于逐条消息） */
export function createModelRouteJudge(options: {
  endpoint: IntentModelEndpoint
  apiKey: string | null
  timeoutMs: number
  maxTokens: number
}): RouteJudge | null {
  const { endpoint, apiKey, timeoutMs, maxTokens } = options
  if (isBannedModel({ id: endpoint.model, ownedBy: endpoint.label })) return null
  return {
    label: endpoint.label || endpoint.model,
    async judge(
      intents: IntentPolicy[],
      sample: RouteJudgeSample,
      signal?: AbortSignal
    ): Promise<IntentEvalDecisionSnapshot> {
      const table = renderDispatchTable(intents)
      const knownIds = intents.map((item) => item.id)
      const system = [
        '你是派发策略离线评估裁判。你只根据下面给出的策略表与固定派发规则，判断主代理收到该消息时应该采取的路由动作。',
        '不要执行任务，不要调用工具，只输出一行 JSON：',
        '{"action":"self|dispatch|follow_up|unknown","policyId":"<策略id或null>","agent":"<antigravity|codex|claude|cursor或null>","reason":"<20字内中文理由>"}',
        '',
        '固定规则：',
        '- 不在 Orca 里时不能派发，应选 self。',
        '- 若决策前上下文表明「仅在讨论」或「局部小改动」且不涉及必须桌面界面操作，应选 self。',
        '- 若决策前上下文表明「原 worker 刚交付」且用户在继续修改/返工，应选 follow_up。',
        '- 若策略表该行执行者与当前宿主相同且未指定不同模型，应选 self；否则满足条件选 dispatch 并给出该行 agent。',
        `- 可用策略 id：${knownIds.join(', ')}`,
        '',
        '策略表：',
        table
      ].join('\n')
      const contextLines = sample.preContext.map((tag) => PRE_CONTEXT_TEXT[tag] ?? tag)
      const user = [
        `当前宿主：${sample.host}`,
        `是否在 Orca 中：${sample.inOrca ? '是' : '否'}`,
        `决策前上下文：${contextLines.length ? contextLines.join('；') : '无特殊标记'}${sample.preContextNote ? `（${sample.preContextNote}）` : ''}`,
        `脱敏任务摘要：${sample.promptSummary}`
      ].join('\n')
      const { rawText } = await completeModelText({
        endpoint,
        apiKey,
        system,
        user,
        timeoutMs,
        maxTokens: Math.max(120, Math.min(maxTokens, 300)),
        signal
      })
      return parseJudgeReply(rawText, new Set(knownIds))
    }
  }
}

export function parseJudgeReply(raw: string, knownIds: Set<string>): IntentEvalDecisionSnapshot {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) {
    return { action: 'unknown', policyId: null, agent: null, reason: '裁判回复缺少 JSON' }
  }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>
    const action: IntentRecordedAction =
      typeof parsed.action === 'string' &&
      (INTENT_RECORDED_ACTIONS as readonly string[]).includes(parsed.action)
        ? (parsed.action as IntentRecordedAction)
        : 'unknown'
    const policyId =
      typeof parsed.policyId === 'string' && knownIds.has(parsed.policyId) ? parsed.policyId : null
    const agent =
      typeof parsed.agent === 'string' &&
      (INTENT_AGENTS as readonly string[]).includes(parsed.agent)
        ? (parsed.agent as IntentAgent)
        : null
    const reason = typeof parsed.reason === 'string' ? sanitizeText(parsed.reason, 60) : ''
    return { action, policyId, agent, reason }
  } catch {
    return { action: 'unknown', policyId: null, agent: null, reason: '裁判 JSON 解析失败' }
  }
}

export async function evaluateCandidateProposal(options: {
  currentIntents: IntentPolicy[]
  basePolicyVersion: string
  deltas: IntentPolicyDelta[]
  cases: IntentLearningCase[]
  trainingCaseIds?: string[]
  holdoutCaseIds?: string[]
  exposedEventIds?: string[]
  judge: RouteJudge | null
  signal?: AbortSignal
  now: number
}): Promise<IntentProposalEvaluation> {
  const {
    currentIntents,
    basePolicyVersion,
    deltas,
    cases,
    trainingCaseIds,
    holdoutCaseIds,
    exposedEventIds,
    judge,
    now
  } = options
  const currentPolicyVersion = policyVersionOf(currentIntents)
  const conflictIds = detectDeltaConflicts({
    deltas,
    currentIntents,
    basePolicyVersion,
    currentPolicyVersion
  })
  const frozen =
    trainingCaseIds !== undefined || holdoutCaseIds !== undefined || exposedEventIds !== undefined
      ? { trainingCaseIds, holdoutCaseIds, exposedEventIds }
      : undefined
  const { items, hasTrustedExpectations } = expandEvalCases(cases, frozen)
  const holdoutItems = items.filter((item) => item.isHoldout)
  const noDispatchItems = items.filter(
    (item) => item.expectedAction === 'self' || item.isCounterExample
  )
  const unverifiedModelEffort = unverifiedModelOrEffortIds(deltas, currentIntents)

  const blockedReasons: IntentProposalBlockReason[] = []
  if (conflictIds.length > 0) blockedReasons.push('rule_conflict')
  if (unverifiedModelEffort.length > 0) blockedReasons.push('unverified_model_or_effort_change')
  if (!hasTrustedExpectations) blockedReasons.push('no_trusted_expectations')
  if (items.length < CANDIDATE_MIN_TOTAL_CASES) blockedReasons.push('insufficient_cases')
  if (holdoutItems.length < CANDIDATE_MIN_HOLDOUT_CASES) blockedReasons.push('insufficient_holdout')
  if (noDispatchItems.length < CANDIDATE_MIN_NO_DISPATCH_CASES) {
    blockedReasons.push('missing_no_dispatch_protection')
  }

  if (!judge) {
    blockedReasons.unshift('no_judge_model')
    return {
      evaluatedAt: now,
      status: 'unevaluated',
      judgeLabel: null,
      basePolicyVersion,
      currentPolicyVersion,
      conflictIds,
      totalCases: items.length,
      holdoutCases: holdoutItems.length,
      noDispatchCases: noDispatchItems.length,
      improved: 0,
      regressed: 0,
      counterExampleViolations: 0,
      unchangedPass: 0,
      unchangedFail: 0,
      unknown: items.length,
      holdoutImproved: 0,
      holdoutRegressed: 0,
      blockedReasons: [...new Set(blockedReasons)],
      cases: []
    }
  }

  // 即使有冲突或案例不足，只要存在可评估案例且有可用裁判，仍做对比给用户看清分歧（但不放行）
  let candidateIntents: IntentPolicy[]
  try {
    candidateIntents = applyPolicyDeltas(currentIntents, deltas)
  } catch {
    blockedReasons.push('rule_conflict')
    return {
      evaluatedAt: now,
      status: 'blocked',
      judgeLabel: judge.label,
      basePolicyVersion,
      currentPolicyVersion,
      conflictIds,
      totalCases: items.length,
      holdoutCases: holdoutItems.length,
      noDispatchCases: noDispatchItems.length,
      improved: 0,
      regressed: 0,
      counterExampleViolations: 0,
      unchangedPass: 0,
      unchangedFail: 0,
      unknown: items.length,
      holdoutImproved: 0,
      holdoutRegressed: 0,
      blockedReasons: [...new Set(blockedReasons)],
      cases: []
    }
  }

  const evalCases: IntentProposalEvalCase[] = []
  let improved = 0
  let regressed = 0
  let counterExampleViolations = 0
  let unchangedPass = 0
  let unchangedFail = 0
  let unknown = 0
  let holdoutImproved = 0
  let holdoutRegressed = 0
  let holdoutUnknown = 0
  let holdoutEvaluated = 0
  let protectedUnknown = 0
  let protectedEvaluated = 0
  let judgeFailures = 0

  const deadline = AbortSignal.timeout(CANDIDATE_EVAL_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline
  for (const item of items) {
    if (signal.aborted) break
    let oldDecision: IntentEvalDecisionSnapshot
    let candidateDecision: IntentEvalDecisionSnapshot
    try {
      oldDecision = await judge.judge(currentIntents, item.sample, signal)
      signal.throwIfAborted()
      candidateDecision = await judge.judge(candidateIntents, item.sample, signal)
      signal.throwIfAborted()
    } catch {
      if (signal.aborted) break
      judgeFailures++
      oldDecision = { action: 'unknown', policyId: null, agent: null, reason: '裁判调用失败' }
      candidateDecision = { action: 'unknown', policyId: null, agent: null, reason: '裁判调用失败' }
    }
    const isProtected = item.expectedAction === 'self' || item.isCounterExample
    const verdict = classifyVerdict(item, oldDecision, candidateDecision)
    if (verdict === 'improved') {
      improved++
      if (item.isHoldout) {
        holdoutImproved++
        holdoutEvaluated++
      }
      if (isProtected) protectedEvaluated++
    } else if (verdict === 'regressed') {
      regressed++
      if (item.isHoldout) {
        holdoutRegressed++
        holdoutEvaluated++
      }
      if (isProtected) protectedEvaluated++
    } else if (verdict === 'counter_example_violated') {
      counterExampleViolations++
      regressed++
      if (item.isHoldout) {
        holdoutRegressed++
        holdoutEvaluated++
      }
      if (isProtected) protectedEvaluated++
    } else if (verdict === 'unchanged_pass') {
      unchangedPass++
      if (item.isHoldout) holdoutEvaluated++
      if (isProtected) protectedEvaluated++
    } else if (verdict === 'unchanged_fail') {
      unchangedFail++
      if (item.isHoldout) holdoutEvaluated++
      if (isProtected) protectedEvaluated++
    } else {
      unknown++
      if (item.isHoldout) holdoutUnknown++
      if (isProtected) protectedUnknown++
    }
    evalCases.push({
      caseId: item.caseId,
      promptSummary: item.sample.promptSummary,
      preContext: item.sample.preContext,
      isHoldout: item.isHoldout,
      isCounterExample: item.isCounterExample,
      expectedAction: item.expectedAction,
      expectedAgent: item.expectedAgent,
      expectedPolicyId: item.expectedPolicyId,
      oldDecision,
      candidateDecision,
      verdict
    })
  }

  if (signal.aborted) {
    unknown += items.length - evalCases.length
    blockedReasons.push('evaluation_interrupted')
  }
  if (judgeFailures > 0 && judgeFailures === items.length && items.length > 0) {
    blockedReasons.unshift('judge_failed')
    return {
      evaluatedAt: now,
      status: 'unevaluated',
      judgeLabel: judge.label,
      basePolicyVersion,
      currentPolicyVersion,
      conflictIds,
      totalCases: items.length,
      holdoutCases: holdoutItems.length,
      noDispatchCases: noDispatchItems.length,
      improved,
      regressed,
      counterExampleViolations,
      unchangedPass,
      unchangedFail,
      unknown,
      holdoutImproved,
      holdoutRegressed,
      blockedReasons: [...new Set(blockedReasons)],
      cases: evalCases
    }
  }

  if (judgeFailures > 0) blockedReasons.push('judge_failed')
  if (protectedUnknown > 0 || holdoutUnknown > 0) {
    blockedReasons.push('unscored_holdout_or_counter')
  }
  if (holdoutEvaluated < CANDIDATE_MIN_HOLDOUT_CASES) {
    blockedReasons.push('insufficient_holdout')
  }
  if (protectedEvaluated < CANDIDATE_MIN_NO_DISPATCH_CASES) {
    blockedReasons.push('missing_no_dispatch_protection')
  }
  if (counterExampleViolations > 0) blockedReasons.push('counter_example_regression')
  if (regressed > 0) blockedReasons.push('regression')
  if (improved === 0) blockedReasons.push('no_improvement')
  else if (holdoutImproved === 0) blockedReasons.push('no_holdout_improvement')

  const uniqueBlocked = [...new Set(blockedReasons)]
  return {
    evaluatedAt: now,
    status: uniqueBlocked.length === 0 ? 'passed' : 'blocked',
    judgeLabel: judge.label,
    basePolicyVersion,
    currentPolicyVersion,
    conflictIds,
    totalCases: items.length,
    holdoutCases: holdoutItems.length,
    noDispatchCases: noDispatchItems.length,
    improved,
    regressed,
    counterExampleViolations,
    unchangedPass,
    unchangedFail,
    unknown,
    holdoutImproved,
    holdoutRegressed,
    blockedReasons: uniqueBlocked,
    cases: evalCases
  }
}
