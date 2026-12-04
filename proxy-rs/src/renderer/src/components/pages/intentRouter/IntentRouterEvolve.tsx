import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, Check, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react'
import { Badge, Button, Select } from '../../ui'
import type { IpcResult } from '../../../../../shared/ipcResult'
import {
  INTENT_AGENTS,
  INTENT_EVOLVE_SCHEDULES,
  type IntentAgent,
  type IntentEvolveSchedule,
  type IntentEvolveSnapshot,
  type IntentPolicy,
  type IntentProposal,
  type IntentRouterApi,
  type IntentRouterConfigInput,
  type IntentRouterConfigView,
  type IntentRouterSnapshot,
  type IntentSuggestion,
  type IntentTarget
} from '../../../../../shared/intentRouter'
import { dateTime, type Translate } from './format'
import { AgentCatalogRefresh, ModelPicker, Section } from './parts'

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

function TargetEditor({
  value,
  s,
  onChange
}: {
  value: IntentTarget
  s: Translate
  onChange: (value: IntentTarget) => void
}): React.JSX.Element {
  const set = (patch: Partial<IntentTarget>): void => onChange({ ...value, ...patch })
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="space-y-1 text-xs">
        <span className="text-muted-foreground">{s('agentLabel')}</span>
        <Select
          value={value.agent}
          options={INTENT_AGENTS.map((item) => ({ value: item, label: item }))}
          onChange={(agent) => set({ agent: agent as IntentAgent, model: '', effort: '' })}
        />
      </label>
      <div className="space-y-1 text-xs">
        <span className="text-muted-foreground">
          {s('modelLabel')} · {s('effortLabel')}
        </span>
        <ModelPicker
          key={value.agent}
          agent={value.agent}
          model={value.model}
          effort={value.effort}
          s={s}
          onChange={set}
        />
      </div>
    </div>
  )
}

function SuggestionCard({
  suggestion,
  s,
  busy,
  canDispatch,
  onApply,
  onWorker
}: {
  suggestion: IntentSuggestion
  s: Translate
  busy: boolean
  canDispatch: boolean
  onApply: (target: IntentTarget) => void
  onWorker: () => void
}): React.JSX.Element {
  const [target, setTarget] = useState<IntentTarget | undefined>(suggestion.target)
  return (
    <div className="space-y-2 rounded-xl border border-border/70 bg-muted/10 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{s(`suggestionKind.${suggestion.kind}`)}</Badge>
        <strong>{suggestion.title}</strong>
        <span className="text-xs text-muted-foreground">{suggestion.detail}</span>
      </div>
      {suggestion.samples.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">{s('samples')}</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {suggestion.samples.map((sample, index) => (
              <li key={index}>{sample}</li>
            ))}
          </ul>
        </details>
      )}
      {target && <TargetEditor value={target} s={s} onChange={setTarget} />}
      <div className="flex flex-wrap gap-2">
        {target && (
          <Button size="sm" disabled={busy} onClick={() => onApply(target)}>
            <Check className="size-4" />
            {s('apply')}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy || !canDispatch} onClick={onWorker}>
          <Bot className="size-4" />
          {s('sendToWorker')}
        </Button>
      </div>
    </div>
  )
}

