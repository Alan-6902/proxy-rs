import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, Loader2, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import { Badge, Button, Select } from '../../ui'
import type { IpcResult } from '../../../../../shared/ipcResult'
import {
  INTENT_AGENTS,
  INTENT_EVOLVE_SCHEDULES,
  isEvolveRunActive,
  type IntentAgent,
  type IntentEvolveRun,
  type IntentEvolveSchedule,
  type IntentEvolveSnapshot,
  type IntentLedgerEntry,
  type IntentPolicy,
  type IntentRouterApi,
  type IntentRouterConfigInput,
  type IntentRouterConfigView,
  type IntentRouterSnapshot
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
    } catch (error) {
      setStartState({ phase: 'failed', error: (error as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const canDispatch = Boolean(data?.orcaAvailable && worker.worktree)
  const labels = new Map(intents.map((item) => [item.id, item.label]))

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
