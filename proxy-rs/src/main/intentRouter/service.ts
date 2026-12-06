import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  HOST_AGENT,
  INTENT_AGENTS,
  INTENT_CHOICES,
  INTENT_EFFORTS,
  INTENT_EVOLVE_INTERVAL_MS,
  INTENT_FOLLOWUP_WINDOW_MS,
  INTENT_HOSTS,
  INTENT_OTHER,
  INTENT_EVENT_PROMPT_CHARS,
  INTENT_EVENT_RETENTION_DAYS,
  INTENT_ROUTER_BENCH_MAX_REPEAT,
  INTENT_ROUTER_BODY_LIMIT,
  INTENT_ROUTER_CASE_PATH,
  INTENT_ROUTER_DECISION_PATH,
  INTENT_ROUTER_ENDPOINT_FILE,
  INTENT_ROUTER_FEEDBACK_PATH,
  INTENT_ROUTER_HEALTH_PATH,
  INTENT_ROUTER_HOOK_FILE,
  INTENT_ROUTER_PROPOSAL_PATH,
  INTENT_ROUTER_RECENT_LIMIT,
  INTENT_ROUTER_ROUTE_PATH,
  INTENT_ROUTER_TOKEN_FILE,
  INTENT_ROUTER_TOKEN_HEADER,
  INTENT_ROUTE_CONTEXT_CHARS,
  INTENT_DELIVERY_OUTCOMES,
  INTENT_PRE_CONTEXT_TAGS,
  INTENT_RECORDED_ACTIONS,
  INTENT_SAMPLE_SOURCES,
  intentPolicyKey,
  isEvolveRunActive,
  type IntentAdvice,
  type IntentAgent,
  type IntentBenchProgress,
  type IntentBenchResult,
  type IntentChoice,
  type IntentDeliveryOutcome,
  type IntentDispatchDeliveryMode,
  type IntentDispatchRulesStatus,
  type IntentDiscoveredSource,
  type IntentEvolveRun,
  type IntentEvolveSnapshot,
  type IntentEvolveTrigger,
  type IntentEvolveWorkerInput,
  type IntentExample,
  type IntentFeedbackEvent,
  type IntentHost,
  type IntentLearningCase,
  type IntentLearningCaseInput,
  type IntentLearningCounterExample,
  type IntentLedgerEntry,
  type IntentMatchBy,
  type IntentModelEndpoint,
  type IntentModelEndpointInput,
  type IntentPolicy,
  type IntentPolicyDelta,
  type IntentPreContextTag,
  type IntentProposal,
  type IntentProposalBlockReason,
  type IntentRecordedAction,
  type IntentRouteEvent,
  type IntentRouteRequest,
  type IntentRouteResponse,
  type IntentRouterConfig,
  type IntentRouterConfigInput,
  type IntentRouterSnapshot,
  type IntentSampleSource,
  type IntentStats,
  type IntentTestResult,
  type IntentUnlinkedGapReason,
  type IntentUnlinkedTask,
  type IntentAgentCatalog
} from '../../shared/intentRouter'
import {
  decideFromClassification,
  decideFromExplicit,
  explicitChoice,
  skipReason,
  type DecideContext
} from './advice'
import { AgentModelCatalog } from './agentModels'
import { runBenchmark } from './benchmark'
import {
  classifyIntent,
  IntentClassifyError,
  listModels,
  resolveApiKey,
  type ClassifyOutcome
} from './classifier'
import {
  IntentConfigError,
  loadIntentConfig,
  mergeIntentConfig,
  saveIntentConfig,
  toConfigView,
  validatePolicies
} from './config'
import { discoverSources } from './discovery'
import { IntentEventStore } from './events'
import {
  buildDispatchEvidence,
  buildDispatchOverview,
  buildDispatchSpec,
  dispatchSummary,
  dispatchWindow,
  isReviewable,
  reconcileOrcaTasks,
  reviewMessages
} from './dispatchReview'
import {
  appendEvolveLog,
  buildEvolveSpec,
  computeEffects,
  computeSuggestions,
  INTENT_EVOLVE_LOG_FILE,
  loadEvolveState,
  rollbackIntents,
  saveEvolveState,
  type IntentEvolveLogEvent,
  type IntentEvolveState
} from './evolve'
import { followUpSignal, learnedChoice, parseChoice, pickExamples } from './feedback'
import { syncDispatchRules, type RunSync } from './dispatchRules'
import { buildHandoverTemplates } from './handover'
import { JEV_DIR, JevProcess, jevOptions, jevState, jevTop, type JevClient } from './jev'
import { dispatchStatusFromTask, OrcaCli, type OrcaClient } from './orca'
import {
  applyPolicyDeltas,
  createModelRouteJudge,
  detectDeltaConflicts,
  diffPolicyDeltas,
  evaluateCandidateProposal,
  partitionLearningCases,
  type RouteJudge
} from './proposalEval'
import {
  classifySampleSource,
  policyVersionOf,
  sanitizeCwdTag,
  sanitizeMultiline,
  sanitizeText
} from './sanitize'
import { computeStats, toRecentItem } from './stats'

/** hook 在识别超时之外多等这么久，留给网络与进程开销 */
export const HOOK_TIMEOUT_SLACK_MS = 1_500
const TOKEN_BYTES = 32
const EVENT_ID_BYTES = 5
const DAY_MS = 86_400_000
/** 多久同步一次 Orca 上的派发任务 */
const ORCA_SYNC_MS = 3 * 60_000
/** 启动后等一会儿再做第一次同步，避开 App 启动高峰 */
const ORCA_FIRST_SYNC_MS = 15_000
/** 只追踪这么多天内的派发 */
const ORCA_TRACK_DAYS = 7
/** 主代理自主派发：这么久以内有新消息才去 Orca 拉任务，机器闲着时不空转 */
const ORCA_ACTIVE_MS = DAY_MS
/** 进化 worker 的证据条数上限 */
const EVOLVE_EVIDENCE_LIMIT = 60
/** 多久检查一次自进化定时复盘是否到期 */
const EVOLVE_CHECK_MS = 10 * 60_000
/** 进行中的进化 run 未超过此时长时，跳过本轮定时复盘 */
const EVOLVE_ACTIVE_RUN_MAX_MS = DAY_MS
const PROPOSAL_SUMMARY_CHARS = 300
const JEV_LABEL = 'JEV-9B（本机）'
const SESSION_CHARS = 200

export class IntentRouterError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export interface IntentRouterServiceOptions {
  /** 配置文件目录（App 的 userData） */
  configDir: string
  /** hook 脚本、令牌、端口文件所在目录 */
  homeDir: string
  kiroConfigPath: () => string
  /** Magpie 网关写地址的 gateway.json */
  magpieGatewayPath: string
  /** 自动发现时每个来源的超时；测试可调小 */
  discoverTimeoutMs?: number
  /** App 内置的 hook 脚本；开发期或测试可为 null */
  hookSource: string | null
  /** Orca CLI；测试可换成假的，null 表示不用 Orca */
  orca?: OrcaClient | null
  /** 执行者模型清单；测试可换成假的 */
  agentModels?: AgentModelCatalog
  /** App 内置的 JEV 服务脚本；开发期或测试可为 null */
  jevServerScript?: string | null
  /** 本机 JEV 预判；测试可换成假的 */
  jev?: JevClient
  /** 全局规则里放派发表的文件（@AI/rules/auto-subagents.md）；null 或不传表示不同步 */
  dispatchRulesFile?: string | null
  /** 跑规则仓库 sync.sh；测试可换成假的 */
  runRulesSync?: RunSync
  /** 离线候选验证裁判；不传时优先使用已配置的非 agy 识别模型，null 表示显式无裁判 */
  routeJudge?: RouteJudge | null
  now?: () => number
  log?: (message: string) => void
}

function writePrivate(file: string, content: string, mode = 0o600): void {
  const temp = `${file}.tmp`
  writeFileSync(temp, content, { mode })
  chmodSync(temp, mode)
  renameSync(temp, file)
}

function newId(): string {
  return randomBytes(EVENT_ID_BYTES).toString('hex')
}

export interface IntentFeedbackRequest {
  id: string
  kind: 'answer' | 'dispatched'
  source: 'hook' | 'command'
  choice?: IntentChoice
  model?: string
  dispatchId?: string
  taskId?: string
  followUpOf?: string
  agent?: IntentAgent
  policyId?: string
}

export interface IntentDecisionRequest {
  id?: string
  session?: string
  host?: IntentHost
  cwd?: string
  terminal?: string
  pane?: string
  source: 'hook' | 'command'
  intendedAction: IntentRecordedAction
  dispatched?: boolean
  agent?: IntentAgent
  model?: string
  effort?: string
  taskId?: string
  dispatchId?: string
  followUpOf?: string
  delivery?: IntentDispatchDeliveryMode
  policyVersion?: string
  policyId?: string
  title?: string
  reason?: string
  launchError?: string
  at?: number
}

export interface IntentDecisionResult {
  ok: true
  eventId: string | null
  attribution: 'resolved' | 'observable_unattributed'
  matchedBy: IntentMatchBy
  gapReason?: IntentUnlinkedGapReason
  deduplicated: boolean
}

export interface IntentProposalRequest {
  tag: string | null
  summary: string
  basePolicyVersion?: string | null
  intents?: unknown
  deltas?: unknown
}

export class IntentRouterService {
  private config: IntentRouterConfig
  private loadError: string | null = null
  private server: Server | null = null
  private listeningPort: number | null = null
  private serverError: string | null = null
  private token = ''
  private benchmarking = false
  private readonly events: IntentEventStore
  private evolveState: IntentEvolveState
  private readonly orca: OrcaClient | null
  private readonly agentCatalog: AgentModelCatalog
  private readonly jev: JevClient
  private readonly now: () => number
  private syncTimer: NodeJS.Timeout | null = null
  private firstSync: NodeJS.Timeout | null = null
  private syncing = false
  private evolveTimer: NodeJS.Timeout | null = null
  private checkingScheduledEvolve = false
  private lastScheduledFailAt: number | null = null
  /** 上一次定时复盘跳过的原因：同一原因只记一次日志，免得每 10 分钟刷一行 */
  private lastScheduledSkip: string | null = null
  private dispatchRules: IntentDispatchRulesStatus
  /** 规则同步串行执行，避免两次保存同时改同一个文件 */
  private rulesSync: Promise<void> = Promise.resolve()
  /** 每次复盘启动时的策略表基线快照，用于提交提案时提取按行增量与检测行级冲突 */
  private runBaseIntents = new Map<string, IntentPolicy[]>()

  constructor(private readonly options: IntentRouterServiceOptions) {
    this.now = options.now ?? Date.now
    try {
      this.config = loadIntentConfig(options.configDir)
    } catch (error) {
      this.loadError = `配置文件无法读取，暂用默认值：${(error as Error).message}`
      this.config = loadIntentConfig(join(options.configDir, '__missing__'))
    }
    mkdirSync(options.configDir, { recursive: true })
    this.events = new IntentEventStore(options.configDir, this.now)
    try {
      this.evolveState = loadEvolveState(options.configDir)
    } catch (error) {
      this.log(`进化记录无法读取，从空记录开始：${(error as Error).message}`)
      this.evolveState = { proposals: [], ledger: [], runs: [], cases: [], unlinked: [] }
    }
    this.orca = options.orca === undefined ? new OrcaCli() : options.orca
    this.agentCatalog = options.agentModels ?? new AgentModelCatalog()
    this.jev =
      options.jev ??
      new JevProcess({
        serverScript: options.jevServerScript ?? null,
        homeDir: join(options.homeDir, JEV_DIR),
        log: options.log
      })
    this.dispatchRules = {
      file: options.dispatchRulesFile ?? null,
      state: options.dispatchRulesFile ? 'pending' : 'off',
      at: null,
      message: null
    }
  }

  private log(message: string): void {
    this.options.log?.(`[IntentRouter] ${message}`)
  }

  get hookPath(): string {
    return join(this.options.homeDir, INTENT_ROUTER_HOOK_FILE)
  }

  async start(): Promise<void> {
    mkdirSync(this.options.homeDir, { recursive: true, mode: 0o700 })
    this.ensureToken()
    this.installHook()
    this.writeEndpoint()
    await this.applyServerState()
    await this.applyJevState()
    this.syncDispatchRules(true)
    if (this.orca?.available()) {
      this.firstSync = setTimeout(() => void this.syncOrca(), ORCA_FIRST_SYNC_MS)
      this.syncTimer = setInterval(() => void this.syncOrca(), ORCA_SYNC_MS)
      this.firstSync.unref?.()
      this.syncTimer.unref?.()
    }
    this.evolveTimer = setInterval(() => void this.checkScheduledEvolve(), EVOLVE_CHECK_MS)
    this.evolveTimer.unref?.()
  }

