import type { AgAccount, AgCatalogModel, AgQuotaBucket, AgQuotaGroup, AgQuotaModel, AgQuotaPool } from '../types/api'
import { cleanBaseDisplayName, parseModelVariant } from './antigravity-models.ts'

export interface QuotaWindow {
  label: string
  fraction: number | null
  resetTime: string | null
}

export interface QuotaModelSwitch {
  /** 同款模型的基础 ID */
  id: string
  label: string
  /** 当前已勾选的思考模式文案（多档位或显式档位时展示） */
  modeLabels: string[]
  /** 该开关控制的目录模型 ID 列表 */
  modelIds: string[]
}

const POOL_GEMINI = 'gemini'
const POOL_CLAUDE = 'claude'
/** 展示顺序与上游额度分组一致：Gemini → Claude/GPT */
const POOL_ORDER = [POOL_GEMINI, POOL_CLAUDE] as const
type PoolKey = typeof POOL_ORDER[number]
const POOL_LABELS: Record<PoolKey, string> = {
  [POOL_GEMINI]: 'Gemini',
  [POOL_CLAUDE]: 'Claude',
}
const LABEL_FIVE_HOUR = '5h'
const LABEL_WEEKLY = 'Weekly'
/** 按账号单独计的 AICode 额度；5h / 周额两块是同一订阅下共享的 CCPA 额度 */
const LABEL_OWN_POOL = '独立池'
const QUOTA_POOL_SHARED: AgQuotaPool = 'ccpa'
const QUOTA_POOL_OWN: AgQuotaPool = 'aicode'

/** 一行额度（Gemini 或 Claude）；同款模型合并为一个开关。 */
export interface QuotaRow {
  key: PoolKey
  label: string
  models: QuotaModelSwitch[]
  windows: QuotaWindow[]
}

export type EnabledModelInput = string | Pick<AgCatalogModel, 'id' | 'upstreamModelId' | 'displayName'>

const WINDOW_FIVE_HOUR = '5h'
const WINDOW_WEEKLY = 'weekly'
/** 单模型 resetTime 超出快照拉取时刻 5h10m 时视为周额度重置而非 5h 窗口 */
const FIVE_HOUR_WINDOW_MAX_MS = (5 * 60 + 10) * 60 * 1000
/** 单模型 resetTime 与分组桶 resetTime 相差不超过 60s 时视为同一窗口桶投影 */
const SAME_RESET_TOLERANCE_MS = 60 * 1000

interface QuotaConstraint {
  fraction: number | null
  resetTime: string | null
}

const familyOf = (group: AgQuotaGroup): PoolKey => {
  const text = [group.displayName, ...group.buckets.map((b) => `${b.bucketId ?? ''} ${b.displayName ?? ''}`)]
    .join(' ')
    .toLowerCase()
  return /gemini|carbon|hydrogen|neon|argon/.test(text) ? POOL_GEMINI : POOL_CLAUDE
}

const bucketWindow = (bucket: AgQuotaBucket): typeof WINDOW_FIVE_HOUR | typeof WINDOW_WEEKLY | null => {
  const text = `${bucket.window ?? ''} ${bucket.bucketId ?? ''} ${bucket.displayName ?? ''}`.toLowerCase()
  if (text.includes('week')) return WINDOW_WEEKLY
  if (text.includes('5h') || text.includes('five hour')) return WINDOW_FIVE_HOUR
  return null
}

const poolOf = (id: string): PoolKey => (id.startsWith('gemini-') ? POOL_GEMINI : POOL_CLAUDE)

