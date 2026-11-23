import { useState } from 'react'
import { toast } from 'sonner'
import { Check, ChevronDown, Clock, GripVertical, Pencil, RefreshCw, RotateCcw, Trash2, X } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { formatLastUsed } from '@/components/credential-card'
import {
  useDeleteAgAccount,
  useRefreshAgAccount,
  useResetAgAccountFailures,
  useSetAgAccountDisabled,
  useSetAgAccountModelDisabled,
  useSetAgAccountDisplayName,
} from '@/hooks/use-credentials'
import { cn, extractErrorMessage } from '@/lib/utils'
import type { AgAccount, AgCatalogModel } from '@/types/api'
import { quotaRows, type QuotaRow, type QuotaWindow } from '@/lib/antigravity-quota'

/** 与 Kiro 卡片一致：剩余低于 20% 标红，低于 50% 标黄 */
const CRITICAL_REMAINING_FRACTION = 0.2
const WARNING_REMAINING_FRACTION = 0.5
const FULL_PERCENT = 100

/** 有扣减（< 1）时向上封顶到 99%，避免 0.99992 四舍五入成 100% 掩盖已开始计费与重置时刻 */
const formatRemainingPercent = (fraction: number) =>
  fraction >= 1 ? FULL_PERCENT : Math.min(FULL_PERCENT - 1, Math.round(fraction * FULL_PERCENT))

const fillTone = (fraction: number) =>
  fraction <= CRITICAL_REMAINING_FRACTION ? 'usage-fill--critical' : fraction <= WARNING_REMAINING_FRACTION ? 'usage-fill--warning' : ''

const textTone = (fraction: number) =>
  fraction <= CRITICAL_REMAINING_FRACTION
    ? 'text-destructive'
    : fraction <= WARNING_REMAINING_FRACTION
      ? 'text-amber-600 dark:text-amber-400'
      : 'text-emerald-600 dark:text-emerald-400'

const pad2 = (n: number) => String(n).padStart(2, '0')

const agoFromMs = (ms: number | null) => formatLastUsed(ms ? new Date(ms).toISOString() : null)

const formatStamp = (at: Date) => `${pad2(at.getMonth() + 1)}/${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`

