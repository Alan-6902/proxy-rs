/**
 * 本机 JEV 预判：常驻 JEV-9B（MLX 8 位）子进程，一条消息约 0.8–1.5 s 给出各意图的概率。
 *
 * - 环境与模型在 <意图路由目录>/jev/{.venv,model}，由 resources/intent-router/jev/prepare.py 准备；
 *   缺任一项时状态为 missing，不拉起
 * - 只监听 127.0.0.1，请求带每次启动随机生成的令牌
 * - 防孤儿：stdin 管道，proxy 结束时系统关闭管道，服务读到 EOF 自行退出
 * - 意外退出按退避重启；主动 stop 不重启
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import {
  INTENT_OTHER,
  type IntentJevState,
  type IntentJevStatus,
  type IntentPolicy
} from '../../shared/intentRouter'

export const JEV_DIR = 'jev'
const JEV_PYTHON = join('.venv', 'bin', 'python')
const JEV_MODEL = 'model'
const READY_LINE = 'JEV ready'
const TOKEN_HEADER = 'x-jev-token'
const CHOOSE_PATH = '/v1/choose'
const TOKEN_BYTES = 24
/** 模型按需映射，实测 1.5 s 就绪；冷盘读 10 GB 时留足余量 */
const START_TIMEOUT_MS = 180_000
const STOP_GRACE_MS = 3_000
const INITIAL_BACKOFF_MS = 2_000
const MAX_BACKOFF_MS = 5 * 60_000
const STABLE_RUN_MS = 60_000
const STDERR_TAIL_CHARS = 400
/** 单次预判超时：识别模型是并行发出的，超时只是不再等 JEV */
export const JEV_REQUEST_TIMEOUT_MS = 4_000
/** 模板里的选项字母只有 16 个 */
export const JEV_MAX_OPTIONS = 16
const STATE_PROMPT_CHARS = 1_000
const FALLBACK_DESCRIPTION_CHARS = 40

/** 内置意图的短描述：实测选项越短越快，准确率不降 */
export const JEV_OPTION_TEXT: Record<string, string> = {
  diagnose: '根因诊断：查未知故障、偶发错误或性能问题的原因',
  impact: '影响分析：只读梳理调用链、上下游和受影响范围',
  architecture: '架构方案：比较方案、定迁移与回滚步骤',
  review: '深度评审：审查改动的正确性、并发与契约风险',
  explain: '解释实现：讲清某段代码或某个功能怎么工作',
  implement: '功能实现：按需求修改或新增功能',
  unittest: '编写测试：新增、修复或完善测试代码',
  runChecks: '运行检查：跑构建、lint、测试并报告结果',
  tidy: '整理文字：总结讨论、写提交说明或交接清单',
  desktopGui: '桌面操作：需要操控桌面应用的界面'
}

/** 「其他」拆成 4 项，概率合并：一项笼统的兜底项会把对话中途的追问分走 */
export const JEV_OTHER_OPTIONS = [
  '确认或继续（好的、可以、继续、就这样）',
  '追问或质疑上一轮的结果',
  '单步配置、切换、开关等一句话就能做完的操作',
  '闲聊或简单问答'
]

export interface JevOptions {
  ids: string[]
  texts: string[]
}

function optionText(policy: IntentPolicy): string {
  const known = JEV_OPTION_TEXT[policy.id]
  if (known) return known
  const first = policy.description.split(/[。；\n]/)[0].trim()
  return first ? `${policy.label}：${first.slice(0, FALLBACK_DESCRIPTION_CHARS)}` : policy.label
}

/** 意图表 → 选项；放不进 16 个字母时返回 null（不做本机预判） */
export function jevOptions(intents: IntentPolicy[]): JevOptions | null {
  const own = intents.filter((item) => item.id !== INTENT_OTHER)
  if (own.length + JEV_OTHER_OPTIONS.length > JEV_MAX_OPTIONS) return null
  return {
    ids: [...own.map((item) => item.id), ...JEV_OTHER_OPTIONS.map(() => INTENT_OTHER)],
    texts: [...own.map(optionText), ...JEV_OTHER_OPTIONS]
  }
}

/** 给 JEV 的 state：带上一轮回复末尾时，对话中途的追问才分得清 */
export function jevState(prompt: string, context: string | undefined): string {
  const message = prompt.slice(0, STATE_PROMPT_CHARS)
  if (context === undefined) return message
  const tail = context || '（这是会话的第一条消息）'
  return `上一轮助手回复（末尾）：${tail}\n\n用户这一轮的消息：${message}`
}

/** 同一意图的多个选项概率相加，取最大的一项 */
export function jevTop(ids: string[], probs: number[]): { intent: string; probability: number } {
  const merged = new Map<string, number>()
  ids.forEach((id, index) => merged.set(id, (merged.get(id) ?? 0) + (probs[index] ?? 0)))
  let intent = INTENT_OTHER
  let probability = -1
  for (const [id, value] of merged) {
    if (value > probability) {
      intent = id
      probability = value
    }
  }
  return { intent, probability: Math.max(0, Math.min(1, probability)) }
}

export interface JevChoice {
  probs: number[]
  ms: number
}

/** 服务层用到的 JEV 接口；测试可换成假的 */
export type JevClient = Pick<JevProcess, 'ready' | 'status' | 'apply' | 'stop' | 'choose'>

