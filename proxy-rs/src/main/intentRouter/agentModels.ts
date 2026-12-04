import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  INTENT_AGENTS,
  INTENT_EFFORTS,
  orcaAllowsEffort,
  type IntentAgent,
  type IntentAgentCatalog,
  type IntentAgentModel
} from '../../shared/intentRouter'

/**
 * 各执行者本机可用的模型与强度。Orca 只透传 --model/--effort，不提供清单，
 * 所以按各家自己的来源读：
 * - antigravity：`agy models`，强度编码在 id 末尾（gemini-4-neon-xhigh）；
 * - cursor：`cursor-agent models`，强度同样写在 id 里，不能单独指定；
 * - codex：config.toml 的 model_catalog_json，每个模型带 supported_reasoning_levels；
 * - claude：settings.json 的 modelPicker，强度取 CLI 支持的档位，再按 Magpie 的 modelEfforts 收窄。
 */

const CLI_TIMEOUT_MS = 20_000
/** 探测结果缓存时长：agy 的清单由服务端下发，会变 */
export const AGENT_MODELS_TTL_MS = 10 * 60_000
/** Claude Code CLI 的 --effort 档位 */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
/** 去掉空串的强度全集，按从低到高排序用 */
const EFFORT_ORDER = INTENT_EFFORTS.filter(Boolean) as string[]
const EFFORT_SUFFIX = new RegExp(`^(.+)-(${EFFORT_ORDER.join('|')})$`)

function sortEfforts(efforts: Iterable<string>): string[] {
  return [...new Set(efforts)]
    .filter((item) => EFFORT_ORDER.includes(item))
    .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))
}

/** `agy models` 的输出：`<id>\t<名称>`；同一基础模型的各档合并成一项 */
export function parseAgyModels(text: string): IntentAgentModel[] {
  const byBase = new Map<string, { label: string; efforts: string[] }>()
  for (const line of text.split('\n')) {
    const [id, label = ''] = line.split('\t').map((part) => part.trim())
    if (!id || !label) continue
    const match = EFFORT_SUFFIX.exec(id)
    const base = match ? match[1] : id
    const entry = byBase.get(base) ?? {
      label: match ? label.replace(/\s*\([^)]*\)\s*$/, '') : label,
      efforts: []
    }
    if (match) entry.efforts.push(match[2])
    byBase.set(base, entry)
  }
  return [...byBase.entries()].map(([id, entry]) => ({
    id,
    label: entry.label,
    efforts: sortEfforts(entry.efforts)
  }))
}

/** `cursor-agent models` 的输出：`<id> - <名称>`；强度在 id 里，不单独给 */
export function parseCursorModels(text: string): IntentAgentModel[] {
  const models: IntentAgentModel[] = []
  for (const line of text.split('\n')) {
    const match = /^([\w.[\]=,:-]+) - (.+)$/.exec(line.trim())
    if (match && match[1] !== 'auto')
      models.push({ id: match[1], label: match[2].trim(), efforts: [] })
  }
  return models
}

/** Codex 模型目录（JSON）：只取会出现在选择器里的模型 */
export function parseCodexCatalog(raw: string): IntentAgentModel[] {
  const parsed = JSON.parse(raw) as { models?: unknown }
  if (!Array.isArray(parsed.models)) return []
  const models: IntentAgentModel[] = []
  for (const item of parsed.models as Array<Record<string, unknown>>) {
    if (typeof item?.slug !== 'string' || item.visibility === 'hide') continue
    const levels = Array.isArray(item.supported_reasoning_levels)
      ? (item.supported_reasoning_levels as Array<{ effort?: unknown }>)
          .map((level) => level?.effort)
          .filter((effort): effort is string => typeof effort === 'string')
      : []
    models.push({
      id: item.slug,
      label: typeof item.display_name === 'string' ? item.display_name : item.slug,
      efforts: sortEfforts(levels)
    })
  }
  return models
}

/**
 * Claude Code 的模型选择器（settings.json 的 modelPicker.options）。
 * 强度：Magpie 的 modelEfforts 给了这个模型就按它，否则用 CLI 的全部档位。
 */
export function parseClaudePicker(
  settingsRaw: string,
  modelEfforts: Record<string, unknown> = {}
): IntentAgentModel[] {
  const settings = JSON.parse(settingsRaw) as { modelPicker?: { options?: unknown } }
  const options = settings.modelPicker?.options
  if (!Array.isArray(options)) return []
  const models: IntentAgentModel[] = []
  for (const option of options as Array<Record<string, unknown>>) {
    if (typeof option?.model !== 'string' || !option.model) continue
    // 「[1m]」之类是上下文窗口标记，Magpie 的强度表按去掉它的 id 记
    const offered = modelEfforts[option.model.replace(/\[[^\]]*\]$/, '')]
    const efforts = Array.isArray(offered)
      ? CLAUDE_EFFORTS.filter((effort) => offered.includes(effort))
      : CLAUDE_EFFORTS
    models.push({
      id: option.model,
      label: typeof option.label === 'string' && option.label ? option.label : option.model,
      efforts
    })
  }
  return models
}

