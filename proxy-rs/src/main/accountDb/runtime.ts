/**
 * 账号库模式的运行时状态与编排。
 *
 * 模式开关是 userData 下的 `account-db.json`（由迁移器写入 enabled=true）。文件不存在或
 * enabled=false 时 proxy-rs 保持原来的 electron-store 账号存储，行为不变。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AdminManagedAccountEntry } from '../../shared/adminManaged'
import { DEFAULT_ANTIGRAVITY_PORT } from '../../shared/antigravity'
import { DEFAULT_QODER_PORT } from '../../shared/qoder'
import { DEFAULT_AIHUB_PORT } from '../../shared/aihub'
import { reloadAdminManagedIds, setAdminManagedSource } from '../adminManaged/gate'
import { AccountDb, type AccountDbRow } from './db'
import { AccountDataBridge, type RawStore } from './bridge'
import { toAccount } from './projection'
import { BACKUP_INTERVAL_MS, backupAccountDb } from './backup'
import { ensureFresh, type KiroRsAdminTarget } from './adminApi'
import { KiroRsProcess, type KiroRsState } from './kiroRsProcess'

export const ACCOUNT_DB_CONFIG_FILE = 'account-db.json'
/** kiro-rs 只监听回环：原配置里的 0.0.0.0 在容器里靠端口映射收敛，原生运行时必须显式覆盖 */
export const KIRO_RS_HOST = '127.0.0.1'
const DEFAULT_KIRO_RS_PORT = 12888
const CHANGE_POLL_MS = 1500
const ADMIN_TIMEOUT_MS = 10_000

export interface AccountDbConfig {
  enabled: boolean
  dbPath: string
  kiroRs: {
    /** kiro-rs 配置文件（读取 adminApiKey / port） */
    configPath: string
    /** 可执行文件；不填时用 App 内置或开发目录下的构建产物 */
    binary?: string
    /** 覆盖端口；不填用配置文件里的 port */
    port?: number
    /** false 时不由 proxy 拉起（开发期手动运行 kiro-rs） */
    manage?: boolean
  }
  /** Antigravity 独立进程；未配置时沿用原配置路径和原数据库位置。 */
  antigravityRs?: {
    configPath?: string
    binary?: string
    dbPath?: string
    port?: number
    manage?: boolean
  }
  /** Qoder 独立进程；未配置时沿用 kiro-rs 配置文件，账号库放在 Kiro 账号库同目录 */
  qoderRs?: {
    configPath?: string
    binary?: string
    dbPath?: string
    port?: number
    manage?: boolean
  }
  /** AIHub 独立进程；未配置时沿用 kiro-rs 配置文件，Key 库放在 Kiro 账号库同目录 */
  aihubRs?: {
    configPath?: string
    binary?: string
    dbPath?: string
    port?: number
    manage?: boolean
  }
}

export function defaultAccountDbConfig(): AccountDbConfig {
  const root = join(homedir(), 'kiro-rs')
  return {
    enabled: false,
    dbPath: join(root, 'data', 'accounts.sqlite3'),
    kiroRs: { configPath: join(root, 'config', 'config.json'), manage: true }
  }
}

export function loadAccountDbConfig(userDataDir: string): AccountDbConfig | null {
  const file = join(userDataDir, ACCOUNT_DB_CONFIG_FILE)
  if (!existsSync(file)) return null
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AccountDbConfig>
  const defaults = defaultAccountDbConfig()
  return {
    enabled: parsed.enabled === true,
    dbPath: parsed.dbPath || defaults.dbPath,
    kiroRs: { ...defaults.kiroRs, ...(parsed.kiroRs ?? {}) },
    antigravityRs: parsed.antigravityRs,
    qoderRs: parsed.qoderRs,
    aihubRs: parsed.aihubRs
  }
}

export function saveAccountDbConfig(userDataDir: string, config: AccountDbConfig): void {
  mkdirSync(userDataDir, { recursive: true })
  writeFileSync(join(userDataDir, ACCOUNT_DB_CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600
  })
}

