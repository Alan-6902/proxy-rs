import type { AgCatalogModel } from '../types/api'

export type ThinkingMode = 'standard' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'thinking' | 'tiered'

interface ModeMeta {
  suffix: string
  label: string
  rank: number
}

/** 固定思考模式定义：不将 -lite / -image / -pro 等独立型号误拆成思考档位 */
const THINKING_MODES: Record<Exclude<ThinkingMode, 'standard'>, ModeMeta> = {
  low: { suffix: '-low', label: '低', rank: 1 },
  medium: { suffix: '-medium', label: '中', rank: 2 },
  high: { suffix: '-high', label: '高', rank: 3 },
  thinking: { suffix: '-thinking', label: '思考', rank: 3 },
  xhigh: { suffix: '-xhigh', label: '极高', rank: 4 },
  max: { suffix: '-max', label: '最高', rank: 5 },
  tiered: { suffix: '-tiered', label: '自动', rank: 6 },
}

const STANDARD_MODE_LABEL = '标准'
const MODE_TITLE_SUFFIX = /\s*\((?:Low|Medium|High|XHigh|Extra High|Max|Thinking|Tiered)\)\s*$/i

/** 上游偶发把 2.5 系列错标成 3.5 Flash Lite 时的准确名称兜底 */
const BASE_DISPLAY_OVERRIDES: Record<string, string> = {
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
}

export interface ParsedModelVariant {
  baseId: string
  mode: ThinkingMode | null
  modeLabel: string | null
  rank: number
}

export interface AgModelVariant {
  id: string
  upstreamModelId: string
  mode: ThinkingMode
  modeLabel: string
  rank: number
  isFallback: boolean
  displayName: string
}

export interface AgModelGroup {
  baseId: string
  displayName: string
  contextWindow: number
  accountIds: number[]
  variants: AgModelVariant[]
}

/** 拆分模型 ID 的基础名与思考档位后缀 */
export function parseModelVariant(id: string): ParsedModelVariant {
  const lower = id.toLowerCase()
  for (const [mode, meta] of Object.entries(THINKING_MODES) as [Exclude<ThinkingMode, 'standard'>, ModeMeta][]) {
    if (lower.endsWith(meta.suffix) && id.length > meta.suffix.length) {
      return {
        baseId: id.slice(0, -meta.suffix.length),
        mode,
        modeLabel: meta.label,
        rank: meta.rank,
      }
    }
  }
  return { baseId: id, mode: null, modeLabel: null, rank: 0 }
}

/** 去掉展示名末尾的思考档位括号，校正已知上游错标名称 */
export function cleanBaseDisplayName(baseId: string, rawDisplayName: string | null | undefined): string {
  const override = BASE_DISPLAY_OVERRIDES[baseId.toLowerCase()]
  if (override) return override
  const cleaned = rawDisplayName?.replace(MODE_TITLE_SUFFIX, '').trim()
  return cleaned || baseId
}

/**
 * 将扁平目录合并为「一款模型一行 + 可选思考模式列表」。
 * 当同组已有显式档位时，默认隐藏未被选中的 `-tiered` 内部同义档。
 */
export function groupCatalogModels(
  models: AgCatalogModel[],
  keepIds: ReadonlySet<string> = new Set(),
): AgModelGroup[] {
  const buckets = new Map<string, AgCatalogModel[]>()
  for (const model of models) {
    const { baseId } = parseModelVariant(model.id)
    const list = buckets.get(baseId) ?? []
    list.push(model)
    buckets.set(baseId, list)
  }

  const groups: AgModelGroup[] = []
  for (const [baseId, entries] of buckets) {
    const hasExplicitTier = entries.some((entry) => {
      const { mode } = parseModelVariant(entry.id)
      return mode !== null && mode !== 'tiered'
    })
    const filtered = entries.filter((entry) => {
      const { mode } = parseModelVariant(entry.id)
      return mode !== 'tiered' || !hasExplicitTier || entry.enabled || keepIds.has(entry.id)
    })
    const visible = filtered.length > 0 ? filtered : entries

    const variants: AgModelVariant[] = visible
      .map((entry) => {
        const parsed = parseModelVariant(entry.id)
        const mode: ThinkingMode = parsed.mode ?? 'standard'
        return {
          id: entry.id,
          upstreamModelId: entry.upstreamModelId,
          mode,
          modeLabel: parsed.modeLabel ?? STANDARD_MODE_LABEL,
          rank: parsed.rank,
          isFallback: entry.upstreamModelId !== entry.id && parsed.mode === 'max',
          displayName: entry.displayName,
        }
      })
      .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))

    const rawLabel = visible.find((entry) => entry.displayName && entry.displayName !== entry.id)?.displayName
      ?? visible[0]?.displayName
    const displayName = cleanBaseDisplayName(baseId, rawLabel)
    const positiveWindows = visible.map((entry) => entry.contextWindow).filter((w) => w > 0)
    const contextWindow = positiveWindows.length > 0 ? Math.min(...positiveWindows) : 0
    const accountIds = [...new Set(visible.flatMap((entry) => entry.accountIds))].sort((a, b) => a - b)

    groups.push({ baseId, displayName, contextWindow, accountIds, variants })
  }

  return groups.sort((a, b) => a.baseId.localeCompare(b.baseId))
}

/** 首次勾选某款模型时的默认思考档位：优先选择已原生开放的最高档位 */
export function defaultVariantId(group: AgModelGroup): string {
  const native = group.variants.filter((variant) => !variant.isFallback && variant.mode !== 'tiered')
  const pool = native.length > 0 ? native : group.variants
  return pool[pool.length - 1].id
}
