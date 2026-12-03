import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  LifeBuoy,
  Send,
  Sparkles,
  User,
  XCircle,
  type LucideIcon
} from 'lucide-react'
import { Badge, Button, Card, CardContent, Select, Switch } from '../../ui'
import {
  INTENT_OTHER,
  INTENT_STATS_WINDOWS,
  type IntentCategory,
  type IntentPolicy,
  type IntentRecentItem,
  type IntentRouterApi,
  type IntentRouterSnapshot,
  type IntentStats
} from '../../../../../shared/intentRouter'
import { ms, time, type Translate } from './format'
import { Section } from './parts'

/** 各统计类的配色：卡片徽标、色条与趋势图同一套 */
const CATEGORY_STYLE: Record<
  IntentCategory,
  { accent: string; bar: string; soft: string; text: string; icon: LucideIcon }
> = {
  dispatchAgy: {
    accent: '#3b82f6',
    bar: 'bg-blue-500/70',
    soft: 'bg-blue-500/10',
    text: 'text-blue-500',
    icon: Send
  },
  dispatchGpt: {
    accent: '#22c55e',
    bar: 'bg-green-500/70',
    soft: 'bg-green-500/10',
    text: 'text-green-500',
    icon: Send
  },
  dispatchOther: {
    accent: '#a855f7',
    bar: 'bg-purple-500/70',
    soft: 'bg-purple-500/10',
    text: 'text-purple-500',
    icon: Send
  },
  self: {
    accent: '#14b8a6',
    bar: 'bg-teal-500/70',
    soft: 'bg-teal-500/10',
    text: 'text-teal-500',
    icon: User
  },
  fallback: {
    accent: '#f59e0b',
    bar: 'bg-amber-500/70',
    soft: 'bg-amber-500/10',
    text: 'text-amber-500',
    icon: LifeBuoy
  },
  ask: {
    accent: '#f97316',
    bar: 'bg-orange-500/70',
    soft: 'bg-orange-500/10',
    text: 'text-orange-500',
    icon: CircleHelp
  },
  failed: {
    accent: '#ef4444',
    bar: 'bg-red-500/70',
    soft: 'bg-red-500/10',
    text: 'text-red-500',
    icon: XCircle
  },
  skipped: {
    accent: '#94a3b8',
    bar: 'bg-slate-400/50',
    soft: 'bg-slate-400/10',
    text: 'text-slate-400',
    icon: Activity
  }
}

/** 卡片与趋势图展示的类；跳过只在总数卡片上带一句 */
const CARD_CATEGORIES: IntentCategory[] = [
  'dispatchAgy',
  'dispatchGpt',
  'dispatchOther',
  'self',
  'fallback',
  'ask',
  'failed'
]
const TREND_HEIGHT_PX = 120
const TOTAL_ACCENT = '#6366f1'

function MetricCard({
  label,
  value,
  sub,
  accent,
  bar,
  soft,
  text,
  icon: Icon
}: {
  label: string
  value: number
  sub?: string
  accent: string
  bar: string
  soft: string
  text: string
  icon: LucideIcon
}): React.JSX.Element {
  return (
    <Card className="hover-lift group relative overflow-hidden">
      <CardContent className="p-4">
        <div className="flex items-start justify-between gap-2">
          <p className="type-eyebrow-chip" style={{ '--chip-accent': accent } as CSSProperties}>
            {label}
          </p>
          <div className={`rounded-lg p-1.5 ${soft}`}>
            <Icon className={`h-3.5 w-3.5 ${text}`} strokeWidth={2.2} />
          </div>
        </div>
        <p className="type-metric mt-2 text-display-lg text-foreground tabular-nums">{value}</p>
        {sub && <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>}
      </CardContent>
      <span
        className={`absolute inset-x-0 bottom-0 h-0.5 origin-left scale-x-[0.18] transition-transform duration-300 group-hover:scale-x-100 ${bar}`}
      />
    </Card>
  )
}