  async stop(): Promise<void> {
    if (this.firstSync) clearTimeout(this.firstSync)
    if (this.syncTimer) clearInterval(this.syncTimer)
    if (this.evolveTimer) clearInterval(this.evolveTimer)
    this.firstSync = null
    this.syncTimer = null
    this.evolveTimer = null
    await this.closeServer()
    await this.jev.stop()
  }

  snapshot(): IntentRouterSnapshot {
    return {
      config: toConfigView(this.config),
      status: {
        listening: this.listeningPort !== null,
        port: this.config.port,
        error: this.serverError ?? this.loadError,
        hookPath: this.hookPath,
        hookInstalled: existsSync(this.hookPath),
        homeDir: this.options.homeDir,
        jev: this.jev.status(),
        dispatchRules: this.dispatchRules
      },
      recent: this.events
        .latest(INTENT_ROUTER_RECENT_LIMIT)
        .map((event) => toRecentItem(event, this.events.feedbackOf(event.id)))
    }
  }

  async save(input: IntentRouterConfigInput): Promise<IntentRouterSnapshot> {
    this.commit(input)
    if (
      input.evolveSchedule !== undefined ||
      input.evolveWorktree !== undefined ||
      input.evolveAgent !== undefined ||
      input.evolveModel !== undefined ||
      input.evolveEffort !== undefined
    ) {
      this.lastScheduledFailAt = null
    }
    this.writeEndpoint()
    await this.applyServerState()
    await this.applyJevState()
    return this.snapshot()
  }

  /** 校验并落盘一次配置改动 */
  private commit(input: IntentRouterConfigInput): void {
    let next: IntentRouterConfig
    try {
      next = mergeIntentConfig(this.config, input)
    } catch (error) {
      if (error instanceof IntentConfigError) throw new IntentRouterError(error.message)
      throw error
    }
    saveIntentConfig(this.options.configDir, next)
    const intentsChanged = JSON.stringify(this.config.intents) !== JSON.stringify(next.intents)
    this.config = next
    this.loadError = null
    if (intentsChanged) this.syncDispatchRules(false)
  }

  /** 策略表 → 全局规则派发表；上次失败时这次强制重跑 sync.sh */
  private syncDispatchRules(force: boolean): void {
    const file = this.options.dispatchRulesFile
    if (!file) return
    this.rulesSync = this.rulesSync.then(async () => {
      const retry = force || this.dispatchRules.state === 'failed'
      let status: IntentDispatchRulesStatus
      try {
        status = await syncDispatchRules(
          file,
          this.config.intents,
          this.now(),
          retry,
          this.options.runRulesSync
        )
      } catch (error) {
        // 读写规则文件出错（权限、磁盘）也要记成失败，不能让队列卡在一个被拒绝的 Promise 上
        status = { file, state: 'failed', at: this.now(), message: (error as Error).message }
      }
      if (status.state !== 'synced') this.log(`派发规则同步失败：${status.message}`)
      this.dispatchRules = status
    })
  }

  /** 等当前排队的规则同步做完；测试用 */
  async waitDispatchRules(): Promise<IntentDispatchRulesStatus> {
    await this.rulesSync
    return this.dispatchRules
  }

  private endpointById(modelId: string): IntentModelEndpoint {
    const endpoint = this.config.models.find((item) => item.id === modelId)
    if (!endpoint) throw new IntentRouterError('模型不存在')
    return endpoint
  }

  private label(endpoint: IntentModelEndpoint): string {
    return endpoint.label || endpoint.model
  }

  private async classify(
    endpoint: IntentModelEndpoint,
    prompt: string,
    useExamples = true,
    signal?: AbortSignal
  ): Promise<ClassifyOutcome> {
    const known = new Set([...this.config.intents.map((item) => item.id), INTENT_OTHER])
    return classifyIntent({
      endpoint,
      apiKey: resolveApiKey(endpoint, this.options.kiroConfigPath()),
      intents: this.config.intents,
      prompt,
      timeoutMs: this.config.timeoutMs,
      maxTokens: this.config.maxTokens,
      examples: useExamples ? pickExamples(this.config.examples, prompt, known) : [],
      signal
    })
  }

  /**
   * 本机 JEV 预判：判成「其他」或宿主自己做的意图、概率够高时给出结论，否则 null。
   * 要派发的意图仍交给识别模型：派错代价大，还要它给的规模判断。
   */
  private localGuess(request: IntentRouteRequest): Promise<ClassifyOutcome | null> | null {
    if (!this.config.jevEnabled || !this.jev.ready) return null
    const options = jevOptions(this.config.intents)
    if (!options) return null
    const started = performance.now()
    return this.jev.choose(jevState(request.prompt, request.context), options.texts).then(
      ({ probs }) => {
        const { intent, probability } = jevTop(options.ids, probs)
        const policy = this.config.intents.find((item) => item.id === intent)
        const host = HOST_AGENT[request.host]
        const usable =
          intent === INTENT_OTHER ||
          (policy !== undefined && host !== null && policy.agent === host)
        if (!usable || probability < this.config.jevAcceptAbove) return null
        return {
          classification: {
            intent,
            confidence: probability,
            scale: null,
            reason: `本机 JEV 预判为${policy?.label ?? '其他'}（概率 ${probability.toFixed(2)}）`
          },
          latencyMs: Math.round(performance.now() - started),
          rawText: JSON.stringify(probs.map((value) => Number(value.toFixed(3))))
        }
      },
      (error: Error) => {
        this.log(`本机 JEV 预判失败：${error.message}`)
        return null
      }
    )
  }

  /** JEV 与识别模型并行：JEV 先给出可用结论就取消识别模型；否则用识别模型的结果 */
  private async firstUsable(
    local: Promise<ClassifyOutcome | null> | null,
    endpoint: IntentModelEndpoint,
    prompt: string
  ): Promise<{ outcome: ClassifyOutcome; label: string }> {
    const controller = new AbortController()
    const remote = this.classify(endpoint, prompt, true, controller.signal).then(
      (outcome) => ({ source: 'remote' as const, ok: true as const, outcome }),
      (error: unknown) => ({ source: 'remote' as const, ok: false as const, error })
    )
    const waiting = new Promise<never>(() => undefined)
    const localWin = local
      ? local.then((outcome) => (outcome ? { source: 'local' as const, outcome } : waiting))
      : waiting
    const first = await Promise.race([localWin, remote])
    if (first.source === 'local') {
      controller.abort()
      return { outcome: first.outcome, label: JEV_LABEL }
    }
    if (first.ok) return { outcome: first.outcome, label: this.label(endpoint) }
    const fallback = local ? await local : null
    if (fallback) return { outcome: fallback, label: JEV_LABEL }
    throw first.error
  }

  private history(): IntentRouteEvent[] {
    return this.events.routesSince(this.now() - INTENT_EVENT_RETENTION_DAYS * DAY_MS)
  }

  async route(request: IntentRouteRequest): Promise<IntentRouteResponse> {
    const id = newId()
    const at = this.now()
    const policyVersion = policyVersionOf(this.config.intents)
    const sessionReliable = Boolean(request.session && request.session.trim())
    const session = (request.session || `${request.host}:${request.cwd ?? ''}`).slice(
      0,
      SESSION_CHARS
    )
    const record = (response: IntentRouteResponse): IntentRouteResponse => {
      const enriched: IntentRouteResponse = { ...response, eventId: id, policyVersion }
      this.remember({
        id,
        at,
        session,
        sessionReliable,
        policyVersion,
        request,
        response: enriched
      })
      if (sessionReliable && (!enriched.skip || enriched.skip === 'recordOnly')) {
        this.claimEarlySessionReceipts(id, session, at)
      }
      return enriched
    }
    if (!this.config.enabled) return record({ skip: 'disabled', advice: null })
    const skip = skipReason(request.prompt, this.config.minPromptChars)
    // 逐条识别关着：只把用户消息记下来，派发由主代理按全局规则自己判断。
    // 短消息也照记，叫停和点名往往只有几个字
    if (!this.config.classifyEnabled && (!skip || skip === 'tooShort'))
      return record({ skip: 'recordOnly', advice: null })
    if (skip) return record({ skip, advice: null })
    const explicit = explicitChoice(request.prompt)
    this.collectFollowUp(session, at, request.prompt, explicit)
    const context: DecideContext = {
      host: request.host,
      inOrca: request.inOrca,
      latencyMs: null,
      modelLabel: null,
      id,
      hookPath: this.hookPath
    }
    if (explicit)
      return record({ skip: null, advice: decideFromExplicit(this.config, explicit, context) })
    const endpoint = this.config.models.find((item) => item.id === this.config.activeModelId)
    const local = this.localGuess(request)
    if (!endpoint && !local) return record({ skip: 'noModel', advice: null })
    try {
      const chosen = endpoint
        ? await this.firstUsable(local, endpoint, request.prompt)
        : await local?.then((outcome) => (outcome ? { outcome, label: JEV_LABEL } : null))
      if (!chosen) return record({ skip: 'noModel', advice: null })
      const { outcome, label } = chosen
      const learned = learnedChoice(
        this.history(),
        (eventId) => this.events.feedbackOf(eventId),
        outcome.classification.intent,
        request.prompt
      )
      const advice = decideFromClassification(
        this.config,
        outcome.classification,
        { ...context, latencyMs: outcome.latencyMs, modelLabel: label },
        learned
      )
      return record({ skip: null, advice })
    } catch (error) {
      return record({ skip: 'classifyFailed', advice: null, error: (error as Error).message })
    }
  }

  /** 新消息对同一会话上一条建议的反馈：点名纠正、要求重来、重发相似消息 */
  private collectFollowUp(
    session: string,
    at: number,
    prompt: string,
    explicit: ReturnType<typeof explicitChoice>
  ): void {
    const previous = this.events.previousInSession(session, at, INTENT_FOLLOWUP_WINDOW_MS)
    if (!previous) return
    const signal = followUpSignal(previous, prompt, explicit)
    if (!signal) return
    this.events.addFeedback({
      type: 'feedback',
      id: previous.id,
      at,
      kind: signal.kind,
      source: 'message',
      note: signal.note,
      ...(signal.choice ? { choice: signal.choice } : {})
    })
  }

  private remember(entry: {
    id: string
    at: number
    session: string
    sessionReliable: boolean
    policyVersion: string
    request: IntentRouteRequest
    response: IntentRouteResponse
  }): void {
    const { id, at, session, sessionReliable, policyVersion, request, response } = entry
    const advice: IntentAdvice | null = response.advice
    const sanitizedPrompt = sanitizeMultiline(request.prompt, INTENT_EVENT_PROMPT_CHARS)
    const cwdTag = sanitizeCwdTag(request.cwd)
    const sampleSource = classifySampleSource({
      explicit: request.sampleSource,
      cwd: request.cwd,
      prompt: request.prompt,
      host: request.host
    })
    const contextSummary = request.context ? sanitizeText(request.context, 200) : undefined
    this.events.addRoute({
      type: 'route',
      id,
      at,
      host: request.host,
      session,
      sessionReliable,
      inOrca: request.inOrca,
      ...(request.terminal ? { terminal: request.terminal } : {}),
      ...(request.pane ? { pane: request.pane } : {}),
      ...(request.orcaRunId ? { orcaRunId: request.orcaRunId } : {}),
      ...(cwdTag ? { cwdTag } : {}),
      sampleSource,
      policyVersion,
      ...(advice?.intent ? { policyId: advice.intent } : {}),
      ...(contextSummary ? { contextSummary } : {}),
      prompt: sanitizedPrompt,
      skip: response.skip,
      ...(response.error ? { error: sanitizeText(response.error, 300) } : {}),
      decision: advice?.decision ?? null,
      intent: advice?.intent ?? null,
      confidence: advice?.confidence ?? null,
      scale: advice?.scale ?? null,
      agent: advice?.agent ?? null,
      model: advice?.model ?? '',
      effort: advice?.effort ?? '',
      downgrade: advice?.downgrade ?? null,
      explicit: advice?.explicit ?? false,
      learned: advice?.learned ?? false,
      latencyMs: advice?.latencyMs ?? null,
      modelLabel: advice?.modelLabel ?? null
    })
  }

  /** 若同原生会话的回执因并发极轻微乱序（<= 2.5s）先到，route 落盘后立刻认领 */
  private claimEarlySessionReceipts(eventId: string, session: string, routeAt: number): void {
    const JITTER_MS = 2_500
    const remaining: IntentUnlinkedTask[] = []
    let changed = false
    for (const item of this.evolveState.unlinked) {
      if (
        item.source !== 'orca' &&
        item.session === session &&
        Math.abs(item.at - routeAt) <= JITTER_MS
      ) {
        this.applyResolvedDecision(
          eventId,
          {
            source: item.source === 'hook' ? 'hook' : 'command',
            intendedAction: item.followUpOf ? 'follow_up' : 'dispatch',
            dispatched:
              item.status === 'launch_failed' || item.launchError
                ? false
                : item.status === 'running' ||
                    item.status === 'succeeded' ||
                    item.status === 'failed' ||
                    item.status === 'stuck'
                  ? true
                  : undefined,
            agent: item.agent,
            model: item.model,
            taskId: item.taskId,
            dispatchId: item.dispatchId,
            followUpOf: item.followUpOf,
            title: item.titleSummary,
            launchError: item.launchError,
            at: item.at
          },
          'session_receipt'
        )
        changed = true
      } else {
        remaining.push(item)
      }
    }
    if (changed) {
      this.evolveState.unlinked = remaining
      this.saveEvolve()
    }
  }

