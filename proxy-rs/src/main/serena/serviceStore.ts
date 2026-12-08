import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SERENA_REGISTRY_BYTES } from '../../shared/serena'
import { readBounded, SerenaError, within } from './runtimeInspector'

const DATABASE_FILE = 'services.sqlite3'
const DATABASE_SCHEMA_VERSION = 1

export const NATIVE_SERENA_VERSION_2_0 = '2.0.0'
export const NATIVE_SERENA_VERSION_2_1 = '2.1.0'
export const SUPPORTED_NATIVE_SERENA_VERSIONS = [
  NATIVE_SERENA_VERSION_2_0,
  NATIVE_SERENA_VERSION_2_1
] as const
export type NativeSerenaVersion = (typeof SUPPORTED_NATIVE_SERENA_VERSIONS)[number]

export const RUNTIME_MIGRATION_PENDING_FILE = 'migration-pending.json'
export const RUNTIME_MIGRATION_RECORD_FILE = 'runtime-migration.json'
export const RUNTIME_MIGRATIONS_DIRECTORY = 'runtime-migrations'
export const RUNTIME_MIGRATION_SCHEMA_VERSION = 1
export type RuntimeMigrationDirection = 'upgrade' | 'rollback'
export type RuntimeMigrationPendingStage = 'stopping' | 'publishing' | 'restoring' | 'failed'

const PENDING_KEYS = new Set([
  'schemaVersion',
  'migrationId',
  'direction',
  'fromVersion',
  'toVersion',
  'stage',
  'planHash',
  'startedAt'
])
const PENDING_STAGES = new Set<RuntimeMigrationPendingStage>([
  'stopping',
  'publishing',
  'restoring',
  'failed'
])
const REGISTRY_TOP_KEYS = new Set(['schemaVersion', 'services'])
const REGISTRY_ITEM_KEYS = new Set(['root', 'port', 'version'])

export function isSupportedNativeSerenaVersion(value: unknown): value is NativeSerenaVersion {
  return (
    typeof value === 'string' &&
    (SUPPORTED_NATIVE_SERENA_VERSIONS as readonly string[]).includes(value)
  )
}

export function isValidMigrationTransition(
  direction: RuntimeMigrationDirection,
  fromVersion: NativeSerenaVersion,
  toVersion: NativeSerenaVersion
): boolean {
  if (direction === 'upgrade')
    return fromVersion === NATIVE_SERENA_VERSION_2_0 && toVersion === NATIVE_SERENA_VERSION_2_1
  return fromVersion === NATIVE_SERENA_VERSION_2_1 && toVersion === NATIVE_SERENA_VERSION_2_0
}

export interface StoredService {
  root: string
  port: number
  version: NativeSerenaVersion
}

export interface RuntimeMigrationPending {
  schemaVersion: typeof RUNTIME_MIGRATION_SCHEMA_VERSION
  migrationId: string
  direction: RuntimeMigrationDirection
  fromVersion: NativeSerenaVersion
  toVersion: NativeSerenaVersion
  stage: RuntimeMigrationPendingStage
  planHash: string
  startedAt: string
}

export type RuntimeMigrationPendingCheck =
  | { state: 'absent' }
  | { state: 'valid'; pending: RuntimeMigrationPending; raw: string }
  | { state: 'invalid' }

export interface ReadRegistryResult {
  services: StoredService[]
  version: NativeSerenaVersion | null
  raw: string | null
}

export interface ReadRegistryOptions {
  allowPending?: boolean
  syncMirror?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, allowed: Set<string>): boolean {
  const keys = Object.keys(value)
  return keys.length === allowed.size && keys.every((key) => allowed.has(key))
}

function isPrivateOwned(mode: number, uid: number): boolean {
  return (mode & 0o077) === 0 && (!process.getuid || uid === process.getuid())
}

async function verifyBaseDirectory(home: string): Promise<string | null> {
  const base = join(home, '.local/share/serena-native')
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(base)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new SerenaError('nativeRegistryInvalid')
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new SerenaError('unsafePath')
  if ((await realpath(base)) !== base) throw new SerenaError('unsafePath')
  return base
}

/**
 * 核验持久挂起标记 migration-pending.json。
 * 区分「不存在」「合法进行中/中断挂起」「损坏/伪造/越权挂起」，防止半迁移状态泄露给正常路径。
 */
