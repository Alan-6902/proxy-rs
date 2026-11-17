import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  getCredentials,
  setCredentialDisabled,
  setCredentialPriority,
  resetCredentialFailure,
  forceRefreshToken,
  getCredentialBalance,
  addCredential,
  deleteCredential,
  getStoreInfo,
  setCredentialInPool,
  getLoadBalancingMode,
  setLoadBalancingMode,
  getModelCatalog,
  refreshModelCatalog,
  setEnabledModels,
  getAgAccounts,
  getAgModelCatalog,
  refreshAgAccount,
  setAgAccountDisabled,
  setAgAccountModuleDisabled,
  setAgAccountModelDisabled,
  setAgAccountMetadata,
  setAgAccountDisplayName,
  setAgAccountOrder,
  resetAgAccountFailures,
  deleteAgAccount,
  getQoderAccounts,
  addQoderAccount,
  refreshQoderAccount,
  setQoderAccountDisabled,
  deleteQoderAccount,
  setQoderAccountLimit,
  resetQoderAccountLimit,
} from '@/api/credentials'
import type { AddCredentialRequest, AgModule, SetAgAccountMetadataRequest } from '@/types/api'

// 查询凭据列表。all=true 时连未入池的账号一起列出（仅共享账号库模式有区别）
export function useCredentials(all = false) {
  return useQuery({
    queryKey: ['credentials', all],
    queryFn: () => getCredentials(all),
    refetchInterval: 30000, // 每 30 秒刷新一次
  })
}

// 共享账号库信息：决定界面是否显示号池相关操作
export function useStoreInfo() {
  return useQuery({
    queryKey: ['store-info'],
    queryFn: getStoreInfo,
    staleTime: Infinity,
  })
}

// 加入 / 移出号池
export function useSetInPool() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, inPool }: { id: number; inPool: boolean }) =>
      setCredentialInPool(id, inPool),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 查询凭据余额
export function useCredentialBalance(id: number | null) {
  return useQuery({
    queryKey: ['credential-balance', id],
    queryFn: () => getCredentialBalance(id!),
    enabled: id !== null,
    retry: false, // 余额查询失败时不重试（避免重复请求被封禁的账号）
  })
}

// 设置禁用状态
export function useSetDisabled() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, disabled }: { id: number; disabled: boolean }) =>
      setCredentialDisabled(id, disabled),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 设置优先级
export function useSetPriority() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, priority }: { id: number; priority: number }) =>
      setCredentialPriority(id, priority),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 重置失败计数
export function useResetFailure() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => resetCredentialFailure(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 强制刷新 Token
export function useForceRefreshToken() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: number) => forceRefreshToken(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 添加新凭据
export function useAddCredential() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (req: AddCredentialRequest) => addCredential(req),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 删除凭据
export function useDeleteCredential() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, purge }: { id: number; purge?: boolean }) =>
      deleteCredential(id, purge ?? false),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['credentials'] })
    },
  })
}

// 当前模型目录
export function useModelCatalog(enabled: boolean) {
  return useQuery({
    queryKey: ['model-catalog'],
    queryFn: getModelCatalog,
    enabled,
  })
}

// 用选定账号刷新模型目录
export function useRefreshModelCatalog() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (credentialIds: number[]) => refreshModelCatalog(credentialIds),
    onSuccess: (data) => {
      queryClient.setQueryData(['model-catalog'], data)
    },
  })
}

// 保存 /v1/models 勾选的模型系列
export function useSetEnabledModels() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (families: string[]) => setEnabledModels(families),
    onSuccess: (data) => {
      queryClient.setQueryData(['model-catalog'], data)
    },
  })
}

// 获取负载均衡模式
export function useLoadBalancingMode() {
  return useQuery({
    queryKey: ['loadBalancingMode'],
    queryFn: getLoadBalancingMode,
  })
}

// 设置负载均衡模式
export function useSetLoadBalancingMode() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: setLoadBalancingMode,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['loadBalancingMode'] })
    },
  })
}

// === Antigravity 账号池 ===

/** 账号列表自动重取间隔 */
const AG_ACCOUNTS_REFETCH_MS = 60_000
export const AG_MODEL_CATALOG_KEY = ['ag-model-catalog'] as const

export function useAgAccounts(enabled: boolean) {
  return useQuery({
    queryKey: ['ag-accounts'],
    queryFn: getAgAccounts,
    enabled,
    retry: false,
    // 后端定时拉额度，前端跟着定时重取列表才能看到
    refetchInterval: AG_ACCOUNTS_REFETCH_MS,
  })
}

export function useAgModelCatalog(enabled = true) {
  return useQuery({
    queryKey: AG_MODEL_CATALOG_KEY,
    queryFn: getAgModelCatalog,
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  })
}

export function useRefreshAgAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: refreshAgAccount,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['ag-accounts'] })
      void queryClient.invalidateQueries({ queryKey: AG_MODEL_CATALOG_KEY })
    },
  })
}

export function useSetAgAccountDisplayName() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, displayName }: { id: number; displayName: string | null }) => setAgAccountDisplayName(id, displayName),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useSetAgAccountOrder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: setAgAccountOrder,
    onSuccess: (data) => queryClient.setQueryData(['ag-accounts'], data),
    onError: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useSetAgAccountMetadata() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...metadata }: SetAgAccountMetadataRequest & { id: number }) => setAgAccountMetadata(id, metadata),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useSetAgAccountDisabled() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, disabled }: { id: number; disabled: boolean }) => setAgAccountDisabled(id, disabled),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useSetAgAccountModuleDisabled() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, module, disabled }: { id: number; module: AgModule; disabled: boolean }) =>
      setAgAccountModuleDisabled(id, module, disabled),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useSetAgAccountModelDisabled() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, models, disabled }: { id: number; models: string | string[]; disabled: boolean }) =>
      setAgAccountModelDisabled(id, models, disabled),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useResetAgAccountFailures() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: resetAgAccountFailures,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

export function useDeleteAgAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteAgAccount,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['ag-accounts'] }),
  })
}

// === Qoder 账号池 ===

export const QODER_ACCOUNTS_KEY = ['qoder-accounts'] as const

export function useQoderAccounts(enabled: boolean) {
  return useQuery({
    queryKey: QODER_ACCOUNTS_KEY,
    queryFn: getQoderAccounts,
    enabled,
    retry: false,
    refetchInterval: AG_ACCOUNTS_REFETCH_MS,
  })
}

export function useAddQoderAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: addQoderAccount,
    onSettled: () => queryClient.invalidateQueries({ queryKey: QODER_ACCOUNTS_KEY }),
  })
}

export function useRefreshQoderAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: refreshQoderAccount,
    onSettled: () => queryClient.invalidateQueries({ queryKey: QODER_ACCOUNTS_KEY }),
  })
}

export function useSetQoderAccountDisabled() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, disabled }: { id: number; disabled: boolean }) => setQoderAccountDisabled(id, disabled),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QODER_ACCOUNTS_KEY }),
  })
}

export function useSetQoderAccountLimit() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, limit }: { id: number; limit: number | null }) => setQoderAccountLimit(id, limit),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QODER_ACCOUNTS_KEY }),
  })
}

export function useResetQoderAccountLimit() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: resetQoderAccountLimit,
    onSettled: () => queryClient.invalidateQueries({ queryKey: QODER_ACCOUNTS_KEY }),
  })
}

export function useDeleteQoderAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: deleteQoderAccount,
    onSettled: () => queryClient.invalidateQueries({ queryKey: QODER_ACCOUNTS_KEY }),
  })
}