const parseMs = (iso: string | null): number | null => {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

const matchesBucketReset = (ms: number, buckets: AgQuotaBucket[]) =>
  buckets.some((b) => {
    const bucketMs = parseMs(b.resetTime)
    return bucketMs !== null && Math.abs(bucketMs - ms) <= SAME_RESET_TOLERANCE_MS
  })

/** 同一窗口内取最紧约束；剩余相同时保留更晚的重置时刻 */
const tightest = (label: string, limits: QuotaConstraint[]): QuotaWindow => {
  const known = limits.filter((l): l is { fraction: number; resetTime: string | null } => l.fraction !== null)
  if (known.length === 0) return { label, fraction: null, resetTime: null }
  const min = known.reduce((acc, l) => {
    if (l.fraction !== acc.fraction) return l.fraction < acc.fraction ? l : acc
    const minMs = parseMs(acc.resetTime)
    const curMs = parseMs(l.resetTime)
    if (minMs === null) return l
    if (curMs === null) return acc
    return curMs > minMs ? l : acc
  })
  return { label, fraction: min.fraction, resetTime: min.resetTime }
}

interface ResolvedSelection {
  id: string
  displayName: string | null
  quotaModel: AgQuotaModel
}

const bucketLimits = (buckets: AgQuotaBucket[]): QuotaConstraint[] =>
  buckets
    .filter((b) => b.remainingFraction !== null)
    .map((b) => ({ fraction: b.remainingFraction, resetTime: b.resetTime }))

/** 有分组桶读数就以它为准；没有时才用单模型桶顶上 */
const windowLimit = (label: string, buckets: AgQuotaBucket[], models: QuotaConstraint[]): QuotaWindow => {
  const fromBuckets = bucketLimits(buckets)
  return tightest(label, fromBuckets.length > 0 ? fromBuckets : models)
}

/**
 * 共享池（CCPA）按 5h + 周双窗口展示，以分组窗口桶为准。
 * 单模型桶不参与：CCPA 对 Claude 的单模型余量长期报 0，请求却照常扣分组桶，混进来会把周额误显示成 0%。
 * 只有某个窗口没有分组桶（拉取失败、旧快照）时，才用已勾选模型的单模型桶顶上：
 * 按 resetTime 与分组桶同源匹配归窗，匹配不上时超出 5h10m 视为周额。
 */
const poolWindows = (
  key: PoolKey,
  modelConstraints: QuotaConstraint[],
  groups: AgQuotaGroup[],
  refMs: number,
): QuotaWindow[] => {
  const buckets = groups.filter((g) => familyOf(g) === key).flatMap((g) => g.buckets)
  const fiveHourBuckets = buckets.filter((b) => bucketWindow(b) === WINDOW_FIVE_HOUR)
  const weeklyBuckets = buckets.filter((b) => bucketWindow(b) === WINDOW_WEEKLY)

  const fiveHourModels: QuotaConstraint[] = []
  const weeklyModels: QuotaConstraint[] = []
  for (const item of modelConstraints) {
    const ms = parseMs(item.resetTime)
    if (ms !== null && matchesBucketReset(ms, weeklyBuckets)) {
      weeklyModels.push(item)
    } else if (ms !== null && matchesBucketReset(ms, fiveHourBuckets)) {
      fiveHourModels.push(item)
    } else if (ms !== null && ms - refMs > FIVE_HOUR_WINDOW_MAX_MS) {
      weeklyModels.push(item)
    } else {
      fiveHourModels.push(item)
    }
  }

  return [
    windowLimit(LABEL_FIVE_HOUR, fiveHourBuckets, fiveHourModels),
    windowLimit(LABEL_WEEKLY, weeklyBuckets, weeklyModels),
  ]
}

const poolRow = (
  key: QuotaRow['key'],
  selections: ResolvedSelection[],
  groups: AgQuotaGroup[],
  refMs: number,
): QuotaRow => {
  const sharedConstraints: QuotaConstraint[] = []
  const ownConstraints: QuotaConstraint[] = []
  let servedByShared = false
  const seenQuotaIds = new Set<string>()
  for (const { quotaModel } of selections) {
    if (seenQuotaIds.has(quotaModel.id)) continue
    seenQuotaIds.add(quotaModel.id)
    // 旧快照不分池：顶层余量按共享池算
    const shared = quotaModel.pools ? quotaModel.pools[QUOTA_POOL_SHARED] : quotaModel
    if (shared) {
      servedByShared = true
      sharedConstraints.push({ fraction: shared.remainingFraction, resetTime: shared.resetTime })
    }
    const own = quotaModel.pools?.[QUOTA_POOL_OWN]
    if (own) ownConstraints.push({ fraction: own.remainingFraction, resetTime: own.resetTime })
  }

  // 勾选的模型都只在独立池时不展示共享池：那里的分组额度属于别的模型
  const windows = [
    ...(servedByShared || ownConstraints.length === 0 ? poolWindows(key, sharedConstraints, groups, refMs) : []),
    ...(ownConstraints.length > 0 ? [tightest(LABEL_OWN_POOL, ownConstraints)] : []),
  ]

  const grouped = new Map<string, { label: string; modes: { rank: number; text: string }[]; modelIds: string[] }>()
  for (const item of selections) {
    const parsed = parseModelVariant(item.id)
    const rawName = item.displayName ?? item.quotaModel.displayName
    const entry = grouped.get(parsed.baseId) ?? {
      label: cleanBaseDisplayName(parsed.baseId, rawName),
      modes: [],
      modelIds: [],
    }
    if (!entry.modelIds.includes(item.id)) {
      entry.modelIds.push(item.id)
      const modeText = parsed.modeLabel ?? (selections.some((other) => other.id !== item.id && parseModelVariant(other.id).baseId === parsed.baseId) ? '标准' : null)
      if (modeText && !entry.modes.some((m) => m.text === modeText)) {
        entry.modes.push({ rank: parsed.rank, text: modeText })
      }
    }
    grouped.set(parsed.baseId, entry)
  }

  const models: QuotaModelSwitch[] = [...grouped.entries()].map(([id, entry]) => ({
    id,
    label: entry.label,
    modeLabels: entry.modes.sort((a, b) => a.rank - b.rank).map((m) => m.text),
    modelIds: entry.modelIds,
  }))

  return {
    key,
    label: POOL_LABELS[key],
    models,
    windows,
  }
}

/** 勾选模型按 Gemini / Claude 两行展示：共享池的 5h 与周额，加上该号的独立池（模型在独立池有额度时）；同款模型的多个思考模式合并为一个开关。 */
export function quotaRows(
  account: Pick<AgAccount, 'quota'> & { quotaUpdatedMs?: number | null },
  enabledModels?: Iterable<EnabledModelInput>,
  nowMs = Date.now(),
): QuotaRow[] {
  const quotaMap = new Map((account.quota?.models ?? []).map((model) => [model.id, model]))
  const inputs: EnabledModelInput[] = enabledModels === undefined
    ? [...quotaMap.keys()]
    : [...enabledModels]

  const seenIds = new Set<string>()
  const resolved: ResolvedSelection[] = []
  for (const input of inputs) {
    const id = typeof input === 'string' ? input : input.id
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const upstreamId = typeof input === 'string' ? id : input.upstreamModelId
    const displayName = typeof input === 'string' ? null : input.displayName
    const quotaModel = quotaMap.get(id) ?? quotaMap.get(upstreamId)
    if (quotaModel) {
      resolved.push({ id, displayName, quotaModel })
    }
  }

  const refMs = account.quotaUpdatedMs ?? nowMs
  return POOL_ORDER.flatMap((key) => {
    const poolSelections = resolved.filter((item) => poolOf(item.id) === key)
    return poolSelections.length > 0 ? [poolRow(key, poolSelections, account.quota?.groups ?? [], refMs)] : []
  })
}
