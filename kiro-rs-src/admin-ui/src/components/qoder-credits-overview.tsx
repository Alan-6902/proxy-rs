import { Hourglass } from 'lucide-react'
import type { QoderAccount } from '@/types/api'

const EXPIRING_DAYS = 7
const DAY_MS = 86_400_000
const formatAmount = (amount: number) => amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })

export function QoderCreditsOverview({ accounts }: { accounts: QoderAccount[] }) {
  const now = Date.now()
  const deadline = now + EXPIRING_DAYS * DAY_MS
  let available = 0
  let used = 0
  let expiring = 0
  let unknownExpiry = 0
  let missingBalance = 0

  for (const account of accounts) {
    used += account.consumedTotal
    if (account.disabled || account.limitReached) continue
    const balance = account.personalCredits
    if (!balance) {
      missingBalance += 1
      continue
    }
    const { remaining, expiresAtMs } = balance
    if (expiresAtMs !== null && expiresAtMs <= now) continue
    const spendLeft = account.spendLimit === null
      ? remaining
      : Math.min(remaining, Math.max(0, account.spendLimit - account.limitUsed))
    available += spendLeft
    if (expiresAtMs === null) unknownExpiry += spendLeft
    else if (expiresAtMs <= deadline) expiring += spendLeft
  }

  const metrics = [
    { label: '可用积分', amount: available, detail: '启用账号当前可使用的已知个人额度' },
    { label: '已用积分', amount: used, detail: '池内账号累计消耗，含已禁用账号' },
    { label: '快过期积分', amount: expiring, detail: `未来 ${EXPIRING_DAYS} 天到期，已计入可用积分` },
  ]

  return (
    <section className="control-deck mb-3 px-4 py-4 sm:px-6" aria-labelledby="qoder-credits-title">
      <h2 id="qoder-credits-title" className="text-lg font-semibold tracking-tight">积分总览</h2>
      <dl className="mt-3 grid gap-3 sm:grid-cols-3">
        {metrics.map(({ label, amount, detail }) => (
          <div key={label} className="min-w-0 rounded-xl border border-border/70 bg-background/60 px-4 py-3">
            <dt className="text-sm font-medium">{label}</dt>
            <dd className="mt-1.5 break-words text-2xl font-semibold tabular-nums tracking-tight">
              {formatAmount(amount)} <span className="text-xs font-normal text-muted-foreground">credits</span>
            </dd>
            <dd className="mt-1 text-xs text-muted-foreground">{detail}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
        <Hourglass className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          反代按已知的额度到期时间优先选择账号。可用和快过期积分均排除组织共享额度。
          {unknownExpiry > 0 && ` 可用积分中有 ${formatAmount(unknownExpiry)} credits 的到期时间未知。`}
          {missingBalance > 0 && ` ${missingBalance} 个账号暂未取得个人额度。`}
        </span>
      </p>
    </section>
  )
}
