import { createContext, useCallback, useEffect, useState } from 'react'
import type { IntentAgentCatalog, IntentRouterApi } from '../../../../../shared/intentRouter'

/** 本机探测到的各执行者模型清单；null 表示还没拿到 */
export interface AgentCatalogState {
  catalogs: IntentAgentCatalog[] | null
  loading: boolean
  /** 最近一次拿到清单的时间 */
  updatedAt: number | null
  /** 整次读取失败的原因（单个执行者失败记在各自的 error 里） */
  error: string | null
  refresh: () => void
}

export const AgentCatalogContext = createContext<AgentCatalogState>({
  catalogs: null,
  loading: false,
  updatedAt: null,
  error: null,
  refresh: () => undefined
})

/** 页面级加载一次清单，各处的模型下拉共用；刷新时跳过主进程缓存 */
export function useAgentCatalogs(api: IntentRouterApi): AgentCatalogState {
  const [catalogs, setCatalogs] = useState<IntentAgentCatalog[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(
    (refresh: boolean) => {
      setLoading(true)
      setError(null)
      void api
        .agentModels(refresh)
        .then((result) => {
          if (result.success) {
            setCatalogs(result.data)
            setUpdatedAt(Date.now())
          } else setError(result.error)
        })
        .catch((reason: unknown) => setError(String(reason)))
        .finally(() => setLoading(false))
    },
    [api]
  )
  useEffect(() => load(false), [load])
  return { catalogs, loading, updatedAt, error, refresh: () => load(true) }
}
