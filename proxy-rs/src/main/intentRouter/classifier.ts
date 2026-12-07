import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { fetch as undiciFetch, type Dispatcher, type RequestInit } from 'undici'
import { getSystemProxy, safeCreateProxyAgent } from '../proxy/systemProxy'
import {
  INTENT_BANNED_MODEL_PATTERN,
  INTENT_OTHER,
  INTENT_ROUTER_PROMPT_CHARS,
  type IntentClassification,
  type IntentModelEndpoint,
  type IntentPolicy,
  type IntentScale
} from '../../shared/intentRouter'

const ANTHROPIC_VERSION = '2023-06-01'
/** 拉模型列表与识别分开计时：列表接口偶尔慢，不能套用识别超时 */
const MODELS_TIMEOUT_MS = 10_000
const REASON_CHARS = 60
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export class IntentClassifyError extends Error {
  constructor(
    message: string,
    readonly rawText = ''
  ) {
    super(message)
  }
}

export interface KiroClientKey {
  apiKey: string
  port: number
  qoderPort: number
  aihubPort: number
}

/** 读 kiro-rs 配置里给客户端用的 apiKey 与各反代端口；密钥不进日志 */
export function readKiroClientKey(configPath: string): KiroClientKey {
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    apiKey?: string
    port?: number
    qoderPort?: number
    aihubPort?: number
  }
  const apiKey = config.apiKey?.trim()
  if (!apiKey) throw new IntentClassifyError(`kiro-rs 配置缺少 apiKey：${configPath}`)
  return {
    apiKey,
    port: config.port ?? 12888,
    qoderPort: config.qoderPort ?? 12890,
    aihubPort: config.aihubPort ?? 12891
  }
}

export function resolveApiKey(
  endpoint: IntentModelEndpoint,
  kiroConfigPath: string
): string | null {
  if (endpoint.keySource === 'none') return null
  if (endpoint.keySource === 'manual') return endpoint.apiKey ?? null
  return readKiroClientKey(kiroConfigPath).apiKey
}

/** 本机地址直连，其余地址按环境变量 / 系统代理走 */
function dispatcherFor(url: string): Dispatcher | undefined {
  if (LOOPBACK_HOSTS.has(new URL(url).hostname)) return undefined
  const env =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy
  return safeCreateProxyAgent(env) ?? safeCreateProxyAgent(getSystemProxy())
}

