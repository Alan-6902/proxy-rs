import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_INTENTS,
  INTENT_ROUTER_HOME_SEGMENTS,
  INTENT_ROUTER_TOKEN_HEADER,
  MAGPIE_DEFAULT_ADDR,
  defaultIntentRouterConfig,
  type IntentClassification
} from '../../src/shared/intentRouter'
import {
  IntentConfigError,
  mergeIntentConfig,
  toConfigView,
  loadIntentConfig,
  saveIntentConfig
} from '../../src/main/intentRouter/config'
import {
  isBannedModel,
  parseClassification,
  buildSystemPrompt
} from '../../src/main/intentRouter/classifier'
import { readMagpieAddr } from '../../src/main/intentRouter/discovery'
import {
  decideFromClassification,
  decideFromExplicit,
  dispatchCommand,
  explicitChoice,
  skipReason
} from '../../src/main/intentRouter/advice'
import { percentile, summarize } from '../../src/main/intentRouter/benchmark'
import { IntentRouterService, parseRouteRequest } from '../../src/main/intentRouter/service'

const run = promisify(execFile)
const HOOK = resolve(import.meta.dirname, '../../resources/intent-router/intent-hook.py')

const inOrca = { host: 'claude' as const, inOrca: true, latencyMs: 1200, modelLabel: 'fake' }
const classified = (patch: Partial<IntentClassification>): IntentClassification => ({
  intent: 'explain',
  confidence: 0.9,
  scale: 'large',
  reason: '读码解释',
  ...patch
})

describe('配置校验', () => {
  const base = defaultIntentRouterConfig()
  const endpoint = {
    id: 'm1',
    label: 'Fake',
    protocol: 'anthropic' as const,
    baseUrl: 'http://127.0.0.1:1/',
    model: 'flash',
    keySource: 'manual' as const,
    apiKey: 'secret-1'
  }

  it('去掉末尾斜杠、保留密钥，视图里只给 hasApiKey', () => {
    const config = mergeIntentConfig(base, { models: [endpoint], activeModelId: 'm1' })
    expect(config.models[0]).toMatchObject({ baseUrl: 'http://127.0.0.1:1', apiKey: 'secret-1' })
    const view = toConfigView(config)
    expect(view.models[0]).toMatchObject({ hasApiKey: true })
    expect(JSON.stringify(view)).not.toContain('secret-1')
  })

  it('apiKey 不传沿用原值，传空串清除', () => {
    const saved = mergeIntentConfig(base, { models: [endpoint] })
    const { apiKey: _drop, ...withoutKey } = endpoint
    expect(mergeIntentConfig(saved, { models: [withoutKey] }).models[0].apiKey).toBe('secret-1')
    expect(
      mergeIntentConfig(saved, { models: [{ ...withoutKey, apiKey: '' }] }).models[0].apiKey
    ).toBeUndefined()
  })

  it('非法输入整次拒绝', () => {
    expect(() =>
      mergeIntentConfig(base, { models: [{ ...endpoint, baseUrl: 'file:///etc' }] })
    ).toThrow(IntentConfigError)
    expect(() => mergeIntentConfig(base, { models: [endpoint, endpoint] })).toThrow(/重复/)
    expect(() =>
      mergeIntentConfig(base, { intents: [{ ...DEFAULT_INTENTS[0], model: '', effort: 'high' }] })
    ).toThrow(/必须指定模型/)
    expect(() =>
      mergeIntentConfig(base, { intents: [{ ...DEFAULT_INTENTS[0], id: 'other' }] })
    ).toThrow(/保留字/)
    expect(() => mergeIntentConfig(base, { port: 80 })).toThrow(IntentConfigError)
  })

  it('删掉当前模型时清空 activeModelId；落盘后能读回且权限为 0600', () => {
    const config = mergeIntentConfig(base, { models: [endpoint], activeModelId: 'm1' })
    expect(mergeIntentConfig(config, { models: [] }).activeModelId).toBeNull()
    const dir = mkdtempSync(join(tmpdir(), 'intent-config-'))
    saveIntentConfig(dir, config)
    expect(loadIntentConfig(dir)).toEqual(config)
    expect(statSync(join(dir, 'intent-router.json')).mode & 0o777).toBe(0o600)
  })
})

