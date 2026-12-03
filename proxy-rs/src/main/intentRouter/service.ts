import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  INTENT_HOSTS,
  INTENT_ROUTER_BENCH_MAX_REPEAT,
  INTENT_ROUTER_BODY_LIMIT,
  INTENT_ROUTER_ENDPOINT_FILE,
  INTENT_ROUTER_HEALTH_PATH,
  INTENT_ROUTER_HOOK_FILE,
  INTENT_ROUTER_PREVIEW_CHARS,
  INTENT_ROUTER_RECENT_LIMIT,
  INTENT_ROUTER_ROUTE_PATH,
  INTENT_ROUTER_TOKEN_FILE,
  INTENT_ROUTER_TOKEN_HEADER,
  type IntentAdvice,
  type IntentBenchProgress,
  type IntentBenchResult,
  type IntentDiscoveredSource,
  type IntentHost,
  type IntentModelEndpoint,
  type IntentModelEndpointInput,
  type IntentRecentItem,
  type IntentRouteRequest,
  type IntentRouteResponse,
  type IntentRouterConfig,
  type IntentRouterConfigInput,
  type IntentRouterSnapshot,
  type IntentTestResult
} from '../../shared/intentRouter'
import { decideFromClassification, decideFromExplicit, explicitChoice, skipReason } from './advice'
import { runBenchmark } from './benchmark'
import {
  classifyIntent,
  IntentClassifyError,
  listModels,
  resolveApiKey,
  type ClassifyOutcome
} from './classifier'
import {
  IntentConfigError,
  loadIntentConfig,
  mergeIntentConfig,
  saveIntentConfig,
  toConfigView
} from './config'
import { discoverSources } from './discovery'

/** hook 在识别超时之外多等这么久，留给网络与进程开销 */
export const HOOK_TIMEOUT_SLACK_MS = 1_500
const TOKEN_BYTES = 32

export class IntentRouterError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export interface IntentRouterServiceOptions {
  /** 配置文件目录（App 的 userData） */
  configDir: string
  /** hook 脚本、令牌、端口文件所在目录 */
  homeDir: string
  kiroConfigPath: () => string
  /** Magpie 网关写地址的 gateway.json */
  magpieGatewayPath: string
  /** 自动发现时每个来源的超时；测试可调小 */
  discoverTimeoutMs?: number
  /** App 内置的 hook 脚本；开发期或测试可为 null */
  hookSource: string | null
  log?: (message: string) => void
}

function writePrivate(file: string, content: string, mode = 0o600): void {
  const temp = `${file}.tmp`
  writeFileSync(temp, content, { mode })
  chmodSync(temp, mode)
  renameSync(temp, file)
}

function preview(prompt: string): string {
  const flat = prompt.replace(/\s+/g, ' ').trim()
  return flat.length > INTENT_ROUTER_PREVIEW_CHARS
    ? `${flat.slice(0, INTENT_ROUTER_PREVIEW_CHARS)}…`
    : flat
}

export class IntentRouterService {
  private config: IntentRouterConfig
  private loadError: string | null = null
  private server: Server | null = null
  private listeningPort: number | null = null
  private serverError: string | null = null
  private token = ''
  private recent: IntentRecentItem[] = []
  private benchmarking = false

  constructor(private readonly options: IntentRouterServiceOptions) {
    try {
      this.config = loadIntentConfig(options.configDir)
    } catch (error) {
      this.loadError = `配置文件无法读取，暂用默认值：${(error as Error).message}`
      this.config = loadIntentConfig(join(options.configDir, '__missing__'))
    }
  }

  get hookPath(): string {
    return join(this.options.homeDir, INTENT_ROUTER_HOOK_FILE)
  }

  async start(): Promise<void> {
    mkdirSync(this.options.homeDir, { recursive: true, mode: 0o700 })
    this.ensureToken()
    this.installHook()
    this.writeEndpoint()
    await this.applyServerState()
  }

  async stop(): Promise<void> {
    await this.closeServer()
  }

  snapshot(): IntentRouterSnapshot {
    return {
      config: toConfigView(this.config),
      status: {
        listening: this.listeningPort !== null,
        port: this.config.port,
        error: this.serverError ?? this.loadError,
        hookPath: this.hookPath,
        hookInstalled: existsSync(this.hookPath),
        homeDir: this.options.homeDir
      },
      recent: [...this.recent]
    }
  }

  async save(input: IntentRouterConfigInput): Promise<IntentRouterSnapshot> {
    let next: IntentRouterConfig
    try {
      next = mergeIntentConfig(this.config, input)
    } catch (error) {
      if (error instanceof IntentConfigError) throw new IntentRouterError(error.message)
      throw error
    }
    saveIntentConfig(this.options.configDir, next)
    this.config = next
    this.loadError = null
    this.writeEndpoint()
    await this.applyServerState()
    return this.snapshot()
  }