  /** hook / 主 agent 的回报；识别事件不存在时报错；相同派发回执幂等去重 */
  recordFeedback(request: IntentFeedbackRequest): void {
    const dedupeKey =
      request.kind === 'dispatched'
        ? `disp:${request.id}:${request.taskId ?? ''}:${request.dispatchId ?? ''}:${request.followUpOf ?? ''}`
        : undefined
    const event: IntentFeedbackEvent = {
      type: 'feedback',
      id: request.id,
      at: this.now(),
      kind: request.kind,
      source: request.source,
      ...(request.choice ? { choice: request.choice } : {}),
      ...(request.agent ? { agent: request.agent } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.dispatchId ? { dispatchId: request.dispatchId } : {}),
      ...(request.taskId ? { taskId: request.taskId } : {}),
      ...(request.followUpOf ? { followUpOf: request.followUpOf } : {}),
      ...(request.policyId ? { policyId: request.policyId } : {}),
      ...(request.kind === 'dispatched' ? { matchedBy: 'tag' as const } : {}),
      ...(dedupeKey ? { dedupeKey } : {})
    }
    if (!this.events.addFeedback(event)) throw new IntentRouterError('建议编号不存在')
    if (request.kind === 'dispatched' && (request.taskId || request.dispatchId)) {
      this.claimUnlinkedOrcaResult(request.id, request.taskId, request.dispatchId)
    }
  }

  /** 受信任 hook / 主代理上报决策意向、新派回执或续发回执（支持无终端结构化主会话、幂等与乱序认领） */
  recordDecision(request: IntentDecisionRequest): IntentDecisionResult {
    const eventAt = request.at ?? this.now()
    let targetEvent: IntentRouteEvent | undefined
    let matchedBy: IntentMatchBy = 'unmatched'

    if (request.id) {
      targetEvent = this.events.route(request.id)
      if (targetEvent) {
        matchedBy = request.source === 'hook' ? 'tag' : 'explicit'
      } else if (request.source === 'command') {
        throw new IntentRouterError('建议编号不存在')
      }
    }

    // 已归属的重复 taskId / dispatchId 回执优先按稳定身份幂等归属回原事件，防止同会话新消息抢占归属
    if (!targetEvent && request.dispatched !== false && !request.launchError) {
      const existingEventId = this.events.eventIdByOrcaRef(request.taskId, request.dispatchId)
      if (existingEventId) {
        const existingEvent = this.events.route(existingEventId)
        if (existingEvent) {
          targetEvent = existingEvent
          matchedBy = request.taskId ? 'task_id' : 'dispatch_id'
        }
      }
    }

    if (!targetEvent && request.session) {
      targetEvent = this.events.latestUserEventInSession(request.session, eventAt)
      if (targetEvent) matchedBy = 'session_receipt'
    }

    let ambiguousTerminal = false
    if (!targetEvent && !request.session && request.terminal) {
      const candidates = this.events
        .routesSince(eventAt - ORCA_TRACK_DAYS * DAY_MS)
        .filter((item) => item.terminal === request.terminal && isReviewable(item))
      let latest: IntentRouteEvent | undefined
      for (const item of candidates) {
        if (item.at > eventAt + 1_500) break
        latest = item
      }
      if (latest) {
        const recentSessions = new Set(
          candidates
            .filter(
              (item) =>
                item.sessionReliable && eventAt - item.at <= 30_000 && item.at <= eventAt + 1_500
            )
            .map((item) => item.session)
        )
        if (recentSessions.size > 1) {
          ambiguousTerminal = true
        } else {
          targetEvent = latest
          matchedBy = 'terminal'
        }
      }
    }

    if (!targetEvent) {
      const gapReason: IntentUnlinkedGapReason = ambiguousTerminal
        ? 'ambiguous_terminal_session'
        : request.session
          ? 'no_matching_session_event'
          : request.terminal
            ? 'unmatched_creator_terminal'
            : 'missing_correlation_id'
      const key = request.taskId
        ? `orca:${request.taskId}`
        : request.dispatchId
          ? `dispatch:${request.dispatchId}`
          : `receipt:${request.session ?? request.terminal ?? 'none'}:${request.followUpOf ?? ''}:${request.intendedAction}:${Math.floor(eventAt / 1000)}`
      const existed = this.evolveState.unlinked.some((item) => item.key === key)
      this.upsertUnlinked({
        key,
        at: eventAt,
        updatedAt: this.now(),
        source: request.source,
        attribution: 'observable_unattributed',
        gapReason,
        ...(request.taskId ? { taskId: request.taskId } : {}),
        ...(request.dispatchId ? { dispatchId: request.dispatchId } : {}),
        ...(request.followUpOf ? { followUpOf: request.followUpOf } : {}),
        ...(request.session ? { session: request.session } : {}),
        ...(request.terminal ? { terminal: request.terminal } : {}),
        ...(request.host ? { host: request.host } : {}),
        ...(request.agent ? { agent: request.agent } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.title ? { titleSummary: sanitizeText(request.title, 120) } : {}),
        status: request.launchError ? 'launch_failed' : request.dispatched ? 'running' : undefined,
        ...(request.launchError ? { launchError: sanitizeText(request.launchError, 160) } : {})
      })
      return {
        ok: true,
        eventId: null,
        attribution: 'observable_unattributed',
        matchedBy: 'unmatched',
        gapReason,
        deduplicated: existed
      }
    }

    const deduplicated = this.applyResolvedDecision(targetEvent.id, request, matchedBy)
    return {
      ok: true,
      eventId: targetEvent.id,
      attribution: 'resolved',
      matchedBy,
      deduplicated
    }
  }