/** 提案相对当前意图表的改动：逐条列出变了的字段 */
function ProposalDiff({
  proposal,
  current,
  s
}: {
  proposal: IntentProposal
  current: IntentPolicy[]
  s: Translate
}): React.JSX.Element {
  const before = new Map(current.map((item) => [item.id, item]))
  const after = new Map(proposal.intents.map((item) => [item.id, item]))
  const fields: Array<keyof IntentPolicy> = [
    'label',
    'description',
    'agent',
    'model',
    'effort',
    'note'
  ]
  const rows: React.JSX.Element[] = []
  let unchanged = 0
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
    if (!changed.length) {
      unchanged++
      continue
    }
    rows.push(
      <li key={id} className="space-y-0.5">
        <strong>{old.label}</strong>
        {changed.map((field) => (
          <div key={field} className="pl-3">
            <span className="text-muted-foreground">{field}：</span>
            <span className="line-through opacity-60">{String(old[field]) || '—'}</span>
            {' → '}
            <span>{String(next[field]) || '—'}</span>
          </div>
        ))}
      </li>
    )
  }
  return (
    <ul className="space-y-1.5 text-xs">
      {rows}
      {unchanged > 0 && (
        <li className="text-muted-foreground">{s('diffUnchanged', { count: unchanged })}</li>
      )}
    </ul>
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
  const startWorker = (suggestionId: string | null): void =>
    void run(
      () =>
        api.startEvolveWorker({
          suggestionId,
          agent: worker.agent,
          model: worker.model,
          effort: worker.effort,
          worktree: worker.worktree
        }),
      s('workerStarted')
    )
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
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !canDispatch}
                  onClick={() => startWorker(null)}
                >
                  <Bot className="size-4" />
                  {s('fullReview')}
                </Button>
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

      <Section title={s('suggestionsTitle')}>
        {!data || data.suggestions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('suggestionsEmpty')}</p>
        ) : (
          <div className="grid gap-2">
            {data.suggestions.map((item) => (
              <SuggestionCard
                key={item.id}
                suggestion={item}
                s={s}
                busy={busy}
                canDispatch={canDispatch}
                onApply={(target) =>
                  void run(() => api.applySuggestion(item.id, target), s('applied'), true)
                }
                onWorker={() => startWorker(item.id)}
              />
            ))}
          </div>
        )}
      </Section>

      <Section title={s('proposalsTitle')}>
        {!data || data.proposals.filter((item) => item.status === 'pending').length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('proposalsEmpty')}</p>
        ) : (
          <div className="grid gap-2">
            {data.proposals
              .filter((item) => item.status === 'pending')
              .map((proposal) => (
                <div
                  key={proposal.id}
                  className="space-y-2 rounded-xl border border-border/70 bg-muted/10 p-3 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-muted-foreground">{dateTime(proposal.at)}</span>
                    <strong>{proposal.summary || proposal.id}</strong>
                  </div>
                  <ProposalDiff proposal={proposal} current={intents} s={s} />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void run(() => api.decideProposal(proposal.id, true), s('applied'), true)
                      }
                    >
                      <Check className="size-4" />
                      {s('accept')}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run(() => api.decideProposal(proposal.id, false))}
                    >
                      <X className="size-4" />
                      {s('reject')}
                    </Button>
                  </div>
                </div>
              ))}
          </div>
        )}
      </Section>

      <Section title={s('ledgerTitle')}>
        {!data || data.ledger.length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('ledgerEmpty')}</p>
        ) : (
          <div className="grid gap-2">
            {data.ledger.map((entry) => {
              const effect = data.effects.find((item) => item.entryId === entry.id)
              return (
                <div
                  key={entry.id}
                  className="space-y-1 rounded-xl border border-border/70 bg-muted/10 px-3 py-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{s(`ledgerKind.${entry.kind}`)}</Badge>
                    <span className="text-xs text-muted-foreground">{dateTime(entry.at)}</span>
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
                </div>
              )
            })}
          </div>
        )}
      </Section>

      {data && data.runs.length > 0 && (
        <Section title={s('runsTitle')}>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <tbody>
                {data.runs.map((item) => (
                  <tr key={item.id} className="border-t border-border/60 first:border-t-0">
                    <td className="py-1.5 pr-3 whitespace-nowrap">{dateTime(item.at)}</td>
                    <td className="py-1.5 pr-3">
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
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap font-mono">
                      {[item.agent, item.model, item.effort].filter(Boolean).join(' ')}
                    </td>
                    <td className="py-1.5 pr-3 font-mono text-muted-foreground">
                      {item.taskId ?? '—'}
                    </td>
                    <td
                      className="max-w-[20rem] truncate py-1.5 text-muted-foreground"
                      title={item.worktree}
                    >
                      {item.worktree}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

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
