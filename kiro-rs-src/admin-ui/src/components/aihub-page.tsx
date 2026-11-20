import { useState } from 'react'
import { toast } from 'sonner'
import { ArrowDown, ArrowUp, Layers, LogOut, Moon, Network, Plus, RefreshCw, RotateCcw, Sun, Timer, Trash2 } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatLastUsed } from '@/components/credential-card'
import { AihubModelDialog } from '@/components/aihub-model-dialog'
import { AihubOfficialPanel } from '@/components/aihub-official-panel'
import {
  type AihubKey,
  type AihubUsage,
  useAddAihubKey,
  useAihubKeys,
  useClearAihubCooldown,
  useDeleteAihubKey,
  useMoveAihubKey,
  useRenameAihubKey,
  useResetAihubKeyLimit,
  useSetAihubKeyDisabled,
  useSetAihubKeyLimit,
} from '@/api/aihub'
import { cn, extractErrorMessage } from '@/lib/utils'

/** 与后端校验一致：Key 至少 8 个字符 */
const MIN_KEY_CHARS = 8
const THOUSAND = 1_000
const MILLION = 1_000_000
/** 与 AIHub 控制台一致保留 6 位小数，便于两边对数 */
const USD_SUMMARY_FORMAT = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', maximumFractionDigits: 6,
})

export const formatUsd = (n: number) => USD_SUMMARY_FORMAT.format(n)

export const formatTokens = (n: number) =>
  n >= MILLION ? `${(n / MILLION).toFixed(2)}M` : n >= THOUSAND ? `${(n / THOUSAND).toFixed(1)}K` : String(n)

const agoFromMs = (ms: number | null) => formatLastUsed(ms ? new Date(ms).toISOString() : null)

/** 控制台按 UTC 切日期（北京时间 8 点换日），官方金额从加入当天算起 */
const SINCE_DATE_FORMAT = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: 'numeric', day: 'numeric' })
const sinceDate = (ms: number) => SINCE_DATE_FORMAT.format(new Date(ms))

const totalTokens = (u: AihubUsage) => u.input + u.output + u.cacheRead + u.cacheWrite

const keyTitle = (k: AihubKey) => k.name || `Key …${k.keyTail}`

const isCooling = (k: AihubKey) => k.cooldownUntilMs !== null && k.cooldownUntilMs > Date.now()