/** 读 kiro-rs 配置里 proxy 需要的两项；adminApiKey 不出现在日志里 */
export function readKiroRsConnection(
  configPath: string,
  portOverride?: number
): {
  adminApiKey: string
  port: number
  antigravityPort: number
  qoderPort: number
  aihubPort: number
} {
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    adminApiKey?: string
    port?: number
    antigravityPort?: number
    qoderPort?: number
    aihubPort?: number
  }
  const adminApiKey = config.adminApiKey?.trim()
  if (!adminApiKey) throw new Error(`kiro-rs 配置缺少 adminApiKey：${configPath}`)
  return {
    adminApiKey,
    port: portOverride ?? config.port ?? DEFAULT_KIRO_RS_PORT,
    antigravityPort: config.antigravityPort ?? DEFAULT_ANTIGRAVITY_PORT,
    qoderPort: config.qoderPort ?? DEFAULT_QODER_PORT,
    aihubPort: config.aihubPort ?? DEFAULT_AIHUB_PORT
  }
}

export function managedEntryOf(row: AccountDbRow): AdminManagedAccountEntry {
  return {
    accountId: row.accountUuid,
    credentialId: String(row.id),
    authMethod:
      row.authKind === 'api_key' ? 'api_key' : row.authMethod === 'idc' ? 'idc' : 'social',
    remoteCredentialIdentity: row.credentialIdentity,
    pushedAt: row.createdAtMs
  }
}

interface Runtime {
  config: AccountDbConfig
  db: AccountDb
  bridge: AccountDataBridge
  adminApiKey: string
  port: number
  process: KiroRsProcess | null
  kiroRsState: KiroRsState
  kiroRsDetail?: string
  antigravityProcess: KiroRsProcess | null
  antigravityState: KiroRsState
  antigravityDetail?: string
  qoderProcess: KiroRsProcess | null
  qoderState: KiroRsState
  qoderDetail?: string
  aihubProcess: KiroRsProcess | null
  aihubState: KiroRsState
  aihubDetail?: string
  watcher: NodeJS.Timeout | null
  backupTimer: NodeJS.Timeout | null
  lastSeq: number
  pendingTimer: NodeJS.Timeout | null
}

let runtime: Runtime | null = null

export function isAccountDbMode(): boolean {
  return runtime !== null
}

export function accountDbBridge(): AccountDataBridge | null {
  return runtime?.bridge ?? null
}

/**
 * 打开账号库并接管账号存储。库打不开时抛错——不会退回 electron-store 里的旧账号。
 */
export function activateAccountDb(input: {
  config: AccountDbConfig
  rawStore: RawStore
}): AccountDataBridge {
  const connection = readKiroRsConnection(input.config.kiroRs.configPath, input.config.kiroRs.port)
  const db = new AccountDb(input.config.dbPath)
  const bridge = new AccountDataBridge(db, input.rawStore, {
    onPending: () => schedulePendingSync()
  })
  runtime = {
    config: input.config,
    db,
    bridge,
    adminApiKey: connection.adminApiKey,
    port: connection.port,
    process: null,
    kiroRsState: 'stopped',
    antigravityProcess: null,
    antigravityState: 'stopped',
    qoderProcess: null,
    qoderState: 'stopped',
    aihubProcess: null,
    aihubState: 'stopped',
    watcher: null,
    backupTimer: null,
    lastSeq: db.changeSeq(),
    pendingTimer: null
  }
  setAdminManagedSource(() => (runtime ? runtime.db.listRows().map(managedEntryOf) : []))
  return bridge
}

/** kiro-rs Admin 连接信息；由 proxy 托管时仅在子进程就绪后可用 */
export function accountDbAdminTarget(): KiroRsAdminTarget | null {
  if (!runtime) return null
  if (runtime.process) return runtime.process.target()
  return {
    baseUrl: `http://${KIRO_RS_HOST}:${runtime.port}/api/admin`,
    adminApiKey: runtime.adminApiKey,
    timeoutMs: ADMIN_TIMEOUT_MS
  }
}

