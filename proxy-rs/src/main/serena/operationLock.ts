import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, realpath, rename, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { SERENA_REGISTRY_BYTES } from '../../shared/serena'
import {
  SerenaError,
  SerenaInspector,
  parseProcesses,
  readBounded,
  within
} from './runtimeInspector'
import { RUNTIME_MIGRATIONS_DIRECTORY } from './serviceStore'

export const LOCK_DIRECTORY_NAME = 'registration.lock'
export const LOCK_OWNER_FILE = 'owner.json'
/** v2 起记录同机身份摘要；v1 锁（只有 hostname）一律按身份不明处理。 */
export const LOCK_OWNER_SCHEMA_VERSION = 2

/** 同机身份：本机硬件 UUID（IOPlatformUUID）的带域 SHA-256 摘要，原值不落盘、不对外输出。 */
const MACHINE_IDENTITY_COMMAND = '/usr/sbin/ioreg'
const MACHINE_IDENTITY_ARGS = ['-rd1', '-c', 'IOPlatformExpertDevice']
const MACHINE_IDENTITY_DOMAIN = 'serena-native-lock-machine:v1:'

export type LockOperation =
  | 'runtime-migration'
  | 'registration-publish'
  | 'registration-maintenance'
  | 'service-control'

const LOCK_OPERATIONS = new Set<LockOperation>([
  'runtime-migration',
  'registration-publish',
  'registration-maintenance',
  'service-control'
])

const LOCK_OWNER_KEYS = new Set([
  'schemaVersion',
  'pid',
  'processStart',
  'operation',
  'startedAt',
  'host',
  'machine'
])

export interface LockOwnerMetadata {
  schemaVersion: typeof LOCK_OWNER_SCHEMA_VERSION
  pid: number
  processStart: string | null
  operation: LockOperation
  startedAt: string
  /** 仅供诊断；主机名会随网络变化，不参与失效判定。 */
  host: string
  /** 同机身份摘要；读取失败时为 null，该锁残留后只能判为身份不明。 */
  machine: string | null
}

/** 对外输出的锁主信息，不含同机身份摘要。 */
export type LockOwnerView = Omit<LockOwnerMetadata, 'machine'>

export type LockInspection =
  | { status: 'absent' }
  | { status: 'active'; owner: LockOwnerView; lockHash: string }
  | { status: 'stale'; owner: LockOwnerView; lockHash: string }
  | { status: 'unverified'; reason: string }

/** lock-status 诊断输出：只有已证实失效的锁才给出可用于回收的 lockHash。 */
export type NativeLockStatusReport =
  | { status: 'absent'; reclaimable: false }
  | { status: 'active'; reclaimable: false; owner: LockOwnerView }
  | { status: 'stale'; reclaimable: true; owner: LockOwnerView; lockHash: string }
  | { status: 'unverified'; reclaimable: false; reason: string }

