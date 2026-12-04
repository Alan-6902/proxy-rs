import { createContext, useCallback, useEffect, useState } from 'react'
import type { IntentAgentCatalog, IntentRouterApi } from '../../../../../shared/intentRouter'

/** 本机探测到的各执行者模型清单；null 表示还没拿到 */
export interface AgentCatalogState {
  catalogs: IntentAgentCatalog[] | null
  loading: boolean
  refresh: () => void
}

export const AgentCatalogContext = createContext<AgentCatalogState>({
  catalogs: null,
  loading: false,
  refresh: () => undefined
})

/** 页面级加载一次清单，各处的模型下拉共用；刷新时跳过主进程缓存 */
export function useAgentCatalogs(api: IntentRouterApi): AgentCatalogState {
  const [catalogs, setCatalogs] = useState<IntentAgentCatalog[] | null>(null)
  const [loading, setLoading] = useState(false)
  const load = useCallback(
    (refresh: boolean) => {
      setLoading(true)
      void api
        .agentModels(refresh)
        .then((result) => {
          if (result.success) setCatalogs(result.data)
        })
        .finally(() => setLoading(false))
    },
    [api]
  )
  useEffect(() => load(false), [load])
  return { catalogs, loading, refresh: () => load(true) }
}