function schedulePendingSync(): void {
  if (!runtime || runtime.pendingTimer) return
  runtime.pendingTimer = setTimeout(() => {
    if (!runtime) return
    runtime.pendingTimer = null
    void syncAccountDbPending()
  }, 1000)
}

/** 把待导入账号交给 kiro-rs。kiro-rs 未就绪时跳过，就绪后会再调一次。 */
export async function syncAccountDbPending(): Promise<void> {
  const target = accountDbAdminTarget()
  if (!runtime || !target) return
  const result = await runtime.bridge.syncPending(target)
  if (result.imported.length > 0) {
    console.log(`[AccountDb] 已导入 ${result.imported.length} 个新账号到 kiro-rs`)
    // 立即刷新托管索引：不等变更轮询，避免刚导入的账号在这 1–2 秒里被当成"未托管"
    await reloadAdminManagedIds()
  }
  for (const failure of result.failed) {
    console.warn(`[AccountDb] 账号 ${failure.id} 暂未导入 kiro-rs：${failure.reason}`)
  }
}

/** 明文凭据投影：仅供导出 / 复制这类显式用户操作，不进普通列表（改造方案 §6.5） */
export function accountDbAccountsWithSecrets(ids?: readonly string[]): Record<string, unknown> {
  if (!runtime) return {}
  const wanted = ids && ids.length > 0 ? new Set(ids) : null
  const entries = runtime.db
    .listRows()
    .filter((row) => !wanted || wanted.has(row.accountUuid))
    .map((row) => [row.accountUuid, toAccount(row)] as const)
  return Object.fromEntries(entries)
}

/** 单个账号的库行（未启用账号库或账号未入库时返回 null） */
/** 账号库全部行（含秘密字段，只在主进程内使用） */
export function accountDbRows(): AccountDbRow[] {
  return runtime ? runtime.db.listRows() : []
}

export function accountDbRow(accountId: string): AccountDbRow | null {
  if (!runtime || !accountId) return null
  return runtime.db.listRows().find((row) => row.accountUuid === accountId) ?? null
}

export interface FreshCredentialResult {
  success: boolean
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  /** 账号库凭据版本（作为 credentialRevision 使用） */
  credentialRevision?: string
  error?: string
}

/**
 * 确保账号 token 新鲜，返回库中最新凭据。刷新只在 kiro-rs 发生（改造方案 §0.2 D3）。
 *
 * - 非账号库模式、或账号尚未入库：返回 null，调用方按原有逻辑处理
 * - `expectedCredentialVersion` 是调用方所用 token 的版本：与库中不同说明已被别处轮换，
 *   kiro-rs 直接返回新版本而不再轮换一次（401 重试就靠这个避免连环轮换）
 * - kiro-rs 不可用时返回失败，不退回本地刷新（否则又变成双边抢刷）
 */
