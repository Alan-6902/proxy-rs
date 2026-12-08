import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises'
import { homedir, hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import {
  NATIVE_SERENA_VERSION_2_0,
  NATIVE_SERENA_VERSION_2_1,
  NativeServices,
  nativeArguments,
  nativeRuntimePaths,
  nativeService,
  type DesiredState,
  type NativeSerenaVersion,
  type NativeService
} from '../../src/main/serena/nativeServices'
import { SerenaInspector, type CommandResult } from '../../src/main/serena/runtimeInspector'
import { SerenaManagement } from '../../src/main/serena/management'
import { NativeRegistration, servicePlist } from '../../src/main/serena/nativeRegistration'
import {
  RuntimeMigration,
  type RuntimeFileMeta,
  type RuntimeFsObserver
} from '../../src/main/serena/runtimeMigration'
import {
  LOCK_DIRECTORY_NAME,
  LOCK_OWNER_FILE,
  LOCK_OWNER_SCHEMA_VERSION
} from '../../src/main/serena/operationLock'
import {
  RUNTIME_MIGRATIONS_DIRECTORY,
  RUNTIME_MIGRATION_PENDING_FILE,
  RUNTIME_MIGRATION_RECORD_FILE,
  RUNTIME_MIGRATION_SCHEMA_VERSION
} from '../../src/main/serena/serviceStore'

const execFileAsync = promisify(execFile)
const START = 'Mon Oct 19 01:00:00 2026'
/** fixture 机器硬件 UUID；不是本机真实值。 */
const FIXTURE_MACHINE_UUID = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0'
const OTHER_MACHINE_UUID = '11111111-2222-3333-4444-555555555555'
/** 与 operationLock 一致的带域同机身份摘要。 */
const machineIdentityHash = (uuid: string): string =>
  createHash('sha256').update(`serena-native-lock-machine:v1:${uuid.toUpperCase()}`).digest('hex')
const ioregOutput = (uuid: string): string =>
  `+-o J314sAP  <class IOPlatformExpertDevice, id 0x100000255, registered, matched, active>\n    {\n      "IOPlatformSerialNumber" = "FIXTURE0000"\n      "IOPlatformUUID" = "${uuid}"\n    }\n`
/** 只读发行版探针在完好锁定安装上上报的事实（版本由 reportedVersions 提供）。 */
const validProbeFacts = (version: string): Record<string, unknown> => ({
  distributions: 1,
  name: 'serena-agent',
  version,
  consoleScripts: [
    ['serena', 'serena.cli:top_level'],
    ['serena-agent', 'serena.cli:top_level'],
    ['serena-hooks', 'serena.hooks:hook_commands']
  ],
  recordHashed: 251,
  recordProblems: 0,
  scriptRecorded: true
})

const ok = (stdout = '', code = 0, stderr = ''): CommandResult => ({
  stdout,
  stderr,
  code,
  timedOut: false
})

interface MockJobState {
  loaded: boolean
  pid: number | null
  version: NativeSerenaVersion
  commandOverride?: string
  plistPathOverride?: string
  extraChildren?: Array<{ pid: number; start: string; command: string }>
}

interface Harness {
  home: string
  base: string
  inspector: SerenaInspector
  native: NativeServices
  manager: SerenaManagement
  registration: NativeRegistration
  migration: RuntimeMigration
  jobs: Map<string, MockJobState>
  reportedVersions: Map<NativeSerenaVersion, string>
  /** 覆盖某版本探针事实（合并到 validProbeFacts），或整段替换为原始命令结果。 */
  probeFacts: Map<NativeSerenaVersion, Record<string, unknown> | CommandResult>
  failBootstrapForLabel: Set<string>
  extraProcesses: Array<{ pid: number; ppid: number; start: string; command: string }>
  busyPorts: Set<number>
  onBootout?: (label: string) => Promise<void>
  /** mock ioreg 返回的硬件 UUID；为 null 时模拟无法读取同机身份。 */
  machine: { uuid: string | null }
  run: ReturnType<typeof vi.fn<(file: string, args: string[]) => Promise<CommandResult>>>
  installRuntime: (version: NativeSerenaVersion) => Promise<void>
  seedService: (options: {
    name: string
    port: number
    version: NativeSerenaVersion
    running: boolean
    desiredState?: DesiredState | null
    languages?: string[]
  }) => Promise<NativeService>
  writeRegistry: (
    items: Array<{ root: string; port: number; version: string }>,
    mode?: number
  ) => Promise<void>
}

const createdHomes: string[] = []

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const walk = async (current: string, prefix = ''): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const info = await lstat(full)
      if (info.isSymbolicLink()) {
        result[rel] = `symlink:${info.mode & 0o777}`
      } else if (info.isDirectory()) {
        result[rel] = `dir:${info.mode & 0o777}`
        await walk(full, rel)
      } else if (info.isFile()) {
        const content = await readFile(full)
        const digest = createHash('sha256').update(content).digest('hex')
        result[rel] = `file:${info.mode & 0o777}:${digest}`
      }
    }
  }
  await walk(root)
  return result
}

function parsePlistXmlToJson(xmlText: string): Record<string, unknown> {
  const stringValue = (key: string): string | undefined =>
    xmlText.match(new RegExp(`<key>${key}</key><string>([^<]*)</string>`))?.[1]
  const argsMatch = xmlText.match(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/s)
  const programArguments = argsMatch
    ? [...argsMatch[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1])
    : []
  const envMatch = xmlText.match(/<key>EnvironmentVariables<\/key><dict>(.*?)<\/dict>/s)
  const env: Record<string, string> = {}
  if (envMatch) {
    for (const m of envMatch[1].matchAll(/<key>([^<]+)<\/key><string>([^<]*)<\/string>/g))
      env[m[1]] = m[2]
  }
  return {
    Label: stringValue('Label'),
    WorkingDirectory: stringValue('WorkingDirectory'),
    ProgramArguments: programArguments,
    EnvironmentVariables: env,
    KeepAlive: xmlText.includes('<key>KeepAlive</key><true/>'),
    StandardOutPath: stringValue('StandardOutPath'),
    StandardErrorPath: stringValue('StandardErrorPath')
  }
}

function fakeMeta(opts: {
  file?: boolean
  dir?: boolean
  symlink?: boolean
  mode: number
  uid: number
  gid: number
}): RuntimeFileMeta {
  return {
    isFile: () => Boolean(opts.file),
    isDirectory: () => Boolean(opts.dir),
    isSymbolicLink: () => Boolean(opts.symlink),
    mode: opts.mode,
    uid: opts.uid,
    gid: opts.gid
  }
}