export async function checkRuntimeMigrationPending(
  home: string
): Promise<RuntimeMigrationPendingCheck> {
  let base: string | null
  try {
    base = await verifyBaseDirectory(home)
  } catch {
    return { state: 'invalid' }
  }
  if (base === null) return { state: 'absent' }
  const pendingPath = join(base, RUNTIME_MIGRATION_PENDING_FILE)
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(pendingPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' }
    return { state: 'invalid' }
  }
  if (info.isSymbolicLink() || !info.isFile() || !isPrivateOwned(info.mode, info.uid))
    return { state: 'invalid' }
  let raw: string
  let parsed: unknown
  try {
    raw = await readBounded(pendingPath, base, SERENA_REGISTRY_BYTES)
    parsed = JSON.parse(raw)
  } catch {
    return { state: 'invalid' }
  }
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, PENDING_KEYS)) return { state: 'invalid' }
  const {
    schemaVersion,
    migrationId,
    direction,
    fromVersion,
    toVersion,
    stage,
    planHash,
    startedAt
  } = parsed
  if (
    schemaVersion !== RUNTIME_MIGRATION_SCHEMA_VERSION ||
    typeof migrationId !== 'string' ||
    !/^[a-zA-Z0-9-]{1,128}$/.test(migrationId) ||
    (direction !== 'upgrade' && direction !== 'rollback') ||
    !isSupportedNativeSerenaVersion(fromVersion) ||
    !isSupportedNativeSerenaVersion(toVersion) ||
    !isValidMigrationTransition(direction, fromVersion, toVersion) ||
    typeof stage !== 'string' ||
    !PENDING_STAGES.has(stage as RuntimeMigrationPendingStage) ||
    typeof planHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(planHash) ||
    typeof startedAt !== 'string' ||
    startedAt.length === 0 ||
    startedAt.length > 64 ||
    Number.isNaN(Date.parse(startedAt))
  )
    return { state: 'invalid' }

  // 关联私有迁移目录（独有 0700 runtime-migrations/）与备份记录必须存在且满足私有边界，避免孤立/伪造挂起文件。
  try {
    const migrationsRoot = join(base, RUNTIME_MIGRATIONS_DIRECTORY)
    const migrationsInfo = await lstat(migrationsRoot)
    if (
      migrationsInfo.isSymbolicLink() ||
      !migrationsInfo.isDirectory() ||
      !isPrivateOwned(migrationsInfo.mode, migrationsInfo.uid) ||
      !within(base, await realpath(migrationsRoot))
    )
      return { state: 'invalid' }
    const migrationDir = join(migrationsRoot, migrationId)
    const dirInfo = await lstat(migrationDir)
    if (
      dirInfo.isSymbolicLink() ||
      !dirInfo.isDirectory() ||
      !isPrivateOwned(dirInfo.mode, dirInfo.uid) ||
      !within(migrationsRoot, await realpath(migrationDir))
    )
      return { state: 'invalid' }
    const recordPath = join(migrationDir, RUNTIME_MIGRATION_RECORD_FILE)
    const recordInfo = await lstat(recordPath)
    if (
      recordInfo.isSymbolicLink() ||
      !recordInfo.isFile() ||
      !isPrivateOwned(recordInfo.mode, recordInfo.uid) ||
      recordInfo.size > SERENA_REGISTRY_BYTES * 8 ||
      !within(migrationDir, await realpath(recordPath))
    )
      return { state: 'invalid' }
  } catch {
    return { state: 'invalid' }
  }

  return {
    state: 'valid',
    pending: {
      schemaVersion,
      migrationId,
      direction,
      fromVersion,
      toVersion,
      stage: stage as RuntimeMigrationPendingStage,
      planHash,
      startedAt
    },
    raw
  }
}

export async function assertNoRuntimeMigrationPending(home: string): Promise<void> {
  const check = await checkRuntimeMigrationPending(home)
  if (check.state === 'invalid') throw new SerenaError('nativeRegistryInvalid')
  if (check.state === 'valid') throw new SerenaError('runtimeMigrationPending')
}

export function parseRegistryText(
  home: string,
  text: string,
  expectedVersion?: NativeSerenaVersion
): { services: StoredService[]; version: NativeSerenaVersion | null } {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new SerenaError('nativeRegistryInvalid')
  }
  if (
    !isPlainObject(data) ||
    !hasExactKeys(data, REGISTRY_TOP_KEYS) ||
    data.schemaVersion !== 1 ||
    !Array.isArray(data.services)
  )
    throw new SerenaError('nativeRegistryInvalid')
  const roots = new Set<string>()
  const ports = new Set<number>()
  let uniformVersion: NativeSerenaVersion | null = null
  const validated: StoredService[] = []
  for (const item of data.services) {
    if (!isPlainObject(item) || !hasExactKeys(item, REGISTRY_ITEM_KEYS))
      throw new SerenaError('nativeRegistryInvalid')
    const { root, port, version } = item
    if (
      typeof root !== 'string' ||
      root.length === 0 ||
      root.includes('\0') ||
      !isAbsolute(root) ||
      normalize(root) !== root ||
      root === home ||
      root === '/' ||
      roots.has(root) ||
      typeof port !== 'number' ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      ports.has(port) ||
      !isSupportedNativeSerenaVersion(version) ||
      (expectedVersion !== undefined && version !== expectedVersion)
    )
      throw new SerenaError('nativeRegistryInvalid')
    if (uniformVersion === null) uniformVersion = version
    else if (version !== uniformVersion) throw new SerenaError('nativeRegistryInvalid')
    // 项目被删除不等于登记损坏；由管理层逐项清理失效服务。
    roots.add(root)
    ports.add(port)
    validated.push({ root, port, version })
  }
  return { services: validated, version: uniformVersion }
}

