import { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, Play, Plus, RefreshCw, Route, Save, Trash2 } from 'lucide-react'
import { Badge, Button, Card, Input, PageHeader, SegmentedTabs, Select, Switch } from '../ui'
import { useTranslation } from '../../hooks/useTranslation'
import {
  DEFAULT_INTENTS,
  DEFAULT_TEST_CASES,
  INTENT_AGENTS,
  INTENT_EFFORTS,
  INTENT_EXECUTORS,
  INTENT_KEY_SOURCES,
  INTENT_OTHER,
  INTENT_PROTOCOLS,
  INTENT_ROUTER_BENCH_MAX_REPEAT,
  INTENT_ROUTER_REFRESH_MS,
  type IntentAgent,
  type IntentBenchModelResult,
  type IntentBenchProgress,
  type IntentBenchResult,
  type IntentDiscoveredModel,
  type IntentDiscoveredSource,
  type IntentExecutor,
  type IntentKeySource,
  type IntentModelEndpointInput,
  type IntentModelEndpointView,
  type IntentPolicy,
  type IntentProtocol,
  type IntentRouterApi,
  type IntentRouterConfigInput,
  type IntentRouterSettings,
  type IntentRouterSnapshot,
  type IntentTestCase,
  type IntentTestResult
} from '../../../../shared/intentRouter'

type Tab = 'service' | 'models' | 'policies' | 'bench'
type Translate = (key: string, params?: Record<string, string | number>) => string

const HOST_EVENTS = [
  { host: 'claude', agent: 'Claude Code', event: 'UserPromptSubmit' },
  { host: 'codex', agent: 'Codex', event: 'UserPromptSubmit' },
  { host: 'cursor', agent: 'Cursor', event: 'beforeSubmitPrompt' },
  { host: 'kiro', agent: 'Kiro CLI', event: 'userPromptSubmit' }
] as const

const textareaClass =
  'w-full rounded-xl border border-input bg-background/60 px-3 py-2 text-sm font-mono leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}`
}

function toInput(view: IntentModelEndpointView): IntentModelEndpointInput {
  const { hasApiKey: _hasApiKey, ...rest } = view
  return rest
}