async function createHarness(): Promise<Harness> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'serena-runtime-mig-')))
  createdHomes.push(home)
  const base = join(home, '.local/share/serena-native')
  await mkdir(base, { recursive: true, mode: 0o700 })

  const servicesByLabel = new Map<string, { root: string; port: number; plist: string }>()
  const jobs = new Map<string, MockJobState>()
  const reportedVersions = new Map<NativeSerenaVersion, string>([
    [NATIVE_SERENA_VERSION_2_0, NATIVE_SERENA_VERSION_2_0],
    [NATIVE_SERENA_VERSION_2_1, NATIVE_SERENA_VERSION_2_1]
  ])
  const probeFacts: Harness['probeFacts'] = new Map()
  const failBootstrapForLabel = new Set<string>()
  const extraProcesses: Harness['extraProcesses'] = []
  const busyPorts = new Set<number>()
  const machine: Harness['machine'] = { uuid: FIXTURE_MACHINE_UUID }
  let nextPid = 7000

  const harnessRef: { current?: Harness } = {}

  const run = vi.fn(async (file: string, args: string[]): Promise<CommandResult> => {
    for (const version of [NATIVE_SERENA_VERSION_2_0, NATIVE_SERENA_VERSION_2_1] as const) {
      const paths = nativeRuntimePaths(home, version)
      if (file === paths.python) {
        const override = probeFacts.get(version)
        if (override && 'code' in override && 'timedOut' in override)
          return override as CommandResult
        return ok(
          JSON.stringify({
            ...validProbeFacts(reportedVersions.get(version) ?? version),
            ...(override ?? {})
          }) + '\n'
        )
      }
    }
    if (file === '/usr/bin/plutil') {
      const plistPath = args.at(-1)!
      const xmlText = await readFile(plistPath, 'utf8')
      return ok(JSON.stringify(parsePlistXmlToJson(xmlText)))
    }
    if (file === '/bin/ps') {
      const lines: string[] = []
      for (const [label, meta] of servicesByLabel.entries()) {
        const job = jobs.get(label)
        if (!job?.loaded || job.pid === null) continue
        const svc = nativeService(home, meta.root, meta.port, job.version)
        const cmd = job.commandOverride ?? nativeArguments(svc).join(' ')
        lines.push(`${job.pid} 1 ${START} 0.5 2048 ${cmd}`)
        for (const child of job.extraChildren ?? []) {
          lines.push(`${child.pid} ${job.pid} ${child.start} 0.2 512 ${child.command}`)
        }
      }
      for (const proc of extraProcesses) {
        lines.push(`${proc.pid} ${proc.ppid} ${proc.start} 0.1 256 ${proc.command}`)
      }
      return ok(lines.join('\n') + (lines.length ? '\n' : ''))
    }
    if (file === '/usr/sbin/lsof') {
      const portArg = args.find((arg) => arg.startsWith('-iTCP:'))
      const requestedPort = portArg ? Number(portArg.slice('-iTCP:'.length)) : null
      const entries: string[] = []
      for (const [label, meta] of servicesByLabel.entries()) {
        const job = jobs.get(label)
        if (!job?.loaded || job.pid === null) continue
        if (requestedPort !== null && meta.port !== requestedPort) continue
        entries.push(`p${job.pid}\nn127.0.0.1:${meta.port}`)
      }
      for (const port of busyPorts) {
        if (requestedPort !== null && port !== requestedPort) continue
        entries.push(`p99999\nn127.0.0.1:${port}`)
      }
      return entries.length ? ok(entries.join('\n') + '\n') : ok('', 1)
    }
    if (file === '/bin/launchctl') {
      if (args[0] === 'print') {
        const label = args[1].split('/').at(-1)!
        const job = jobs.get(label)
        const meta = servicesByLabel.get(label)
        if (!job?.loaded || !meta) return ok('', 113)
        return ok(
          `path = ${job.plistPathOverride ?? meta.plist}\n${job.pid !== null ? `pid = ${job.pid}\n` : ''}`
        )
      }
      if (args[0] === 'bootout') {
        const label = args[1].split('/').at(-1)!
        if (harnessRef.current?.onBootout) await harnessRef.current.onBootout(label)
        const job = jobs.get(label)
        if (job) job.loaded = false
        return ok()
      }
      if (args[0] === 'bootstrap') {
        const plistPath = args[2]
        const xmlText = await readFile(plistPath, 'utf8')
        const parsed = parsePlistXmlToJson(xmlText)
        const label = parsed.Label as string
        if (failBootstrapForLabel.has(label)) return ok('', 1, 'bootstrap failure')
        const programArgs = parsed.ProgramArguments as string[]
        const execPath = programArgs[0]
        const version: NativeSerenaVersion = execPath.includes(
          `/runtime/${NATIVE_SERENA_VERSION_2_1}/`
        )
          ? NATIVE_SERENA_VERSION_2_1
          : NATIVE_SERENA_VERSION_2_0
        const existingJob = jobs.get(label)
        jobs.set(label, {
          loaded: true,
          pid: existingJob?.pid ? existingJob.pid + 1 : ++nextPid,
          version
        })
        return ok()
      }
    }
    if (file === '/usr/bin/git') {
      return ok('src/index.ts\0.serena/project.yml\0')
    }
    if (file === '/usr/sbin/ioreg') {
      return machine.uuid === null ? ok('', 1) : ok(ioregOutput(machine.uuid))
    }
    return ok('', 1)
  })

  const inspector = new SerenaInspector({ home, platform: 'darwin', run })
  const native = new NativeServices(inspector)
  const manager = new SerenaManagement(inspector)
  const registration = new NativeRegistration(inspector, native)
  const migration = new RuntimeMigration(inspector, native)

  const installRuntime = async (version: NativeSerenaVersion): Promise<void> => {
    const paths = nativeRuntimePaths(home, version)
    await mkdir(join(paths.executable, '..'), { recursive: true, mode: 0o755 })
    await mkdir(join(paths.certificateFile, '..'), { recursive: true, mode: 0o755 })
    await writeFile(paths.executable, `#!/usr/bin/env python\n# serena ${version}\n`, {
      mode: 0o755
    })
    await writeFile(paths.python, `#!/usr/bin/env sh\n# python ${version}\n`, { mode: 0o755 })
    await writeFile(paths.certificateFile, `CA-${version}\n`, { mode: 0o644 })
  }

  const seedService: Harness['seedService'] = async ({
    name,
    port,
    version,
    running,
    desiredState = null,
    languages = ['typescript']
  }) => {
    const root = join(home, name)
    await mkdir(join(root, '.serena'), { recursive: true })
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, '.git'), 'gitdir: fixture\n')
    await writeFile(join(root, 'src/index.ts'), 'export const value = 1\n')
    await writeFile(
      join(root, '.serena/project.yml'),
      `language_servers: [${languages.join(', ')}]\n`
    )
    const service = nativeService(home, root, port, version)
    await mkdir(service.home, { recursive: true, mode: 0o700 })
    await mkdir(service.projectData, { recursive: true, mode: 0o700 })
    await writeFile(
      join(service.projectData, 'project.yml'),
      `project_name: ${name}\nlanguage_servers:\n${languages.map((l) => `  - ${l}`).join('\n')}\nagent_interface: tools\n`,
      { mode: 0o600 }
    )
    await writeFile(
      join(service.home, 'serena_config.yml'),
      [
        'language_backend: LSP',
        'agent_interface: tools',
        'web_dashboard: false',
        'web_dashboard_listen_address: 127.0.0.1',
        `project_serena_folder_location: ${service.projectData}`,
        'trusted_project_path_patterns: []',
        ''
      ].join('\n'),
      { mode: 0o600 }
    )
    await writeFile(service.plist, servicePlist(home, service), { mode: 0o600 })
    if (desiredState !== null) {
      await writeFile(
        join(service.directory, 'desired-state.json'),
        JSON.stringify({ state: desiredState }),
        { mode: 0o600 }
      )
    }
    servicesByLabel.set(service.label, {
      root: service.root,
      port: service.port,
      plist: service.plist
    })
    jobs.set(service.label, {
      loaded: running,
      pid: ++nextPid,
      version,
      extraChildren: running
        ? [{ pid: ++nextPid, start: START, command: '/usr/bin/node tsserver' }]
        : []
    })
    return service
  }

  const writeRegistry: Harness['writeRegistry'] = async (items, mode = 0o600) => {
    const target = join(base, 'registry.json')
    await writeFile(target, JSON.stringify({ schemaVersion: 1, services: items }, null, 2) + '\n', {
      mode
    })
    await chmod(target, mode)
  }

  const harness: Harness = {
    home,
    base,
    inspector,
    native,
    manager,
    registration,
    migration,
    jobs,
    reportedVersions,
    probeFacts,
    failBootstrapForLabel,
    extraProcesses,
    busyPorts,
    machine,
    run,
    installRuntime,
    seedService,
    writeRegistry
  }
  harnessRef.current = harness
  return harness
}

function readSqliteRows(base: string): Array<{ root: string; port: number; version: string }> {
  const db = new DatabaseSync(join(base, 'services.sqlite3'), { readOnly: true })
  try {
    return db
      .prepare('SELECT root, port, version FROM services ORDER BY rowid')
      .all() as unknown as Array<{ root: string; port: number; version: string }>
  } finally {
    db.close()
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  const trash = join(homedir(), '.Trash')
  await mkdir(trash, { recursive: true })
  while (createdHomes.length) {
    const dir = createdHomes.pop()!
    await rename(dir, join(trash, `${dir.split('/').at(-1)!}-${Date.now()}`)).catch(() => undefined)
  }
})

