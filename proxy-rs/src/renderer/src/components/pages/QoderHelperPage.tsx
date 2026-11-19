import { useCallback, useEffect, useState } from 'react'
import {
  Coins,
  RefreshCw,
  Mail,
  ShieldCheck,
  Send,
  Upload,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Layers,
  ArrowRight,
  Loader2,
  ChevronDown,
  ChevronUp,
  Copy,
  Check,
  Inbox,
  KeyRound,
  Play,
  Square,
  Bot,
  Terminal,
  Sparkles,
  Globe
} from 'lucide-react'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
  Button,
  Input,
  Switch,
  Badge,
  PageHeader,
  askConfirm
} from '../ui'
import type {
  QoderHelperConfig,
  QoderHelperSummary,
  QoderImportedAccount,
  QoderProxyStats,
  QoderProxyTestResult,
  QoderFetchMailResult,
  QoderCreatorTaskStatus,
  QoderCreatorEmailSource,
  QoderCreatorCustomAccount
} from '../../../../shared/qoderHelper'
import type { CommonSmtpView } from '../../../../shared/commonSmtp'

interface QoderHelperPageProps {
  onNavigateToAdmin?: () => void
}

const formatNum = (n: number) => Math.round(n).toLocaleString('zh-CN')

export function QoderHelperPage({ onNavigateToAdmin }: QoderHelperPageProps): React.JSX.Element {
  const [loading, setLoading] = useState(true)
  const [config, setConfig] = useState<QoderHelperConfig | null>(null)
  const [accounts, setAccounts] = useState<QoderImportedAccount[]>([])
  const [summary, setSummary] = useState<QoderHelperSummary>({
    total: 0,
    pending: 0,
    inPool: 0,
    error: 0
  })
  const [stats, setStats] = useState<QoderProxyStats | null>(null)
  const [notice, setNotice] = useState<string>('')
  const [errorMsg, setErrorMsg] = useState<string>('')

  // 批量导入
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importing, setImporting] = useState(false)

  // 代理测试与状态
  const [testingProxy, setTestingProxy] = useState(false)
  const [proxyResult, setProxyResult] = useState<QoderProxyTestResult | null>(null)

  // 邮件测试与公共 SMTP 配置
  const [sendingTestEmail, setSendingTestEmail] = useState(false)
  const [commonSmtp, setCommonSmtp] = useState<CommonSmtpView | null>(null)
  const [showCustomSmtp, setShowCustomSmtp] = useState(false)

  // 在线取件与验证码功能栏
  const [fetcherOpen, setFetcherOpen] = useState(false)
  const [selectedAccountId, setSelectedAccountId] = useState<string>('')
  const [fetchingMails, setFetchingMails] = useState(false)
  const [fetchedResult, setFetchedResult] = useState<QoderFetchMailResult | null>(null)
  const [autoPoll, setAutoPoll] = useState(false)
  const [copiedOtp, setCopiedOtp] = useState(false)

  // 自动化造号器状态
  const [creatorOpen, setCreatorOpen] = useState(true)
  const [creatorRunning, setCreatorRunning] = useState(false)
  const [creatorStatus, setCreatorStatus] = useState<QoderCreatorTaskStatus>({
    isRunning: false,
    totalTarget: 0,
    completedCount: 0,
    successCount: 0,
    failCount: 0,
    logs: [],
    createdPats: []
  })
  const [creatorTargetCount, setCreatorTargetCount] = useState<number>(5)
  const [creatorEmailSource, setCreatorEmailSource] = useState<QoderCreatorEmailSource>('leadbee')
  const [creatorCustomText, setCreatorCustomText] = useState<string>('')
  const [creatorHeadless, setCreatorHeadless] = useState<boolean>(true)
  const [creatorAutoSync, setCreatorAutoSync] = useState<boolean>(true)
  const [creatorProxyUrl, setCreatorProxyUrl] = useState<string>('')
  const [detectedBrowser, setDetectedBrowser] = useState<{
    hasBrowser: boolean
    preferredBrowser: string | null
    browsers: Array<{ name: string; executablePath: string; exists: boolean }>
  } | null>(null)

  const selectedAccount =
    accounts.find((a) => a.id === selectedAccountId) ||
    accounts.find((a) => Boolean(a.clientId && a.refreshToken)) ||
    accounts[0] ||
    null

  // 数据加载
  const loadAllData = useCallback(async () => {
    try {
      setLoading(true)
      const [cfgRes, listRes, statsRes, smtpRes] = await Promise.all([
        window.api.qoderHelperGetConfig(),
        window.api.qoderHelperListAccounts(),
        window.api.qoderHelperGetProxyStats(),
        window.api.commonSmtpGetView()
      ])

      if (cfgRes.success && cfgRes.data) setConfig(cfgRes.data)
      if (listRes.success && listRes.data) {
        setAccounts(listRes.data.accounts)
        setSummary(listRes.data.summary)
      }
      if (statsRes.success && statsRes.data) setStats(statsRes.data)
      if (smtpRes.success && smtpRes.data) setCommonSmtp(smtpRes.data)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAllData()
  }, [loadAllData])

  // 监听造号器进度与浏览器检测
  useEffect(() => {
    void window.api.qoderCreatorDetectBrowser().then((res) => {
      if (res.success && res.data) {
        setDetectedBrowser(res.data)
      }
    })
    void window.api.qoderCreatorGetStatus().then((res) => {
      if (res.success && res.data) {
        setCreatorStatus(res.data)
        setCreatorRunning(res.data.isRunning)
      }
    })

    const unlisten = window.api.onQoderCreatorProgress((event) => {
      setCreatorStatus(event.status)
      setCreatorRunning(event.status.isRunning)
      if (event.status.successCount > 0) {
        void loadAllData()
      }
    })
    return () => unlisten()
  }, [loadAllData])

  // 启动批量造号
  const handleStartCreator = async () => {
    setErrorMsg('')
    let customAccounts: QoderCreatorCustomAccount[] | undefined = undefined
    if (creatorEmailSource === 'custom') {
      const lines = creatorCustomText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      if (lines.length === 0) {
        setErrorMsg('请在自定义邮箱框中输入待注册的邮箱列表')
        return
      }
      customAccounts = lines.map((l) => {
        const parts = l.split(/----+|\t|,/).map((p) => p.trim())
        if (parts.length >= 4) {
          return { email: parts[0], password: parts[1], clientId: parts[2], refreshToken: parts[3] }
        }
        if (parts.length >= 2) {
          return { email: parts[0], password: parts[1] }
        }
        return { email: parts[0] }
      })
    }

    try {
      const res = await window.api.qoderCreatorStart({
        targetCount: creatorTargetCount,
        concurrency: 1,
        headless: creatorHeadless,
        proxyUrl: creatorProxyUrl.trim() || config?.proxy.url || undefined,
        emailSource: creatorEmailSource,
        customAccounts,
        autoSyncToPool: creatorAutoSync
      })
      if (!res.success) {
        setErrorMsg(res.error || '启动批量造号失败')
      } else {
        setCreatorRunning(true)
        setNotice('自动化批量造号引擎已启动！可在下方查看实时流水线日志')
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 停止批量造号
  const handleStopCreator = async () => {
    try {
      await window.api.qoderCreatorStop()
      setCreatorRunning(false)
      setNotice('已发送停止指令')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 保存配置
  const handleSaveConfig = async (patch: Partial<QoderHelperConfig>) => {
    if (!config) return
    const nextConfig = { ...config, ...patch }
    setConfig(nextConfig)
    try {
      const res = await window.api.qoderHelperSaveConfig(patch)
      if (!res.success) {
        setErrorMsg(res.error)
      } else {
        setConfig(res.data)
        setNotice('配置已自动保存')
        setTimeout(() => setNotice(''), 3000)
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 批量导入
  const handleImport = async () => {
    if (!importText.trim()) return
    setImporting(true)
    setErrorMsg('')
    try {
      const res = await window.api.qoderHelperImportAccounts(importText)
      if (!res.success) {
        setErrorMsg(res.error)
      } else {
        setNotice(
          `导入成功！解析有效行 ${res.data.totalParsed}，新入库 ${res.data.importedCount} 条${
            res.data.syncedCount > 0 ? `，自动同步反代池 ${res.data.syncedCount} 条` : ''
          }`
        )
        setImportText('')
        setImportOpen(false)
        await loadAllData()
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  // 单个推入反代池
  const handleSyncOne = async (id: string) => {
    try {
      const res = await window.api.qoderHelperSyncAccountToPool(id)
      if (!res.success) {
        setErrorMsg(res.error)
      } else {
        setNotice('账号已推入 Qoder 反代池')
        await loadAllData()
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 批量推入反代池
  const handleSyncAllPending = async () => {
    try {
      const res = await window.api.qoderHelperSyncAllPendingToPool()
      if (!res.success) {
        setErrorMsg(res.error)
      } else {
        setNotice(`同步完成：成功 ${res.data.success} 条，失败 ${res.data.failed} 条`)
        await loadAllData()
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 删除单个账号
  const handleDeleteOne = async (id: string) => {
    try {
      await window.api.qoderHelperDeleteAccount(id)
      await loadAllData()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 清空所有
  const handleClearAll = async () => {
    const ok = await askConfirm({
      title: '清空导入的邮箱列表？',
      description: '将清空待处理和导入历史记录。已注入反代池的账号仍会保留在 Qoder 账号库中。',
      confirmText: '清空列表',
      cancelText: '取消',
      tone: 'danger'
    })
    if (!ok) return
    try {
      await window.api.qoderHelperClearAccounts()
      await loadAllData()
      setNotice('已清空列表')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  // 测试代理
  const handleTestProxy = async () => {
    setTestingProxy(true)
    setProxyResult(null)
    try {
      const res = await window.api.qoderHelperTestProxy(config?.proxy.url)
      if (!res.success) {
        setProxyResult({ success: false, error: res.error })
      } else {
        setProxyResult(res.data)
      }
    } catch (err) {
      setProxyResult({ success: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTestingProxy(false)
    }
  }

  // 测试发信（优先使用公共 SMTP 发送）
  const handleTestEmail = async () => {
    setSendingTestEmail(true)
    setErrorMsg('')
    try {
      const recipient = config?.alertRecipient || '1059857233@qq.com'
      const override = showCustomSmtp && config?.smtp?.host ? config.smtp : undefined
      const res = await window.api.commonSmtpSendTestEmail(recipient, override)
      if (!res.success) {
        setErrorMsg(res.error)
      } else {
        setNotice(
          `测试邮件已通过【${res.data?.source || '公共 SMTP 配置'}】成功发送至 ${recipient}！`
        )
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSendingTestEmail(false)
    }
  }

  // 在线取件操作
  const fetchMailsForTarget = useCallback(
    async (acc: QoderImportedAccount | null, silent = false) => {
      if (!acc) return
      if (!acc.clientId || !acc.refreshToken) {
        if (!silent) setErrorMsg('该邮箱缺少 clientId 或 refreshToken，无法通过 Graph 接口取件')
        return
      }
      if (!silent) setFetchingMails(true)
      try {
        const res = await window.api.qoderHelperFetchMails({
          accountId: acc.id,
          email: acc.email,
          clientId: acc.clientId,
          refreshToken: acc.refreshToken
        })
        if (!res.success) {
          if (!silent) setErrorMsg(res.error)
        } else {
          setFetchedResult(res.data)
          if (res.data.latestOtp) {
            setNotice(`检测到最新验证码：${res.data.latestOtp}`)
          }
        }
      } catch (err) {
        if (!silent) setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        if (!silent) setFetchingMails(false)
      }
    },
    []
  )

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    if (autoPoll && selectedAccount && fetcherOpen) {
      timer = setInterval(() => {
        void fetchMailsForTarget(selectedAccount, true)
      }, 4000)
    }
    return () => {
      if (timer) clearInterval(timer)
    }
  }, [autoPoll, selectedAccount, fetcherOpen, fetchMailsForTarget])

  const handleOpenFetcher = (acc: QoderImportedAccount) => {
    setSelectedAccountId(acc.id)
    setFetcherOpen(true)
    setFetchedResult(null)
    void fetchMailsForTarget(acc, false)
  }

  const handleCopyOtp = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code)
      setCopiedOtp(true)
      setTimeout(() => setCopiedOtp(false), 2000)
    } catch {
      // fallback
    }
  }

  const isLowStock = summary.pending < (config?.lowEmailThreshold || 10)

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4 max-w-6xl mx-auto">
      {/* 头部标题与快捷动作 */}
      <PageHeader
        title="Qoder 助手"
        description="Qoder 积分大盘、邮箱库存管理、动态代理健康探测与邮件告警"
        icon={Coins}
        accent="cyan"
        actions={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadAllData()}
              disabled={loading}
            >
              <RefreshCw className={`h-4 w-4 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
              刷新
            </Button>
            {onNavigateToAdmin && (
              <Button size="sm" onClick={onNavigateToAdmin}>
                <Layers className="h-4 w-4 mr-1.5" />
                前往 Qoder 反代
              </Button>
            )}
          </div>
        }
      />

      {/* 提醒与报错 */}
      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-600 dark:text-red-400 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* 1. 积分总览大盘 (Metric Cards) */}
      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="glass-panel border-border/70">
          <CardHeader className="pb-1 pt-3.5 px-4">
            <CardDescription className="text-xs">现有可用积分</CardDescription>
            <CardTitle className="text-2xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
              {stats ? formatNum(stats.availableCredits) : '—'}{' '}
              <span className="text-xs font-normal text-muted-foreground">credits</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 pt-0 text-[11px] text-muted-foreground flex justify-between items-center">
            <span>有效可用账号: {stats?.availableAccounts ?? '—'} 个</span>
            <Badge variant="secondary" className="text-[10px]">
              调度优先
            </Badge>
          </CardContent>
        </Card>

        <Card className="glass-panel border-border/70">
          <CardHeader className="pb-1 pt-3.5 px-4">
            <CardDescription className="text-xs">累计已用积分</CardDescription>
            <CardTitle className="text-2xl font-bold tabular-nums">
              {stats ? formatNum(stats.usedCredits) : '—'}{' '}
              <span className="text-xs font-normal text-muted-foreground">credits</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 pt-0 text-[11px] text-muted-foreground">
            <span>反代总账号数: {stats?.totalAccounts ?? '—'} 个 (含历史已禁用)</span>
          </CardContent>
        </Card>

        <Card className="glass-panel border-border/70">
          <CardHeader className="pb-1 pt-3.5 px-4">
            <CardDescription className="text-xs">未来 7 天到期积分</CardDescription>
            <CardTitle className="text-2xl font-bold text-amber-600 dark:text-amber-400 tabular-nums">
              {stats ? formatNum(stats.expiringCredits) : '—'}{' '}
              <span className="text-xs font-normal text-muted-foreground">credits</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-3 pt-0 text-[11px] text-muted-foreground flex items-center gap-1.5">
            <Clock className="h-3 w-3 shrink-0" />
            <span>内核已开启「到期时间升序优先消耗」</span>
          </CardContent>
        </Card>
      </div>

      {/* 🚀 全自动化批量造号控制台 (Auto Creator) */}
      <Card className="glass-panel border-border/70 border-primary/20 shadow-sm">
        <CardHeader className="py-3.5 px-4 border-b border-border/50 bg-gradient-to-r from-primary/5 via-transparent to-transparent">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="p-1.5 rounded-lg bg-primary/10 text-primary">
                <Bot className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  自动化批量造号引擎 (Auto Creator)
                  {creatorRunning ? (
                    <Badge variant="default" className="text-[11px] animate-pulse bg-emerald-600">
                      <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      正在流水线造号
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="text-[11px]">
                      就绪
                    </Badge>
                  )}
                </CardTitle>
                <CardDescription className="text-xs mt-0.5">
                  纯前端 Canvas 缺口定位算法过阿里云滑块，免打码平台，全自动接码、签发 1 年期 PAT 并自动推入反代池
                </CardDescription>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {detectedBrowser?.hasBrowser ? (
                <Badge variant="secondary" className="text-xs text-emerald-600 dark:text-emerald-400">
                  <Globe className="h-3 w-3 mr-1" />
                  Chrome/Edge 环境已就绪
                </Badge>
              ) : (
                <Badge variant="destructive" className="text-xs">
                  未检测到系统 Chrome，请先安装
                </Badge>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setCreatorOpen(!creatorOpen)}
                className="h-8 w-8 p-0"
              >
                {creatorOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </Button>
            </div>
          </div>
        </CardHeader>

        {creatorOpen && (
          <div className="p-4 space-y-4">
            {/* 控制与参数行 */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 p-3 rounded-xl bg-muted/20 border border-border/50">
              <div>
                <label className="text-xs font-medium text-foreground block mb-1">
                  目标产号数量
                </label>
                <div className="flex items-center gap-1.5">
                  <Input
                    type="number"
                    min={1}
                    max={300}
                    value={creatorTargetCount}
                    disabled={creatorRunning}
                    onChange={(e) => setCreatorTargetCount(Math.max(1, parseInt(e.target.value) || 1))}
                    className="h-8 text-xs font-mono"
                  />
                  <div className="flex gap-1">
                    {[5, 10, 20].map((num) => (
                      <Button
                        key={num}
                        type="button"
                        size="sm"
                        variant={creatorTargetCount === num ? 'default' : 'outline'}
                        disabled={creatorRunning}
                        onClick={() => setCreatorTargetCount(num)}
                        className="h-8 px-2 text-xs"
                      >
                        {num}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <label className="text-xs font-medium text-foreground block mb-1">邮箱来源模式</label>
                <div className="flex rounded-lg border border-border p-0.5 bg-background">
                  <button
                    type="button"
                    disabled={creatorRunning}
                    onClick={() => setCreatorEmailSource('leadbee')}
                    className={`flex-1 py-1 text-xs rounded-md transition-colors ${
                      creatorEmailSource === 'leadbee'
                        ? 'bg-primary text-primary-foreground font-medium'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    现有待处理库
                  </button>
                  <button
                    type="button"
                    disabled={creatorRunning}
                    onClick={() => setCreatorEmailSource('custom')}
                    className={`flex-1 py-1 text-xs rounded-md transition-colors ${
                      creatorEmailSource === 'custom'
                        ? 'bg-primary text-primary-foreground font-medium'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    自定义粘贴
                  </button>
                  <button
                    type="button"
                    disabled={creatorRunning}
                    onClick={() => setCreatorEmailSource('tempmail')}
                    className={`flex-1 py-1 text-xs rounded-md transition-colors ${
                      creatorEmailSource === 'tempmail'
                        ? 'bg-primary text-primary-foreground font-medium'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    临时邮箱
                  </button>
                </div>
              </div>

              <div>
                <label className="text-xs font-medium text-foreground block mb-1">
                  动态住宅代理 (可选)
                </label>
                <Input
                  type="text"
                  placeholder={config?.proxy.url ? '留空复用已有代理配置' : 'http://user:pass@ip:port'}
                  value={creatorProxyUrl}
                  disabled={creatorRunning}
                  onChange={(e) => setCreatorProxyUrl(e.target.value)}
                  className="h-8 text-xs font-mono"
                />
              </div>

              <div className="flex flex-col justify-end">
                {creatorRunning ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={handleStopCreator}
                    className="h-8 font-medium"
                  >
                    <Square className="h-3.5 w-3.5 mr-1.5 fill-current" />
                    停止流水线任务
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={!detectedBrowser?.hasBrowser}
                    onClick={handleStartCreator}
                    className="h-8 font-medium bg-emerald-600 hover:bg-emerald-700 text-white"
                  >
                    <Play className="h-3.5 w-3.5 mr-1.5 fill-current" />
                    开始自动化批量造号
                  </Button>
                )}
              </div>
            </div>

            {/* 开关选项 */}
            <div className="flex flex-wrap items-center justify-between gap-4 px-1 text-xs text-muted-foreground">
              <div className="flex items-center gap-4">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Switch
                    checked={creatorAutoSync}
                    disabled={creatorRunning}
                    onCheckedChange={setCreatorAutoSync}
                  />
                  <span>产号成功后自动推入 Qoder 反代池并激活积分</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <Switch
                    checked={creatorHeadless}
                    disabled={creatorRunning}
                    onCheckedChange={setCreatorHeadless}
                  />
                  <span>无痕静默后台运行 (关闭可观察浏览器拖滑块过程)</span>
                </label>
              </div>
              {creatorEmailSource === 'leadbee' && (
                <span className="text-[11px]">
                  将自动从下方「待处理」列表中提取邮箱，并通过 Leadbee 在线取件提取验证码
                </span>
              )}
            </div>

            {/* 自定义邮箱粘贴框 (当选择自定义时展开) */}
            {creatorEmailSource === 'custom' && (
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground">
                  粘贴待注册的邮箱列表（支持 <code>邮箱----密码----clientId----refreshToken</code> 或{' '}
                  <code>邮箱----密码</code>，一行一个）：
                </span>
                <textarea
                  rows={3}
                  disabled={creatorRunning}
                  placeholder={`user001@company.com----Password123!----clientId----refreshToken\nuser002@company.com----Password123!`}
                  value={creatorCustomText}
                  onChange={(e) => setCreatorCustomText(e.target.value)}
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs font-mono focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                />
              </div>
            )}

            {/* 实时流水线监控看板 */}
            <div className="rounded-xl border border-border/60 bg-muted/10 p-3 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-foreground flex items-center gap-1.5">
                    <Terminal className="h-3.5 w-3.5 text-primary" />
                    流水线监控进度:
                  </span>
                  <Badge variant="outline" className="text-xs font-mono">
                    已完成: {creatorStatus.completedCount} / {creatorStatus.totalTarget || creatorTargetCount}
                  </Badge>
                  <Badge variant="secondary" className="text-xs text-emerald-600 dark:text-emerald-400">
                    成功: {creatorStatus.successCount}
                  </Badge>
                  {creatorStatus.failCount > 0 && (
                    <Badge variant="destructive" className="text-xs">
                      失败: {creatorStatus.failCount}
                    </Badge>
                  )}
                </div>
                {creatorStatus.currentStep && (
                  <Badge variant="default" className="text-xs bg-primary/20 text-primary border-primary/30">
                    {creatorStatus.currentStep}
                  </Badge>
                )}
              </div>

              {/* 进度条 */}
              <div className="w-full bg-muted rounded-full h-2 overflow-hidden">
                <div
                  className="bg-emerald-500 h-2 transition-all duration-300 rounded-full"
                  style={{
                    width: `${
                      creatorStatus.totalTarget > 0
                        ? Math.min(100, Math.round((creatorStatus.completedCount / creatorStatus.totalTarget) * 100))
                        : 0
                    }%`
                  }}
                />
              </div>

              {/* 终端实时日志窗口 */}
              <div className="bg-slate-950 text-slate-100 rounded-lg p-3 font-mono text-[11px] leading-relaxed h-44 overflow-y-auto select-text border border-slate-800">
                {creatorStatus.logs.length === 0 ? (
                  <div className="text-slate-500 flex items-center justify-center h-full">
                    <span>等待启动任务，流水线实时日志将在此滚动展示...</span>
                  </div>
                ) : (
                  creatorStatus.logs.map((logLine, idx) => (
                    <div
                      key={idx}
                      className={
                        logLine.includes('🎉') || logLine.includes('成功')
                          ? 'text-emerald-400'
                          : logLine.includes('❌') || logLine.includes('失败')
                          ? 'text-rose-400'
                          : logLine.includes('⚠️')
                          ? 'text-amber-400'
                          : 'text-slate-300'
                      }
                    >
                      {logLine}
                    </div>
                  ))
                )}
              </div>

              {/* 本次产出的 PAT 列表 */}
              {creatorStatus.createdPats.length > 0 && (
                <div className="pt-2 border-t border-border/40 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-foreground flex items-center gap-1.5">
                      <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                      本次产出凭据 ({creatorStatus.createdPats.length} 个):
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 text-[11px] px-2"
                      onClick={() => {
                        const allPats = creatorStatus.createdPats.map((p) => p.pat).join('\n')
                        navigator.clipboard.writeText(allPats)
                        setNotice('已全选复制全部产出的 PAT')
                        setTimeout(() => setNotice(''), 2500)
                      }}
                    >
                      <Copy className="h-3 w-3 mr-1" />
                      一键复制全部 PAT
                    </Button>
                  </div>
                  <div className="max-h-28 overflow-y-auto space-y-1">
                    {creatorStatus.createdPats.map((item, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between gap-2 p-1.5 rounded bg-background border border-border/40 text-[11px] font-mono"
                      >
                        <span className="truncate max-w-[200px] text-muted-foreground">{item.email}</span>
                        <span className="truncate flex-1 text-primary">{item.pat}</span>
                        {item.syncedToPool ? (
                          <Badge variant="outline" className="text-[10px] text-emerald-600 shrink-0">
                            已入反代池
                          </Badge>
                        ) : (
                          <Badge variant="secondary" className="text-[10px] shrink-0">
                            未同步
                          </Badge>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </Card>

      {/* 2. 待处理邮箱与导入池 */}
      <Card className="glass-panel border-border/70">
        <CardHeader className="py-3.5 px-4 border-b border-border/50">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="text-sm font-semibold flex items-center gap-2">
                <Mail className="h-4 w-4 text-primary" />
                待处理邮箱与账号池
              </CardTitle>
              <CardDescription className="text-xs mt-0.5">
                支持导入批量购买的发货格式或 PAT，自动同步入 Qoder 反代池
              </CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant={isLowStock ? 'destructive' : 'secondary'} className="text-xs">
                待处理: {summary.pending}
                {isLowStock && ' (库存不足)'}
              </Badge>
              <Badge variant="outline" className="text-xs text-emerald-600 dark:text-emerald-400">
                已入池: {summary.inPool}
              </Badge>
              <Button
                size="sm"
                variant={fetcherOpen ? 'default' : 'outline'}
                onClick={() => setFetcherOpen(!fetcherOpen)}
              >
                <Inbox className="h-3.5 w-3.5 mr-1" />
                在线取件栏
                {fetcherOpen ? (
                  <ChevronUp className="h-3.5 w-3.5 ml-1" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 ml-1" />
                )}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setImportOpen(!importOpen)}>
                <Upload className="h-3.5 w-3.5 mr-1" />
                批量导入
                {importOpen ? (
                  <ChevronUp className="h-3.5 w-3.5 ml-1" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 ml-1" />
                )}
              </Button>
              {summary.pending > 0 && (
                <Button size="sm" variant="outline" onClick={handleSyncAllPending}>
                  <ArrowRight className="h-3.5 w-3.5 mr-1" />
                  推入反代池
                </Button>
              )}
              {accounts.length > 0 && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={handleClearAll}
                  className="text-red-500 hover:text-red-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>
        </CardHeader>

        {/* 批量导入表单折叠面板 */}
        {importOpen && (
          <div className="p-4 border-b border-border/50 bg-muted/20 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">
                粘贴发货文本（支持 <code>邮箱----密码----clientId----refreshToken</code> 或{' '}
                <code>PAT</code>，一行一个）
              </span>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">自动同步入 Qoder 反代池</span>
                <Switch
                  checked={config?.autoSyncToProxy ?? true}
                  onCheckedChange={(checked) => handleSaveConfig({ autoSyncToProxy: checked })}
                />
              </div>
            </div>
            <textarea
              className="w-full h-32 rounded-lg border border-border/80 bg-background/80 p-2.5 font-mono text-xs focus:outline-none focus:ring-1 focus:ring-primary"
              placeholder={`user@outlook.com----password123----4f7a9d...----M.R3_BAY...\npt-8c6e215d5a50d0ee...`}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setImportOpen(false)}>
                取消
              </Button>
              <Button size="sm" onClick={handleImport} disabled={importing || !importText.trim()}>
                {importing ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : null}
                解析并导入
              </Button>
            </div>
          </div>
        )}

        {/* 在线取件与提取验证码功能栏 */}
        {fetcherOpen && (
          <div className="p-4 border-b border-border/50 bg-muted/25 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-primary" />
                  当前取件目标:
                </span>
                {accounts.filter((a) => a.clientId && a.refreshToken).length > 0 ? (
                  <select
                    className="rounded-lg border border-border/80 bg-background px-2.5 py-1 text-xs font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                    value={selectedAccount?.id || ''}
                    onChange={(e) => {
                      const id = e.target.value
                      setSelectedAccountId(id)
                      const target = accounts.find((a) => a.id === id)
                      if (target) void fetchMailsForTarget(target, false)
                    }}
                  >
                    {accounts
                      .filter((a) => a.clientId && a.refreshToken)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.email}
                        </option>
                      ))}
                  </select>
                ) : (
                  <span className="text-xs text-muted-foreground font-mono">
                    {selectedAccount?.email || '暂无可取件邮箱（需含 clientId 与 refreshToken）'}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">自动轮询 (4s)</span>
                  <Switch checked={autoPoll} onCheckedChange={setAutoPoll} />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void fetchMailsForTarget(selectedAccount, false)}
                  disabled={fetchingMails || !selectedAccount?.clientId}
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 mr-1.5 ${fetchingMails ? 'animate-spin' : ''}`}
                  />
                  刷新邮件
                </Button>
              </div>
            </div>

            {/* 验证码提取大卡片 */}
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  最新识别到的 6 位验证码 (OTP)
                </div>
                <div className="font-mono text-3xl font-extrabold tracking-widest text-emerald-600 dark:text-emerald-400 select-all">
                  {fetchedResult?.latestOtp || (fetchingMails ? '••••••' : '— — — — — —')}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {fetchedResult?.latestOtp
                    ? '已从最新验证邮件中自动提取，点击右侧即可一键复制'
                    : autoPoll
                      ? '正在自动轮询等待新邮件到达...'
                      : '若刚在网页触发发送验证码，请开启上方「自动轮询」稍候片刻'}
                </div>
              </div>
              {fetchedResult?.latestOtp && (
                <Button
                  size="sm"
                  variant={copiedOtp ? 'default' : 'outline'}
                  className={copiedOtp ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : ''}
                  onClick={() => handleCopyOtp(fetchedResult.latestOtp!)}
                >
                  {copiedOtp ? (
                    <Check className="h-3.5 w-3.5 mr-1" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 mr-1" />
                  )}
                  {copiedOtp ? '已复制验证码' : '复制验证码'}
                </Button>
              )}
            </div>

            {/* 最近邮件明细 */}
            {fetchedResult && fetchedResult.messages.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-muted-foreground">
                  收件箱列表 (共 {fetchedResult.messages.length} 封)
                </div>
                <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
                  {fetchedResult.messages.map((m, idx) => (
                    <div
                      key={m.id || idx}
                      className="rounded-lg border border-border/60 bg-background/60 p-2 text-xs font-mono space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold truncate text-foreground">{m.subject}</span>
                        {m.otp && (
                          <Badge
                            variant="outline"
                            className="text-emerald-600 border-emerald-500/40 text-[10px] shrink-0"
                          >
                            验证码: {m.otp}
                          </Badge>
                        )}
                      </div>
                      <div className="text-[10px] text-muted-foreground flex justify-between">
                        <span className="truncate max-w-[240px]">{m.from || '未知发件人'}</span>
                        <span className="shrink-0">{m.date}</span>
                      </div>
                      {m.body && (
                        <div className="text-[11px] text-muted-foreground/80 line-clamp-2 bg-muted/20 p-1.5 rounded">
                          {m.body}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <CardContent className="p-0">
          {accounts.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              暂无导入的邮箱或账号，请点击右上角「批量导入」
            </div>
          ) : (
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="sticky top-0 bg-muted/60 text-muted-foreground border-b border-border/50">
                  <tr>
                    <th className="py-2 px-3 font-medium">邮箱 / 账号</th>
                    <th className="py-2 px-3 font-medium">状态</th>
                    <th className="py-2 px-3 font-medium">PAT</th>
                    <th className="py-2 px-3 font-medium">导入时间</th>
                    <th className="py-2 px-3 font-medium text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/30">
                  {accounts.map((acc) => (
                    <tr key={acc.id} className="hover:bg-muted/30">
                      <td className="py-2 px-3 truncate max-w-[220px]" title={acc.email}>
                        {acc.email}
                      </td>
                      <td className="py-2 px-3">
                        {acc.status === 'in_pool' ? (
                          <span className="text-emerald-600 dark:text-emerald-400">已入池</span>
                        ) : acc.status === 'error' ? (
                          <span className="text-red-500" title={acc.error}>
                            异常
                          </span>
                        ) : (
                          <span className="text-amber-500">待处理</span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-muted-foreground truncate max-w-[120px]">
                        {acc.pat ? `...${acc.pat.slice(-6)}` : '—'}
                      </td>
                      <td className="py-2 px-3 text-muted-foreground">
                        {new Date(acc.importedAt).toLocaleDateString()}
                      </td>
                      <td className="py-2 px-3 text-right space-x-1">
                        {acc.clientId && acc.refreshToken && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 px-1.5 text-[11px] text-primary hover:bg-primary/10"
                            onClick={() => handleOpenFetcher(acc)}
                            title="在线取件提取验证码"
                          >
                            <Mail className="h-3 w-3 mr-1" />
                            取件
                          </Button>
                        )}
                        {acc.pat && acc.status !== 'in_pool' && (
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-6 w-6"
                            onClick={() => handleSyncOne(acc.id)}
                            title="推入反代池"
                          >
                            <ArrowRight className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-6 w-6 text-red-500"
                          onClick={() => handleDeleteOne(acc.id)}
                          title="删除"
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* 3. 动态住宅代理与邮件告警配置 */}
      <div className="grid gap-4 md:grid-cols-2">
        {/* 左栏：动态住宅代理配置 */}
        <Card className="glass-panel border-border/70 flex flex-col">
          <CardHeader className="py-3.5 px-4 border-b border-border/50">
            <div className="flex items-center justify-between">
              <div>
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-primary" />
                  动态住宅代理设置
                </CardTitle>
                <CardDescription className="text-xs mt-0.5">
                  配置动态住宅代理网关，并监控代理连通性
                </CardDescription>
              </div>
              <Switch
                checked={config?.proxy.enabled ?? false}
                onCheckedChange={(checked) =>
                  handleSaveConfig({
                    proxy: { ...(config?.proxy || { url: '' }), enabled: checked }
                  })
                }
              />
            </div>
          </CardHeader>
          <CardContent className="p-4 space-y-3.5 flex-1">
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">代理网关 URL</label>
              <Input
                placeholder="http://user:pass@gate.proxy.com:7000 或 host:port:user:pass"
                value={config?.proxy.url || ''}
                onChange={(e) =>
                  setConfig((prev) =>
                    prev ? { ...prev, proxy: { ...prev.proxy, url: e.target.value } } : null
                  )
                }
                onBlur={() =>
                  handleSaveConfig({
                    proxy: { enabled: config?.proxy.enabled ?? false, url: config?.proxy.url || '' }
                  })
                }
                className="font-mono text-xs"
              />
            </div>

            <div className="flex items-center justify-between py-1">
              <span className="text-xs text-muted-foreground">代理失效时发送邮件告警</span>
              <Switch
                checked={config?.alertOnProxyFailure ?? true}
                onCheckedChange={(checked) => handleSaveConfig({ alertOnProxyFailure: checked })}
              />
            </div>

            <div className="pt-2 flex items-center gap-3">
              <Button
                size="sm"
                variant="outline"
                onClick={handleTestProxy}
                disabled={testingProxy || !config?.proxy.url.trim()}
              >
                {testingProxy ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : null}
                测试代理连通性
              </Button>
              {proxyResult && (
                <div
                  className={`text-xs flex items-center gap-1.5 ${proxyResult.success ? 'text-emerald-500' : 'text-red-500'}`}
                >
                  {proxyResult.success ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {proxyResult.success
                      ? `成功: IP ${proxyResult.ip} (${proxyResult.latencyMs}ms)`
                      : `失败: ${proxyResult.error}`}
                  </span>
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        {/* 右栏：邮件告警设置 */}
        <Card className="glass-panel border-border/70 flex flex-col">
          <CardHeader className="py-3.5 px-4 border-b border-border/50">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <Send className="h-4 w-4 text-primary" />
              邮件告警与通知 (共享 SMTP)
            </CardTitle>
            <CardDescription className="text-xs mt-0.5">
              自动复用任务管理中的公共 SMTP 配置，在库存不足或代理失效时告警
            </CardDescription>
          </CardHeader>
          <CardContent className="p-4 space-y-3.5 flex-1">
            <div className="space-y-1">
              <label className="text-xs font-medium text-muted-foreground">接收告警邮箱</label>
              <Input
                placeholder="1059857233@qq.com"
                value={config?.alertRecipient || ''}
                onChange={(e) =>
                  setConfig((prev) => (prev ? { ...prev, alertRecipient: e.target.value } : null))
                }
                onBlur={() =>
                  handleSaveConfig({
                    alertRecipient: config?.alertRecipient || '1059857233@qq.com'
                  })
                }
                className="text-xs"
              />
            </div>

            <div className="flex items-center justify-between py-0.5">
              <span className="text-xs text-muted-foreground">待处理邮箱 &lt; 10 时发送告警</span>
              <Switch
                checked={config?.alertOnLowEmailStock ?? true}
                onCheckedChange={(checked) => handleSaveConfig({ alertOnLowEmailStock: checked })}
              />
            </div>

            {/* 公共发信配置状态卡片 */}
            <div
              className={`rounded-lg border p-2.5 text-xs space-y-1 ${
                commonSmtp?.configured
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400'
              }`}
            >
              <div className="flex items-center gap-1.5 font-medium">
                {commonSmtp?.configured ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                )}
                <span>
                  {commonSmtp?.configured
                    ? `已自动关联公共 SMTP（${commonSmtp.source || '任务管理'}）`
                    : '未检测到任务管理中的 SMTP 配置'}
                </span>
              </div>
              {commonSmtp?.configured ? (
                <div className="text-[11px] text-muted-foreground font-mono space-y-0.5">
                  <div>
                    服务器: {commonSmtp.host}:{commonSmtp.port} ({commonSmtp.secure ? 'SSL' : 'TLS'}
                    )
                  </div>
                  <div>
                    发件人: {commonSmtp.from} ({commonSmtp.username})
                  </div>
                </div>
              ) : (
                <div className="text-[11px] text-muted-foreground">
                  前往「任务管理」配置任意任务的 SMTP，即可在此全局共享并自动生效。
                </div>
              )}
            </div>

            {/* 发送测试邮件与自定义覆盖开关 */}
            <div className="pt-1 flex items-center justify-between">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-muted-foreground px-2"
                onClick={() => setShowCustomSmtp(!showCustomSmtp)}
              >
                {showCustomSmtp ? '收起自定义设置' : '自定义覆盖 SMTP (可选)'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleTestEmail}
                disabled={
                  sendingTestEmail || (!commonSmtp?.configured && !config?.smtp.host.trim())
                }
              >
                {sendingTestEmail ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : null}
                发送测试邮件
              </Button>
            </div>

            {/* 自定义覆盖表单 */}
            {showCustomSmtp && (
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-border/40">
                <div className="space-y-1">
                  <label className="text-[11px] text-muted-foreground">自定义 SMTP 服务器</label>
                  <Input
                    placeholder="smtp.qq.com"
                    value={config?.smtp.host || ''}
                    onChange={(e) =>
                      setConfig((prev) =>
                        prev ? { ...prev, smtp: { ...prev.smtp, host: e.target.value } } : null
                      )
                    }
                    onBlur={() => handleSaveConfig({ smtp: config?.smtp })}
                    className="text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-muted-foreground">发件邮箱</label>
                  <Input
                    placeholder="sender@qq.com"
                    value={config?.smtp.from || ''}
                    onChange={(e) =>
                      setConfig((prev) =>
                        prev ? { ...prev, smtp: { ...prev.smtp, from: e.target.value } } : null
                      )
                    }
                    onBlur={() => handleSaveConfig({ smtp: config?.smtp })}
                    className="text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-muted-foreground">SMTP 账号</label>
                  <Input
                    placeholder="用户名"
                    value={config?.smtp.username || ''}
                    onChange={(e) =>
                      setConfig((prev) =>
                        prev ? { ...prev, smtp: { ...prev.smtp, username: e.target.value } } : null
                      )
                    }
                    onBlur={() => handleSaveConfig({ smtp: config?.smtp })}
                    className="text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-muted-foreground">SMTP 密码/授权码</label>
                  <Input
                    type="password"
                    placeholder="密码"
                    value={config?.smtp.password || ''}
                    onChange={(e) =>
                      setConfig((prev) =>
                        prev ? { ...prev, smtp: { ...prev.smtp, password: e.target.value } } : null
                      )
                    }
                    onBlur={() => handleSaveConfig({ smtp: config?.smtp })}
                    className="text-xs"
                  />
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
