import { useState } from 'react'
import { toast } from 'sonner'
import { BadgeCheck, CircleAlert, KeyRound, RefreshCw, Unplug } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatLastUsed } from '@/components/credential-card'
import { useAihubOfficial, useClearAihubCookie, useSetAihubCookie, useSyncAihubOfficial } from '@/api/aihub'
import { extractErrorMessage } from '@/lib/utils'

const USAGE_PAGE_URL = 'https://aihub.yeahmobi.com/zh-CN/dashboard/usage'

const usd = (n: number | null) => (n === null ? '—' : `$${n.toFixed(n < 1 ? 4 : 2)}`)
const ago = (ms: number | null) => formatLastUsed(ms ? new Date(ms).toISOString() : null)

/** 粘贴 Cookie 的对话框：保存前后端会先实际查一次，Cookie 无效不保存 */
function CookieDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const save = useSetAihubCookie()
  const [cookie, setCookie] = useState('')

  const submit = () => save.mutate(cookie, {
    onSuccess: (s) => {
      setCookie('')
      onOpenChange(false)
      toast.success(`已连接控制台${s.email ? `（${s.email}）` : ''}，对上 ${s.matchedKeys} 个 Key`)
    },
    onError: (e) => toast.error(extractErrorMessage(e)),
  })

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!save.isPending) onOpenChange(v) }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>连接 AIHub 控制台</DialogTitle>
          <DialogDescription>
            官方用量接口只认网页登录态。在浏览器登录 AIHub 后打开
            <a href={USAGE_PAGE_URL} target="_blank" rel="noreferrer" className="mx-1 text-primary underline">用量页</a>，
            按 F12 打开开发者工具 →「网络」→ 刷新页面 → 点开任意一个 <code className="font-mono">/api/ecagent/usage</code> 请求 →
            在「请求标头」里复制 <code className="font-mono">cookie</code> 的整段值，粘贴到下面。
          </DialogDescription>
        </DialogHeader>
        <textarea
          value={cookie}
          onChange={(e) => setCookie(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          rows={5}
          placeholder="aihub_session=...; Ad-Pex-Token=...; ..."
          aria-label="控制台 Cookie"
          className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <p className="text-xs text-muted-foreground">Cookie 等同于你的登录身份，只存进 macOS 钥匙串，只用来读用量。过期后这里会提示重新粘贴。</p>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={save.isPending}>取消</Button>
          <Button onClick={submit} disabled={!cookie.trim() || save.isPending}>{save.isPending ? '验证中...' : '验证并保存'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 官方用量：账户余额、同步状态；Key 的累计消耗以这里同步到的官方金额为准 */
export function AihubOfficialPanel() {
  const { data } = useAihubOfficial()
  const sync = useSyncAihubOfficial()
  const clear = useClearAihubCookie()
  const [dialogOpen, setDialogOpen] = useState(false)

  const connected = data?.cookieSet && !data.expired
  return (
    <section className="control-deck mb-3 p-4" aria-label="AIHub 官方用量">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <div className="flex items-center gap-2 text-sm font-medium">
          {connected ? <BadgeCheck className="h-4 w-4 text-emerald-600" /> : <CircleAlert className="h-4 w-4 text-amber-600" />}
          官方用量
          <span className="text-xs font-normal text-muted-foreground">
            {!data?.cookieSet
              ? (data?.syncedMs ? '已断开控制台，保留上次拉取结果' : '未连接控制台')
              : data.expired
                ? '登录已过期，显示上次拉取结果'
                : `已连接${data.email ? ` ${data.email}` : ''} · ${ago(data.syncedMs)}同步`}
          </span>
        </div>
        {data?.creditsBalance !== null && data?.creditsBalance !== undefined && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
            <span>账户余额 <strong className="text-sm text-foreground">{usd(data.creditsBalance)}</strong></span>
            <span title="账户下全部 Key 的历史总扣费，含未加到本反代的 Key 和加入前的用量">账户历史总消耗 <strong className="text-sm text-foreground">{usd(data.totalCreditsUsed)}</strong></span>
            <span>对上 {data.matchedKeys} 个 Key</span>
          </div>
        )}
        <div className="ml-auto flex gap-2">
          {data?.cookieSet && (
            <Button size="sm" variant="outline" className="h-8 text-xs" disabled={sync.isPending}
              onClick={() => sync.mutate(undefined, {
                onSuccess: (s) => toast.success(`已同步，对上 ${s.matchedKeys} 个 Key`),
                onError: (e) => toast.error(extractErrorMessage(e)),
              })}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${sync.isPending ? 'animate-spin' : ''}`} />立即同步
            </Button>
          )}
          <Button size="sm" variant={data?.cookieSet && !data.expired ? 'outline' : 'default'} className="h-8 text-xs" onClick={() => setDialogOpen(true)}>
            <KeyRound className="mr-1.5 h-3.5 w-3.5" />{data?.cookieSet ? '更新 Cookie' : '连接控制台'}
          </Button>
          {data?.cookieSet && (
            <Button size="sm" variant="ghost" className="h-8 text-xs text-muted-foreground" disabled={clear.isPending}
              title="删除钥匙串里的 Cookie；已同步的官方数据保留"
              onClick={() => clear.mutate(undefined, { onSuccess: () => toast.success('已断开控制台') })}>
              <Unplug className="mr-1.5 h-3.5 w-3.5" />断开
            </Button>
          )}
        </div>
      </div>
      {data?.lastError && (
        <p className="mt-2 break-words rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-800 dark:text-amber-200" role="alert">{data.lastError}</p>
      )}
      {data && data.unmatched.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          控制台里还有 {data.unmatched.length} 个 Key 没加到这里（历史总额）：
          {data.unmatched.map((k) => `${k.name ?? k.keyPrefix}（${usd(k.totalCredits)}）`).join('、')}
        </p>
      )}
      <CookieDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </section>
  )
}