describe('dual-version registry, isolation and validation', () => {
  let h: Harness
  beforeEach(async () => {
    h = await createHarness()
    await h.installRuntime(NATIVE_SERENA_VERSION_2_0)
    await h.installRuntime(NATIVE_SERENA_VERSION_2_1)
  })

  it('keeps non-empty 2.0.0 registrations on 2.0.0 even when 2.1.0 is installed, and refuses refresh migration', async () => {
    const existing = await h.seedService({
      name: 'proj-a',
      port: 39101,
      version: NATIVE_SERENA_VERSION_2_0,
      running: true,
      desiredState: 'running'
    })
    await h.writeRegistry([{ root: existing.root, port: 39101, version: '2.0.0' }])

    const { snapshot } = await h.manager.snapshot()
    expect(snapshot.version).toBe('2.0.0')
    expect(snapshot.registrationAvailable).toBe(true)
    expect(snapshot.instances[0].native.version).toBe('2.0.0')
    expect(snapshot.instances[0].processState).toBe('matched')

    const secondRoot = join(h.home, 'proj-b')
    await mkdir(join(secondRoot, '.serena'), { recursive: true })
    await writeFile(join(secondRoot, '.git'), 'gitdir: fixture\n')
    await writeFile(join(secondRoot, '.serena/project.yml'), 'language_servers: [typescript]\n')
    const plan = await h.registration.prepare(secondRoot, ['typescript'])
    expect(plan.version).toBe('2.0.0')
    await h.registration.publish(plan)

    const reg = JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8'))
    expect(reg.services).toEqual([
      { root: existing.root, port: 39101, version: '2.0.0' },
      { root: secondRoot, port: 39102, version: '2.0.0' }
    ])
    expect(readSqliteRows(h.base)).toEqual(reg.services)

    await writeFile(existing.plist, 'stale-plist')
    expect(await h.registration.refresh()).toEqual([existing.root])
    const refreshedPlist = await readFile(existing.plist, 'utf8')
    expect(refreshedPlist).toContain('/runtime/2.0.0/bin/serena')
    expect(refreshedPlist).not.toContain('/runtime/2.1.0/')
  })

  it('supports uniform 2.1.0 registries, derives 2.1.0 paths/identity and detects 2.0.0 process mismatch', async () => {
    const svc = await h.seedService({
      name: 'proj-v21',
      port: 39110,
      version: NATIVE_SERENA_VERSION_2_1,
      running: true,
      desiredState: 'running'
    })
    await h.writeRegistry([{ root: svc.root, port: 39110, version: '2.1.0' }])

    const { snapshot } = await h.manager.snapshot()
    expect(snapshot.version).toBe('2.1.0')
    expect(snapshot.registrationAvailable).toBe(true)
    expect(snapshot.instances[0].native).toMatchObject({
      version: '2.1.0',
      loaded: true,
      blocked: null
    })
    expect(snapshot.instances[0].processState).toBe('matched')

    h.jobs.get(svc.label)!.version = NATIVE_SERENA_VERSION_2_0
    const mismatched = (await h.native.snapshot()).snapshot.instances[0]
    expect(mismatched.native.blocked).toBe('identityUnverified')
    expect(mismatched.processState).toBe('unknown')

    h.jobs.get(svc.label)!.version = NATIVE_SERENA_VERSION_2_1
    const nextRoot = join(h.home, 'proj-v21-second')
    await mkdir(join(nextRoot, '.serena'), { recursive: true })
    await writeFile(join(nextRoot, '.git'), 'gitdir: fixture\n')
    await writeFile(join(nextRoot, '.serena/project.yml'), 'language_servers: [python]\n')
    const plan = await h.registration.prepare(nextRoot, ['python'])
    expect(plan.version).toBe('2.1.0')
    await h.registration.publish(plan)
    expect(readSqliteRows(h.base)).toEqual([
      { root: svc.root, port: 39110, version: '2.1.0' },
      { root: nextRoot, port: 39101, version: '2.1.0' }
    ])
  })

  it('rejects mixed versions, unknown versions, duplicate roots/ports, unsafe paths and bad permissions', async () => {
    const a = await h.seedService({
      name: 'a',
      port: 39101,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false
    })
    const b = await h.seedService({
      name: 'b',
      port: 39102,
      version: NATIVE_SERENA_VERSION_2_1,
      running: false
    })

    await h.writeRegistry([
      { root: a.root, port: 39101, version: '2.0.0' },
      { root: b.root, port: 39102, version: '2.1.0' }
    ])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')
    const mixedSnap = (await h.native.snapshot()).snapshot
    expect(mixedSnap.partial).toBe(true)
    expect(mixedSnap.version).toBeNull()
    expect(mixedSnap.registrationAvailable).toBe(false)
    expect(mixedSnap.issues).toContain('nativeRegistryInvalid')
    await expect(h.native.resume()).rejects.toThrow('nativeRegistryInvalid')

    await h.writeRegistry([{ root: a.root, port: 39101, version: '2.2.0' }])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')

    await h.writeRegistry([
      { root: a.root, port: 39101, version: '2.0.0' },
      { root: a.root, port: 39102, version: '2.0.0' }
    ])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')

    await h.writeRegistry([
      { root: a.root, port: 39101, version: '2.0.0' },
      { root: b.root, port: 39101, version: '2.0.0' }
    ])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')

    await h.writeRegistry([{ root: 'relative/path', port: 39101, version: '2.0.0' }])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')
    await h.writeRegistry([{ root: `${h.home}/a/../b`, port: 39101, version: '2.0.0' }])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')
    await h.writeRegistry([{ root: h.home, port: 39101, version: '2.0.0' }])
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')

    await h.writeRegistry([{ root: a.root, port: 39101, version: '2.0.0' }], 0o644)
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')
  })

  it('prevents migrating by editing SQLite alone and reconciles SQLite back to authoritative JSON', async () => {
    const a = await h.seedService({
      name: 'db-guard',
      port: 39101,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false
    })
    await h.writeRegistry([{ root: a.root, port: 39101, version: '2.0.0' }])
    await h.native.services()

    const db = new DatabaseSync(join(h.base, 'services.sqlite3'))
    try {
      db.prepare("UPDATE services SET version = '2.1.0'").run()
    } finally {
      db.close()
    }
    expect(readSqliteRows(h.base)[0].version).toBe('2.1.0')

    const loaded = await h.native.services()
    expect(loaded[0].version).toBe('2.0.0')
    expect(readSqliteRows(h.base)).toEqual([{ root: a.root, port: 39101, version: '2.0.0' }])
  })

  it('rejects malformed, symlinked, world-readable or orphaned migration-pending.json files', async () => {
    const a = await h.seedService({
      name: 'bad-pending',
      port: 39101,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false
    })
    await h.writeRegistry([{ root: a.root, port: 39101, version: '2.0.0' }])
    const pendingPath = join(h.base, RUNTIME_MIGRATION_PENDING_FILE)

    await writeFile(
      pendingPath,
      JSON.stringify({
        schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
        migrationId: 'missing-dir-id',
        direction: 'upgrade',
        fromVersion: '2.0.0',
        toVersion: '2.1.0',
        stage: 'stopping',
        planHash: 'a'.repeat(64),
        startedAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    )
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')
    await expect(h.migration.preview()).rejects.toThrow('nativeRegistryInvalid')
    await expect(h.migration.rollbackPreview()).rejects.toThrow('nativeRegistryInvalid')

    await chmod(pendingPath, 0o644)
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')

    const outside = join(h.home, 'outside-pending.json')
    await writeFile(outside, '{}', { mode: 0o600 })
    await rename(pendingPath, join(h.home, 'moved-pending.json'))
    await symlink(outside, pendingPath)
    await expect(h.native.services()).rejects.toThrow('nativeRegistryInvalid')
  })
})

describe('runtime migration 2.0.0 -> 2.1.0, rollback and failure recovery', () => {
  let h: Harness
  let runningSvc: NativeService
  let stoppedSvc: NativeService
  let unrecordedSvc: NativeService
  let desiredRunningStoppedSvc: NativeService

  beforeEach(async () => {
    h = await createHarness()
    await h.installRuntime(NATIVE_SERENA_VERSION_2_0)
    await h.installRuntime(NATIVE_SERENA_VERSION_2_1)
    runningSvc = await h.seedService({
      name: 'svc-running',
      port: 39101,
      version: NATIVE_SERENA_VERSION_2_0,
      running: true,
      desiredState: 'running',
      languages: ['typescript', 'python']
    })
    stoppedSvc = await h.seedService({
      name: 'svc-stopped',
      port: 39102,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false,
      desiredState: 'stopped',
      languages: ['java']
    })
    unrecordedSvc = await h.seedService({
      name: 'svc-unrecorded',
      port: 39103,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false,
      desiredState: null,
      languages: ['rust']
    })
    desiredRunningStoppedSvc = await h.seedService({
      name: 'svc-desired-running-stopped',
      port: 39104,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false,
      desiredState: 'running',
      languages: ['go']
    })
    await h.writeRegistry([
      { root: runningSvc.root, port: 39101, version: '2.0.0' },
      { root: stoppedSvc.root, port: 39102, version: '2.0.0' },
      { root: unrecordedSvc.root, port: 39103, version: '2.0.0' },
      { root: desiredRunningStoppedSvc.root, port: 39104, version: '2.0.0' }
    ])
  })

  it('performs read-only preview with zero filesystem or launchd side effects and never executes the serena console script', async () => {
    const before = await snapshotTree(h.base)
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const after = await snapshotTree(h.base)

    expect(after).toEqual(before)
    await expect(stat(join(h.base, 'services.sqlite3'))).rejects.toThrow()
    await expect(stat(join(h.base, RUNTIME_MIGRATIONS_DIRECTORY))).rejects.toThrow()
    await expect(stat(join(h.base, LOCK_DIRECTORY_NAME))).rejects.toThrow()
    await expect(stat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))).rejects.toThrow()
    expect(
      h.run.mock.calls.some(
        ([file, args]) => file === '/bin/launchctl' && ['bootstrap', 'bootout'].includes(args[0])
      )
    ).toBe(false)
    // 新旧两套运行时各只跑一次隔离发行版探针（-I -S -B），从不执行 bin/serena（含 --help）
    const pythonCalls = h.run.mock.calls.filter(([file]) => file.endsWith('/bin/python'))
    expect(pythonCalls).toHaveLength(2)
    for (const version of [NATIVE_SERENA_VERSION_2_0, NATIVE_SERENA_VERSION_2_1] as const) {
      const paths = nativeRuntimePaths(h.home, version)
      const call = pythonCalls.find(([file]) => file === paths.python)
      expect(call?.[1].slice(0, 4)).toEqual(['-I', '-S', '-B', '-c'])
      expect(call?.[1].slice(5)).toEqual([
        join(paths.runtimeDir, 'lib/python3.13/site-packages'),
        paths.runtimeDir,
        paths.executable
      ])
    }
    expect(h.run.mock.calls.some(([file]) => file.endsWith('/bin/serena'))).toBe(false)

    expect(preview).toMatchObject({
      direction: 'upgrade',
      fromVersion: '2.0.0',
      toVersion: '2.1.0',
      lockPresent: false,
      lock: { status: 'absent' }
    })
    expect(preview.preservedOldRuntime.reportedVersion).toBe('2.0.0')
    expect(preview.planHash).toMatch(/^[0-9a-f]{64}$/)
    expect(
      preview.services.map((s) => [s.root, s.wasRunning, s.previousDesiredState, s.willRestart])
    ).toEqual([
      [runningSvc.root, true, 'running', true],
      [stoppedSvc.root, false, 'stopped', false],
      [unrecordedSvc.root, false, null, false],
      [desiredRunningStoppedSvc.root, false, 'running', false]
    ])
  })

  it('validates candidate runtime version, managed console entry, RECORD integrity and permissions before migration', async () => {
    h.reportedVersions.set(NATIVE_SERENA_VERSION_2_1, '2.0.0')
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeConfigInvalid'
    )
    h.reportedVersions.set(NATIVE_SERENA_VERSION_2_1, '2.1.0')

    const managed = ['serena', 'serena.cli:top_level']
    const rejected: Array<{ name: string; probe: Record<string, unknown> | CommandResult }> = [
      { name: 'non-managed entry', probe: { consoleScripts: [['serena', 'evil.cli:main']] } },
      { name: 'duplicate entry', probe: { consoleScripts: [managed, managed] } },
      {
        name: 'missing entry',
        probe: { consoleScripts: [['serena-agent', 'serena.cli:top_level']] }
      },
      { name: 'console scripts not a list', probe: { consoleScripts: null } },
      { name: 'script not recorded or hash differs', probe: { scriptRecorded: false } },
      { name: 'RECORD mismatch', probe: { recordProblems: 3 } },
      { name: 'empty RECORD', probe: { recordHashed: 0 } },
      { name: 'no distribution', probe: { distributions: 0 } },
      { name: 'duplicate distribution', probe: { distributions: 2 } },
      { name: 'other distribution name', probe: { name: 'serena-agent-fork' } },
      { name: 'probe exit non-zero', probe: ok('', 1, 'Traceback') },
      { name: 'probe output not JSON', probe: ok('2.1.0\n') }
    ]
    for (const item of rejected) {
      h.probeFacts.set(NATIVE_SERENA_VERSION_2_1, item.probe)
      await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1), item.name).rejects.toThrow(
        'nativeConfigInvalid'
      )
      // 旧版回退目标同样受检
      h.probeFacts.delete(NATIVE_SERENA_VERSION_2_1)
      h.probeFacts.set(NATIVE_SERENA_VERSION_2_0, item.probe)
      await expect(
        h.migration.preview(NATIVE_SERENA_VERSION_2_1),
        `2.0.0 ${item.name}`
      ).rejects.toThrow('nativeConfigInvalid')
      h.probeFacts.delete(NATIVE_SERENA_VERSION_2_0)
    }
    h.probeFacts.set(NATIVE_SERENA_VERSION_2_1, { ...ok(''), timedOut: true })
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow('commandUncertain')
    h.probeFacts.delete(NATIVE_SERENA_VERSION_2_1)

    // site-packages 必须是运行时内的实际目录
    const paths21 = nativeRuntimePaths(h.home, NATIVE_SERENA_VERSION_2_1)
    const site21 = join(paths21.runtimeDir, 'lib/python3.13/site-packages')
    await rename(site21, `${site21}.real`)
    await symlink(`${site21}.real`, site21)
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeConfigInvalid'
    )
    await unlink(site21)
    await rename(`${site21}.real`, site21)

    // 计划漂移：预检之后安装发生变化（RECORD 不再一致），apply 拒绝且不留任何挂起状态
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    h.probeFacts.set(NATIVE_SERENA_VERSION_2_1, { recordProblems: 1 })
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: preview.planHash })
    ).rejects.toThrow('nativeConfigInvalid')
    h.probeFacts.delete(NATIVE_SERENA_VERSION_2_1)
    await expect(stat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))).rejects.toThrow()
    expect(h.jobs.get(runningSvc.label)?.loaded).toBe(true)

    await chmod(paths21.executable, 0o777)
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeConfigInvalid'
    )
  })

  it('[A] works cleanly alongside pre-existing 0755 legacy migrations/ without chmodding it, and rejects non-private runtime-migrations/', async () => {
    // 预建本机真实布局：历史 migrations/ 为当前用户所有 0755
    const legacyMigrations = join(h.base, 'migrations')
    await mkdir(legacyMigrations, { mode: 0o755 })
    await chmod(legacyMigrations, 0o755)
    await writeFile(join(legacyMigrations, 'legacy-marker.txt'), 'keep\n', { mode: 0o644 })

    // 探针 A1：apply 在阶段 C 失败，pending 必须判为 valid（runtimeMigrationPending）且可回退恢复
    const preview1 = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    h.failBootstrapForLabel.add(runningSvc.label)
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: preview1.planHash })
    ).rejects.toThrow('commandFailed')

    const snapDuringPending = (await h.native.snapshot()).snapshot
    expect(snapDuringPending.issues).toEqual(['runtimeMigrationPending'])
    const rbPreview1 = await h.migration.rollbackPreview()
    expect(rbPreview1.mode).toBe('pending-recovery')
    expect(rbPreview1.toVersion).toBe('2.0.0')
    h.failBootstrapForLabel.delete(runningSvc.label)
    const recovered = await h.migration.rollback({
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreview1.planHash
    })
    expect(recovered.toVersion).toBe('2.0.0')

    // 探针 A2：完成升级后 rollbackPreview 与 rollback 全部成功，旧 migrations/ 维持 0755 不变
    const preview2 = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview2.planHash
    })
    const rbPreview2 = await h.migration.rollbackPreview(applied.migrationId)
    expect(rbPreview2.mode).toBe('completed-rollback')
    await h.migration.rollback({
      migrationId: applied.migrationId,
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreview2.planHash
    })
    // 历史 migrations/ 维持原 0755 权限且内容未动；独有 runtime-migrations/ 严格为 0700
    expect((await lstat(legacyMigrations)).mode & 0o777).toBe(0o755)
    expect(await readFile(join(legacyMigrations, 'legacy-marker.txt'), 'utf8')).toBe('keep\n')
    expect((await lstat(join(h.base, RUNTIME_MIGRATIONS_DIRECTORY))).mode & 0o777).toBe(0o700)

    // 对照 A3：若独有目录 runtime-migrations/ 权限被放宽到 0755，预检与操作必须立即拒绝
    await chmod(join(h.base, RUNTIME_MIGRATIONS_DIRECTORY), 0o755)
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeRegistryInvalid'
    )
    await chmod(join(h.base, RUNTIME_MIGRATIONS_DIRECTORY), 0o700)
  })

  it('[B] validates legacy fallback runtime during upgrade preview and handles trusted 0775 macOS Python.framework symlink vs rejected layouts', async () => {
    const paths20 = nativeRuntimePaths(h.home, NATIVE_SERENA_VERSION_2_0)
    const paths21 = nativeRuntimePaths(h.home, NATIVE_SERENA_VERSION_2_1)
    const frameworkRoot = '/Library/Frameworks/Python.framework'
    const frameworkPython = `${frameworkRoot}/Versions/3.13/bin/python3.13`
    const currentUid = process.getuid ? process.getuid() : 501
    // 本机实测布局（逐层）：python.org 安装器把 Python.framework 与 Versions 交给安装用户，
    // Versions/3.13 及其 bin 为 root:wheel 0775。
    const realLayoutAncestors: Record<string, RuntimeFileMeta> = {
      [frameworkRoot]: fakeMeta({ dir: true, mode: 0o040755, uid: currentUid, gid: 0 }),
      [`${frameworkRoot}/Versions`]: fakeMeta({
        dir: true,
        mode: 0o040775,
        uid: currentUid,
        gid: 0
      }),
      [`${frameworkRoot}/Versions/3.13`]: fakeMeta({ dir: true, mode: 0o040775, uid: 0, gid: 0 }),
      [`${frameworkRoot}/Versions/3.13/bin`]: fakeMeta({
        dir: true,
        mode: 0o040775,
        uid: 0,
        gid: 0
      })
    }

    const buildObserver = (opts: {
      oldTargetPath: string
      oldTargetMeta: RuntimeFileMeta
      ancestorMeta?: RuntimeFileMeta
      ancestors?: Record<string, RuntimeFileMeta>
      newTargetPath?: string
      newTargetMeta?: RuntimeFileMeta
    }): RuntimeFsObserver => {
      const ancestorFor = (p: string): RuntimeFileMeta =>
        opts.ancestors?.[p] ??
        opts.ancestorMeta ??
        realLayoutAncestors[p] ??
        fakeMeta({ dir: true, mode: 0o040775, uid: 0, gid: 0 })
      return {
        lstat: async (p) => {
          if (p === paths20.python)
            return fakeMeta({ symlink: true, mode: 0o120755, uid: currentUid, gid: 20 })
          if (opts.newTargetPath && p === paths21.python)
            return fakeMeta({ symlink: true, mode: 0o120755, uid: currentUid, gid: 20 })
          if (p === frameworkRoot || p.startsWith(`${frameworkRoot}/`)) return ancestorFor(p)
          return lstat(p)
        },
        stat: async (p) => {
          if (p === paths20.python) return opts.oldTargetMeta
          if (opts.newTargetMeta && p === paths21.python) return opts.newTargetMeta
          if (p === frameworkRoot || p.startsWith(`${frameworkRoot}/`)) return ancestorFor(p)
          return stat(p)
        },
        realpath: async (p) => {
          if (p === paths20.python) return opts.oldTargetPath
          if (opts.newTargetPath && p === paths21.python) return opts.newTargetPath
          return realpath(p)
        }
      }
    }

    // 1. 可接受对照：本机实测逐层布局（祖先属当前 UID 与 root 混合）+ root:wheel 0775 解释器，升级+回退全通
    const migTrustedWheel = new RuntimeMigration(
      h.inspector,
      h.native,
      buildObserver({
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 })
      })
    )
    const previewWheel = await migTrustedWheel.preview(NATIVE_SERENA_VERSION_2_1)
    expect(previewWheel.preservedOldRuntime.pythonTrust).toBe('trusted-macos-framework')
    expect(previewWheel.preservedOldRuntime.realPython).toBe(frameworkPython)
    const appliedWheel = await migTrustedWheel.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: previewWheel.planHash
    })
    const rbPreviewWheel = await migTrustedWheel.rollbackPreview(appliedWheel.migrationId)
    expect(rbPreviewWheel.runtime.pythonTrust).toBe('trusted-macos-framework')
    await migTrustedWheel.rollback({
      migrationId: appliedWheel.migrationId,
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreviewWheel.planHash
    })

    // 2. 可接受对照：root:admin (0/80) 0775 官方 Python.framework
    const migTrustedAdmin = new RuntimeMigration(
      h.inspector,
      h.native,
      buildObserver({
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 80 }),
        ancestorMeta: fakeMeta({ dir: true, mode: 0o040775, uid: 0, gid: 80 })
      })
    )
    expect(
      (await migTrustedAdmin.preview(NATIVE_SERENA_VERSION_2_1)).preservedOldRuntime.pythonTrust
    ).toBe('trusted-macos-framework')

    // 3. 拒绝对照：非受信任路径的 0775（哪怕 uid=0, gid=0）—— 必须在升级预检前直接拒绝！
    const migArbitraryGroupWritable = new RuntimeMigration(
      h.inspector,
      h.native,
      buildObserver({
        oldTargetPath: join(h.home, 'custom-python/bin/python3.13'),
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 })
      })
    )
    await expect(migArbitraryGroupWritable.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeConfigInvalid'
    )

    // 4. 拒绝对照：官方路径但 world-writable (0777)、非 root 属主、非受信任组 staff(20)、或软链祖先目录
    const otherUid = currentUid === 0 ? 502 : currentUid + 1
    const rejectedConfigs: Array<Parameters<typeof buildObserver>[0]> = [
      {
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100777, uid: 0, gid: 0 })
      },
      {
        // 解释器本体仍只认 root；当前用户放宽只适用于祖先目录
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: currentUid, gid: 0 })
      },
      {
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 20 })
      },
      {
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 }),
        ancestorMeta: fakeMeta({ dir: true, symlink: true, mode: 0o120755, uid: 0, gid: 0 })
      },
      {
        // 祖先属于其他非 root 用户
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 }),
        ancestors: {
          [`${frameworkRoot}/Versions`]: fakeMeta({
            dir: true,
            mode: 0o040775,
            uid: otherUid,
            gid: 0
          })
        }
      },
      {
        // 祖先 other 可写
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 }),
        ancestors: {
          [frameworkRoot]: fakeMeta({ dir: true, mode: 0o040777, uid: currentUid, gid: 0 })
        }
      },
      {
        // 祖先组可写但组不在 wheel/admin 信任范围
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 }),
        ancestors: {
          [`${frameworkRoot}/Versions`]: fakeMeta({
            dir: true,
            mode: 0o040775,
            uid: currentUid,
            gid: 20
          })
        }
      }
    ]
    for (const badConfig of rejectedConfigs) {
      const badMig = new RuntimeMigration(h.inspector, h.native, buildObserver(badConfig))
      await expect(badMig.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow('nativeConfigInvalid')
    }

    // 5. 拒绝对照：绝不免验新候选 2.1.0 的组可写非受信任解释器
    const migBadCandidate = new RuntimeMigration(
      h.inspector,
      h.native,
      buildObserver({
        oldTargetPath: frameworkPython,
        oldTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 }),
        newTargetPath: join(h.home, 'untrusted-21/bin/python3.13'),
        newTargetMeta: fakeMeta({ file: true, mode: 0o100775, uid: currentUid, gid: 20 })
      })
    )
    await expect(migBadCandidate.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeConfigInvalid'
    )
  })

  it('[B2] migrates and recovers both ways on the measured local Python.framework layout with legacy 0755 migrations/', async () => {
    const paths20 = nativeRuntimePaths(h.home, NATIVE_SERENA_VERSION_2_0)
    const frameworkRoot = '/Library/Frameworks/Python.framework'
    const frameworkPython = `${frameworkRoot}/Versions/3.13/bin/python3.13`
    const currentUid = process.getuid ? process.getuid() : 501
    const layout: Record<string, RuntimeFileMeta> = {
      [frameworkRoot]: fakeMeta({ dir: true, mode: 0o040755, uid: currentUid, gid: 0 }),
      [`${frameworkRoot}/Versions`]: fakeMeta({
        dir: true,
        mode: 0o040775,
        uid: currentUid,
        gid: 0
      }),
      [`${frameworkRoot}/Versions/3.13`]: fakeMeta({ dir: true, mode: 0o040775, uid: 0, gid: 0 }),
      [`${frameworkRoot}/Versions/3.13/bin`]: fakeMeta({
        dir: true,
        mode: 0o040775,
        uid: 0,
        gid: 0
      })
    }
    const observer: RuntimeFsObserver = {
      lstat: async (p) => {
        if (p === paths20.python)
          return fakeMeta({ symlink: true, mode: 0o120755, uid: currentUid, gid: 20 })
        if (layout[p]) return layout[p]
        if (p === frameworkPython) return fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 })
        return lstat(p)
      },
      stat: async (p) => {
        if (p === paths20.python || p === frameworkPython)
          return fakeMeta({ file: true, mode: 0o100775, uid: 0, gid: 0 })
        if (layout[p]) return layout[p]
        return stat(p)
      },
      realpath: async (p) => (p === paths20.python ? frameworkPython : realpath(p))
    }
    const legacyMigrations = join(h.base, 'migrations')
    await mkdir(legacyMigrations, { mode: 0o755 })
    await chmod(legacyMigrations, 0o755)
    const mig = new RuntimeMigration(h.inspector, h.native, observer)

    // 升级预检通过，旧版标记为受信任框架，新旧两版解释器结论都进入 planHash
    const preview = await mig.preview(NATIVE_SERENA_VERSION_2_1)
    expect(preview.preservedOldRuntime).toMatchObject({
      realPython: frameworkPython,
      pythonTrust: 'trusted-macos-framework'
    })
    expect(preview.runtime.pythonTrust).toBe('standard-private')
    const defaultPreview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    expect(defaultPreview.preservedOldRuntime.pythonTrust).toBe('standard-private')
    expect(defaultPreview.planHash).not.toBe(preview.planHash)
    await expect(
      mig.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: defaultPreview.planHash })
    ).rejects.toThrow('stateChanged')

    // 挂起失败后的回退
    h.failBootstrapForLabel.add(runningSvc.label)
    await expect(
      mig.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: preview.planHash })
    ).rejects.toThrow('commandFailed')
    h.failBootstrapForLabel.delete(runningSvc.label)
    const pendingPreview = await mig.rollbackPreview()
    expect(pendingPreview).toMatchObject({
      mode: 'pending-recovery',
      toVersion: '2.0.0',
      runtime: { pythonTrust: 'trusted-macos-framework' }
    })
    await mig.rollback({
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: pendingPreview.planHash
    })
    const afterRecovery = JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8'))
    expect(afterRecovery.services.every((s: { version: string }) => s.version === '2.0.0')).toBe(
      true
    )

    // 完成升级后的主动回退
    const preview2 = await mig.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await mig.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview2.planHash
    })
    const completedPreview = await mig.rollbackPreview({ migrationId: applied.migrationId })
    expect(completedPreview).toMatchObject({ mode: 'completed-rollback', toVersion: '2.0.0' })
    const rolled = await mig.rollback({
      migrationId: applied.migrationId,
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: completedPreview.planHash
    })
    expect(rolled.started).toEqual([runningSvc.root])
    const finalReg = JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8'))
    expect(finalReg.services.map((s: { port: number }) => s.port)).toEqual([
      39101, 39102, 39103, 39104
    ])
    expect(finalReg.services.every((s: { version: string }) => s.version === '2.0.0')).toBe(true)
    // 旧 migrations/ 原样保持 0755，独有记录目录为 0700
    expect((await lstat(legacyMigrations)).mode & 0o777).toBe(0o755)
    expect((await lstat(join(h.base, RUNTIME_MIGRATIONS_DIRECTORY))).mode & 0o777).toBe(0o700)
  })

  it('migrates 2.0.0 -> 2.1.0 while preserving roots, ports, configs, trust boundary, desired states and keeping stopped items stopped', async () => {
    const projectConfigsBefore = await Promise.all(
      [runningSvc, stoppedSvc, unrecordedSvc, desiredRunningStoppedSvc].map((svc) =>
        readFile(join(svc.projectData, 'project.yml'), 'utf8')
      )
    )
    const serenaConfigsBefore = await Promise.all(
      [runningSvc, stoppedSvc, unrecordedSvc, desiredRunningStoppedSvc].map((svc) =>
        readFile(join(svc.home, 'serena_config.yml'), 'utf8')
      )
    )

    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview.planHash
    })

    expect(applied.state).toBe('migrated')
    expect(applied.fromVersion).toBe('2.0.0')
    expect(applied.toVersion).toBe('2.1.0')
    expect(applied.started).toEqual([runningSvc.root])
    expect(applied.skippedStopped).toEqual([
      stoppedSvc.root,
      unrecordedSvc.root,
      desiredRunningStoppedSvc.root
    ])

    const bootouts = h.run.mock.calls.filter(
      ([file, args]) => file === '/bin/launchctl' && args[0] === 'bootout'
    )
    const bootstraps = h.run.mock.calls.filter(
      ([file, args]) => file === '/bin/launchctl' && args[0] === 'bootstrap'
    )
    expect(bootouts).toHaveLength(1)
    expect(bootouts[0][1][1]).toContain(runningSvc.label)
    expect(bootstraps).toHaveLength(1)
    expect(bootstraps[0][1][2]).toBe(runningSvc.plist)

    await expect(stat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))).rejects.toThrow()
    await expect(stat(join(h.base, LOCK_DIRECTORY_NAME))).rejects.toThrow()
    await expect(
      stat(
        join(h.base, RUNTIME_MIGRATIONS_DIRECTORY, applied.migrationId, 'migration-completed.json')
      )
    ).resolves.toBeTruthy()

    await expect(
      stat(nativeRuntimePaths(h.home, NATIVE_SERENA_VERSION_2_0).executable)
    ).resolves.toBeTruthy()

    const expectedServices = [
      { root: runningSvc.root, port: 39101, version: '2.1.0' },
      { root: stoppedSvc.root, port: 39102, version: '2.1.0' },
      { root: unrecordedSvc.root, port: 39103, version: '2.1.0' },
      { root: desiredRunningStoppedSvc.root, port: 39104, version: '2.1.0' }
    ]
    expect(JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8')).services).toEqual(
      expectedServices
    )
    expect(readSqliteRows(h.base)).toEqual(expectedServices)

    for (const [idx, svc] of [
      runningSvc,
      stoppedSvc,
      unrecordedSvc,
      desiredRunningStoppedSvc
    ].entries()) {
      const plist = await readFile(svc.plist, 'utf8')
      expect(plist).toContain('/runtime/2.1.0/bin/serena')
      expect(plist).toContain('<string>127.0.0.1</string>')
      expect(plist).toContain('<string>tools</string>')
      expect(plist).toContain('<string>--enable-web-dashboard</string><string>false</string>')
      expect(plist).not.toContain('activate_project')
      expect(await readFile(join(svc.projectData, 'project.yml'), 'utf8')).toBe(
        projectConfigsBefore[idx]
      )
      expect(await readFile(join(svc.home, 'serena_config.yml'), 'utf8')).toBe(
        serenaConfigsBefore[idx]
      )
    }

    expect(
      JSON.parse(await readFile(join(runningSvc.directory, 'desired-state.json'), 'utf8'))
    ).toEqual({ state: 'running' })
    expect(
      JSON.parse(await readFile(join(stoppedSvc.directory, 'desired-state.json'), 'utf8'))
    ).toEqual({ state: 'stopped' })
    await expect(stat(join(unrecordedSvc.directory, 'desired-state.json'))).rejects.toThrow()
    expect(
      JSON.parse(
        await readFile(join(desiredRunningStoppedSvc.directory, 'desired-state.json'), 'utf8')
      )
    ).toEqual({ state: 'running' })

    const snap = (await h.manager.snapshot()).snapshot
    expect(snap.version).toBe('2.1.0')
    expect(snap.issues).toEqual([])
    expect(snap.instances.find((i) => i.root === runningSvc.root)).toMatchObject({
      processState: 'matched',
      native: { version: '2.1.0', loaded: true, blocked: null }
    })
    expect(snap.instances.find((i) => i.root === stoppedSvc.root)).toMatchObject({
      processState: 'missing',
      native: { version: '2.1.0', loaded: false, blocked: null }
    })

    const resumed = await h.native.resume()
    expect(resumed).toEqual({ started: [desiredRunningStoppedSvc.root], failed: [] })
    expect(h.jobs.get(stoppedSvc.label)?.loaded).toBe(false)
    expect(h.jobs.get(unrecordedSvc.label)?.loaded).toBe(false)
    expect(h.jobs.get(desiredRunningStoppedSvc.label)?.version).toBe('2.1.0')
  })

  it('[C] releases registration.lock and preserves runtimeMigrationPending when publish hits pending after prepare', async () => {
    const newRoot = join(h.home, 'prepared-before-pending')
    await mkdir(join(newRoot, '.serena'), { recursive: true })
    await writeFile(join(newRoot, '.git'), 'gitdir: fixture\n')
    await writeFile(join(newRoot, '.serena/project.yml'), 'language_servers: [typescript]\n')
    const plan = await h.registration.prepare(newRoot, ['typescript'])

    // 紧接着触发一次失败的迁移留下合法 migration-pending.json
    const migPreview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    h.failBootstrapForLabel.add(runningSvc.label)
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: migPreview.planHash })
    ).rejects.toThrow('commandFailed')

    // 此时调用 publish(plan)：必须抛出原始 runtimeMigrationPending（不被 ENOENT 覆盖），且锁必须已释放
    await expect(h.registration.publish(plan)).rejects.toThrow('runtimeMigrationPending')
    await expect(stat(join(h.base, LOCK_DIRECTORY_NAME))).rejects.toThrow()
    await expect(stat(join(h.base, 'migrations', plan.id))).rejects.toThrow()
  })

  it('[D] classifies active, stale and unverified crash-left locks and only reclaims verified stale locks explicitly', async () => {
    // 准备一个合法挂起现场（便于验证清锁后可真正完成回退）
    const migPreview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    h.failBootstrapForLabel.add(runningSvc.label)
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: migPreview.planHash })
    ).rejects.toThrow('commandFailed')
    h.failBootstrapForLabel.delete(runningSvc.label)

    const lockPath = join(h.base, LOCK_DIRECTORY_NAME)
    const ownerPath = join(lockPath, LOCK_OWNER_FILE)

    // 1. 仍在用（active）：锁主进程存活且 (pid, start) 匹配
    await mkdir(lockPath, { mode: 0o700 })
    h.extraProcesses.push({ pid: 9001, ppid: 1, start: START, command: 'node serena-native' })
    const activeOwnerRaw =
      JSON.stringify(
        {
          schemaVersion: LOCK_OWNER_SCHEMA_VERSION,
          pid: 9001,
          processStart: START,
          operation: 'runtime-migration',
          startedAt: new Date().toISOString(),
          host: hostname(),
          machine: machineIdentityHash(FIXTURE_MACHINE_UUID)
        },
        null,
        2
      ) + '\n'
    await writeFile(ownerPath, activeOwnerRaw, { mode: 0o600 })

    const activePreview = await h.migration.rollbackPreview()
    expect(activePreview.lockPresent).toBe(true)
    expect(activePreview.lock.status).toBe('active')
    const activeHash = activePreview.lock.status === 'active' ? activePreview.lock.lockHash : ''
    await expect(h.migration.reclaimStaleLock(activeHash)).rejects.toThrow('busy')
    await expect(
      h.migration.rollback({
        targetVersion: NATIVE_SERENA_VERSION_2_0,
        planHash: activePreview.planHash
      })
    ).rejects.toThrow('busy')
    await expect(stat(lockPath)).resolves.toBeTruthy()

    // 2. 可证明已失效（stale）：原进程已退出且即使同 PID 被复用为不同 start 时间也能严格判 stale
    h.extraProcesses.pop()
    h.extraProcesses.push({
      pid: 9001,
      ppid: 1,
      start: 'Tue Oct 20 02:00:00 2026',
      command: 'unrelated-reused-pid'
    })
    const stalePreview = await h.migration.rollbackPreview()
    expect(stalePreview.lock.status).toBe('stale')
    const staleHash = stalePreview.lock.status === 'stale' ? stalePreview.lock.lockHash : ''
    // 普通 rollback 绝不自动抢锁
    await expect(
      h.migration.rollback({
        targetVersion: NATIVE_SERENA_VERSION_2_0,
        planHash: stalePreview.planHash
      })
    ).rejects.toThrow('busy')
    // 错误指纹拒绝回收
    await expect(h.migration.reclaimStaleLock('f'.repeat(64))).rejects.toThrow('stateChanged')
    // 显式匹配指纹回收归档（不删除）
    const reclaimed = await h.migration.reclaimStaleLock(staleHash)
    await expect(stat(lockPath)).rejects.toThrow()
    await expect(stat(reclaimed.archivedTo)).resolves.toBeTruthy()
    h.extraProcesses.pop()

    // 3. 身份不明（unverified）：空锁目录 / 缺 processStart / 权限异常 → 绝不删除或接管
    await mkdir(lockPath, { mode: 0o700 })
    expect((await h.migration.rollbackPreview()).lock.status).toBe('unverified')
    await expect(h.migration.reclaimStaleLock('a'.repeat(64))).rejects.toThrow('identityUnverified')
    await expect(stat(lockPath)).resolves.toBeTruthy()

    // 缺 processStart 同样身份不明
    await writeFile(
      ownerPath,
      JSON.stringify({
        schemaVersion: LOCK_OWNER_SCHEMA_VERSION,
        pid: 9002,
        processStart: null,
        operation: 'runtime-migration',
        startedAt: new Date().toISOString(),
        host: hostname(),
        machine: machineIdentityHash(FIXTURE_MACHINE_UUID)
      }),
      { mode: 0o600 }
    )
    expect((await h.migration.rollbackPreview()).lock.status).toBe('unverified')
    await expect(h.migration.reclaimStaleLock('a'.repeat(64))).rejects.toThrow('identityUnverified')
    await expect(stat(lockPath)).resolves.toBeTruthy()

    // 缺同机身份（写锁时 ioreg 不可用）同样身份不明
    await writeFile(
      ownerPath,
      JSON.stringify({
        schemaVersion: LOCK_OWNER_SCHEMA_VERSION,
        pid: 9002,
        processStart: START,
        operation: 'runtime-migration',
        startedAt: new Date().toISOString(),
        host: hostname(),
        machine: null
      }),
      { mode: 0o600 }
    )
    expect((await h.migration.lockStatus()).status).toBe('unverified')
    await expect(h.migration.reclaimStaleLock('a'.repeat(64))).rejects.toThrow('identityUnverified')
    await expect(stat(lockPath)).resolves.toBeTruthy()

    // 移除手工测试用的不明锁后，验证恢复回退顺利完成
    await rename(lockPath, join(h.home, 'manual-removed-unverified-lock'))
    const cleanPreview = await h.migration.rollbackPreview()
    expect(cleanPreview.lock.status).toBe('absent')
    const recovered = await h.migration.rollback({
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: cleanPreview.planHash
    })
    expect(recovered.toVersion).toBe('2.0.0')
  })

  it('[E] keeps rollback convergence to 2.0.0 after a mid-rollback failure and rejects missing preview hash or reverse target', async () => {
    const upPreview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: upPreview.planHash
    })

    // 发起主动回退并在重启 2.0.0 阶段故意失败，留下 direction='rollback' 的 pending 标记
    const rbPreview = await h.migration.rollbackPreview(applied.migrationId)
    h.failBootstrapForLabel.add(runningSvc.label)
    await expect(
      h.migration.rollback({
        migrationId: applied.migrationId,
        targetVersion: NATIVE_SERENA_VERSION_2_0,
        planHash: rbPreview.planHash
      })
    ).rejects.toThrow('commandFailed')

    // 挂起期间：禁止反向指定目标 2.1.0，禁止空/错误指纹
    await expect(
      h.migration.rollbackPreview({ targetVersion: NATIVE_SERENA_VERSION_2_1 })
    ).rejects.toThrow('invalidRequest')
    await expect(
      h.migration.rollback({
        targetVersion: NATIVE_SERENA_VERSION_2_1,
        planHash: rbPreview.planHash
      })
    ).rejects.toThrow('invalidRequest')
    await expect(
      h.migration.rollback({
        targetVersion: NATIVE_SERENA_VERSION_2_0,
        planHash: 'not-a-sha256'
      })
    ).rejects.toThrow('invalidRequest')

    // 重新预检：必须明确收敛回 2.0.0（绝不反向推回 2.1.0！）
    const resumeRbPreview = await h.migration.rollbackPreview()
    expect(resumeRbPreview.mode).toBe('pending-recovery')
    expect(resumeRbPreview.pendingDirection).toBe('rollback')
    expect(resumeRbPreview.toVersion).toBe('2.0.0')

    h.failBootstrapForLabel.delete(runningSvc.label)
    const finished = await h.migration.rollback({
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: resumeRbPreview.planHash
    })
    expect(finished.toVersion).toBe('2.0.0')
    expect(finished.started).toEqual([runningSvc.root])
    expect(finished.skippedStopped).toEqual([
      stoppedSvc.root,
      unrecordedSvc.root,
      desiredRunningStoppedSvc.root
    ])
    expect((await h.manager.snapshot()).snapshot.version).toBe('2.0.0')
    // 原升级记录已标 rolled_back，不可再次回退
    await expect(h.migration.rollbackPreview(applied.migrationId)).rejects.toThrow('stateChanged')
  })

  it('[F] serializes public control operations against apply with zero lock re-entrancy and no half-migration', async () => {
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    let releaseBootout!: () => void
    const bootoutStarted = new Promise<void>((resolveReady) => {
      h.onBootout = async () => {
        resolveReady()
        await new Promise<void>((resolveRelease) => {
          releaseBootout = resolveRelease
        })
      }
    })

    // 1. control 正在停服务（持锁）时，并发 apply 必须立刻报 busy，不产生挂起或半切换
    const controlPromise = h.native.controlRoot(runningSvc.root, 'stopNative')
    await bootoutStarted
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: preview.planHash })
    ).rejects.toThrow('busy')
    await expect(stat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))).rejects.toThrow()
    releaseBootout()
    await controlPromise
    h.onBootout = undefined

    // control 已把服务停掉并写入 desired-state='stopped'，旧 planHash 必须因漂移报 stateChanged
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: preview.planHash })
    ).rejects.toThrow('stateChanged')

    // 2. 反过来：在 apply 持锁停旧服务期间，已预检的 control 必须报 busy，新 controlRoot 报 runtimeMigrationPending，均绝不改 desired-state 或拉起服务
    await h.native.controlRoot(runningSvc.root, 'startNative')
    const stoppedEntryBeforeApply = (await h.native.entries()).get(`native:${stoppedSvc.id}`)!
    const freshPreview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    let releaseApplyBootout!: () => void
    const applyBootoutStarted = new Promise<void>((resolveReady) => {
      h.onBootout = async () => {
        resolveReady()
        await new Promise<void>((resolveRelease) => {
          releaseApplyBootout = resolveRelease
        })
      }
    })
    const applyPromise = h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: freshPreview.planHash
    })
    await applyBootoutStarted
    await expect(
      h.native.control(
        stoppedEntryBeforeApply.view.id,
        'startNative',
        stoppedEntryBeforeApply.fingerprint
      )
    ).rejects.toThrow('busy')
    await expect(h.native.controlRoot(stoppedSvc.root, 'startNative')).rejects.toThrow(
      'runtimeMigrationPending'
    )
    releaseApplyBootout()
    await applyPromise
    h.onBootout = undefined
    expect(h.jobs.get(stoppedSvc.label)?.loaded).toBe(false)
    expect(
      JSON.parse(await readFile(join(stoppedSvc.directory, 'desired-state.json'), 'utf8'))
    ).toEqual({ state: 'stopped' })
  })

  it('[G] allows completed rollback even when the leaving 2.1.0 runtime cert/binary is broken, while still enforcing plist hash and process ownership', async () => {
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview.planHash
    })

    // 破坏即将离开的 2.1.0 运行时证书与可执行文件
    const paths21 = nativeRuntimePaths(h.home, NATIVE_SERENA_VERSION_2_1)
    await rename(paths21.certificateFile, `${paths21.certificateFile}.broken`)
    await chmod(paths21.executable, 0o777)

    // 正常视图如实报告 2.1.0 受损
    expect((await h.native.snapshot()).snapshot.instances[0].native.blocked).toBe(
      'nativeConfigInvalid'
    )

    // 但不放松未知进程拒绝
    h.jobs.get(runningSvc.label)!.commandOverride = '/unknown/proc --project /other'
    await expect(h.migration.rollbackPreview(applied.migrationId)).rejects.toThrow(
      'identityUnverified'
    )
    h.jobs.get(runningSvc.label)!.commandOverride = undefined

    // 也不放松第三方 plist 篡改拒绝
    const savedPlist = await readFile(stoppedSvc.plist, 'utf8')
    await writeFile(stoppedSvc.plist, savedPlist.replace('WARNING', 'INFO'), { mode: 0o600 })
    await expect(h.migration.rollbackPreview(applied.migrationId)).rejects.toThrow('stateChanged')
    await writeFile(stoppedSvc.plist, savedPlist, { mode: 0o600 })

    // 对健康归属的本次迁移服务：不依赖损坏的 2.1.0 文件，顺利完成回退到 2.0.0！
    const rbPreview = await h.migration.rollbackPreview(applied.migrationId)
    expect(rbPreview.mode).toBe('completed-rollback')
    expect(rbPreview.toVersion).toBe('2.0.0')
    const rolled = await h.migration.rollback({
      migrationId: applied.migrationId,
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreview.planHash
    })
    expect(rolled.toVersion).toBe('2.0.0')
    expect(rolled.started).toEqual([runningSvc.root])
    expect((await h.manager.snapshot()).snapshot.version).toBe('2.0.0')
  })

  it('[H] allows completed rollback on strict subset after normal auto-cleanup of a vanished root, without recreating removed item or allowing manual/new changes', async () => {
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview.planHash
    })

    // 场景 H1：项目目录消失，经 SerenaManagement.snapshot() 正常自动清理
    const vanishedDest = join(h.home, 'vanished-worktree-outside')
    await rename(stoppedSvc.root, vanishedDest)
    const cleanedSnap = (await h.manager.snapshot()).snapshot
    expect(cleanedSnap.registeredRoots).toEqual([
      runningSvc.root,
      unrecordedSvc.root,
      desiredRunningStoppedSvc.root
    ])

    // 若已删目录其实还在（模拟手动注销仍存在的项目）必须拒绝
    await rename(vanishedDest, stoppedSvc.root)
    await expect(h.migration.rollbackPreview(applied.migrationId)).rejects.toThrow('stateChanged')
    await rename(stoppedSvc.root, vanishedDest)

    // 严格子集回退预检与执行：仅回退剩余 3 项，明确报告 omittedRemovedRoots，绝不重建已删项
    const rbPreview = await h.migration.rollbackPreview(applied.migrationId)
    expect(rbPreview.omittedRemovedRoots).toEqual([stoppedSvc.root])
    expect(rbPreview.services.map((s) => s.root)).toEqual([
      runningSvc.root,
      unrecordedSvc.root,
      desiredRunningStoppedSvc.root
    ])

    const rolled = await h.migration.rollback({
      migrationId: applied.migrationId,
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreview.planHash
    })
    expect(rolled.omittedRemovedRoots).toEqual([stoppedSvc.root])
    expect(rolled.started).toEqual([runningSvc.root])
    expect(rolled.skippedStopped).toEqual([unrecordedSvc.root, desiredRunningStoppedSvc.root])

    const regAfter = JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8'))
    expect(regAfter.services).toEqual([
      { root: runningSvc.root, port: 39101, version: '2.0.0' },
      { root: unrecordedSvc.root, port: 39103, version: '2.0.0' },
      { root: desiredRunningStoppedSvc.root, port: 39104, version: '2.0.0' }
    ])
    expect(readSqliteRows(h.base)).toEqual(regAfter.services)
    await expect(stat(stoppedSvc.directory)).rejects.toThrow()
  })

  it('blocks normal management, auto-cleanup and resume while migration is pending, then recovers cleanly via rollback', async () => {
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    h.failBootstrapForLabel.add(runningSvc.label)
    await expect(
      h.migration.apply({ toVersion: NATIVE_SERENA_VERSION_2_1, planHash: preview.planHash })
    ).rejects.toThrow('commandFailed')

    const pendingStat = await lstat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))
    expect(pendingStat.mode & 0o777).toBe(0o600)
    await expect(stat(join(h.base, LOCK_DIRECTORY_NAME))).rejects.toThrow()

    const blockedSnap = (await h.native.snapshot()).snapshot
    expect(blockedSnap.partial).toBe(true)
    expect(blockedSnap.version).toBeNull()
    expect(blockedSnap.registrationAvailable).toBe(false)
    expect(blockedSnap.instances).toEqual([])
    expect(blockedSnap.issues).toEqual(['runtimeMigrationPending'])

    const tempMoved = join(h.home, 'temp-moved-stopped')
    await rename(stoppedSvc.root, tempMoved)
    const managerSnap = (await h.manager.snapshot()).snapshot
    expect(managerSnap.issues).toEqual(['runtimeMigrationPending'])
    expect(JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8')).services).toHaveLength(
      4
    )
    await expect(stat(stoppedSvc.directory)).resolves.toBeTruthy()
    await rename(tempMoved, stoppedSvc.root)

    await expect(h.native.resume()).rejects.toThrow('runtimeMigrationPending')
    await expect(h.registration.refresh()).rejects.toThrow('runtimeMigrationPending')
    await expect(h.registration.unregister(stoppedSvc.root)).rejects.toThrow(
      'runtimeMigrationPending'
    )
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'runtimeMigrationPending'
    )

    const beforeRollbackPreview = await snapshotTree(h.base)
    const rbPreview = await h.migration.rollbackPreview()
    expect(await snapshotTree(h.base)).toEqual(beforeRollbackPreview)
    expect(rbPreview.mode).toBe('pending-recovery')
    expect(rbPreview.toVersion).toBe('2.0.0')
    expect(rbPreview.willRestoreRegistry).toBe(true)

    h.failBootstrapForLabel.delete(runningSvc.label)
    const rolled = await h.migration.rollback({
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreview.planHash
    })
    expect(rolled.state).toBe('rolled-back')
    expect(rolled.mode).toBe('pending-recovery')
    expect(rolled.toVersion).toBe('2.0.0')
    expect(rolled.started).toEqual([runningSvc.root])
    expect(rolled.skippedStopped).toEqual([
      stoppedSvc.root,
      unrecordedSvc.root,
      desiredRunningStoppedSvc.root
    ])

    await expect(stat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))).rejects.toThrow()
    const recoveredSnap = (await h.manager.snapshot()).snapshot
    expect(recoveredSnap.version).toBe('2.0.0')
    expect(recoveredSnap.issues).toEqual([])
    expect(readSqliteRows(h.base).every((row) => row.version === '2.0.0')).toBe(true)
  })

  it('recovers cleanly from a simulated mid-publish crash, rejects third-party edits and live stop-witness', async () => {
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview.planHash
    })
    const recordPath = join(
      h.base,
      RUNTIME_MIGRATIONS_DIRECTORY,
      applied.migrationId,
      RUNTIME_MIGRATION_RECORD_FILE
    )
    const record = JSON.parse(await readFile(recordPath, 'utf8'))
    record.status = 'publishing'
    await writeFile(recordPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    await writeFile(stoppedSvc.plist, record.services[1].beforePlist, { mode: 0o600 })
    await writeFile(join(h.base, 'registry.json'), record.beforeRegistry, { mode: 0o600 })
    await writeFile(
      join(h.base, RUNTIME_MIGRATION_PENDING_FILE),
      JSON.stringify({
        schemaVersion: RUNTIME_MIGRATION_SCHEMA_VERSION,
        migrationId: applied.migrationId,
        direction: 'upgrade',
        fromVersion: '2.0.0',
        toVersion: '2.1.0',
        stage: 'publishing',
        planHash: record.planHash,
        startedAt: record.startedAt
      }),
      { mode: 0o600 }
    )

    await expect(h.native.services()).rejects.toThrow('runtimeMigrationPending')

    const savedPlist = await readFile(stoppedSvc.plist, 'utf8')
    const externalEdit = savedPlist.replace('WARNING', 'DEBUG')
    await writeFile(stoppedSvc.plist, externalEdit, { mode: 0o600 })
    await expect(h.migration.rollbackPreview()).rejects.toThrow('stateChanged')
    expect(await readFile(stoppedSvc.plist, 'utf8')).toBe(externalEdit)
    await writeFile(stoppedSvc.plist, savedPlist, { mode: 0o600 })

    h.extraProcesses.push({ pid: 88888, ppid: 1, start: START, command: '/usr/bin/node tsserver' })
    await writeFile(
      join(stoppedSvc.directory, 'stop-witness.json'),
      JSON.stringify([{ pid: 88888, start: START }]),
      { mode: 0o600 }
    )
    await expect(h.migration.rollbackPreview()).rejects.toThrow('nativeStillStopping')
    h.extraProcesses.pop()
    await writeFile(join(stoppedSvc.directory, 'stop-witness.json'), '[]', { mode: 0o600 })

    const rbPreview = await h.migration.rollbackPreview()
    expect(rbPreview.mode).toBe('pending-recovery')
    expect(rbPreview.willRestoreRegistry).toBe(false)
    expect(rbPreview.services.find((s) => s.root === runningSvc.root)?.willRestorePlist).toBe(true)
    expect(rbPreview.services.find((s) => s.root === stoppedSvc.root)?.willRestorePlist).toBe(false)

    const rolled = await h.migration.rollback({
      targetVersion: NATIVE_SERENA_VERSION_2_0,
      planHash: rbPreview.planHash
    })
    expect(rolled.toVersion).toBe('2.0.0')
    expect(await readFile(runningSvc.plist, 'utf8')).toContain('/runtime/2.0.0/bin/serena')
    expect(readSqliteRows(h.base).every((r) => r.version === '2.0.0')).toBe(true)
  })

  it('refuses rollback when a third-party project was added after migration and allows rolling back crashed owned job', async () => {
    const preview = await h.migration.preview(NATIVE_SERENA_VERSION_2_1)
    const applied = await h.migration.apply({
      toVersion: NATIVE_SERENA_VERSION_2_1,
      planHash: preview.planHash
    })

    // 模拟 2.1.0 启动后崩溃进 throttle 态（jobOwned=true, pid=null）仍可安全卸载并回退
    h.jobs.get(runningSvc.label)!.pid = null
    const crashedPreview = await h.migration.rollbackPreview(applied.migrationId)
    expect(crashedPreview.mode).toBe('completed-rollback')

    // 但若新增了一个 2.1.0 项目，回退必须拒绝且绝不覆盖新增项目
    const extraRoot = join(h.home, 'added-after-migration')
    await mkdir(join(extraRoot, '.serena'), { recursive: true })
    await writeFile(join(extraRoot, '.git'), 'gitdir: fixture\n')
    await writeFile(join(extraRoot, '.serena/project.yml'), 'language_servers: [typescript]\n')
    const plan = await h.registration.prepare(extraRoot, ['typescript'])
    await h.registration.publish(plan)

    await expect(
      h.migration.rollback({
        migrationId: applied.migrationId,
        targetVersion: NATIVE_SERENA_VERSION_2_0,
        planHash: crashedPreview.planHash
      })
    ).rejects.toThrow('stateChanged')
    const reg = JSON.parse(await readFile(join(h.base, 'registry.json'), 'utf8'))
    expect(reg.services.some((s: { root: string }) => s.root === extraRoot)).toBe(true)
  })
})

