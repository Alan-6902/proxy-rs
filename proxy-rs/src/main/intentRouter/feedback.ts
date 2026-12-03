import {
  INTENT_AGENTS,
  INTENT_CHOICES,
  INTENT_EXAMPLE_SHOTS,
  type IntentAgent,
  type IntentChoice,
  type IntentExample,
  type IntentFeedbackEvent,
  type IntentRouteEvent
} from '../../shared/intentRouter'
import type { ExplicitChoice, LearnedPreference } from './advice'
import { similarity } from './events'

/** 「重来」「还是不对」这类说法：上一条建议的结果不让人满意 */
const RETRY_PATTERN =
  /重来|重新(?:做|来|派|跑|弄)|再(?:做|来|派|试)一(?:次|遍)|还是不对|还是不行|没(?:修)?好|不对啊|不是这样|再试试/
/** 重发的相似度门槛：和上一条消息高度相似才算重发 */
export const RETRY_SIMILARITY = 0.6
/** 学习偏好的相似度门槛：把过去的选择套用到新消息 */
export const LEARN_SIMILARITY = 0.45
/** 至少这么多次一致的选择才按偏好直接决定 */
export const LEARN_MIN_VOTES = 2
/** 示例记忆最低相似度：太不像的示例只会干扰识别 */
const EXAMPLE_SIMILARITY = 0.15

export function choiceOfExplicit(choice: ExplicitChoice): IntentChoice {
  return choice.decision === 'self' ? 'self' : choice.agent
}

/** 上一条建议给出的执行者 */
export function adviceChoice(event: IntentRouteEvent): IntentChoice | null {
  if (event.decision === 'self') return 'self'
  if (event.decision === 'dispatch' && event.agent) return event.agent
  return null
}

export interface FollowUpSignal {
  kind: 'correction' | 'retry'
  choice?: IntentChoice
  note: string
}

/**
 * 新消息对同一会话上一条建议的反馈：
 * 点名了和建议不同的执行方式算纠正；说了「重来」或重发相似消息算重试。
 */
export function followUpSignal(
  previous: IntentRouteEvent,
  prompt: string,
  explicit: ExplicitChoice | null
): FollowUpSignal | null {
  if (explicit) {
    const choice = choiceOfExplicit(explicit)
    if (choice !== adviceChoice(previous))
      return {
        kind: 'correction',
        choice,
        note: `建议 ${adviceChoice(previous) ?? previous.decision}，用户改为 ${choice}`
      }
    return null
  }
  if (RETRY_PATTERN.test(prompt)) return { kind: 'retry', note: '用户要求重来' }
  const score = similarity(previous.prompt, prompt)
  if (score >= RETRY_SIMILARITY)
    return { kind: 'retry', note: `重发相似消息（相似度 ${score.toFixed(2)}）` }
  return null
}

/** 用户真正选的执行者：先问的回答、事后的纠正，后者优先 */
export function userChoiceOf(
  feedback: IntentFeedbackEvent[]
): { choice: IntentChoice; model?: string } | null {
  for (let i = feedback.length - 1; i >= 0; i--) {
    const item = feedback[i]
    if ((item.kind === 'correction' || item.kind === 'answer') && item.choice)
      return { choice: item.choice, ...(item.model ? { model: item.model } : {}) }
  }
  return null
}

/**
 * 按过去在相似消息上的选择决定：同一意图、相似度够高的事件里，
 * 用户的选择至少 LEARN_MIN_VOTES 次且全部一致才采用。
 */
export function learnedChoice(
  history: IntentRouteEvent[],
  feedbackOf: (id: string) => IntentFeedbackEvent[],
  intent: string,
  prompt: string
): LearnedPreference | null {
  const votes = new Map<IntentChoice, { count: number; models: string[] }>()
  for (const event of history) {
    if (event.intent !== intent) continue
    const picked = userChoiceOf(feedbackOf(event.id))
    if (!picked) continue
    if (similarity(event.prompt, prompt) < LEARN_SIMILARITY) continue
    const entry = votes.get(picked.choice) ?? { count: 0, models: [] }
    entry.count++
    if (picked.model) entry.models.push(picked.model)
    votes.set(picked.choice, entry)
  }
  if (votes.size !== 1) return null
  const [[choice, entry]] = [...votes.entries()]
  if (entry.count < LEARN_MIN_VOTES) return null
  return { choice, model: entry.models.at(-1) ?? '', votes: entry.count }
}

/** 取最相似的几条示例；完全相同的提示词也保留（那正是用户确认过的答案） */
export function pickExamples(
  examples: IntentExample[],
  prompt: string,
  known: Set<string>
): IntentExample[] {
  return examples
    .filter((item) => known.has(item.intent))
    .map((item) => ({ item, score: similarity(item.prompt, prompt) }))
    .filter((entry) => entry.score >= EXAMPLE_SIMILARITY)
    .sort((a, b) => b.score - a.score)
    .slice(0, INTENT_EXAMPLE_SHOTS)
    .map((entry) => entry.item)
}

const CHOICE_ALIASES: Array<[RegExp, IntentChoice]> = [
  [/自己|self|myself/i, 'self'],
  [/agy|antigravity|gemini/i, 'antigravity'],
  [/codex|gpt/i, 'codex'],
  [/claude/i, 'claude'],
  [/cursor/i, 'cursor']
]

/** 把询问卡片的选项文字或命令参数解析成执行者 */
export function parseChoice(value: string): IntentChoice | null {
  const trimmed = value.trim()
  if ((INTENT_CHOICES as readonly string[]).includes(trimmed)) return trimmed as IntentChoice
  for (const [pattern, choice] of CHOICE_ALIASES) if (pattern.test(trimmed)) return choice
  return null
}

export function isAgent(value: string): value is IntentAgent {
  return (INTENT_AGENTS as readonly string[]).includes(value)
}
