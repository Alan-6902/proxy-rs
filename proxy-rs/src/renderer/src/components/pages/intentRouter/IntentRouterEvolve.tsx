import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Bot,
  Check,
  Copy,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X
} from 'lucide-react'
import { Badge, Button, Input, Select } from '../../ui'
import type { IpcResult } from '../../../../../shared/ipcResult'
import {
  INTENT_AGENTS,
  INTENT_DELIVERY_OUTCOMES,
  INTENT_EVOLVE_SCHEDULES,
  INTENT_PRE_CONTEXT_TAGS,
  INTENT_RECORDED_ACTIONS,
  INTENT_SAMPLE_SOURCES,
  isEvolveRunActive,
  type IntentAgent,
  type IntentDeliveryOutcome,
  type IntentEvolveRun,
  type IntentEvolveSchedule,
  type IntentEvolveSnapshot,
  type IntentLedgerEntry,
  type IntentPolicy,
  type IntentPolicyDelta,
  type IntentPreContextTag,
  type IntentProposal,
  type IntentRecordedAction,
  type IntentReviewSampleItem,
  type IntentRouterApi,
  type IntentRouterConfigInput,
  type IntentRouterConfigView,
  type IntentRouterSnapshot,
  type IntentSampleSource
} from '../../../../../shared/intentRouter'
import { dateTime, type Translate } from './format'
import { AgentCatalogRefresh, ModelPicker, Section } from './parts'

/** 有复盘还没结束时，自动刷新进化记录的间隔 */
const ACTIVE_RUN_REFRESH_MS = 20_000

/** 「立即复盘」这次点击的进度：派发要十来秒，进度显示在按钮上，结果显示在按钮旁 */
type StartState = { phase: 'starting' } | { phase: 'started' } | { phase: 'failed'; error: string }

interface WorkerDraft {
  agent: IntentAgent
  model: string
  effort: string
  worktree: string
  schedule: IntentEvolveSchedule
}

interface CaseDraft {
  eventId: string
  sampleSource: IntentSampleSource
  preContext: IntentPreContextTag[]
  preContextNote: string
  expectedAction: IntentRecordedAction
  expectedAgent: string
  deliveryOutcome: IntentDeliveryOutcome
  counterPrompt: string
  counterAction: IntentRecordedAction
  note: string
}

function workerFromConfig(config: IntentRouterConfigView): WorkerDraft {
  return {
    agent: config.evolveAgent,
    model: config.evolveModel,
    effort: config.evolveEffort,
    worktree: config.evolveWorktree,
    schedule: config.evolveSchedule
  }
}

/** 一条台账改动前后的差异：逐条列出变了的字段 */
function LedgerDiff({ entry, s }: { entry: IntentLedgerEntry; s: Translate }): React.JSX.Element {
  const before = new Map(entry.before.map((item) => [item.id, item]))
  const after = new Map(entry.after.map((item) => [item.id, item]))
  const fields: Array<keyof IntentPolicy> = [
    'label',
    'description',
    'agent',
    'model',
    'effort',
    'dispatchSmall',
    'note'
  ]
  const rows: React.JSX.Element[] = []
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id)
    const next = after.get(id)
    if (!old || !next) {
      rows.push(
        <li key={id}>
          <Badge variant={next ? 'success' : 'destructive'}>
            {s(next ? 'diffAdded' : 'diffRemoved')}
          </Badge>{' '}
          <strong>{(next ?? old)?.label}</strong>
        </li>
      )
      continue
    }
    const changed = fields.filter((field) => old[field] !== next[field])
    if (!changed.length) continue
    rows.push(
      <li key={id} className="space-y-0.5">
        <strong>{old.label}</strong>
        {changed.map((field) => (
          <div key={field} className="pl-3">
            <span className="text-muted-foreground">{field}：</span>
            <span className="line-through opacity-60">{String(old[field] ?? '') || '—'}</span>
            {' → '}
            <span>{String(next[field] ?? '') || '—'}</span>
          </div>
        ))}
      </li>
    )
  }
  return <ul className="space-y-1.5 text-xs">{rows}</ul>
}

/** 候选提案按行增量预览 */
function DeltaDiff({
  deltas,
  s
}: {
  deltas: IntentPolicyDelta[]
  s: Translate
}): React.JSX.Element {
  const fields: Array<keyof IntentPolicy> = [
    'label',
    'description',
    'agent',
    'model',
    'effort',
    'dispatchSmall',
    'note'
  ]
  return (
    <ul className="space-y-1.5 text-xs">
      {deltas.map((delta) => {
        if (delta.op !== 'update' || !delta.base || !delta.after) {
          return (
            <li key={`${delta.op}:${delta.id}`}>
              <Badge variant={delta.op === 'add' ? 'success' : 'destructive'}>
                {s(delta.op === 'add' ? 'diffAdded' : 'diffRemoved')}
              </Badge>{' '}
              <strong>{(delta.after ?? delta.base)?.label ?? delta.id}</strong>
            </li>
          )
        }
        const changed = fields.filter((field) => delta.base?.[field] !== delta.after?.[field])
        return (
          <li key={`update:${delta.id}`} className="space-y-0.5">
            <strong>{delta.after.label || delta.id}</strong>
            {changed.map((field) => (
              <div key={field} className="pl-3">
                <span className="text-muted-foreground">{field}：</span>
                <span className="line-through opacity-60">
                  {String(delta.base?.[field] ?? '') || '—'}
                </span>
                {' → '}
                <span>{String(delta.after?.[field] ?? '') || '—'}</span>
              </div>
            ))}
          </li>
        )
      })}
    </ul>
  )
}

