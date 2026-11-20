/**
 * kiro-rs 子进程托管：proxy-rs 启动时拉起、退出时带走，两者同生共死（改造方案 D1）。
 *
 * - 启动前检查端口：被占用（Docker 容器没停、残留进程）就拒绝启动，不起第二个
 * - 健康检查：/api/admin/store/info 的 databaseId 必须与 proxy 打开的库一致
 * - 防孤儿：`--exit-on-stdin-eof` + stdin 管道。proxy 无论怎么结束（含被强杀），
 *   系统都会关闭管道，kiro-rs 读到 EOF 自行退出
 * - 意外退出按退避重启；主动 stop 不重启
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { fetchStoreInfo, type AdminFetch, type KiroRsAdminTarget } from './adminApi'

export type KiroRsService = 'kiro-rs' | 'antigravity-rs' | 'qoder-rs' | 'aihub-rs'

/** 启动时读取系统钥匙串的服务：日志标记前缀（与 Rust 端一致）与报错用的显示名 */
interface KeychainStartup {
  tag: string
  label: string
}

/** 独立服务：/service/info 报告的身份与账号库参数名 */
const INDEPENDENT_SERVICES: Partial<
  Record<KiroRsService, { identity: string; dbFlag: string; keychain?: KeychainStartup }>
> = {
  'antigravity-rs': { identity: 'antigravity', dbFlag: '--antigravity-db' },
  'qoder-rs': {
    identity: 'qoder',
    dbFlag: '--qoder-db',
    keychain: { tag: '[QoderStartup]', label: 'Qoder' }
  },
  'aihub-rs': {
    identity: 'aihub',
    dbFlag: '--aihub-db',
    keychain: { tag: '[AihubStartup]', label: 'AIHub' }
  }
}

export type KiroRsState = 'stopped' | 'starting' | 'running' | 'restarting' | 'failed'

export interface KiroRsProcessOptions {
  binary: string
  configPath: string
  dbPath: string
  host: string
  port: number
  adminApiKey: string
  expectedDatabaseId?: string
  /** 默认 Kiro；Antigravity / Qoder / AIHub 使用独立二进制、数据库参数与健康检查。 */
  service?: KiroRsService
  /** 健康检查总时长 */
  startTimeoutMs?: number
  /** Qoder / AIHub 读取钥匙串时的授权等待上限，超时后不自动重启。 */
  keychainTimeoutMs?: number
  /** stop 时 SIGTERM 后等待多久再 SIGKILL */
  stopGraceMs?: number
  /** 退避重启的上限 */
  maxBackoffMs?: number
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void
  onStateChange?: (state: KiroRsState, detail?: string) => void
  spawnImpl?: typeof spawn
  fetchImpl?: AdminFetch
}

const DEFAULT_START_TIMEOUT_MS = 20_000
const DEFAULT_STOP_GRACE_MS = 3_000
const DEFAULT_MAX_BACKOFF_MS = 30_000
const INITIAL_BACKOFF_MS = 1_000
/** 连续运行超过这个时长后，下一次崩溃的退避从头计 */
const STABLE_RUN_MS = 60_000
const HEALTH_POLL_MS = 200
const ADMIN_TIMEOUT_MS = 10_000
/** 系统授权需要人工操作，独立于普通服务启动超时。 */
const KEYCHAIN_START_TIMEOUT_MS = 5 * 60_000
/** 钥匙串启动标记：`<服务前缀> keychain-access-*` */
const KEYCHAIN_START_MARKER = 'keychain-access-start'
const KEYCHAIN_READY_MARKER = 'keychain-access-ready'
const KEYCHAIN_FAILED_MARKER = 'keychain-access-failed'

export function checkPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

export class KiroRsProcess {
  private child: ChildProcess | null = null
  private state: KiroRsState = 'stopped'
  private stopping = false
  private backoffMs = INITIAL_BACKOFF_MS
  private restartTimer: NodeJS.Timeout | null = null
  private startedAt = 0
  private launchPromise: Promise<void> | null = null
  private stopPromise: Promise<void> | null = null
  private startupAbort: AbortController | null = null
  private startupDeadline = 0
  private keychainReading = false
  private suppressRestart = false

  constructor(private readonly options: KiroRsProcessOptions) {}

  get currentState(): KiroRsState {
    return this.state
  }

  /** 运行中时返回 Admin 连接信息，否则 null */
  target(): KiroRsAdminTarget | null {
    return this.state === 'running' ? this.adminTarget() : null
  }