/** config.toml 顶层的 model_catalog_json；没配就用 Codex 自己的缓存 */
export function codexCatalogPath(configToml: string, home: string): string {
  for (const line of configToml.split('\n')) {
    if (/^\s*\[/.test(line)) break
    const match = /^\s*model_catalog_json\s*=\s*"([^"]+)"/.exec(line)
    if (match) return match[1].replace(/^~(?=\/)/, home)
  }
  return join(home, '.codex', 'models_cache.json')
}

export interface AgentModelSources {
  home: string
  /** 执行 CLI 并返回 stdout；测试时替换 */
  runCli: (binary: string, args: string[]) => Promise<string>
  readText: (path: string) => string
  findBinary: (name: string) => string | null
}

function defaultFindBinary(home: string): (name: string) => string | null {
  return (name) => {
    const dirs = [join(home, '.local', 'bin'), ...(process.env.PATH ?? '').split(delimiter)]
    for (const dir of dirs) {
      const candidate = join(dir, name)
      if (dir && existsSync(candidate)) return candidate
    }
    return null
  }
}

export function defaultAgentModelSources(home = homedir()): AgentModelSources {
  return {
    home,
    readText: (path) => readFileSync(path, 'utf8'),
    findBinary: defaultFindBinary(home),
    runCli: (binary, args) =>
      new Promise((resolve, reject) => {
        execFile(
          binary,
          args,
          {
            timeout: CLI_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, HOME: home }
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout))
        )
      })
  }
}

async function probe(agent: IntentAgent, sources: AgentModelSources): Promise<IntentAgentCatalog> {
  const { home } = sources
  const cli = async (name: string): Promise<{ binary: string; text: string }> => {
    const binary = sources.findBinary(name)
    if (!binary) throw new Error(`没有找到 ${name}`)
    return { binary, text: await sources.runCli(binary, ['models']) }
  }
  switch (agent) {
    case 'antigravity': {
      const { text } = await cli('agy')
      return { agent, models: parseAgyModels(text), source: 'agy models', error: null }
    }
    case 'cursor': {
      const { text } = await cli('cursor-agent')
      return { agent, models: parseCursorModels(text), source: 'cursor-agent models', error: null }
    }
    case 'codex': {
      const configPath = join(home, '.codex', 'config.toml')
      const config = existsSync(configPath) ? sources.readText(configPath) : ''
      const path = codexCatalogPath(config, home)
      return { agent, models: parseCodexCatalog(sources.readText(path)), source: path, error: null }
    }
    case 'claude': {
      const path = join(home, '.claude', 'settings.json')
      const magpiePath = join(home, '.config', 'magpie', 'settings.json')
      let efforts: Record<string, unknown> = {}
      try {
        const magpie = JSON.parse(sources.readText(magpiePath)) as { modelEfforts?: unknown }
        if (magpie.modelEfforts && typeof magpie.modelEfforts === 'object')
          efforts = magpie.modelEfforts as Record<string, unknown>
      } catch {
        // 没装 Magpie 或读不到：用 CLI 的全部档位
      }
      return {
        agent,
        models: parseClaudePicker(sources.readText(path), efforts),
        source: path,
        error: null
      }
    }
  }
}

/** 按执行者缓存探测结果；单个执行者失败不影响其它 */
export class AgentModelCatalog {
  private cache: { at: number; data: IntentAgentCatalog[] } | null = null
  private pending: Promise<IntentAgentCatalog[]> | null = null

  constructor(
    private readonly sources: AgentModelSources = defaultAgentModelSources(),
    private readonly now: () => number = Date.now
  ) {}

  list(refresh = false): Promise<IntentAgentCatalog[]> {
    if (!refresh && this.cache && this.now() - this.cache.at < AGENT_MODELS_TTL_MS)
      return Promise.resolve(this.cache.data)
    if (this.pending) return this.pending
    this.pending = Promise.all(
      INTENT_AGENTS.map((agent) =>
        probe(agent, this.sources)
          // 只给 Orca 放行的强度，免得选了派发时才被拒
          .then((catalog) => ({
            ...catalog,
            models: catalog.models.map((model) => ({
              ...model,
              efforts: model.efforts.filter((effort) => orcaAllowsEffort(agent, effort))
            }))
          }))
          .catch(
            (error: Error): IntentAgentCatalog => ({
              agent,
              models: [],
              source: '',
              error: error.message.split('\n')[0]
            })
          )
      )
    )
      .then((data) => {
        this.cache = { at: this.now(), data }
        return data
      })
      .finally(() => {
        this.pending = null
      })
    return this.pending
  }
}
