import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  KiroRsProcess,
  checkPortFree,
  type KiroRsState
} from '../../src/main/accountDb/kiroRsProcess'

const FAKE = resolve(import.meta.dirname, '../helpers/fakeKiroRs.mjs')

async function freePort(): Promise<number> {
  return await new Promise((done) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      server.close(() => done(port))
    })
  })
}

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, 50))
  }
}

const processes: KiroRsProcess[] = []
afterEach(async () => {
  await Promise.all(processes.splice(0).map((p) => p.stop()))
})

function make(
  port: number,
  options: {
    dbId?: string
    states?: KiroRsState[]
    antigravity?: boolean
    qoder?: boolean
    aihub?: boolean
  } = {}
): KiroRsProcess {
  const proc = new KiroRsProcess({
    binary: process.execPath,
    configPath: 'config.json',
    // 假服务不读写账号；用已存在文件验证路径身份。
    dbPath: options.antigravity || options.qoder || options.aihub ? FAKE : 'accounts.sqlite3',
    service: options.antigravity
      ? 'antigravity-rs'
      : options.qoder
        ? 'qoder-rs'
        : options.aihub
          ? 'aihub-rs'
          : 'kiro-rs',
    host: '127.0.0.1',
    port,
    adminApiKey: 'admin-key',
    expectedDatabaseId: 'db-1',
    startTimeoutMs: 5000,
    stopGraceMs: 1000,
    maxBackoffMs: 200,
    onStateChange: (state) => options.states?.push(state),
    // 用 node 运行假 kiro-rs：把真实参数原样透传给脚本
    spawnImpl: ((_bin: string, args: string[], opts: object) =>
      spawn(process.execPath, [FAKE, ...args], {
        ...opts,
        env: { ...process.env, FAKE_ADMIN_KEY: 'admin-key', FAKE_DB_ID: options.dbId ?? 'db-1' }
      })) as unknown as typeof spawn
  })
  processes.push(proc)
  return proc
}

function controlled(
  port: number,
  options: Partial<ConstructorParameters<typeof KiroRsProcess>[0]> = {}
) {
  const children: ChildProcess[] = []
  const states: KiroRsState[] = []
  const spawnImpl = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: children.length + 1000,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn((signal: NodeJS.Signals) => {
        setImmediate(() => {
          Object.assign(child, { signalCode: signal })
          child.emit('exit', null, signal)
        })
        return true
      })
    }) as unknown as ChildProcess
    children.push(child)
    return child
  })
  const proc = new KiroRsProcess({
    binary: process.execPath,
    configPath: 'config.json',
    dbPath: FAKE,
    service: 'qoder-rs',
    host: '127.0.0.1',
    port,
    adminApiKey: 'admin-key',
    startTimeoutMs: 400,
    stopGraceMs: 100,
    onStateChange: (state) => states.push(state),
    fetchImpl: async () =>
      new Response(JSON.stringify({ service: 'qoder', databasePath: realpathSync(FAKE) })),
    ...options,
    spawnImpl: spawnImpl as unknown as typeof spawn
  })
  processes.push(proc)
  return { proc, spawnImpl, states, children }
}