describe('识别结果解析', () => {
  it('容忍代码块和前后废话', () => {
    const raw =
      '好的：\n```json\n{"intent":"review","confidence":0.83,"scale":"large","reason":"并发评审"}\n```'
    expect(parseClassification(raw, DEFAULT_INTENTS)).toEqual({
      intent: 'review',
      confidence: 0.83,
      scale: 'large',
      reason: '并发评审'
    })
  })

  it('未知类别当 other，置信度夹到 0~1，规模缺省为 small', () => {
    expect(
      parseClassification('{"intent":"deploy","confidence":7}', DEFAULT_INTENTS)
    ).toMatchObject({
      intent: 'other',
      confidence: 1,
      scale: 'small'
    })
  })

  it('没有 JSON 时报错并带回原文', () => {
    expect(() => parseClassification('我觉得是评审', DEFAULT_INTENTS)).toThrow(/没有 JSON/)
  })

  it('系统提示列出全部意图和 other', () => {
    const prompt = buildSystemPrompt(DEFAULT_INTENTS)
    for (const item of DEFAULT_INTENTS) expect(prompt).toContain(`- ${item.id}：`)
    expect(prompt).toContain('- other：')
  })
})

describe('跳过与点名', () => {
  it('跳过斜杠命令、过短消息和 Orca worker 前导语', () => {
    expect(skipReason('/compact', 8)).toBe('slashCommand')
    expect(skipReason('好的', 8)).toBe('tooShort')
    expect(
      skipReason(
        '> You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
        8
      )
    ).toBe('workerPrompt')
    expect(skipReason('解释一下号池调度的实现', 8)).toBeNull()
  })

  it('点名派发与点名自己做', () => {
    expect(explicitChoice('这个交给 agy 去读一下')).toEqual({
      decision: 'dispatch',
      agent: 'antigravity'
    })
    expect(explicitChoice('让 codex 评审一下这次改动')).toEqual({
      decision: 'dispatch',
      agent: 'codex'
    })
    expect(explicitChoice('这次你自己做，不要派')).toEqual({ decision: 'self' })
    // 「用 X」「我自己做」不算点名
    expect(explicitChoice('这段是用 claude 写的代码，解释一下')).toBeNull()
    expect(explicitChoice('我自己做了一半，你帮我看看')).toBeNull()
  })
})

describe('决策与降级', () => {
  const config = { intents: DEFAULT_INTENTS, minConfidence: 0.6 }

  it('满足条件时建议派发，并给出完整命令模板', () => {
    const advice = decideFromClassification(config, classified({}), inOrca)
    expect(advice).toMatchObject({
      decision: 'dispatch',
      agent: 'antigravity',
      model: 'gemini-4-hydrogen',
      effort: 'medium'
    })
    expect(advice.text).toContain('--agent antigravity --model gemini-4-hydrogen --effort medium')
    expect(advice.text).toContain('【意图路由建议】')
  })

  it('置信度低、规模小、不在 Orca、派给自己都降级成自己做', () => {
    expect(decideFromClassification(config, classified({ confidence: 0.3 }), inOrca)).toMatchObject(
      {
        decision: 'self',
        downgrade: expect.stringContaining('置信度')
      }
    )
    expect(decideFromClassification(config, classified({ scale: 'small' }), inOrca).decision).toBe(
      'self'
    )
    expect(
      decideFromClassification(config, classified({}), { ...inOrca, inOrca: false })
    ).toMatchObject({
      decision: 'self',
      downgrade: expect.stringContaining('不在 Orca')
    })
    const codexIntents = DEFAULT_INTENTS.map((item) =>
      item.id === 'explain' ? { ...item, agent: 'codex' as const } : item
    )
    expect(
      decideFromClassification({ ...config, intents: codexIntents }, classified({}), {
        ...inOrca,
        host: 'codex'
      })
    ).toMatchObject({ decision: 'self', downgrade: expect.stringContaining('当前宿主') })
  })

  it('策略为自己做、先问用户、其他时分别处理', () => {
    expect(
      decideFromClassification(config, classified({ intent: 'diagnose' }), inOrca).decision
    ).toBe('self')
    const askIntents = DEFAULT_INTENTS.map((item) =>
      item.id === 'explain' ? { ...item, executor: 'ask' as const } : item
    )
    const ask = decideFromClassification({ ...config, intents: askIntents }, classified({}), inOrca)
    expect(ask.decision).toBe('ask')
    expect(ask.text).toContain('结构化询问')
    const other = decideFromClassification(config, classified({ intent: 'other' }), inOrca)
    expect(other).toMatchObject({ decision: 'none', text: '' })
  })

  it('点名派发沿用策略表里同 agent 的模型', () => {
    const advice = decideFromExplicit(
      config,
      { decision: 'dispatch', agent: 'antigravity' },
      inOrca
    )
    expect(advice).toMatchObject({
      decision: 'dispatch',
      explicit: true,
      model: 'gemini-4-neon',
      effort: 'xhigh'
    })
  })

  it('命令模板只在有模型时带强度，含特殊字符的模型名加引号', () => {
    expect(dispatchCommand('codex', '', 'high')).not.toContain('--effort')
    expect(dispatchCommand('claude', 'opus 5', 'high')).toContain("--model 'opus 5' --effort high")
  })
})