describe('[D2] lock-status diagnosis and explicit stale-lock recovery on a 2.0.0-only install', () => {
  const SELF_START = 'Tue Dec 15 19:00:00 2026'
  let h: Harness
  let runningSvc: NativeService
  let idleSvc: NativeService
  let lockPath: string
  let ownerPath: string

  const writeOwner = async (fields: Record<string, unknown>): Promise<string> => {
    const raw =
      JSON.stringify(
        {
          schemaVersion: LOCK_OWNER_SCHEMA_VERSION,
          pid: 9101,
          processStart: START,
          operation: 'service-control',
          startedAt: new Date().toISOString(),
          host: hostname(),
          machine: machineIdentityHash(FIXTURE_MACHINE_UUID),
          ...fields
        },
        null,
        2
      ) + '\n'
    await mkdir(lockPath, { recursive: true, mode: 0o700 })
    await writeFile(ownerPath, raw, { mode: 0o600 })
    return raw
  }

  beforeEach(async () => {
    h = await createHarness()
    // 只有 2.0.0：不安装 2.1.0，也不存在任何迁移记录或挂起标记。
    await h.installRuntime(NATIVE_SERENA_VERSION_2_0)
    runningSvc = await h.seedService({
      name: 'svc-running',
      port: 39101,
      version: NATIVE_SERENA_VERSION_2_0,
      running: true,
      desiredState: 'running'
    })
    idleSvc = await h.seedService({
      name: 'svc-idle-desired-running',
      port: 39102,
      version: NATIVE_SERENA_VERSION_2_0,
      running: false,
      desiredState: 'running'
    })
    await h.writeRegistry([
      { root: runningSvc.root, port: 39101, version: '2.0.0' },
      { root: idleSvc.root, port: 39102, version: '2.0.0' }
    ])
    lockPath = join(h.base, LOCK_DIRECTORY_NAME)
    ownerPath = join(lockPath, LOCK_OWNER_FILE)
  })

  it('diagnoses a lock left by an interrupted service-control, reclaims it explicitly and restores normal management and login resume', async () => {
    // 当前进程在 mock 进程表中可见，使 withNativeLock 写入真实的 processStart 与同机身份。
    h.extraProcesses.push({
      pid: process.pid,
      ppid: 1,
      start: SELF_START,
      command: 'node serena-native'
    })

    // 模拟普通停止进行中进程意外退出：bootout 时把真实锁目录完整留存下来。
    const crashCopy = join(h.home, 'crash-left-lock')
    h.onBootout = async () => {
      await mkdir(crashCopy, { mode: 0o700 })
      await writeFile(join(crashCopy, LOCK_OWNER_FILE), await readFile(ownerPath), { mode: 0o600 })
    }
    await h.native.controlRoot(runningSvc.root, 'stopNative')
    h.onBootout = undefined
    await rename(crashCopy, lockPath)
    h.extraProcesses.length = 0 // 锁主进程已退出

    const leftOwner = JSON.parse(await readFile(ownerPath, 'utf8'))
    expect(leftOwner).toMatchObject({
      schemaVersion: LOCK_OWNER_SCHEMA_VERSION,
      pid: process.pid,
      processStart: SELF_START,
      operation: 'service-control',
      machine: machineIdentityHash(FIXTURE_MACHINE_UUID)
    })
    expect(JSON.stringify(leftOwner)).not.toContain(FIXTURE_MACHINE_UUID)
    await expect(stat(join(h.base, RUNTIME_MIGRATION_PENDING_FILE))).rejects.toThrow()

    // 锁残留期间：登录恢复、App 启停与注销都安全失败为 busy。
    // runningSvc 已在中断前被停止并记为 stopped，resume 只尝试拉起期望 running 的 idleSvc。
    expect((await h.native.resume()).failed).toEqual([{ root: idleSvc.root, error: 'busy' }])
    await expect(h.native.controlRoot(idleSvc.root, 'startNative')).rejects.toThrow('busy')
    await expect(h.registration.unregister(idleSvc.root)).rejects.toThrow('busy')
    // 迁移预检不能充当锁诊断：未装 2.1.0 时它会先因运行时失败。
    await expect(h.migration.preview(NATIVE_SERENA_VERSION_2_1)).rejects.toThrow(
      'nativeConfigInvalid'
    )

    // 独立只读诊断：只调用 ps/ioreg，不碰登记、运行时、launchd 或任何文件。
    const treeBefore = await snapshotTree(h.base)
    const callsBefore = h.run.mock.calls.length
    const report = await h.migration.lockStatus()
    expect(await snapshotTree(h.base)).toEqual(treeBefore)
    const diagnosisCommands = h.run.mock.calls.slice(callsBefore).map(([file]) => file)
    expect(new Set(diagnosisCommands)).toEqual(new Set(['/bin/ps', '/usr/sbin/ioreg']))
    expect(report).toMatchObject({
      status: 'stale',
      reclaimable: true,
      owner: { pid: process.pid, operation: 'service-control' }
    })
    expect(JSON.stringify(report)).not.toContain(machineIdentityHash(FIXTURE_MACHINE_UUID))
    expect(JSON.stringify(report)).not.toContain(FIXTURE_MACHINE_UUID)

    // 显式、指纹绑定回收：错误指纹拒绝且不动锁，正确指纹原子归档（不删除）。
    await expect(h.migration.reclaimStaleLock('f'.repeat(64))).rejects.toThrow('stateChanged')
    await expect(stat(lockPath)).resolves.toBeTruthy()
    const lockHash = report.status === 'stale' ? report.lockHash : ''
    const reclaimed = await h.migration.reclaimStaleLock(lockHash)
    await expect(stat(lockPath)).rejects.toThrow()
    await expect(stat(join(reclaimed.archivedTo, LOCK_OWNER_FILE))).resolves.toBeTruthy()
    expect(reclaimed.archivedTo.startsWith(join(h.base, RUNTIME_MIGRATIONS_DIRECTORY))).toBe(true)
    expect((await h.migration.lockStatus()).status).toBe('absent')

    // 恢复：登录恢复按期望态拉起 idleSvc，正常停止也重新可用，启停意图不被改写。
    const resumed = await h.native.resume()
    expect(resumed).toEqual({ started: [idleSvc.root], failed: [] })
    expect(
      JSON.parse(await readFile(join(runningSvc.directory, 'desired-state.json'), 'utf8'))
    ).toEqual({ state: 'stopped' })
    await h.native.controlRoot(idleSvc.root, 'stopNative')
    expect(
      JSON.parse(await readFile(join(idleSvc.directory, 'desired-state.json'), 'utf8'))
    ).toEqual({ state: 'stopped' })
    expect((await h.migration.lockStatus()).status).toBe('absent')
  })

  it('keeps an active lock unreclaimable and treats a reused PID as stale', async () => {
    const raw = await writeOwner({ pid: 9101, processStart: START })
    h.extraProcesses.push({ pid: 9101, ppid: 1, start: START, command: 'node serena-native' })
    const active = await h.migration.lockStatus()
    expect(active).toMatchObject({ status: 'active', reclaimable: false, owner: { pid: 9101 } })
    expect('lockHash' in active).toBe(false)
    const activeHash = createHash('sha256').update(raw).digest('hex')
    await expect(h.migration.reclaimStaleLock(activeHash)).rejects.toThrow('busy')
    await expect(stat(lockPath)).resolves.toBeTruthy()

    // 同 PID 被不相关进程复用（启动时间不同）→ 已证实失效。
    h.extraProcesses[0] = {
      pid: 9101,
      ppid: 1,
      start: 'Tue Oct 20 02:00:00 2026',
      command: 'other'
    }
    const reused = await h.migration.lockStatus()
    expect(reused).toMatchObject({ status: 'stale', reclaimable: true, lockHash: activeHash })
    await h.migration.reclaimStaleLock(activeHash)
    await expect(stat(lockPath)).rejects.toThrow()
  })

  it('accepts a hostname change when the same-machine identity still matches', async () => {
    const raw = await writeOwner({ host: 'renamed-after-network-change.local' })
    const report = await h.migration.lockStatus()
    expect(report).toMatchObject({
      status: 'stale',
      reclaimable: true,
      owner: { host: 'renamed-after-network-change.local' }
    })
    const lockHash = createHash('sha256').update(raw).digest('hex')
    expect(report.status === 'stale' && report.lockHash).toBe(lockHash)
    await h.migration.reclaimStaleLock(lockHash)
    await expect(stat(lockPath)).rejects.toThrow()
  })

  it('refuses to reclaim locks from another machine, with unknown identity or unreadable identity', async () => {
    const cases: Array<{ name: string; prepare: () => Promise<void>; reason: string }> = [
      {
        name: 'different machine',
        prepare: async () => {
          await writeOwner({ machine: machineIdentityHash(OTHER_MACHINE_UUID) })
        },
        reason: 'lockMachineMismatch'
      },
      {
        name: 'owner without machine identity',
        prepare: async () => {
          await writeOwner({ machine: null })
        },
        reason: 'missingMachineIdentity'
      },
      {
        name: 'current machine identity unreadable',
        prepare: async () => {
          await writeOwner({})
          h.machine.uuid = null
        },
        reason: 'machineIdentityUnavailable'
      },
      {
        name: 'legacy v1 owner (hostname only)',
        prepare: async () => {
          await mkdir(lockPath, { recursive: true, mode: 0o700 })
          await writeFile(
            ownerPath,
            JSON.stringify({
              schemaVersion: 1,
              pid: 9101,
              processStart: START,
              operation: 'service-control',
              startedAt: new Date().toISOString(),
              host: hostname()
            }),
            { mode: 0o600 }
          )
        },
        reason: 'ownerMetadataMalformed'
      },
      {
        name: 'empty lock directory',
        prepare: async () => {
          await mkdir(lockPath, { recursive: true, mode: 0o700 })
        },
        reason: 'missingLockOwnerMetadata'
      }
    ]
    for (const item of cases) {
      h.machine.uuid = FIXTURE_MACHINE_UUID
      await item.prepare()
      const report = await h.migration.lockStatus()
      expect({ name: item.name, report }).toEqual({
        name: item.name,
        report: { status: 'unverified', reclaimable: false, reason: item.reason }
      })
      await expect(h.migration.reclaimStaleLock('a'.repeat(64))).rejects.toThrow(
        'identityUnverified'
      )
      await expect(stat(lockPath)).resolves.toBeTruthy()
      await rename(lockPath, join(h.home, `kept-${randomUUID()}`))
    }
  })
})

