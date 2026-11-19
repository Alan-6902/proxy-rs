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
  ChevronUp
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
  QoderProxyTestResult
} from '../../../../shared/qoderHelper'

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

  // 邮件测试
  const [sendingTestEmail, setSendingTestEmail] = useState(false)

  // 数据加载
  const loadAllData = useCallback(async () => {
    try {
      setLoading(true)
      const [cfgRes, listRes, statsRes] = await Promise.all([
        window.api.qoderHelperGetConfig(),
        window.api.qoderHelperListAccounts(),
        window.api.qoderHelperGetProxyStats()
      ])

      if (cfgRes.success && cfgRes.data) setConfig(cfgRes.data)
      if (listRes.success && listRes.data) {
        setAccounts(listRes.data.accounts)
        setSummary(listRes.data.summary)
      }
      if (statsRes.success && statsRes.data) setStats(statsRes.data)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAllData()
  }, [loadAllData])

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

  // 测试发信
  const handleTestEmail = async () => {
    setSendingTestEmail(true)
    setErrorMsg('')
    try {
      const res = await window.api.qoderHelperTestEmail(config?.alertRecipient)
      if (res.success) {
        setNotice(`测试邮件已成功发送至 ${config?.alertRecipient || '1059857233@qq.com'}`)
      } else {
        setErrorMsg(res.error || '发送测试邮件失败，请检查 SMTP 账号密码')
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSendingTestEmail(false)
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
              邮件告警与通知 (Nodemailer)
            </CardTitle>
            <CardDescription className="text-xs mt-0.5">
              库存低于 10 个或代理失效时自动告警
            </CardDescription>
          </CardHeader>
          <CardContent className="p-4 space-y-3 flex-1">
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

            <div className="flex items-center justify-between py-1">
              <span className="text-xs text-muted-foreground">待处理邮箱 &lt; 10 时发送告警</span>
              <Switch
                checked={config?.alertOnLowEmailStock ?? true}
                onCheckedChange={(checked) => handleSaveConfig({ alertOnLowEmailStock: checked })}
              />
            </div>

            {/* SMTP 折叠详情 */}
            <div className="grid grid-cols-2 gap-2 pt-1">
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground">SMTP 服务器</label>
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

            <div className="pt-2 flex justify-end">
              <Button
                size="sm"
                variant="outline"
                onClick={handleTestEmail}
                disabled={sendingTestEmail || !config?.smtp.host.trim()}
              >
                {sendingTestEmail ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : null}
                发送测试邮件
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