export async function ensureFreshAccountDbCredential(input: {
  accountId: string
  expectedCredentialVersion?: number
  force?: boolean
}): Promise<FreshCredentialResult | null> {
  if (!runtime) return null
  const row = runtime.db.listRows().find((item) => item.accountUuid === input.accountId)
  if (!row) return null

  const read = (): FreshCredentialResult => {
    const latest = runtime?.db.listRows().find((item) => item.accountUuid === input.accountId)
    if (!latest) return { success: false, error: '账号已不在账号库中' }
    const token = latest.authKind === 'api_key' ? latest.kiroApiKey : latest.accessToken
    if (!token) return { success: false, error: 'kiro-rs 尚未取得可用凭据' }
    return {
      success: true,
      accessToken: token,
      refreshToken: latest.refreshToken ?? undefined,
      expiresAt: latest.expiresAtMs ?? undefined,
      credentialRevision: String(latest.credentialVersion)
    }
  }

  // API Key 不刷新，直接给当前值
  if (row.authKind === 'api_key') return read()

  const target = accountDbAdminTarget()
  if (!target) {
    return { success: false, error: 'kiro-rs 尚未就绪，无法刷新凭据' }
  }
  try {
    await ensureFresh(
      target,
      row.id,
      input.expectedCredentialVersion ?? row.credentialVersion,
      input.force ?? false
    )
  } catch (error) {
    return {
      success: false,
      error: `kiro-rs 刷新凭据失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  return read()
}

/** 拉起 kiro-rs 子进程（config.kiroRs.manage=false 时不拉起） */ export async function startManagedKiroRs(input: {
  binary: string
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void
  onStateChange?: (state: KiroRsState, detail?: string) => void
}): Promise<void> {
  if (!runtime || runtime.config.kiroRs.manage === false) return
  const current = runtime
  if (!existsSync(input.binary)) {
    current.kiroRsState = 'failed'
    current.kiroRsDetail = `找不到 kiro-rs 可执行文件：${input.binary}`
    input.onStateChange?.('failed', current.kiroRsDetail)
    throw new Error(current.kiroRsDetail)
  }
  current.process = new KiroRsProcess({
    binary: input.binary,
    configPath: current.config.kiroRs.configPath,
    dbPath: current.config.dbPath,
    host: KIRO_RS_HOST,
    port: current.port,
    adminApiKey: current.adminApiKey,
    expectedDatabaseId: current.db.databaseId(),
    onLog: input.onLog,
    onStateChange: (state, detail) => {
      current.kiroRsState = state
      current.kiroRsDetail = detail
      input.onStateChange?.(state, detail)
      if (state === 'running') void syncAccountDbPending()
    }
  })
  await current.process.start()
}

export async function stopManagedKiroRs(): Promise<void> {
  await runtime?.process?.stop()
}

export function antigravityAdminTarget(): KiroRsAdminTarget | null {
  if (!runtime) return null
  if (runtime.antigravityProcess) return runtime.antigravityProcess.target()
  if ((runtime.config.antigravityRs?.manage ?? runtime.config.kiroRs.manage) !== false) return null
  const config = runtime.config
  const connection = readKiroRsConnection(
    config.antigravityRs?.configPath ?? config.kiroRs.configPath
  )
  return {
    baseUrl: `http://${KIRO_RS_HOST}:${config.antigravityRs?.port ?? connection.antigravityPort}/api/admin`,
    adminApiKey: connection.adminApiKey,
    timeoutMs: ADMIN_TIMEOUT_MS
  }
}

export async function startManagedAntigravity(input: {
  binary: string
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void
  onStateChange?: (state: KiroRsState, detail?: string) => void
}): Promise<void> {
  if (!runtime) return
  const current = runtime
  const config = current.config
  if ((config.antigravityRs?.manage ?? config.kiroRs.manage) === false) return
  const setState = (state: KiroRsState, detail?: string): void => {
    current.antigravityState = state
    current.antigravityDetail = detail
    input.onStateChange?.(state, detail)
  }
  try {
    if (!existsSync(input.binary))
      throw new Error(`找不到 antigravity-rs 可执行文件：${input.binary}`)
    const configPath = config.antigravityRs?.configPath ?? config.kiroRs.configPath
    const connection = readKiroRsConnection(configPath)
    current.antigravityProcess = new KiroRsProcess({
      service: 'antigravity-rs',
      binary: input.binary,
      configPath,
      dbPath: config.antigravityRs?.dbPath ?? join(dirname(config.dbPath), 'antigravity.sqlite3'),
      host: KIRO_RS_HOST,
      port: config.antigravityRs?.port ?? connection.antigravityPort,
      adminApiKey: connection.adminApiKey,
      onLog: input.onLog,
      onStateChange: setState
    })
    await current.antigravityProcess.start()
  } catch (error) {
    if (!current.antigravityProcess)
      setState('failed', error instanceof Error ? error.message : String(error))
    throw error
  }
}

export async function stopManagedAntigravity(): Promise<void> {
  await runtime?.antigravityProcess?.stop()
}

function qoderManaged(config: AccountDbConfig): boolean {
  return (config.qoderRs?.manage ?? config.kiroRs.manage) !== false
}

export function qoderAdminTarget(): KiroRsAdminTarget | null {
  if (!runtime) return null
  if (runtime.qoderProcess) return runtime.qoderProcess.target()
  if (qoderManaged(runtime.config)) return null
  const config = runtime.config
  const connection = readKiroRsConnection(config.qoderRs?.configPath ?? config.kiroRs.configPath)
  return {
    baseUrl: `http://${KIRO_RS_HOST}:${config.qoderRs?.port ?? connection.qoderPort}/api/admin`,
    adminApiKey: connection.adminApiKey,
    timeoutMs: ADMIN_TIMEOUT_MS
  }
}

export async function startManagedQoder(input: {
  binary: string
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void
  onStateChange?: (state: KiroRsState, detail?: string) => void
}): Promise<void> {
  if (!runtime) return
  const current = runtime
  const config = current.config
  if (!qoderManaged(config)) return
  const setState = (state: KiroRsState, detail?: string): void => {
    current.qoderState = state
    current.qoderDetail = detail
    input.onStateChange?.(state, detail)
  }
  try {
    if (!existsSync(input.binary)) throw new Error(`找不到 qoder-rs 可执行文件：${input.binary}`)
    const configPath = config.qoderRs?.configPath ?? config.kiroRs.configPath
    const connection = readKiroRsConnection(configPath)
    current.qoderProcess = new KiroRsProcess({
      service: 'qoder-rs',
      binary: input.binary,
      configPath,
      dbPath: config.qoderRs?.dbPath ?? join(dirname(config.dbPath), 'qoder.sqlite3'),
      host: KIRO_RS_HOST,
      port: config.qoderRs?.port ?? connection.qoderPort,
      adminApiKey: connection.adminApiKey,
      onLog: input.onLog,
      onStateChange: setState
    })
    await current.qoderProcess.start()
  } catch (error) {
    if (!current.qoderProcess)
      setState('failed', error instanceof Error ? error.message : String(error))
    throw error
  }
}

export async function stopManagedQoder(): Promise<void> {
  await runtime?.qoderProcess?.stop()
}

function aihubManaged(config: AccountDbConfig): boolean {
  return (config.aihubRs?.manage ?? config.kiroRs.manage) !== false
}

export function aihubAdminTarget(): KiroRsAdminTarget | null {
  if (!runtime) return null
  if (runtime.aihubProcess) return runtime.aihubProcess.target()
  if (aihubManaged(runtime.config)) return null
  const config = runtime.config
  const connection = readKiroRsConnection(config.aihubRs?.configPath ?? config.kiroRs.configPath)
  return {
    baseUrl: `http://${KIRO_RS_HOST}:${config.aihubRs?.port ?? connection.aihubPort}/api/admin`,
    adminApiKey: connection.adminApiKey,
    timeoutMs: ADMIN_TIMEOUT_MS
  }
}

export async function startManagedAihub(input: {
  binary: string
  onLog?: (line: string, stream: 'stdout' | 'stderr') => void
  onStateChange?: (state: KiroRsState, detail?: string) => void
}): Promise<void> {
  if (!runtime) return
  const current = runtime
  const config = current.config
  if (!aihubManaged(config)) return
  const setState = (state: KiroRsState, detail?: string): void => {
    current.aihubState = state
    current.aihubDetail = detail
    input.onStateChange?.(state, detail)
  }
  try {
    if (!existsSync(input.binary)) throw new Error(`找不到 aihub-rs 可执行文件：${input.binary}`)
    const configPath = config.aihubRs?.configPath ?? config.kiroRs.configPath
    const connection = readKiroRsConnection(configPath)
    current.aihubProcess = new KiroRsProcess({
      service: 'aihub-rs',
      binary: input.binary,
      configPath,
      dbPath: config.aihubRs?.dbPath ?? join(dirname(config.dbPath), 'aihub.sqlite3'),
      host: KIRO_RS_HOST,
      port: config.aihubRs?.port ?? connection.aihubPort,
      adminApiKey: connection.adminApiKey,
      onLog: input.onLog,
      onStateChange: setState
    })
    await current.aihubProcess.start()
  } catch (error) {
    if (!current.aihubProcess)
      setState('failed', error instanceof Error ? error.message : String(error))
    throw error
  }
}

export async function stopManagedAihub(): Promise<void> {
  await runtime?.aihubProcess?.stop()
}

/** 轮询跨端变化；有变化时刷新托管索引并通知调用方（推给渲染进程） */
export function startAccountDbWatcher(onChange: () => void): void {
  if (!runtime || runtime.watcher) return
  const current = runtime
  current.watcher = setInterval(() => {
    try {
      const seq = current.db.changeSeq()
      if (seq === current.lastSeq) return
      current.lastSeq = seq
      void reloadAdminManagedIds()
      onChange()
    } catch (error) {
      console.warn('[AccountDb] 读取变更失败：', error instanceof Error ? error.message : error)
    }
  }, CHANGE_POLL_MS)
}

export function stopAccountDbWatcher(): void {
  if (runtime?.watcher) {
    clearInterval(runtime.watcher)
    runtime.watcher = null
  }
  if (runtime?.backupTimer) {
    clearInterval(runtime.backupTimer)
    runtime.backupTimer = null
  }
}

/** 立即备份一次并按天定时备份（验收 A27） */
export function startAccountDbBackups(): void {
  if (!runtime || runtime.backupTimer) return
  const current = runtime
  const run = (): void => {
    void backupAccountDb(current.db)
      .then((result) =>
        console.log(
          `[AccountDb] 已备份账号库：${result.file}` +
            (result.trashed.length > 0
              ? `（过期备份 ${result.trashed.length} 份已移入废纸篓）`
              : '')
        )
      )
      .catch((error) =>
        console.warn('[AccountDb] 备份账号库失败：', error instanceof Error ? error.message : error)
      )
  }
  run()
  current.backupTimer = setInterval(run, BACKUP_INTERVAL_MS)
}

/**
 * 备份内容：账号库模式下库里的账号不进 electron-store 备份（它们的权威在库里，
 * 旧快照恢复回来会被当成待导入账号、带着已轮换作废的 token 重新导入）。
 */
export function accountDbBackupPayload(data: unknown): unknown {
  if (!runtime || !data || typeof data !== 'object') return data
  const pending = new Set(runtime.bridge.pendingIds())
  const record = data as { accounts?: Record<string, unknown> }
  return {
    ...record,
    accounts: Object.fromEntries(
      Object.entries(record.accounts ?? {}).filter(([id]) => pending.has(id))
    )
  }
}

export interface AccountDbStatus {
  enabled: boolean
  dbPath?: string
  databaseId?: string
  kiroRsState?: KiroRsState
  kiroRsDetail?: string
  antigravityState?: KiroRsState
  antigravityDetail?: string
  qoderState?: KiroRsState
  qoderDetail?: string
  aihubState?: KiroRsState
  aihubDetail?: string
  pending?: number
}

export function accountDbStatus(): AccountDbStatus {
  if (!runtime) return { enabled: false }
  return {
    enabled: true,
    dbPath: runtime.config.dbPath,
    databaseId: runtime.db.databaseId(),
    kiroRsState: runtime.config.kiroRs.manage === false ? 'running' : runtime.kiroRsState,
    kiroRsDetail: runtime.kiroRsDetail,
    antigravityState:
      (runtime.config.antigravityRs?.manage ?? runtime.config.kiroRs.manage) === false
        ? 'running'
        : runtime.antigravityState,
    antigravityDetail: runtime.antigravityDetail,
    qoderState: qoderManaged(runtime.config) ? runtime.qoderState : 'running',
    qoderDetail: runtime.qoderDetail,
    aihubState: aihubManaged(runtime.config) ? runtime.aihubState : 'running',
    aihubDetail: runtime.aihubDetail,
    pending: runtime.bridge.pendingIds().length
  }
}

/** 数据目录权限：库、WAL 与备份都含凭据 */
export function ensureAccountDbDir(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
}
