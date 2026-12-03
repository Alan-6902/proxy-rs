import { useState } from 'react'
import { Card, Input, Select } from '../../ui'
import {
  INTENT_AGENT_MODELS,
  INTENT_EFFORTS,
  type IntentAgent
} from '../../../../../shared/intentRouter'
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

/** 下拉里「自定义」项的值；真实模型 id 不会以这个开头 */
const CUSTOM_MODEL = '__custom__'

/**
 * 按执行者给出模型下拉：默认（不指定）、预置清单、自定义手填。
 * 没选模型时强度禁用并清空：Orca 要求 --effort 和 --model 一起给。
 */
export function ModelPicker({
  agent,
  model,
  effort,
  s,
  compact = false,
  onChange
}: {
  agent: IntentAgent
  model: string
  effort: string
  s: Translate
  compact?: boolean
  onChange: (patch: { model: string; effort: string }) => void
}): React.JSX.Element {
  const known = INTENT_AGENT_MODELS[agent]
  const [custom, setCustom] = useState(Boolean(model) && !known.includes(model))
  const selected = custom ? CUSTOM_MODEL : model
  const height = compact ? 'h-8 text-xs' : ''
  return (
    <div className="space-y-1">
      <Select
        value={selected}
        options={[
          { value: '', label: s('modelDefault') },
          ...known.map((item) => ({ value: item, label: item })),
          { value: CUSTOM_MODEL, label: s('modelCustom') }
        ]}
        onChange={(value) => {
          if (value === CUSTOM_MODEL) {
            setCustom(true)
            return
          }
          setCustom(false)
          onChange({ model: value, effort: value ? effort : '' })
        }}
      />
      {custom && (
        <Input
          className={height}
          value={model}
          placeholder={s('modelCustomPlaceholder')}
          onChange={(event) => {
            const next = event.target.value
            onChange({ model: next, effort: next.trim() ? effort : '' })
          }}
        />
      )}
      <Select
        value={model ? effort : ''}
        disabled={!model}
        options={INTENT_EFFORTS.map((item) => ({ value: item, label: item || s('effortNone') }))}
        onChange={(value) => onChange({ model, effort: value })}
      />
    </div>
  )
}