  private adminTarget(): KiroRsAdminTarget {
    return {
      baseUrl: `http://${this.options.host}:${this.options.port}/api/admin`,
      adminApiKey: this.options.adminApiKey,
      timeoutMs: ADMIN_TIMEOUT_MS
    }
  }

  private setState(state: KiroRsState, detail?: string): void {
    this.state = state
    this.options.onStateChange?.(state, detail)
  }

  /** 启动任务共用一个 Promise；运行中重复调用不再创建子进程。 */
  start(): Promise<void> {
    if (this.stopPromise) return this.stopPromise.then(() => this.start())
    if (this.launchPromise) return this.launchPromise
    if (this.state === 'running') return Promise.resolve()
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.stopping = false
    this.suppressRestart = false
    this.keychainReading = false
    this.setState('starting')
    const pending = this.launch()
      .catch((error) => {
        if (!this.stopping) {
          const message = error instanceof Error ? error.message : String(error)
          this.setState('failed', message)
          if (!this.suppressRestart) this.scheduleRestart(message)
        }
        throw error
      })
      .finally(() => {
        if (this.launchPromise === pending) this.launchPromise = null
      })
    this.launchPromise = pending
    return pending
  }

  private get serviceName(): string {
    return this.options.service ?? 'kiro-rs'
  }

