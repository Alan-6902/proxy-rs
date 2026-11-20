import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { RefreshCw, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AIHUB_CATALOG_KEY,
  type AihubCatalogModel,
  type AihubCatalogResponse,
  type AihubModelOverride,
  getAihubCatalog,
  refreshAihubCatalog,
  setAihubEnabledModels,
  setAihubModelOverrides,
} from '@/api/aihub'
import { extractErrorMessage } from '@/lib/utils'

const SELECT_CLASS =
  'h-9 rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50'
const ALL_CHANNELS = ''
const NO_DISCOUNT = 1
const MAX_ALIAS_CHARS = 64

interface Draft {
  alias: string
  contextWindow: string
}

const toDraft = (o?: AihubModelOverride): Draft => ({
  alias: o?.alias ?? '',
  contextWindow: o?.contextWindow ? String(o.contextWindow) : '',
})

const fromDraft = (d: Draft): AihubModelOverride => {
  const o: AihubModelOverride = {}
  if (d.alias.trim()) o.alias = d.alias.trim()
  const w = Number(d.contextWindow)
  if (d.contextWindow.trim() && Number.isInteger(w) && w > 0) o.contextWindow = w
  return o
}

const sameDraft = (a: Draft, b: Draft) => a.alias.trim() === b.alias.trim() && a.contextWindow.trim() === b.contextWindow.trim()

const price = (n?: number) => (n === undefined ? '—' : `$${n}`)