  private endpointById(modelId: string): IntentModelEndpoint {
    const endpoint = this.config.models.find((item) => item.id === modelId)
    if (!endpoint) throw new IntentRouterError('模型不存在')
    return endpoint
  }

  private label(endpoint: IntentModelEndpoint): string {
    return endpoint.label || endpoint.model
  }

  private async classify(endpoint: IntentModelEndpoint, prompt: string): Promise<ClassifyOutcome> {
    return classifyIntent({
      endpoint,
      apiKey: resolveApiKey(endpoint, this.options.kiroConfigPath()),
      intents: this.config.intents,
      prompt,
      timeoutMs: this.config.timeoutMs,
      maxTokens: this.config.maxTokens
    })
  }

  async route(request: IntentRouteRequest): Promise<IntentRouteResponse> {
    const record = (response: IntentRouteResponse): IntentRouteResponse => {
      this.remember(request, response)
      return response
    }
    if (!this.config.enabled) return record({ skip: 'disabled', advice: null })
    const skip = skipReason(request.prompt, this.config.minPromptChars)
    if (skip) return record({ skip, advice: null })
    const context = {
      host: request.host,
      inOrca: request.inOrca,
      latencyMs: null,
      modelLabel: null
    }
    const explicit = explicitChoice(request.prompt)
    if (explicit)
      return record({ skip: null, advice: decideFromExplicit(this.config, explicit, context) })
    const endpoint = this.config.models.find((item) => item.id === this.config.activeModelId)
    if (!endpoint) return record({ skip: 'noModel', advice: null })
    try {
      const outcome = await this.classify(endpoint, request.prompt)
      const advice = decideFromClassification(this.config, outcome.classification, {
        ...context,
        latencyMs: outcome.latencyMs,
        modelLabel: this.label(endpoint)
      })
      return record({ skip: null, advice })
    } catch (error) {
      return record({ skip: 'classifyFailed', advice: null, error: (error as Error).message })
    }
  }

  private remember(request: IntentRouteRequest, response: IntentRouteResponse): void {
    const advice: IntentAdvice | null = response.advice
    this.recent.unshift({
      at: Date.now(),
      host: request.host,
      preview: preview(request.prompt),
      skip: response.skip,
      decision: advice?.decision ?? null,
      intent: advice?.intent ?? null,
      latencyMs: advice?.latencyMs ?? null,
      ...(response.error ? { error: response.error } : {})
    })
    this.recent.length = Math.min(this.recent.length, INTENT_ROUTER_RECENT_LIMIT)
  }

  async testOnce(modelId: string, prompt: string): Promise<IntentTestResult> {
    const endpoint = this.endpointById(modelId)
    try {
      const outcome = await this.classify(endpoint, prompt)
      return {
        classification: outcome.classification,
        latencyMs: outcome.latencyMs,
        rawText: outcome.rawText,
        // 页面测试按「在 Orca 里的 Claude Code」演示建议的样子
        advice: decideFromClassification(this.config, outcome.classification, {
          host: 'claude',
          inOrca: true,
          latencyMs: outcome.latencyMs,
          modelLabel: this.label(endpoint)
        })
      }
    } catch (error) {
      return {
        classification: null,
        latencyMs: 0,
        rawText: error instanceof IntentClassifyError ? error.rawText : '',
        error: (error as Error).message,
        advice: null
      }
    }
  }

