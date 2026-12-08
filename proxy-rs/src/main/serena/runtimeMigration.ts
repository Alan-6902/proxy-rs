import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { SERENA_REGISTRY_BYTES } from '../../shared/serena'
import {
  NATIVE_RUNTIME_SPECS,
  NATIVE_SERENA_VERSION_2_0,
  NATIVE_SERENA_VERSION_2_1,
  NativeServices,
  nativeService,
  verifyRuntimeFiles,
  type DesiredState,
  type NativeEntry,
  type NativeRuntimePaths,
  type NativeSerenaVersion,
  type NativeService
} from './nativeServices'
import { servicePlist } from './nativeRegistration'
import {
  describeNativeLock,
  ensurePrivateRuntimeMigrationsDir,
  inspectNativeLock,
  inspectPrivateRuntimeMigrationsDir,
  reclaimStaleNativeLock,
  withNativeLock,
  type LockInspection,
  type LockOwnerView,
  type NativeLockStatusReport
} from './operationLock'
import {
  SerenaError,
  SerenaInspector,
  parseProcesses,
  readBounded,
  within,
  type SerenaProcess
} from './runtimeInspector'
import {
  RUNTIME_MIGRATIONS_DIRECTORY,
  RUNTIME_MIGRATION_PENDING_FILE,
  RUNTIME_MIGRATION_RECORD_FILE,
  RUNTIME_MIGRATION_SCHEMA_VERSION,
  SerenaServiceStore,
  assertNoRuntimeMigrationPending,
  checkRuntimeMigrationPending,
  isSupportedNativeSerenaVersion,
  isValidMigrationTransition,
  parseRegistryText,
  type RuntimeMigrationDirection,
  type RuntimeMigrationPending,
  type RuntimeMigrationPendingStage,
  type StoredService
} from './serviceStore'

/** 两个锁定发布（serena-agent 2.0.0 / 2.1.0）dist-info 中受管 `serena` 控制台入口的精确值。 */
const SERENA_CONSOLE_ENTRY_POINT = 'serena.cli:top_level'
/**
 * 只读发行版核对：由受验证的 venv 解释器以 `-I -S -B` 运行，只用标准库读取显式 site-packages 中
 * serena-agent 的元数据、控制台入口与 RECORD，并逐个比对 RECORD 中带 sha256 的文件；不导入 Serena、
 * 不执行 .pth、不写字节码。argv：site-packages、运行时目录、受管 bin/serena。只上报事实，由调用方判定。
 */
const DISTRIBUTION_PROBE_SCRIPT = `import base64, hashlib, importlib.metadata as m, json, os, sys
site, runtime, script = sys.argv[1:4]
found = list(m.distributions(name="serena-agent", path=[site]))
out = {"distributions": len(found)}
if len(found) == 1:
    d = found[0]
    hashed = problems = 0
    script_ok = False
    for f in d.files or ():
        if not f.hash or f.hash.mode != "sha256":
            continue
        hashed += 1
        path = os.path.normpath(str(f.locate()))
        if not path.startswith(runtime + os.sep):
            problems += 1
            continue
        try:
            with open(path, "rb") as stream:
                digest = base64.urlsafe_b64encode(hashlib.sha256(stream.read()).digest()).rstrip(b"=").decode()
        except OSError:
            problems += 1
            continue
        if digest != f.hash.value:
            problems += 1
        elif path == script:
            script_ok = True
    out.update(name=d.metadata["Name"], version=d.version, consoleScripts=[[e.name, e.value] for e in d.entry_points if e.group == "console_scripts"], recordHashed=hashed, recordProblems=problems, scriptRecorded=script_ok)
print(json.dumps(out))`
const MAX_MIGRATION_RECORD_BYTES = SERENA_REGISTRY_BYTES * 8
const TRUSTED_MACOS_PYTHON_FRAMEWORK_ROOT = '/Library/Frameworks/Python.framework'
/** 仅在官方 macOS Python.framework 路径下允许 root:wheel(0) / root:admin(80) 的 0775 布局。 */
const TRUSTED_FRAMEWORK_SYSTEM_GIDS = new Set([0, 80])

export interface RuntimeFileMeta {
  isFile(): boolean
  isDirectory(): boolean
  isSymbolicLink(): boolean
  mode: number
  uid: number
  gid: number
}

export interface RuntimeFsObserver {
  lstat(path: string): Promise<RuntimeFileMeta>
  stat(path: string): Promise<RuntimeFileMeta>
  realpath(path: string): Promise<string>
}

const DEFAULT_RUNTIME_FS: RuntimeFsObserver = {
  lstat: (path) => lstat(path),
  stat: (path) => stat(path),
  realpath: (path) => realpath(path)
}

export type RuntimePythonTrust = 'standard-private' | 'trusted-macos-framework'

export interface RuntimeVerification {
  version: NativeSerenaVersion
  runtimeDir: string
  executable: string
  python: string
  realPython: string
  pythonTrust: RuntimePythonTrust
  certificateFile: string
  reportedVersion: string
}

export interface RuntimeMigrationServiceBackup {
  id: string
  root: string
  port: number
  label: string
  plistPath: string
  beforePlist: string
  beforePlistHash: string
  afterPlist: string
  afterPlistHash: string
  projectConfigHash: string
  serenaConfigHash: string
  wasRunning: boolean
  pid: number | null
  processStart: string | null
  previousDesiredState: DesiredState | null
  previousDesiredStateRaw: string | null
  previousDesiredStateHash: string | null
  stoppedOld: boolean
  publishedNewPlist: boolean
  restartedNew: boolean
}

export type RuntimeMigrationStatus =
  | 'prepared'
  | 'stopping'
  | 'publishing'
  | 'restoring'
  | 'completed'
  | 'failed'
  | 'rolled_back'

export interface RuntimeMigrationRecord {
  schemaVersion: typeof RUNTIME_MIGRATION_SCHEMA_VERSION
  migrationId: string
  direction: RuntimeMigrationDirection
  sourceMigrationId?: string
  fromVersion: NativeSerenaVersion
  toVersion: NativeSerenaVersion
  planHash: string
  startedAt: string
  completedAt?: string
  status: RuntimeMigrationStatus
  failureCode?: string
  failureDetail?: string
  registryPath: string
  beforeRegistry: string
  beforeRegistryHash: string
  afterRegistry: string
  afterRegistryHash: string
  services: RuntimeMigrationServiceBackup[]
}

export interface RuntimeMigrationServiceSummary {
  id: string
  root: string
  port: number
  label: string
  wasRunning: boolean
  previousDesiredState: DesiredState | null
  willRestart: boolean
  plistChanged: boolean
  beforePlistHash: string
  afterPlistHash: string
}

export interface RuntimeMigrationPreview {
  direction: 'upgrade'
  fromVersion: NativeSerenaVersion
  toVersion: NativeSerenaVersion
  planHash: string
  lockPresent: boolean
  lock: LockInspection
  beforeRegistryHash: string
  afterRegistryHash: string
  runtime: RuntimeVerification
  preservedOldRuntime: RuntimeVerification
  services: RuntimeMigrationServiceSummary[]
}

export interface RuntimeMigrationApplyResult {
  state: 'migrated'
  migrationId: string
  fromVersion: NativeSerenaVersion
  toVersion: NativeSerenaVersion
  planHash: string
  started: string[]
  skippedStopped: string[]
}

export interface RuntimeRollbackServiceSummary {
  id: string
  root: string
  port: number
  label: string
  loadedNow: boolean
  willStop: boolean
  willRestorePlist: boolean
  willStart: boolean
  desiredState: DesiredState | null
}

export interface RuntimeRollbackPreview {
  mode: 'pending-recovery' | 'completed-rollback'
  pendingDirection: RuntimeMigrationDirection | null
  migrationId: string
  fromVersion: NativeSerenaVersion
  toVersion: NativeSerenaVersion
  planHash: string
  lockPresent: boolean
  lock: LockInspection
  willRestoreRegistry: boolean
  omittedRemovedRoots: string[]
  runtime: RuntimeVerification
  services: RuntimeRollbackServiceSummary[]
}

export interface RuntimeRollbackResult {
  state: 'rolled-back'
  mode: 'pending-recovery' | 'completed-rollback'
  migrationId: string
  sourceMigrationId: string
  fromVersion: NativeSerenaVersion
  toVersion: NativeSerenaVersion
  planHash: string
  omittedRemovedRoots: string[]
  started: string[]
  skippedStopped: string[]
}