function Trend({ stats, s }: { stats: IntentStats; s: Translate }): React.JSX.Element {
  const totals = stats.daily.map((day) =>
    CARD_CATEGORIES.reduce((sum, key) => sum + day.counts[key], 0)
  )
  const peak = Math.max(1, ...totals)
  // 天数多时只标首尾和每隔几天的日期，避免挤在一起
  const labelEvery = Math.max(1, Math.ceil(stats.daily.length / 10))
  return (
    <div>
      <div className="flex items-end gap-1" style={{ height: TREND_HEIGHT_PX }}>
        {stats.daily.map((day, index) => (
          <div
            key={day.day}
            className="flex h-full min-w-0 flex-1 flex-col-reverse"
            title={`${day.day} · ${totals[index]}\n${CARD_CATEGORIES.filter(
              (key) => day.counts[key]
            )
              .map((key) => `${s(`category.${key}`)} ${day.counts[key]}`)
              .join('\n')}`}
          >
            {CARD_CATEGORIES.map((key) =>
              day.counts[key] ? (
                <div
                  key={key}
                  className={`${CATEGORY_STYLE[key].bar} first:rounded-b-sm last:rounded-t-sm`}
                  style={{ height: `${(day.counts[key] / peak) * 100}%` }}
                />
              ) : null
            )}
            {totals[index] === 0 && <div className="h-px bg-border" />}
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-1 text-[10px] text-muted-foreground tabular-nums">
        {stats.daily.map((day, index) => (
          <span key={day.day} className="min-w-0 flex-1 truncate text-center">
            {index % labelEvery === 0 || index === stats.daily.length - 1 ? day.day.slice(5) : ''}
          </span>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
        {CARD_CATEGORIES.map((key) => (
          <span key={key} className="flex items-center gap-1">
            <span className={`inline-block size-2 rounded-sm ${CATEGORY_STYLE[key].bar}`} />
            {s(`category.${key}`)}
          </span>
        ))}
      </div>
    </div>
  )
}

export function StatsPanel({
  api,
  s,
  version
}: {
  api: IntentRouterApi
  s: Translate
  /** 最近识别有变化时随之变化，触发重新统计 */
  version: string
}): React.JSX.Element {
  const [days, setDays] = useState<number>(INTENT_STATS_WINDOWS[0])
  const [stats, setStats] = useState<IntentStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    const result = await api.stats(days)
    if (result.success) {
      setStats(result.data)
      setError(null)
    } else setError(result.error)
  }, [api, days])
  useEffect(() => {
    void load()
  }, [load, version])
  const share = (value: number): string =>
    stats && stats.total
      ? s('statsShare', { percent: Math.round((value / stats.total) * 100) })
      : ''
  return (
    <Section
      title={s('statsTitle')}
      help={s('statsHelp')}
      actions={
        <div className="flex gap-1">
          {INTENT_STATS_WINDOWS.map((value) => (
            <Button
              key={value}
              size="sm"
              variant={value === days ? 'secondary' : 'ghost'}
              onClick={() => setDays(value)}
            >
              {s('statsDays', { days: value })}
            </Button>
          ))}
        </div>
      }
    >
      {error && <p className="text-sm text-destructive">{error}</p>}
      {stats && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <MetricCard
              label={s('statsTotal')}
              value={stats.total}
              sub={
                stats.counts.skipped
                  ? s('statsSkipped', { count: stats.counts.skipped })
                  : undefined
              }
              accent={TOTAL_ACCENT}
              bar="bg-indigo-500/70"
              soft="bg-indigo-500/10"
              text="text-indigo-500"
              icon={Activity}
            />
            {CARD_CATEGORIES.map((key) => (
              <MetricCard
                key={key}
                label={s(`category.${key}`)}
                value={stats.counts[key]}
                sub={share(stats.counts[key])}
                {...CATEGORY_STYLE[key]}
              />
            ))}
          </div>
          {stats.total === 0 ? (
            <p className="text-sm text-muted-foreground">{s('statsEmpty')}</p>
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="space-y-2">
                <h3 className="text-sm font-medium">{s('trendTitle')}</h3>
                <Trend stats={stats} s={s} />
              </div>
              <div className="space-y-3 text-sm">
                <div>
                  <h3 className="font-medium">{s('feedbackTitle')}</h3>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {(
                      [
                        ['fbAnswers', stats.feedback.answers],
                        ['fbCorrections', stats.feedback.corrections],
                        ['fbRetries', stats.feedback.retries],
                        ['fbDispatchOk', stats.feedback.dispatchOk],
                        ['fbDispatchFail', stats.feedback.dispatchFail],
                        ['fbDispatchStuck', stats.feedback.dispatchStuck],
                        ['fbRepeated', stats.feedback.repeated]
                      ] as const
                    ).map(([key, count]) => (
                      <Badge key={key} variant="outline">
                        {s(key, { count })}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap gap-6">
                  <div>
                    <h3 className="font-medium">{s('latencyTitle')}</h3>
                    <p className="mt-1 tabular-nums text-muted-foreground">
                      P50 {ms(stats.latency.p50)} · P95 {ms(stats.latency.p95)}
                    </p>
                  </div>
                  <div>
                    <h3 className="font-medium">{s('byHostTitle')}</h3>
                    <p className="mt-1 text-muted-foreground">
                      {stats.byHost.map((item) => `${item.host} ${item.total}`).join(' · ')}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}
          {stats.byIntent.length > 0 && (
            <div className="overflow-x-auto">
              <h3 className="mb-1 text-sm font-medium">{s('byIntentTitle')}</h3>
              <table className="w-full text-left text-xs">
                <thead className="text-muted-foreground">
                  <tr>
                    {[
                      'colIntent',
                      'colTotal',
                      'colDispatch',
                      'colAsk',
                      'colSelf',
                      'colCorrections',
                      'colRetries',
                      'colDispatchResult'
                    ].map((key) => (
                      <th key={key} className="py-1 pr-3 font-medium whitespace-nowrap">
                        {s(key)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {stats.byIntent.map((row) => (
                    <tr key={row.intent} className="border-t border-border/60 tabular-nums">
                      <td className="py-1.5 pr-3 whitespace-nowrap">{row.label}</td>
                      <td className="py-1.5 pr-3">{row.total}</td>
                      <td className="py-1.5 pr-3">{row.dispatch}</td>
                      <td className="py-1.5 pr-3">{row.ask}</td>
                      <td className="py-1.5 pr-3">
                        {row.self}/{row.fallback}
                      </td>
                      <td className="py-1.5 pr-3">{row.corrections}</td>
                      <td className="py-1.5 pr-3">{row.retries}</td>
                      <td className="py-1.5 pr-3">
                        {row.dispatchOk}/{row.dispatchFail}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Section>
  )
}

function ResultCell({
  item,
  s,
  labels
}: {
  item: IntentRecentItem
  s: Translate
  labels: Map<string, string>
}): React.JSX.Element {
  const style = CATEGORY_STYLE[item.category]
  const detail = item.skip
    ? s(`skip.${item.skip}`)
    : [
        item.intent ? (labels.get(item.intent) ?? item.intent) : '',
        item.agent && item.category.startsWith('dispatch') ? item.agent : '',
        item.confidence !== null ? item.confidence.toFixed(2) : ''
      ]
        .filter(Boolean)
        .join(' · ')
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap" title={item.error}>
      <span className={`rounded px-1.5 py-0.5 text-[11px] ${style.soft} ${style.text}`}>
        {s(`category.${item.category}`)}
      </span>
      <span className="text-muted-foreground">{detail}</span>
      {item.learned && <Sparkles className="size-3 text-amber-500" aria-label={s('learned')} />}
    </span>
  )
}

export function RecentPanel({
  snapshot,
  api,
  s,
  onSnapshot
}: {
  snapshot: IntentRouterSnapshot
  api: IntentRouterApi
  s: Translate
  onSnapshot: (snapshot: IntentRouterSnapshot) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const [addToTests, setAddToTests] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const intents: IntentPolicy[] = snapshot.config.intents
  const labels = new Map(intents.map((item) => [item.id, item.label]))
  const labelOptions = [
    ...intents.map((item) => ({ value: item.id, label: item.label })),
    { value: INTENT_OTHER, label: INTENT_OTHER }
  ]
  const label = async (item: IntentRecentItem, intent: string): Promise<void> => {
    const result = await api.labelEvent(item.id, intent, addToTests)
    if (result.success) {
      onSnapshot(result.data)
      setError(null)
    } else setError(result.error)
  }
  const { recent } = snapshot
  return (
    <Section
      title={s('recent')}
      help={s('recentHelp')}
      actions={
        <>
          {open && (
            <label className="flex items-center gap-2 text-xs">
              <Switch checked={addToTests} onCheckedChange={setAddToTests} />
              {s('labelAddToTests')}
            </label>
          )}
          <Button size="sm" variant="ghost" onClick={() => setOpen((value) => !value)}>
            {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            {s(open ? 'recentCollapse' : 'recentExpand')}
          </Button>
        </>
      }
    >
      {error && <p className="text-sm text-destructive">{error}</p>}
      {open &&
        (recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">{s('recentEmpty')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-muted-foreground">
                <tr>
                  {[
                    'colTime',
                    'colHost',
                    'colPrompt',
                    'colResult',
                    'colFeedback',
                    'colLatency',
                    'colLabel'
                  ].map((key) => (
                    <th key={key} className="py-1 pr-3 font-medium whitespace-nowrap">
                      {s(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {recent.map((item) => (
                  <tr key={item.id} className="border-t border-border/60 align-middle">
                    <td className="py-1.5 pr-3 whitespace-nowrap tabular-nums">{time(item.at)}</td>
                    <td className="py-1.5 pr-3">{item.host}</td>
                    <td className="max-w-[22rem] truncate py-1.5 pr-3" title={item.preview}>
                      {item.preview}
                    </td>
                    <td className="py-1.5 pr-3">
                      <ResultCell item={item} s={s} labels={labels} />
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap text-muted-foreground">
                      {[
                        ...item.feedback
                          .filter((kind) => kind !== 'dispatchResult' && kind !== 'label')
                          .map((kind) => s(`feedbackKind.${kind}`)),
                        item.dispatchStatus ? s(`dispatchStatus.${item.dispatchStatus}`) : ''
                      ]
                        .filter(Boolean)
                        .join(' · ') || '—'}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">{ms(item.latencyMs)}</td>
                    <td className="w-40 py-1">
                      {item.skip && item.skip !== 'classifyFailed' ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        <Select
                          value={item.labeled ?? ''}
                          options={labelOptions}
                          placeholder={s('labelPlaceholder')}
                          onChange={(intent) => void label(item, intent)}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </Section>
  )
}
