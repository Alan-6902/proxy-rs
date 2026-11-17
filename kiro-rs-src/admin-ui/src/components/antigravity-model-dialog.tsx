import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { scanAgModels, setAgEnabledModels } from '@/api/credentials'
import { AG_MODEL_CATALOG_KEY, useAgAccounts, useAgModelCatalog } from '@/hooks/use-credentials'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { defaultVariantId, groupCatalogModels, parseModelVariant, type AgModelGroup } from '@/lib/antigravity-models'
import { cn, extractErrorMessage } from '@/lib/utils'

const formatContextWindow = (tokens: number) => {
  if (tokens <= 0) return '未知'
  return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(2))}M` : `${Math.round(tokens / 1000)}K`
}

export function AntigravityModelDialog({ open, onOpenChange }: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const { data, isLoading, error, isFetching } = useAgModelCatalog(open)
  const { data: accountsData } = useAgAccounts(open)
  const accountLabel = (id: number) => accountsData?.accounts.find((account) => account.id === id)?.email.split('@')[0] ?? `#${id}`
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (!open) setDirty(false)
    else if (data && !dirty) {
      setSelected(new Set(data.models.filter((model) => model.enabled).map((model) => model.id)))
    }
  }, [open, data, dirty])

  const save = useMutation({
    mutationFn: () => setAgEnabledModels([...selected]),
    onSuccess: (catalog) => {
      queryClient.setQueryData(AG_MODEL_CATALOG_KEY, catalog)
      setDirty(false)
      toast.success(`已保存，对外提供 ${groupCatalogModels(catalog.models.filter((m) => m.enabled)).length} 款模型及已选思考档位；请在 Magpie 重新获取模型`)
    },
    onError: (e) => toast.error(`保存失败：${extractErrorMessage(e)}`),
  })
  const scan = useMutation({
    mutationFn: scanAgModels,
    onSuccess: ({ scan: results, ...catalog }) => {
      queryClient.setQueryData(AG_MODEL_CATALOG_KEY, catalog)
      void queryClient.invalidateQueries({ queryKey: ['ag-accounts'] })
      const failed = results.filter((result) => !result.ok)
      if (failed.length === 0) toast.success(`已扫描 ${results.length} 个账号`)
      else toast.warning(`扫描完成，${failed.length} 个账号失败：${failed.map((result) => result.email).join('、')}`)
    },
    onError: (e) => toast.error(`扫描失败：${extractErrorMessage(e)}`),
  })

  const models = data?.models ?? []
  const groups = useMemo(() => groupCatalogModels(models, selected), [models, selected])

  const changed = models.some((model) => model.enabled !== selected.has(model.id))
  const busy = save.isPending || scan.isPending || isFetching
  const selectedGroupCount = groups.filter((group) => group.variants.some((v) => selected.has(v.id))).length
  const selectedIdCount = models.filter((model) => selected.has(model.id)).length

  const toggleGroup = (group: AgModelGroup, checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const variant of group.variants) next.delete(variant.id)
      if (checked) next.add(defaultVariantId(group))
      return next
    })
    setDirty(true)
  }

  const toggleVariant = (id: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setDirty(true)
  }

  const handleSelectAllGroups = () => {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const group of groups) {
        if (!group.variants.some((v) => next.has(v.id))) {
          next.add(defaultVariantId(group))
        }
      }
      return next
    })
    setDirty(true)
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!save.isPending) onOpenChange(value) }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Antigravity 模型配置</DialogTitle>
          <DialogDescription>
            每款模型对外提供一个 ID，接口同步已勾选的思考强度，Magpie 获取后可选择对应档位。额度按 Gemini 与其他模型两个共享池展示。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={handleSelectAllGroups} disabled={busy || !data}>全选模型</Button>
          <Button size="sm" variant="outline" onClick={() => { setSelected(new Set()); setDirty(true) }} disabled={busy || !data}>全不选</Button>
          <Button size="sm" variant="outline" onClick={() => scan.mutate()} disabled={busy}>
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${scan.isPending ? 'animate-spin' : ''}`} />{scan.isPending ? '扫描中...' : '扫描账号'}
          </Button>
          <span className="text-xs text-muted-foreground" role="status">
            已选 {selectedGroupCount} / {groups.length} 款模型（{selectedIdCount} 个模式）
          </span>
        </div>
        {isLoading ? (
          <p className="py-6 text-center text-sm text-muted-foreground" role="status">正在加载模型目录...</p>
        ) : error ? (
          <p className="text-sm text-destructive" role="alert">加载失败：{extractErrorMessage(error)}</p>
        ) : (
          <div className="max-h-[50vh] space-y-2 overflow-y-auto">
            {groups.length === 0 && <p className="py-4 text-sm text-muted-foreground">暂无可用模型，请先更新账号额度。</p>}
            {groups.map((group) => {
              const checkboxId = `ag-group-${group.baseId}`
              const groupSelected = group.variants.some((variant) => selected.has(variant.id))
              const singleVariant = group.variants.length === 1 ? group.variants[0] : null
              const singleModeLabel = singleVariant ? parseModelVariant(singleVariant.id).modeLabel : null
              return (
                <div
                  key={group.baseId}
                  className={cn(
                    'flex min-h-12 flex-wrap items-center justify-between gap-3 rounded-lg border p-3 transition-colors',
                    groupSelected ? 'border-primary/40 bg-primary/[0.03]' : 'hover:bg-muted/40',
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <Checkbox
                      id={checkboxId}
                      className="mt-0.5"
                      checked={groupSelected}
                      disabled={busy}
                      aria-label={`对外提供 ${group.displayName}`}
                      onCheckedChange={(checked) => toggleGroup(group, checked === true)}
                    />
                    <label htmlFor={checkboxId} className="min-w-0 flex-1 cursor-pointer">
                      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="break-words text-sm font-medium">{group.displayName}</span>
                        <span
                          className="shrink-0 text-xs tabular-nums text-muted-foreground"
                          title={group.contextWindow > 0 ? `上下文容量：${group.contextWindow.toLocaleString()} tokens` : '上游未提供上下文容量'}
                        >
                          {formatContextWindow(group.contextWindow)}
                        </span>
                      </span>
                      <span className="block break-all font-mono text-xs text-muted-foreground">{group.baseId}</span>
                      {group.accountIds.length > 0 && (
                        <span className="mt-1 flex flex-wrap gap-1" aria-label="支持该模型的账号">
                          {group.accountIds.map((id) => (
                            <span key={id} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{accountLabel(id)}</span>
                          ))}
                        </span>
                      )}
                    </label>
                  </div>
                  {singleVariant ? (
                    singleModeLabel && (
                      <span className="shrink-0 rounded bg-muted px-2 py-1 text-xs text-muted-foreground" title={singleVariant.id}>
                        {singleModeLabel}
                      </span>
                    )
                  ) : (
                    <div role="group" aria-label={`${group.displayName} 思考模式`} className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {group.variants.map((variant) => {
                        const active = selected.has(variant.id)
                        return (
                          <button
                            key={variant.id}
                            type="button"
                            disabled={busy}
                            aria-pressed={active}
                            title={variant.isFallback ? `${variant.id}（上游未单独开放 Max 时自动落到 High）` : variant.id}
                            onClick={() => toggleVariant(variant.id)}
                            className={cn(
                              'inline-flex h-8 min-w-[2.5rem] cursor-pointer items-center justify-center rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
                              active
                                ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                                : 'border-border bg-background text-muted-foreground hover:border-foreground/30 hover:text-foreground',
                            )}
                          >
                            {variant.modeLabel}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {data && selected.size === 0 && <p className="text-xs text-amber-700 dark:text-amber-300">保存后不再提供模型，账号卡片也不展示模型额度。</p>}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={save.isPending}>关闭</Button>
          <Button onClick={() => save.mutate()} disabled={!data || !!error || !changed || busy}>
            {save.isPending ? '保存中...' : '保存配置'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