  private async checkHealth(signal: AbortSignal): Promise<void> {
    const fetchImpl: AdminFetch = (url, init) =>
      (this.options.fetchImpl ?? fetch)(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
      })
    const independent = this.options.service
      ? INDEPENDENT_SERVICES[this.options.service]
      : undefined
    if (independent) {
      const target = this.adminTarget()
      const response = await fetchImpl(`${target.baseUrl}/service/info`, {
        headers: { 'x-api-key': target.adminApiKey },
        signal: AbortSignal.timeout(target.timeoutMs)
      })
      if (!response.ok) throw new Error(`${this.serviceName} 健康检查失败：HTTP ${response.status}`)
      const info = (await response.json()) as { service?: string; databasePath?: string }
      if (
        info.service !== independent.identity ||
        info.databasePath !== realpathSync(this.options.dbPath)
      ) {
        throw new Error(`${this.serviceName} 的服务身份或账号库不是同一个`)
      }
      return
    }
    const info = await fetchStoreInfo(this.adminTarget(), fetchImpl)
    if (!info.enabled) throw new Error('kiro-rs 未以账号库模式运行')
    if (!this.options.expectedDatabaseId || info.databaseId !== this.options.expectedDatabaseId) {
      throw new Error('kiro-rs 打开的账号库与 proxy 的不是同一个')
    }
  }

  private async launch(): Promise<void> {
    const controller = new AbortController()
    this.startupAbort = controller
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true
      })
    })
    void cancelled.catch(() => {})
    let child: ChildProcess | null = null
    let ready = false
    try {
      const { host, port } = this.options
      if (!(await checkPortFree(host, port))) {
        throw new Error(`端口 ${host}:${port} 已被占用，不会再启动第二个 ${this.serviceName}`)
      }
      controller.signal.throwIfAborted()
      const spawnImpl = this.options.spawnImpl ?? spawn
      child = spawnImpl(
        this.options.binary,
        [
          '--config',
          this.options.configPath,
          (this.options.service && INDEPENDENT_SERVICES[this.options.service]?.dbFlag) ??
            '--account-db',
          this.options.dbPath,
          '--host',
          host,
          '--port',
          String(port),
          '--exit-on-stdin-eof'
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, RUST_LOG: process.env.RUST_LOG ?? 'info' }
        }
      )
      const launched = child
      this.child = launched
      this.startedAt = Date.now()
      this.startupDeadline = Date.now() + (this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS)
      this.pipeLogs(launched)
      launched.once('error', (error) => {
        if (!ready) controller.abort(new Error(`${this.serviceName} 启动失败：${error.message}`))
      })
      launched.once('exit', (code, signal) => {
        // 启动期间的失败只由 launch() 的 catch 安排一次重启，包括超时清理导致的退出。
        if (!ready) {
          if (this.child === launched) this.child = null
          controller.abort(
            new Error(`${this.serviceName} 已退出（code=${code}, signal=${signal}）`)
          )
          return
        }
        this.handleExit(launched)
      })
      let lastError = ''
      while (Date.now() < this.startupDeadline) {
        await Promise.race([
          cancelled,
          new Promise<void>((resolve) => setTimeout(resolve, HEALTH_POLL_MS))
        ])
        try {
          await Promise.race([cancelled, this.checkHealth(controller.signal)])
          controller.signal.throwIfAborted()
          if (this.stopping || this.child !== launched)
            throw new Error(`${this.serviceName} 启动已取消`)
          ready = true
          this.setState('running')
          return
        } catch (error) {
          controller.signal.throwIfAborted()
          lastError = error instanceof Error ? error.message : String(error)
          if (lastError.includes('不是同一个') || lastError.includes('未以账号库模式')) throw error
        }
      }
      if (this.keychainReading) {
        this.suppressRestart = true
        const label = this.keychain?.label ?? this.serviceName
        throw new Error(
          `${label} 读取系统钥匙串超时，已停止自动重试；完成系统授权后可重新启动 ${label}`
        )
      }
      throw new Error(`${this.serviceName} 启动超时：${lastError}`)
    } catch (error) {
      controller.abort(error)
      if (child) await this.terminate(child)
      throw error
    } finally {
      if (this.startupAbort === controller) this.startupAbort = null
    }
  }

  private pipeLogs(child: ChildProcess): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      let buffer = ''
      child[stream]?.setEncoding('utf8')
      child[stream]?.on('data', (chunk: string) => {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          this.observeStartup(child, line)
          this.options.onLog?.(line, stream)
        }
      })
    }
  }

  private get keychain(): KeychainStartup | undefined {
    return this.options.service ? INDEPENDENT_SERVICES[this.options.service]?.keychain : undefined
  }

  private observeStartup(child: ChildProcess, line: string): void {
    const keychain = this.keychain
    if (!keychain || this.child !== child || this.state !== 'starting') return
    const marker = (name: string): boolean => line.includes(`${keychain.tag} ${name}`)
    if (marker(KEYCHAIN_START_MARKER) && !this.keychainReading) {
      this.keychainReading = true
      this.startupDeadline =
        Date.now() + (this.options.keychainTimeoutMs ?? KEYCHAIN_START_TIMEOUT_MS)
      this.setState('starting', '正在读取系统钥匙串；如出现授权窗口，请完成系统授权')
    } else if (marker(KEYCHAIN_READY_MARKER)) {
      this.keychainReading = false
      this.startupDeadline = Date.now() + (this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS)
    } else if (marker(KEYCHAIN_FAILED_MARKER)) {
      this.suppressRestart = true
      this.startupAbort?.abort(
        new Error(
          `${keychain.label} 读取系统钥匙串失败，已停止自动重试；完成系统授权后可重新启动 ${keychain.label}`
        )
      )
    }
  }

  private handleExit(child: ChildProcess): void {
    if (this.child !== child) return
    this.child = null
    if (this.stopping) return
    if (Date.now() - this.startedAt > STABLE_RUN_MS) this.backoffMs = INITIAL_BACKOFF_MS
    this.scheduleRestart(`${this.serviceName} 意外退出`)
  }

  private scheduleRestart(reason: string): void {
    if (this.stopping || this.restartTimer) return
    const delay = this.backoffMs
    this.backoffMs = Math.min(
      this.backoffMs * 2,
      this.options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    )
    this.setState('restarting', `${reason}，${Math.round(delay / 1000)} 秒后重启`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopping) void this.start().catch(() => {})
    }, delay)
  }

  /** 只终止当前托管的确切子进程，等它退出后才允许下一次启动。 */
  private async terminate(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    await new Promise<void>((resolve) => {
      const finished = (): void => {
        clearTimeout(timer)
        child.removeListener('exit', finished)
        child.removeListener('error', finished)
        resolve()
      }
      const timer = setTimeout(
        () => child.kill('SIGKILL'),
        this.options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
      )
      child.once('exit', finished)
      child.once('error', finished)
      child.kill('SIGTERM')
    })
  }

  /** 主动停止会取消启动中的健康检查和全部重启任务。 */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.startupAbort?.abort(new Error(`${this.serviceName} 启动已取消`))
    const pending = (async () => {
      await this.launchPromise?.catch(() => {})
      if (this.child) await this.terminate(this.child)
      this.setState('stopped')
    })().finally(() => {
      if (this.stopPromise === pending) this.stopPromise = null
    })
    this.stopPromise = pending
    return pending
  }
}