interface InternalUpgradePlan {
  preview: RuntimeMigrationPreview
  registryPath: string
  beforeRegistry: string
  afterRegistry: string
  services: RuntimeMigrationServiceBackup[]
  oldServices: NativeService[]
  newServices: NativeService[]
  newStoredServices: StoredService[]
  processes: Map<number, SerenaProcess>
}

interface InternalRollbackServicePlan {
  backup: RuntimeMigrationServiceBackup
  currentLoaded: boolean
  currentPid: number | null
  currentPlistHash: string
  targetPlist: string
  targetPlistHash: string
  willRestorePlist: boolean
  willStart: boolean
  desiredState: DesiredState | null
  targetService: NativeService
  stopService: NativeService
}

interface InternalRollbackPlan {
  preview: RuntimeRollbackPreview
  record: RuntimeMigrationRecord
  recordPath: string
  recordDir: string
  pending: RuntimeMigrationPending | null
  registryPath: string
  currentRegistryRaw: string
  currentRegistryHash: string
  targetRegistry: string
  targetRegistryHash: string
  willRestoreRegistry: boolean
  restoredStoredServices: StoredService[]
  omittedRemovedRoots: string[]
  services: InternalRollbackServicePlan[]
  processes: Map<number, SerenaProcess>
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')
const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPrivateOwned(mode: number, uid: number): boolean {
  return (mode & 0o077) === 0 && (!process.getuid || uid === process.getuid())
}

async function replacePrivateFile(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.serena-${randomUUID()}`)
  await writeFile(temporary, text, { mode: 0o600, flag: 'wx' })
  await rename(temporary, path)
}

async function readFileStrict(
  path: string,
  boundary: string,
  maxBytes = SERENA_REGISTRY_BYTES
): Promise<string> {
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(path)
  } catch {
    throw new SerenaError('nativeConfigInvalid')
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new SerenaError('nativeConfigInvalid')
  return readBounded(path, boundary, maxBytes)
}

function isTrustedFrameworkPythonPath(realPython: string, pythonVersion: string): boolean {
  const versionBase = `${TRUSTED_MACOS_PYTHON_FRAMEWORK_ROOT}/Versions/${pythonVersion}`
  const allowed = new Set([
    `${versionBase}/bin/python${pythonVersion}`,
    `${versionBase}/bin/python3`,
    `${versionBase}/Resources/Python.app/Contents/MacOS/Python`
  ])
  return allowed.has(realPython)
}

async function verifyTrustedFrameworkAncestors(
  realPython: string,
  fsObserver: RuntimeFsObserver
): Promise<boolean> {
  const parent = dirname(realPython)
  const rel = relative(TRUSTED_MACOS_PYTHON_FRAMEWORK_ROOT, parent)
  if (!rel || rel.startsWith('..')) return false
  const segments = rel.split(sep).filter(Boolean)
  let current = TRUSTED_MACOS_PYTHON_FRAMEWORK_ROOT
  const toCheck = [current]
  for (const part of segments) {
    current = join(current, part)
    toCheck.push(current)
  }
  // python.org 安装器会把 Python.framework、Versions 交给安装用户；当前有效 UID 本就在信任边界内。
  const effectiveUid = process.geteuid?.() ?? process.getuid?.()
  for (const dir of toCheck) {
    const info = await fsObserver.lstat(dir).catch(() => null)
    if (
      !info ||
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      (info.uid !== 0 && info.uid !== effectiveUid) ||
      !TRUSTED_FRAMEWORK_SYSTEM_GIDS.has(info.gid) ||
      (info.mode & 0o002) !== 0
    )
      return false
  }
  return true
}

/**
 * 核验运行时 venv 内的 bin/python 真实目标路径、归属与可写边界：
 * - 一律禁止 world-writable（0o002）；
 * - 常规路径严格禁止 group/other-writable（0o022），且属主须为当前用户或 root；
 * - 仅对官方 macOS Python.framework 精确路径且 root:(wheel|admin) 拥有、祖先目录链无软链且不越权时，
 *   允许 macOS 安装包标准的 0775 权限，绝不放开任意组可写解释器；
 * - 祖先目录（Python.framework 至解释器所在目录）须为实际目录、属 root 或当前有效 UID、
 *   组为 wheel/admin 且不可被 other 写。
 */
export async function verifyRuntimePythonInterpreter(
  paths: NativeRuntimePaths,
  version: NativeSerenaVersion,
  fsObserver: RuntimeFsObserver = DEFAULT_RUNTIME_FS
): Promise<{ realPython: string; pythonTrust: RuntimePythonTrust }> {
  const binDir = dirname(paths.python)
  const binInfo = await fsObserver.lstat(binDir).catch(() => null)
  if (
    !binInfo ||
    binInfo.isSymbolicLink() ||
    !binInfo.isDirectory() ||
    (binInfo.mode & 0o022) !== 0 ||
    (process.getuid && binInfo.uid !== process.getuid())
  )
    throw new SerenaError('nativeConfigInvalid')
  const realBinDir = await fsObserver.realpath(binDir).catch(() => null)
  if (!realBinDir || !within(paths.runtimeDir, realBinDir))
    throw new SerenaError('nativeConfigInvalid')

  const linkInfo = await fsObserver.lstat(paths.python).catch(() => null)
  if (!linkInfo || (!linkInfo.isSymbolicLink() && !linkInfo.isFile()))
    throw new SerenaError('nativeConfigInvalid')

  const realPython = await fsObserver.realpath(paths.python).catch(() => null)
  if (!realPython) throw new SerenaError('nativeConfigInvalid')

  // 若 bin/python 非符号链接，必须留在 runtimeDir 内且私有不可组写。
  if (!linkInfo.isSymbolicLink()) {
    if (
      !within(paths.runtimeDir, realPython) ||
      (linkInfo.mode & 0o022) !== 0 ||
      (process.getuid && linkInfo.uid !== process.getuid())
    )
      throw new SerenaError('nativeConfigInvalid')
    return { realPython, pythonTrust: 'standard-private' }
  }

  const target = await fsObserver.stat(paths.python).catch(() => null)
  if (!target || !target.isFile()) throw new SerenaError('nativeConfigInvalid')
  // 任何 world-writable 解释器一律拒绝。
  if ((target.mode & 0o002) !== 0) throw new SerenaError('nativeConfigInvalid')

  const pythonVersion = NATIVE_RUNTIME_SPECS[version].pythonVersion
  if (isTrustedFrameworkPythonPath(realPython, pythonVersion)) {
    if (
      target.uid === 0 &&
      TRUSTED_FRAMEWORK_SYSTEM_GIDS.has(target.gid) &&
      (await verifyTrustedFrameworkAncestors(realPython, fsObserver))
    ) {
      return {
        realPython,
        pythonTrust: (target.mode & 0o020) !== 0 ? 'trusted-macos-framework' : 'standard-private'
      }
    }
    throw new SerenaError('nativeConfigInvalid')
  }

  // 非受信任官方框架路径：严禁组写或他写，属主须为当前用户或 root，父目录不得 world-writable。
  if ((target.mode & 0o022) !== 0) throw new SerenaError('nativeConfigInvalid')
  if (process.getuid && target.uid !== process.getuid() && target.uid !== 0)
    throw new SerenaError('nativeConfigInvalid')
  const parentInfo = await fsObserver.stat(dirname(realPython)).catch(() => null)
  if (!parentInfo || !parentInfo.isDirectory() || (parentInfo.mode & 0o002) !== 0)
    throw new SerenaError('nativeConfigInvalid')
  return { realPython, pythonTrust: 'standard-private' }
}

function validateRecordShape(raw: string, home: string): RuntimeMigrationRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SerenaError('nativeRegistryInvalid')
  }
  if (!isPlainObject(parsed)) throw new SerenaError('nativeRegistryInvalid')
  const record = parsed as unknown as RuntimeMigrationRecord
  if (
    record.schemaVersion !== RUNTIME_MIGRATION_SCHEMA_VERSION ||
    typeof record.migrationId !== 'string' ||
    !/^[a-zA-Z0-9-]{1,128}$/.test(record.migrationId) ||
    (record.direction !== 'upgrade' && record.direction !== 'rollback') ||
    (record.sourceMigrationId !== undefined &&
      (typeof record.sourceMigrationId !== 'string' ||
        !/^[a-zA-Z0-9-]{1,128}$/.test(record.sourceMigrationId))) ||
    !isSupportedNativeSerenaVersion(record.fromVersion) ||
    !isSupportedNativeSerenaVersion(record.toVersion) ||
    !isValidMigrationTransition(record.direction, record.fromVersion, record.toVersion) ||
    typeof record.planHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.planHash) ||
    typeof record.startedAt !== 'string' ||
    typeof record.registryPath !== 'string' ||
    typeof record.beforeRegistry !== 'string' ||
    typeof record.beforeRegistryHash !== 'string' ||
    typeof record.afterRegistry !== 'string' ||
    typeof record.afterRegistryHash !== 'string' ||
    !Array.isArray(record.services) ||
    record.services.length === 0
  )
    throw new SerenaError('nativeRegistryInvalid')
  const base = join(home, '.local/share/serena-native')
  if (record.registryPath !== join(base, 'registry.json'))
    throw new SerenaError('nativeRegistryInvalid')
  if (
    hash(record.beforeRegistry) !== record.beforeRegistryHash ||
    hash(record.afterRegistry) !== record.afterRegistryHash
  )
    throw new SerenaError('nativeRegistryInvalid')
  const beforeParsed = parseRegistryText(home, record.beforeRegistry, record.fromVersion)
  const afterParsed = parseRegistryText(home, record.afterRegistry, record.toVersion)
  if (
    beforeParsed.services.length !== record.services.length ||
    afterParsed.services.length !== record.services.length
  )
    throw new SerenaError('nativeRegistryInvalid')

  const seenIds = new Set<string>()
  for (let i = 0; i < record.services.length; i++) {
    const item = record.services[i]
    const beforeItem = beforeParsed.services[i]
    const afterItem = afterParsed.services[i]
    if (
      !isPlainObject(item) ||
      typeof item.id !== 'string' ||
      seenIds.has(item.id) ||
      item.root !== beforeItem.root ||
      item.root !== afterItem.root ||
      item.port !== beforeItem.port ||
      item.port !== afterItem.port ||
      typeof item.label !== 'string' ||
      typeof item.plistPath !== 'string' ||
      typeof item.beforePlist !== 'string' ||
      typeof item.beforePlistHash !== 'string' ||
      typeof item.afterPlist !== 'string' ||
      typeof item.afterPlistHash !== 'string' ||
      typeof item.projectConfigHash !== 'string' ||
      typeof item.serenaConfigHash !== 'string' ||
      typeof item.wasRunning !== 'boolean'
    )
      throw new SerenaError('nativeRegistryInvalid')
    const expectedOld = nativeService(home, item.root, item.port, record.fromVersion)
    if (
      item.id !== expectedOld.id ||
      item.label !== expectedOld.label ||
      item.plistPath !== expectedOld.plist ||
      hash(item.beforePlist) !== item.beforePlistHash ||
      hash(item.afterPlist) !== item.afterPlistHash
    )
      throw new SerenaError('nativeRegistryInvalid')
    seenIds.add(item.id)
  }
  return record
}

/**
 * 原生 Serena 2.0.0 ↔ 2.1.0 专门迁移与可恢复回退管理器。
 * 使用独有 0700 runtime-migrations/、共享非重入 registration.lock 与持久挂起标记，绝不修改旧运行时或历史 migrations/。
 */
export class RuntimeMigration {
  constructor(
    readonly inspector: SerenaInspector,
    readonly native: NativeServices = new NativeServices(inspector),
    private readonly fsObserver: RuntimeFsObserver = DEFAULT_RUNTIME_FS
  ) {}

  private baseDir(): string {
    return join(this.inspector.home, '.local/share/serena-native')
  }

  /** 只读核验全局锁状态（absent / active / stale / unverified）。 */
  async inspectLock(): Promise<LockInspection> {
    return inspectNativeLock(this.inspector)
  }

  /** lock-status 诊断：不跑迁移预检、不读写登记/运行时/启动状态，仅已证实失效时给出 lockHash。 */
  async lockStatus(): Promise<NativeLockStatusReport> {
    return describeNativeLock(this.inspector)
  }

  /** 显式、指纹绑定的失效锁归档回收；绝不自动抢锁或删除身份不明的锁。 */
  async reclaimStaleLock(
    expectedLockHash: string
  ): Promise<{ archivedTo: string; owner: LockOwnerView }> {
    return reclaimStaleNativeLock(this.inspector, expectedLockHash)
  }

  /**
   * 只读验证候选/回退运行时：文件边界、解释器信任边界、精确包版本、受管 `serena` 控制台入口与
   * RECORD 完整性。不执行 `serena` 控制台脚本（`start-mcp-server --help` 会导入 Serena，写字节码并创建
   * SERENA_HOME/memories/global）；八项受管启动参数在锁定发布包的隔离准备环节核验。
   */
  async verifyCandidateRuntime(version: NativeSerenaVersion): Promise<RuntimeVerification> {
    if (!isSupportedNativeSerenaVersion(version)) throw new SerenaError('invalidRequest')
    const paths = await verifyRuntimeFiles(this.inspector.home, version)
    const { realPython, pythonTrust } = await verifyRuntimePythonInterpreter(
      paths,
      version,
      this.fsObserver
    )

    const sitePackages = join(
      paths.runtimeDir,
      'lib',
      `python${NATIVE_RUNTIME_SPECS[version].pythonVersion}`,
      'site-packages'
    )
    const siteInfo = await this.fsObserver.lstat(sitePackages).catch(() => null)
    const realSite = await this.fsObserver.realpath(sitePackages).catch(() => null)
    if (
      !siteInfo ||
      siteInfo.isSymbolicLink() ||
      !siteInfo.isDirectory() ||
      !realSite ||
      !within(paths.runtimeDir, realSite)
    )
      throw new SerenaError('nativeConfigInvalid')

    const probe = await this.inspector.run(paths.python, [
      '-I',
      '-S',
      '-B',
      '-c',
      DISTRIBUTION_PROBE_SCRIPT,
      sitePackages,
      paths.runtimeDir,
      paths.executable
    ])
    if (probe.timedOut) throw new SerenaError('commandUncertain')
    if (probe.code !== 0) throw new SerenaError('nativeConfigInvalid')
    let facts: unknown
    try {
      facts = JSON.parse(probe.stdout)
    } catch {
      throw new SerenaError('nativeConfigInvalid')
    }
    if (!isPlainObject(facts)) throw new SerenaError('nativeConfigInvalid')
    const consoleScripts = Array.isArray(facts.consoleScripts) ? facts.consoleScripts : null
    const serenaEntries = (consoleScripts ?? []).filter(
      (item) => Array.isArray(item) && item[0] === 'serena'
    )
    if (
      facts.distributions !== 1 ||
      typeof facts.name !== 'string' ||
      facts.name.toLowerCase().replace(/[-_.]+/g, '-') !== 'serena-agent' ||
      facts.version !== version ||
      consoleScripts === null ||
      serenaEntries.length !== 1 ||
      serenaEntries[0].length !== 2 ||
      serenaEntries[0][1] !== SERENA_CONSOLE_ENTRY_POINT ||
      !Number.isSafeInteger(facts.recordHashed) ||
      (facts.recordHashed as number) < 1 ||
      facts.recordProblems !== 0 ||
      facts.scriptRecorded !== true
    )
      throw new SerenaError('nativeConfigInvalid')

    return {
      version,
      runtimeDir: paths.runtimeDir,
      executable: paths.executable,
      python: paths.python,
      realPython,
      pythonTrust,
      certificateFile: paths.certificateFile,
      // 上方已证 facts.version === version（精确版本）。
      reportedVersion: version
    }
  }

  /** 只读升级预检：绝不写盘、不建 SQLite、不抢锁、不启停任何服务；同时验证旧版 2.0.0 具备回退条件。 */
  async preview(
    toVersion: NativeSerenaVersion = NATIVE_SERENA_VERSION_2_1
  ): Promise<RuntimeMigrationPreview> {
    return (await this.buildUpgradePlan(toVersion)).preview
  }

  /** 受确认切换：加锁、复核计划指纹防漂移、停旧版、发布同版 plist/JSON/SQLite、按原实际态选择性启动。 */
  async apply(options: {
    toVersion?: NativeSerenaVersion
    planHash: string
    startRunning?: boolean
  }): Promise<RuntimeMigrationApplyResult> {
    if (this.inspector.platform !== 'darwin') throw new SerenaError('unsupported')
    const toVersion = options.toVersion ?? NATIVE_SERENA_VERSION_2_1
    if (
      toVersion !== NATIVE_SERENA_VERSION_2_1 ||
      typeof options.planHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(options.planHash)
    )
      throw new SerenaError('invalidRequest')

    return withNativeLock(this.inspector, 'runtime-migration', async (context) => {
      await assertNoRuntimeMigrationPending(this.inspector.home)
      const plan = await this.buildUpgradePlan(toVersion)
      if (plan.preview.planHash !== options.planHash) throw new SerenaError('stateChanged')

      const migrationId = randomUUID()
      const base = this.baseDir()
      const migrationsRoot = await ensurePrivateRuntimeMigrationsDir(this.inspector.home)
      const migrationDir = join(migrationsRoot, migrationId)
      await mkdir(migrationDir, { mode: 0o700 })
      await chmod(migrationDir, 0o700)
      context.releaseDir = migrationDir

      const startedAt = new Date().toISOString()
      const recordPath = join(migrationDir, RUNTIME_MIGRATION_RECORD_FILE)
      const pendingPath = join(base, RUNTIME_MIGRATION_PENDING_FILE)
      const record: RuntimeMigrationRecord = {
        schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
        migrationId,
        direction: 'upgrade',
        fromVersion: plan.preview.fromVersion,
        toVersion: plan.preview.toVersion,
        planHash: plan.preview.planHash,
        startedAt,
        status: 'prepared',
        registryPath: plan.registryPath,
        beforeRegistry: plan.beforeRegistry,
        beforeRegistryHash: plan.preview.beforeRegistryHash,
        afterRegistry: plan.afterRegistry,
        afterRegistryHash: plan.preview.afterRegistryHash,
        services: plan.services.map((item) => ({ ...item }))
      }
      const saveRecord = async (): Promise<void> => {
        await replacePrivateFile(recordPath, json(record))
      }
      const savePending = async (stage: RuntimeMigrationPendingStage): Promise<void> => {
        const payload: RuntimeMigrationPending = {
          schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
          migrationId,
          direction: 'upgrade',
          fromVersion: record.fromVersion,
          toVersion: record.toVersion,
          stage,
          planHash: record.planHash,
          startedAt
        }
        await replacePrivateFile(pendingPath, json(payload))
      }

      await saveRecord()
      await savePending('stopping')

      const started: string[] = []
      const skippedStopped: string[] = []
      try {
        // 阶段 A：按旧版身份停止所有原已启项，验证后代和端口释放。
        record.status = 'stopping'
        await saveRecord()
        for (let i = 0; i < record.services.length; i++) {
          const item = record.services[i]
          if (!item.wasRunning) continue
          await this.native.stopManagedJob(plan.oldServices[i], item.pid, plan.processes, {
            verifyPortReleased: true
          })
          item.stoppedOld = true
          await saveRecord()
        }

        // 阶段 B：发布同版 plist、registry.json 并同步 SQLite 镜像。
        record.status = 'publishing'
        await savePending('publishing')
        await saveRecord()
        for (let i = 0; i < record.services.length; i++) {
          const item = record.services[i]
          const service = plan.newServices[i]
          const currentPlist = await readFileStrict(item.plistPath, service.directory)
          if (hash(currentPlist) !== item.beforePlistHash) throw new SerenaError('stateChanged')
          if (!within(service.directory, await realpath(dirname(item.plistPath))))
            throw new SerenaError('unsafePath')
          await replacePrivateFile(item.plistPath, item.afterPlist)
          item.publishedNewPlist = true
          await saveRecord()
        }
        const currentRegistry = await readFileStrict(record.registryPath, base)
        if (hash(currentRegistry) !== record.beforeRegistryHash)
          throw new SerenaError('stateChanged')
        if (Buffer.byteLength(record.afterRegistry) > SERENA_REGISTRY_BYTES)
          throw new SerenaError('nativeRegistryInvalid')
        await replacePrivateFile(record.registryPath, record.afterRegistry)
        await new SerenaServiceStore(this.inspector.home).syncMirror(
          record.afterRegistry,
          plan.newStoredServices
        )

        // 阶段 C：默认仅恢复原已启项，原停用项绝不启动；不改动各服务原有 desired-state.json。
        record.status = 'restoring'
        await savePending('restoring')
        await saveRecord()
        const shouldStartRunning = options.startRunning !== false
        for (let i = 0; i < record.services.length; i++) {
          const item = record.services[i]
          if (!item.wasRunning || !shouldStartRunning) {
            skippedStopped.push(item.root)
            continue
          }
          await this.native.startManagedJob(plan.newServices[i])
          item.restartedNew = true
          started.push(item.root)
          await saveRecord()
        }

        // 阶段 D：提交完成并归档挂起标记。
        record.status = 'completed'
        record.completedAt = new Date().toISOString()
        await saveRecord()
        await rename(pendingPath, join(migrationDir, 'migration-completed.json'))

        return {
          state: 'migrated',
          migrationId,
          fromVersion: record.fromVersion,
          toVersion: record.toVersion,
          planHash: record.planHash,
          started,
          skippedStopped
        }
      } catch (error) {
        record.status = 'failed'
        record.failureCode = error instanceof SerenaError ? error.code : 'commandFailed'
        record.failureDetail = error instanceof Error ? error.message : String(error)
        await saveRecord().catch(() => undefined)
        await savePending('failed').catch(() => undefined)
        throw error
      }
    })
  }

  /**
   * 只读回退预检：同时覆盖升级/回退中断挂起恢复与已完成切换后的主动回退，零写盘副作用。
   * 无论升级或回退中断，回退方向始终唯一收敛到 2.0.0，不依赖即将离开的 2.1.0 运行时文件。
   */
  async rollbackPreview(
    options?: string | { migrationId?: string; targetVersion?: NativeSerenaVersion }
  ): Promise<RuntimeRollbackPreview> {
    const normalized = typeof options === 'string' ? { migrationId: options } : (options ?? {})
    return (await this.buildRollbackPlan(normalized.migrationId, normalized.targetVersion)).preview
  }

  /**
   * 受确认的可恢复回退：强制绑定预检指纹（planHash）与显式目标版本（targetVersion = 2.0.0），
   * 校验指纹、进程归属与第三方更改边界后停当前受管服务、还原 2.0.0 并选择性恢复运行态。
   */
  async rollback(options: {
    migrationId?: string
    targetVersion: NativeSerenaVersion
    planHash: string
    startRunning?: boolean
  }): Promise<RuntimeRollbackResult> {
    if (this.inspector.platform !== 'darwin') throw new SerenaError('unsupported')
    if (
      !options ||
      options.targetVersion !== NATIVE_SERENA_VERSION_2_0 ||
      typeof options.planHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(options.planHash)
    )
      throw new SerenaError('invalidRequest')

    return withNativeLock(this.inspector, 'runtime-migration', async (context) => {
      const plan = await this.buildRollbackPlan(options.migrationId, options.targetVersion)
      if (
        plan.preview.toVersion !== options.targetVersion ||
        plan.preview.planHash !== options.planHash
      )
        throw new SerenaError('stateChanged')

      const base = this.baseDir()
      const pendingPath = join(base, RUNTIME_MIGRATION_PENDING_FILE)
      const mode = plan.preview.mode
      const startedAt = new Date().toISOString()

      let activeMigrationId: string
      let activeDir: string
      let activeRecordPath: string
      let activeRecord: RuntimeMigrationRecord

      if (mode === 'pending-recovery') {
        activeMigrationId = plan.record.migrationId
        activeDir = plan.recordDir
        activeRecordPath = plan.recordPath
        activeRecord = {
          ...plan.record,
          services: plan.record.services.map((item) => ({ ...item }))
        }
        context.releaseDir = activeDir
      } else {
        activeMigrationId = randomUUID()
        const migrationsRoot = await ensurePrivateRuntimeMigrationsDir(this.inspector.home)
        activeDir = join(migrationsRoot, activeMigrationId)
        await mkdir(activeDir, { mode: 0o700 })
        await chmod(activeDir, 0o700)
        context.releaseDir = activeDir
        activeRecordPath = join(activeDir, RUNTIME_MIGRATION_RECORD_FILE)
        activeRecord = {
          schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
          migrationId: activeMigrationId,
          direction: 'rollback',
          sourceMigrationId: plan.record.migrationId,
          fromVersion: plan.preview.fromVersion,
          toVersion: plan.preview.toVersion,
          planHash: plan.preview.planHash,
          startedAt,
          status: 'prepared',
          registryPath: plan.registryPath,
          beforeRegistry: plan.currentRegistryRaw,
          beforeRegistryHash: plan.currentRegistryHash,
          afterRegistry: plan.targetRegistry,
          afterRegistryHash: plan.targetRegistryHash,
          services: plan.services.map((item) => ({
            ...item.backup,
            beforePlist: item.backup.afterPlist,
            beforePlistHash: item.backup.afterPlistHash,
            afterPlist: item.targetPlist,
            afterPlistHash: item.targetPlistHash,
            wasRunning: item.currentLoaded,
            pid: item.currentPid,
            stoppedOld: false,
            publishedNewPlist: false,
            restartedNew: false
          }))
        }
      }

      const saveActiveRecord = async (): Promise<void> => {
        await replacePrivateFile(activeRecordPath, json(activeRecord))
      }
      const savePending = async (stage: RuntimeMigrationPendingStage): Promise<void> => {
        const payload: RuntimeMigrationPending =
          mode === 'pending-recovery' && plan.pending
            ? { ...plan.pending, stage }
            : {
                schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
                migrationId: activeMigrationId,
                direction: 'rollback',
                fromVersion: activeRecord.fromVersion,
                toVersion: activeRecord.toVersion,
                stage,
                planHash: activeRecord.planHash,
                startedAt
              }
        await replacePrivateFile(pendingPath, json(payload))
      }

      await saveActiveRecord()
      await savePending('stopping')

      const started: string[] = []
      const skippedStopped: string[] = []
      try {
        // 阶段 1：按已核验归属停止所有当前仍在运行的受管服务。
        activeRecord.status = 'stopping'
        await saveActiveRecord()
        for (let i = 0; i < plan.services.length; i++) {
          const item = plan.services[i]
          if (!item.currentLoaded) continue
          await this.native.stopManagedJob(item.stopService, item.currentPid, plan.processes, {
            verifyPortReleased: true
          })
          if (mode === 'completed-rollback' || activeRecord.direction === 'rollback') {
            activeRecord.services[i].stoppedOld = true
            await saveActiveRecord()
          }
        }

        // 阶段 2：逐文件核验未遭第三方更改后，原子还原 2.0.0 plist、registry.json 并同步 SQLite 镜像。
        activeRecord.status = 'publishing'
        await savePending('publishing')
        await saveActiveRecord()
        for (let i = 0; i < plan.services.length; i++) {
          const item = plan.services[i]
          if (item.willRestorePlist) {
            const currentPlist = await readFileStrict(
              item.backup.plistPath,
              item.targetService.directory
            )
            if (hash(currentPlist) !== item.currentPlistHash) throw new SerenaError('stateChanged')
            if (
              !within(item.targetService.directory, await realpath(dirname(item.backup.plistPath)))
            )
              throw new SerenaError('unsafePath')
            await replacePrivateFile(item.backup.plistPath, item.targetPlist)
          }
          if (mode === 'completed-rollback' || activeRecord.direction === 'rollback') {
            activeRecord.services[i].publishedNewPlist = true
            await saveActiveRecord()
          }
        }

        if (plan.willRestoreRegistry) {
          const currentRegistry = await readFileStrict(plan.registryPath, base)
          if (hash(currentRegistry) !== plan.currentRegistryHash)
            throw new SerenaError('stateChanged')
          if (Buffer.byteLength(plan.targetRegistry) > SERENA_REGISTRY_BYTES)
            throw new SerenaError('nativeRegistryInvalid')
          await replacePrivateFile(plan.registryPath, plan.targetRegistry)
        }
        await new SerenaServiceStore(this.inspector.home).syncMirror(
          plan.targetRegistry,
          plan.restoredStoredServices
        )

        // 阶段 3：按备份/回退前实际态选择性恢复启动；原停用项绝不启动，不破坏 desired-state.json。
        activeRecord.status = 'restoring'
        await savePending('restoring')
        await saveActiveRecord()
        const shouldStartRunning = options.startRunning !== false
        for (let i = 0; i < plan.services.length; i++) {
          const item = plan.services[i]
          if (!item.willStart || !shouldStartRunning) {
            skippedStopped.push(item.backup.root)
            continue
          }
          await this.native.startManagedJob(item.targetService)
          if (mode === 'completed-rollback' || activeRecord.direction === 'rollback') {
            activeRecord.services[i].restartedNew = true
            await saveActiveRecord()
          }
          started.push(item.backup.root)
        }

        // 阶段 4：更新记录并归档挂起标记。
        const completedAt = new Date().toISOString()
        const sourceMigrationId =
          mode === 'pending-recovery'
            ? (plan.record.sourceMigrationId ?? plan.record.migrationId)
            : plan.record.migrationId

        if (mode === 'pending-recovery' && activeRecord.direction === 'upgrade') {
          activeRecord.status = 'rolled_back'
          activeRecord.completedAt = completedAt
          await saveActiveRecord()
          await rename(pendingPath, join(activeDir, 'migration-rolled-back.json'))
        } else {
          activeRecord.status = 'completed'
          activeRecord.completedAt = completedAt
          await saveActiveRecord()
          if (mode === 'completed-rollback') {
            const sourceUpdated: RuntimeMigrationRecord = {
              ...plan.record,
              status: 'rolled_back'
            }
            await replacePrivateFile(plan.recordPath, json(sourceUpdated))
          } else if (activeRecord.sourceMigrationId) {
            const sourceLoaded = await this.loadVerifiedRecord(
              activeRecord.sourceMigrationId
            ).catch(() => null)
            if (sourceLoaded && sourceLoaded.record.status !== 'rolled_back') {
              await replacePrivateFile(
                sourceLoaded.recordPath,
                json({ ...sourceLoaded.record, status: 'rolled_back' })
              )
            }
          }
          await rename(pendingPath, join(activeDir, 'migration-completed.json'))
        }

        return {
          state: 'rolled-back',
          mode,
          migrationId: activeMigrationId,
          sourceMigrationId,
          fromVersion: plan.preview.fromVersion,
          toVersion: plan.preview.toVersion,
          planHash: plan.preview.planHash,
          omittedRemovedRoots: plan.omittedRemovedRoots,
          started,
          skippedStopped
        }
      } catch (error) {
        activeRecord.status = 'failed'
        activeRecord.failureCode = error instanceof SerenaError ? error.code : 'commandFailed'
        activeRecord.failureDetail = error instanceof Error ? error.message : String(error)
        await saveActiveRecord().catch(() => undefined)
        await savePending('failed').catch(() => undefined)
        throw error
      }
    })
  }

  private async buildUpgradePlan(toVersion: NativeSerenaVersion): Promise<InternalUpgradePlan> {
    if (this.inspector.platform !== 'darwin') throw new SerenaError('unsupported')
    if (toVersion !== NATIVE_SERENA_VERSION_2_1) throw new SerenaError('invalidRequest')

    const base = this.baseDir()
    // 若独有私有迁移目录已存在但不私有或为软链，在只读预检阶段立即拒绝。
    await inspectPrivateRuntimeMigrationsDir(this.inspector.home)
    const store = new SerenaServiceStore(this.inspector.home)
    const state = await store.readState({ allowPending: false, syncMirror: false })
    if (!state.services.length || state.raw === null || state.version === null)
      throw new SerenaError('notRegistered')
    const fromVersion = state.version
    if (fromVersion !== NATIVE_SERENA_VERSION_2_0) throw new SerenaError('stateChanged')

    // 同时核验新候选（2.1.0）可用，且旧运行时（2.0.0）满足可回退全部条件（含解释器信任边界）。
    const candidateRuntime = await this.verifyCandidateRuntime(toVersion)
    const oldRuntime = await this.verifyCandidateRuntime(fromVersion)

    const oldServices = state.services.map(({ root, port, version }) =>
      nativeService(this.inspector.home, root, port, version)
    )
    const entries = await this.native.entriesForServices(oldServices)
    let processes = new Map<number, SerenaProcess>()
    const backups: RuntimeMigrationServiceBackup[] = []
    const newServices: NativeService[] = []
    const newStoredServices: StoredService[] = []

    for (const oldService of oldServices) {
      const entry: NativeEntry | undefined = entries.get(`native:${oldService.id}`)
      if (!entry) throw new SerenaError('nativeConfigInvalid')
      processes = entry.processes
      if (entry.view.native.blocked) throw new SerenaError(entry.view.native.blocked)
      if ((await realpath(oldService.root).catch(() => null)) !== oldService.root)
        throw new SerenaError('invalidProject')
      if (entry.loaded && (!entry.jobOwned || entry.view.processState !== 'matched'))
        throw new SerenaError('identityUnverified')

      const beforePlist = await readFileStrict(oldService.plist, oldService.directory)
      const projectYaml = await readFileStrict(
        join(oldService.projectData, 'project.yml'),
        oldService.projectData
      )
      const serenaYaml = await readFileStrict(
        join(oldService.home, 'serena_config.yml'),
        oldService.home
      )
      const desired = await this.native.readDesiredStateStrict(oldService)

      const targetService = nativeService(
        this.inspector.home,
        oldService.root,
        oldService.port,
        toVersion
      )
      const afterPlist = servicePlist(this.inspector.home, targetService)
      newServices.push(targetService)
      newStoredServices.push({
        root: oldService.root,
        port: oldService.port,
        version: toVersion
      })
      backups.push({
        id: oldService.id,
        root: oldService.root,
        port: oldService.port,
        label: oldService.label,
        plistPath: oldService.plist,
        beforePlist,
        beforePlistHash: hash(beforePlist),
        afterPlist,
        afterPlistHash: hash(afterPlist),
        projectConfigHash: hash(projectYaml),
        serenaConfigHash: hash(serenaYaml),
        wasRunning: entry.loaded,
        pid: entry.view.pid,
        processStart: entry.view.started,
        previousDesiredState: desired.state,
        previousDesiredStateRaw: desired.raw,
        previousDesiredStateHash: desired.raw === null ? null : hash(desired.raw),
        stoppedOld: false,
        publishedNewPlist: false,
        restartedNew: false
      })
    }

    const registryPath = join(base, 'registry.json')
    const afterRegistry = json({
      schemaVersion: 1,
      services: newStoredServices
    })
    if (Buffer.byteLength(afterRegistry) > SERENA_REGISTRY_BYTES)
      throw new SerenaError('nativeRegistryInvalid')

    const beforeRegistryHash = hash(state.raw)
    const afterRegistryHash = hash(afterRegistry)
    const lock = await inspectNativeLock(this.inspector)
    const planHash = hash(
      JSON.stringify({
        schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
        direction: 'upgrade',
        fromVersion,
        toVersion,
        beforeRegistryHash,
        afterRegistryHash,
        runtime: {
          version: candidateRuntime.version,
          executable: candidateRuntime.executable,
          realPython: candidateRuntime.realPython,
          pythonTrust: candidateRuntime.pythonTrust,
          certificateFile: candidateRuntime.certificateFile,
          reportedVersion: candidateRuntime.reportedVersion
        },
        preservedOldRuntime: {
          version: oldRuntime.version,
          executable: oldRuntime.executable,
          realPython: oldRuntime.realPython,
          pythonTrust: oldRuntime.pythonTrust,
          certificateFile: oldRuntime.certificateFile,
          reportedVersion: oldRuntime.reportedVersion
        },
        services: backups.map((item) => ({
          id: item.id,
          root: item.root,
          port: item.port,
          label: item.label,
          beforePlistHash: item.beforePlistHash,
          afterPlistHash: item.afterPlistHash,
          projectConfigHash: item.projectConfigHash,
          serenaConfigHash: item.serenaConfigHash,
          wasRunning: item.wasRunning,
          pid: item.pid,
          processStart: item.processStart,
          previousDesiredState: item.previousDesiredState,
          previousDesiredStateHash: item.previousDesiredStateHash
        }))
      })
    )

    const preview: RuntimeMigrationPreview = {
      direction: 'upgrade',
      fromVersion,
      toVersion,
      planHash,
      lockPresent: lock.status !== 'absent',
      lock,
      beforeRegistryHash,
      afterRegistryHash,
      runtime: candidateRuntime,
      preservedOldRuntime: oldRuntime,
      services: backups.map((item) => ({
        id: item.id,
        root: item.root,
        port: item.port,
        label: item.label,
        wasRunning: item.wasRunning,
        previousDesiredState: item.previousDesiredState,
        willRestart: item.wasRunning,
        plistChanged: item.beforePlistHash !== item.afterPlistHash,
        beforePlistHash: item.beforePlistHash,
        afterPlistHash: item.afterPlistHash
      }))
    }

    return {
      preview,
      registryPath,
      beforeRegistry: state.raw,
      afterRegistry,
      services: backups,
      oldServices,
      newServices,
      newStoredServices,
      processes
    }
  }

  private async loadVerifiedRecord(migrationId: string): Promise<{
    record: RuntimeMigrationRecord
    recordPath: string
    recordDir: string
  }> {
    if (!/^[a-zA-Z0-9-]{1,128}$/.test(migrationId)) throw new SerenaError('invalidRequest')
    const base = this.baseDir()
    const migrationsRoot = join(base, RUNTIME_MIGRATIONS_DIRECTORY)
    const migrationsInfo = await lstat(migrationsRoot).catch(() => null)
    if (
      !migrationsInfo ||
      migrationsInfo.isSymbolicLink() ||
      !migrationsInfo.isDirectory() ||
      !isPrivateOwned(migrationsInfo.mode, migrationsInfo.uid) ||
      !within(base, await realpath(migrationsRoot).catch(() => ''))
    )
      throw new SerenaError('nativeRegistryInvalid')

    const recordDir = join(migrationsRoot, migrationId)
    const dirInfo = await lstat(recordDir).catch(() => null)
    if (
      !dirInfo ||
      dirInfo.isSymbolicLink() ||
      !dirInfo.isDirectory() ||
      !isPrivateOwned(dirInfo.mode, dirInfo.uid) ||
      !within(migrationsRoot, await realpath(recordDir).catch(() => ''))
    )
      throw new SerenaError('notRegistered')

    const recordPath = join(recordDir, RUNTIME_MIGRATION_RECORD_FILE)
    const fileInfo = await lstat(recordPath).catch(() => null)
    if (
      !fileInfo ||
      fileInfo.isSymbolicLink() ||
      !fileInfo.isFile() ||
      !isPrivateOwned(fileInfo.mode, fileInfo.uid)
    )
      throw new SerenaError('nativeRegistryInvalid')
    const raw = await readBounded(recordPath, recordDir, MAX_MIGRATION_RECORD_BYTES)
    const record = validateRecordShape(raw, this.inspector.home)
    if (record.migrationId !== migrationId) throw new SerenaError('nativeRegistryInvalid')
    return { record, recordPath, recordDir }
  }

  private async verifyServiceStaticFilesForRollback(service: NativeService): Promise<{
    projectHash: string
    configHash: string
  }> {
    try {
      await stat(join(service.directory, 'registration-pending.json'))
      throw new SerenaError('registrationIncomplete')
    } catch (error) {
      if (error instanceof SerenaError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new SerenaError('nativeConfigInvalid')
    }
    if ((await realpath(service.root).catch(() => null)) !== service.root)
      throw new SerenaError('invalidProject')
    const projectYaml = await readFileStrict(
      join(service.projectData, 'project.yml'),
      service.projectData
    )
    const serenaYaml = await readFileStrict(join(service.home, 'serena_config.yml'), service.home)
    let settings: Record<string, unknown>
    try {
      settings = parseYaml(serenaYaml, { maxAliasCount: 10 })
    } catch {
      throw new SerenaError('nativeConfigInvalid')
    }
    if (
      settings?.agent_interface !== 'tools' ||
      settings?.web_dashboard_listen_address !== '127.0.0.1' ||
      settings?.project_serena_folder_location !== service.projectData
    )
      throw new SerenaError('nativeConfigInvalid')
    return { projectHash: hash(projectYaml), configHash: hash(serenaYaml) }
  }

  private async verifyStopWitnessClear(
    service: NativeService,
    processes: Map<number, SerenaProcess>
  ): Promise<void> {
    const witnessPath = join(service.directory, 'stop-witness.json')
    let raw: string
    try {
      const info = await lstat(witnessPath)
      if (info.isSymbolicLink() || !info.isFile() || !isPrivateOwned(info.mode, info.uid))
        throw new SerenaError('nativeConfigInvalid')
      raw = await readBounded(witnessPath, service.directory, SERENA_REGISTRY_BYTES)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      if (error instanceof SerenaError) throw error
      throw new SerenaError('nativeConfigInvalid')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new SerenaError('nativeConfigInvalid')
    }
    if (
      !Array.isArray(parsed) ||
      parsed.some(
        (item) =>
          !isPlainObject(item) ||
          !Number.isSafeInteger(item.pid) ||
          (item.pid as number) <= 0 ||
          typeof item.start !== 'string'
      )
    )
      throw new SerenaError('nativeConfigInvalid')
    const alive = parsed.some(
      (item) => processes.get(item.pid as number)?.start === (item.start as string)
    )
    if (alive) throw new SerenaError('nativeStillStopping')
  }

  /**
   * 共用回退服务核验（pending-recovery 与 completed-rollback 共用）：
   * 不依赖即将离开的 2.1.0 运行时文件是否完好，但严格核验 plist 指纹、安全配置、launchd 归属与进程命令行。
   */
  private async inspectServiceForRollback(params: {
    backup: RuntimeMigrationServiceBackup
    targetVersion: NativeSerenaVersion
    leavingVersion: NativeSerenaVersion
    targetPlist: string
    targetPlistHash: string
    allowedPlistHashes: Set<string>
    willStartWhenRecovered: boolean | 'match-current-loaded'
    processes: Map<number, SerenaProcess>
  }): Promise<{ servicePlan: InternalRollbackServicePlan; fingerprintPart: unknown }> {
    const {
      backup,
      targetVersion,
      leavingVersion,
      targetPlist,
      targetPlistHash,
      allowedPlistHashes,
      willStartWhenRecovered,
      processes
    } = params
    const targetService = nativeService(
      this.inspector.home,
      backup.root,
      backup.port,
      targetVersion
    )
    const leavingService = nativeService(
      this.inspector.home,
      backup.root,
      backup.port,
      leavingVersion
    )

    // 先检查 plist 指纹：任何第三方改写立即报 stateChanged，绝不覆盖。
    const currentPlist = await readFileStrict(backup.plistPath, targetService.directory)
    const currentPlistHash = hash(currentPlist)
    if (!allowedPlistHashes.has(currentPlistHash)) throw new SerenaError('stateChanged')

    const staticHashes = await this.verifyServiceStaticFilesForRollback(targetService)
    const desired = await this.native.readDesiredStateStrict(targetService)

    const job = await this.inspector.run('/bin/launchctl', [
      'print',
      `gui/${process.getuid!()}/${targetService.label}`
    ])
    const absent = !job.timedOut && job.code === 113
    const jobLoaded = !job.timedOut && job.code === 0
    if (!absent && !jobLoaded) throw new SerenaError('identityUnverified')
    const jobOwned =
      jobLoaded &&
      job.stdout.split('\n').some((line) => line.trim() === `path = ${targetService.plist}`)
    const pid = Number(job.stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]) || null
    const processInfo = pid ? processes.get(pid) : undefined
    const matchesTarget = Boolean(
      jobOwned &&
      processInfo &&
      processInfo.command.includes(`${targetService.executable} start-mcp-server `) &&
      `${processInfo.command} `.includes(` --project ${backup.root} `)
    )
    const matchesLeaving = Boolean(
      jobOwned &&
      processInfo &&
      processInfo.command.includes(`${leavingService.executable} start-mcp-server `) &&
      `${processInfo.command} `.includes(` --project ${backup.root} `)
    )
    if (jobLoaded && (!jobOwned || (pid !== null && !matchesTarget && !matchesLeaving)))
      throw new SerenaError('identityUnverified')

    const legacyConflict = [...processes.values()].some(
      (item) =>
        item.pid !== pid &&
        item.command.includes('start-mcp-server') &&
        [` --project ${backup.root} `, ` --project=${backup.root} `].some((arg) =>
          `${item.command} `.includes(arg)
        )
    )
    if (legacyConflict) throw new SerenaError('nativeLegacyConflict')
    if (!jobLoaded) await this.verifyStopWitnessClear(targetService, processes)

    const stopService = matchesLeaving ? leavingService : targetService
    const willRestorePlist = currentPlistHash !== targetPlistHash
    const willStart =
      willStartWhenRecovered === 'match-current-loaded' ? jobLoaded : willStartWhenRecovered

    return {
      servicePlan: {
        backup,
        currentLoaded: jobLoaded,
        currentPid: pid,
        currentPlistHash,
        targetPlist,
        targetPlistHash,
        willRestorePlist,
        willStart,
        desiredState: desired.state,
        targetService,
        stopService
      },
      fingerprintPart: {
        id: backup.id,
        currentPlistHash,
        projectHash: staticHashes.projectHash,
        configHash: staticHashes.configHash,
        desiredRawHash: desired.raw === null ? null : hash(desired.raw),
        currentLoaded: jobLoaded,
        currentPid: pid,
        processStart: processInfo?.start ?? null
      }
    }
  }

  /**
   * 严格证明在 completed-rollback 中缺失于当前登记的项确系「原项目根目录已不存在且已完成清理」；
   * 若目录仍存在、服务目录仍残留或仍有进程运行，一律拒绝（stateChanged / nativeStillStopping）。
   */
  private async verifyOmittedRemovedService(
    backup: RuntimeMigrationServiceBackup,
    processes: Map<number, SerenaProcess>
  ): Promise<void> {
    const rootExists = await lstat(backup.root)
      .then(() => true)
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw new SerenaError('stateChanged')
      })
    if (rootExists) throw new SerenaError('stateChanged')

    const svc = nativeService(
      this.inspector.home,
      backup.root,
      backup.port,
      NATIVE_SERENA_VERSION_2_0
    )
    const dirExists = await lstat(svc.directory)
      .then(() => true)
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw new SerenaError('stateChanged')
      })
    if (dirExists) throw new SerenaError('stateChanged')

    const job = await this.inspector.run('/bin/launchctl', [
      'print',
      `gui/${process.getuid!()}/${svc.label}`
    ])
    if (job.timedOut || job.code !== 113) throw new SerenaError('stateChanged')

    const strayProcess = [...processes.values()].some(
      (item) =>
        item.command.includes('start-mcp-server') &&
        [` --project ${backup.root} `, ` --project=${backup.root} `].some((arg) =>
          `${item.command} `.includes(arg)
        )
    )
    if (strayProcess) throw new SerenaError('nativeStillStopping')
  }

  private async buildRollbackPlan(
    migrationId?: string,
    requestedTargetVersion?: NativeSerenaVersion
  ): Promise<InternalRollbackPlan> {
    if (this.inspector.platform !== 'darwin') throw new SerenaError('unsupported')
    if (
      requestedTargetVersion !== undefined &&
      requestedTargetVersion !== NATIVE_SERENA_VERSION_2_0
    )
      throw new SerenaError('invalidRequest')

    const base = this.baseDir()
    await inspectPrivateRuntimeMigrationsDir(this.inspector.home)
    const pendingCheck = await checkRuntimeMigrationPending(this.inspector.home)
    if (pendingCheck.state === 'invalid') throw new SerenaError('nativeRegistryInvalid')

    const lock = await inspectNativeLock(this.inspector)

    if (pendingCheck.state === 'valid') {
      const { pending } = pendingCheck
      if (migrationId !== undefined && migrationId !== pending.migrationId)
        throw new SerenaError('stateChanged')
      const loaded = await this.loadVerifiedRecord(pending.migrationId)
      const { record } = loaded
      if (
        record.direction !== pending.direction ||
        record.fromVersion !== pending.fromVersion ||
        record.toVersion !== pending.toVersion ||
        record.planHash !== pending.planHash
      )
        throw new SerenaError('nativeRegistryInvalid')

      // 无论中断于 upgrade（2.0->2.1）还是 rollback（2.1->2.0），回退恢复目标始终唯一收敛到 2.0.0。
      const targetVersion: NativeSerenaVersion = NATIVE_SERENA_VERSION_2_0
      const leavingVersion: NativeSerenaVersion = NATIVE_SERENA_VERSION_2_1
      const targetRegistry =
        record.direction === 'upgrade' ? record.beforeRegistry : record.afterRegistry
      const targetRegistryHash =
        record.direction === 'upgrade' ? record.beforeRegistryHash : record.afterRegistryHash

      const targetRuntime = await this.verifyCandidateRuntime(targetVersion)
      const registryPath = join(base, 'registry.json')
      const registryInfo = await lstat(registryPath).catch(() => null)
      if (
        !registryInfo ||
        registryInfo.isSymbolicLink() ||
        !registryInfo.isFile() ||
        !isPrivateOwned(registryInfo.mode, registryInfo.uid)
      )
        throw new SerenaError('nativeRegistryInvalid')
      const currentRegistryRaw = await readBounded(registryPath, base, SERENA_REGISTRY_BYTES)
      const currentRegistryHash = hash(currentRegistryRaw)
      if (
        currentRegistryHash !== record.beforeRegistryHash &&
        currentRegistryHash !== record.afterRegistryHash
      )
        throw new SerenaError('stateChanged')

      const ps = await this.inspector.run('/bin/ps', [
        '-axo',
        'pid=,ppid=,lstart=,%cpu=,rss=,command='
      ])
      if (ps.code !== 0 || ps.timedOut) throw new SerenaError('identityUnverified')
      const processes = new Map(parseProcesses(ps.stdout).map((item) => [item.pid, item]))

      const restoredStoredServices = parseRegistryText(
        this.inspector.home,
        targetRegistry,
        targetVersion
      ).services

      const servicePlans: InternalRollbackServicePlan[] = []
      const fingerprintParts: unknown[] = []

      for (const backup of record.services) {
        const targetPlist = record.direction === 'upgrade' ? backup.beforePlist : backup.afterPlist
        const targetPlistHash =
          record.direction === 'upgrade' ? backup.beforePlistHash : backup.afterPlistHash
        const inspected = await this.inspectServiceForRollback({
          backup,
          targetVersion,
          leavingVersion,
          targetPlist,
          targetPlistHash,
          allowedPlistHashes: new Set([backup.beforePlistHash, backup.afterPlistHash]),
          willStartWhenRecovered: backup.wasRunning,
          processes
        })
        servicePlans.push(inspected.servicePlan)
        fingerprintParts.push(inspected.fingerprintPart)
      }

      const willRestoreRegistry = currentRegistryHash !== targetRegistryHash
      const planHash = hash(
        JSON.stringify({
          mode: 'pending-recovery',
          pendingDirection: record.direction,
          migrationId: record.migrationId,
          fromVersion: leavingVersion,
          toVersion: targetVersion,
          currentRegistryHash,
          targetRegistryHash,
          targetRuntime: {
            version: targetRuntime.reportedVersion,
            realPython: targetRuntime.realPython,
            pythonTrust: targetRuntime.pythonTrust
          },
          services: fingerprintParts
        })
      )
      return {
        preview: {
          mode: 'pending-recovery',
          pendingDirection: record.direction,
          migrationId: record.migrationId,
          fromVersion: leavingVersion,
          toVersion: targetVersion,
          planHash,
          lockPresent: lock.status !== 'absent',
          lock,
          willRestoreRegistry,
          omittedRemovedRoots: [],
          runtime: targetRuntime,
          services: servicePlans.map((item) => ({
            id: item.backup.id,
            root: item.backup.root,
            port: item.backup.port,
            label: item.backup.label,
            loadedNow: item.currentLoaded,
            willStop: item.currentLoaded,
            willRestorePlist: item.willRestorePlist,
            willStart: item.willStart,
            desiredState: item.desiredState
          }))
        },
        record,
        recordPath: loaded.recordPath,
        recordDir: loaded.recordDir,
        pending,
        registryPath,
        currentRegistryRaw,
        currentRegistryHash,
        targetRegistry,
        targetRegistryHash,
        willRestoreRegistry,
        restoredStoredServices,
        omittedRemovedRoots: [],
        services: servicePlans,
        processes
      }
    }

    // completed-rollback 模式：无挂起标记，要求显式指定已完成的升级迁移 ID。
    if (!migrationId) throw new SerenaError('invalidRequest')
    const loaded = await this.loadVerifiedRecord(migrationId)
    const { record } = loaded
    if (record.status !== 'completed' || record.direction !== 'upgrade')
      throw new SerenaError('stateChanged')

    const store = new SerenaServiceStore(this.inspector.home)
    const state = await store.readState({ allowPending: false, syncMirror: false })
    if (!state.services.length || state.raw === null) throw new SerenaError('notRegistered')
    if (state.version !== record.toVersion) throw new SerenaError('stateChanged')

    // 核验当前登记为本次迁移记录的严格同序子集（相同 root 与 port，绝不允许新增或重配）。
    const backupIndexByRoot = new Map(record.services.map((item, idx) => [item.root, idx]))
    const retainedBackups: RuntimeMigrationServiceBackup[] = []
    let lastIndex = -1
    for (const current of state.services) {
      const idx = backupIndexByRoot.get(current.root)
      if (idx === undefined || idx <= lastIndex) throw new SerenaError('stateChanged')
      const backup = record.services[idx]
      if (current.port !== backup.port || current.version !== record.toVersion)
        throw new SerenaError('stateChanged')
      retainedBackups.push(backup)
      lastIndex = idx
    }
    const retainedRootSet = new Set(retainedBackups.map((item) => item.root))
    const omittedBackups = record.services.filter((item) => !retainedRootSet.has(item.root))

    const currentRegistryHash = hash(state.raw)
    if (omittedBackups.length === 0 && currentRegistryHash !== record.afterRegistryHash)
      throw new SerenaError('stateChanged')

    // 仅验证目标旧运行时（2.0.0）健康可用；不依赖即将离开的 2.1.0 运行时文件。
    const targetVersion = record.fromVersion
    const leavingVersion = record.toVersion
    const targetRuntime = await this.verifyCandidateRuntime(targetVersion)

    const ps = await this.inspector.run('/bin/ps', [
      '-axo',
      'pid=,ppid=,lstart=,%cpu=,rss=,command='
    ])
    if (ps.code !== 0 || ps.timedOut) throw new SerenaError('identityUnverified')
    const processes = new Map(parseProcesses(ps.stdout).map((item) => [item.pid, item]))

    // 对所有缺失项做严格证明：根目录已不存在、服务目录已清理且无残留进程/job。
    for (const omitted of omittedBackups) {
      await this.verifyOmittedRemovedService(omitted, processes)
    }

    const restoredStoredServices: StoredService[] = retainedBackups.map((item) => ({
      root: item.root,
      port: item.port,
      version: targetVersion
    }))
    const targetRegistry =
      omittedBackups.length === 0
        ? record.beforeRegistry
        : json({ schemaVersion: 1, services: restoredStoredServices })
    if (Buffer.byteLength(targetRegistry) > SERENA_REGISTRY_BYTES)
      throw new SerenaError('nativeRegistryInvalid')
    const targetRegistryHash = hash(targetRegistry)

    const servicePlans: InternalRollbackServicePlan[] = []
    const fingerprintParts: unknown[] = []

    for (const backup of retainedBackups) {
      const inspected = await this.inspectServiceForRollback({
        backup,
        targetVersion,
        leavingVersion,
        targetPlist: backup.beforePlist,
        targetPlistHash: backup.beforePlistHash,
        allowedPlistHashes: new Set([backup.afterPlistHash]),
        willStartWhenRecovered: 'match-current-loaded',
        processes
      })
      servicePlans.push(inspected.servicePlan)
      fingerprintParts.push(inspected.fingerprintPart)
    }

    const omittedRemovedRoots = omittedBackups.map((item) => item.root)
    const planHash = hash(
      JSON.stringify({
        mode: 'completed-rollback',
        migrationId: record.migrationId,
        fromVersion: leavingVersion,
        toVersion: targetVersion,
        currentRegistryHash,
        targetRegistryHash,
        omittedRemovedRoots,
        targetRuntime: {
          version: targetRuntime.reportedVersion,
          realPython: targetRuntime.realPython,
          pythonTrust: targetRuntime.pythonTrust
        },
        services: fingerprintParts
      })
    )

    return {
      preview: {
        mode: 'completed-rollback',
        pendingDirection: null,
        migrationId: record.migrationId,
        fromVersion: leavingVersion,
        toVersion: targetVersion,
        planHash,
        lockPresent: lock.status !== 'absent',
        lock,
        willRestoreRegistry: true,
        omittedRemovedRoots,
        runtime: targetRuntime,
        services: servicePlans.map((item) => ({
          id: item.backup.id,
          root: item.backup.root,
          port: item.backup.port,
          label: item.backup.label,
          loadedNow: item.currentLoaded,
          willStop: item.currentLoaded,
          willRestorePlist: item.willRestorePlist,
          willStart: item.willStart,
          desiredState: item.desiredState
        }))
      },
      record,
      recordPath: loaded.recordPath,
      recordDir: loaded.recordDir,
      pending: null,
      registryPath: join(base, 'registry.json'),
      currentRegistryRaw: state.raw,
      currentRegistryHash,
      targetRegistry,
      targetRegistryHash,
      willRestoreRegistry: true,
      restoredStoredServices,
      omittedRemovedRoots,
      services: servicePlans,
      processes
    }
  }
}