export interface JevProcessOptions {
  /** App 内置的 server.py；开发期或测试可为 null */
  serverScript: string | null
  /** <意图路由目录>/jev */
  homeDir: string
  log?: (message: string) => void
  spawnImpl?: typeof spawn
}

export class JevProcess {
  private child: ChildProcess | null = null
  private state: IntentJevState = 'off'
  private detail: string | null = null
  private token = ''
  private port = 0
  private wanted = false
  private backoffMs = INITIAL_BACKOFF_MS
  private startedAt = 0
  private startTimer: NodeJS.Timeout | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private stderrTail = ''

  constructor(private readonly options: JevProcessOptions) {}

  status(): IntentJevStatus {
    return { state: this.state, detail: this.detail }
  }

  get ready(): boolean {
    return this.state === 'ready'
  }

  /** 按配置开关：开着且端口没变就不动 */
  async apply(enabled: boolean, port: number): Promise<void> {
    if (!enabled) {
      await this.stop()
      this.setState('off', null)
      return
    }
    if (this.wanted && this.port === port && this.state !== 'missing') return
    await this.stop()
    this.port = port
    this.wanted = true
    this.backoffMs = INITIAL_BACKOFF_MS
    this.launch()
  }

  async stop(): Promise<void> {
    this.wanted = false
    this.clearTimers()
    const child = this.child
    this.child = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
      child.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      child.kill('SIGTERM')
    })
  }

  choose(state: string, options: string[], timeoutMs = JEV_REQUEST_TIMEOUT_MS): Promise<JevChoice> {
    if (!this.ready) return Promise.reject(new Error('本机 JEV 未就绪'))
    const body = JSON.stringify({ state, options })
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: this.port,
          path: CHOOSE_PATH,
          method: 'POST',
          timeout: timeoutMs,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            [TOKEN_HEADER]: this.token
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            if (res.statusCode !== 200) return reject(new Error(`JEV HTTP ${res.statusCode}`))
            try {
              const parsed = JSON.parse(raw) as Partial<JevChoice>
              if (!Array.isArray(parsed.probs) || parsed.probs.length !== options.length)
                return reject(new Error('JEV 返回的概率个数不对'))
              resolve({ probs: parsed.probs.map(Number), ms: Number(parsed.ms) || 0 })
            } catch {
              reject(new Error('JEV 返回的不是 JSON'))
            }
          })
          res.on('error', reject)
        }
      )
      req.on('timeout', () => req.destroy(new Error(`JEV 超时（${timeoutMs} ms）`)))
      req.on('error', reject)
      req.end(body)
    })
  }

  private log(message: string): void {
    this.options.log?.(`[IntentRouter/JEV] ${message}`)
  }

  private setState(state: IntentJevState, detail: string | null): void {
    if (state !== this.state || detail !== this.detail) {
      if (state !== 'starting') this.log(detail ? `${state}：${detail}` : state)
    }
    this.state = state
    this.detail = detail
  }

  private clearTimers(): void {
    if (this.startTimer) clearTimeout(this.startTimer)
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.startTimer = null
    this.restartTimer = null
  }

  private launch(): void {
    const python = join(this.options.homeDir, JEV_PYTHON)
    const model = join(this.options.homeDir, JEV_MODEL)
    const script = this.options.serverScript
    const missing = [
      !script || !existsSync(script) ? '服务脚本' : '',
      existsSync(python) ? '' : python,
      existsSync(join(model, 'head.safetensors')) ? '' : model
    ].filter(Boolean)
    if (missing.length || !script) {
      this.wanted = false
      this.setState('missing', `缺少 ${missing.join('、')}`)
      return
    }
    this.token = randomBytes(TOKEN_BYTES).toString('hex')
    this.stderrTail = ''
    this.startedAt = Date.now()
    this.setState('starting', null)
    const child = (this.options.spawnImpl ?? spawn)(
      python,
      ['-I', script, '--model', model, '--port', String(this.port)],
      {
        cwd: this.options.homeDir,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: process.env.HOME ?? '',
          JEV_TOKEN: this.token,
          // 模型和分词器都在本地目录，不许联网
          HF_HUB_OFFLINE: '1',
          TRANSFORMERS_OFFLINE: '1'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )
    this.child = child
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child === child && chunk.toString('utf8').includes(READY_LINE)) {
        if (this.startTimer) clearTimeout(this.startTimer)
        this.startTimer = null
        this.setState('ready', null)
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS)
    })
    child.on('error', (error) => this.onExit(child, `无法启动：${error.message}`))
    child.on('exit', (code, signal) => this.onExit(child, `退出（${signal ?? `退出码 ${code}`}）`))
    this.startTimer = setTimeout(() => {
      if (this.child !== child || this.state === 'ready') return
      this.log(`启动超过 ${START_TIMEOUT_MS / 1000} s，结束进程`)
      child.kill('SIGKILL')
    }, START_TIMEOUT_MS)
    this.startTimer.unref?.()
  }

  private onExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return
    this.child = null
    if (this.startTimer) clearTimeout(this.startTimer)
    this.startTimer = null
    if (!this.wanted) return
    const tail = this.stderrTail.trim().split('\n').pop() ?? ''
    this.setState('failed', tail ? `${reason}：${tail}` : reason)
    if (Date.now() - this.startedAt > STABLE_RUN_MS) this.backoffMs = INITIAL_BACKOFF_MS
    const delay = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.wanted) this.launch()
    }, delay)
    this.restartTimer.unref?.()
  }
}
