import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, RefreshCw, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AIHUB_CATALOG_KEY,
  AIHUB_KEYS_KEY,
  AIHUB_TEST_PROTOCOLS,
  DEFAULT_AIHUB_TEST_PROTOCOL,
  type AihubCatalogModel,
  type AihubCatalogResponse,
  type AihubModelOverride,
  type AihubTestProtocol,
  addAihubCustomModel,
  getAihubCatalog,
  refreshAihubCatalog,
  removeAihubCustomModel,
  setAihubEnabledModels,
  setAihubModelOverrides,
  testAihubCustomModel,
} from '@/api/aihub'
import { extractErrorMessage } from '@/lib/utils'

const SELECT_CLASS =
  'h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const ALL_CHANNELS = ''
const NO_DISCOUNT = 1
const MAX_ALIAS_CHARS = 64
const MAX_MODEL_ID_CHARS = 200
const MODEL_ID = /^[!-~]+$/
const CUSTOM_CHANNEL = 'CUSTOM'
const channelLabel = (channel: string) => channel === CUSTOM_CHANNEL ? '自定义' : channel

interface Draft {
  alias: string
  contextWindow: string
  inputPrice: string
  outputPrice: string
}

type CustomAction =
  | { kind: 'add' | 'test'; modelName: string; protocol: AihubTestProtocol }
  | { kind: 'remove'; modelName: string }

const toDraft = (o?: AihubModelOverride): Draft => ({
  alias: o?.alias ?? '',
  contextWindow: String(o?.contextWindow ?? ''),
  inputPrice: String(o?.inputPrice ?? ''),
  outputPrice: String(o?.outputPrice ?? ''),
})

const fromDraft = (d: Draft): AihubModelOverride => {
  const o: AihubModelOverride = {}
  if (d.alias.trim()) o.alias = d.alias.trim()
  if (d.contextWindow.trim()) o.contextWindow = Number(d.contextWindow)
  if (d.inputPrice.trim()) o.inputPrice = Number(d.inputPrice)
  if (d.outputPrice.trim()) o.outputPrice = Number(d.outputPrice)
  return o
}

const sameDraft = (a: Draft, b: Draft) =>
  a.alias.trim() === b.alias.trim() && a.contextWindow.trim() === b.contextWindow.trim()
  && a.inputPrice.trim() === b.inputPrice.trim() && a.outputPrice.trim() === b.outputPrice.trim()

const validPrice = (value: string) => !value.trim() || (Number.isFinite(Number(value)) && Number(value) >= 0)
const validWindow = (value: string) => !value.trim() || (Number.isSafeInteger(Number(value)) && Number(value) > 0)

const price = (n?: number) => (n === undefined ? '—' : `$${n}`)

/** 「输入 $x · 输出 $y / 百万 token」，有阶梯或折扣时附注 */
function PriceText({ m }: { m: AihubCatalogModel }) {
  const tiered = (m.inputTiers?.length ?? 0) > 1
  if (m.custom && (m.inputPrice === undefined || m.outputPrice === undefined)) {
    return <span className="text-xs text-muted-foreground">单价未配置</span>
  }
  return (
    <span className="text-xs tabular-nums text-muted-foreground" title="单价 USD / 百万 token">
      输入 {price(m.inputPrice)} · 输出 {price(m.outputPrice)}
      {m.cachedInputPrice !== undefined && <> · 缓存 {price(m.cachedInputPrice)}</>}
      {tiered && <span className="ml-1 rounded bg-muted px-1 py-0.5 text-[10px]">阶梯</span>}
      {m.discount !== undefined && m.discount !== NO_DISCOUNT && (
        <span className="ml-1 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">{Math.round(m.discount * 100)}% 折扣系数</span>
      )}
    </span>
  )
}

function TestProtocolSelect({ id, value, disabled, onChange }: {
  id: string
  value: AihubTestProtocol
  disabled: boolean
  onChange: (protocol: AihubTestProtocol) => void
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium">测试协议</label>
      <select id={id} className={`${SELECT_CLASS} h-11 w-full`} value={value} disabled={disabled}
        onChange={(e) => onChange(e.target.value as AihubTestProtocol)}>
        {Object.entries(AIHUB_TEST_PROTOCOLS).map(([protocol, name]) => <option key={protocol} value={protocol}>{name}</option>)}
      </select>
    </div>
  )
}