/** 「4h 43m」：距重置的剩余时长；stamp 为重置时刻，放进悬浮提示。已过重置点时显示待刷新而非 0h 0m */
const formatReset = (value: string, nowMs = Date.now()) => {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return null
  const stamp = formatStamp(at)
  const diffMs = at.getTime() - nowMs
  if (diffMs <= 0) return { left: '待刷新', stamp }
  const mins = Math.max(1, Math.round(diffMs / 60_000))
  const d = Math.floor(mins / 1440)
  const h = Math.floor((mins % 1440) / 60)
  const m = mins % 60
  return { left: d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`, stamp }
}

/** 额度刷新时间：「2026/11/20 12:01」 */
const formatQuotaUpdated = (ms: number | null) => {
  if (!ms) return '未刷新'
  const at = new Date(ms)
  return `${at.getFullYear()}/${pad2(at.getMonth() + 1)}/${pad2(at.getDate())} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`
}

interface QuotaTileProps {
  row: QuotaRow
  window: QuotaWindow
  enabled: boolean
  /** 占满整行：单窗口的行，或奇数块时的最后一块 */
  wide: boolean
}

/** 单池单窗口占一块磁贴；单窗口池标题写成「池名 (窗口)」 */
function QuotaTile({ row, window, enabled, wide }: QuotaTileProps) {
  const single = row.windows.length === 1
  const title = single ? `${row.label} (${window.label})` : `${row.label} · ${window.label}`
  const fraction = window.fraction === null ? null : Math.min(Math.max(window.fraction, 0), 1)
  const percent = fraction === null ? null : formatRemainingPercent(fraction)
  const reset = fraction !== null && window.resetTime ? formatReset(window.resetTime) : null
  return (
    <div
      className={cn('ag-tile', wide && 'col-span-2', !enabled && 'opacity-40')}
      title={reset ? `${title} 重置：${reset.stamp}` : title}
    >
      <div className="flex items-baseline justify-between gap-1.5">
        <span className="min-w-0 truncate text-[11px] text-muted-foreground">{title}</span>
        <strong className={cn('shrink-0 text-xs tabular-nums', fraction === null || !enabled ? 'text-muted-foreground' : fraction <= WARNING_REMAINING_FRACTION ? textTone(fraction) : 'text-foreground')}>
          {percent === null ? '—' : `${percent}%`}
        </strong>
      </div>
      <div
        className="usage-track"
        role="progressbar"
        aria-label={`${title} 剩余额度`}
        aria-valuemin={0}
        aria-valuemax={FULL_PERCENT}
        aria-valuenow={percent ?? undefined}
      >
        {fraction !== null && fraction > 0 && (
          <div className={cn('usage-fill', fillTone(fraction))} style={{ width: `${fraction * FULL_PERCENT}%` }} />
        )}
      </div>
      <div className="h-3.5 truncate text-[10px] leading-[0.875rem] tabular-nums text-muted-foreground/80">{reset?.left ?? ''}</div>
    </div>
  )
}

interface ModelSwitchListProps {
  rows: QuotaRow[]
  /** 同款模型合并为一个开关 */
  modelEnabled: (modelIds: string[]) => boolean
  pending: boolean
  onToggle: (modelIds: string[], enabled: boolean) => void
}

function ModelSwitchList({ rows, modelEnabled, pending, onToggle }: ModelSwitchListProps) {
  return (
    <div className="space-y-1" aria-label="模型开关">
      {rows.map((row, index) => (
        <div key={row.key} className={cn('space-y-0.5', index > 0 && 'border-t border-border/40 pt-1')}>
          {row.models.map((model) => {
            const active = modelEnabled(model.modelIds)
            return (
              <div key={model.id} className="flex min-h-[22px] items-center justify-between gap-1.5">
                <span className={cn('min-w-0 truncate text-[11px]', active ? 'text-foreground/90' : 'text-muted-foreground')} title={model.modelIds.join('、')}>
                  <span>{model.label}</span>
                  {model.modeLabels.length > 0 && (
                    <span className="ml-1 text-[10px] text-muted-foreground">{model.modeLabels.join(' · ')}</span>
                  )}
                </span>
                <Switch
                  size="sm"
                  checked={active}
                  onCheckedChange={(checked) => onToggle(model.modelIds, checked)}
                  disabled={pending}
                  title={active ? `关闭后此账号不再接 ${model.label}` : `开启后此账号重新接 ${model.label}`}
                  aria-label={`${active ? '关闭' : '开启'} ${model.label}`}
                />
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/** 紧凑订阅标签：ULTRA / PRO / FREE，未知套餐保留上游原名，完整名称放进悬浮提示 */
function SubscriptionBadge({ tier }: { tier: string | null }) {
  const name = tier?.trim() || '未知订阅'
  const key = name.toLowerCase()
  const isUltra = key.includes('ultra')
  const isPro = !isUltra && /\bpro\b|premium/.test(key)
  const isFree = /free|免费/.test(key)
  const short = isUltra ? 'ULTRA' : isPro ? 'PRO' : isFree ? 'FREE' : name
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wide',
        isUltra ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-white'
          : isPro ? 'bg-gradient-to-r from-blue-600 to-sky-500 text-white'
            : isFree ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : 'border text-muted-foreground',
      )}
      title={name}
    >
      {short}
    </span>
  )
}

export interface DragHandlers {
  dragging: boolean
  disabled?: boolean
  onDragStart: () => void
  onDragOver: () => void
  onDragEnd: () => void
  /** 键盘排序：-1 前移，1 后移 */
  onMove: (step: -1 | 1) => void
}

interface AntigravityAccountCardProps {
  account: AgAccount
  enabledModels: AgCatalogModel[]
  isCurrent: boolean
  drag: DragHandlers
}

export function AntigravityAccountCard({ account, enabledModels, isCurrent, drag }: AntigravityAccountCardProps) {
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const [editingName, setEditingName] = useState(false)
  const [nameValue, setNameValue] = useState('')
  const [nameError, setNameError] = useState<string | null>(null)
  const [showDetails, setShowDetails] = useState(false)
  const setDisplayName = useSetAgAccountDisplayName()
  const nameInputId = `ag-name-${account.id}`
  const title = account.displayName?.trim() ? `${account.displayName.trim()}（${account.email}）` : account.email
  const refresh = useRefreshAgAccount()
  const setDisabled = useSetAgAccountDisabled()
  const setModelDisabled = useSetAgAccountModelDisabled()
  const resetFailures = useResetAgAccountFailures()
  const remove = useDeleteAgAccount()
  const rows = quotaRows(account, enabledModels)
  const singleModelEnabled = (id: string) => {
    const model = enabledModels.find((entry) => entry.id === id)
    return !(account.disabledModels ?? []).includes(model?.upstreamModelId ?? id)
      && !(model?.module && account.disabledModules.includes(model.module))
  }
  const modelEnabled = (modelIds: string[]) => modelIds.some(singleModelEnabled)

  const handleRefresh = () => {
    refresh.mutate(account.id, {
      onSuccess: () => toast.success(`${account.email} 已刷新`),
      onError: (e) => toast.error(`刷新失败：${extractErrorMessage(e)}`),
    })
  }

  const handleReset = () => {
    resetFailures.mutate(account.id, {
      onSuccess: (res) => toast.success(res.message),
      onError: (e) => toast.error(`操作失败：${extractErrorMessage(e)}`),
    })
  }

  const handleToggle = () => {
    setDisabled.mutate(
      { id: account.id, disabled: !account.disabled },
      { onError: (e) => toast.error(`操作失败：${extractErrorMessage(e)}`) },
    )
  }

  const handleModelToggle = (models: string[], enabled: boolean) => {
    setModelDisabled.mutate(
      { id: account.id, models, disabled: !enabled },
      { onError: (e) => toast.error(`操作失败：${extractErrorMessage(e)}`) },
    )
  }

  const handleDelete = () => {
    remove.mutate(account.id, {
      onSuccess: () => {
        toast.success(`已删除 ${account.email}`)
        setShowDeleteDialog(false)
      },
      onError: (e) => toast.error(`删除失败：${extractErrorMessage(e)}`),
    })
  }

  const handleEditName = () => {
    setNameValue(account.displayName ?? '')
    setNameError(null)
    setEditingName(true)
  }

  const handleSaveName = () => {
    if (setDisplayName.isPending) return
    setNameError(null)
    setDisplayName.mutate(
      { id: account.id, displayName: nameValue.trim() || null },
      {
        onSuccess: () => setEditingName(false),
        onError: (e) => setNameError(`保存失败：${extractErrorMessage(e)}`),
      },
    )
  }

  const hasFailures = account.failureCount > 0 || account.refreshFailureCount > 0

  return (
    <>
      <Card
        draggable={!editingName && !drag.disabled}
        onDragStart={(e) => {
          if ((e.target as HTMLElement).closest('button:not([data-drag-handle]), input, textarea')) {
            e.preventDefault()
            return
          }
          e.dataTransfer.effectAllowed = 'move'
          drag.onDragStart()
        }}
        onDragOver={(e) => {
          e.preventDefault()
          drag.onDragOver()
        }}
        onDrop={(e) => e.preventDefault()}
        onDragEnd={drag.onDragEnd}
        className={cn(
          'credential-card ag-card',
          isCurrent && 'credential-card--current',
          account.disabled && 'credential-card--disabled',
          drag.dragging && 'opacity-40',
        )}
      >
        <div className="ag-card__body">
          <header className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              className="shrink-0 cursor-grab rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
              aria-label={`拖动排序 ${account.email}，也可用方向键移动`}
              title="拖动排序"
              data-drag-handle
              disabled={drag.disabled}
              onKeyDown={(e) => {
                const step = e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : 0
                if (step === 0) return
                e.preventDefault()
                drag.onMove(step)
              }}
            >
              <GripVertical className="h-3.5 w-3.5" />
            </button>
            {editingName ? (
              <form className="min-w-0 flex-1 space-y-1" onSubmit={(event) => { event.preventDefault(); handleSaveName() }}>
                <label htmlFor={nameInputId} className="sr-only">自定义名称</label>
                <div className="flex items-center gap-1">
                  <Input id={nameInputId} autoFocus value={nameValue} onChange={(event) => setNameValue(event.target.value)} placeholder="自定义名称，留空显示邮箱" disabled={setDisplayName.isPending} className="h-7 min-w-0 text-xs" aria-describedby={nameError ? `${nameInputId}-error` : undefined} onKeyDown={(event) => {
                    if (event.key === 'Escape' && !setDisplayName.isPending) { event.preventDefault(); setEditingName(false) }
                  }} />
                  <Button type="submit" size="icon" variant="ghost" className="h-7 w-7 shrink-0" disabled={setDisplayName.isPending} aria-label="保存名称" title="保存名称">
                    {setDisplayName.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  </Button>
                  <Button type="button" size="icon" variant="ghost" className="h-7 w-7 shrink-0" disabled={setDisplayName.isPending} onClick={() => setEditingName(false)} aria-label="取消修改名称" title="取消">
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
                {nameError && <p id={`${nameInputId}-error`} role="alert" className="text-[11px] text-destructive">{nameError}</p>}
              </form>
            ) : (
              <>
                <h2 className="min-w-0 truncate text-[13px] font-semibold tracking-tight" title={title}>{title}</h2>
                <SubscriptionBadge tier={account.tier} />
              </>
            )}
          </header>

          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <Button type="button" size="sm" variant="outline" className="h-6 rounded-full px-2 text-[11px] text-muted-foreground" onClick={handleEditName} disabled={editingName} aria-label={`修改 ${account.email} 的名称`}>
              <Pencil className="mr-1 h-3 w-3" />{account.displayName?.trim() ? '改名称' : '加名称'}
            </Button>
            {account.name && <Badge variant="outline" className="max-w-[9rem] rounded-full px-1.5 py-0 text-[10px]"><span className="truncate">{account.name}</span></Badge>}
            {isCurrent && <Badge variant="success" className="rounded-full px-1.5 py-0 text-[10px]" title="最近一次请求用的账号">最近使用</Badge>}
            {account.disabled && <Badge variant="destructive" className="rounded-full px-1.5 py-0 text-[10px]">已禁用</Badge>}
          </div>

          <section className="space-y-2" aria-label="账号额度">
            {rows.length === 0 ? (
              <div className="ag-tile text-[11px] text-muted-foreground">{enabledModels.length === 0 ? '未勾选模型，请在模型目录中选择' : account.quota ? '此账号暂无已勾选模型的额度，点刷新更新' : '暂无额度数据，点刷新拉取'}</div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  {rows.flatMap((row) => {
                    const enabled = row.models.some((model) => modelEnabled(model.modelIds))
                    return row.windows.map((window, index) => (
                      <QuotaTile
                        key={`${row.key}-${window.label}`}
                        row={row}
                        window={window}
                        enabled={enabled}
                        wide={row.windows.length % 2 === 1 && index === row.windows.length - 1}
                      />
                    ))
                  })}
                </div>
                <ModelSwitchList rows={rows} modelEnabled={modelEnabled} pending={setModelDisabled.isPending} onToggle={handleModelToggle} />
              </>
            )}
          </section>

          <section aria-label="账号状态信息">
            <button
              type="button"
              className="ag-pill w-full justify-between"
              onClick={() => setShowDetails((v) => !v)}
              aria-expanded={showDetails}
              aria-controls={`ag-details-${account.id}`}
              title={`额度更新于 ${agoFromMs(account.quotaUpdatedMs)}`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">刷新时间：<span className="font-mono tabular-nums">{formatQuotaUpdated(account.quotaUpdatedMs)}</span></span>
              </span>
              <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-primary transition-transform', showDetails && 'rotate-180')} />
            </button>
            {showDetails && (
              <div id={`ag-details-${account.id}`} className="mt-1.5 space-y-1.5">
                <div className="credential-facts__primary ag-facts__primary">
                  <div className="credential-fact"><span>成功</span><strong>{account.successCount}</strong></div>
                  <div className={cn('credential-fact', account.failureCount > 0 && 'credential-fact--danger')}><span>失败</span><strong>{account.failureCount}</strong></div>
                  <div className={cn('credential-fact', account.refreshFailureCount > 0 && 'credential-fact--danger')}><span>刷新失败</span><strong>{account.refreshFailureCount}</strong></div>
                </div>
                <div className="grid gap-0.5 px-1 text-[11px] text-muted-foreground">
                  <span className="truncate" title={account.projectId ?? undefined}>项目 <strong className="text-foreground">{account.projectId ?? '未获取'}</strong></span>
                  <span>最后调用 <strong className="text-foreground">{agoFromMs(account.lastUsedMs)}</strong></span>
                </div>
              </div>
            )}
            {account.lastError && (
              <div className="mt-1.5 truncate px-1 text-[11px] text-destructive" title={account.lastError}>{account.lastError}</div>
            )}
          </section>

          <footer className="flex items-center justify-between gap-2 border-t border-border/60 pt-2" aria-label="账号操作">
            <div className="ag-pill gap-0.5 p-0.5">
              <Button size="icon" variant="ghost" className="h-6 w-6 rounded-full" onClick={handleRefresh} disabled={refresh.isPending} aria-label="刷新额度" title="刷新额度">
                <RefreshCw className={cn('h-3.5 w-3.5', refresh.isPending && 'animate-spin')} />
              </Button>
              {hasFailures && (
                <Button size="icon" variant="ghost" className="h-6 w-6 rounded-full" onClick={handleReset} disabled={resetFailures.isPending} aria-label="重置失败计数" title="重置失败计数">
                  <RotateCcw className="h-3.5 w-3.5" />
                </Button>
              )}
              <Button size="icon" variant="ghost" className="h-6 w-6 rounded-full text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => setShowDeleteDialog(true)} disabled={remove.isPending} aria-label="删除账号" title="删除账号">
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>{account.disabled ? '已停用' : '启用中'}</span>
              <Switch size="sm" checked={!account.disabled} onCheckedChange={handleToggle} disabled={setDisabled.isPending} aria-label={`${account.disabled ? '启用' : '停用'}账号 ${account.id}`} />
            </label>
          </footer>
        </div>
      </Card>

      <Dialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除 Antigravity 账号</DialogTitle>
            <DialogDescription>{`账号 #${account.id}（${account.email}）将从账号池删除，之后需要重新 Google 登录才能再用。`}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowDeleteDialog(false)} disabled={remove.isPending}>取消</Button>
            <Button variant="destructive" onClick={handleDelete} disabled={remove.isPending}>{remove.isPending ? '删除中...' : '确认删除'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