/** 「输入 $x · 输出 $y / 百万 token」，有阶梯或折扣时附注 */
function PriceText({ m }: { m: AihubCatalogModel }) {
  const tiered = (m.inputTiers?.length ?? 0) > 1
  return (
    <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground" title="单价 USD / 百万 token">
      输入 {price(m.inputPrice)} · 输出 {price(m.outputPrice)}
      {m.cachedInputPrice !== undefined && <> · 缓存 {price(m.cachedInputPrice)}</>}
      {tiered && <span className="ml-1 rounded bg-muted px-1 py-0.5 text-[10px]">阶梯</span>}
      {m.discount !== undefined && m.discount !== NO_DISCOUNT && (
        <span className="ml-1 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">{Math.round(m.discount * 100)}% 折扣系数</span>
      )}
    </span>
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
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [expanded, setExpanded] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [channel, setChannel] = useState(ALL_CHANNELS)
  const [onlySelected, setOnlySelected] = useState(false)

  const sync = (catalog: AihubCatalogResponse) => {
    setSelected(new Set(catalog.models.filter((m) => m.enabled).map((m) => m.modelName)))
    setDrafts(Object.fromEntries(catalog.models.map((m) => [m.modelName, toDraft(m.override)])))
  }

  useEffect(() => {
    if (open && data) sync(data)
  }, [open, data])

  const onSaved = (catalog: AihubCatalogResponse) => queryClient.setQueryData(AIHUB_CATALOG_KEY, catalog)

  const save = useMutation({
    mutationFn: async ({ ids, overrides }: { ids?: string[]; overrides?: Record<string, AihubModelOverride> }) => {
      let catalog = overrides ? await setAihubModelOverrides(overrides) : undefined
      if (ids) catalog = await setAihubEnabledModels(ids)
      return catalog!
    },
    onSuccess: (catalog) => {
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

  const models = useMemo(() => data?.models ?? [], [data])
  const channels = useMemo(() => [...new Set(models.map((m) => m.channel))].sort(), [models])
  const visible = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return models.filter((m) => {
      if (channel !== ALL_CHANNELS && m.channel !== channel) return false
      if (onlySelected && !selected.has(m.modelName)) return false
      const haystack = `${m.modelName} ${m.alias} ${drafts[m.modelName]?.alias ?? ''}`.toLowerCase()
      return words.every((w) => haystack.includes(w))
    })
  }, [models, search, channel, onlySelected, selected, drafts])

  const selectionChanged = models.some((m) => m.enabled !== selected.has(m.modelName))
  const overridesChanged = models.some((m) => drafts[m.modelName] && !sameDraft(drafts[m.modelName], toDraft(m.override)))
  const busy = save.isPending || isFetching || refresh.isPending

  const setMany = (names: string[], on: boolean) => setSelected((previous) => {
    const next = new Set(previous)
    for (const n of names) {
      if (on) next.add(n)
      else next.delete(n)
    }
    return next
  })

  const submit = () => {
    const overrides = Object.fromEntries(
      models.map((m) => [m.modelName, fromDraft(drafts[m.modelName] ?? toDraft(m.override))] as const)
        .filter(([, o]) => Object.keys(o).length > 0),
    )
    save.mutate({ ids: selectionChanged ? [...selected] : undefined, overrides: overridesChanged ? overrides : undefined })
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!save.isPending) onOpenChange(value) }}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>AIHub 模型目录</DialogTitle>
          <DialogDescription>
            目录和单价来自 AIHub 官网模型页，每 6 小时更新一次，只列文本模型。勾选的模型才会出现在 /v1/models；
            点「设置」可以给模型起对外名字（例如把 Claude Code 里的名字映射过来），也可以填上下文窗口。没勾选的模型用原名照样能调用。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[12rem] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="搜索模型名，如 claude opus" className="h-9 pl-8" aria-label="搜索模型" />
          </div>
          <select className={SELECT_CLASS} value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="按渠道筛选">
            <option value={ALL_CHANNELS}>全部渠道</option>
            {channels.map((c) => <option key={c} value={c}>{c}</option>)}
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
          <Button size="sm" variant="ghost" className="ml-auto text-xs" onClick={() => refresh.mutate()} disabled={busy}
            title={data?.fetchedMs ? `上次更新 ${new Date(data.fetchedMs).toLocaleString()}` : '还没有拉取过目录'}>
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refresh.isPending ? 'animate-spin' : ''}`} />更新目录
          </Button>
        </div>
        {data?.lastError && <p className="text-xs text-amber-700 dark:text-amber-300">上次更新失败，正在用缓存：{data.lastError}</p>}

        {isLoading ? (
          <p className="py-6 text-center text-sm text-muted-foreground" role="status">正在加载模型目录...</p>
        ) : error ? (
          <p className="text-sm text-destructive" role="alert">加载失败：{extractErrorMessage(error)}</p>
        ) : (
          <div className="max-h-[52vh] space-y-1.5 overflow-y-auto pr-1">
            {models.length === 0 && <p className="py-4 text-sm text-muted-foreground">目录还没拉到，点「更新目录」重试。</p>}
            {visible.map((m) => {
              const draft = drafts[m.modelName] ?? toDraft(m.override)
              const isOpen = expanded === m.modelName
              const alias = draft.alias.trim()
              const id = `aihub-model-${m.modelName}`
              return (
                <div key={m.modelName} className="rounded-lg border px-3 py-2">
                  <div className="flex min-h-9 items-center gap-3">
                    <Checkbox checked={selected.has(m.modelName)} disabled={busy} aria-label={`选择 ${m.modelName}`}
                      onCheckedChange={(checked) => setMany([m.modelName], checked === true)} />
                    <span className="min-w-0 flex-1">
                      <span className="block break-all font-mono text-sm font-medium">
                        {alias ? <>{alias} <span className="font-normal text-muted-foreground">← {m.modelName}</span></> : m.modelName}
                      </span>
                      <span className="block break-all text-[11px] text-muted-foreground">
                        {m.channel} · {m.alias}
                        {m.isThinking && <span className="ml-1.5 rounded bg-muted px-1 py-0.5">思考</span>}
                        {draft.contextWindow && <span className="ml-1.5 rounded bg-primary/10 px-1 py-0.5 text-primary">上下文 {Number(draft.contextWindow).toLocaleString()}</span>}
                      </span>
                    </span>
                    <PriceText m={m} />
                    <Button size="sm" variant="ghost" className="shrink-0" aria-expanded={isOpen} aria-controls={`${id}-settings`}
                      onClick={() => setExpanded(isOpen ? null : m.modelName)} disabled={busy}>
                      {isOpen ? '收起' : '设置'}
                    </Button>
                  </div>
                  {isOpen && (
                    <div id={`${id}-settings`} className="mt-2 grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label htmlFor={`${id}-alias`} className="text-xs text-muted-foreground">对外模型名</label>
                        <Input id={`${id}-alias`} className="h-9 font-mono" placeholder={m.modelName} value={draft.alias} maxLength={MAX_ALIAS_CHARS}
                          disabled={busy} onChange={(e) => setDrafts((p) => ({ ...p, [m.modelName]: { ...draft, alias: e.target.value } }))} />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor={`${id}-window`} className="text-xs text-muted-foreground">上下文窗口（tokens，可空）</label>
                        <Input id={`${id}-window`} className="h-9 tabular-nums" inputMode="numeric" placeholder="如 200000" value={draft.contextWindow}
                          disabled={busy} onChange={(e) => setDrafts((p) => ({ ...p, [m.modelName]: { ...draft, contextWindow: e.target.value.replace(/\D/g, '') } }))} />
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {data && selected.size === 0 && <p className="text-xs text-amber-700 dark:text-amber-300">保存后 /v1/models 将为空。</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={save.isPending}>关闭</Button>
          <Button onClick={submit} disabled={!data || !!error || !(selectionChanged || overridesChanged) || busy}>
            {save.isPending ? '保存中...' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
