import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter } from 'node:path'
import {
  INTENT_EVOLVE_TAG_PATTERN,
  INTENT_TAG_PATTERN,
  type IntentAgent,
  type IntentDispatchStatus,
  orcaLaunchPreferences
} from '../../shared/intentRouter'

/** Orca 自带的 CLI；App 主进程的 PATH 里通常没有它 */
const ORCA_BUNDLED_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
const ORCA_TIMEOUT_MS = 20_000
/** 一次同步最多翻这么多个 Run，旧 Run 里的任务早已结束 */
const ORCA_RUN_SCAN_LIMIT = 30

export interface OrcaTask {
  taskId: string
  title: string
  status: string
  /** 所在 Orca Run ID（由 run-list / task-list 原生返回） */
  runId?: string
  /** 任务上直接可得的 dispatchId（上游有该字段才填，绝不伪造） */
  dispatchId?: string
  /** 上游有该字段才填：重试/续发的前序 dispatchId */
  retryOf?: string
  /** 上游有该字段才填：父任务 ID */
  parentTaskId?: string
  /** 上游有该字段才填：执行者与模型 */
  agent?: IntentAgent
  model?: string
  /** [ir:<id>] 里的识别事件 id，或 [ir-evolve:<id>] 里的进化 id；标题没有标记时没有 */
  tag?: string
  evolve?: boolean
  /** worker 的 worker_done 回报（标题 + 正文）；还没回报时没有 */
  report?: string
  /** worker_done 结构化 outcome（succeeded / failed），上游存在才填 */
  outcome?: string
  /** 任务说明 */
  spec?: string
  /** 创建任务的终端（ORCA_TERMINAL_HANDLE），结构化会话可能为 null/缺失 */
  creator?: string
  /** 创建任务的窗格键，结构化会话可能为 null/缺失 */
  creatorPane?: string
  createdAt?: number
  /** 任务在 Orca 里结束（完成、失败或取消）的时间；还没结束时没有 */
  completedAt?: number
}

export interface OrcaClient {
  available(): boolean
  /** 最近若干个 Run 里的全部任务 */
  listTasks(): Promise<OrcaTask[]>
  listWorktrees(): Promise<string[]>
  startWorker(options: {
    worktree: string
    agent: IntentAgent
    model: string
    effort: string
    title: string
    specFile: string
  }): Promise<{ taskId: string | null; dispatchId: string | null }>
}

/** Orca 任务状态 → 派发结果；还在跑的返回 null */
export function dispatchStatusFromTask(status: string): IntentDispatchStatus | null {
  if (status === 'completed' || status === 'succeeded') return 'succeeded'
  if (status === 'failed' || status === 'canceled' || status === 'cancelled') return 'failed'
  if (status === 'blocked') return 'stuck'
  return null
}

export function parseTaggedTitle(title: string): { tag: string; evolve: boolean } | null {
  const evolve = INTENT_EVOLVE_TAG_PATTERN.exec(title)
  if (evolve) return { tag: evolve[1], evolve: true }
  const plain = INTENT_TAG_PATTERN.exec(title)
  return plain ? { tag: plain[1], evolve: false } : null
}

type Json = Record<string, unknown>

/** task-list --full 里的 result 是 JSON 字符串：取 worker 回报的标题、正文与 outcome */
function reportInfoOf(result: unknown): { report?: string; outcome?: string } {
  if (typeof result !== 'string' || !result.trim()) return {}
  let parsed: Json
  try {
    parsed = JSON.parse(result) as Json
  } catch {
    return {}
  }
  const text = [parsed.subject, parsed.body]
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .join('\n\n')
  const outcome =
    typeof parsed.outcome === 'string' && parsed.outcome.trim() ? parsed.outcome.trim() : undefined
  return { ...(text ? { report: text } : {}), ...(outcome ? { outcome } : {}) }
}