function rowsMatch(rows: unknown[], expected: StoredService[]): boolean {
  if (rows.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    const row = rows[i] as Record<string, unknown> | undefined
    const item = expected[i]
    if (!row || row.root !== item.root || row.port !== item.port || row.version !== item.version)
      return false
  }
  return true
}

/** SQLite 保存管理清单镜像；registry.json 保留为各宿主共同使用的权威准入记录。 */
export class SerenaServiceStore {
  constructor(
    private readonly home: string,
    private readonly expectedVersion?: NativeSerenaVersion
  ) {}

  async read(options: ReadRegistryOptions = {}): Promise<StoredService[]> {
    return (await this.readState(options)).services
  }

  async readState(options: ReadRegistryOptions = {}): Promise<ReadRegistryResult> {
    const { allowPending = false, syncMirror = true } = options
    const base = await verifyBaseDirectory(this.home)
    if (base === null) return { services: [], version: null, raw: null }
    if (!allowPending) await assertNoRuntimeMigrationPending(this.home)

    const registry = join(base, 'registry.json')
    let text: string
    try {
      const info = await lstat(registry)
      if (info.isSymbolicLink() || !info.isFile() || !isPrivateOwned(info.mode, info.uid))
        throw new SerenaError('nativeRegistryInvalid')
      text = await readBounded(registry, base, SERENA_REGISTRY_BYTES)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (syncMirror) await this.syncMirror(null, [])
        return { services: [], version: null, raw: null }
      }
      throw new SerenaError('nativeRegistryInvalid')
    }
    const parsed = parseRegistryText(this.home, text, this.expectedVersion)
    if (syncMirror) await this.syncMirror(text, parsed.services)
    return { services: parsed.services, version: parsed.version, raw: text }
  }

  /** 将权威 registry.json 的已校验内容同步至 SQLite 镜像；禁止以单改 DB 代替权威 JSON。 */
  async syncMirror(rawText: string | null, services: StoredService[]): Promise<void> {
    const base = await verifyBaseDirectory(this.home)
    if (base === null) return
    const path = join(base, DATABASE_FILE)
    if (rawText === null) {
      try {
        await lstat(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw new SerenaError('nativeRegistryInvalid')
      }
    } else {
      try {
        const file = await open(path, 'wx', 0o600)
        await file.close()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile() || !isPrivateOwned(info.mode, info.uid))
      throw new SerenaError('nativeRegistryInvalid')
    const db = new DatabaseSync(path)
    let inTransaction = false
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; BEGIN IMMEDIATE')
      inTransaction = true
      const schema = Number(db.prepare('PRAGMA user_version').get()!.user_version)
      if (schema !== 0 && schema !== DATABASE_SCHEMA_VERSION)
        throw new SerenaError('nativeRegistryInvalid')
      db.exec(`
        CREATE TABLE IF NOT EXISTS services (
          root TEXT PRIMARY KEY,
          port INTEGER NOT NULL UNIQUE CHECK (port BETWEEN 1024 AND 65535),
          version TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS registry_state (digest TEXT NOT NULL);
        PRAGMA user_version = ${DATABASE_SCHEMA_VERSION};
      `)
      const digest = rawText === null ? '' : createHash('sha256').update(rawText).digest('hex')
      const stateRow = db.prepare('SELECT digest FROM registry_state').get()
      const currentRows = db
        .prepare('SELECT root, port, version FROM services ORDER BY rowid')
        .all()
      if (stateRow?.digest !== digest || !rowsMatch(currentRows, services)) {
        db.exec('DELETE FROM services; DELETE FROM registry_state')
        const insert = db.prepare('INSERT INTO services (root, port, version) VALUES (?, ?, ?)')
        for (const item of services) insert.run(item.root, item.port, item.version)
        db.prepare('INSERT INTO registry_state (digest) VALUES (?)').run(digest)
      }
      db.exec('COMMIT')
      inTransaction = false
    } finally {
      if (inTransaction) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* ignore rollback failure on close */
        }
      }
      db.close()
    }
  }
}