function ms(value: number | null): string {
  return value === null ? '—' : value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value}ms`
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString()
}

function casesToText(cases: IntentTestCase[]): string {
  return cases.map((item) => `${item.expected} | ${item.prompt}`).join('\n')
}

function parseCases(text: string, ids: Set<string>, s: Translate): IntentTestCase[] | string {
  const cases: IntentTestCase[] = []
  const lines = text.split('\n')
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim()
    if (!line) continue
    const split = line.indexOf('|')
    if (split <= 0) return s('benchCasesInvalid', { line: index + 1 })
    const expected = line.slice(0, split).trim()
    const prompt = line.slice(split + 1).trim()
    if (!prompt) return s('benchCasesInvalid', { line: index + 1 })
    if (!ids.has(expected)) return s('benchUnknownIntent', { line: index + 1, id: expected })
    cases.push({ expected, prompt })
  }
  return cases
}

/** 准确率最高者；并列时 P95 低的优先，没有耗时数据的排后 */
function pickBest(models: IntentBenchModelResult[]): string | null {
  const ranked = [...models].sort(
    (a, b) => b.accuracy - a.accuracy || (a.p95Ms ?? Infinity) - (b.p95Ms ?? Infinity)
  )
  return ranked[0] && ranked[0].correct > 0 ? ranked[0].modelId : null
}

function Section({
  title,
  help,
  actions,
  children
}: {
  title: string
  help?: string
  actions?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Card variant="glass-strong" className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold">{title}</h2>
          {help && <p className="mt-0.5 text-xs text-muted-foreground">{help}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </Card>
  )
}

function NumberField({
  label,
  help,
  value,
  step,
  onChange
}: {
  label: string
  help?: string
  value: number
  step?: number
  onChange: (value: number) => void
}): React.JSX.Element {
  return (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">{label}</span>
      <Input
        type="number"
        step={step}
        value={Number.isFinite(value) ? value : ''}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      {help && <span className="block text-xs text-muted-foreground">{help}</span>}
    </label>
  )
}

function ServiceTab({
  snapshot,
  s,
  busy,
  onSave
}: {
  snapshot: IntentRouterSnapshot
  s: Translate
  busy: boolean
  onSave: (input: IntentRouterConfigInput) => Promise<boolean>
}): React.JSX.Element {
  const { config, status, recent } = snapshot
  const [draft, setDraft] = useState<IntentRouterSettings>(config)
  const [copied, setCopied] = useState<string | null>(null)
  useEffect(() => setDraft(config), [config])
  const set = <K extends keyof IntentRouterSettings>(
    key: K,
    value: IntentRouterSettings[K]
  ): void => setDraft((current) => ({ ...current, [key]: value }))
  const copy = (key: string, value: string): void => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(key)
      setTimeout(() => setCopied(null), 1500)
    })
  }
  const command = (host: string): string => `/usr/bin/env python3 "${status.hookPath}" ${host}`
  const modelOptions = [
    { value: '', label: s('noActiveModel') },
    ...config.models.map((item) => ({ value: item.id, label: item.label || item.model }))
  ]
  return (
    <div className="space-y-4">
      <Section
        title={s('tabService')}
        actions={
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void onSave({
                port: draft.port,
                timeoutMs: draft.timeoutMs,
                minConfidence: draft.minConfidence,
                minPromptChars: draft.minPromptChars,
                maxTokens: draft.maxTokens,
                activeModelId: draft.activeModelId
              })
            }
          >
            <Save className="size-4" />
            {s('save')}
          </Button>
        }
      >
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Badge
            variant={status.listening ? 'success' : config.enabled ? 'destructive' : 'outline'}
          >
            {status.listening ? s('listening') : config.enabled ? s('notListening') : s('disabled')}
          </Badge>
          <span className="font-mono text-xs text-muted-foreground">127.0.0.1:{status.port}</span>
          <span className="ml-auto flex items-center gap-2">
            <span>{s('enabled')}</span>
            <Switch
              checked={config.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => void onSave({ enabled })}
            />
          </span>
        </div>
        <p className="text-xs text-muted-foreground">{s('enabledHelp')}</p>
        {status.error && <p className="text-sm text-destructive">{status.error}</p>}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="block space-y-1 text-sm">
            <span className="font-medium">{s('activeModel')}</span>
            <Select
              value={draft.activeModelId ?? ''}
              options={modelOptions}
              onChange={(value) => set('activeModelId', value || null)}
            />
          </label>
          <NumberField
            label={s('timeoutMs')}
            help={s('timeoutHelp')}
            value={draft.timeoutMs}
            onChange={(v) => set('timeoutMs', v)}
          />
          <NumberField
            label={s('minConfidence')}
            help={s('minConfidenceHelp')}
            step={0.05}
            value={draft.minConfidence}
            onChange={(v) => set('minConfidence', v)}
          />
          <NumberField
            label={s('minPromptChars')}
            help={s('minPromptCharsHelp')}
            value={draft.minPromptChars}
            onChange={(v) => set('minPromptChars', v)}
          />
          <NumberField
            label={s('maxTokens')}
            value={draft.maxTokens}
            onChange={(v) => set('maxTokens', v)}
          />
          <NumberField label={s('port')} value={draft.port} onChange={(v) => set('port', v)} />
        </div>
      </Section>

      <Section title={s('hookSetup')} help={s('hookSetupHelp')}>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">{s('hookPath')}</span>
          <code className="min-w-0 truncate rounded bg-muted/40 px-2 py-0.5 text-xs">
            {status.hookPath}
          </code>
          {!status.hookInstalled && <Badge variant="destructive">{s('hookInstalledNo')}</Badge>}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-medium">{s('colHost')}</th>
                <th className="py-1 pr-3 font-medium">{s('hostEvent')}</th>
                <th className="py-1 font-medium">{s('hostCommand')}</th>
              </tr>
            </thead>
            <tbody>
              {HOST_EVENTS.map((item) => (
                <tr key={item.host} className="border-t border-border/60">
                  <td className="py-1.5 pr-3 whitespace-nowrap">{item.agent}</td>
                  <td className="py-1.5 pr-3 font-mono whitespace-nowrap">{item.event}</td>
                  <td className="py-1.5">
                    <div className="flex items-center gap-2">
                      <code className="min-w-0 truncate font-mono">{command(item.host)}</code>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => copy(item.host, command(item.host))}
                      >
                        <Copy className="size-3.5" />
                        {copied === item.host ? s('copied') : s('copy')}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title={s('recent')}>
        {recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('recentEmpty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-muted-foreground">
                <tr>
                  {['colTime', 'colHost', 'colPrompt', 'colResult', 'colLatency'].map((key) => (
                    <th key={key} className="py-1 pr-3 font-medium">
                      {s(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {recent.map((item) => (
                  <tr
                    key={`${item.at}-${item.preview}`}
                    className="border-t border-border/60 align-top"
                  >
                    <td className="py-1.5 pr-3 whitespace-nowrap tabular-nums">{time(item.at)}</td>
                    <td className="py-1.5 pr-3">{item.host}</td>
                    <td className="max-w-[24rem] truncate py-1.5 pr-3" title={item.preview}>
                      {item.preview}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap" title={item.error}>
                      {item.skip
                        ? s(`skip.${item.skip}`)
                        : `${s(`decision.${item.decision ?? 'none'}`)} · ${item.intent ?? ''}`}
                    </td>
                    <td className="py-1.5 tabular-nums">{ms(item.latencyMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}

function EndpointForm({
  value,
  saved,
  s,
  api,
  onCancel,
  onSubmit
}: {
  value: IntentModelEndpointInput
  saved: IntentModelEndpointView | undefined
  s: Translate
  api: IntentRouterApi
  onCancel: () => void
  onSubmit: (value: IntentModelEndpointInput) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState(value)
  const [models, setModels] = useState<string[]>([])
  const [note, setNote] = useState<string | null>(null)
  const set = <K extends keyof IntentModelEndpointInput>(
    key: K,
    next: IntentModelEndpointInput[K]
  ): void => setDraft((current) => ({ ...current, [key]: next }))
  const fetchModels = async (): Promise<void> => {
    setNote(null)
    const result = await api.fetchModels(draft)
    if (!result.success) {
      setNote(result.error)
      return
    }
    setModels(result.data)
    setNote(s('fetchedModels', { count: result.data.length }))
  }
  return (
    <form
      className="space-y-3 rounded-xl border border-border bg-card/60 p-3"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit(draft)
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{s('label')}</span>
          <Input value={draft.label} onChange={(event) => set('label', event.target.value)} />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{s('protocol')}</span>
          <Select
            value={draft.protocol}
            options={INTENT_PROTOCOLS.map((item) => ({
              value: item,
              label: item === 'anthropic' ? 'Anthropic Messages' : 'OpenAI Chat Completions'
            }))}
            onChange={(next) => set('protocol', next as IntentProtocol)}
          />
        </label>
        <label className="block space-y-1 text-sm sm:col-span-2">
          <span className="font-medium">{s('baseUrl')}</span>
          <Input value={draft.baseUrl} onChange={(event) => set('baseUrl', event.target.value)} />
          <span className="block text-xs text-muted-foreground">
            {draft.protocol === 'anthropic' ? s('baseUrlHelpAnthropic') : s('baseUrlHelpOpenai')}
          </span>
        </label>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{s('keySourceLabel')}</span>
          <Select
            value={draft.keySource}
            options={INTENT_KEY_SOURCES.map((item) => ({
              value: item,
              label: s(`keySource.${item}`)
            }))}
            onChange={(next) => set('keySource', next as IntentKeySource)}
          />
        </label>
        {draft.keySource === 'manual' && (
          <label className="block space-y-1 text-sm">
            <span className="font-medium">{s('apiKey')}</span>
            <Input
              type="password"
              autoComplete="off"
              placeholder={saved?.hasApiKey ? s('apiKeySaved') : s('apiKeyEmpty')}
              value={draft.apiKey ?? ''}
              onChange={(event) => set('apiKey', event.target.value || undefined)}
            />
            {saved?.hasApiKey && (
              <button
                type="button"
                className="text-xs text-destructive underline"
                onClick={() => set('apiKey', '')}
              >
                {s('clearKey')}
              </button>
            )}
          </label>
        )}
        <label className="block space-y-1 text-sm sm:col-span-2">
          <span className="font-medium">{s('model')}</span>
          <div className="flex gap-2">
            <Input
              list={`models-${draft.id}`}
              value={draft.model}
              onChange={(event) => set('model', event.target.value)}
            />
            <datalist id={`models-${draft.id}`}>
              {models.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
            <Button type="button" variant="outline" onClick={() => void fetchModels()}>
              <RefreshCw className="size-4" />
              {s('fetchModels')}
            </Button>
          </div>
          {note && <span className="block text-xs text-muted-foreground">{note}</span>}
        </label>
      </div>
      <p className="text-xs text-amber-600 dark:text-amber-400">{s('agyWarning')}</p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {s('cancel')}
        </Button>
        <Button type="submit">
          <Save className="size-4" />
          {s('save')}
        </Button>
      </div>
    </form>
  )
}

function TestPanel({
  models,
  defaultModelId,
  s,
  api
}: {
  models: IntentModelEndpointView[]
  defaultModelId: string | null
  s: Translate
  api: IntentRouterApi
}): React.JSX.Element {
  const [modelId, setModelId] = useState(defaultModelId ?? models[0]?.id ?? '')
  const [prompt, setPrompt] = useState(DEFAULT_TEST_CASES[8].prompt)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<IntentTestResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!models.some((item) => item.id === modelId))
      setModelId(defaultModelId ?? models[0]?.id ?? '')
  }, [models, modelId, defaultModelId])
  const run = async (): Promise<void> => {
    setRunning(true)
    setError(null)
    setResult(null)
    try {
      const response = await api.testOnce(modelId, prompt)
      if (response.success) setResult(response.data)
      else setError(response.error)
    } finally {
      setRunning(false)
    }
  }
  const c = result?.classification
  return (
    <Section title={s('testTitle')} help={s('testPrompt')}>
      <div className="flex flex-wrap gap-2">
        <Select
          className="min-w-[14rem]"
          value={modelId}
          options={models.map((item) => ({ value: item.id, label: item.label || item.model }))}
          onChange={setModelId}
        />
        <Button disabled={running || !modelId || !prompt.trim()} onClick={() => void run()}>
          <Play className={`size-4 ${running ? 'animate-pulse' : ''}`} />
          {s('testRun')}
        </Button>
      </div>
      <textarea
        className={textareaClass}
        rows={3}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
      />
      {error && <p className="text-sm text-destructive">{error}</p>}
      {result && (
        <div className="space-y-2 text-sm">
          {result.error ? (
            <p className="text-destructive">{result.error}</p>
          ) : (
            c && (
              <dl className="flex flex-wrap gap-x-6 gap-y-1">
                {[
                  [s('resultIntent'), c.intent],
                  [s('resultConfidence'), c.confidence.toFixed(2)],
                  [s('resultScale'), s(`scale.${c.scale}`)],
                  [s('resultLatency'), ms(result.latencyMs)],
                  [s('resultReason'), c.reason || '—']
                ].map(([title, value]) => (
                  <div key={title} className="flex items-baseline gap-2">
                    <dt className="text-muted-foreground">{title}</dt>
                    <dd className="font-medium tabular-nums">{value}</dd>
                  </div>
                ))}
              </dl>
            )
          )}
          {result.advice && (
            <div>
              <p className="text-xs text-muted-foreground">{s('resultAdvice')}</p>
              <pre className="mt-1 whitespace-pre-wrap rounded-lg bg-muted/30 p-2 text-xs">
                {result.advice.text || s('resultNone')}
              </pre>
            </div>
          )}
          {result.rawText && (
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">{s('resultRaw')}</summary>
              <pre className="mt-1 whitespace-pre-wrap rounded-lg bg-muted/30 p-2">
                {result.rawText}
              </pre>
            </details>
          )}
        </div>
      )}
    </Section>
  )
}

/** 自动发现：本机反代与 Magpie 网关的模型，点一下就添加为识别端点 */
function DiscoverPanel({
  models,
  activeModelId,
  s,
  api,
  busy,
  onAdd,
  onActivate
}: {
  models: IntentModelEndpointView[]
  activeModelId: string | null
  s: Translate
  api: IntentRouterApi
  busy: boolean
  onAdd: (value: IntentModelEndpointInput) => Promise<boolean>
  onActivate: (id: string) => void
}): React.JSX.Element {
  const [sources, setSources] = useState<IntentDiscoveredSource[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    const result = await api.discover()
    setLoading(false)
    if (result.success) setSources(result.data)
    else setError(result.error)
  }, [api])
  useEffect(() => {
    void load()
  }, [load])
  const saved = (
    source: IntentDiscoveredSource,
    modelId: string
  ): IntentModelEndpointView | undefined =>
    models.find((item) => item.baseUrl === source.baseUrl && item.model === modelId)
  const add = (source: IntentDiscoveredSource, model: IntentDiscoveredModel): void =>
    void onAdd({
      id: newId(source.kind),
      label: `${source.label} · ${model.label}`,
      protocol: source.protocol,
      baseUrl: source.baseUrl,
      model: model.id,
      keySource: source.keySource
    })
  return (
    <Section
      title={s('sourcesTitle')}
      help={s('sourcesHelp')}
      actions={
        <Button size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
          <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
          {s('refresh')}
        </Button>
      }
    >
      {error && <p className="text-sm text-destructive">{error}</p>}
      {!sources && !error && <p className="text-sm text-muted-foreground">{s('sourcesLoading')}</p>}
      <div className="grid gap-2">
        {sources?.map((source) => (
          <div
            key={source.kind}
            className="space-y-2 rounded-xl border border-border/70 bg-muted/10 px-3 py-2 text-sm"
          >
            <div className="flex flex-wrap items-center gap-2">
              <strong>{source.label}</strong>
              <Badge variant={source.online ? 'success' : 'secondary'}>
                {s(source.online ? 'sourceOnline' : 'sourceOffline')}
              </Badge>
              <code className="text-xs text-muted-foreground">{source.baseUrl}</code>
              <Badge variant="outline">{s(`keySource.${source.keySource}`)}</Badge>
              {source.online && (
                <span className="text-xs text-muted-foreground">
                  {s('sourceModels', { count: source.models.length })}
                  {source.excluded > 0 && ` · ${s('sourceExcluded', { count: source.excluded })}`}
                </span>
              )}
            </div>
            {source.error && (
              <p className="break-all text-xs text-muted-foreground">{source.error}</p>
            )}
            {source.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {source.models.map((model) => {
                  const existing = saved(source, model.id)
                  const active = existing?.id === activeModelId
                  return (
                    <Button
                      key={model.id}
                      size="sm"
                      variant={existing ? 'secondary' : 'outline'}
                      disabled={busy}
                      title={
                        existing
                          ? active
                            ? undefined
                            : s('sourceSetActiveTitle')
                          : s('sourceAddTitle')
                      }
                      onClick={() => {
                        if (!existing) add(source, model)
                        else if (!active) onActivate(existing.id)
                      }}
                    >
                      {existing ? null : <Plus className="size-3.5" />}
                      <span className="font-mono text-xs">{model.id}</span>
                      {existing && (
                        <span className="text-xs text-muted-foreground">
                          {s(active ? 'active' : 'sourceAdded')}
                        </span>
                      )}
                    </Button>
                  )
                })}
              </div>
            )}
          </div>
        ))}
      </div>
    </Section>
  )
}

function ModelsTab({
  snapshot,
  s,
  api,
  busy,
  onSave
}: {
  snapshot: IntentRouterSnapshot
  s: Translate
  api: IntentRouterApi
  busy: boolean
  onSave: (input: IntentRouterConfigInput) => Promise<boolean>
}): React.JSX.Element {
  const { models, activeModelId } = snapshot.config
  const [editing, setEditing] = useState<IntentModelEndpointInput | null>(null)
  const startNew = (
    prefix: string,
    label: string,
    baseUrl: string,
    keySource: IntentKeySource
  ): void =>
    setEditing({ id: newId(prefix), label, protocol: 'anthropic', baseUrl, model: '', keySource })
  const submit = async (value: IntentModelEndpointInput): Promise<boolean> => {
    const exists = models.some((item) => item.id === value.id)
    const next = exists
      ? models.map((item) => (item.id === value.id ? value : toInput(item)))
      : [...models.map(toInput), value]
    // 第一个端点自动设为当前识别模型
    const ok = await onSave({ models: next, ...(activeModelId ? {} : { activeModelId: value.id }) })
    if (ok) setEditing(null)
    return ok
  }
  return (
    <div className="space-y-4">
      <DiscoverPanel
        models={models}
        activeModelId={activeModelId}
        s={s}
        api={api}
        busy={busy}
        onAdd={submit}
        onActivate={(id) => void onSave({ activeModelId: id })}
      />
      <Section
        title={s('tabModels')}
        actions={
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => startNew('custom', '', 'https://', 'manual')}
            >
              <Plus className="size-4" />
              {s('addCustom')}
            </Button>
          </>
        }
      >
        {editing && (
          <EndpointForm
            key={editing.id}
            value={editing}
            saved={models.find((item) => item.id === editing.id)}
            s={s}
            api={api}
            onCancel={() => setEditing(null)}
            onSubmit={(value) => void submit(value)}
          />
        )}
        {models.length === 0 && !editing ? (
          <p className="text-sm text-muted-foreground">{s('modelsEmpty')}</p>
        ) : (
          <div className="grid gap-2">
            {models.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-muted/10 px-3 py-2 text-sm"
              >
                <strong className="min-w-0 truncate">{item.label || item.model}</strong>
                {item.id === activeModelId && <Badge variant="success">{s('active')}</Badge>}
                <Badge variant="secondary">{item.protocol}</Badge>
                <code className="min-w-0 truncate text-xs text-muted-foreground">
                  {item.baseUrl} · {item.model}
                </code>
                <Badge variant="outline">{s(`keySource.${item.keySource}`)}</Badge>
                <span className="ml-auto flex gap-1">
                  {item.id !== activeModelId && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onSave({ activeModelId: item.id })}
                    >
                      {s('setActive')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setEditing(toInput(item))}
                  >
                    {s('edit')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void onSave({
                        models: models.filter((other) => other.id !== item.id).map(toInput)
                      })
                    }
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
      </Section>
      {models.length > 0 && (
        <TestPanel models={models} defaultModelId={activeModelId} s={s} api={api} />
      )}
    </div>
  )
}

function PoliciesTab({
  snapshot,
  s,
  busy,
  onSave
}: {
  snapshot: IntentRouterSnapshot
  s: Translate
  busy: boolean
  onSave: (input: IntentRouterConfigInput) => Promise<boolean>
}): React.JSX.Element {
  const [draft, setDraft] = useState<IntentPolicy[]>(snapshot.config.intents)
  useEffect(() => setDraft(snapshot.config.intents), [snapshot.config.intents])
  const update = (index: number, patch: Partial<IntentPolicy>): void =>
    setDraft((current) => current.map((item, i) => (i === index ? { ...item, ...patch } : item)))
  return (
    <Section
      title={s('tabPolicies')}
      help={s('policiesHelp')}
      actions={
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => setDraft(DEFAULT_INTENTS.map((item) => ({ ...item })))}
          >
            {s('restoreDefaults')}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => void onSave({ intents: draft })}>
            <Save className="size-4" />
            {s('save')}
          </Button>
        </>
      }
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[60rem] text-left text-xs">
          <thead className="text-muted-foreground">
            <tr>
              {['colIntent', 'colExecutor', 'colAgent', 'colModel', 'colEffort', 'colNote'].map(
                (key) => (
                  <th key={key} className="py-1 pr-2 font-medium">
                    {s(key)}
                  </th>
                )
              )}
            </tr>
          </thead>
          <tbody>
            {draft.map((item, index) => (
              <tr key={item.id} className="border-t border-border/60 align-top">
                <td className="w-[18rem] py-2 pr-2">
                  <Input
                    className="h-8 text-xs font-medium"
                    value={item.label}
                    onChange={(event) => update(index, { label: event.target.value })}
                  />
                  <textarea
                    className={`${textareaClass} mt-1 text-xs`}
                    rows={2}
                    value={item.description}
                    onChange={(event) => update(index, { description: event.target.value })}
                  />
                  <code className="text-[10px] text-muted-foreground">{item.id}</code>
                </td>
                <td className="w-[9rem] py-2 pr-2">
                  <Select
                    value={item.executor}
                    options={INTENT_EXECUTORS.map((value) => ({
                      value,
                      label: s(`executor.${value}`)
                    }))}
                    onChange={(value) => update(index, { executor: value as IntentExecutor })}
                  />
                </td>
                <td className="w-[8rem] py-2 pr-2">
                  <Select
                    value={item.agent}
                    options={INTENT_AGENTS.map((value) => ({ value, label: value }))}
                    onChange={(value) => update(index, { agent: value as IntentAgent })}
                  />
                </td>
                <td className="w-[10rem] py-2 pr-2">
                  <Input
                    className="h-8 text-xs"
                    value={item.model}
                    onChange={(event) => update(index, { model: event.target.value })}
                  />
                </td>
                <td className="w-[7rem] py-2 pr-2">
                  <Select
                    value={item.effort}
                    options={INTENT_EFFORTS.map((value) => ({
                      value,
                      label: value || s('effortNone')
                    }))}
                    onChange={(value) => update(index, { effort: value })}
                  />
                </td>
                <td className="py-2">
                  <textarea
                    className={`${textareaClass} text-xs`}
                    rows={3}
                    value={item.note}
                    onChange={(event) => update(index, { note: event.target.value })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  )
}

function BenchTab({
  snapshot,
  s,
  api,
  busy,
  onSave
}: {
  snapshot: IntentRouterSnapshot
  s: Translate
  api: IntentRouterApi
  busy: boolean
  onSave: (input: IntentRouterConfigInput) => Promise<boolean>
}): React.JSX.Element {
  const { models, intents, testCases, activeModelId } = snapshot.config
  const [casesText, setCasesText] = useState(() => casesToText(testCases))
  const [selected, setSelected] = useState<string[]>(() => models.map((item) => item.id))
  const [repeat, setRepeat] = useState(1)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<IntentBenchProgress | null>(null)
  const [result, setResult] = useState<IntentBenchResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const ids = useMemo(() => new Set([...intents.map((item) => item.id), INTENT_OTHER]), [intents])
  useEffect(() => api.onBenchmarkProgress(setProgress), [api])
  const run = async (): Promise<void> => {
    setError(null)
    const cases = parseCases(casesText, ids, s)
    if (typeof cases === 'string') {
      setError(cases)
      return
    }
    if (!(await onSave({ testCases: cases }))) return
    setRunning(true)
    setProgress(null)
    try {
      const response = await api.benchmark(selected, repeat)
      if (response.success) setResult(response.data)
      else setError(response.error)
    } finally {
      setRunning(false)
    }
  }
  const best = result ? pickBest(result.models) : null
  const caseText = (index: number): string => testCases[index]?.prompt ?? ''
  return (
    <div className="space-y-4">
      <Section
        title={s('benchCases')}
        help={s('benchCasesHelp')}
        actions={
          <Button
            size="sm"
            variant="outline"
            disabled={running}
            onClick={() => setCasesText(casesToText(DEFAULT_TEST_CASES))}
          >
            {s('restoreDefaults')}
          </Button>
        }
      >
        <textarea
          className={textareaClass}
          rows={10}
          value={casesText}
          onChange={(event) => setCasesText(event.target.value)}
        />
      </Section>
      <Section title={s('benchModels')} help={s('recommendHelp')}>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {models.map((item) => (
            <label key={item.id} className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={selected.includes(item.id)}
                onChange={(event) =>
                  setSelected((current) =>
                    event.target.checked
                      ? [...current, item.id]
                      : current.filter((value) => value !== item.id)
                  )
                }
              />
              {item.label || item.model}
            </label>
          ))}
          <label className="flex items-center gap-1.5">
            {s('benchRepeat')}
            <Input
              type="number"
              className="h-8 w-16"
              min={1}
              max={INTENT_ROUTER_BENCH_MAX_REPEAT}
              value={repeat}
              onChange={(event) =>
                setRepeat(
                  Math.max(
                    1,
                    Math.min(INTENT_ROUTER_BENCH_MAX_REPEAT, Number(event.target.value) || 1)
                  )
                )
              }
            />
          </label>
          <Button
            className="ml-auto"
            disabled={running || busy || selected.length === 0}
            onClick={() => void run()}
          >
            <Play className={`size-4 ${running ? 'animate-pulse' : ''}`} />
            {running && progress
              ? s('benchRunning', { done: progress.done, total: progress.total })
              : s('benchRun')}
          </Button>
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!result && !running && <p className="text-sm text-muted-foreground">{s('benchEmpty')}</p>}
        {result && (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-muted-foreground">
                <tr>
                  {[
                    'model',
                    'colAccuracy',
                    'colCorrect',
                    'colErrors',
                    'colAvg',
                    'colP50',
                    'colP95',
                    'colRange'
                  ].map((key) => (
                    <th key={key} className="py-1 pr-3 font-medium">
                      {s(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...result.models]
                  .sort(
                    (a, b) =>
                      b.accuracy - a.accuracy || (a.p95Ms ?? Infinity) - (b.p95Ms ?? Infinity)
                  )
                  .map((item) => {
                    const misses = item.cases.filter((one) => !one.ok)
                    return (
                      <tr key={item.modelId} className="border-t border-border/60 align-top">
                        <td className="py-2 pr-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <strong>{item.label}</strong>
                            {item.modelId === best && (
                              <Badge variant="success">{s('recommended')}</Badge>
                            )}
                            {item.modelId === best && item.modelId !== activeModelId && (
                              <Button
                                size="sm"
                                variant="link"
                                className="h-auto p-0 text-xs"
                                onClick={() => void onSave({ activeModelId: item.modelId })}
                              >
                                {s('useAsActive')}
                              </Button>
                            )}
                          </div>
                          {misses.length > 0 && (
                            <details className="mt-1">
                              <summary className="cursor-pointer text-muted-foreground">
                                {s('mismatches', { count: misses.length })}
                              </summary>
                              <ul className="mt-1 space-y-1">
                                {misses.map((one, i) => (
                                  <li key={`${one.index}-${i}`} className="leading-snug">
                                    <span className="text-muted-foreground">
                                      {s('expected')} {one.expected} · {s('got')}{' '}
                                      {one.got ?? one.error}
                                    </span>
                                    <br />
                                    {caseText(one.index)}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                        </td>
                        <td className="py-2 pr-3 font-semibold tabular-nums">
                          {(item.accuracy * 100).toFixed(0)}%
                        </td>
                        <td className="py-2 pr-3 tabular-nums">
                          {item.correct}/{item.total}
                        </td>
                        <td className="py-2 pr-3 tabular-nums">{item.errors}</td>
                        <td className="py-2 pr-3 tabular-nums">{ms(item.avgMs)}</td>
                        <td className="py-2 pr-3 tabular-nums">{ms(item.p50Ms)}</td>
                        <td className="py-2 pr-3 tabular-nums">{ms(item.p95Ms)}</td>
                        <td className="py-2 tabular-nums">
                          {ms(item.minMs)} / {ms(item.maxMs)}
                        </td>
                      </tr>
                    )
                  })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  )
}

export function IntentRouterPage({
  api = window.api.intentRouter
}: {
  api?: IntentRouterApi
}): React.JSX.Element {
  const { t } = useTranslation()
  const s: Translate = useCallback((key, params) => t(`intentRouter.${key}`, params), [t])
  const [tab, setTab] = useState<Tab>('service')
  const [snapshot, setSnapshot] = useState<IntentRouterSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    const result = await api.snapshot()
    if (result.success) setSnapshot(result.data)
    else setError(result.error)
  }, [api])

  useEffect(() => {
    void refresh()
    // 只刷新状态和最近记录：表单草稿各自保留，不会被覆盖
    const timer = setInterval(() => {
      void api.snapshot().then((result) => {
        if (result.success)
          setSnapshot((current) =>
            current
              ? { ...current, status: result.data.status, recent: result.data.recent }
              : result.data
          )
      })
    }, INTENT_ROUTER_REFRESH_MS)
    return () => clearInterval(timer)
  }, [api, refresh])

  const save = useCallback(
    async (input: IntentRouterConfigInput): Promise<boolean> => {
      setBusy(true)
      setError(null)
      setNotice(null)
      try {
        const result = await api.saveConfig(input)
        if (!result.success) {
          setError(result.error)
          return false
        }
        setSnapshot(result.data)
        setNotice(s('saved'))
        setTimeout(() => setNotice(null), 1500)
        return true
      } finally {
        setBusy(false)
      }
    },
    [api, s]
  )

  return (
    <div className="h-full space-y-5 overflow-y-auto p-4 sm:p-6">
      <PageHeader
        icon={Route}
        eyebrow={s('eyebrow')}
        title={s('title')}
        description={s('description')}
        accent="violet"
        actions={
          <Button variant="outline" onClick={() => void refresh()} disabled={busy}>
            <RefreshCw className="size-4" />
            {s('refresh')}
          </Button>
        }
      />
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedTabs<Tab>
          layoutId="intent-router-tabs"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'service', label: s('tabService') },
            { value: 'models', label: s('tabModels') },
            { value: 'policies', label: s('tabPolicies') },
            { value: 'bench', label: s('tabBench') }
          ]}
        />
        {notice && <span className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</span>}
        {error && <span className="text-sm text-destructive">{error}</span>}
      </div>
      {snapshot &&
        (tab === 'service' ? (
          <ServiceTab snapshot={snapshot} s={s} busy={busy} onSave={save} />
        ) : tab === 'models' ? (
          <ModelsTab snapshot={snapshot} s={s} api={api} busy={busy} onSave={save} />
        ) : tab === 'policies' ? (
          <PoliciesTab snapshot={snapshot} s={s} busy={busy} onSave={save} />
        ) : (
          <BenchTab snapshot={snapshot} s={s} api={api} busy={busy} onSave={save} />
        ))}
    </div>
  )
}
