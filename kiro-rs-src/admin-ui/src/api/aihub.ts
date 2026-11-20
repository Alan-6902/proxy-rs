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
  /** 实时累计消耗（USD）：官方金额 + 同步后的本地增量；没有官方数据时为本地估算 */
  consumedUsd: number
  /** 纯本地估算的累计 */
  estimatedUsd: number
  /** 上次同步到的官方金额；null 表示这个 Key 还没对上控制台 */
  officialCredits: number | null
  officialSyncedMs: number | null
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
  inputPrice?: number
  outputPrice?: number
}

export const AIHUB_TEST_PROTOCOLS = {
  chat: 'Chat Completions',
  anthropic: 'Anthropic Messages',
  responses: 'Responses API',
} as const
export type AihubTestProtocol = keyof typeof AIHUB_TEST_PROTOCOLS
export const DEFAULT_AIHUB_TEST_PROTOCOL: AihubTestProtocol = 'chat'

export interface AihubModelTest {
  protocol: AihubTestProtocol
  testedMs: number
  elapsedMs: number
  info: {
    returnedModel: string | null
    contextWindow: number | null
    usage: AihubUsage | null
  } | null
  error: string | null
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
  custom: boolean
  contextWindow?: number
  hasUpstreamPrice?: boolean
  test?: AihubModelTest
  override?: AihubModelOverride
}

export interface AihubCatalogResponse {
  models: AihubCatalogModel[]
  fetchedMs: number | null
  lastError: string | null
}

export interface AihubOfficialKey {
  keyPrefix: string
  name: string | null
  totalCredits: number
  totalTokens: number
  totalRequests: number
}

export interface AihubOfficial {
  cookieSet: boolean
  email: string | null
  creditsBalance: number | null
  totalCreditsUsed: number | null
  syncedMs: number | null
  lastError: string | null
  expired: boolean
  matchedKeys: number
  unmatched: AihubOfficialKey[]
}

const BASE = '/aihub'
export const AIHUB_KEYS_KEY = ['aihub-keys'] as const
export const AIHUB_CATALOG_KEY = ['aihub-catalog'] as const
export const AIHUB_OFFICIAL_KEY = ['aihub-official'] as const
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

export async function addAihubCustomModel(modelName: string, protocol: AihubTestProtocol): Promise<AihubCatalogResponse> {
  return (await api.post<AihubCatalogResponse>(`${BASE}/models/custom`, { modelName, protocol })).data
}

export async function testAihubCustomModel(modelName: string, protocol: AihubTestProtocol): Promise<AihubCatalogResponse> {
  return (await api.post<AihubCatalogResponse>(`${BASE}/models/custom/test`, { modelName, protocol })).data
}

export async function refreshAihubModelMetadata(modelName: string): Promise<AihubCatalogResponse> {
  return (await api.post<AihubCatalogResponse>(`${BASE}/models/custom/metadata`, { modelName })).data
}

export async function removeAihubCustomModel(modelName: string): Promise<AihubCatalogResponse> {
  return (await api.delete<AihubCatalogResponse>(`${BASE}/models/custom`, { data: { modelName } })).data
}

export function useAihubOfficial() {
  return useQuery({
    queryKey: AIHUB_OFFICIAL_KEY,
    queryFn: async () => (await api.get<AihubOfficial>(`${BASE}/official`)).data,
    retry: false,
    refetchInterval: KEYS_REFETCH_MS,
  })
}

/** 官方用量操作：成功后同时刷新状态与 Key 列表（Key 的累计消耗会跟着变） */
function useOfficialMutation<T>(fn: (input: T) => Promise<AihubOfficial>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: (data) => queryClient.setQueryData(AIHUB_OFFICIAL_KEY, data),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: AIHUB_OFFICIAL_KEY })
      void queryClient.invalidateQueries({ queryKey: AIHUB_KEYS_KEY })
    },
  })
}

export const useSetAihubCookie = () =>
  useOfficialMutation(async (cookie: string) => (await api.put<AihubOfficial>(`${BASE}/official/cookie`, { cookie })).data)
export const useClearAihubCookie = () =>
  useOfficialMutation(async () => (await api.delete<AihubOfficial>(`${BASE}/official/cookie`)).data)
export const useSyncAihubOfficial = () =>
  useOfficialMutation(async () => (await api.post<AihubOfficial>(`${BASE}/official/sync`)).data)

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