  private applyResolvedDecision(
    eventId: string,
    request: IntentDecisionRequest,
    matchedBy: IntentMatchBy
  ): boolean {
    const policyVersion = request.policyVersion || policyVersionOf(this.config.intents)
    const hasConcreteId = Boolean(request.taskId || request.dispatchId)
    const dispatched: boolean | undefined =
      request.dispatched !== undefined
        ? request.dispatched
        : request.intendedAction === 'self' || request.launchError
          ? false
          : request.source === 'command' && hasConcreteId
            ? true
            : undefined
    const stateTag = request.launchError
      ? 'err'
      : dispatched === true
        ? 'ok'
        : dispatched === false
          ? 'no'
          : 'unk'
    const decDedupe = `dec:${eventId}:${request.intendedAction}:${request.taskId ?? ''}:${request.dispatchId ?? ''}:${request.followUpOf ?? ''}:${stateTag}`
    const decRes = this.events.addFeedbackChecked({
      type: 'feedback',
      id: eventId,
      at: request.at ?? this.now(),
      kind: 'decision',
      source: request.source,
      intendedAction: request.intendedAction,
      ...(dispatched !== undefined ? { dispatched } : {}),
      matchedBy,
      policyVersion,
      ...(request.policyId ? { policyId: request.policyId } : {}),
      ...(request.agent ? { agent: request.agent } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(dispatched !== false && request.taskId ? { taskId: request.taskId } : {}),
      ...(dispatched !== false && request.dispatchId ? { dispatchId: request.dispatchId } : {}),
      ...(request.followUpOf ? { followUpOf: request.followUpOf } : {}),
      ...(dispatched === true && request.delivery ? { delivery: request.delivery } : {}),
      ...(request.launchError ? { launchError: sanitizeText(request.launchError, 160) } : {}),
      ...(request.title || request.reason
        ? { note: sanitizeText(request.title || request.reason || '', 160) }
        : {}),
      dedupeKey: decDedupe
    })

    let dispRes: 'added' | 'duplicate' | 'missing' = 'duplicate'
    const recordDispatched =
      dispatched === true && Boolean(request.taskId || request.dispatchId || request.followUpOf)
    if (recordDispatched) {
      const dispDedupe = `disp:${eventId}:${request.taskId ?? ''}:${request.dispatchId ?? ''}:${request.followUpOf ?? ''}`
      dispRes = this.events.addFeedbackChecked({
        type: 'feedback',
        id: eventId,
        at: request.at ?? this.now(),
        kind: 'dispatched',
        source: request.source,
        matchedBy,
        policyVersion,
        ...(request.policyId ? { policyId: request.policyId } : {}),
        ...(request.agent ? { agent: request.agent } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.taskId ? { taskId: request.taskId } : {}),
        ...(request.dispatchId ? { dispatchId: request.dispatchId } : {}),
        ...(request.followUpOf ? { followUpOf: request.followUpOf } : {}),
        ...(request.delivery ? { delivery: request.delivery } : {}),
        ...(request.title ? { note: sanitizeText(request.title, 160) } : {}),
        dedupeKey: dispDedupe
      })
    }

    if (dispatched === true && (request.taskId || request.dispatchId)) {
      this.claimUnlinkedOrcaResult(eventId, request.taskId, request.dispatchId)
    }
    return decRes === 'duplicate' && (!recordDispatched || dispRes === 'duplicate')
  }

  /** 乱序恢复：如果 Orca 同步先观测到了未归属任务，收到受信任回执后认领其结果并移出未关联表 */
  private claimUnlinkedOrcaResult(eventId: string, taskId?: string, dispatchId?: string): void {
    const matched = this.evolveState.unlinked.filter(
      (item) => (taskId && item.taskId === taskId) || (dispatchId && item.dispatchId === dispatchId)
    )
    if (!matched.length) return
    this.evolveState.unlinked = this.evolveState.unlinked.filter((item) => !matched.includes(item))
    for (const item of matched) {
      if (item.status === 'succeeded' || item.status === 'failed' || item.status === 'stuck') {
        const resKey = `res:${eventId}:${item.taskId ?? ''}:${item.status}:${item.completedAt ?? ''}`
        this.events.addFeedbackChecked({
          type: 'feedback',
          id: eventId,
          at: this.now(),
          kind: 'dispatchResult',
          source: 'orca',
          ...(item.taskId ? { taskId: item.taskId } : {}),
          ...(item.dispatchId ? { dispatchId: item.dispatchId } : {}),
          status: item.status,
          attempts: 1,
          ...(item.completedAt !== undefined ? { settledAt: item.completedAt } : {}),
          dedupeKey: resKey
        })
      }
    }
    this.saveEvolve()
  }

  private upsertUnlinked(entry: IntentUnlinkedTask): void {
    const index = this.evolveState.unlinked.findIndex(
      (item) =>
        item.key === entry.key ||
        (entry.taskId && item.taskId === entry.taskId) ||
        (entry.dispatchId && item.dispatchId === entry.dispatchId)
    )
    if (index >= 0) {
      this.evolveState.unlinked[index] = {
        ...this.evolveState.unlinked[index],
        ...entry,
        at: this.evolveState.unlinked[index].at,
        updatedAt: entry.updatedAt
      }
    } else {
      this.evolveState.unlinked.push(entry)
    }
    this.saveEvolve()
  }

  /** 解析用于候选规则离线验证的独立裁判；未配置模型或显式关闭时返回 null */
  private resolveRouteJudge(): RouteJudge | null {
    if (this.options.routeJudge !== undefined) return this.options.routeJudge
    const preferred = this.config.models.find((item) => item.id === this.config.activeModelId)
    const candidates = preferred
      ? [preferred, ...this.config.models.filter((item) => item.id !== preferred.id)]
      : this.config.models
    for (const endpoint of candidates) {
      let apiKey: string | null
      try {
        apiKey = resolveApiKey(endpoint, this.options.kiroConfigPath())
      } catch {
        continue
      }
      const judge = createModelRouteJudge({
        endpoint,
        apiKey,
        timeoutMs: this.config.timeoutMs,
        maxTokens: this.config.maxTokens
      })
      if (judge) return judge
    }
    return null
  }

  /**
   * 进化 worker 提交的候选提案：
   * 1. 拆为按行增量，绑定依据版本，忽略作者自报的评估结论；
   * 2. 在真实业务学习案例（含留出集与不该派反例）上用独立裁判对比旧规则与候选规则；
   * 3. 只有无冲突、有独立裁判、样本与留出集充足、零反例破防、零退化且有净改进时才自动生效；
   * 4. 其余一律保留为 candidate 并写明原因，不悄悄覆盖当前规则。
   */
  async submitProposal(
    request: IntentProposalRequest,
    signal?: AbortSignal
  ): Promise<{ proposal: IntentProposal; changed: number }> {
    const run = request.tag
      ? this.evolveState.runs.find((item) => item.id === request.tag)
      : undefined
    const evaluatedCurrentIntents = this.config.intents.map((item) => ({ ...item }))
    const evaluatedCurrentVersion = policyVersionOf(evaluatedCurrentIntents)
    const basePolicyVersion =
      request.basePolicyVersion || run?.basePolicyVersion || evaluatedCurrentVersion
    // 只有命中与 basePolicyVersion 一致的真实旧快照，或 basePolicyVersion 与当前线上一致时，才视为可信基线；
    // 绝不拿已漂移的当前线上配置伪装成旧版本基线。
    const runSnapshot = run ? (this.runBaseIntents.get(run.id) ?? run.baseIntents) : undefined
    const trustedBaseIntents: IntentPolicy[] | null =
      runSnapshot && policyVersionOf(runSnapshot) === basePolicyVersion
        ? runSnapshot
        : basePolicyVersion === evaluatedCurrentVersion
          ? evaluatedCurrentIntents
          : null
    const rawDeltas =
      Array.isArray(request.deltas) && request.deltas.length > 0 ? request.deltas : null

    let deltas: IntentPolicyDelta[]
    let intents: IntentPolicy[]
    try {
      if (rawDeltas) {
        deltas = parsePolicyDeltas(rawDeltas, trustedBaseIntents)
        intents = applyPolicyDeltas(trustedBaseIntents ?? evaluatedCurrentIntents, deltas)
      } else if (Array.isArray(request.intents)) {
        intents = validatePolicies(request.intents)
        deltas = trustedBaseIntents
          ? diffPolicyDeltas(trustedBaseIntents, intents)
          : diffPolicyDeltas(evaluatedCurrentIntents, intents).map((delta) => {
              const copy = { ...delta }
              delete copy.base
              return copy
            })
      } else {
        throw new IntentRouterError('提案缺少 intents 或 deltas')
      }
    } catch (error) {
      if (error instanceof IntentConfigError) throw new IntentRouterError(error.message)
      throw error
    }

    const proposal: IntentProposal = {
      id: newId(),
      at: this.now(),
      runId: run?.id ?? null,
      summary: sanitizeText(request.summary, PROPOSAL_SUMMARY_CHARS),
      intents,
      basePolicyVersion,
      deltas,
      ...(run?.trainingCaseIds !== undefined ? { trainingCaseIds: run.trainingCaseIds } : {}),
      ...(run?.holdoutCaseIds !== undefined ? { holdoutCaseIds: run.holdoutCaseIds } : {}),
      ...(run?.exposedEventIds !== undefined ? { exposedEventIds: run.exposedEventIds } : {}),
      status: 'rejected'
    }

    const sameAsCurrent = (() => {
      try {
        const applied = applyPolicyDeltas(evaluatedCurrentIntents, deltas)
        return (
          applied.length === evaluatedCurrentIntents.length &&
          applied.every(
            (item, index) =>
              intentPolicyKey(item) === intentPolicyKey(evaluatedCurrentIntents[index])
          )
        )
      } catch {
        return false
      }
    })()

    if (deltas.length === 0 || sameAsCurrent) {
      this.evolveState.proposals.push(proposal)
      this.saveEvolve()
      this.logEvolve({
        type: 'submit',
        runId: proposal.runId,
        proposalId: proposal.id,
        outcome: 'unchanged',
        summary: proposal.summary,
        ledgerId: null,
        intentIds: [],
        before: [],
        after: []
      })
      return { proposal, changed: 0 }
    }

    const evaluatedCases = JSON.stringify(this.evolveState.cases)
    const evaluation = await evaluateCandidateProposal({
      currentIntents: evaluatedCurrentIntents,
      basePolicyVersion,
      deltas,
      cases: this.evolveState.cases,
      trainingCaseIds: run?.trainingCaseIds,
      holdoutCaseIds: run?.holdoutCaseIds,
      exposedEventIds: run?.exposedEventIds,
      judge: this.resolveRouteJudge(),
      signal,
      now: this.now()
    })

    // 写入前重核：不能用已过期的规则或纠正案例改表，也不能在客户端断开后生效。
    const latestIntents = this.config.intents
    const latestVersion = policyVersionOf(latestIntents)
    const stale =
      latestVersion !== evaluatedCurrentVersion ||
      JSON.stringify(this.evolveState.cases) !== evaluatedCases
    const missingBaseForFullTable =
      !rawDeltas && trustedBaseIntents === null && basePolicyVersion !== latestVersion
    const postConflicts = detectDeltaConflicts({
      deltas,
      currentIntents: latestIntents,
      basePolicyVersion,
      currentPolicyVersion: latestVersion
    })
    if (stale || postConflicts.length > 0 || missingBaseForFullTable || signal?.aborted) {
      evaluation.currentPolicyVersion = latestVersion
      const extraConflicts = missingBaseForFullTable ? deltas.map((item) => item.id) : []
      evaluation.conflictIds = [
        ...new Set([...evaluation.conflictIds, ...postConflicts, ...extraConflicts])
      ]
      if (stale) {
        evaluation.blockedReasons = [
          ...new Set<IntentProposalBlockReason>([...evaluation.blockedReasons, 'stale_evaluation'])
        ]
      }
      if (signal?.aborted && !evaluation.blockedReasons.includes('evaluation_interrupted')) {
        evaluation.blockedReasons.push('evaluation_interrupted')
      }
      if (postConflicts.length > 0 || missingBaseForFullTable) {
        evaluation.blockedReasons = [
          ...new Set<IntentProposalBlockReason>([...evaluation.blockedReasons, 'rule_conflict'])
        ]
      }
      if (evaluation.status === 'passed') {
        evaluation.status = 'blocked'
      }
    }
    proposal.evaluation = evaluation

    let entry: IntentLedgerEntry | null = null
    if (evaluation.status === 'passed') {
      const merged = applyPolicyDeltas(latestIntents, deltas)
      entry = this.changeIntents('rewrite', proposal.summary || '进化 worker 改写', merged, run?.id)
      proposal.status = 'applied'
    } else {
      proposal.status = 'candidate'
    }

    this.evolveState.proposals.push(proposal)
    this.saveEvolve()
    this.logEvolve({
      type: 'submit',
      runId: proposal.runId,
      proposalId: proposal.id,
      outcome: entry ? 'applied' : 'candidate',
      summary: proposal.summary,
      ledgerId: entry?.id ?? null,
      intentIds: entry?.intentIds ?? deltas.map((item) => item.id),
      before: entry?.before ?? [],
      after: entry?.after ?? [],
      evalStatus: evaluation.status,
      blockedReasons: evaluation.blockedReasons
    })
    return { proposal, changed: entry?.intentIds.length ?? 0 }
  }

  /** 手动重新验证某个候选提案：更新评估结果与分歧案例，不悄悄修改当前策略表 */
  async evaluateProposal(proposalId: string): Promise<IntentEvolveSnapshot> {
    const proposal = this.evolveState.proposals.find((item) => item.id === proposalId)
    if (!proposal || (proposal.status !== 'candidate' && proposal.status !== 'pending')) {
      throw new IntentRouterError('候选提案不存在或已结束')
    }
    const evaluatedCurrentIntents = this.config.intents.map((item) => ({ ...item }))
    const evaluatedCurrentVersion = policyVersionOf(evaluatedCurrentIntents)
    const baseVersion = proposal.basePolicyVersion || evaluatedCurrentVersion
    const deltas =
      proposal.deltas && proposal.deltas.length > 0
        ? proposal.deltas
        : baseVersion === evaluatedCurrentVersion
          ? diffPolicyDeltas(evaluatedCurrentIntents, proposal.intents)
          : diffPolicyDeltas(evaluatedCurrentIntents, proposal.intents).map((delta) => {
              const copy = { ...delta }
              delete copy.base
              return copy
            })
    const evaluatedCases = JSON.stringify(this.evolveState.cases)
    const evaluation = await evaluateCandidateProposal({
      currentIntents: evaluatedCurrentIntents,
      basePolicyVersion: baseVersion,
      deltas,
      cases: this.evolveState.cases,
      trainingCaseIds: proposal.trainingCaseIds,
      holdoutCaseIds: proposal.holdoutCaseIds,
      exposedEventIds: proposal.exposedEventIds,
      judge: this.resolveRouteJudge(),
      now: this.now()
    })
    const latestIntents = this.config.intents
    const latestVersion = policyVersionOf(latestIntents)
    const postConflicts = detectDeltaConflicts({
      deltas,
      currentIntents: latestIntents,
      basePolicyVersion: baseVersion,
      currentPolicyVersion: latestVersion
    })
    const stale =
      latestVersion !== evaluatedCurrentVersion ||
      JSON.stringify(this.evolveState.cases) !== evaluatedCases
    if (stale || postConflicts.length > 0) {
      evaluation.currentPolicyVersion = latestVersion
      evaluation.conflictIds = [...new Set([...evaluation.conflictIds, ...postConflicts])]
      if (stale) {
        evaluation.blockedReasons = [
          ...new Set<IntentProposalBlockReason>([...evaluation.blockedReasons, 'stale_evaluation'])
        ]
      }
      if (postConflicts.length > 0) {
        evaluation.blockedReasons = [
          ...new Set<IntentProposalBlockReason>([...evaluation.blockedReasons, 'rule_conflict'])
        ]
      }
      if (evaluation.status === 'passed') {
        evaluation.status = 'blocked'
      }
    }
    proposal.deltas = deltas
    proposal.evaluation = evaluation
    this.saveEvolve()
    this.logEvolve({
      type: 'evaluate',
      proposalId: proposal.id,
      evalStatus: evaluation.status,
      blockedReasons: evaluation.blockedReasons,
      improved: evaluation.improved,
      regressed: evaluation.regressed
    })
    return this.evolve()
  }

  /** 用户手工确认采纳候选提案：检查行冲突后按行合并生效，并记入台账（可回滚） */
  applyProposal(proposalId: string): IntentEvolveSnapshot {
    const proposal = this.evolveState.proposals.find((item) => item.id === proposalId)
    if (!proposal || (proposal.status !== 'candidate' && proposal.status !== 'pending')) {
      throw new IntentRouterError('候选提案不存在或已结束')
    }
    const currentVersion = policyVersionOf(this.config.intents)
    const baseVersion = proposal.basePolicyVersion || currentVersion
    const deltas =
      proposal.deltas && proposal.deltas.length > 0
        ? proposal.deltas
        : baseVersion === currentVersion
          ? diffPolicyDeltas(this.config.intents, proposal.intents)
          : diffPolicyDeltas(this.config.intents, proposal.intents).map((delta) => {
              const copy = { ...delta }
              delete copy.base
              return copy
            })
    if (deltas.length === 0) {
      proposal.status = 'rejected'
      this.saveEvolve()
      throw new IntentRouterError('该候选与当前策略表没有差异')
    }
    const conflicts = detectDeltaConflicts({
      deltas,
      currentIntents: this.config.intents,
      basePolicyVersion: baseVersion,
      currentPolicyVersion: currentVersion
    })
    if (conflicts.length > 0) {
      throw new IntentRouterError(`候选存在版本/行冲突（${conflicts.join('、')}），请核对后再处理`)
    }
    const next = applyPolicyDeltas(this.config.intents, deltas)
    const entry = this.changeIntents(
      'rewrite',
      proposal.summary || '采纳候选规则提案',
      next,
      proposal.runId
    )
    proposal.status = 'applied'
    this.saveEvolve()
    this.logEvolve({
      type: 'applyProposal',
      proposalId: proposal.id,
      ledgerId: entry.id,
      intentIds: entry.intentIds,
      manual: true
    })
    return this.evolve()
  }

  /** 舍弃候选提案 */
  dismissProposal(proposalId: string): IntentEvolveSnapshot {
    const proposal = this.evolveState.proposals.find((item) => item.id === proposalId)
    if (!proposal || (proposal.status !== 'candidate' && proposal.status !== 'pending')) {
      throw new IntentRouterError('候选提案不存在或已结束')
    }
    proposal.status = 'rejected'
    this.saveEvolve()
    this.logEvolve({ type: 'dismissProposal', proposalId: proposal.id })
    return this.evolve()
  }

  /** 轻量人工纠正/标例入口：脱敏保存学习案例（含决策前上下文、期望动作、交付分类与可选反例） */
  saveLearningCase(input: IntentLearningCaseInput): IntentEvolveSnapshot {
    const parsed = parseLearningCaseInput(input, this.config.intents)
    const linkedEvent = parsed.eventId ? this.events.route(parsed.eventId) : undefined
    if (parsed.eventId && !linkedEvent) throw new IntentRouterError('关联的事件编号不存在')

    let derivedActual: IntentRecordedAction = 'unknown'
    let derivedSampleSource: IntentSampleSource = 'business'
    if (linkedEvent) {
      const reviewed = reviewMessages([linkedEvent], (id) => this.events.feedbackOf(id))[0]
      if (reviewed) {
        derivedActual = reviewed.intendedAction
        derivedSampleSource = reviewed.sampleSource
      }
    }

    const promptSummary = sanitizeText(parsed.promptSummary || linkedEvent?.prompt || '', 200)
    if (!promptSummary) throw new IntentRouterError('案例摘要不能为空')

    const sampleSource = parsed.sampleSource ?? derivedSampleSource
    const now = this.now()
    const existingIndex = this.evolveState.cases.findIndex(
      (item) =>
        (parsed.id && item.id === parsed.id) || (parsed.eventId && item.eventId === parsed.eventId)
    )
    const id = existingIndex >= 0 ? this.evolveState.cases[existingIndex].id : parsed.id || newId()
    const record: IntentLearningCase = {
      id,
      at: now,
      ...(parsed.eventId ? { eventId: parsed.eventId } : {}),
      sampleSource,
      host: parsed.host ?? linkedEvent?.host ?? 'claude',
      inOrca: parsed.inOrca ?? linkedEvent?.inOrca ?? true,
      promptSummary,
      preContext: parsed.preContext,
      ...(parsed.preContextNote
        ? { preContextNote: sanitizeText(parsed.preContextNote, 120) }
        : {}),
      actualAction: parsed.actualAction ?? derivedActual,
      expectedAction: parsed.expectedAction,
      ...(parsed.expectedPolicyId ? { expectedPolicyId: parsed.expectedPolicyId } : {}),
      ...(parsed.expectedAgent ? { expectedAgent: parsed.expectedAgent } : {}),
      ...(parsed.expectedModel ? { expectedModel: sanitizeText(parsed.expectedModel, 120) } : {}),
      deliveryOutcome: parsed.deliveryOutcome,
      ...(parsed.counterExample ? { counterExample: parsed.counterExample } : {}),
      ...(parsed.split ? { split: parsed.split } : {}),
      ...(parsed.note ? { note: sanitizeText(parsed.note, 160) } : {}),
      sourcePolicyVersion: linkedEvent?.policyVersion || policyVersionOf(this.config.intents)
    }

    if (existingIndex >= 0) this.evolveState.cases[existingIndex] = record
    else this.evolveState.cases.push(record)
    this.saveEvolve()

    // 若关联了事件且显式调整了样本来源，同时写一条样本来源覆盖记录
    if (linkedEvent && parsed.sampleSource) {
      this.events.addFeedback({
        type: 'feedback',
        id: linkedEvent.id,
        at: now,
        kind: 'sampleSource',
        source: 'ui',
        sampleSource: parsed.sampleSource
      })
    }
    return this.evolve()
  }

  removeLearningCase(caseId: string): IntentEvolveSnapshot {
    this.evolveState.cases = this.evolveState.cases.filter((item) => item.id !== caseId)
    this.saveEvolve()
    return this.evolve()
  }

  updateSampleSource(eventId: string, sampleSource: IntentSampleSource): IntentEvolveSnapshot {
    if (!(INTENT_SAMPLE_SOURCES as readonly string[]).includes(sampleSource)) {
      throw new IntentRouterError('样本来源无效')
    }
    const event = this.events.route(eventId)
    if (!event) throw new IntentRouterError('识别记录不存在')
    this.events.addFeedback({
      type: 'feedback',
      id: eventId,
      at: this.now(),
      kind: 'sampleSource',
      source: 'ui',
      sampleSource
    })
    for (const item of this.evolveState.cases) {
      if (item.eventId === eventId) item.sampleSource = sampleSource
    }
    this.saveEvolve()
    return this.evolve()
  }

  stats(days: number): IntentStats {
    if (!Number.isInteger(days) || days < 1 || days > INTENT_EVENT_RETENTION_DAYS)
      throw new IntentRouterError(`统计天数必须是 1 到 ${INTENT_EVENT_RETENTION_DAYS}`)
    const now = this.now()
    // 窗口从 days 天前的零点算起，和按日趋势的天数对齐
    const start = new Date(now - (days - 1) * DAY_MS)
    start.setHours(0, 0, 0, 0)
    return computeStats(
      this.events.routesSince(start.getTime()),
      (id) => this.events.feedbackOf(id),
      this.config.intents,
      days,
      now
    )
  }

  /** 标注真实意图：写进示例记忆，可选加进测试集 */
  labelEvent(eventId: string, intent: string, addToTests: boolean): IntentRouterSnapshot {
    const event = this.events.route(eventId)
    if (!event) throw new IntentRouterError('识别记录不存在')
    const known = new Set([...this.config.intents.map((item) => item.id), INTENT_OTHER])
    if (!known.has(intent)) throw new IntentRouterError('意图不存在')
    const prompt = event.prompt.trim()
    if (!prompt) throw new IntentRouterError('这条记录没有可用的提示词')
    const example: IntentExample = { prompt, intent, at: this.now() }
    const examples = [...this.config.examples.filter((item) => item.prompt !== prompt), example]
    const testCases =
      addToTests && !this.config.testCases.some((item) => item.prompt === prompt)
        ? [...this.config.testCases, { expected: intent, prompt }]
        : this.config.testCases
    this.commit({ examples, testCases })
    this.events.addFeedback({
      type: 'feedback',
      id: eventId,
      at: example.at,
      kind: 'label',
      source: 'ui',
      intent
    })
    return this.snapshot()
  }

  removeExample(at: number): IntentEvolveSnapshot {
    this.commit({ examples: this.config.examples.filter((item) => item.at !== at) })
    return this.evolve()
  }

  evolve(): IntentEvolveSnapshot {
    const routes = this.history()
    const feedbackOf = (id: string): IntentFeedbackEvent[] => this.events.feedbackOf(id)
    const messages = reviewMessages(routes, feedbackOf)
    return {
      policyVersion: policyVersionOf(this.config.intents),
      ledger: [...this.evolveState.ledger].reverse(),
      effects: computeEffects(this.evolveState.ledger, routes, feedbackOf, this.now()),
      runs: [...this.evolveState.runs].reverse(),
      proposals: [...this.evolveState.proposals].reverse(),
      cases: [...this.evolveState.cases].reverse(),
      unlinked: [...this.evolveState.unlinked].reverse(),
      overview: buildDispatchOverview({
        messages,
        cases: this.evolveState.cases,
        unlinked: this.evolveState.unlinked
      }),
      handoverTemplates: buildHandoverTemplates(messages, this.evolveState.cases),
      examples: [...this.config.examples].reverse(),
      orcaAvailable: Boolean(this.orca?.available()),
      nextScheduledReviewAt: this.nextScheduledReviewAt(),
      logFile: join(this.options.configDir, INTENT_EVOLVE_LOG_FILE)
    }
  }

  /** 计算下一次定时复盘时间戳；未开启、未配工作区或 Orca 不可用时返回 null */
  private nextScheduledReviewAt(): number | null {
    const intervalMs = INTENT_EVOLVE_INTERVAL_MS[this.config.evolveSchedule]
    const worktree = this.config.evolveWorktree.trim()
    if (intervalMs === null || !worktree || !isAbsolute(worktree) || !this.orca?.available())
      return null
    const now = this.now()
    const lastRunAt = this.evolveState.runs.at(-1)?.at ?? null
    const anchor =
      lastRunAt !== null && this.lastScheduledFailAt !== null
        ? Math.max(lastRunAt, this.lastScheduledFailAt)
        : (lastRunAt ?? this.lastScheduledFailAt)
    if (anchor === null) return now
    return Math.max(now, anchor + intervalMs)
  }

  private logScheduledSkip(reason: string): void {
    if (this.lastScheduledSkip === reason) return
    this.lastScheduledSkip = reason
    this.log(`定时复盘跳过：${reason}`)
  }

  /** 检查自进化定时复盘是否到期，到期且满足条件时派发一次全面复盘 */
  async checkScheduledEvolve(): Promise<boolean> {
    if (this.checkingScheduledEvolve) return false
    const intervalMs = INTENT_EVOLVE_INTERVAL_MS[this.config.evolveSchedule]
    if (intervalMs === null) return false
    const worktree = this.config.evolveWorktree.trim()
    if (!worktree || !isAbsolute(worktree) || !this.orca?.available()) return false
    const now = this.now()
    const lastRun = this.evolveState.runs.at(-1) ?? null
    const anchor =
      lastRun !== null && this.lastScheduledFailAt !== null
        ? Math.max(lastRun.at, this.lastScheduledFailAt)
        : (lastRun?.at ?? this.lastScheduledFailAt)
    if (anchor !== null && now - anchor < intervalMs) return false
    if (lastRun && isEvolveRunActive(lastRun) && now - lastRun.at <= EVOLVE_ACTIVE_RUN_MAX_MS) {
      this.logScheduledSkip(`上一次进化任务 ${lastRun.id} 仍在进行中`)
      return false
    }
    if (this.config.classifyEnabled) {
      const routes = lastRun ? this.events.routesSince(lastRun.at + 1) : this.history()
      if (!routes.some((event) => !event.skip && !event.explicit)) {
        this.logScheduledSkip('自上一次复盘以来没有新的识别记录')
        return false
      }
    } else if (!this.hasNewDispatchSignal(lastRun?.at ?? null)) {
      this.logScheduledSkip('自上一次复盘以来没有新的派发或用户反馈')
      return false
    }
    this.checkingScheduledEvolve = true
    try {
      await this.startEvolveWorker(
        {
          agent: this.config.evolveAgent,
          model: this.config.evolveModel,
          effort: this.config.evolveEffort,
          worktree
        },
        'schedule'
      )
      this.lastScheduledSkip = null
      this.log(`定时复盘已派发：${this.config.evolveAgent} (${worktree})`)
      return true
    } catch (error) {
      this.lastScheduledFailAt = now
      this.log(`定时复盘派发失败，等待下个周期：${(error as Error).message}`)
      return false
    } finally {
      this.checkingScheduledEvolve = false
    }
  }

  private changeIntents(
    kind: IntentLedgerEntry['kind'],
    summary: string,
    next: IntentPolicy[],
    runId: string | null = null
  ): IntentLedgerEntry {
    const before = this.config.intents
    this.commit({ intents: next })
    const beforeById = new Map(before.map((item) => [item.id, item]))
    const afterById = new Map(this.config.intents.map((item) => [item.id, item]))
    const ids = [...new Set([...beforeById.keys(), ...afterById.keys()])].filter(
      (id) => intentPolicyKey(beforeById.get(id)) !== intentPolicyKey(afterById.get(id))
    )
    const entry: IntentLedgerEntry = {
      id: newId(),
      at: this.now(),
      kind,
      summary,
      intentIds: ids,
      before: before.filter((item) => ids.includes(item.id)),
      after: this.config.intents.filter((item) => ids.includes(item.id)),
      rolledBack: false,
      runId
    }
    this.evolveState.ledger.push(entry)
    this.saveEvolve()
    return entry
  }

  async startEvolveWorker(
    input: IntentEvolveWorkerInput,
    trigger: IntentEvolveTrigger = 'manual'
  ): Promise<IntentEvolveSnapshot> {
    if (!this.orca?.available()) throw new IntentRouterError('没有找到 Orca CLI')
    if (!(INTENT_AGENTS as readonly string[]).includes(input.agent))
      throw new IntentRouterError('执行者无效')
    if (!(INTENT_EFFORTS as readonly string[]).includes(input.effort))
      throw new IntentRouterError('强度无效')
    if (input.effort && !input.model) throw new IntentRouterError('指定强度时必须指定模型')
    const model = typeof input.model === 'string' ? input.model.trim().slice(0, 200) : ''
    const worktree = typeof input.worktree === 'string' ? input.worktree.trim() : ''
    if (!worktree || !isAbsolute(worktree)) throw new IntentRouterError('请选择 Orca 工作区')
    const evolveId = newId()
    const basePolicyVersion = policyVersionOf(this.config.intents)
    const baseIntentsSnapshot = this.config.intents.map((item) => ({ ...item }))
    const review = this.config.classifyEnabled
      ? this.adviceReview(evolveId)
      : await this.dispatchReview(evolveId, basePolicyVersion)
    const specDir = join(this.options.configDir, 'intent-router-evolve')
    mkdirSync(specDir, { recursive: true, mode: 0o700 })
    const specFile = join(specDir, `${evolveId}.md`)
    writePrivate(specFile, review.spec)
    const title = `意图路由进化：全面复盘意图表 [ir-evolve:${evolveId}]`
    let started: { taskId: string | null; dispatchId: string | null }
    try {
      started = await this.orca.startWorker({
        worktree,
        agent: input.agent,
        model,
        effort: input.effort,
        title,
        specFile
      })
    } catch (error) {
      this.logEvolve({
        type: 'startFailed',
        trigger,
        agent: input.agent,
        worktree,
        error: (error as Error).message
      })
      throw new IntentRouterError((error as Error).message)
    }
    const run: IntentEvolveRun = {
      id: evolveId,
      at: this.now(),
      agent: input.agent as IntentAgent,
      model,
      effort: input.effort,
      worktree,
      taskId: started.taskId,
      dispatchId: started.dispatchId,
      status: 'started',
      trigger,
      basePolicyVersion,
      baseIntents: baseIntentsSnapshot,
      ...(review.trainingCaseIds !== undefined ? { trainingCaseIds: review.trainingCaseIds } : {}),
      ...(review.holdoutCaseIds !== undefined ? { holdoutCaseIds: review.holdoutCaseIds } : {}),
      ...(review.exposedEventIds !== undefined ? { exposedEventIds: review.exposedEventIds } : {})
    }
    this.runBaseIntents.set(run.id, baseIntentsSnapshot)
    this.evolveState.runs.push(run)
    this.saveEvolve()
    this.logEvolve({
      type: 'start',
      runId: run.id,
      trigger,
      agent: run.agent,
      model,
      effort: input.effort,
      worktree,
      taskId: run.taskId,
      specFile,
      evidence: review.evidence,
      hints: review.hints,
      basePolicyVersion
    })
    this.lastScheduledFailAt = null
    if (
      this.config.evolveWorktree !== worktree ||
      this.config.evolveAgent !== run.agent ||
      this.config.evolveModel !== model ||
      this.config.evolveEffort !== input.effort
    ) {
      this.commit({
        evolveWorktree: worktree,
        evolveAgent: run.agent,
        evolveModel: model,
        evolveEffort: input.effort
      })
    }
    return this.evolve()
  }

  /**
   * 主代理自主派发时值不值得复盘：只看真实业务样本（排除探针/维护/未知来源）的派发、结果、叫停、点名、重来，或新增业务学习案例。
   */
  private hasNewDispatchSignal(since: number | null): boolean {
    const feedbackOf = (id: string): IntentFeedbackEvent[] => this.events.feedbackOf(id)
    const hasBusinessMessageSignal = reviewMessages(this.history(), feedbackOf).some(
      (item) =>
        item.sampleSource === 'business' &&
        (item.dispatched || item.named || item.signal) &&
        (since === null ||
          item.event.at > since ||
          feedbackOf(item.event.id).some((feedback) => feedback.at > since))
    )
    if (hasBusinessMessageSignal) return true
    return this.evolveState.cases.some(
      (item) => item.sampleSource === 'business' && (since === null || item.at > since)
    )
  }

  /** 逐条识别开着：按识别记录和反馈复盘 */
  private adviceReview(evolveId: string): {
    spec: string
    evidence: number
    hints: string[]
    trainingCaseIds?: string[]
    holdoutCaseIds?: string[]
    exposedEventIds?: string[]
  } {
    const hints = computeSuggestions(
      this.history(),
      (id) => this.events.feedbackOf(id),
      this.config.intents
    )
    const routes = this.history()
      .filter((event) => !event.skip && !event.explicit)
      .slice(-EVOLVE_EVIDENCE_LIMIT)
    const evidence = this.evidence()
    return {
      spec: buildEvolveSpec({
        evolveId,
        hints,
        intents: this.config.intents,
        evidence,
        hookPath: this.hookPath
      }),
      evidence: evidence.length,
      hints: hints.map((item) => `${item.title}：${item.detail}`),
      exposedEventIds: routes.map((event) => event.id)
    }
  }

  /** 逐条识别关着：按主代理实际的真实业务派发和用户反应复盘（隔离探针/维护/未知与留出集） */
  private async dispatchReview(
    evolveId: string,
    basePolicyVersion: string
  ): Promise<{
    spec: string
    evidence: number
    hints: string[]
    trainingCaseIds: string[]
    holdoutCaseIds: string[]
    exposedEventIds: string[]
  }> {
    const allMessages = reviewMessages(this.history(), (id) => this.events.feedbackOf(id))
    const businessMessages = allMessages.filter((item) => item.sampleSource === 'business')
    const isolatedCount = allMessages.filter(
      (item) => item.sampleSource === 'probe' || item.sampleSource === 'maintenance'
    ).length
    const unknownSourceCount = allMessages.filter((item) => item.sampleSource === 'unknown').length
    const shown = businessMessages.slice(-EVOLVE_EVIDENCE_LIMIT)
    if (!shown.length)
      throw new IntentRouterError(
        '还没有可复盘的记录：逐条识别关闭后，仅真实业务消息进入复盘（探针、维护与来源未知记录已隔离）'
      )

    const { training, holdout } = partitionLearningCases(this.evolveState.cases)
    const holdoutEventIds = new Set(
      holdout.map((item) => item.eventId).filter((id): id is string => Boolean(id))
    )
    // 绝不把留出验证集事件回退塞进提案作者的输入证据；若非留出消息与训练案例都为空则直接拒绝
    const evidenceMessages = shown.filter((item) => !holdoutEventIds.has(item.event.id))
    if (evidenceMessages.length === 0 && training.length === 0) {
      throw new IntentRouterError(
        '当前真实业务消息均属于留出验证集，暂无独立可复盘的训练证据（已阻止留出集泄漏）'
      )
    }

    const reports = new Map<string, string>()
    try {
      for (const task of (await this.orca?.listTasks()) ?? [])
        if (task.report) reports.set(task.taskId, task.report)
    } catch (error) {
      this.log(`读取 worker 回报失败，证据里不带回报：${(error as Error).message}`)
    }
    const casesByEventId = new Map<string, IntentLearningCase>()
    for (const item of training) {
      if (item.eventId) casesByEventId.set(item.eventId, item)
    }
    const handoverTemplates = buildHandoverTemplates(evidenceMessages, training)
    const hints =
      evidenceMessages.length > 0
        ? [
            `范围：${new Date(evidenceMessages[0].event.at).toISOString()} 起最近 ${evidenceMessages.length} 条真实业务用户消息`,
            ...dispatchSummary(
              dispatchWindow(evidenceMessages, evidenceMessages[0].event.at, this.now() + 1, {
                businessOnly: true
              }),
              {
                isolatedCount,
                unknownSourceCount,
                unlinkedCount: this.evolveState.unlinked.length,
                holdoutCount: holdout.length
              }
            )
          ]
        : [
            `范围：基于 ${training.length} 条独立训练案例复盘（已隔离 ${holdout.length} 条留出案例）`,
            `已隔离：探针/维护 ${isolatedCount} 条，未知来源 ${unknownSourceCount} 条，未关联任务 ${this.evolveState.unlinked.length} 条`
          ]
    return {
      spec: buildDispatchSpec({
        evolveId,
        basePolicyVersion,
        summary: hints,
        intents: this.config.intents,
        evidence: buildDispatchEvidence(
          evidenceMessages,
          (taskId) => reports.get(taskId),
          evidenceMessages.length,
          casesByEventId
        ),
        trainingCases: training,
        handoverTemplates,
        hookPath: this.hookPath,
        rulesFile: this.options.dispatchRulesFile ?? null
      }),
      evidence: evidenceMessages.length,
      hints,
      trainingCaseIds: training.map((item) => item.id),
      holdoutCaseIds: holdout.map((item) => item.id),
      exposedEventIds: evidenceMessages.map((item) => item.event.id)
    }
  }

  /** 给进化 worker 的证据：最近的识别记录及其反馈 */
  private evidence(): Array<{
    prompt: string
    intent: string | null
    decision: string | null
    feedback: string[]
    label: string | null
  }> {
    const routes = this.history().filter((event) => !event.skip && !event.explicit)
    return routes.slice(-EVOLVE_EVIDENCE_LIMIT).map((event) => {
      const feedback = this.events.feedbackOf(event.id)
      const label = [...feedback].reverse().find((item) => item.kind === 'label')
      return {
        prompt: event.prompt.slice(0, 200),
        intent: event.intent,
        decision: event.decision === 'dispatch' ? `dispatch:${event.agent}` : event.decision,
        feedback: feedback
          .filter((item) => item.kind !== 'label')
          .map((item) => [item.kind, item.choice, item.status].filter(Boolean).join(':')),
        label: label?.intent ?? null
      }
    })
  }

  rollback(entryId: string): IntentEvolveSnapshot {
    const entry = this.evolveState.ledger.find((item) => item.id === entryId)
    if (!entry || entry.kind === 'rollback') throw new IntentRouterError('台账记录不存在')
    if (entry.rolledBack) throw new IntentRouterError('已经回滚过')
    const rolled = this.changeIntents(
      'rollback',
      `回滚：${entry.summary}`,
      rollbackIntents(this.config.intents, entry),
      entry.runId ?? null
    )
    entry.rolledBack = true
    this.saveEvolve()
    this.logEvolve({
      type: 'rollback',
      ledgerId: rolled.id,
      targetId: entry.id,
      runId: entry.runId ?? null,
      intentIds: rolled.intentIds
    })
    return this.evolve()
  }

  agentModels(refresh: boolean): Promise<IntentAgentCatalog[]> {
    return this.agentCatalog.list(refresh)
  }

  async listWorktrees(): Promise<string[]> {
    if (!this.orca?.available()) throw new IntentRouterError('没有找到 Orca CLI')
    try {
      return await this.orca.listWorktrees()
    } catch (error) {
      throw new IntentRouterError((error as Error).message)
    }
  }

  private saveEvolve(): void {
    saveEvolveState(this.options.configDir, this.evolveState)
  }

  /** 进化日志写失败只记一行，不影响意图表本身的改动 */
  private logEvolve(event: IntentEvolveLogEvent): void {
    try {
      appendEvolveLog(this.options.configDir, this.now(), event)
    } catch (error) {
      this.log(`写进化日志失败：${(error as Error).message}`)
    }
  }

  /**
   * 拉 Orca 上的任务：派发结果写成反馈，进化 worker 更新状态。
   * 优先级：[ir:id] tag > 受信任回执绑定的 taskId/dispatchId（支持无终端结构化主会话）> 旧终端唯一 terminal；
   * 无法可靠归属的 Orca 任务记入未关联表（observable_unattributed），绝不猜测归属。
   */
  async syncOrca(): Promise<void> {
    if (this.syncing || !this.orca?.available()) return
    const since = this.now() - ORCA_TRACK_DAYS * DAY_MS
    const recent = this.events.routesSince(since)
    const active = this.now() - ORCA_ACTIVE_MS
    const tracking =
      recent.some(
        (event) =>
          event.decision === 'dispatch' ||
          event.decision === 'ask' ||
          (event.at >= active && isReviewable(event))
      ) ||
      this.events.hasLinkedDispatchesSince(since) ||
      this.evolveState.runs.some(isEvolveRunActive)
    if (!tracking) return
    this.syncing = true
    try {
      const tasks = await this.orca.listTasks()
      let evolveChanged = false
      // 1. 进化 worker 自身状态更新
      for (const task of tasks) {
        if (!task.evolve || !task.tag) continue
        const run = this.evolveState.runs.find((item) => item.id === task.tag)
        if (!run) continue
        const status = dispatchStatusFromTask(task.status)
        const next = status ?? 'running'
        const report = task.report ?? run.report
        if (run.status !== next || run.taskId !== task.taskId || run.report !== report) {
          const statusChanged = run.status !== next || run.report !== report
          run.status = next
          run.taskId = task.taskId
          if (report) run.report = report
          evolveChanged = true
          if (statusChanged)
            this.logEvolve({
              type: 'status',
              runId: run.id,
              status: next,
              taskId: task.taskId,
              report: report ?? null
            })
        }
      }

      // 2. 业务任务全量对账
      const reconciled = reconcileOrcaTasks({
        routes: recent,
        tasks,
        eventIdByOrcaRef: (taskId, dispatchId) => this.events.eventIdByOrcaRef(taskId, dispatchId),
        now: this.now()
      })

      const resolvedTaskIds = new Set<string>()
      const resolvedDispatchIds = new Set<string>()
      for (const [eventId, entries] of reconciled.linked) {
        const event = this.events.route(eventId)
        if (!event || event.at < since) continue
        const feedback = this.events.feedbackOf(eventId)
        const dispatched = feedback.filter((item) => item.kind === 'dispatched')
        const last = entries[entries.length - 1]
        const status = dispatchStatusFromTask(last.task.status)
        for (const entry of entries) {
          resolvedTaskIds.add(entry.task.taskId)
          if (entry.task.dispatchId) resolvedDispatchIds.add(entry.task.dispatchId)
          const alreadyLogged = dispatched.some(
            (item) =>
              item.taskId === entry.task.taskId ||
              (entry.task.dispatchId && item.dispatchId === entry.task.dispatchId)
          )
          // 带标记的保留旧语义只记一次；其余每个真实 taskId 幂等各记一条
          if (entry.matchedBy === 'tag' && dispatched.length > 0) continue
          if (alreadyLogged) continue
          this.events.addFeedbackChecked({
            type: 'feedback',
            id: eventId,
            at: this.now(),
            kind: 'dispatched',
            source: 'orca',
            matchedBy: entry.matchedBy,
            taskId: entry.task.taskId,
            ...(entry.task.dispatchId ? { dispatchId: entry.task.dispatchId } : {}),
            ...(entry.task.retryOf ? { followUpOf: entry.task.retryOf } : {}),
            ...(entry.task.agent ? { agent: entry.task.agent } : {}),
            ...(entry.task.model ? { model: entry.task.model } : {}),
            ...(event.policyVersion ? { policyVersion: event.policyVersion } : {}),
            ...(entry.task.title
              ? { note: sanitizeText(entry.task.title, INTENT_EVENT_PROMPT_CHARS) }
              : {}),
            dedupeKey: `disp:${eventId}:${entry.task.taskId}`
          })
        }
        if (!status) continue
        const previous = [...feedback].reverse().find((item) => item.kind === 'dispatchResult')
        if (
          previous?.status === status &&
          previous.attempts === entries.length &&
          previous.taskId === last.task.taskId
        )
          continue
        this.events.addFeedbackChecked({
          type: 'feedback',
          id: eventId,
          at: this.now(),
          kind: 'dispatchResult',
          source: 'orca',
          taskId: last.task.taskId,
          ...(last.task.dispatchId ? { dispatchId: last.task.dispatchId } : {}),
          status,
          attempts: entries.length,
          ...(last.task.completedAt !== undefined ? { settledAt: last.task.completedAt } : {}),
          dedupeKey: `res:${eventId}:${last.task.taskId}:${status}:${entries.length}`
        })
      }

      // 3. 清理已归属的旧未关联项，并幂等记录新的可观测未归属任务
      const beforeUnlinked = JSON.stringify(this.evolveState.unlinked)
      this.evolveState.unlinked = this.evolveState.unlinked.filter(
        (item) =>
          !(item.taskId && resolvedTaskIds.has(item.taskId)) &&
          !(item.dispatchId && resolvedDispatchIds.has(item.dispatchId))
      )
      for (const item of reconciled.unlinked) {
        const index = this.evolveState.unlinked.findIndex(
          (existing) =>
            existing.key === item.key ||
            (item.taskId && existing.taskId === item.taskId) ||
            (item.dispatchId && existing.dispatchId === item.dispatchId)
        )
        if (index >= 0) {
          this.evolveState.unlinked[index] = {
            ...this.evolveState.unlinked[index],
            ...item,
            at: this.evolveState.unlinked[index].at,
            updatedAt: item.updatedAt
          }
        } else {
          this.evolveState.unlinked.push(item)
        }
      }
      if (JSON.stringify(this.evolveState.unlinked) !== beforeUnlinked) evolveChanged = true
      if (evolveChanged) this.saveEvolve()
    } catch (error) {
      this.log(`同步 Orca 派发结果失败：${(error as Error).message}`)
    } finally {
      this.syncing = false
    }
  }

  async testOnce(modelId: string, prompt: string): Promise<IntentTestResult> {
    const endpoint = this.endpointById(modelId)
    try {
      const outcome = await this.classify(endpoint, prompt)
      return {
        classification: outcome.classification,
        latencyMs: outcome.latencyMs,
        rawText: outcome.rawText,
        // 页面测试按「在 Orca 里的 Claude Code」演示建议的样子
        advice: decideFromClassification(this.config, outcome.classification, {
          host: 'claude',
          inOrca: true,
          latencyMs: outcome.latencyMs,
          modelLabel: this.label(endpoint)
        })
      }
    } catch (error) {
      return {
        classification: null,
        latencyMs: 0,
        rawText: error instanceof IntentClassifyError ? error.rawText : '',
        error: (error as Error).message,
        advice: null
      }
    }
  }

  async benchmark(
    modelIds: string[],
    repeat: number,
    onProgress?: (progress: IntentBenchProgress) => void
  ): Promise<IntentBenchResult> {
    if (this.benchmarking) throw new IntentRouterError('已有一轮批量测试在跑')
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > INTENT_ROUTER_BENCH_MAX_REPEAT)
      throw new IntentRouterError(`重复次数必须是 1 到 ${INTENT_ROUTER_BENCH_MAX_REPEAT}`)
    if (!this.config.testCases.length) throw new IntentRouterError('测试集为空')
    const endpoints = [...new Set(modelIds)].map((id) => this.endpointById(id))
    if (!endpoints.length) throw new IntentRouterError('至少选一个模型')
    this.benchmarking = true
    try {
      return await runBenchmark({
        endpoints,
        testCases: this.config.testCases,
        repeat,
        onProgress,
        // 批量对比只比模型本身：不带示例记忆，避免测试集里标注过的样本直接给出答案
        classify: async (endpoint, prompt) => {
          const outcome = await this.classify(endpoint, prompt, false)
          return { intent: outcome.classification.intent, latencyMs: outcome.latencyMs }
        }
      })
    } finally {
      this.benchmarking = false
    }
  }