function CustomModelTest({ model, busy, pending, onAction }: {
  model: AihubCatalogModel
  busy: boolean
  pending: boolean
  onAction: (action: CustomAction) => void
}) {
  const [protocol, setProtocol] = useState(model.test?.protocol ?? DEFAULT_AIHUB_TEST_PROTOCOL)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const test = model.test
  const info = test?.info
  const usage = info?.usage
  return (
    <div className="space-y-2 border-t pt-3 sm:col-span-2">
      <div className="space-y-1 text-xs" role={test?.error ? 'alert' : 'status'}>
        <p className="font-medium">
          {pending ? '正在测试…' : test?.error ? '测试未通过' : info ? '测试通过' : '待测试'}
          {test && !pending && <span className="ml-2 font-normal text-muted-foreground">
            {AIHUB_TEST_PROTOCOLS[test.protocol]} · {new Date(test.testedMs).toLocaleString()}
          </span>}
        </p>
        {!pending && test?.error && <p className="text-destructive">{test.error}</p>}
        {!pending && test && info && (
          <dl className="grid gap-x-4 gap-y-1 text-muted-foreground sm:grid-cols-2">
            <div className="break-all"><dt className="inline">上游模型 </dt><dd className="inline font-mono text-foreground">{info.returnedModel ?? '未返回'}</dd></div>
            <div><dt className="inline">耗时 </dt><dd className="inline tabular-nums">{test.elapsedMs.toLocaleString()} ms</dd></div>
            <div><dt className="inline">上下文 </dt><dd className="inline tabular-nums">{info.contextWindow?.toLocaleString() ?? '未返回'}</dd></div>
            <div><dt className="inline">输入 / 输出 Token </dt><dd className="inline tabular-nums">{usage ? `${(usage.input + usage.cacheRead + usage.cacheWrite).toLocaleString()} / ${usage.output.toLocaleString()}` : '未返回'}</dd></div>
          </dl>
        )}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <TestProtocolSelect id="aihub-retest-protocol" value={protocol} disabled={busy} onChange={setProtocol} />
        <Button variant="outline" className="h-11" disabled={busy} onClick={() => onAction({ kind: 'test', modelName: model.modelName, protocol })}>
          {pending ? '测试中…' : '重新测试'}
        </Button>
        {!confirmRemove && <Button variant="ghost" className="ml-auto h-11 text-destructive" disabled={busy} onClick={() => setConfirmRemove(true)}>移除自定义</Button>}
      </div>
      {confirmRemove && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>移除本地模型配置和测试记录。</span>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRemove(false)}>取消</Button>
          <Button variant="destructive" size="sm" disabled={busy} onClick={() => onAction({ kind: 'remove', modelName: model.modelName })}>确认移除</Button>
        </div>
      )}
    </div>
  )
}

