// AIHub 反代管理接口：类型、请求与 react-query hooks（后端见 src/aihub/admin.rs）
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/api/credentials'
import type { SuccessResponse } from '@/types/api'

export interface AihubUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface AihubKey {
  id: number
  name: string | null
  keyTail: string
  disabled: boolean
  lastError: string | null
  lastUsedMs: number | null
  successCount: number
  failureCount: number
  usage: AihubUsage
  /** 累计估算费用（USD） */
  consumedUsd: number
  /** 目录里查不到单价、只记了 token 的请求数 */
  unpricedCount: number
  spendLimit: number | null
  limitUsed: number
  limitReached: boolean
  createdMs: number
  cooldownUntilMs: number | null
  cooldownReason: string | null
}

export interface AihubUpstream {
  label: string
  baseUrl: string
}

export interface AihubKeysResponse {
  keys: AihubKey[]
  dbPath: string
  upstreams: AihubUpstream[]
}

export interface AihubPriceTier {
  label?: string
  price: number
  minTokens: number
  maxTokens: number
}

export interface AihubModelOverride {
  alias?: string
  contextWindow?: number
}

export interface AihubCatalogModel {
  modelName: string
  alias: string
  modelType: string
  channel: string
  isThinking: boolean
  inputPrice?: number
  outputPrice?: number
  cachedInputPrice?: number
  cachedWritePrice?: number
  discount?: number
  inputTiers?: AihubPriceTier[]
  outputTiers?: AihubPriceTier[]
  enabled: boolean
  override?: AihubModelOverride
}

export interface AihubCatalogResponse {
  models: AihubCatalogModel[]
  fetchedMs: number | null
  lastError: string | null
}

const BASE = '/aihub'
export const AIHUB_KEYS_KEY = ['aihub-keys'] as const
export const AIHUB_CATALOG_KEY = ['aihub-catalog'] as const
const KEYS_REFETCH_MS = 15_000

export async function getAihubKeys(): Promise<AihubKeysResponse> {
  return (await api.get<AihubKeysResponse>(`${BASE}/keys`)).data
}

export async function getAihubCatalog(): Promise<AihubCatalogResponse> {
  return (await api.get<AihubCatalogResponse>(`${BASE}/models`)).data
}

export async function refreshAihubCatalog(): Promise<AihubCatalogResponse> {
  return (await api.post<AihubCatalogResponse>(`${BASE}/models/refresh`)).data
}

export async function setAihubEnabledModels(enabledModelIds: string[]): Promise<AihubCatalogResponse> {
  return (await api.put<AihubCatalogResponse>(`${BASE}/models`, { enabledModelIds })).data
}

export async function setAihubModelOverrides(overrides: Record<string, AihubModelOverride>): Promise<AihubCatalogResponse> {
  return (await api.put<AihubCatalogResponse>(`${BASE}/models/overrides`, { overrides })).data
}

export function useAihubKeys() {
  return useQuery({ queryKey: AIHUB_KEYS_KEY, queryFn: getAihubKeys, retry: false, refetchInterval: KEYS_REFETCH_MS })
}

/** Key 相关操作：成功或失败后都刷新列表 */
function useKeyMutation<T, R>(fn: (input: T) => Promise<R>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSettled: () => queryClient.invalidateQueries({ queryKey: AIHUB_KEYS_KEY }),
  })
}

export const useAddAihubKey = () =>
  useKeyMutation(({ key, name }: { key: string; name?: string }) => api.post<AihubKey>(`${BASE}/keys`, { key, name }).then((r) => r.data))
export const useRenameAihubKey = () =>
  useKeyMutation(({ id, name }: { id: number; name: string | null }) => api.put<AihubKey>(`${BASE}/keys/${id}/name`, { name }))
export const useSetAihubKeyDisabled = () =>
  useKeyMutation(({ id, disabled }: { id: number; disabled: boolean }) => api.post<SuccessResponse>(`${BASE}/keys/${id}/disabled`, { disabled }))
export const useSetAihubKeyLimit = () =>
  useKeyMutation(({ id, limit }: { id: number; limit: number | null }) => api.put<AihubKey>(`${BASE}/keys/${id}/limit`, { limit }))
export const useResetAihubKeyLimit = () =>
  useKeyMutation((id: number) => api.post<AihubKey>(`${BASE}/keys/${id}/limit/reset`))
export const useMoveAihubKey = () =>
  useKeyMutation(({ id, offset }: { id: number; offset: number }) => api.post(`${BASE}/keys/${id}/move`, { offset }))
export const useClearAihubCooldown = () =>
  useKeyMutation((id: number) => api.post<AihubKey>(`${BASE}/keys/${id}/cooldown/clear`))
export const useDeleteAihubKey = () =>
  useKeyMutation((id: number) => api.delete<SuccessResponse>(`${BASE}/keys/${id}`))