  async fetchModels(input: IntentModelEndpointInput): Promise<string[]> {
    // 借用保存时的校验；apiKey 未传时沿用同 id 已保存端点的密钥。结果不落盘
    let endpoint: IntentModelEndpoint
    try {
      endpoint = mergeIntentConfig(this.config, {
        models: [{ ...input, model: input.model || '-' }]
      }).models[0]
    } catch (error) {
      throw new IntentRouterError((error as Error).message)
    }
    try {
      return await listModels(endpoint, resolveApiKey(endpoint, this.options.kiroConfigPath()))
    } catch (error) {
      throw new IntentRouterError(`拉取模型列表失败：${(error as Error).message}`)
    }
  }

  /** 列出本机反代与 Magpie 网关的可用模型；只读，不落盘 */
  discover(): Promise<IntentDiscoveredSource[]> {
    return discoverSources({
      kiroConfigPath: this.options.kiroConfigPath(),
      magpieGatewayPath: this.options.magpieGatewayPath,
      ...(this.options.discoverTimeoutMs ? { timeoutMs: this.options.discoverTimeoutMs } : {})
    })
  }

  private ensureToken(): void {
    const file = join(this.options.homeDir, INTENT_ROUTER_TOKEN_FILE)
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim()
      if (value.length >= TOKEN_BYTES) {
        chmodSync(file, 0o600)
        this.token = value
        return
      }
    }
    this.token = randomBytes(TOKEN_BYTES).toString('hex')
    writePrivate(file, `${this.token}\n`)
  }

  private writeEndpoint(): void {
    const file = join(this.options.homeDir, INTENT_ROUTER_ENDPOINT_FILE)
    writePrivate(
      file,
      `${JSON.stringify({ port: this.config.port, hookTimeoutMs: this.config.timeoutMs + HOOK_TIMEOUT_SLACK_MS }, null, 2)}\n`
    )
  }

  /** 内置脚本有变化才覆盖，权限固定为 0755 */
  private installHook(): void {
    const source = this.options.hookSource
    if (!source || !existsSync(source)) return
    const content = readFileSync(source, 'utf8')
    const target = this.hookPath
    if (existsSync(target) && readFileSync(target, 'utf8') === content) return
    writePrivate(target, content, 0o755)
  }

  /** 本机 JEV 跟随总开关和逐条识别：不识别就不占内存 */
  private async applyJevState(): Promise<void> {
    await this.jev.apply(
      this.config.enabled && this.config.classifyEnabled && this.config.jevEnabled,
      this.config.jevPort
    )
  }

  private async applyServerState(): Promise<void> {
    if (!this.config.enabled) {
      await this.closeServer()
      return
    }
    if (this.server && this.listeningPort === this.config.port) return
    await this.closeServer()
    await this.listen(this.config.port)
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => void this.handle(req, res))
      server.once('error', (error: NodeJS.ErrnoException) => {
        this.serverError =
          error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : `监听失败：${error.message}`
        this.log(this.serverError)
        this.server = null
        this.listeningPort = null
        resolve()
      })
      server.listen(port, '127.0.0.1', () => {
        this.server = server
        this.listeningPort = port
        this.serverError = null
        resolve()
      })
    })
  }

  private closeServer(): Promise<void> {
    const server = this.server
    this.server = null
    this.listeningPort = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => server.close(() => resolve()))
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers[INTENT_ROUTER_TOKEN_HEADER]
    if (typeof header !== 'string' || !this.token) return false
    const given = Buffer.from(header)
    const expected = Buffer.from(this.token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      })
      res.end(JSON.stringify(body))
    }
    // 浏览器页面发来的请求一律拒绝：只服务本机 hook
    if (req.headers.origin) return send(403, { error: 'forbidden' })
    const path = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && path === INTENT_ROUTER_HEALTH_PATH)
      return send(200, { ok: true, enabled: this.config.enabled })
    const known = [
      INTENT_ROUTER_ROUTE_PATH,
      INTENT_ROUTER_FEEDBACK_PATH,
      INTENT_ROUTER_DECISION_PATH,
      INTENT_ROUTER_CASE_PATH,
      INTENT_ROUTER_PROPOSAL_PATH
    ]
    if (!known.includes(path)) return send(404, { error: 'notFound' })
    if (req.method !== 'POST') return send(405, { error: 'methodNotAllowed' })
    if (!this.authorized(req)) return send(401, { error: 'unauthorized' })
    let body: unknown
    try {
      body = JSON.parse(await readBody(req))
    } catch (error) {
      return send((error as Error).message === 'tooLarge' ? 413 : 400, { error: 'invalidRequest' })
    }
    try {
      if (path === INTENT_ROUTER_FEEDBACK_PATH) {
        this.recordFeedback(parseFeedbackRequest(body))
        return send(200, { ok: true })
      }
      if (path === INTENT_ROUTER_DECISION_PATH) {
        return send(200, this.recordDecision(parseDecisionRequest(body)))
      }
      if (path === INTENT_ROUTER_CASE_PATH) {
        const snap = this.saveLearningCase(body as IntentLearningCaseInput)
        return send(200, { ok: true, caseId: snap.cases[0]?.id ?? null })
      }
      if (path === INTENT_ROUTER_PROPOSAL_PATH) {
        const connection = new AbortController()
        if (res.destroyed) connection.abort()
        res.once('close', () => {
          if (!res.writableEnded) connection.abort()
        })
        const { proposal, changed } = await this.submitProposal(
          parseProposalRequest(body),
          connection.signal
        )
        if (res.destroyed) return
        return send(200, {
          ok: true,
          proposalId: proposal.id,
          intents: proposal.intents.length,
          deltas: proposal.deltas?.length ?? 0,
          status: proposal.status,
          evalStatus: proposal.evaluation?.status ?? null,
          blockedReasons: proposal.evaluation?.blockedReasons ?? [],
          changed
        })
      }
      return send(200, await this.route(parseRouteRequest(body)))
    } catch (error) {
      if (error instanceof IntentRouterError) return send(400, { error: error.message })
      this.log(`请求处理失败：${(error as Error).message}`)
      return send(500, { error: 'internal' })
    }
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      // 超限后只读不存：req.destroy() 会连带关掉响应用的 socket，413 就发不出去了
      if (size > INTENT_ROUTER_BODY_LIMIT) return
      size += chunk.length
      if (size > INTENT_ROUTER_BODY_LIMIT) {
        chunks.length = 0
        reject(new Error('tooLarge'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function parseRouteRequest(value: unknown): IntentRouteRequest {
  const raw = value as Partial<IntentRouteRequest> | null
  if (!raw || typeof raw.prompt !== 'string') throw new IntentRouterError('invalidRequest')
  const host: IntentHost = (INTENT_HOSTS as readonly string[]).includes(raw.host as string)
    ? (raw.host as IntentHost)
    : 'unknown'
  const sampleSource =
    typeof raw.sampleSource === 'string' &&
    (INTENT_SAMPLE_SOURCES as readonly string[]).includes(raw.sampleSource)
      ? (raw.sampleSource as IntentSampleSource)
      : undefined
  return {
    prompt: raw.prompt,
    host,
    inOrca: raw.inOrca === true,
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    ...(typeof raw.session === 'string' && raw.session ? { session: raw.session } : {}),
    ...(typeof raw.terminal === 'string' && ORCA_ID.test(raw.terminal)
      ? { terminal: raw.terminal }
      : {}),
    ...(typeof raw.pane === 'string' && raw.pane.trim()
      ? { pane: raw.pane.trim().slice(0, 128) }
      : {}),
    ...(typeof raw.orcaRunId === 'string' && ORCA_ID.test(raw.orcaRunId)
      ? { orcaRunId: raw.orcaRunId }
      : {}),
    ...(sampleSource ? { sampleSource } : {}),
    ...(typeof raw.context === 'string'
      ? { context: raw.context.slice(-INTENT_ROUTE_CONTEXT_CHARS) }
      : {})
  }
}

const SHORT_ID = /^[a-z0-9]{6,16}$/
const ORCA_ID = /^[A-Za-z0-9_-]{1,64}$/
const DELIVERY_MODES: readonly IntentDispatchDeliveryMode[] = [
  'follow_up',
  'reopened',
  'started_fresh'
]

export function parseFeedbackRequest(value: unknown): IntentFeedbackRequest {
  const raw = value as Record<string, unknown> | null
  if (!raw || typeof raw.id !== 'string' || !SHORT_ID.test(raw.id))
    throw new IntentRouterError('建议编号无效')
  if (raw.kind !== 'answer' && raw.kind !== 'dispatched')
    throw new IntentRouterError('反馈类型无效')
  const source = raw.source === 'hook' ? 'hook' : 'command'
  const result: IntentFeedbackRequest = { id: raw.id, kind: raw.kind, source }
  if (raw.kind === 'answer') {
    const choice = typeof raw.choice === 'string' ? parseChoice(raw.choice) : null
    if (!choice || !(INTENT_CHOICES as readonly string[]).includes(choice))
      throw new IntentRouterError('选择无效，应为 self 或 agent id')
    result.choice = choice
    if (typeof raw.model === 'string' && raw.model.trim())
      result.model = raw.model.trim().slice(0, 200)
  }
  if (typeof raw.agent === 'string' && (INTENT_AGENTS as readonly string[]).includes(raw.agent))
    result.agent = raw.agent as IntentAgent
  if (typeof raw.dispatchId === 'string' && ORCA_ID.test(raw.dispatchId))
    result.dispatchId = raw.dispatchId
  if (typeof raw.taskId === 'string' && ORCA_ID.test(raw.taskId)) result.taskId = raw.taskId
  if (typeof raw.followUpOf === 'string' && ORCA_ID.test(raw.followUpOf))
    result.followUpOf = raw.followUpOf
  if (typeof raw.policyId === 'string' && ORCA_ID.test(raw.policyId)) result.policyId = raw.policyId
  if (raw.kind === 'dispatched' && !result.dispatchId && !result.taskId && !result.followUpOf)
    throw new IntentRouterError('派发回报缺少 dispatchId、taskId 或 followUpOf')
  return result
}

export function parseDecisionRequest(value: unknown): IntentDecisionRequest {
  const raw = value as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object') throw new IntentRouterError('决策上报参数无效')
  const intendedAction: IntentRecordedAction =
    typeof raw.intendedAction === 'string' &&
    (INTENT_RECORDED_ACTIONS as readonly string[]).includes(raw.intendedAction)
      ? (raw.intendedAction as IntentRecordedAction)
      : 'unknown'
  const source = raw.source === 'hook' ? 'hook' : 'command'
  const result: IntentDecisionRequest = { source, intendedAction }
  if (typeof raw.id === 'string' && SHORT_ID.test(raw.id)) result.id = raw.id
  if (typeof raw.session === 'string' && raw.session.trim())
    result.session = raw.session.trim().slice(0, SESSION_CHARS)
  if (typeof raw.host === 'string' && (INTENT_HOSTS as readonly string[]).includes(raw.host))
    result.host = raw.host as IntentHost
  if (typeof raw.cwd === 'string' && raw.cwd.trim()) result.cwd = raw.cwd.trim().slice(0, 512)
  if (typeof raw.terminal === 'string' && ORCA_ID.test(raw.terminal)) result.terminal = raw.terminal
  if (typeof raw.pane === 'string' && raw.pane.trim()) result.pane = raw.pane.trim().slice(0, 128)
  if (typeof raw.dispatched === 'boolean') result.dispatched = raw.dispatched
  if (typeof raw.agent === 'string' && (INTENT_AGENTS as readonly string[]).includes(raw.agent))
    result.agent = raw.agent as IntentAgent
  if (typeof raw.model === 'string' && raw.model.trim())
    result.model = raw.model.trim().slice(0, 200)
  if (typeof raw.effort === 'string' && (INTENT_EFFORTS as readonly string[]).includes(raw.effort))
    result.effort = raw.effort
  if (typeof raw.taskId === 'string' && ORCA_ID.test(raw.taskId)) result.taskId = raw.taskId
  if (typeof raw.dispatchId === 'string' && ORCA_ID.test(raw.dispatchId))
    result.dispatchId = raw.dispatchId
  if (typeof raw.followUpOf === 'string' && ORCA_ID.test(raw.followUpOf))
    result.followUpOf = raw.followUpOf
  if (
    typeof raw.delivery === 'string' &&
    (DELIVERY_MODES as readonly string[]).includes(raw.delivery)
  ) {
    result.delivery = raw.delivery as IntentDispatchDeliveryMode
  }
  if (typeof raw.policyVersion === 'string' && ORCA_ID.test(raw.policyVersion))
    result.policyVersion = raw.policyVersion
  if (typeof raw.policyId === 'string' && ORCA_ID.test(raw.policyId)) result.policyId = raw.policyId
  if (typeof raw.title === 'string' && raw.title.trim())
    result.title = raw.title.trim().slice(0, 200)
  if (typeof raw.reason === 'string' && raw.reason.trim())
    result.reason = raw.reason.trim().slice(0, 200)
  if (typeof raw.launchError === 'string' && raw.launchError.trim())
    result.launchError = raw.launchError.trim().slice(0, 200)
  if (typeof raw.at === 'number' && Number.isFinite(raw.at) && raw.at > 0) result.at = raw.at
  return result
}

function parsePolicyDeltas(
  rawDeltas: unknown[],
  baseIntents: IntentPolicy[] | null
): IntentPolicyDelta[] {
  const baseById = baseIntents ? new Map(baseIntents.map((item) => [item.id, item])) : null
  const parsed: IntentPolicyDelta[] = []
  for (const item of rawDeltas) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new IntentRouterError('deltas 条目格式无效')
    const rec = item as Record<string, unknown>
    const op = rec.op
    if (op !== 'update' && op !== 'add' && op !== 'remove')
      throw new IntentRouterError('delta.op 必须是 update、add 或 remove')
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (!id || !ORCA_ID.test(id)) throw new IntentRouterError('delta.id 无效')
    const base =
      rec.base && typeof rec.base === 'object' ? validatePolicies([rec.base])[0] : baseById?.get(id)
    const after =
      rec.after && typeof rec.after === 'object' ? validatePolicies([rec.after])[0] : undefined
    if ((op === 'update' || op === 'add') && !after)
      throw new IntentRouterError(`delta(${id}) 缺少 after`)
    if (after && after.id !== id) throw new IntentRouterError(`delta(${id}) 的 id 不一致`)
    parsed.push({
      op,
      id,
      ...(base ? { base } : {}),
      ...(after ? { after } : {}),
      ...(typeof rec.reason === 'string' && rec.reason.trim()
        ? { reason: sanitizeText(rec.reason, 160) }
        : {})
    })
  }
  return parsed
}

function parseLearningCaseInput(
  value: unknown,
  intents: IntentPolicy[]
): {
  id?: string
  eventId?: string
  sampleSource?: IntentSampleSource
  host?: IntentHost
  inOrca?: boolean
  promptSummary?: string
  preContext: IntentPreContextTag[]
  preContextNote?: string
  actualAction?: IntentRecordedAction
  expectedAction: IntentRecordedAction
  expectedPolicyId?: string | null
  expectedAgent?: IntentAgent | null
  expectedModel?: string
  deliveryOutcome: IntentDeliveryOutcome
  counterExample?: IntentLearningCounterExample
  split?: 'train' | 'holdout'
  note?: string
} {
  const raw = value as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new IntentRouterError('学习案例参数无效')
  if (
    typeof raw.expectedAction !== 'string' ||
    !(INTENT_RECORDED_ACTIONS as readonly string[]).includes(raw.expectedAction)
  ) {
    throw new IntentRouterError('期望动作无效')
  }
  const deliveryOutcome: IntentDeliveryOutcome =
    typeof raw.deliveryOutcome === 'string' &&
    (INTENT_DELIVERY_OUTCOMES as readonly string[]).includes(raw.deliveryOutcome)
      ? (raw.deliveryOutcome as IntentDeliveryOutcome)
      : 'unknown'
  const preContext: IntentPreContextTag[] = Array.isArray(raw.preContext)
    ? [
        ...new Set(
          raw.preContext.filter(
            (tag): tag is IntentPreContextTag =>
              typeof tag === 'string' &&
              (INTENT_PRE_CONTEXT_TAGS as readonly string[]).includes(tag)
          )
        )
      ]
    : []
  const knownPolicies = new Set(intents.map((item) => item.id))
  const expectedPolicyId =
    typeof raw.expectedPolicyId === 'string' && knownPolicies.has(raw.expectedPolicyId)
      ? raw.expectedPolicyId
      : null
  const expectedAgent =
    typeof raw.expectedAgent === 'string' &&
    (INTENT_AGENTS as readonly string[]).includes(raw.expectedAgent)
      ? (raw.expectedAgent as IntentAgent)
      : null
  let counterExample: IntentLearningCounterExample | undefined
  if (
    raw.counterExample &&
    typeof raw.counterExample === 'object' &&
    !Array.isArray(raw.counterExample)
  ) {
    const ce = raw.counterExample as Record<string, unknown>
    const cePrompt = typeof ce.promptSummary === 'string' ? sanitizeText(ce.promptSummary, 200) : ''
    const ceAction =
      typeof ce.expectedAction === 'string' &&
      (INTENT_RECORDED_ACTIONS as readonly string[]).includes(ce.expectedAction)
        ? (ce.expectedAction as IntentRecordedAction)
        : 'self'
    if (cePrompt) {
      counterExample = {
        promptSummary: cePrompt,
        preContext: Array.isArray(ce.preContext)
          ? ce.preContext.filter(
              (tag): tag is IntentPreContextTag =>
                typeof tag === 'string' &&
                (INTENT_PRE_CONTEXT_TAGS as readonly string[]).includes(tag)
            )
          : [],
        ...(typeof ce.preContextNote === 'string' && ce.preContextNote.trim()
          ? { preContextNote: sanitizeText(ce.preContextNote, 120) }
          : {}),
        expectedAction: ceAction,
        ...(typeof ce.expectedAgent === 'string' &&
        (INTENT_AGENTS as readonly string[]).includes(ce.expectedAgent)
          ? { expectedAgent: ce.expectedAgent as IntentAgent }
          : {}),
        ...(typeof ce.note === 'string' && ce.note.trim()
          ? { note: sanitizeText(ce.note, 120) }
          : {})
      }
    }
  }
  return {
    ...(typeof raw.id === 'string' && ORCA_ID.test(raw.id) ? { id: raw.id } : {}),
    ...(typeof raw.eventId === 'string' && SHORT_ID.test(raw.eventId)
      ? { eventId: raw.eventId }
      : {}),
    ...(typeof raw.sampleSource === 'string' &&
    (INTENT_SAMPLE_SOURCES as readonly string[]).includes(raw.sampleSource)
      ? { sampleSource: raw.sampleSource as IntentSampleSource }
      : {}),
    ...(typeof raw.host === 'string' && (INTENT_HOSTS as readonly string[]).includes(raw.host)
      ? { host: raw.host as IntentHost }
      : {}),
    ...(typeof raw.inOrca === 'boolean' ? { inOrca: raw.inOrca } : {}),
    ...(typeof raw.promptSummary === 'string' ? { promptSummary: raw.promptSummary } : {}),
    preContext,
    ...(typeof raw.preContextNote === 'string' && raw.preContextNote.trim()
      ? { preContextNote: raw.preContextNote }
      : {}),
    ...(typeof raw.actualAction === 'string' &&
    (INTENT_RECORDED_ACTIONS as readonly string[]).includes(raw.actualAction)
      ? { actualAction: raw.actualAction as IntentRecordedAction }
      : {}),
    expectedAction: raw.expectedAction as IntentRecordedAction,
    expectedPolicyId,
    expectedAgent,
    ...(typeof raw.expectedModel === 'string' && raw.expectedModel.trim()
      ? { expectedModel: raw.expectedModel }
      : {}),
    deliveryOutcome,
    ...(counterExample ? { counterExample } : {}),
    ...(raw.split === 'train' || raw.split === 'holdout' ? { split: raw.split } : {}),
    ...(typeof raw.note === 'string' && raw.note.trim() ? { note: raw.note } : {})
  }
}

export function parseProposalRequest(value: unknown): IntentProposalRequest {
  const raw = value as Record<string, unknown> | null
  if (!raw || (!Array.isArray(raw.intents) && !Array.isArray(raw.deltas)))
    throw new IntentRouterError('提案缺少 intents 或 deltas')
  // 有意忽略任何作者自报的 evaluation / approved / verdict 字段
  return {
    tag: typeof raw.tag === 'string' && SHORT_ID.test(raw.tag) ? raw.tag : null,
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    basePolicyVersion:
      typeof raw.basePolicyVersion === 'string' && ORCA_ID.test(raw.basePolicyVersion)
        ? raw.basePolicyVersion
        : null,
    ...(Array.isArray(raw.intents) ? { intents: raw.intents } : {}),
    ...(Array.isArray(raw.deltas) ? { deltas: raw.deltas } : {})
  }
}