describe('KiroRsProcess', () => {
  it('并发启动只创建一个子进程，运行中再次启动不重复创建', async () => {
    const { proc, spawnImpl } = controlled(await freePort())
    await Promise.all([proc.start(), proc.start(), proc.start()])
    await proc.start()
    expect(spawnImpl).toHaveBeenCalledTimes(1)
    expect(proc.currentState).toBe('running')
  })

  it('启动超时和随后的退出只安排一次重启', async () => {
    const { proc, states } = controlled(await freePort(), {
      fetchImpl: async () => {
        throw new Error('尚未就绪')
      }
    })
    await expect(proc.start()).rejects.toThrow(/启动超时/)
    await waitFor(() => states.includes('restarting'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(states.filter((state) => state === 'restarting')).toHaveLength(1)
  })

  it('停止后迟到的健康检查成功不会把状态改回运行中', async () => {
    let complete!: (response: Response) => void
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          complete = resolve
        })
    )
    const { proc, spawnImpl } = controlled(await freePort(), { fetchImpl })
    const started = proc.start().catch(() => {})
    await waitFor(() => fetchImpl.mock.calls.length > 0)
    await proc.stop()
    complete(new Response(JSON.stringify({ service: 'qoder', databasePath: realpathSync(FAKE) })))
    await started
    expect(proc.currentState).toBe('stopped')
    expect(spawnImpl).toHaveBeenCalledTimes(1)
  })

  it('等待钥匙串授权超过普通启动时限时保留同一个进程', async () => {
    let ready = false
    const { proc, spawnImpl, children } = controlled(await freePort(), {
      fetchImpl: async () => {
        if (!ready) throw new Error('尚未授权')
        return new Response(JSON.stringify({ service: 'qoder', databasePath: realpathSync(FAKE) }))
      }
    })
    const started = proc.start()
    await waitFor(() => children.length === 1)
    children[0].stdout!.emit('data', '[QoderStartup] keychain-access-start\n')
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(children[0].kill).not.toHaveBeenCalled()
    children[0].stdout!.emit('data', '[QoderStartup] keychain-access-ready\n')
    ready = true
    await started
    expect(spawnImpl).toHaveBeenCalledTimes(1)
    expect(proc.currentState).toBe('running')
  })

  it('钥匙串等待超时后不再自动创建授权请求', async () => {
    const { proc, states, children } = controlled(await freePort(), {
      keychainTimeoutMs: 300,
      fetchImpl: async () => {
        throw new Error('尚未授权')
      }
    })
    const rejected = expect(proc.start()).rejects.toThrow(/钥匙串超时/)
    await waitFor(() => children.length === 1)
    children[0].stdout!.emit('data', '[QoderStartup] keychain-access-start\n')
    await rejected
    expect(proc.currentState).toBe('failed')
    expect(states).not.toContain('restarting')
    expect(children[0].kill).toHaveBeenCalledTimes(1)
  })

  it('停止发生在端口检查期间也不会再创建子进程', async () => {
    const { proc, spawnImpl } = controlled(await freePort())
    const started = proc.start().catch(() => {})
    await proc.stop()
    await started
    expect(spawnImpl).not.toHaveBeenCalled()
    expect(proc.currentState).toBe('stopped')
  })

  it('钥匙串读取失败后停止自动重启，等待用户主动重试', async () => {
    const { proc, states, children } = controlled(await freePort(), {
      fetchImpl: async () => {
        throw new Error('尚未就绪')
      }
    })
    const started = proc.start()
    const rejected = expect(started).rejects.toThrow(/钥匙串/)
    await waitFor(() => children.length === 1)
    children[0].stdout!.emit('data', '[QoderStartup] keychain-access-start\n')
    children[0].stdout!.emit('data', '[QoderStartup] keychain-access-failed\n')
    Object.assign(children[0], { exitCode: 1 })
    children[0].emit('exit', 1, null)
    await rejected
    expect(proc.currentState).toBe('failed')
    expect(states).not.toContain('restarting')
  })

  it('两个服务分别健康检查，停止 AG 不影响 Kiro', async () => {
    const kiro = make(await freePort())
    const ag = make(await freePort(), { antigravity: true })
    await Promise.all([kiro.start(), ag.start()])
    expect(kiro.currentState).toBe('running')
    expect(ag.currentState).toBe('running')
    await ag.stop()
    expect(ag.currentState).toBe('stopped')
    expect(kiro.currentState).toBe('running')
    const target = kiro.target()!
    const response = await fetch(`${target.baseUrl}/store/info`, {
      headers: { 'x-api-key': target.adminApiKey }
    })
    expect(response.ok).toBe(true)
  })

  it('qoder-rs 用 --qoder-db 启动并按 qoder 身份健康检查', async () => {
    const kiro = make(await freePort())
    const qoder = make(await freePort(), { qoder: true })
    await Promise.all([kiro.start(), qoder.start()])
    expect(qoder.currentState).toBe('running')
    await qoder.stop()
    expect(kiro.currentState).toBe('running')
    const clash = make(Number(new URL(kiro.target()!.baseUrl).port), { qoder: true })
    await expect(clash.start()).rejects.toThrow(/qoder-rs/)
  })

  it('aihub-rs 用 --aihub-db 启动并按 aihub 身份健康检查', async () => {
    const aihub = make(await freePort(), { aihub: true })
    await aihub.start()
    expect(aihub.currentState).toBe('running')
    await aihub.stop()
    expect(aihub.currentState).toBe('stopped')
  })

  it('aihub-rs 按自己的钥匙串标记停止自动重启，不认 Qoder 的标记', async () => {
    const { proc, states, children } = controlled(await freePort(), {
      service: 'aihub-rs',
      fetchImpl: async () => {
        throw new Error('尚未就绪')
      }
    })
    const started = proc.start()
    const rejected = expect(started).rejects.toThrow(/AIHub 读取系统钥匙串失败/)
    await waitFor(() => children.length === 1)
    // 别的服务的标记不影响 AIHub
    children[0].stdout!.emit('data', '[QoderStartup] keychain-access-failed\n')
    children[0].stdout!.emit('data', '[AihubStartup] keychain-access-start\n')
    await waitFor(() => states.length > 1)
    children[0].stdout!.emit('data', '[AihubStartup] keychain-access-failed\n')
    Object.assign(children[0], { exitCode: 1 })
    children[0].emit('exit', 1, null)
    await rejected
    expect(proc.currentState).toBe('failed')
    expect(states).not.toContain('restarting')
  })

  it('AG 端口冲突时 Kiro 仍可运行，错误明确标识 antigravity-rs', async () => {
    const kiro = make(await freePort())
    await kiro.start()
    const ag = make(Number(new URL(kiro.target()!.baseUrl).port), { antigravity: true })
    await expect(ag.start()).rejects.toThrow(/antigravity-rs/)
    expect(kiro.currentState).toBe('running')
  })

  it('启动后健康检查通过，stop 后不再重启', async () => {
    const port = await freePort()
    const states: KiroRsState[] = []
    const proc = make(port, { states })
    await proc.start()
    expect(proc.currentState).toBe('running')
    expect(proc.target()?.baseUrl).toBe(`http://127.0.0.1:${port}/api/admin`)
    await proc.stop()
    expect(proc.currentState).toBe('stopped')
    expect(await checkPortFree('127.0.0.1', port)).toBe(true)
    expect(states).toEqual(['starting', 'running', 'stopped'])
  })

  it('意外退出后按退避自动重启', async () => {
    const port = await freePort()
    const proc = make(port)
    await proc.start()
    const child = (proc as unknown as { child: { pid: number } }).child
    process.kill(child.pid, 'SIGKILL')
    await waitFor(() => proc.currentState === 'restarting')
    await waitFor(() => proc.currentState === 'running')
    expect((proc as unknown as { child: { pid: number } }).child.pid).not.toBe(child.pid)
  })

  it('启动失败后按退避重试，端口释放后恢复', async () => {
    const port = await freePort()
    const blocker: Server = createServer()
    await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
    const proc = make(port)
    await expect(proc.start()).rejects.toThrow(/已被占用/)
    await new Promise<void>((r) => blocker.close(() => r()))
    await waitFor(() => proc.currentState === 'running')
  })

  it('端口已被占用时拒绝启动，不起第二个', async () => {
    const port = await freePort()
    const blocker: Server = createServer()
    await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()))
    try {
      await expect(make(port).start()).rejects.toThrow(/已被占用/)
    } finally {
      blocker.close()
    }
  })

  it('打开的账号库与 proxy 不是同一个时拒绝', async () => {
    const port = await freePort()
    await expect(make(port, { dbId: 'other-db' }).start()).rejects.toThrow(/不是同一个/)
  })

  it('父进程关闭 stdin（被强杀的效果）时子进程自行退出', async () => {
    const port = await freePort()
    const proc = make(port)
    await proc.start()
    const child = (
      proc as unknown as { child: { stdin: { end(): void }; exitCode: number | null } }
    ).child
    ;(proc as unknown as { stopping: boolean }).stopping = true // 避免触发自动重启
    child.stdin.end()
    await waitFor(() => child.exitCode !== null)
    expect(child.exitCode).toBe(0)
  })
})