export function AihubModelDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const queryClient = useQueryClient()
  const { data, isLoading, error, isFetching } = useQuery({
    queryKey: AIHUB_CATALOG_KEY,
    queryFn: getAihubCatalog,
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const [selection, setSelection] = useState<Map<string, boolean>>(new Map())
  const [drafts, setDrafts] = useState<Map<string, Draft>>(new Map())
  const [expanded, setExpanded] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [channel, setChannel] = useState(ALL_CHANNELS)
  const [onlySelected, setOnlySelected] = useState(false)
  const [adding, setAdding] = useState(false)
  const [modelName, setModelName] = useState('')
  const [protocol, setProtocol] = useState(DEFAULT_AIHUB_TEST_PROTOCOL)

  useEffect(() => {
    if (open) return
    setSelection(new Map())
    setDrafts(new Map())
    setExpanded(null)
    setAdding(false)
    setModelName('')
  }, [open])

  const onSaved = (catalog: AihubCatalogResponse) => queryClient.setQueryData(AIHUB_CATALOG_KEY, catalog)

  const save = useMutation({
    mutationFn: async ({ ids, overrides }: { ids?: string[]; overrides?: Record<string, AihubModelOverride> }) => {
      let catalog = overrides ? await setAihubModelOverrides(overrides) : undefined
      if (ids) catalog = await setAihubEnabledModels(ids)
      return catalog!
    },
    onSuccess: (catalog) => {
      setSelection(new Map())
      setDrafts(new Map())
      onSaved(catalog)
      toast.success(`已保存，/v1/models 返回 ${catalog.models.filter((m) => m.enabled).length} 个模型`)
    },
    onError: (e) => toast.error(`保存失败：${extractErrorMessage(e)}`),
  })

  const refresh = useMutation({
    mutationFn: refreshAihubCatalog,
    onSuccess: (catalog) => {
      onSaved(catalog)
      toast.success(`目录已更新：${catalog.models.length} 个文本模型`)
    },
    onError: (e) => toast.error(extractErrorMessage(e)),
  })

  const custom = useMutation({
    mutationFn: (action: CustomAction) => {
      if (action.kind === 'remove') return removeAihubCustomModel(action.modelName)
      const request = action.kind === 'add' ? addAihubCustomModel : testAihubCustomModel
      return request(action.modelName, action.protocol)
    },
    onSuccess: (catalog, action) => {
      onSaved(catalog)
      if (action.kind === 'add') {
        setAdding(false)
        setModelName('')
        setSearch(action.modelName)
        setChannel(ALL_CHANNELS)
        setOnlySelected(false)
        setExpanded(action.modelName)
      }
      if (action.kind === 'remove') {
        setSelection((previous) => {
          const next = new Map(previous)
          next.delete(action.modelName)
          return next
        })
        setDrafts((previous) => {
          const next = new Map(previous)
          next.delete(action.modelName)
          return next
        })
        setExpanded(null)
      }
    },
    onError: (e, action) => {
      if (action.kind !== 'add') toast.error(extractErrorMessage(e))
      void queryClient.invalidateQueries({ queryKey: AIHUB_CATALOG_KEY })
    },
    onSettled: (_data, _error, action) => {
      if (action.kind !== 'remove') void queryClient.invalidateQueries({ queryKey: AIHUB_KEYS_KEY })
    },
  })

  const models = useMemo(() => data?.models ?? [], [data])
  const selected = useMemo(() => new Set(models.filter((m) => selection.get(m.modelName) ?? m.enabled)
    .map((m) => m.modelName)), [models, selection])
  const channels = useMemo(() => [...new Set(models.map((m) => m.channel))].sort(), [models])
  const visible = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return models.filter((m) => {
      if (channel !== ALL_CHANNELS && m.channel !== channel) return false
      if (onlySelected && !selected.has(m.modelName)) return false
      const haystack = `${m.modelName} ${m.alias} ${drafts.get(m.modelName)?.alias ?? ''}`.toLowerCase()
      return words.every((w) => haystack.includes(w))
    })
  }, [models, search, channel, onlySelected, selected, drafts])

  const selectionChanged = models.some((m) => m.enabled !== selected.has(m.modelName))
  const overridesChanged = models.some((m) => !sameDraft(drafts.get(m.modelName) ?? toDraft(m.override), toDraft(m.override)))
  const invalidDraft = [...drafts.values()].some((d) => !validWindow(d.contextWindow) || !validPrice(d.inputPrice) || !validPrice(d.outputPrice))
  const busy = save.isPending || isFetching || refresh.isPending || custom.isPending
  const newModelName = modelName.trim()
  const validName = MODEL_ID.test(newModelName) && newModelName.length <= MAX_MODEL_ID_CHARS

  const setMany = (names: string[], on: boolean) => setSelection((previous) => {
    const next = new Map(previous)
    for (const name of names) next.set(name, on)
    return next
  })

  const submit = () => {
    const overrides = Object.fromEntries(
      models.map((m) => [m.modelName, fromDraft(drafts.get(m.modelName) ?? toDraft(m.override))] as const)
        .filter(([, o]) => Object.keys(o).length > 0),
    )
    save.mutate({ ids: selectionChanged ? [...selected] : undefined, overrides: overridesChanged ? overrides : undefined })
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!save.isPending && !custom.isPending) onOpenChange(value) }}>
      <DialogContent className="flex max-h-[90dvh] flex-col gap-3 overflow-y-auto p-4 sm:max-w-3xl sm:p-6">
        <DialogHeader>
          <DialogTitle>AIHub 模型目录</DialogTitle>
          <DialogDescription>
            公开文本模型和单价每 6 小时从 AIHub 更新。内部模型可按 ID 添加并测试。勾选并保存后，模型才出现在 /v1/models。
          </DialogDescription>
        </DialogHeader>

        {adding && (
          <form id="aihub-custom-model-form" className="space-y-2 rounded-lg border bg-muted/30 p-3" onSubmit={(e) => {
            e.preventDefault()
            if (validName && !busy) custom.mutate({ kind: 'add', modelName: newModelName, protocol })
          }}>
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="space-y-1">
                <label htmlFor="aihub-custom-model-id" className="block text-xs font-medium">上游模型 ID</label>
                <Input id="aihub-custom-model-id" className="h-11 font-mono"
                  value={modelName} maxLength={MAX_MODEL_ID_CHARS} placeholder="如 team/internal-model" required
                  autoFocus autoComplete="off" spellCheck={false} disabled={busy} aria-describedby="aihub-custom-model-note"
                  aria-invalid={!!newModelName && !validName}
                  onChange={(e) => { setModelName(e.target.value); if (custom.isError) custom.reset() }} />
              </div>
              <TestProtocolSelect id="aihub-add-test-protocol" value={protocol} disabled={busy} onChange={setProtocol} />
            </div>
            <p id="aihub-custom-model-note" className="text-xs text-muted-foreground">
              测试使用优先级最高的可用 Key，发一条短请求，可能计费。测试未通过时也会保留模型，可重试。
            </p>
            {newModelName && !validName && <p className="text-xs text-destructive" role="alert">模型 ID 只能包含不带空白的 ASCII 字符。</p>}
            {custom.error && custom.variables?.kind === 'add' && <p className="text-xs text-destructive" role="alert">{extractErrorMessage(custom.error)}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={() => setAdding(false)}>取消</Button>
              <Button type="submit" className="h-11" disabled={!validName || busy}>
                {custom.isPending ? '正在测试…' : '添加并测试'}
              </Button>
            </div>
          </form>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-[1_1_12rem]">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索模型名，如 claude opus" className="h-9 pl-8" aria-label="搜索模型" />
          </div>
          <select className={SELECT_CLASS} value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="按渠道筛选">
            <option value={ALL_CHANNELS}>全部渠道</option>
            {channels.map((c) => <option key={c} value={c}>{channelLabel(c)}</option>)}
          </select>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox checked={onlySelected} onCheckedChange={(v) => setOnlySelected(v === true)} aria-label="只看已勾选" />只看已勾选
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setMany(visible.map((m) => m.modelName), true)} disabled={busy || !data}>勾选当前列表</Button>
          <Button size="sm" variant="outline" onClick={() => setMany(visible.map((m) => m.modelName), false)} disabled={busy || !data}>取消当前列表</Button>
          <span className="text-xs text-muted-foreground" role="status">
            显示 {visible.length} · 已选 {models.filter((m) => selected.has(m.modelName)).length} / {models.length}
          </span>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" className="h-11" onClick={() => refresh.mutate()} disabled={busy}
              title={data?.fetchedMs ? `上次更新 ${new Date(data.fetchedMs).toLocaleString()}` : '还没有拉取过目录'}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refresh.isPending ? 'motion-safe:animate-spin' : ''}`} />更新目录
            </Button>
            <Button size="sm" variant="outline" className="h-11" aria-expanded={adding} disabled={busy || adding}
              onClick={() => { custom.reset(); setAdding(true) }}>
              <Plus className="mr-1.5 h-3.5 w-3.5" />添加自定义
            </Button>
          </div>
        </div>
        {data?.lastError && <p className="text-xs text-amber-700 dark:text-amber-300">上次更新失败，正在用缓存：{data.lastError}</p>}

        {isLoading ? (
          <p className="py-6 text-center text-sm text-muted-foreground" role="status">正在加载模型目录...</p>
        ) : error ? (
          <p className="text-sm text-destructive" role="alert">加载失败：{extractErrorMessage(error)}</p>
        ) : (
          <div className="min-h-20 max-h-[52vh] min-w-0 space-y-1.5 overflow-y-auto pr-1">
            {visible.length === 0 && <p className="py-4 text-sm text-muted-foreground">{models.length ? '没有符合条件的模型。' : '目录为空，可更新公开目录或添加自定义模型。'}</p>}
            {visible.map((m) => {
              const draft = drafts.get(m.modelName) ?? toDraft(m.override)
              const changeDraft = (patch: Partial<Draft>) => setDrafts((previous) => new Map(previous).set(m.modelName, { ...draft, ...patch }))
              const isOpen = expanded === m.modelName
              const alias = draft.alias.trim()
              const id = `aihub-model-${m.modelName}`
              return (
                <div key={m.modelName} className="rounded-lg border px-3 py-2">
                  <div className="grid min-h-9 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:flex">
                    <Checkbox checked={selected.has(m.modelName)} disabled={busy} aria-label={`选择 ${m.modelName}`}
                      onCheckedChange={(checked) => setMany([m.modelName], checked === true)} />
                    <span className="min-w-0 flex-1">
                      <span className="block break-all font-mono text-sm font-medium">
                        {alias ? <>{alias} <span className="font-normal text-muted-foreground">← {m.modelName}</span></> : m.modelName}
                      </span>
                      <span className="block break-all text-xs text-muted-foreground">
                        {channelLabel(m.channel)}{m.alias && ` · ${m.alias}`}
                        {m.custom && <> · {m.test?.info ? '测试通过' : m.test?.error ? '测试未通过' : '待测试'}</>}
                        {m.isThinking && <span className="ml-1.5 rounded bg-muted px-1 py-0.5">思考</span>}
                        {draft.contextWindow && validWindow(draft.contextWindow) && <span className="ml-1.5 rounded bg-primary/10 px-1 py-0.5 text-primary">上下文 {Number(draft.contextWindow).toLocaleString()}</span>}
                      </span>
                    </span>
                    <span className="col-start-2 row-start-2 min-w-0 sm:max-w-[40%] sm:text-right"><PriceText m={m} /></span>
                    <Button size="sm" variant="ghost" className="col-start-3 row-start-1 h-11 shrink-0" aria-expanded={isOpen} aria-controls={`${id}-settings`}
                      onClick={() => setExpanded(isOpen ? null : m.modelName)} disabled={busy}>
                      {isOpen ? '收起' : '设置'}
                    </Button>
                  </div>
                  {isOpen && (
                    <div id={`${id}-settings`} className="mt-2 grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label htmlFor={`${id}-alias`} className="text-xs text-muted-foreground">对外模型名</label>
                        <Input id={`${id}-alias`} className="h-9 font-mono" placeholder={m.modelName} value={draft.alias} maxLength={MAX_ALIAS_CHARS}
                          disabled={busy} onChange={(e) => changeDraft({ alias: e.target.value })} />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor={`${id}-window`} className="text-xs text-muted-foreground">上下文窗口（tokens，可空）</label>
                        <Input id={`${id}-window`} className="h-9 tabular-nums" inputMode="numeric" placeholder={String(m.test?.info?.contextWindow ?? '如 200000')}
                          value={draft.contextWindow} aria-invalid={!validWindow(draft.contextWindow)}
                          disabled={busy} onChange={(e) => changeDraft({ contextWindow: e.target.value.replace(/\D/g, '') })} />
                      </div>
                      {m.custom && m.channel === CUSTOM_CHANNEL && <>
                        {([['inputPrice', '输入单价'], ['outputPrice', '输出单价']] as const).map(([field, label]) => (
                          <div key={field} className="space-y-1">
                            <label htmlFor={`${id}-${field}`} className="text-xs text-muted-foreground">{label}（USD / 百万 Token）</label>
                            <Input id={`${id}-${field}`} className="h-9 tabular-nums" inputMode="decimal" placeholder="未配置"
                              value={draft[field]} aria-invalid={!validPrice(draft[field])}
                              disabled={busy} onChange={(e) => changeDraft({ [field]: e.target.value })} />
                          </div>
                        ))}
                        <p className="text-xs text-muted-foreground sm:col-span-2">填齐输入和输出单价后可本地估算后续请求的费用。</p>
                      </>}
                      {m.custom && <CustomModelTest model={m} busy={busy}
                        pending={custom.isPending && custom.variables?.kind === 'test' && custom.variables.modelName === m.modelName}
                        onAction={(action) => custom.mutate(action)} />}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {data && selected.size === 0 && <p className="text-xs text-amber-700 dark:text-amber-300">保存后 /v1/models 将为空。</p>}
        {invalidDraft && <p className="text-xs text-destructive" role="alert">上下文窗口须为正整数，单价须为非负数字。</p>}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={save.isPending || custom.isPending}>关闭</Button>
          <Button onClick={submit} disabled={!data || !!error || !(selectionChanged || overridesChanged) || busy || invalidDraft}>
            {save.isPending ? '保存中...' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
