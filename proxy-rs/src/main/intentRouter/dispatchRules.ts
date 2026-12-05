/**
 * 策略表 → 全局规则里的派发表。
 *
 * 主代理按全局规则（@AI/rules/auto-subagents.md）自己判断派发，执行者、模型、强度与条件
 * 以 Proxy RS 策略表为唯一来源：策略表一变，就重写规则文件里两个标记之间的表格，
 * 再跑同目录的 sync.sh 同步到各宿主。标记以外的正文不动。
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  orcaLaunchPreferences,
  type IntentDispatchRulesStatus,
  type IntentPolicy
} from '../../shared/intentRouter'
import { shellQuote } from './advice'

export const DISPATCH_RULES_FILE = join(
  homedir(),
  'cache',
  'sparrow-doc',
  '@AI',
  'rules',
  'auto-subagents.md'
)
export const DISPATCH_TABLE_BEGIN = '<!-- proxy-rs:dispatch-table:begin -->'
export const DISPATCH_TABLE_END = '<!-- proxy-rs:dispatch-table:end -->'
const SYNC_SCRIPT = 'sync.sh'
const SYNC_TIMEOUT_MS = 60_000
const ERROR_TAIL_CHARS = 300

function cell(text: string): string {
  return text
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()
}

/** 说明只取第一句：完整说明写给识别模型，规则里留类别边界就够了 */
function firstSentence(text: string): string {
  return text.split(/(?<=。)/)[0].trim()
}

function launchArgs(item: IntentPolicy): string {
  const { model, effort } = orcaLaunchPreferences(item.agent, item.model, item.effort)
  const parts = [`--agent ${item.agent}`]
  if (model) parts.push(`--model ${shellQuote(model)}`)
  if (model && effort) parts.push(`--effort ${effort}`)
  return parts.join(' ')
}

export function renderDispatchTable(intents: IntentPolicy[]): string {
  const rows = intents.map(
    (item) =>
      `| **${cell(item.label)}**：${cell(firstSentence(item.description))} | \`${launchArgs(item)}\` | ${cell(item.note) || '—'} |`
  )
  return [
    '> 这张表由 Proxy RS 意图路由页的策略表自动生成。换执行者、模型、强度或条件请在策略表里改，手改这一段会被覆盖。',
    '',
    '| 任务 | 派发参数 | 条件 |',
    '|---|---|---|',
    ...rows
  ].join('\n')
}

/** 替换两个标记之间的内容；找不到成对标记时返回 null */
export function replaceDispatchTable(text: string, table: string): string | null {
  const begin = text.indexOf(DISPATCH_TABLE_BEGIN)
  const end = text.indexOf(DISPATCH_TABLE_END)
  if (begin < 0 || end < begin) return null
  return `${text.slice(0, begin + DISPATCH_TABLE_BEGIN.length)}\n${table}\n${text.slice(end)}`
}

export type RunSync = (script: string, cwd: string) => Promise<void>

const runSyncScript: RunSync = (script, cwd) =>
  new Promise((resolve, reject) => {
    execFile('/bin/bash', [script], { cwd, timeout: SYNC_TIMEOUT_MS }, (error, _stdout, stderr) => {
      if (!error) return resolve()
      const detail = (stderr || error.message).trim().slice(-ERROR_TAIL_CHARS)
      reject(new Error(detail))
    })
  })

/**
 * 表格没变时不跑 sync.sh；force（App 启动、上次同步失败）时照跑，
 * 免得规则文件已写好但各宿主没同步的状态一直留着。
 */
export async function syncDispatchRules(
  file: string,
  intents: IntentPolicy[],
  now: number,
  force: boolean,
  runSync: RunSync = runSyncScript
): Promise<IntentDispatchRulesStatus> {
  const result = (
    state: IntentDispatchRulesStatus['state'],
    message: string | null
  ): IntentDispatchRulesStatus => ({ file, state, at: now, message })
  if (!existsSync(file)) return result('missing', '规则文件不存在')
  const text = readFileSync(file, 'utf8')
  const next = replaceDispatchTable(text, renderDispatchTable(intents))
  if (next === null) return result('failed', '规则文件里没有派发表标记')
  if (next === text && !force) return result('synced', null)
  if (next !== text) writeFileSync(file, next)
  try {
    await runSync(join(dirname(file), SYNC_SCRIPT), dirname(file))
  } catch (error) {
    return result('failed', `规则已写入，但 ${SYNC_SCRIPT} 失败：${(error as Error).message}`)
  }
  return result('synced', null)
}