/** 消耗限额（USD）：到了就不再调度这个 Key；清零后从 0 重新计，累计消耗不变 */
function SpendLimitRow({ k }: { k: AihubKey }) {
  const setLimit = useSetAihubKeyLimit()
  const reset = useResetAihubKeyLimit()
  const saved = k.spendLimit === null ? '' : String(k.spendLimit)
  const [draft, setDraft] = useState(saved)

  const commit = () => {
    const text = draft.trim()
    if (text === saved) return
    const limit = text === '' ? null : Number(text)
    if (limit !== null && (!Number.isFinite(limit) || limit < 0)) {
      toast.error('上限必须是不小于 0 的数字')
      setDraft(saved)
      return
    }
    setLimit.mutate({ id: k.id, limit }, {
      onSuccess: () => toast.success(limit === null ? '已取消限额' : `上限已设为 ${formatUsd(limit)}`),
      onError: (e) => { setDraft(saved); toast.error(`设置失败：${extractErrorMessage(e)}`) },
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-1.5 text-xs text-muted-foreground">
      <span className="shrink-0 font-medium text-foreground/80" title="采用上次 AIHub 拉取金额加同步后的本地增量，或采用未同步 Key 的本地自统计金额">消耗限额</span>
      <span className="tabular-nums font-medium text-foreground">{formatUsd(k.limitUsed)}</span>
      <span>/ $</span>
      <Input value={draft} inputMode="decimal" placeholder="不限" aria-label="消耗上限（美元）" disabled={setLimit.isPending}
        className="h-7 w-20 px-2 text-xs tabular-nums"
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
      <Button size="sm" variant="ghost" className="ml-auto h-7 px-2 text-xs" disabled={reset.isPending}
        title="把限额用量清零，累计消耗不变"
        onClick={() => reset.mutate(k.id, {
          onSuccess: () => toast.success('限额用量已清零'),
          onError: (e) => toast.error(`清零失败：${extractErrorMessage(e)}`),
        })}>
        <RotateCcw className="mr-1 h-3.5 w-3.5" />清零
      </Button>
    </div>
  )
}

function KeyCard({ k, index, count }: { k: AihubKey; index: number; count: number }) {
  const setDisabled = useSetAihubKeyDisabled()
  const rename = useRenameAihubKey()
  const move = useMoveAihubKey()
  const clearCooldown = useClearAihubCooldown()
  const remove = useDeleteAihubKey()
  const [name, setName] = useState(k.name ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const cooling = isCooling(k)
  const title = keyTitle(k)

  const commitName = () => {
    const next = name.trim()
    if (next === (k.name ?? '')) return
    rename.mutate({ id: k.id, name: next || null }, {
      onError: (e) => { setName(k.name ?? ''); toast.error(`改名失败：${extractErrorMessage(e)}`) },
    })
  }
  const moveBy = (offset: number) => move.mutate({ id: k.id, offset }, {
    onError: (e) => toast.error(`调整顺序失败：${extractErrorMessage(e)}`),
  })

  return (
    <Card className={cn('credential-card space-y-3 p-4', (k.disabled || k.limitReached) && 'opacity-60')}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground" title="调度顺序">#{index + 1}</span>
            <Input value={name} placeholder={`Key …${k.keyTail}`} aria-label="Key 名称" disabled={rename.isPending}
              className="h-7 min-w-0 border-transparent px-1.5 text-sm font-semibold shadow-none hover:border-input focus:border-input"
              onChange={(e) => setName(e.target.value)} onBlur={commitName}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
          </div>
          <div className="mt-0.5 truncate pl-1 font-mono text-xs text-muted-foreground">…{k.keyTail}</div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {k.limitReached && <Badge variant="destructive" className="text-[11px]">已到消耗限额</Badge>}
            {cooling && (
              <Badge variant="outline" className="text-[11px] text-amber-700 dark:text-amber-300" title={k.cooldownReason ?? undefined}>
                <Timer className="mr-1 h-3 w-3" />冷却到 {new Date(k.cooldownUntilMs!).toLocaleTimeString()}
              </Badge>
            )}
          </div>
        </div>
        <Switch checked={!k.disabled} disabled={setDisabled.isPending} aria-label={k.disabled ? '启用 Key' : '禁用 Key'}
          onCheckedChange={(on) => setDisabled.mutate({ id: k.id, disabled: !on }, {
            onError: (e) => toast.error(`操作失败：${extractErrorMessage(e)}`),
          })} />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="flex min-h-[4.5rem] flex-col justify-between rounded-lg border border-border/70 bg-muted/35 px-3 py-2">
          <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
            <span>AIHub 拉取消耗</span>
            <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium',
              k.officialCredits === null ? 'bg-muted text-muted-foreground' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300')}>
              {k.officialCredits === null ? '未同步' : '官方'}
            </span>
          </div>
          <strong className="text-base font-semibold tracking-tight tabular-nums text-foreground">
            {k.officialCredits === null ? '—' : formatUsd(k.officialCredits)}
          </strong>
          <span className="truncate text-[11px] text-muted-foreground"
            title="AIHub 控制台记录的这个 Key 的扣费，从加入本反代当天算起（控制台按 UTC 切日，即北京时间 8 点换日），不含更早的历史用量">
            {k.officialSyncedMs === null ? '连接控制台后自动拉取' : `自 ${sinceDate(k.createdMs)} 起 · ${agoFromMs(k.officialSyncedMs)}拉取`}
          </span>
        </div>
        <div className="flex min-h-[4.5rem] flex-col justify-between rounded-lg border border-border/70 bg-muted/35 px-3 py-2">
          <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
            <span>本地自统计消耗</span>
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">自统计</span>
          </div>
          <strong className="text-base font-semibold tracking-tight tabular-nums text-foreground">
            {formatUsd(k.estimatedUsd)}
          </strong>
          <span className="truncate text-[11px] tabular-nums text-muted-foreground" title={`输入 ${k.usage.input.toLocaleString()} / 输出 ${k.usage.output.toLocaleString()} · 缓存读 ${k.usage.cacheRead.toLocaleString()} / 写 ${k.usage.cacheWrite.toLocaleString()}`}>
            {formatTokens(k.usage.input)}/{formatTokens(k.usage.output)} · 缓存 {formatTokens(k.usage.cacheRead)}/{formatTokens(k.usage.cacheWrite)}
          </span>
        </div>
      </div>
      {k.unpricedCount > 0 && (
        <div className="flex items-center justify-between rounded-md bg-amber-500/10 px-2.5 py-1 text-xs text-amber-800 dark:text-amber-200"
          title="内部模型没有公开单价，先只记 token；连接控制台后每 10 分钟按 AIHub 逐次扣费补齐">
          <span>待按官方扣费补齐</span>
          <strong className="tabular-nums">{k.unpricedCount} 次</strong>
        </div>
      )}

      <SpendLimitRow key={k.spendLimit ?? 'none'} k={k} />

      {(cooling && k.cooldownReason) ? (
        <p className="break-words rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-800 dark:text-amber-200">{k.cooldownReason}</p>
      ) : k.lastError && (
        <p className="break-words rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive" role="alert">{k.lastError}</p>
      )}

      <div className="text-[11px] tabular-nums text-muted-foreground">
        成功 {k.successCount} · 失败 {k.failureCount} · 最近使用 {agoFromMs(k.lastUsedMs)}
      </div>

      <div className="flex gap-2">
        <Button size="sm" variant="outline" className="h-8 text-xs" disabled={index === 0 || move.isPending} onClick={() => moveBy(-1)} aria-label={`把 ${title} 往前移`} title="往前移（优先使用）">
          <ArrowUp className="h-3.5 w-3.5" />
        </Button>
        <Button size="sm" variant="outline" className="h-8 text-xs" disabled={index === count - 1 || move.isPending} onClick={() => moveBy(1)} aria-label={`把 ${title} 往后移`} title="往后移">
          <ArrowDown className="h-3.5 w-3.5" />
        </Button>
        {cooling && (
          <Button size="sm" variant="outline" className="h-8 flex-1 text-xs" disabled={clearCooldown.isPending}
            onClick={() => clearCooldown.mutate(k.id, { onSuccess: () => toast.success('已解除冷却') })}>
            <Timer className="mr-1.5 h-3.5 w-3.5" />解除冷却
          </Button>
        )}
        <Button size="sm" variant="outline" className="ml-auto h-8 text-xs text-destructive" onClick={() => setConfirmDelete(true)} aria-label={`删除 ${title}`}>
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>删除 Key</DialogTitle>
            <DialogDescription>确定删除 {title}？Key 会从钥匙串移除，累计消耗记录一并删除。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(false)}>取消</Button>
            <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate(k.id, {
              onSuccess: () => { setConfirmDelete(false); toast.success('已删除') },
              onError: (e) => toast.error(`删除失败：${extractErrorMessage(e)}`),
            })}>删除</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

/**
 * AIHub 网关独立反代：多个 Key 按顺序使用、出错切下一个；
 * 每次请求按 usage × 官网单价估算费用，按 Key 累计。
 */
export function AihubPage({ onLogout }: { onLogout: () => void }) {
  const { data, isLoading, error, refetch, isFetching } = useAihubKeys()
  const add = useAddAihubKey()
  const [key, setKey] = useState('')
  const [name, setName] = useState('')
  const [modelDialogOpen, setModelDialogOpen] = useState(false)
  const [darkMode, setDarkMode] = useState(() => document.documentElement.classList.contains('dark'))

  const keys = data?.keys ?? []
  const available = keys.filter((k) => !k.disabled && !k.limitReached && !isCooling(k)).length
  // 已停用的 Key 也保留历史消耗。官方汇总只包含已匹配的本地 Key。
  const syncedKeys = keys.filter((k) => k.officialCredits !== null)
  const pulled = syncedKeys.reduce((sum, k) => sum + (k.officialCredits ?? 0), 0)
  const estimated = keys.reduce((sum, k) => sum + k.estimatedUsd, 0)
  const tokens = keys.reduce((sum, k) => sum + totalTokens(k.usage), 0)
  const keyValid = key.trim().length >= MIN_KEY_CHARS && !/\s/.test(key.trim())

  const toggleDarkMode = () => {
    setDarkMode(!darkMode)
    document.documentElement.classList.toggle('dark')
  }

  const handleAdd = () => {
    if (!keyValid) return
    add.mutate({ key: key.trim(), name: name.trim() || undefined }, {
      onSuccess: (k) => {
        setKey('')
        setName('')
        toast.success(`已添加 ${keyTitle(k)}`)
      },
      onError: (e) => toast.error(`添加失败：${extractErrorMessage(e)}`),
    })
  }

  return (
    <div className="admin-shell">
      <header className="admin-topbar">
        <div className="mx-auto flex min-h-[64px] max-w-[1600px] items-center justify-between gap-4 px-4 py-2.5 md:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <div className="brand-mark shrink-0"><Network className="h-5 w-5" /></div>
            <div className="truncate text-[17px] font-bold leading-none tracking-[-0.025em]">AIHub Admin</div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <span className="hidden max-w-[26rem] truncate rounded-xl border bg-card/70 px-3 py-1.5 font-mono text-xs text-muted-foreground lg:inline"
              title="Anthropic 客户端设 ANTHROPIC_BASE_URL；OpenAI 客户端用 /v1/chat/completions 或 /v1/responses；API Key 用配置里的访问密钥">
              BASE_URL={window.location.origin}
            </span>
            <Button variant="ghost" size="icon" onClick={toggleDarkMode} className="h-9 w-9 rounded-xl" aria-label="切换深浅色主题" title="切换深浅色主题">
              {darkMode ? <Sun className="h-[18px] w-[18px]" /> : <Moon className="h-[18px] w-[18px]" />}
            </Button>
            <Button variant="ghost" size="icon" onClick={() => void refetch()} disabled={isFetching} className="h-9 w-9 rounded-xl" aria-label="刷新 Key 列表" title="刷新 Key 列表">
              <RefreshCw className={`h-[18px] w-[18px] ${isFetching ? 'animate-spin' : ''}`} />
            </Button>
            <Button variant="ghost" size="icon" onClick={onLogout} className="h-9 w-9 rounded-xl" aria-label="退出登录" title="退出登录">
              <LogOut className="h-[18px] w-[18px]" />
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1680px] px-4 pb-10 pt-4 md:px-8">
        <section className="credential-toolbar mb-3" aria-labelledby="aihub-key-list-title">
          <div className="credential-toolbar__summary">
            <h1 id="aihub-key-list-title" className="whitespace-nowrap text-lg font-semibold tracking-tight">Key 管理</h1>
            <div className="credential-toolbar__stats" aria-label="Key 统计">
              <span className="credential-toolbar__stat"><span>总数</span><strong>{keys.length}</strong></span>
              <span className="credential-toolbar__stat"><span>可用</span><strong className="text-emerald-600 dark:text-emerald-400">{available}</strong></span>
              <span className="credential-toolbar__stat" title="已匹配到 AIHub 控制台的本地 Key 从加入当天起的官方扣费，含已停用的 Key">
                <span>AIHub 拉取消耗</span><strong>{syncedKeys.length ? formatUsd(pulled) : '未同步'}</strong>
                {syncedKeys.length > 0 && <span>{syncedKeys.length}/{keys.length} 个 Key</span>}
              </span>
              <span className="credential-toolbar__stat" title="经过本地反代且有单价可估算的请求">
                <span>本地自统计消耗</span><strong>{formatUsd(estimated)}</strong>
              </span>
              <span className="credential-toolbar__stat"><span>累计 token</span><strong>{formatTokens(tokens)}</strong></span>
            </div>
          </div>
          <div className="credential-toolbar__actions [&_button]:rounded-lg">
            <Button onClick={() => setModelDialogOpen(true)} size="sm" variant="outline" className="h-8 px-2.5 text-xs">
              <Layers className="mr-1.5 h-3.5 w-3.5" />模型目录
            </Button>
          </div>
        </section>

        <AihubOfficialPanel />

        <section className="control-deck mb-3 p-4" aria-label="添加 AIHub Key">
          <form className="flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={(e) => { e.preventDefault(); handleAdd() }}>
            <div className="min-w-0 flex-1">
              <label htmlFor="aihub-key" className="mb-1 block text-sm font-medium">API Key</label>
              <Input id="aihub-key" type="password" autoComplete="off" spellCheck={false} placeholder="在 AIHub 控制台「API Keys」创建"
                value={key} onChange={(e) => setKey(e.target.value)} aria-describedby="aihub-key-hint" className="font-mono" />
            </div>
            <div className="sm:w-48">
              <label htmlFor="aihub-key-name" className="mb-1 block text-sm font-medium">名称（可选）</label>
              <Input id="aihub-key-name" autoComplete="off" placeholder="如：个人 / 团队" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <Button type="submit" disabled={!keyValid || add.isPending} className="h-9">
              <Plus className="mr-1.5 h-4 w-4" />{add.isPending ? '添加中...' : '添加 Key'}
            </Button>
          </form>
          <p id="aihub-key-hint" className="mt-2 text-xs text-muted-foreground">
            Key 只存进 macOS 钥匙串。请求按下面的顺序使用 Key，遇到预算超额、积分不足、限流或 Key 无效会自动切到下一个，并让出错的 Key 冷却一段时间。
            上游{data?.upstreams.map((u) => `${u.label} ${u.baseUrl}`).join('，') ?? ''}，排在前面的连不上时自动换下一个。
          </p>
        </section>

        {isLoading ? (
          <div className="py-6 text-center text-sm text-muted-foreground">加载中...</div>
        ) : error ? (
          <div className="py-6 text-center text-sm text-destructive" role="alert">{extractErrorMessage(error)}</div>
        ) : keys.length === 0 ? (
          <div className="control-deck border-dashed py-14 text-center text-sm text-muted-foreground">还没有 Key，在上方粘贴添加</div>
        ) : (
          <div className="credential-grid grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {keys.map((k, i) => <KeyCard key={k.id} k={k} index={i} count={keys.length} />)}
          </div>
        )}
      </main>
      <AihubModelDialog open={modelDialogOpen} onOpenChange={setModelDialogOpen} />
    </div>
  )
}