function pickString(record: Json, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

/** Orca 的 created_at 是不带时区的 UTC 时间（SQLite datetime）；带时区的 ISO 照常解析 */
export function parseOrcaTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const text = value.trim()
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(' ', 'T')}Z`
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : undefined
}

function asArray(value: unknown, key: string): Json[] {
  if (Array.isArray(value)) return value as Json[]
  const inner = (value as Json | null)?.[key]
  return Array.isArray(inner) ? (inner as Json[]) : []
}

export class OrcaCli implements OrcaClient {
  constructor(private readonly binary: string | null = OrcaCli.resolve()) {}

  static resolve(): string | null {
    if (existsSync(ORCA_BUNDLED_CLI)) return ORCA_BUNDLED_CLI
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      const candidate = `${dir}/orca`
      if (dir && existsSync(candidate)) return candidate
    }
    return null
  }

  available(): boolean {
    return this.binary !== null
  }

  private run(args: string[]): Promise<Json> {
    const binary = this.binary
    if (!binary) return Promise.reject(new Error('没有找到 Orca CLI'))
    return new Promise((resolve, reject) => {
      execFile(
        binary,
        [...args, '--json'],
        {
          timeout: ORCA_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
          // 只认本机 Orca：不继承宿主里可能残留的配对环境
          env: { ...process.env, ORCA_ENVIRONMENT: '', ORCA_PAIRING_CODE: '' }
        },
        (error, stdout) => {
          let parsed: Json | null = null
          try {
            parsed = JSON.parse(stdout) as Json
          } catch {
            parsed = null
          }
          if (parsed && parsed.ok === false) {
            const detail =
              (parsed.error as Json | undefined)?.message ?? JSON.stringify(parsed.error)
            reject(new Error(`Orca 报错：${String(detail).slice(0, 300)}`))
            return
          }
          if (error && !parsed) {
            reject(new Error(`Orca 调用失败：${error.message.slice(0, 300)}`))
            return
          }
          resolve(((parsed?.result as Json | undefined) ?? parsed ?? {}) as Json)
        }
      )
    })
  }

  async listTasks(): Promise<OrcaTask[]> {
    const runs = asArray(
      await this.run(['orchestration', 'run-list', '--environment', 'local']),
      'runs'
    )
    const result: OrcaTask[] = []
    for (const run of runs.slice(0, ORCA_RUN_SCAN_LIMIT)) {
      if (typeof run.id !== 'string') continue
      let tasks: Json[]
      try {
        tasks = asArray(
          await this.run([
            'orchestration',
            'task-list',
            '--environment',
            'local',
            '--run',
            run.id,
            '--full'
          ]),
          'tasks'
        )
      } catch {
        continue
      }
      for (const task of tasks) {
        if (typeof task.id !== 'string') continue
        // --full 的标题字段叫 task_title，简要视图叫 title
        const raw = task.task_title ?? task.title
        const title = typeof raw === 'string' ? raw : ''
        const createdAt = parseOrcaTime(task.created_at)
        const completedAt = parseOrcaTime(task.completed_at)
        const { report, outcome } = reportInfoOf(task.result)
        const dispatchId = pickString(task, [
          'dispatch_id',
          'dispatchId',
          'active_dispatch_id',
          'latest_dispatch_id'
        ])
        const retryOf = pickString(task, ['retry_of', 'retryOf'])
        const parentTaskId = pickString(task, ['parent_task_id', 'parentTaskId'])
        const creator = pickString(task, ['created_by_terminal_handle'])
        const creatorPane = pickString(task, ['created_by_pane_key', 'created_by_pane'])
        const rawAgent = pickString(task, ['agent', 'worker_agent'])
        const agent =
          rawAgent === 'antigravity' ||
          rawAgent === 'codex' ||
          rawAgent === 'claude' ||
          rawAgent === 'cursor'
            ? rawAgent
            : undefined
        const model = pickString(task, ['model', 'worker_model'])
        result.push({
          taskId: task.id,
          title,
          status: typeof task.status === 'string' ? task.status : '',
          runId: run.id,
          ...parseTaggedTitle(title),
          ...(dispatchId ? { dispatchId } : {}),
          ...(retryOf ? { retryOf } : {}),
          ...(parentTaskId ? { parentTaskId } : {}),
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
          ...(report ? { report } : {}),
          ...(outcome ? { outcome } : {}),
          ...(typeof task.spec === 'string' ? { spec: task.spec } : {}),
          ...(creator ? { creator } : {}),
          ...(creatorPane ? { creatorPane } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(completedAt !== undefined ? { completedAt } : {})
        })
      }
    }
    return result
  }

  async listWorktrees(): Promise<string[]> {
    const result = await this.run(['worktree', 'list'])
    return asArray(result, 'worktrees')
      .map((item) => item.path)
      .filter((path): path is string => typeof path === 'string' && path.length > 0)
  }

  async startWorker(options: {
    worktree: string
    agent: IntentAgent
    model: string
    effort: string
    title: string
    specFile: string
  }): Promise<{ taskId: string | null; dispatchId: string | null }> {
    const args = [
      'orchestration',
      'worker-start',
      '--environment',
      'local',
      '--worktree',
      `path:${options.worktree}`,
      '--agent',
      options.agent,
      '--task-title',
      options.title,
      '--spec-file',
      options.specFile
    ]
    const { model, effort } = orcaLaunchPreferences(options.agent, options.model, options.effort)
    if (model) args.push('--model', model)
    if (model && effort) args.push('--effort', effort)
    const result = await this.run(args)
    const pick = (key: string, nested: string): string | null => {
      const direct = result[key]
      if (typeof direct === 'string') return direct
      const inner = (result[nested] as Json | undefined)?.id
      return typeof inner === 'string' ? inner : null
    }
    return { taskId: pick('taskId', 'task'), dispatchId: pick('dispatchId', 'dispatch') }
  }
}
