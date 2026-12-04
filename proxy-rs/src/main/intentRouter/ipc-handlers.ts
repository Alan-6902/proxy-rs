import { ipcMain, type BrowserWindow } from 'electron'
import type { IpcResult } from '../../shared/ipcResult'
import {
  INTENT_ROUTER_CHANNEL,
  INTENT_ROUTER_EVENT,
  type IntentEvolveWorkerInput,
  type IntentModelEndpointInput,
  type IntentRouterConfigInput,
  type IntentTarget
} from '../../shared/intentRouter'
import { isSerenaSender } from '../serena/ipc-handlers'
import { IntentRouterError, type IntentRouterService } from './service'

const PROMPT_LIMIT = 20_000
const ID_LIMIT = 64
/** 建议 id 形如 executor:<意图 id>:<执行者> */
const SUGGESTION_ID_LIMIT = 160

function requireString(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw new IntentRouterError('参数无效')
  return value
}

function requireObject<T>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new IntentRouterError('参数无效')
  return value as T
}

export function registerIntentRouterIpcHandlers(
  service: IntentRouterService,
  getWindow: () => BrowserWindow | null
): void {
  const handle = <T>(channel: string, handler: (...args: unknown[]) => Promise<T>): void => {
    ipcMain.handle(channel, async (event, ...args: unknown[]): Promise<IpcResult<T>> => {
      // 与 Serena 页同一套来源校验：只接受本 App 主窗口主框架
      if (!isSerenaSender(event, getWindow())) return { success: false, error: '请求来源无效' }
      try {
        return { success: true, data: await handler(...args) }
      } catch (error) {
        if (error instanceof IntentRouterError) return { success: false, error: error.message }
        console.warn('[IntentRouter] IPC failed:', error)
        return { success: false, error: '内部错误，详情见系统日志' }
      }
    })
  }
  handle(INTENT_ROUTER_CHANNEL.snapshot, async () => service.snapshot())
  handle(INTENT_ROUTER_CHANNEL.saveConfig, async (input) =>
    service.save(requireObject<IntentRouterConfigInput>(input))
  )
  handle(INTENT_ROUTER_CHANNEL.testOnce, async (modelId, prompt) =>
    service.testOnce(requireString(modelId, ID_LIMIT), requireString(prompt, PROMPT_LIMIT))
  )
  handle(INTENT_ROUTER_CHANNEL.benchmark, async (modelIds, repeat) => {
    if (!Array.isArray(modelIds)) throw new IntentRouterError('参数无效')
    const ids = modelIds.map((value) => requireString(value, ID_LIMIT))
    return service.benchmark(ids, Number(repeat), (progress) => {
      const window = getWindow()
      if (window && !window.isDestroyed())
        window.webContents.send(INTENT_ROUTER_EVENT.benchmarkProgress, progress)
    })
  })
  handle(INTENT_ROUTER_CHANNEL.fetchModels, async (input) =>
    service.fetchModels(requireObject<IntentModelEndpointInput>(input))
  )
  handle(INTENT_ROUTER_CHANNEL.discover, async () => service.discover())
  handle(INTENT_ROUTER_CHANNEL.stats, async (days) => service.stats(Number(days)))
  handle(INTENT_ROUTER_CHANNEL.labelEvent, async (eventId, intent, addToTests) =>
    service.labelEvent(
      requireString(eventId, ID_LIMIT),
      requireString(intent, ID_LIMIT),
      addToTests === true
    )
  )
  handle(INTENT_ROUTER_CHANNEL.evolve, async () => service.evolve())
  handle(INTENT_ROUTER_CHANNEL.applySuggestion, async (suggestionId, target) =>
    service.applySuggestion(
      requireString(suggestionId, SUGGESTION_ID_LIMIT),
      requireObject<IntentTarget>(target)
    )
  )
  handle(INTENT_ROUTER_CHANNEL.startEvolveWorker, async (input) =>
    service.startEvolveWorker(requireObject<IntentEvolveWorkerInput>(input))
  )
  handle(INTENT_ROUTER_CHANNEL.decideProposal, async (proposalId, accept) =>
    service.decideProposal(requireString(proposalId, ID_LIMIT), accept === true)
  )
  handle(INTENT_ROUTER_CHANNEL.rollback, async (entryId) =>
    service.rollback(requireString(entryId, ID_LIMIT))
  )
  handle(INTENT_ROUTER_CHANNEL.removeExample, async (at) => service.removeExample(Number(at)))
  handle(INTENT_ROUTER_CHANNEL.listWorktrees, async () => service.listWorktrees())
  handle(INTENT_ROUTER_CHANNEL.agentModels, async (refresh) =>
    service.agentModels(refresh === true)
  )
}