describe('serena-native bundled CLI migration argument guards', () => {
  it('enforces --confirm, --plan-hash, --to, --lock-hash and supported version checks in isolated HOME', async () => {
    const cliPath = resolve(import.meta.dirname, '../../out/serena-native/serena-native.cjs')
    const exists = await stat(cliPath).catch(() => null)
    if (!exists) return
    const isolatedHome = await realpath(await mkdtemp(join(tmpdir(), 'serena-cli-guard-')))
    createdHomes.push(isolatedHome)
    const env = { ...process.env, HOME: isolatedHome }

    const runCli = async (args: string[]): Promise<{ code: number; stderr: string }> => {
      try {
        await execFileAsync(process.execPath, [cliPath, ...args], { env })
        return { code: 0, stderr: '' }
      } catch (error) {
        const failure = error as { code?: number; stderr?: string }
        return { code: failure.code ?? 1, stderr: String(failure.stderr ?? '') }
      }
    }

    const noConfirmApply = await runCli([
      'migrate-apply',
      '--to',
      '2.1.0',
      '--plan-hash',
      'a'.repeat(64)
    ])
    expect(noConfirmApply.code).toBe(1)
    expect(noConfirmApply.stderr).toContain('--confirm')

    const noHashApply = await runCli(['migrate-apply', '--to', '2.1.0', '--confirm'])
    expect(noHashApply.code).toBe(1)
    expect(noHashApply.stderr).toContain('--plan-hash')

    const badVersion = await runCli(['migrate-preview', '--to', '2.2.0'])
    expect(badVersion.code).toBe(1)
    expect(badVersion.stderr).toContain('Unsupported target version')

    // [E] 禁止不带参数、缺 --to 或缺 --plan-hash 盲跑 migrate-rollback
    const bareRollback = await runCli(['migrate-rollback', '--confirm'])
    expect(bareRollback.code).toBe(1)
    expect(bareRollback.stderr).toContain('--to')

    const noHashRollback = await runCli(['migrate-rollback', '--to', '2.0.0', '--confirm'])
    expect(noHashRollback.code).toBe(1)
    expect(noHashRollback.stderr).toContain('--plan-hash')

    const reverseRollback = await runCli([
      'migrate-rollback',
      '--to',
      '2.1.0',
      '--plan-hash',
      'a'.repeat(64),
      '--confirm'
    ])
    expect(reverseRollback.code).toBe(1)

    // [D] migrate-unlock-stale 强制 --confirm 与 --lock-hash
    const noConfirmUnlock = await runCli(['migrate-unlock-stale', '--lock-hash', 'a'.repeat(64)])
    expect(noConfirmUnlock.code).toBe(1)
    expect(noConfirmUnlock.stderr).toContain('--confirm')

    const noHashUnlock = await runCli(['migrate-unlock-stale', '--confirm'])
    expect(noHashUnlock.code).toBe(1)
    expect(noHashUnlock.stderr).toContain('--lock-hash')
    expect(noHashUnlock.stderr).toContain('lock-status')

    // [D2] lock-status 只读诊断：隔离 HOME 下无原生目录时返回 absent，不创建任何文件
    const { stdout: lockStatusOut } = await execFileAsync(
      process.execPath,
      [cliPath, 'lock-status'],
      {
        env
      }
    )
    expect(JSON.parse(lockStatusOut)).toEqual({ status: 'absent', reclaimable: false })
    await expect(stat(join(isolatedHome, '.local'))).rejects.toThrow()
  })
})