describe('批量统计', () => {
  it('分位数取真实样本，失败不计入耗时', () => {
    expect(percentile([100, 200, 300, 400], 50)).toBe(200)
    expect(percentile([100, 200, 300, 400], 95)).toBe(400)
    expect(percentile([], 50)).toBeNull()
    const result = summarize('m', 'M', [
      { index: 0, expected: 'a', got: 'a', ok: true, latencyMs: 300 },
      { index: 1, expected: 'b', got: 'a', ok: false, latencyMs: 100 },
      { index: 2, expected: 'c', got: null, ok: false, latencyMs: null, error: '超时' }
    ])
    expect(result).toMatchObject({
      total: 3,
      correct: 1,
      errors: 1,
      avgMs: 200,
      p50Ms: 100,
      minMs: 100,
      maxMs: 300
    })
    expect(result.accuracy).toBeCloseTo(1 / 3)
  })

  it('请求体解析：未知宿主归 unknown，inOrca 只认 true', () => {
    expect(parseRouteRequest({ prompt: 'x', host: 'vim', inOrca: 'yes' })).toEqual({
      prompt: 'x',
      host: 'unknown',
      inOrca: false
    })
    expect(() => parseRouteRequest({ host: 'claude' })).toThrow()
  })
})

/** 假的 Anthropic 兼容端点：按提示词里的关键字回固定分类，记下收到的请求 */
function fakeModel(): Promise<{
  server: Server
  url: string
  requests: Array<Record<string, unknown>>
}> {
  const requests: Array<Record<string, unknown>> = []
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      requests.push({ path: req.url, key: req.headers['x-api-key'] })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            { id: 'flash', display_name: 'Flash', owned_by: 'fake' },
            { id: 'flash', owned_by: 'fake' },
            { id: 'agy-cli/gemini-4-neon', owned_by: 'agy-cli' },
            { id: 'antigravity-rs/claude', owned_by: 'antigravity-rs' },
            { id: 'devin/gemini-4-neon', owned_by: 'devin' }
          ]
        })
      )
      return
    }
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const parsed = JSON.parse(body) as { messages: Array<{ content: string }> }
      requests.push({ path: req.url, key: req.headers['x-api-key'], body: parsed })
      const text = parsed.messages[0].content
      const intent = text.includes('解释') ? 'explain' : text.includes('评审') ? 'review' : 'other'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          content: [
            { type: 'thinking', thinking: '...' },
            {
              type: 'text',
              text: JSON.stringify({ intent, confidence: 0.9, scale: 'large', reason: '测试' })
            }
          ]
        })
      )
    })
  })
  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () =>
      done({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests })
    )
  )
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => done(port))
    })
  })
}