  async benchmark(
    modelIds: string[],
    repeat: number,
    onProgress?: (progress: IntentBenchProgress) => void
  ): Promise<IntentBenchResult> {
    if (this.benchmarking) throw new IntentRouterError('已有一轮批量测试在跑')
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > INTENT_ROUTER_BENCH_MAX_REPEAT)
      throw new IntentRouterError(`重复次数必须是 1 到 ${INTENT_ROUTER_BENCH_MAX_REPEAT}`)
    if (!this.config.testCases.length) throw new IntentRouterError('测试集为空')
    const endpoints = [...new Set(modelIds)].map((id) => this.endpointById(id))
    if (!endpoints.length) throw new IntentRouterError('至少选一个模型')
    this.benchmarking = true
    try {
      return await runBenchmark({
        endpoints,
        testCases: this.config.testCases,
        repeat,
        onProgress,
        classify: async (endpoint, prompt) => {
          const outcome = await this.classify(endpoint, prompt)
          return { intent: outcome.classification.intent, latencyMs: outcome.latencyMs }
        }
      })
    } finally {
      this.benchmarking = false
    }
  }

  async fetchModels(input: IntentModelEndpointInput): Promise<string[]> {
    // 借用保存时的校验；apiKey 未传时沿用同 id 已保存端点的密钥。结果不落盘
    let endpoint: IntentModelEndpoint
    try {
      endpoint = mergeIntentConfig(this.config, {
        models: [{ ...input, model: input.model || '-' }]
      }).models[0]
    } catch (error) {
      throw new IntentRouterError((error as Error).message)
    }
    try {
      return await listModels(endpoint, resolveApiKey(endpoint, this.options.kiroConfigPath()))
    } catch (error) {
      throw new IntentRouterError(`拉取模型列表失败：${(error as Error).message}`)
    }
  }

  /** 列出本机反代与 Magpie 网关的可用模型；只读，不落盘 */
  discover(): Promise<IntentDiscoveredSource[]> {
    return discoverSources({
      kiroConfigPath: this.options.kiroConfigPath(),
      magpieGatewayPath: this.options.magpieGatewayPath,
      ...(this.options.discoverTimeoutMs ? { timeoutMs: this.options.discoverTimeoutMs } : {})
    })
  }

  private ensureToken(): void {
    const file = join(this.options.homeDir, INTENT_ROUTER_TOKEN_FILE)
    if (existsSync(file)) {
      const value = readFileSync(file, 'utf8').trim()
      if (value.length >= TOKEN_BYTES) {
        chmodSync(file, 0o600)
        this.token = value
        return
      }
    }
    this.token = randomBytes(TOKEN_BYTES).toString('hex')
    writePrivate(file, `${this.token}\n`)
  }

  private writeEndpoint(): void {
    const file = join(this.options.homeDir, INTENT_ROUTER_ENDPOINT_FILE)
    writePrivate(
      file,
      `${JSON.stringify({ port: this.config.port, hookTimeoutMs: this.config.timeoutMs + HOOK_TIMEOUT_SLACK_MS }, null, 2)}\n`
    )
  }

  /** 内置脚本有变化才覆盖，权限固定为 0755 */
  private installHook(): void {
    const source = this.options.hookSource
    if (!source || !existsSync(source)) return
    const content = readFileSync(source, 'utf8')
    const target = this.hookPath
    if (existsSync(target) && readFileSync(target, 'utf8') === content) return
    writePrivate(target, content, 0o755)
  }

  private async applyServerState(): Promise<void> {
    if (!this.config.enabled) {
      await this.closeServer()
      return
    }
    if (this.server && this.listeningPort === this.config.port) return
    await this.closeServer()
    await this.listen(this.config.port)
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => void this.handle(req, res))
      server.once('error', (error: NodeJS.ErrnoException) => {
        this.serverError =
          error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : `监听失败：${error.message}`
        this.options.log?.(`[IntentRouter] ${this.serverError}`)
        this.server = null
        this.listeningPort = null
        resolve()
      })
      server.listen(port, '127.0.0.1', () => {
        this.server = server
        this.listeningPort = port
        this.serverError = null
        resolve()
      })
    })
  }

  private closeServer(): Promise<void> {
    const server = this.server
    this.server = null
    this.listeningPort = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => server.close(() => resolve()))
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers[INTENT_ROUTER_TOKEN_HEADER]
    if (typeof header !== 'string' || !this.token) return false
    const given = Buffer.from(header)
    const expected = Buffer.from(this.token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      })
      res.end(JSON.stringify(body))
    }
    // 浏览器页面发来的请求一律拒绝：只服务本机 hook
    if (req.headers.origin) return send(403, { error: 'forbidden' })
    const path = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && path === INTENT_ROUTER_HEALTH_PATH)
      return send(200, { ok: true, enabled: this.config.enabled })
    if (path !== INTENT_ROUTER_ROUTE_PATH) return send(404, { error: 'notFound' })
    if (req.method !== 'POST') return send(405, { error: 'methodNotAllowed' })
    if (!this.authorized(req)) return send(401, { error: 'unauthorized' })
    let body: string
    try {
      body = await readBody(req)
    } catch {
      return send(413, { error: 'tooLarge' })
    }
    let request: IntentRouteRequest
    try {
      request = parseRouteRequest(JSON.parse(body))
    } catch {
      return send(400, { error: 'invalidRequest' })
    }
    send(200, await this.route(request))
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > INTENT_ROUTER_BODY_LIMIT) {
        reject(new Error('tooLarge'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function parseRouteRequest(value: unknown): IntentRouteRequest {
  const raw = value as Partial<IntentRouteRequest> | null
  if (!raw || typeof raw.prompt !== 'string') throw new Error('invalidRequest')
  const host: IntentHost = (INTENT_HOSTS as readonly string[]).includes(raw.host as string)
    ? (raw.host as IntentHost)
    : 'unknown'
  return {
    prompt: raw.prompt,
    host,
    inOrca: raw.inOrca === true,
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {})
  }
}