interface EvolveRecord {
  at: number
  run: IntentEvolveRun | null
  entries: IntentLedgerEntry[]
}

/** 每次复盘一条，带上它产生的台账改动；没有对应复盘的旧台账（含回滚）单独成条 */
function buildRecords(runs: IntentEvolveRun[], ledger: IntentLedgerEntry[]): EvolveRecord[] {
  const runIds = new Set(runs.map((run) => run.id))
  const records: EvolveRecord[] = runs.map((run) => ({
    at: run.at,
    run,
    entries: ledger.filter((entry) => entry.runId === run.id)
  }))
  for (const entry of ledger)
    if (!entry.runId || !runIds.has(entry.runId))
      records.push({ at: entry.at, run: null, entries: [entry] })
  return records.sort((a, b) => b.at - a.at)
}

function CandidateCard({
  proposal,
  s,
  busy,
  onEvaluate,
  onApply,
  onDismiss
}: {
  proposal: IntentProposal
  s: Translate
  busy: boolean
  onEvaluate: () => void
  onApply: () => void
  onDismiss: () => void
}): React.JSX.Element {
  const evaluation = proposal.evaluation
  const evalStatus = evaluation?.status ?? 'unevaluated'
  const divergent = (evaluation?.cases ?? []).filter(
    (item) =>
      item.oldDecision.action !== item.candidateDecision.action ||
      item.oldDecision.agent !== item.candidateDecision.agent ||
      item.verdict === 'improved' ||
      item.verdict === 'regressed' ||
      item.verdict === 'counter_example_violated'
  )
  return (
    <div className="space-y-2 rounded-xl border border-border/70 bg-muted/10 px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="tabular-nums text-muted-foreground">{dateTime(proposal.at)}</span>
        <Badge
          variant={
            evalStatus === 'passed'
              ? 'success'
              : evalStatus === 'blocked'
                ? 'destructive'
                : 'outline'
          }
        >
          {s(`evalStatus.${evalStatus}`)}
        </Badge>
        {proposal.basePolicyVersion && (
          <Badge variant="outline">
            {s('evalBaseVersion', { version: proposal.basePolicyVersion })}
          </Badge>
        )}
        {evaluation?.judgeLabel && (
          <span className="font-mono text-muted-foreground">{evaluation.judgeLabel}</span>
        )}
        <span className="ml-auto flex gap-1.5">
          <Button size="sm" variant="outline" disabled={busy} onClick={onEvaluate}>
            <ShieldCheck className="size-3.5" />
            {s('evalRevalidate')}
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={onApply}>
            <Check className="size-3.5" />
            {s('evalApply')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onDismiss}>
            <X className="size-3.5" />
            {s('evalDismiss')}
          </Button>
        </span>
      </div>
      <p className="text-sm font-medium">{proposal.summary || proposal.id}</p>
      {evaluation && evaluation.conflictIds.length > 0 && (
        <p className="text-xs text-destructive">
          {s('evalConflictWarning', { ids: evaluation.conflictIds.join('、') })}
        </p>
      )}
      {evaluation && evaluation.blockedReasons.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {evaluation.blockedReasons.map((reason) => (
            <Badge key={reason} variant="outline">
              {s(`blockReason.${reason}`)}
            </Badge>
          ))}
        </div>
      )}
      {evaluation && (
        <p className="text-xs tabular-nums text-muted-foreground">
          {s('evalSummaryLine', {
            total: evaluation.totalCases,
            holdout: evaluation.holdoutCases,
            noDispatch: evaluation.noDispatchCases,
            improved: evaluation.improved,
            regressed: evaluation.regressed,
            violations: evaluation.counterExampleViolations,
            unknown: evaluation.unknown
          })}
        </p>
      )}
      {proposal.deltas && proposal.deltas.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">{s('changesDetail')}</summary>
          <div className="mt-1">
            <DeltaDiff deltas={proposal.deltas} s={s} />
          </div>
        </details>
      )}
      {evaluation && evaluation.cases.length > 0 && (
        <details className="text-xs" open={divergent.length > 0}>
          <summary className="cursor-pointer text-muted-foreground">
            {s('evalDivergenceTitle', { diff: divergent.length, total: evaluation.cases.length })}
          </summary>
          <ul className="mt-1.5 space-y-1.5">
            {(divergent.length > 0 ? divergent : evaluation.cases).map((item) => (
              <li
                key={item.caseId}
                className="rounded-lg border border-border/50 bg-background/40 px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant={
                      item.verdict === 'improved' || item.verdict === 'unchanged_pass'
                        ? 'success'
                        : item.verdict === 'regressed' ||
                            item.verdict === 'counter_example_violated'
                          ? 'destructive'
                          : 'outline'
                    }
                  >
                    {s(`verdict.${item.verdict}`)}
                  </Badge>
                  {item.isHoldout && <Badge variant="secondary">{s('evalHoldoutBadge')}</Badge>}
                  {item.isCounterExample && (
                    <Badge variant="outline">{s('evalCounterBadge')}</Badge>
                  )}
                  <span className="text-muted-foreground">
                    {s('expected')}：{s(`recordedAction.${item.expectedAction}`)}
                  </span>
                  <span>
                    {s(`recordedAction.${item.oldDecision.action}`)} →{' '}
                    <strong>{s(`recordedAction.${item.candidateDecision.action}`)}</strong>
                  </span>
                </div>
                <p className="mt-0.5 text-muted-foreground">{item.promptSummary}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

export function EvolveTab({
  api,
  s,
  config,
  onSaveConfig,
  onIntentsChanged
}: {
  api: IntentRouterApi
  s: Translate
  config: IntentRouterConfigView
  onSaveConfig: (input: IntentRouterConfigInput) => Promise<IpcResult<IntentRouterSnapshot>>
  /** 意图表被改动后通知页面刷新快照 */
  onIntentsChanged: () => void
}): React.JSX.Element {
  const intents = config.intents
  const [data, setData] = useState<IntentEvolveSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [startState, setStartState] = useState<StartState | null>(null)
  const [worktrees, setWorktrees] = useState<string[] | null>(null)
  const [worker, setWorker] = useState<WorkerDraft>(() => workerFromConfig(config))
  const [editingCase, setEditingCase] = useState<CaseDraft | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const workerRef = useRef(worker)
  workerRef.current = worker
  const onSaveConfigRef = useRef(onSaveConfig)
  onSaveConfigRef.current = onSaveConfig
  const lastServerWorkerKeyRef = useRef(JSON.stringify(workerFromConfig(config)))
  const savingWorkerRef = useRef(false)
  const queuedWorkerRef = useRef<WorkerDraft | null>(null)

  const load = useCallback(async () => {
    const result = await api.evolve()
    if (result.success) setData(result.data)
    else setError(result.error)
  }, [api])
  useEffect(() => {
    void load()
  }, [load])

  // 复盘跑完要几分钟：没结束时定时重新读取，结果出来后自己显示出来
  const hasActiveRun = data?.runs.some(isEvolveRunActive) ?? false
  useEffect(() => {
    if (!hasActiveRun) return
    const timer = window.setInterval(() => void load(), ACTIVE_RUN_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [hasActiveRun, load])

  useEffect(() => {
    const incoming = workerFromConfig(config)
    const incomingKey = JSON.stringify(incoming)
    if (incomingKey === lastServerWorkerKeyRef.current) return
    lastServerWorkerKeyRef.current = incomingKey
    setWorker(incoming)
  }, [
    config,
    config.evolveAgent,
    config.evolveModel,
    config.evolveEffort,
    config.evolveWorktree,
    config.evolveSchedule
  ])

  const persistWorker = useCallback(
    async (next: WorkerDraft): Promise<void> => {
      if (savingWorkerRef.current) {
        queuedWorkerRef.current = next
        return
      }
      savingWorkerRef.current = true
      try {
        const result = await onSaveConfigRef.current({
          evolveAgent: next.agent,
          evolveModel: next.model,
          evolveEffort: next.effort,
          evolveWorktree: next.worktree,
          evolveSchedule: next.schedule
        })
        if (!result.success) {
          setError(result.error)
          return
        }
        lastServerWorkerKeyRef.current = JSON.stringify(workerFromConfig(result.data.config))
        setError(null)
        await load()
      } finally {
        savingWorkerRef.current = false
        const queued = queuedWorkerRef.current
        queuedWorkerRef.current = null
        if (queued) void persistWorker(queued)
      }
    },
    [load]
  )

  const updateWorker = useCallback(
    (patch: Partial<WorkerDraft>): void => {
      const next: WorkerDraft = { ...workerRef.current, ...patch }
      workerRef.current = next
      setWorker(next)
      void persistWorker(next)
    },
    [persistWorker]
  )

  useEffect(() => {
    if (!data?.orcaAvailable || worktrees) return
    void api.listWorktrees().then((result) => {
      if (result.success) {
        setWorktrees(result.data)
        if (!workerRef.current.worktree && result.data[0]) {
          updateWorker({ worktree: result.data[0] })
        }
      } else setError(result.error)
    })
  }, [api, data?.orcaAvailable, worktrees, updateWorker])

  const run = async (
    action: () => Promise<
      { success: true; data: IntentEvolveSnapshot } | { success: false; error: string }
    >,
    message?: string,
    changesIntents = false
  ): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await action()
      if (!result.success) {
        setError(result.error)
        return
      }
      setData(result.data)
      if (message) setNotice(message)
      if (changesIntents) onIntentsChanged()
    } finally {
      setBusy(false)
    }
  }

  const startWorker = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    setStartState({ phase: 'starting' })
    try {
      const result = await api.startEvolveWorker({
        agent: worker.agent,
        model: worker.model,
        effort: worker.effort,
        worktree: worker.worktree
      })
      if (result.success) setData(result.data)
      setStartState(
        result.success ? { phase: 'started' } : { phase: 'failed', error: result.error }
      )
    } catch (err) {
      setStartState({ phase: 'failed', error: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const openCorrection = (sample: IntentReviewSampleItem): void => {
    const existing = data?.cases.find((item) => item.eventId === sample.eventId)
    setEditingCase({
      eventId: sample.eventId,
      sampleSource: existing?.sampleSource ?? sample.sampleSource,
      preContext: existing?.preContext ?? sample.preContext,
      preContextNote: existing?.preContextNote ?? '',
      expectedAction: existing?.expectedAction ?? sample.expectedAction,
      expectedAgent: existing?.expectedAgent ?? '',
      deliveryOutcome: existing?.deliveryOutcome ?? sample.deliveryOutcome,
      counterPrompt: existing?.counterExample?.promptSummary ?? '',
      counterAction: existing?.counterExample?.expectedAction ?? 'self',
      note: existing?.note ?? ''
    })
  }

  const submitCase = async (): Promise<void> => {
    if (!editingCase) return
    await run(
      () =>
        api.saveLearningCase({
          eventId: editingCase.eventId,
          sampleSource: editingCase.sampleSource,
          preContext: editingCase.preContext,
          preContextNote: editingCase.preContextNote || undefined,
          expectedAction: editingCase.expectedAction,
          expectedAgent: (editingCase.expectedAgent || null) as IntentAgent | null,
          deliveryOutcome: editingCase.deliveryOutcome,
          counterExample: editingCase.counterPrompt.trim()
            ? {
                promptSummary: editingCase.counterPrompt.trim(),
                preContext: [],
                expectedAction: editingCase.counterAction
              }
            : null,
          note: editingCase.note || undefined
        }),
      s('caseSaved')
    )
    setEditingCase(null)
  }

  const copyMarkdown = (id: string, text: string): void => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id)
      setTimeout(() => setCopiedId(null), 1500)
    })
  }

  const canDispatch = Boolean(data?.orcaAvailable && worker.worktree)
  const labels = new Map(intents.map((item) => [item.id, item.label]))
  const candidates = (data?.proposals ?? []).filter(
    (item) => item.status === 'candidate' || item.status === 'pending'
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">{s('evolveHelp')}</p>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
          <RefreshCw className="size-4" />
          {s('refresh')}
        </Button>
      </div>
      {notice && <p className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</p>}
      {error && <p className="text-sm text-destructive">{error}</p>}

      {data && (
        <Section
          title={s('overviewTitle')}
          help={s('overviewHelp')}
          actions={
            <Badge variant="outline">
              {s('policyVersionLabel', { version: data.policyVersion })}
            </Badge>
          }
        >
          <div className="flex flex-wrap gap-1.5 text-xs">
            <Badge variant="secondary">
              {s('sampleTotal', { count: data.overview.samples.total })}
            </Badge>
            <Badge variant="success">
              {s('sampleBusiness', { count: data.overview.samples.business })}
            </Badge>
            <Badge variant="outline">
              {s('sampleIsolated', {
                probe: data.overview.samples.probe,
                maintenance: data.overview.samples.maintenance
              })}
            </Badge>
            <Badge variant="outline">
              {s('sampleUnknown', { count: data.overview.samples.unknown })}
            </Badge>
            <Badge
              variant={data.overview.attribution.unlinkedTasks > 0 ? 'destructive' : 'outline'}
            >
              {s('unlinkedCount', { count: data.overview.attribution.unlinkedTasks })}
            </Badge>
            <Badge variant="outline">
              {s('unknownDecisionCount', { count: data.overview.attribution.unknownDecision })}
            </Badge>
          </div>
          <div className="grid gap-2 text-xs sm:grid-cols-2">
            <div className="rounded-lg border border-border/60 bg-muted/10 px-3 py-2">
              <div className="font-medium">{s('routingTrackTitle')}</div>
              <p className="mt-0.5 tabular-nums text-muted-foreground">
                {s('routingTrackLine', {
                  labeled: data.overview.routing.labeledCases,
                  matched: data.overview.routing.matchedPreference,
                  corrected: data.overview.routing.corrected,
                  unknown: data.overview.routing.unknown
                })}
              </p>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/10 px-3 py-2">
              <div className="font-medium">{s('deliveryTrackTitle')}</div>
              <p className="mt-0.5 tabular-nums text-muted-foreground">
                {s('deliveryTrackLine', {
                  pending: data.overview.delivery.succeededExitPendingReview,
                  accepted: data.overview.delivery.acceptedFirstPass,
                  rework: data.overview.delivery.reworkQuality,
                  scope: data.overview.delivery.scopeChange,
                  env: data.overview.delivery.envFailure
                })}
              </p>
            </div>
          </div>

          <details
            className="text-xs"
            open={data.overview.reviewSamples.some((item) => item.needsReview)}
          >
            <summary className="cursor-pointer font-medium text-muted-foreground">
              {s('reviewSamplesTitle', { count: data.overview.reviewSamples.length })}
            </summary>
            {data.overview.reviewSamples.length === 0 ? (
              <p className="mt-1.5 text-muted-foreground">{s('reviewSamplesEmpty')}</p>
            ) : (
              <div className="mt-2 space-y-2">
                {data.overview.reviewSamples.map((sample) => {
                  const isEditing = editingCase?.eventId === sample.eventId
                  return (
                    <div
                      key={sample.eventId}
                      className="space-y-1.5 rounded-lg border border-border/60 bg-muted/10 px-2.5 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="tabular-nums text-muted-foreground">
                          {dateTime(sample.at)}
                        </span>
                        <Badge variant="outline">{sample.host}</Badge>
                        <Badge
                          variant={
                            sample.sampleSource === 'business'
                              ? 'success'
                              : sample.sampleSource === 'unknown'
                                ? 'outline'
                                : 'secondary'
                          }
                        >
                          {s(`sampleSource.${sample.sampleSource}`)}
                        </Badge>
                        <Badge variant="secondary">
                          {s(`recordedAction.${sample.intendedAction}`)}
                        </Badge>
                        {sample.taskOutcome && (
                          <Badge variant="outline">{sample.taskOutcome}</Badge>
                        )}
                        {sample.deliveryOutcome !== 'unknown' && (
                          <Badge variant="outline">
                            {s(`deliveryOutcome.${sample.deliveryOutcome}`)}
                          </Badge>
                        )}
                        {sample.followUpOf && (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            ↩ {sample.followUpOf}
                          </span>
                        )}
                        <span className="ml-auto flex items-center gap-1.5">
                          <Select
                            className="h-7 text-[11px]"
                            value={sample.sampleSource}
                            options={INTENT_SAMPLE_SOURCES.map((value) => ({
                              value,
                              label: s(`sampleSource.${value}`)
                            }))}
                            onChange={(next) =>
                              void run(() =>
                                api.updateSampleSource(sample.eventId, next as IntentSampleSource)
                              )
                            }
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              isEditing ? setEditingCase(null) : openCorrection(sample)
                            }
                          >
                            {s(isEditing ? 'closeForm' : 'correctAction')}
                          </Button>
                        </span>
                      </div>
                      <p className="text-foreground">{sample.promptSummary}</p>
                      {isEditing && editingCase && (
                        <div className="mt-2 space-y-2 rounded-lg border border-border bg-background/70 p-2.5">
                          <div className="space-y-1">
                            <span className="text-[11px] text-muted-foreground">
                              {s('preContextLabel')}
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {INTENT_PRE_CONTEXT_TAGS.map((tag) => {
                                const active = editingCase.preContext.includes(tag)
                                return (
                                  <button
                                    key={tag}
                                    type="button"
                                    className={`rounded-md border px-2 py-0.5 text-[11px] ${
                                      active
                                        ? 'border-primary bg-primary/15 text-primary'
                                        : 'border-border text-muted-foreground'
                                    }`}
                                    onClick={() =>
                                      setEditingCase((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              preContext: active
                                                ? prev.preContext.filter((t) => t !== tag)
                                                : [...prev.preContext, tag]
                                            }
                                          : null
                                      )
                                    }
                                  >
                                    {s(`preContext.${tag}`)}
                                  </button>
                                )
                              })}
                            </div>
                            <Input
                              className="h-7 text-xs"
                              value={editingCase.preContextNote}
                              placeholder={s('preContextNotePlaceholder')}
                              onChange={(event) =>
                                setEditingCase((prev) =>
                                  prev ? { ...prev, preContextNote: event.target.value } : null
                                )
                              }
                            />
                          </div>
                          <div className="grid gap-2 sm:grid-cols-3">
                            <label className="space-y-1">
                              <span className="text-[11px] text-muted-foreground">
                                {s('expectedActionLabel')}
                              </span>
                              <Select
                                value={editingCase.expectedAction}
                                options={INTENT_RECORDED_ACTIONS.map((value) => ({
                                  value,
                                  label: s(`recordedAction.${value}`)
                                }))}
                                onChange={(value) =>
                                  setEditingCase((prev) =>
                                    prev
                                      ? { ...prev, expectedAction: value as IntentRecordedAction }
                                      : null
                                  )
                                }
                              />
                            </label>
                            <label className="space-y-1">
                              <span className="text-[11px] text-muted-foreground">
                                {s('expectedAgentLabel')}
                              </span>
                              <Select
                                value={editingCase.expectedAgent}
                                options={[
                                  { value: '', label: '—' },
                                  ...INTENT_AGENTS.map((value) => ({ value, label: value }))
                                ]}
                                onChange={(value) =>
                                  setEditingCase((prev) =>
                                    prev ? { ...prev, expectedAgent: value } : null
                                  )
                                }
                              />
                            </label>
                            <label className="space-y-1">
                              <span className="text-[11px] text-muted-foreground">
                                {s('deliveryOutcomeLabel')}
                              </span>
                              <Select
                                value={editingCase.deliveryOutcome}
                                options={INTENT_DELIVERY_OUTCOMES.map((value) => ({
                                  value,
                                  label: s(`deliveryOutcome.${value}`)
                                }))}
                                onChange={(value) =>
                                  setEditingCase((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          deliveryOutcome: value as IntentDeliveryOutcome
                                        }
                                      : null
                                  )
                                }
                              />
                            </label>
                          </div>
                          <div className="grid gap-2 sm:grid-cols-3">
                            <Input
                              className="h-7 text-xs sm:col-span-2"
                              value={editingCase.counterPrompt}
                              placeholder={s('counterExamplePlaceholder')}
                              onChange={(event) =>
                                setEditingCase((prev) =>
                                  prev ? { ...prev, counterPrompt: event.target.value } : null
                                )
                              }
                            />
                            <Select
                              value={editingCase.counterAction}
                              options={INTENT_RECORDED_ACTIONS.filter((v) => v !== 'unknown').map(
                                (value) => ({
                                  value,
                                  label: `${s('counterActionLabel')}：${s(`recordedAction.${value}`)}`
                                })
                              )}
                              onChange={(value) =>
                                setEditingCase((prev) =>
                                  prev
                                    ? { ...prev, counterAction: value as IntentRecordedAction }
                                    : null
                                )
                              }
                            />
                          </div>
                          <div className="flex items-center gap-2">
                            <Input
                              className="h-7 flex-1 text-xs"
                              value={editingCase.note}
                              placeholder={s('caseNotePlaceholder')}
                              onChange={(event) =>
                                setEditingCase((prev) =>
                                  prev ? { ...prev, note: event.target.value } : null
                                )
                              }
                            />
                            <Button size="sm" disabled={busy} onClick={() => void submitCase()}>
                              {s('saveCase')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </details>

          {data.unlinked.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer font-medium text-muted-foreground">
                {s('unlinkedTitle', { count: data.unlinked.length })}
              </summary>
              <p className="mt-1 text-muted-foreground">{s('unlinkedHelp')}</p>
              <ul className="mt-1.5 space-y-1">
                {data.unlinked.map((item) => (
                  <li
                    key={item.key}
                    className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/50 bg-muted/10 px-2.5 py-1.5"
                  >
                    <span className="tabular-nums text-muted-foreground">{dateTime(item.at)}</span>
                    {item.taskId && <code className="font-mono">{item.taskId}</code>}
                    {item.dispatchId && <code className="font-mono">{item.dispatchId}</code>}
                    {item.status && <Badge variant="outline">{item.status}</Badge>}
                    <Badge variant="secondary">{s(`gapReason.${item.gapReason}`)}</Badge>
                    {item.titleSummary && (
                      <span className="text-muted-foreground">{item.titleSummary}</span>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </Section>
      )}

      <Section title={s('candidatesTitle')} help={s('candidatesHelp')}>
        {candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('candidatesEmpty')}</p>
        ) : (
          <div className="grid gap-2">
            {candidates.map((proposal) => (
              <CandidateCard
                key={proposal.id}
                proposal={proposal}
                s={s}
                busy={busy}
                onEvaluate={() =>
                  void run(() => api.evaluateProposal(proposal.id), s('evalValidatedNotice'))
                }
                onApply={() =>
                  void run(() => api.applyProposal(proposal.id), s('evalAppliedNotice'), true)
                }
                onDismiss={() =>
                  void run(() => api.dismissProposal(proposal.id), s('evalDismissedNotice'))
                }
              />
            ))}
          </div>
        )}
      </Section>

      <Section
        title={s('workerTitle')}
        help={s('workerHelp')}
        actions={<AgentCatalogRefresh s={s} />}
      >
        {data && !data.orcaAvailable ? (
          <p className="text-sm text-muted-foreground">{s('orcaMissing')}</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <label className="space-y-1 text-xs lg:col-span-2">
              <span className="text-muted-foreground">{s('worktreeLabel')}</span>
              <Select
                value={worker.worktree}
                placeholder={worktrees ? s('worktreeNone') : s('worktreeLoading')}
                options={[
                  ...new Set([...(worktrees ?? []), ...(worker.worktree ? [worker.worktree] : [])])
                ].map((path) => ({ value: path, label: path }))}
                onChange={(worktree) => updateWorker({ worktree })}
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">{s('agentLabel')}</span>
              <Select
                value={worker.agent}
                options={INTENT_AGENTS.map((item) => ({ value: item, label: item }))}
                onChange={(agent) =>
                  updateWorker({
                    agent: agent as IntentAgent,
                    model: '',
                    effort: ''
                  })
                }
              />
            </label>
            <div className="space-y-1 text-xs lg:col-span-2">
              <span className="text-muted-foreground">
                {s('modelLabel')} · {s('effortLabel')}
              </span>
              <ModelPicker
                key={worker.agent}
                agent={worker.agent}
                model={worker.model}
                effort={worker.effort}
                s={s}
                onChange={(patch) => updateWorker(patch)}
              />
            </div>
            <div className="flex flex-wrap items-end gap-3 sm:col-span-2 lg:col-span-5">
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">{s('scheduleLabel')}</span>
                <Select
                  className="min-w-[8rem]"
                  value={worker.schedule}
                  options={INTENT_EVOLVE_SCHEDULES.map((value) => ({
                    value,
                    label: s(`schedule.${value}`)
                  }))}
                  onChange={(value) => updateWorker({ schedule: value as IntentEvolveSchedule })}
                />
              </label>
              {worker.schedule === 'off' ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !canDispatch}
                    onClick={() => void startWorker()}
                  >
                    {startState?.phase === 'starting' ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Bot className="size-4" />
                    )}
                    {s(startState?.phase === 'starting' ? 'workerStarting' : 'fullReview')}
                  </Button>
                  {startState?.phase === 'started' && hasActiveRun && (
                    <span className="pb-2 text-xs text-emerald-600 dark:text-emerald-400">
                      {s('workerStarted')}
                    </span>
                  )}
                  {startState?.phase === 'failed' && (
                    <span className="pb-2 text-xs text-destructive">{startState.error}</span>
                  )}
                </>
              ) : (
                data?.nextScheduledReviewAt != null && (
                  <span className="pb-2 text-xs tabular-nums text-muted-foreground">
                    {s('nextReviewAt', { time: dateTime(data.nextScheduledReviewAt) })}
                  </span>
                )
              )}
            </div>
          </div>
        )}
      </Section>

      {data && (
        <Section title={s('handoverTitle')} help={s('handoverHelp')}>
          {data.handoverTemplates.length === 0 ? (
            <p className="text-sm text-muted-foreground">{s('handoverEmpty')}</p>
          ) : (
            <div className="grid gap-2">
              {data.handoverTemplates.map((tpl) => (
                <div
                  key={tpl.id}
                  className="space-y-1.5 rounded-xl border border-border/70 bg-muted/10 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-sm">{tpl.title}</strong>
                    <Badge variant="outline">
                      {s('handoverMeta', {
                        occurrences: tpl.occurrences,
                        rework: tpl.reworkCount
                      })}
                    </Badge>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto"
                      onClick={() => copyMarkdown(tpl.id, tpl.markdown)}
                    >
                      <Copy className="size-3.5" />
                      {copiedId === tpl.id ? s('copied') : s('handoverCopy')}
                    </Button>
                  </div>
                  <p className="text-muted-foreground">
                    <strong>{s('handoverCommands')}：</strong>
                    {tpl.commands.join('；')}
                  </p>
                  <p className="text-muted-foreground">
                    <strong>{s('handoverAcceptance')}：</strong>
                    {tpl.acceptance.join('；')}
                  </p>
                  <p className="text-muted-foreground">
                    <strong>{s('handoverBoundaries')}：</strong>
                    {tpl.boundaries.join('；')}
                  </p>
                  <p className="text-muted-foreground">
                    <strong>{s('handoverSources')}：</strong>
                    {tpl.evidenceSources
                      .map(
                        (src) =>
                          `${src.eventId}${src.taskId ? `/${src.taskId}` : ''}（${src.outcome}）`
                      )
                      .join('，')}
                  </p>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}

      {data && (
        <Section title={s('casesTitle', { count: data.cases.length })} help={s('casesHelp')}>
          {data.cases.length === 0 ? (
            <p className="text-sm text-muted-foreground">{s('casesEmpty')}</p>
          ) : (
            <div className="grid gap-1.5">
              {data.cases.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/60 bg-muted/10 px-2.5 py-1.5 text-xs"
                >
                  <Badge variant={item.sampleSource === 'business' ? 'success' : 'outline'}>
                    {s(`sampleSource.${item.sampleSource}`)}
                  </Badge>
                  <Badge variant="secondary">
                    {s(`recordedAction.${item.actualAction}`)} →{' '}
                    {s(`recordedAction.${item.expectedAction}`)}
                  </Badge>
                  <Badge variant="outline">{s(`deliveryOutcome.${item.deliveryOutcome}`)}</Badge>
                  {item.split === 'holdout' && (
                    <Badge variant="secondary">{s('evalHoldoutBadge')}</Badge>
                  )}
                  {item.counterExample && <Badge variant="outline">{s('evalCounterBadge')}</Badge>}
                  <span className="min-w-0 flex-1 truncate" title={item.promptSummary}>
                    {item.promptSummary}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void run(() => api.removeLearningCase(item.id))}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Section>
      )}

      <Section
        title={s('recordsTitle')}
        help={data ? s('recordsHelp', { file: data.logFile }) : undefined}
      >
        {!data || (data.runs.length === 0 && data.ledger.length === 0) ? (
          <p className="text-sm text-muted-foreground">{s('recordsEmpty')}</p>
        ) : (
          <div className="grid gap-2">
            {buildRecords(data.runs, data.ledger).map((record) => {
              const item = record.run
              return (
                <div
                  key={item?.id ?? record.entries[0]?.id}
                  className="space-y-2 rounded-xl border border-border/70 bg-muted/10 px-3 py-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="tabular-nums text-muted-foreground">
                      {dateTime(record.at)}
                    </span>
                    {item && (
                      <>
                        <Badge
                          variant={
                            item.status === 'succeeded'
                              ? 'success'
                              : item.status === 'failed'
                                ? 'destructive'
                                : 'outline'
                          }
                        >
                          {s(`runStatus.${item.status}`)}
                        </Badge>
                        {item.trigger && (
                          <Badge variant="outline">{s(`trigger.${item.trigger}`)}</Badge>
                        )}
                        <span className="font-mono">
                          {[item.agent, item.model, item.effort].filter(Boolean).join(' ')}
                        </span>
                        {item.status === 'succeeded' && record.entries.length === 0 && (
                          <span className="text-muted-foreground">{s('outcomeUnchanged')}</span>
                        )}
                      </>
                    )}
                  </div>
                  {record.entries.map((entry) => {
                    const effect = data.effects.find((value) => value.entryId === entry.id)
                    return (
                      <div key={entry.id} className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="secondary">{s(`ledgerKind.${entry.kind}`)}</Badge>
                          <span className="min-w-0 flex-1">{entry.summary}</span>
                          {entry.rolledBack ? (
                            <Badge variant="outline">{s('rolledBack')}</Badge>
                          ) : (
                            entry.kind !== 'rollback' && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={() =>
                                  void run(() => api.rollback(entry.id), s('rolledBack'), true)
                                }
                              >
                                <RotateCcw className="size-4" />
                                {s('rollback')}
                              </Button>
                            )
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {entry.intentIds.map((id) => labels.get(id) ?? id).join('、')}
                        </p>
                        {effect && (
                          <p className="text-xs tabular-nums text-muted-foreground">
                            {s('effectLine', {
                              days: effect.days,
                              beforeAdvised: effect.before.advised,
                              afterAdvised: effect.after.advised,
                              beforeCorrections: effect.before.corrections,
                              afterCorrections: effect.after.corrections,
                              beforeRetries: effect.before.retries,
                              afterRetries: effect.after.retries,
                              beforeOk: effect.before.dispatchOk,
                              afterOk: effect.after.dispatchOk,
                              beforeFail: effect.before.dispatchFail,
                              afterFail: effect.after.dispatchFail
                            })}
                          </p>
                        )}
                        {effect?.dispatch && (
                          <p className="text-xs tabular-nums text-muted-foreground">
                            {s('dispatchEffectLine', {
                              days: effect.days,
                              beforeMessages: effect.dispatch.before.messages,
                              afterMessages: effect.dispatch.after.messages,
                              beforeDispatched: effect.dispatch.before.dispatched,
                              afterDispatched: effect.dispatch.after.dispatched,
                              beforeOk: effect.dispatch.before.ok,
                              afterOk: effect.dispatch.after.ok,
                              beforeFail: effect.dispatch.before.fail,
                              afterFail: effect.dispatch.after.fail,
                              beforeStopped: effect.dispatch.before.stopped,
                              afterStopped: effect.dispatch.after.stopped,
                              beforeNamed: effect.dispatch.before.named,
                              afterNamed: effect.dispatch.after.named,
                              beforeRetries: effect.dispatch.before.retries,
                              afterRetries: effect.dispatch.after.retries
                            })}
                          </p>
                        )}
                        {entry.intentIds.length > 0 && (
                          <details className="text-xs">
                            <summary className="cursor-pointer text-muted-foreground">
                              {s('changesDetail')}
                            </summary>
                            <div className="mt-1">
                              <LedgerDiff entry={entry} s={s} />
                            </div>
                          </details>
                        )}
                      </div>
                    )
                  })}
                  {item?.report && (
                    <details className="text-xs">
                      <summary className="cursor-pointer text-muted-foreground">
                        {s('workerReport')}
                      </summary>
                      <p className="mt-1 whitespace-pre-wrap">{item.report}</p>
                    </details>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Section>

      <Section title={s('examplesTitle')} help={s('examplesHelp')}>
        {!data || data.examples.length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('examplesEmpty')}</p>
        ) : (
          <div className="grid gap-1">
            {data.examples.map((item) => (
              <div key={item.at} className="flex items-center gap-2 text-xs">
                <Badge variant="outline">{labels.get(item.intent) ?? item.intent}</Badge>
                <span className="min-w-0 flex-1 truncate" title={item.prompt}>
                  {item.prompt}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run(() => api.removeExample(item.at))}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  )
}