function headersFor(endpoint: IntentModelEndpoint, apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (endpoint.protocol === 'anthropic') {
    headers['anthropic-version'] = ANTHROPIC_VERSION
    if (apiKey) headers['x-api-key'] = apiKey
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`
  }
  return headers
}

/** 示例里每条提示词最多给这么多字，免得示例撑大识别请求 */
const EXAMPLE_CHARS = 200

export function buildSystemPrompt(
  intents: IntentPolicy[],
  examples: Array<{ prompt: string; intent: string }> = []
): string {
  const lines = intents.map((item) => `- ${item.id}：${item.label}——${item.description}`)
  const shots = examples.map(
    (item) => `- 「${item.prompt.replace(/\s+/g, ' ').slice(0, EXAMPLE_CHARS)}」→ ${item.intent}`
  )
  return [
    '你是任务意图分类器。读一条用户发给编码助手的消息，判断它属于哪一类任务。',
    '只输出一行 JSON，不要解释，不要代码块。',
    '类别：',
    ...lines,
    `- ${INTENT_OTHER}：闲聊、简单问答、对上一轮的确认或续答、单步配置或操作指令、无法归类`,
    ...(shots.length ? ['用户确认过的相似消息（仅供参考）：', ...shots] : []),
    '输出格式：{"intent":"<类别 id>","confidence":<0 到 1 的小数>,"scale":"small 或 large","reason":"<20 字内的中文理由>"}',
    'scale：预计要读 5 个以上文件或耗时 3 分钟以上为 large，否则为 small。'
  ].join('\n')
}

function userContent(prompt: string): string {
  const clipped =
    prompt.length > INTENT_ROUTER_PROMPT_CHARS
      ? `${prompt.slice(0, INTENT_ROUTER_PROMPT_CHARS)}…`
      : prompt
  return `<message>\n${clipped}\n</message>`
}

/** 从模型回复里取第一个 JSON 对象并校验；识别成未知类别一律当 other */
export function parseClassification(raw: string, intents: IntentPolicy[]): IntentClassification {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new IntentClassifyError('回复里没有 JSON', raw)
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    throw new IntentClassifyError('回复的 JSON 解析失败', raw)
  }
  const known = new Set<string>(intents.map((item) => item.id))
  const intent =
    typeof parsed.intent === 'string' && known.has(parsed.intent) ? parsed.intent : INTENT_OTHER
  const confidenceRaw =
    typeof parsed.confidence === 'number' ? parsed.confidence : Number(parsed.confidence)
  const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0
  const scale: IntentScale = parsed.scale === 'large' ? 'large' : 'small'
  const reason =
    typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, REASON_CHARS) : ''
  return { intent, confidence, scale, reason }
}

function replyText(protocol: IntentModelEndpoint['protocol'], body: unknown): string {
  const data = body as {
    content?: Array<{ type?: string; text?: string }>
    choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>
  }
  if (protocol === 'anthropic')
    return (data.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
  const content = data.choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  return (content ?? []).map((part) => part.text ?? '').join('')
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const init: RequestInit = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    dispatcher: dispatcherFor(url)
  }
  let response: Awaited<ReturnType<typeof undiciFetch>>
  try {
    response = await undiciFetch(url, init)
  } catch (error) {
    const name = (error as Error).name
    throw new IntentClassifyError(
      name === 'TimeoutError' || name === 'AbortError'
        ? `超时（${timeoutMs} ms）`
        : `请求失败：${(error as Error).message}`
    )
  }
  const raw = await response.text()
  if (!response.ok) throw new IntentClassifyError(`HTTP ${response.status}`, raw.slice(0, 500))
  try {
    return JSON.parse(raw)
  } catch {
    throw new IntentClassifyError('响应不是 JSON', raw.slice(0, 500))
  }
}

export interface ClassifyOptions {
  endpoint: IntentModelEndpoint
  apiKey: string | null
  intents: IntentPolicy[]
  prompt: string
  timeoutMs: number
  maxTokens: number
  /** 用户确认过的相似示例 */
  examples?: Array<{ prompt: string; intent: string }>
  /** 本机 JEV 先给出结论时用来取消这次请求 */
  signal?: AbortSignal
}

export interface ClassifyOutcome {
  classification: IntentClassification
  latencyMs: number
  rawText: string
}

export interface TextCompletionOptions {
  endpoint: IntentModelEndpoint
  apiKey: string | null
  system: string
  user: string
  timeoutMs: number
  maxTokens: number
  signal?: AbortSignal
}

/** 复用双协议（Anthropic / OpenAI）模型调用，供分类器与离线路由裁判共用 */
export async function completeModelText(
  options: TextCompletionOptions
): Promise<{ rawText: string; latencyMs: number }> {
  const { endpoint, apiKey, system, user, timeoutMs, maxTokens, signal } = options
  const url =
    endpoint.protocol === 'anthropic'
      ? `${endpoint.baseUrl}/v1/messages`
      : `${endpoint.baseUrl}/chat/completions`
  const body =
    endpoint.protocol === 'anthropic'
      ? {
          model: endpoint.model,
          max_tokens: maxTokens,
          temperature: 0,
          stream: false,
          system,
          messages: [{ role: 'user', content: user }]
        }
      : {
          model: endpoint.model,
          max_tokens: maxTokens,
          temperature: 0,
          stream: false,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ]
        }
  const started = performance.now()
  const response = await postJson(url, headersFor(endpoint, apiKey), body, timeoutMs, signal)
  const rawText = replyText(endpoint.protocol, response)
  return { rawText, latencyMs: Math.round(performance.now() - started) }
}

export async function classifyIntent(options: ClassifyOptions): Promise<ClassifyOutcome> {
  const { endpoint, apiKey, intents, prompt, timeoutMs, maxTokens, examples, signal } = options
  const system = buildSystemPrompt(intents, examples)
  const user = userContent(prompt)
  const { rawText, latencyMs } = await completeModelText({
    endpoint,
    apiKey,
    system,
    user,
    timeoutMs,
    maxTokens,
    signal
  })
  const classification = parseClassification(rawText, intents)
  return { classification, latencyMs, rawText }
}

export interface ModelEntry {
  id: string
  label: string
  ownedBy: string
}

/** agy / Antigravity 不能当识别模型（服务条款 6(b)），列表里一律不给 */
export function isBannedModel(entry: Pick<ModelEntry, 'id' | 'ownedBy'>): boolean {
  return (
    INTENT_BANNED_MODEL_PATTERN.test(entry.id) || INTENT_BANNED_MODEL_PATTERN.test(entry.ownedBy)
  )
}

/** 拉端点的模型列表：两种协议都是 GET <base>/v1/models 或 <base>/models；已按 id 去重排序 */
export async function listModelEntries(
  endpoint: IntentModelEndpoint,
  apiKey: string | null,
  timeoutMs = MODELS_TIMEOUT_MS
): Promise<ModelEntry[]> {
  const url =
    endpoint.protocol === 'anthropic'
      ? `${endpoint.baseUrl}/v1/models`
      : `${endpoint.baseUrl}/models`
  let response: Awaited<ReturnType<typeof undiciFetch>>
  try {
    response = await undiciFetch(url, {
      headers: headersFor(endpoint, apiKey),
      signal: AbortSignal.timeout(timeoutMs),
      dispatcher: dispatcherFor(url)
    })
  } catch (error) {
    const name = (error as Error).name
    throw new IntentClassifyError(
      name === 'TimeoutError' || name === 'AbortError'
        ? `超时（${timeoutMs} ms）`
        : `请求失败：${(error as Error).message}`
    )
  }
  if (!response.ok) throw new IntentClassifyError(`HTTP ${response.status}`)
  const body = (await response.json()) as {
    data?: Array<{ id?: string; display_name?: string; owned_by?: string }>
  }
  const entries = new Map<string, ModelEntry>()
  for (const item of body.data ?? []) {
    if (!item.id || entries.has(item.id)) continue
    entries.set(item.id, {
      id: item.id,
      label: item.display_name?.trim() || item.id,
      ownedBy: item.owned_by ?? ''
    })
  }
  return [...entries.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export async function listModels(
  endpoint: IntentModelEndpoint,
  apiKey: string | null
): Promise<string[]> {
  return (await listModelEntries(endpoint, apiKey))
    .filter((entry) => !isBannedModel(entry))
    .map((entry) => entry.id)
}
