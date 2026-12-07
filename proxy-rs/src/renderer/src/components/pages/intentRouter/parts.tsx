import { useContext, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button, Card, Input, Select } from '../../ui'
import {
  EFFORT_IN_MODEL_ID_AGENTS,
  INTENT_EFFORTS,
  type IntentAgent
} from '../../../../../shared/intentRouter'
import { AgentCatalogContext } from './agentCatalog'
import type { Translate } from './format'

export function Section({
  title,
  help,
  actions,
  children
}: {
  title: string
  help?: string
  actions?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <Card variant="glass-strong" className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold">{title}</h2>
          {help && <p className="mt-0.5 text-xs text-muted-foreground">{help}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </Card>
  )
}

/** 「刷新模型」按钮：显示刷新中、更新时间与各家模型数，失败时写出原因 */
export function AgentCatalogRefresh({ s }: { s: Translate }): React.JSX.Element {
  const { catalogs, loading, updatedAt, error, refresh } = useContext(AgentCatalogContext)
  const failed = (catalogs ?? []).filter((item) => item.error)
  const counts = (catalogs ?? [])
    .filter((item) => !item.error)
    .map((item) => `${item.agent} ${item.models.length}`)
    .join(' · ')
  return (
    <span className="flex flex-wrap items-center justify-end gap-2 text-xs">
      {loading ? (
        <span className="text-muted-foreground">{s('agentModelsLoading')}</span>
      ) : error ? (
        <span className="text-destructive">{error}</span>
      ) : (
        updatedAt && (
          <span className="text-muted-foreground tabular-nums" title={counts}>
            {s('agentModelsUpdated', {
              time: new Date(updatedAt).toLocaleTimeString([], { hour12: false })
            })}
          </span>
        )
      )}
      {!loading && failed.length > 0 && (
        <span
          className="text-destructive"
          title={failed.map((item) => `${item.agent}：${item.error}`).join('\n')}
        >
          {s('agentModelsFailed', { agents: failed.map((item) => item.agent).join('、') })}
        </span>
      )}
      <Button size="sm" variant="outline" disabled={loading} onClick={refresh}>
        <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
        {s('refreshModels')}
      </Button>
    </span>
  )
}

/** 下拉里「自定义」项的值；真实模型 id 不会以这个开头 */
const CUSTOM_MODEL = '__custom__'
const ALL_EFFORTS = INTENT_EFFORTS.filter(Boolean) as string[]

/**
 * 按执行者给出模型下拉：默认（不指定）、本机探测到的模型、自定义手填。
 * 强度只列所选模型支持的档位；模型不能单独指定强度（Cursor）时不显示强度。
 * 已保存但清单里没有的模型或强度照样列出并标注，避免悄悄丢掉。
 */
export function ModelPicker({
  agent,
  model,
  effort,
  s,
  compact = false,
  className = 'space-y-1',
  onChange
}: {
  agent: IntentAgent
  model: string
  effort: string
  s: Translate
  compact?: boolean
  /** 外层样式；传 contents 时各控件直接参与父级网格排版 */
  className?: string
  onChange: (patch: { model: string; effort: string }) => void
}): React.JSX.Element {
  const { catalogs } = useContext(AgentCatalogContext)
  const catalog = catalogs?.find((item) => item.agent === agent)
  const known = catalog?.models ?? []
  const found = known.find((item) => item.id === model)
  const [custom, setCustom] = useState(false)
  // 强度编码在模型 id 末尾的写法（如 gemini-4-neon-xhigh）同样视为清单内的已知模型，不再额外提供强度下拉
  const knownWithEffortSuffix =
    !found &&
    Boolean(model) &&
    EFFORT_IN_MODEL_ID_AGENTS.includes(agent) &&
    known.some((item) => item.efforts.some((level) => `${item.id}-${level}` === model))
  // 清单还没到或这个模型不在清单里：强度按全集给，由用户自己负责
  const supported = found ? found.efforts : knownWithEffortSuffix ? [] : ALL_EFFORTS
  const unknownModel = Boolean(model) && !found && !knownWithEffortSuffix && !custom
  const unsupportedEffort = Boolean(effort) && !supported.includes(effort)
  const pickModel = (next: string): void => {
    const nextFound = known.find((item) => item.id === next)
    const nextEfforts = nextFound ? nextFound.efforts : ALL_EFFORTS
    onChange({ model: next, effort: next && nextEfforts.includes(effort) ? effort : '' })
  }
  const height = compact ? 'h-8 text-xs' : ''
  return (
    <div className={className}>
      <Select
        value={custom ? CUSTOM_MODEL : model}
        options={[
          { value: '', label: s('modelDefault') },
          ...known.map((item) => ({ value: item.id, label: item.id })),
          ...(knownWithEffortSuffix ? [{ value: model, label: model }] : []),
          ...(unknownModel
            ? [{ value: model, label: catalogs ? s('modelNotListed', { model }) : model }]
            : []),
          { value: CUSTOM_MODEL, label: s('modelCustom') }
        ]}
        onChange={(value) => {
          if (value === CUSTOM_MODEL) {
            setCustom(true)
            return
          }
          setCustom(false)
          pickModel(value)
        }}
      />
      {custom && (
        <Input
          className={height}
          value={model}
          placeholder={s('modelCustomPlaceholder')}
          onChange={(event) => pickModel(event.target.value.trim() ? event.target.value : '')}
        />
      )}
      {(supported.length > 0 || unsupportedEffort) && (
        <Select
          value={model ? effort : ''}
          disabled={!model}
          options={[
            { value: '', label: s('effortNone') },
            ...supported.map((item) => ({ value: item, label: item })),
            ...(unsupportedEffort
              ? [{ value: effort, label: s('effortUnsupported', { effort }) }]
              : [])
          ]}
          onChange={(value) => onChange({ model, effort: value })}
        />
      )}
      {(found || knownWithEffortSuffix) && supported.length === 0 && !unsupportedEffort && (
        <p className="text-[11px] text-muted-foreground">{s('effortInModel')}</p>
      )}
    </div>
  )
}