/** 同进程按 canonical base 目录防重入守卫；禁止锁重入。 */
const activeBases = new Set<string>()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isPrivateOwned(mode: number, uid: number): boolean {
  return (mode & 0o077) === 0 && (!process.getuid || uid === process.getuid())
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

async function atomicPrivateWrite(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.serena-lock-${randomUUID()}`)
  await writeFile(temporary, text, { mode: 0o600, flag: 'wx' })
  await rename(temporary, path)
}

/**
 * 核验并按需创建本模块独有的 0700 私有迁移目录 `~/.local/share/serena-native/runtime-migrations`。
 * 绝不修改已存在目录的权限（尤其是历史 0755 的 migrations/），若该目录已存在但不私有/为软链则立即拒绝。
 */
export async function ensurePrivateRuntimeMigrationsDir(home: string): Promise<string> {
  const base = join(home, '.local/share/serena-native')
  const baseInfo = await lstat(base).catch(() => null)
  if (!baseInfo || baseInfo.isSymbolicLink() || !baseInfo.isDirectory())
    throw new SerenaError('nativeRegistryInvalid')
  if ((await realpath(base).catch(() => null)) !== base) throw new SerenaError('unsafePath')

  const root = join(base, RUNTIME_MIGRATIONS_DIRECTORY)
  const existing = await lstat(root).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new SerenaError('nativeRegistryInvalid')
  })
  if (existing === null) {
    await mkdir(root, { mode: 0o700 })
    // 显式加固新建目录权限，防止进程 umask 偏差。
    await chmod(root, 0o700)
    const created = await lstat(root)
    if (
      created.isSymbolicLink() ||
      !created.isDirectory() ||
      !isPrivateOwned(created.mode, created.uid) ||
      !within(base, await realpath(root))
    )
      throw new SerenaError('nativeRegistryInvalid')
    return root
  }
  if (
    existing.isSymbolicLink() ||
    !existing.isDirectory() ||
    !isPrivateOwned(existing.mode, existing.uid) ||
    !within(base, await realpath(root).catch(() => ''))
  )
    throw new SerenaError('nativeRegistryInvalid')
  return root
}

/** 只读核验已存在的 runtime-migrations 目录；不存在时返回 null，不写盘。 */
export async function inspectPrivateRuntimeMigrationsDir(home: string): Promise<string | null> {
  const base = join(home, '.local/share/serena-native')
  const baseInfo = await lstat(base).catch(() => null)
  if (!baseInfo) return null
  if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) throw new SerenaError('unsafePath')
  if ((await realpath(base).catch(() => null)) !== base) throw new SerenaError('unsafePath')

  const root = join(base, RUNTIME_MIGRATIONS_DIRECTORY)
  const info = await lstat(root).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new SerenaError('nativeRegistryInvalid')
  })
  if (info === null) return null
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    !isPrivateOwned(info.mode, info.uid) ||
    !within(base, await realpath(root).catch(() => ''))
  )
    throw new SerenaError('nativeRegistryInvalid')
  return root
}

async function queryProcessStart(inspector: SerenaInspector, pid: number): Promise<string | null> {
  if (inspector.platform !== 'darwin') return null
  const ps = await inspector.run('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,%cpu=,rss=,command='])
  if (ps.code !== 0 || ps.timedOut) return null
  return parseProcesses(ps.stdout).find((item) => item.pid === pid)?.start ?? null
}

/** 读取本机同机身份摘要；任何失败（非 macOS、超时、输出无唯一 UUID）都返回 null，不猜测。 */
async function queryMachineIdentity(inspector: SerenaInspector): Promise<string | null> {
  if (inspector.platform !== 'darwin') return null
  const result = await inspector.run(MACHINE_IDENTITY_COMMAND, MACHINE_IDENTITY_ARGS)
  if (result.code !== 0 || result.timedOut) return null
  const matches = [
    ...result.stdout.matchAll(
      /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})"/g
    )
  ]
  if (matches.length !== 1) return null
  return sha256(MACHINE_IDENTITY_DOMAIN + matches[0][1].toUpperCase())
}

function ownerView(owner: LockOwnerMetadata): LockOwnerView {
  return {
    schemaVersion: owner.schemaVersion,
    pid: owner.pid,
    processStart: owner.processStart,
    operation: owner.operation,
    startedAt: owner.startedAt,
    host: owner.host
  }
}

function parseLockOwner(raw: string): LockOwnerMetadata | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  const keys = Object.keys(parsed)
  if (keys.length !== LOCK_OWNER_KEYS.size || !keys.every((key) => LOCK_OWNER_KEYS.has(key)))
    return null
  const { schemaVersion, pid, processStart, operation, startedAt, host, machine } = parsed
  if (
    schemaVersion !== LOCK_OWNER_SCHEMA_VERSION ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    (processStart !== null && (typeof processStart !== 'string' || processStart.trim() === '')) ||
    typeof operation !== 'string' ||
    !LOCK_OPERATIONS.has(operation as LockOperation) ||
    typeof startedAt !== 'string' ||
    startedAt.length === 0 ||
    startedAt.length > 64 ||
    Number.isNaN(Date.parse(startedAt)) ||
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > 256 ||
    (machine !== null && (typeof machine !== 'string' || !/^[0-9a-f]{64}$/.test(machine)))
  )
    return null
  return {
    schemaVersion,
    pid,
    processStart,
    operation: operation as LockOperation,
    startedAt,
    host,
    machine
  }
}

/**
 * 纯只读核验 registration.lock 状态（失败关闭）：
 * - absent：无锁
 * - active：锁主元数据合法、同机身份一致且 (pid, processStart) 仍在运行，禁止抢锁
 * - stale：锁主元数据合法、同机身份一致、含非空 processStart 且实时进程表证实已退出/PID 已复用
 * - unverified：无 owner.json、权限/软链异常、缺 processStart、缺或无法读取同机身份、
 *   同机身份不一致（另一台机器）或 ps 失败，禁止自动或手工盲删
 * 主机名只作诊断，主机名变化本身既不判失效也不阻止判定。
 */
export async function inspectNativeLock(inspector: SerenaInspector): Promise<LockInspection> {
  const base = join(inspector.home, '.local/share/serena-native')
  const baseInfo = await lstat(base).catch(() => null)
  if (!baseInfo) return { status: 'absent' }
  if (
    baseInfo.isSymbolicLink() ||
    !baseInfo.isDirectory() ||
    (await realpath(base).catch(() => null)) !== base
  )
    return { status: 'unverified', reason: 'unsafeBaseDirectory' }

  const lockPath = join(base, LOCK_DIRECTORY_NAME)
  let lockInfo: Awaited<ReturnType<typeof lstat>>
  try {
    lockInfo = await lstat(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' }
    return { status: 'unverified', reason: 'lockUnreadable' }
  }
  if (
    lockInfo.isSymbolicLink() ||
    !lockInfo.isDirectory() ||
    !isPrivateOwned(lockInfo.mode, lockInfo.uid) ||
    !within(base, await realpath(lockPath).catch(() => ''))
  )
    return { status: 'unverified', reason: 'lockPermissionOrSymlinkInvalid' }

  const ownerPath = join(lockPath, LOCK_OWNER_FILE)
  let ownerInfo: Awaited<ReturnType<typeof lstat>>
  try {
    ownerInfo = await lstat(ownerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { status: 'unverified', reason: 'missingLockOwnerMetadata' }
    return { status: 'unverified', reason: 'ownerMetadataUnreadable' }
  }
  if (
    ownerInfo.isSymbolicLink() ||
    !ownerInfo.isFile() ||
    !isPrivateOwned(ownerInfo.mode, ownerInfo.uid)
  )
    return { status: 'unverified', reason: 'ownerMetadataPermissionInvalid' }

  let raw: string
  try {
    raw = await readBounded(ownerPath, lockPath, SERENA_REGISTRY_BYTES)
  } catch {
    return { status: 'unverified', reason: 'ownerMetadataBoundedReadFailed' }
  }
  const owner = parseLockOwner(raw)
  if (!owner) return { status: 'unverified', reason: 'ownerMetadataMalformed' }
  if (!owner.processStart) return { status: 'unverified', reason: 'missingProcessStartFingerprint' }
  if (!owner.machine) return { status: 'unverified', reason: 'missingMachineIdentity' }
  const currentMachine = await queryMachineIdentity(inspector).catch(() => null)
  if (!currentMachine) return { status: 'unverified', reason: 'machineIdentityUnavailable' }
  if (owner.machine !== currentMachine)
    return { status: 'unverified', reason: 'lockMachineMismatch' }

  const ps = await inspector.run('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,%cpu=,rss=,command='])
  if (ps.code !== 0 || ps.timedOut)
    return { status: 'unverified', reason: 'processTableUnavailable' }
  const processes = parseProcesses(ps.stdout)
  const stillAlive = processes.some(
    (item) => item.pid === owner.pid && item.start === owner.processStart
  )
  const lockHash = sha256(raw)
  const view = ownerView(owner)
  return stillAlive
    ? { status: 'active', owner: view, lockHash }
    : { status: 'stale', owner: view, lockHash }
}

/**
 * lock-status 的只读诊断：只看 registration.lock 与 owner.json、本机进程表和同机身份，
 * 不读写登记、运行时、迁移记录或启动状态；仅当锁已证实失效时输出可用于显式回收的 lockHash。
 */
export async function describeNativeLock(
  inspector: SerenaInspector
): Promise<NativeLockStatusReport> {
  const inspected = await inspectNativeLock(inspector)
  if (inspected.status === 'absent') return { status: 'absent', reclaimable: false }
  if (inspected.status === 'unverified')
    return { status: 'unverified', reclaimable: false, reason: inspected.reason }
  if (inspected.status === 'active')
    return { status: 'active', reclaimable: false, owner: inspected.owner }
  return {
    status: 'stale',
    reclaimable: true,
    owner: inspected.owner,
    lockHash: inspected.lockHash
  }
}

/**
 * 显式、指纹绑定的失效锁归档回收（不自动抢锁、不删除不明锁）。
 * 仅当实时复查为 stale 且 owner.json 指纹精确匹配时，将锁原子归档至 runtime-migrations/reclaimed-lock-*。
 */
export async function reclaimStaleNativeLock(
  inspector: SerenaInspector,
  expectedLockHash: string
): Promise<{ archivedTo: string; owner: LockOwnerView }> {
  if (inspector.platform !== 'darwin') throw new SerenaError('unsupported')
  if (typeof expectedLockHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedLockHash))
    throw new SerenaError('invalidRequest')

  const base = join(inspector.home, '.local/share/serena-native')
  const canonicalBase = await realpath(base).catch(() => null)
  if (!canonicalBase || canonicalBase !== base) throw new SerenaError('unsafePath')
  if (activeBases.has(canonicalBase)) throw new SerenaError('busy')

  const inspected = await inspectNativeLock(inspector)
  if (inspected.status === 'absent') throw new SerenaError('stateChanged')
  if (inspected.status === 'active') throw new SerenaError('busy')
  if (inspected.status === 'unverified') throw new SerenaError('identityUnverified')
  if (inspected.lockHash !== expectedLockHash) throw new SerenaError('stateChanged')

  const lockPath = join(base, LOCK_DIRECTORY_NAME)
  const lockBefore = await lstat(lockPath).catch(() => null)
  if (!lockBefore || !lockBefore.isDirectory() || lockBefore.isSymbolicLink())
    throw new SerenaError('stateChanged')

  const migrationsRoot = await ensurePrivateRuntimeMigrationsDir(inspector.home)
  const archiveDir = join(migrationsRoot, `reclaimed-lock-${randomUUID()}`)
  await mkdir(archiveDir, { mode: 0o700 })
  await chmod(archiveDir, 0o700)

  // 二次核对 inode 与 owner 指纹未在归档瞬间变化，防止竞争回收刚新建的锁。
  const lockNow = await lstat(lockPath).catch(() => null)
  if (!lockNow || lockNow.ino !== lockBefore.ino || lockNow.dev !== lockBefore.dev)
    throw new SerenaError('stateChanged')
  const recheck = await inspectNativeLock(inspector)
  if (recheck.status !== 'stale' || recheck.lockHash !== expectedLockHash)
    throw new SerenaError(recheck.status === 'active' ? 'busy' : 'stateChanged')

  const archivedTo = join(archiveDir, LOCK_DIRECTORY_NAME)
  await rename(lockPath, archivedTo)
  return { archivedTo, owner: inspected.owner }
}

/**
 * 获取全局 registration.lock（严格非重入），写入锁主元数据，并在退出时可靠归档释放锁。
 * 保证主块抛出的原始异常绝不会被释放锁时的目录/rename 异常覆盖。
 */
export async function withNativeLock<T>(
  inspector: SerenaInspector,
  operation: LockOperation,
  task: (context: { releaseDir?: string }) => Promise<T>,
  options: { ensureBase?: boolean; fallbackDir?: string } = {}
): Promise<T> {
  const base = join(inspector.home, '.local/share/serena-native')
  if (options.ensureBase) {
    await mkdir(base, { recursive: true, mode: 0o700 })
  }
  const baseInfo = await lstat(base).catch(() => null)
  if (!baseInfo || baseInfo.isSymbolicLink() || !baseInfo.isDirectory())
    throw new SerenaError('nativeRegistryInvalid')
  const canonicalBase = await realpath(base).catch(() => null)
  if (!canonicalBase || canonicalBase !== base) throw new SerenaError('unsafePath')
  if (activeBases.has(canonicalBase)) throw new SerenaError('busy')

  activeBases.add(canonicalBase)
  const lockPath = join(base, LOCK_DIRECTORY_NAME)
  let locked = false
  const context: { releaseDir?: string } = {}
  let result!: T
  let primaryError: unknown
  let hasPrimaryError = false

  try {
    try {
      await mkdir(lockPath, { mode: 0o700 })
      locked = true
    } catch {
      throw new SerenaError('busy')
    }

    const processStart = await queryProcessStart(inspector, process.pid).catch(() => null)
    const machine = await queryMachineIdentity(inspector).catch(() => null)
    const owner: LockOwnerMetadata = {
      schemaVersion: LOCK_OWNER_SCHEMA_VERSION,
      pid: process.pid,
      processStart,
      operation,
      startedAt: new Date().toISOString(),
      host: hostname(),
      machine
    }
    await atomicPrivateWrite(join(lockPath, LOCK_OWNER_FILE), JSON.stringify(owner, null, 2) + '\n')
    result = await task(context)
  } catch (error) {
    primaryError = error
    hasPrimaryError = true
  }

  let releaseError: unknown
  let hasReleaseError = false
  try {
    if (locked) {
      let releaseTarget: string
      if (context.releaseDir) {
        await mkdir(context.releaseDir, { recursive: true, mode: 0o700 })
        releaseTarget = join(context.releaseDir, `released-lock-${randomUUID().slice(0, 8)}`)
      } else {
        let archiveParent: string | null = null
        try {
          archiveParent = await ensurePrivateRuntimeMigrationsDir(inspector.home)
        } catch {
          archiveParent = null
        }
        if (archiveParent) {
          const sub =
            operation === 'service-control'
              ? join(archiveParent, 'control-locks', randomUUID())
              : join(archiveParent, `aborted-${randomUUID()}`)
          await mkdir(sub, { recursive: true, mode: 0o700 })
          releaseTarget = join(sub, 'released-lock')
        } else if (options.fallbackDir) {
          await mkdir(options.fallbackDir, { recursive: true, mode: 0o700 })
          releaseTarget = join(options.fallbackDir, 'released-lock')
        } else {
          releaseTarget = join(base, `.released-lock-${randomUUID()}`)
        }
      }
      await rename(lockPath, releaseTarget)
    }
  } catch (error) {
    releaseError = error
    hasReleaseError = true
  } finally {
    activeBases.delete(canonicalBase)
  }

  if (hasPrimaryError) throw primaryError
  if (hasReleaseError) throw releaseError
  return result
}