describe('服务与 hook 端到端', () => {
  let home: string
  let service: IntentRouterService
  let model: Awaited<ReturnType<typeof fakeModel>>
  let port: number

  let offlinePort: number

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'intent-home-'))
    model = await fakeModel()
    port = await freePort()
    offlinePort = await freePort()
    const modelPort = Number(new URL(model.url).port)
    const kiroConfig = join(home, 'config.json')
    // kiro 指向假端点；qoder、aihub 指向没人监听的端口
    writeFileSync(
      kiroConfig,
      JSON.stringify({
        apiKey: 'kiro-client-key',
        port: modelPort,
        qoderPort: offlinePort,
        aihubPort: offlinePort
      })
    )
    const gateway = join(home, 'gateway.json')
    writeFileSync(gateway, JSON.stringify({ addr: `127.0.0.1:${modelPort}` }))
    service = new IntentRouterService({
      configDir: join(home, 'userData'),
      homeDir: join(home, ...INTENT_ROUTER_HOME_SEGMENTS),
      kiroConfigPath: () => kiroConfig,
      magpieGatewayPath: gateway,
      discoverTimeoutMs: 1_500,
      hookSource: HOOK
    })
    await service.start()
    await service.save({
      port,
      models: [
        {
          id: 'fake',
          label: 'Fake',
          protocol: 'anthropic',
          baseUrl: model.url,
          model: 'flash',
          keySource: 'kiroConfig'
        }
      ],
      activeModelId: 'fake'
    })
  })

  afterEach(async () => {
    await service.stop()
    await new Promise((done) => model.server.close(done))
  })

  const token = (): string =>
    readFileSync(join(home, ...INTENT_ROUTER_HOME_SEGMENTS, 'token'), 'utf8').trim()
  const post = (headers: Record<string, string>, body: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/v1/route`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })

  it('安装 hook 脚本、令牌只给本用户读', () => {
    const dir = join(home, ...INTENT_ROUTER_HOME_SEGMENTS)
    expect(service.snapshot().status).toMatchObject({ listening: true, hookInstalled: true })
    expect(statSync(join(dir, 'token')).mode & 0o777).toBe(0o600)
    expect(statSync(join(dir, 'intent-hook.py')).mode & 0o777).toBe(0o755)
    expect(JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8'))).toMatchObject({ port })
  })

  it('无令牌 401、带 Origin 403、正确请求返回建议并用 kiro-rs 的客户端密钥', async () => {
    expect((await post({}, { prompt: '解释一下号池调度' })).status).toBe(401)
    expect(
      (
        await post(
          { origin: 'https://evil.example', [INTENT_ROUTER_TOKEN_HEADER]: token() },
          { prompt: 'x' }
        )
      ).status
    ).toBe(403)
    const response = await post(
      { [INTENT_ROUTER_TOKEN_HEADER]: token() },
      { prompt: '解释一下号池调度的实现', host: 'claude', inOrca: true }
    )
    const body = (await response.json()) as { advice: { decision: string; intent: string } }
    expect(body.advice).toMatchObject({ decision: 'dispatch', intent: 'explain' })
    expect(model.requests[0]).toMatchObject({ path: '/v1/messages', key: 'kiro-client-key' })
    expect(service.snapshot().recent[0]).toMatchObject({ host: 'claude', decision: 'dispatch' })
  })

  it('关闭服务后不再监听', async () => {
    await service.save({ enabled: false })
    expect(service.snapshot().status.listening).toBe(false)
    await expect(post({ [INTENT_ROUTER_TOKEN_HEADER]: token() }, { prompt: 'x' })).rejects.toThrow()
  })

  it('自动发现：读 kiro-rs 端口与密钥、Magpie 不带密钥、离线只标状态、排除 agy', async () => {
    const sources = await service.discover()
    expect(sources.map((item) => item.kind)).toEqual(['kiro', 'qoder', 'aihub', 'magpie'])
    const [kiro, qoder, , magpie] = sources
    expect(kiro).toMatchObject({
      online: true,
      baseUrl: model.url,
      keySource: 'kiroConfig',
      excluded: 2,
      models: [
        { id: 'devin/gemini-4-neon', label: 'devin/gemini-4-neon' },
        { id: 'flash', label: 'Flash' }
      ]
    })
    expect(qoder).toMatchObject({
      online: false,
      baseUrl: `http://127.0.0.1:${offlinePort}`,
      models: []
    })
    expect(magpie).toMatchObject({ online: true, keySource: 'none', baseUrl: model.url })
    const listCalls = model.requests.filter((item) => item.path === '/v1/models')
    expect(listCalls.map((item) => item.key).sort()).toEqual(['kiro-client-key', undefined])
    // 手动拉列表同样排除 agy
    expect(
      await service.fetchModels({
        id: 'x',
        label: '',
        protocol: 'anthropic',
        baseUrl: model.url,
        model: '',
        keySource: 'none'
      })
    ).toEqual(['devin/gemini-4-neon', 'flash'])
  })

  it('Magpie 地址只认本机，文件缺失或被改成外部地址时退回默认', () => {
    const file = join(home, 'gw.json')
    expect(readMagpieAddr(file)).toBe(MAGPIE_DEFAULT_ADDR)
    writeFileSync(file, JSON.stringify({ addr: 'evil.example:443' }))
    expect(readMagpieAddr(file)).toBe(MAGPIE_DEFAULT_ADDR)
    writeFileSync(file, JSON.stringify({ addr: '127.0.0.1:4000' }))
    expect(readMagpieAddr(file)).toBe('127.0.0.1:4000')
    expect(isBannedModel({ id: 'gemini-4-neon', ownedBy: 'agy-cli' })).toBe(true)
    expect(isBannedModel({ id: 'magpie/agyle', ownedBy: '' })).toBe(false)
  })

  it('批量对比逐条记录并汇总', async () => {
    await service.save({
      testCases: [
        { expected: 'explain', prompt: '解释一下这段代码' },
        { expected: 'review', prompt: '评审并发逻辑' },
        { expected: 'implement', prompt: '实现一个开关' }
      ]
    })
    const progress: number[] = []
    const result = await service.benchmark(['fake'], 2, (item) => progress.push(item.done))
    expect(result.models[0]).toMatchObject({ total: 6, correct: 4, errors: 0 })
    expect(progress.at(-1)).toBe(6)
  })

  describe('hook 脚本各宿主输出', () => {
    const hook = async (
      host: string,
      payload: unknown,
      env: Record<string, string> = {}
    ): Promise<string> => {
      const child = execFile('python3', [HOOK, host], {
        env: { PATH: process.env.PATH ?? '', HOME: home, ORCA_TERMINAL_HANDLE: 'term_test', ...env }
      })
      child.stdin?.end(JSON.stringify(payload))
      let out = ''
      child.stdout?.on('data', (chunk) => (out += chunk))
      await new Promise((done) => child.on('close', done))
      return out.trim()
    }
    const prompt = { prompt: '解释一下号池调度的实现' }

    it('claude / codex 注入 additionalContext', async () => {
      for (const host of ['claude', 'codex']) {
        const out = JSON.parse(await hook(host, prompt))
        expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit')
        expect(out.hookSpecificOutput.additionalContext).toContain('经 Orca 派给 antigravity')
      }
    })

    it('cursor 永远 continue，kiro 输出纯文本', async () => {
      const cursor = JSON.parse(await hook('cursor', prompt))
      expect(cursor).toMatchObject({
        continue: true,
        additional_context: expect.stringContaining('【意图路由建议】')
      })
      expect(await hook('kiro', prompt)).toContain('【意图路由建议】')
    })

    it('识别为 other、服务关闭、开关关闭时静默放行', async () => {
      expect(await hook('claude', { prompt: '现在几点了呢朋友' })).toBe('{}')
      expect(await hook('claude', prompt, { PROXY_RS_INTENT_ROUTER: '0' })).toBe('{}')
      await service.save({ enabled: false })
      expect(await hook('claude', prompt)).toBe('{}')
      expect(JSON.parse(await hook('cursor', prompt))).toEqual({ continue: true })
      expect(await hook('kiro', prompt)).toBe('')
    })

    it('不在 Orca 时降级为自己做；空输入、坏输入、未知宿主都正常退出', async () => {
      const outside = JSON.parse(await hook('claude', prompt, { ORCA_TERMINAL_HANDLE: '' }))
      expect(outside.hookSpecificOutput.additionalContext).toContain('不在 Orca')
      expect(await hook('claude', '')).toBe('{}')
      expect(await hook('claude', 'not json')).toBe('{}')
      const { stdout } = await run('python3', [HOOK, 'vim'], {
        env: { PATH: process.env.PATH ?? '', HOME: home }
      })
      expect(stdout).toBe('')
    })
  })
})
