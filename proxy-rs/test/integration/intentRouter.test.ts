import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_INTENTS,
  DEFAULT_TEST_CASES,
  INTENT_EVOLVE_INTERVAL_MS,
  INTENT_ROUTER_BODY_LIMIT,
  INTENT_ROUTER_CONFIG_VERSION,
  INTENT_ROUTER_HOME_SEGMENTS,
  INTENT_ROUTER_TOKEN_HEADER,
  INTENT_ROUTE_CONTEXT_CHARS,
  INTENT_TIER_IDS,
  MAGPIE_DEFAULT_ADDR,
  defaultIntentRouterConfig,
  intentPolicyKey,
  mergeIntentEdits,
  type IntentClassification,
  type IntentEvolveSchedule,
  type IntentFeedbackEvent,
  type IntentPolicy,
  type IntentRouteEvent,
  type IntentRouterSnapshot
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
import { IntentEventStore, similarity } from '../../src/main/intentRouter/events'
import { followUpSignal, parseChoice } from '../../src/main/intentRouter/feedback'
import { categoryOf } from '../../src/main/intentRouter/stats'
import {
  decideFromClassification,
  decideFromExplicit,
  dispatchCommand,
  explicitChoice,
  skipReason
} from '../../src/main/intentRouter/advice'
import {
  AGENT_MODELS_TTL_MS,
  AgentModelCatalog,
  codexCatalogPath,
  parseAgyModels,
  parseClaudePicker,
  parseCodexCatalog,
  parseCursorModels
} from '../../src/main/intentRouter/agentModels'
import { percentile, summarize } from '../../src/main/intentRouter/benchmark'
import { computeEffects, computeSuggestions } from '../../src/main/intentRouter/evolve'
import {
  buildDispatchEvidence,
  buildDispatchSpec,
  dispatchSummary,
  dispatchWindow,
  linkTasks,
  reviewMessages
} from '../../src/main/intentRouter/dispatchReview'
import { IntentRouterService, parseRouteRequest } from '../../src/main/intentRouter/service'
import {
  JEV_MAX_OPTIONS,
  JEV_OTHER_OPTIONS,
  jevOptions,
  jevState,
  jevTop,
  type JevClient
} from '../../src/main/intentRouter/jev'
import { parseOrcaTime, type OrcaClient, type OrcaTask } from '../../src/main/intentRouter/orca'
import {
  DISPATCH_TABLE_BEGIN,
  DISPATCH_TABLE_END,
  renderDispatchTable,
  replaceDispatchTable
} from '../../src/main/intentRouter/dispatchRules'
import {
  DEFAULT_INTENT_ROUTER_TAB,
  INTENT_ROUTER_TABS,
  mergeRefreshedSnapshot,
  normalizeIntentRouterTab,
  sameExceptIntents
} from '../../src/renderer/src/components/pages/intentRouter/format'
import { intentRouterEn, intentRouterZh } from '../../src/renderer/src/i18n/locales/intentRouter'

const run = promisify(execFile)
const HOOK = resolve(import.meta.dirname, '../../resources/intent-router/intent-hook.py')

const inOrca = { host: 'claude' as const, inOrca: true, latencyMs: 1200, modelLabel: 'fake' }
const classified = (patch: Partial<IntentClassification>): IntentClassification => ({
  intent: 'small',
  confidence: 0.9,
  scale: 'large',
  reason: '轻量整理',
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

  it('非法输入整次拒绝（含增删档位行、未知 id 与强度缺少模型）', () => {
    expect(() =>
      mergeIntentConfig(base, { models: [{ ...endpoint, baseUrl: 'file:///etc' }] })
    ).toThrow(IntentConfigError)
    expect(() => mergeIntentConfig(base, { models: [endpoint, endpoint] })).toThrow(/重复/)
    expect(() =>
      mergeIntentConfig(base, {
        intents: DEFAULT_INTENTS.map((item, idx) =>
          idx === 0 ? { ...item, model: '', effort: 'high' } : item
        )
      })
    ).toThrow(/必须指定模型/)
    expect(() =>
      mergeIntentConfig(base, {
        intents: DEFAULT_INTENTS.map((item, idx) =>
          idx === 0 ? { ...item, id: 'other' as unknown as IntentPolicy['id'] } : item
        )
      })
    ).toThrow(IntentConfigError)
    // 禁止删行或新增行
    expect(() => mergeIntentConfig(base, { intents: DEFAULT_INTENTS.slice(0, 6) })).toThrow(
      /固定七档/
    )
    expect(() =>
      mergeIntentConfig(base, {
        intents: [
          ...DEFAULT_INTENTS,
          { ...DEFAULT_INTENTS[0], id: 'extra' as unknown as IntentPolicy['id'] }
        ]
      })
    ).toThrow(IntentConfigError)
    expect(() => mergeIntentConfig(base, { port: 80 })).toThrow(IntentConfigError)
    expect(() =>
      mergeIntentConfig(base, {
        evolveSchedule: 'hourly' as unknown as IntentEvolveSchedule
      })
    ).toThrow(/evolveSchedule/)
    expect(() =>
      mergeIntentConfig(base, {
        evolveEffort: 'high',
        evolveModel: ''
      })
    ).toThrow(/必须指定模型/)
  })

  it('固定七档顺序与显示名锁定，不允许覆盖档名', () => {
    const reversed = [...DEFAULT_INTENTS]
      .reverse()
      .map((item) => ({ ...item, label: `改名-${item.id}` }))
    const merged = mergeIntentConfig(base, { intents: reversed })
    expect(merged.intents.map((item) => [item.id, item.label])).toEqual([
      ['hardest', '最复杂'],
      ['review', '评审'],
      ['research', '调研'],
      ['lookup', '只读查找'],
      ['develop', '开发'],
      ['small', '小改'],
      ['gui', '界面']
    ])
  })

  it('老配置缺少自进化定时复盘与 worker 字段时按默认值补齐', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent-config-'))
    writeFileSync(
      join(dir, 'intent-router.json'),
      JSON.stringify({
        version: INTENT_ROUTER_CONFIG_VERSION,
        enabled: true,
        port: 12895,
        activeModelId: null,
        timeoutMs: 6000,
        maxTokens: 300,
        minConfidence: 0.6,
        askBelow: 0.85,
        minPromptChars: 8,
        evolveWorktree: '/tmp/legacy-wt',
        models: [],
        intents: DEFAULT_INTENTS,
        testCases: DEFAULT_TEST_CASES,
        examples: []
      })
    )
    const loaded = loadIntentConfig(dir)
    expect(loaded).toMatchObject({
      evolveWorktree: '/tmp/legacy-wt',
      evolveSchedule: 'off',
      evolveAgent: 'claude',
      evolveModel: '',
      evolveEffort: ''
    })
  })

  it('版本 6 四档配置加载时自动备份并迁移为固定七档，且迁移幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent-config-'))
    const file = join(dir, 'intent-router.json')
    const v6Raw = `${JSON.stringify(
      {
        version: 6,
        enabled: true,
        classifyEnabled: false,
        port: 12998,
        activeModelId: 'm1',
        evolveWorktree: '/tmp/v6-wt',
        models: [endpoint],
        intents: [
          {
            id: 'strong',
            label: '强',
            description: '旧强档说明',
            agent: 'claude',
            model: 'group/x[1m]',
            effort: ''
          },
          {
            id: 'medium',
            label: '中',
            description: '旧中档说明',
            agent: 'antigravity',
            model: 'gemini-4-neon-xhigh',
            effort: ''
          },
          {
            id: 'weak',
            label: '弱',
            description: '旧弱档说明',
            agent: 'antigravity',
            model: 'gemini-4-neon',
            effort: 'medium'
          },
          {
            id: 'gui',
            label: '界面',
            description: '旧界面说明',
            agent: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'max'
          }
        ],
        testCases: [
          { expected: 'strong', prompt: '旧强档测试' },
          { expected: 'weak', prompt: '旧弱档测试' }
        ],
        examples: []
      },
      null,
      2
    )}\n`
    writeFileSync(file, v6Raw)

    const fixedNow = (): number => new Date(2026, 11, 8, 9, 20, 30).getTime()
    const migrated = loadIntentConfig(dir, fixedNow)

    // 1. 版本升到 7，策略与测试集换成七档默认值，保留其它用户设置与密钥
    expect(migrated.version).toBe(INTENT_ROUTER_CONFIG_VERSION)
    expect(migrated.intents).toEqual(DEFAULT_INTENTS)
    expect(migrated.testCases).toEqual(DEFAULT_TEST_CASES)
    expect(migrated.port).toBe(12998)
    expect(migrated.evolveWorktree).toBe('/tmp/v6-wt')
    expect(migrated.models[0]).toMatchObject({ id: 'm1', apiKey: 'secret-1' })

    // 2. 同目录生成带时间戳的原样备份，权限 0600
    const backups = readdirSync(dir).filter((name) => name.startsWith('intent-router.bak-'))
    expect(backups).toEqual(['intent-router.bak-20261208-092030.json'])
    const backupFile = join(dir, backups[0])
    expect(readFileSync(backupFile, 'utf8')).toBe(v6Raw)
    expect(statSync(backupFile).mode & 0o777).toBe(0o600)

    // 3. 磁盘上的主配置文件已升级成新格式
    const savedOnDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      version: number
      intents: IntentPolicy[]
    }
    expect(savedOnDisk.version).toBe(INTENT_ROUTER_CONFIG_VERSION)
    expect(savedOnDisk.intents).toEqual(DEFAULT_INTENTS)

    // 4. 幂等：再次加载不产生新备份、不改动磁盘配置
    const rawAfterFirstLoad = readFileSync(file, 'utf8')
    const secondLoad = loadIntentConfig(dir, () => new Date(2026, 11, 8, 9, 21, 0).getTime())
    expect(secondLoad).toEqual(migrated)
    expect(readdirSync(dir).filter((name) => name.startsWith('intent-router.bak-'))).toEqual(
      backups
    )
    expect(readFileSync(file, 'utf8')).toBe(rawAfterFirstLoad)
  })

  it('旧格式多行任务类型加载时自动备份并迁移为固定七档，且迁移幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent-config-'))
    const file = join(dir, 'intent-router.json')
    const legacyRaw = `${JSON.stringify(
      {
        version: 5,
        enabled: true,
        classifyEnabled: false,
        port: 12999,
        activeModelId: 'm1',
        evolveWorktree: '/tmp/my-wt',
        models: [endpoint],
        intents: [
          {
            id: 'diagnose',
            label: '根因诊断',
            description: '旧的根因诊断说明',
            agent: 'claude',
            model: 'group/x[1m]',
            effort: '',
            note: '旧条件'
          },
          {
            id: 'implement',
            label: '明确范围的实现',
            description: '旧的实现说明',
            agent: 'antigravity',
            model: 'gemini-4-neon',
            effort: 'xhigh',
            note: '旧实现条件'
          },
          {
            id: 'desktopGui',
            label: '桌面界面操作',
            description: '旧的界面说明',
            agent: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'max',
            dispatchSmall: true,
            note: '旧界面条件'
          }
        ],
        testCases: [{ expected: 'diagnose', prompt: '旧用例' }],
        examples: []
      },
      null,
      2
    )}\n`
    writeFileSync(file, legacyRaw)

    const fixedNow = (): number => new Date(2026, 11, 8, 9, 30, 45).getTime()
    const migrated = loadIntentConfig(dir, fixedNow)

    // 1. 策略换成七档默认值，保留其它用户设置与密钥
    expect(migrated.version).toBe(INTENT_ROUTER_CONFIG_VERSION)
    expect(migrated.intents).toEqual(DEFAULT_INTENTS)
    expect(migrated.testCases).toEqual(DEFAULT_TEST_CASES)
    expect(migrated.port).toBe(12999)
    expect(migrated.evolveWorktree).toBe('/tmp/my-wt')
    expect(migrated.models[0]).toMatchObject({ id: 'm1', apiKey: 'secret-1' })

    // 2. 同目录生成带时间戳的原样备份，权限 0600
    const backups = readdirSync(dir).filter((name) => name.startsWith('intent-router.bak-'))
    expect(backups).toEqual(['intent-router.bak-20261208-093045.json'])
    const backupFile = join(dir, backups[0])
    expect(readFileSync(backupFile, 'utf8')).toBe(legacyRaw)
    expect(statSync(backupFile).mode & 0o777).toBe(0o600)

    // 3. 磁盘上的主配置文件已升级成新格式
    const savedOnDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      version: number
      intents: IntentPolicy[]
    }
    expect(savedOnDisk.version).toBe(INTENT_ROUTER_CONFIG_VERSION)
    expect(savedOnDisk.intents).toEqual(DEFAULT_INTENTS)

    // 4. 幂等：再次加载不产生新备份、不改动磁盘配置
    const rawAfterFirstLoad = readFileSync(file, 'utf8')
    const secondLoad = loadIntentConfig(dir, () => new Date(2026, 11, 8, 9, 31, 0).getTime())
    expect(secondLoad).toEqual(migrated)
    expect(readdirSync(dir).filter((name) => name.startsWith('intent-router.bak-'))).toEqual(
      backups
    )
    expect(readFileSync(file, 'utf8')).toBe(rawAfterFirstLoad)
  })

  it('无版本号的更老格式同样备份并迁移；已是新格式的自定义配置加载时不覆盖、不备份', () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'intent-config-'))
    const legacyRaw = JSON.stringify({
      intents: [
        {
          id: 'diagnose',
          label: '诊断',
          description: '查根因',
          executor: 'self',
          agent: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'high',
          note: '旧条件'
        }
      ],
      models: []
    })
    writeFileSync(join(legacyDir, 'intent-router.json'), legacyRaw)
    const migrated = loadIntentConfig(legacyDir, () => new Date(2026, 11, 8, 10, 0, 0).getTime())
    expect(migrated.intents).toEqual(DEFAULT_INTENTS)
    expect(readdirSync(legacyDir).filter((name) => name.startsWith('intent-router.bak-'))).toEqual([
      'intent-router.bak-20261208-100000.json'
    ])

    // 已是新格式且用户改过其中一档：再加载原样保留且绝不生成备份
    const modernDir = mkdtempSync(join(tmpdir(), 'intent-config-'))
    const customConfig = mergeIntentConfig(base, {
      intents: DEFAULT_INTENTS.map((item) =>
        item.id === 'small'
          ? { ...item, description: '只做机械整理', model: 'gemini-4-neon', effort: 'low' }
          : item
      )
    })
    saveIntentConfig(modernDir, customConfig)
    const beforeRaw = readFileSync(join(modernDir, 'intent-router.json'), 'utf8')
    const reloaded = loadIntentConfig(modernDir)
    expect(reloaded).toEqual(customConfig)
    expect(readFileSync(join(modernDir, 'intent-router.json'), 'utf8')).toBe(beforeRaw)
    expect(readdirSync(modernDir).filter((name) => name.startsWith('intent-router.bak-'))).toEqual(
      []
    )
  })

  it('antigravity 的 xhigh 强度既可写进 model 也可通过 effort 换算派发', () => {
    const xhigh = dispatchCommand('antigravity', 'gemini-4-neon', 'xhigh')
    expect(xhigh).toContain('--model gemini-4-neon-xhigh')
    expect(xhigh).not.toContain('--effort')
    expect(dispatchCommand('antigravity', 'gemini-4-neon-xhigh', '')).toContain(
      '--model gemini-4-neon-xhigh'
    )
    expect(dispatchCommand('antigravity', 'gemini-4-neon', 'high')).toContain(
      '--model gemini-4-neon --effort high'
    )
    expect(dispatchCommand('claude', 'opus', 'xhigh')).toContain('--model opus --effort xhigh')
    expect(() =>
      mergeIntentConfig(base, {
        evolveAgent: 'antigravity',
        evolveModel: 'gemini-4-neon',
        evolveEffort: 'xhigh'
      })
    ).not.toThrow()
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

describe('策略表合并：页面保存不盖掉后台的改动', () => {
  const base = DEFAULT_INTENTS.map((item) => ({ ...item }))
  const patch = (
    items: IntentPolicy[],
    id: IntentPolicy['id'],
    change: Partial<IntentPolicy>
  ): IntentPolicy[] => items.map((item) => (item.id === id ? { ...item, ...change } : item))
  const row = (items: IntentPolicy[], id: IntentPolicy['id']): IntentPolicy | undefined =>
    items.find((item) => item.id === id)
  const ids = (items: IntentPolicy[]): string[] => items.map((item) => item.id)
  const mine = patch(base, 'small', { model: 'gemini-4-carbon', effort: 'high' })
  const theirs = patch(patch(base, 'develop', { description: '按 plan 写代码与补测' }), 'gui', {
    description: '必须操作桌面应用窗口'
  })

  it('页面改一行、后台改另外两行：三处改动都留下，顺序固定为七档', () => {
    const merged = mergeIntentEdits(base, mine, theirs)
    expect(row(merged, 'small')).toMatchObject({ model: 'gemini-4-carbon', effort: 'high' })
    expect(row(merged, 'develop')?.description).toBe('按 plan 写代码与补测')
    expect(row(merged, 'gui')?.description).toBe('必须操作桌面应用窗口')
    expect(ids(merged)).toEqual([...INTENT_TIER_IDS])
  })

  it('后台没变时结果就是页面那一份：改字段、恢复默认都原样提交', () => {
    expect(mergeIntentEdits(base, mine, base)).toBe(mine)
    const customized = patch(base, 'small', { description: '改过' })
    const defaults = DEFAULT_INTENTS.map((item) => ({ ...item }))
    expect(mergeIntentEdits(customized, defaults, customized)).toBe(defaults)
  })

  it('页面没动时跟后台', () => {
    const changed = patch(base, 'small', { description: '后台改的' })
    const merged = mergeIntentEdits(
      base,
      base.map((item) => ({ ...item })),
      changed
    )
    expect(merged.map(intentPolicyKey)).toEqual(changed.map(intentPolicyKey))
  })

  it('同一行两边都改用页面的；未动行保留后台改动', () => {
    const pageEdit = patch(base, 'small', { description: '页面改的' })
    const backend = patch(patch(base, 'small', { description: '后台改的' }), 'hardest', {
      description: '后台改的最复杂档'
    })
    const merged = mergeIntentEdits(base, pageEdit, backend)
    expect(ids(merged)).toEqual([...INTENT_TIER_IDS])
    expect(row(merged, 'small')?.description).toBe('页面改的')
    expect(row(merged, 'hardest')?.description).toBe('后台改的最复杂档')
  })

  it('首尾空白和属性顺序不算改动', () => {
    const small = row(base, 'small') as IntentPolicy
    const { id, ...rest } = small
    expect(intentPolicyKey({ ...rest, id, description: ` ${small.description}\n` })).toBe(
      intentPolicyKey(small)
    )
    expect(intentPolicyKey({ ...small, description: '换了' })).not.toBe(intentPolicyKey(small))
    expect(intentPolicyKey(undefined)).toBe('')
    // 页面上这一行只是多了个空格：后台改了它，跟后台
    const typed = patch(base, 'small', { description: `${small.description}  ` })
    const merged = mergeIntentEdits(base, typed, patch(base, 'small', { description: '后台改的' }))
    expect(row(merged, 'small')?.description).toBe('后台改的')
    // 后台没动它：留着页面上的原样文字，不打断输入
    expect(mergeIntentEdits(base, typed, theirs).find((item) => item.id === 'small')).toBe(
      row(typed, 'small')
    )
  })

  it('保存时带上依据的那一版只收动过的行，不带仍整表替换；依据非法整次拒绝', () => {
    const current = mergeIntentConfig(defaultIntentRouterConfig(), { intents: theirs })
    const merged = mergeIntentConfig(current, { intents: mine, intentsBase: base })
    expect(row(merged.intents, 'small')).toMatchObject({ model: 'gemini-4-carbon' })
    expect(row(merged.intents, 'develop')?.description).toBe('按 plan 写代码与补测')
    expect(row(merged.intents, 'gui')?.description).toBe('必须操作桌面应用窗口')
    expect(Object.keys(merged)).not.toContain('intentsBase')
    const replaced = mergeIntentConfig(current, { intents: mine })
    expect(row(replaced.intents, 'develop')?.description).toBe(row(base, 'develop')?.description)
    expect(() =>
      mergeIntentConfig(current, {
        intents: mine,
        intentsBase: [
          { ...base[0], id: 'other' as unknown as IntentPolicy['id'] },
          ...base.slice(1)
        ]
      })
    ).toThrow(IntentConfigError)
  })

  it('定时刷新：后台改过策略表才换配置，其余配置连引用都不变', () => {
    const view = toConfigView(defaultIntentRouterConfig())
    const snapshot = (intents: IntentPolicy[], listening: boolean): IntentRouterSnapshot => ({
      config: { ...structuredClone(view), intents },
      status: { listening } as IntentRouterSnapshot['status'],
      recent: []
    })
    const current = snapshot(base, false)
    const same = mergeRefreshedSnapshot(
      current,
      snapshot(
        base.map((item) => ({ ...item })),
        true
      )
    )
    expect(same.config).toBe(current.config)
    expect(same.status.listening).toBe(true)
    const fresh = snapshot(theirs, true)
    const synced = mergeRefreshedSnapshot(current, fresh)
    expect(synced.config.intents).toBe(fresh.config.intents)
    expect(synced.config.models).toBe(current.config.models)
    expect(synced.recent).toBe(fresh.recent)
    // 服务页签靠这个判断要不要重置没保存的输入
    expect(sameExceptIntents(current.config, current.config)).toBe(true)
    expect(sameExceptIntents(current.config, synced.config)).toBe(true)
    expect(sameExceptIntents(current.config, fresh.config)).toBe(false)
  })
})

describe('识别结果解析', () => {
  it('容忍代码块和前后废话', () => {
    const raw =
      '好的：\n```json\n{"intent":"hardest","confidence":0.83,"scale":"large","reason":"并发评审"}\n```'
    expect(parseClassification(raw, DEFAULT_INTENTS)).toEqual({
      intent: 'hardest',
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
    expect(skipReason('/sync-rs kiro 看看上游', 8)).toBe('slashCommand')
    expect(skipReason('/claude-hud:setup', 8)).toBe('slashCommand')
    // 绝对路径开头的正常消息不是斜杠命令
    expect(skipReason('/Users/ma/Downloads/test-project 这个目录里做个小功能', 8)).toBeNull()
    expect(skipReason('好的', 8)).toBe('tooShort')
    expect(
      skipReason(
        '> You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
        8
      )
    ).toBe('workerPrompt')
    expect(skipReason('解释一下号池调度的实现', 8)).toBeNull()
    for (const message of [
      'You have 1 orchestration message. Run `orca orchestration check --run run_1 --terminal term_1`.',
      '\nYou have 3 orchestration messages. Run `orca orchestration check`.',
      '<task-notification>\n<task-id>bk4a0c5l2</task-id>\n<status>completed</status>',
      '[SYSTEM NOTIFICATION - NOT USER INPUT] background task done',
      // Codex 会话结束后自己起的记忆整理代理，提示词也会走 UserPromptSubmit hook
      '## Memory Writing Agent: Phase 2 (Consolidation)\n\nYou are a Memory Writing Agent.'
    ])
      expect(skipReason(message, 8)).toBe('systemMessage')
    // 用户在正文里贴了一段通知，照常识别
    expect(skipReason('这条 <task-notification> 为什么总是重复出现？帮我查一下', 8)).toBeNull()
    expect(skipReason('codex 的 ## Memory Writing Agent 提示词是做什么用的', 8)).toBeNull()
    expect(skipReason('You have 2 failing tests, fix them please', 8)).toBeNull()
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
      model: 'gemini-4-neon',
      effort: 'medium'
    })
    expect(advice.text).toContain('--agent antigravity --model gemini-4-neon --effort medium')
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
      item.id === 'small' ? { ...item, agent: 'codex' as const } : item
    )
    expect(
      decideFromClassification({ ...config, intents: codexIntents }, classified({}), {
        ...inOrca,
        host: 'codex'
      })
    ).toMatchObject({ decision: 'self', agent: 'codex', downgrade: null })
  })

  it('执行者是当前宿主时在当前会话做，换个宿主就派发', () => {
    // hardest 的执行者是 claude：Claude Code 里直接做，不算降级
    expect(
      decideFromClassification(config, classified({ intent: 'hardest' }), inOrca)
    ).toMatchObject({ decision: 'self', agent: 'claude', downgrade: null })
    // 同一档在 Codex 会话里派给 claude
    expect(
      decideFromClassification(config, classified({ intent: 'hardest' }), {
        ...inOrca,
        host: 'codex'
      })
    ).toMatchObject({ decision: 'dispatch', agent: 'claude' })
    // 不在 Orca 时仍降级为当前会话做
    expect(
      decideFromClassification(config, classified({ intent: 'hardest' }), {
        ...inOrca,
        host: 'codex',
        inOrca: false
      })
    ).toMatchObject({ decision: 'self', downgrade: expect.stringContaining('不在 Orca') })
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
      model: 'gemini-4-carbon',
      effort: 'high'
    })
    expect(advice.text).toContain('在 agy 日志里核对实际模型')
  })

  it('派给非 antigravity 的执行者不提 agy 日志', () => {
    const advice = decideFromExplicit(config, { decision: 'dispatch', agent: 'codex' }, inOrca)
    expect(advice.decision).toBe('dispatch')
    expect(advice.text).toContain('核对实际模型')
    expect(advice.text).not.toContain('agy')
  })

  it('命令模板只在有模型时带强度，含特殊字符的模型名加引号', () => {
    expect(dispatchCommand('codex', '', 'high')).not.toContain('--effort')
    expect(dispatchCommand('claude', 'opus 5', 'high')).toContain("--model 'opus 5' --effort high")
  })
})

describe('先问、偏好与反馈信号', () => {
  const config = { intents: DEFAULT_INTENTS, minConfidence: 0.6, askBelow: 0.85 }
  const ctx = { ...inOrca, id: 'abc1234567', hookPath: '/x/intent-hook.py' }

  it('置信度在中间档时先问，询问与派发都带建议编号', () => {
    const ask = decideFromClassification(config, classified({ confidence: 0.7 }), ctx)
    expect(ask).toMatchObject({ decision: 'ask', agent: 'antigravity', id: 'abc1234567' })
    expect(ask.text).toContain('[ir:abc1234567]')
    expect(ask.text).toContain('"/x/intent-hook.py" feedback abc1234567')
    expect(ask.text).toContain('「自己做」「派 antigravity（gemini-4-neon medium）」')
    // 当前宿主 claude 不出现在候选里
    expect(ask.text).not.toContain('派 claude')
    const sure = decideFromClassification(config, classified({ confidence: 0.9 }), ctx)
    expect(sure.decision).toBe('dispatch')
    expect(sure.text).toContain('--task-title "<标题> [ir:abc1234567]"')
    expect(ask.text).toContain('start-unconfirmed')
    expect(sure.text).toContain('send --to dispatch:<dispatchId>')
    expect(sure.text).toContain('需要 GUI 但执行者不是 codex')
    // askBelow 不大于下限即关闭先问
    expect(
      decideFromClassification({ ...config, askBelow: 0.5 }, classified({ confidence: 0.7 }), ctx)
        .decision
    ).toBe('dispatch')
  })

  it('界面档规模小也派 codex，其他档规模小仍自己做', () => {
    const gui = decideFromClassification(
      config,
      classified({ intent: 'gui', scale: 'small', confidence: 0.92 }),
      ctx
    )
    expect(gui).toMatchObject({ decision: 'dispatch', agent: 'codex', downgrade: null })
    expect(gui.text).toContain('--agent codex --model gpt-6.2-sol --effort max')
    expect(gui.text).not.toContain('start-unconfirmed')
    expect(
      decideFromClassification(config, classified({ scale: 'small', confidence: 0.92 }), ctx)
    ).toMatchObject({ decision: 'self', downgrade: '预计规模小，派发的冷启动开销不划算' })
    // Codex 宿主自己就有 cua_repl，不派给自己
    expect(
      decideFromClassification(
        config,
        classified({ intent: 'gui', scale: 'small', confidence: 0.92 }),
        { ...ctx, host: 'codex' }
      )
    ).toMatchObject({ decision: 'self', agent: 'codex' })
  })

  it('学到的偏好优先于策略表，派给自己时仍降级', () => {
    const learned = decideFromClassification(config, classified({ confidence: 0.7 }), ctx, {
      choice: 'codex',
      model: '',
      votes: 3
    })
    expect(learned).toMatchObject({ decision: 'dispatch', agent: 'codex', learned: true })
    expect(learned.text).toContain('依据：你过去 3 次在类似消息上选了 codex')
    expect(learned.text).not.toContain('start-unconfirmed')
    const toSelf = decideFromClassification(config, classified({}), ctx, {
      choice: 'claude',
      model: '',
      votes: 2
    })
    expect(toSelf).toMatchObject({ decision: 'self', learned: true })
  })

  it('纠正与重来的识别', () => {
    const previous = {
      decision: 'dispatch',
      agent: 'antigravity',
      prompt: '解释一下号池调度的实现细节'
    } as IntentRouteEvent
    expect(followUpSignal(previous, '不要派，你自己做', { decision: 'self' })).toMatchObject({
      kind: 'correction',
      choice: 'self'
    })
    expect(
      followUpSignal(previous, '交给 agy', { decision: 'dispatch', agent: 'antigravity' })
    ).toBeNull()
    expect(followUpSignal(previous, '还是不对，重来', null)).toMatchObject({ kind: 'retry' })
    expect(followUpSignal(previous, '解释一下号池调度的实现细节吧', null)).toMatchObject({
      kind: 'retry'
    })
    expect(followUpSignal(previous, '顺便看看日志轮转', null)).toBeNull()
    expect(similarity('解释号池调度', '解释号池调度')).toBe(1)
    expect(parseChoice('派 codex（gpt）')).toBe('codex')
    expect(parseChoice('自己做')).toBe('self')
  })

  it('统计口径：派发按执行者分，降级和其他算兜底', () => {
    const base = {
      skip: null,
      decision: 'dispatch',
      agent: 'antigravity',
      downgrade: null
    } as const
    expect(categoryOf(base)).toBe('dispatchAgy')
    expect(categoryOf({ ...base, agent: 'codex' })).toBe('dispatchGpt')
    expect(categoryOf({ ...base, decision: 'self', downgrade: '不在 Orca' })).toBe('fallback')
    expect(categoryOf({ ...base, decision: 'none' })).toBe('fallback')
    expect(categoryOf({ ...base, decision: 'self' })).toBe('self')
    expect(categoryOf({ ...base, skip: 'classifyFailed' })).toBe('failed')
    expect(categoryOf({ ...base, skip: 'tooShort' })).toBe('skipped')
  })

  it('事件超过保留期在启动时清掉', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intent-events-'))
    let now = Date.UTC(2026, 0, 1)
    const store = new IntentEventStore(dir, () => now)
    store.addRoute({ type: 'route', id: 'old0000001', at: now } as IntentRouteEvent)
    store.addFeedback({
      type: 'feedback',
      id: 'old0000001',
      at: now,
      kind: 'retry',
      source: 'message'
    })
    now += 91 * 86_400_000
    store.addRoute({ type: 'route', id: 'new0000001', at: now } as IntentRouteEvent)
    const reopened = new IntentEventStore(dir, () => now)
    expect(reopened.route('old0000001')).toBeUndefined()
    expect(reopened.route('new0000001')).toBeDefined()
    expect(readFileSync(join(dir, 'intent-router-events.jsonl'), 'utf8')).not.toContain(
      'old0000001'
    )
    expect(statSync(join(dir, 'intent-router-events.jsonl')).mode & 0o777).toBe(0o600)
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
      const intent = text.includes('解释') ? 'lookup' : text.includes('评审') ? 'review' : 'other'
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

/** 假的 Orca：任务列表和启动记录都在内存里 */
class FakeOrca implements OrcaClient {
  tasks: OrcaTask[] = []
  started: Array<Parameters<OrcaClient['startWorker']>[0]> = []
  available(): boolean {
    return true
  }
  async listTasks(): Promise<OrcaTask[]> {
    return this.tasks
  }
  async listWorktrees(): Promise<string[]> {
    return ['/tmp/worktree-a']
  }
  async startWorker(
    options: Parameters<OrcaClient['startWorker']>[0]
  ): Promise<{ taskId: string | null; dispatchId: string | null }> {
    this.started.push(options)
    return { taskId: 'task_evolve1', dispatchId: 'ctx_evolve1' }
  }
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
  let orca: FakeOrca

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'intent-home-'))
    orca = new FakeOrca()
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
      hookSource: HOOK,
      orca
    })
    await service.start()
    await service.save({
      classifyEnabled: true,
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

  const run_ = (...args: string[]): Promise<{ stdout: string; stderr: string }> =>
    run('python3', [HOOK, ...args], { env: { PATH: process.env.PATH ?? '', HOME: home } })
  const token = (): string =>
    readFileSync(join(home, ...INTENT_ROUTER_HOME_SEGMENTS, 'token'), 'utf8').trim()
  const post = (headers: Record<string, string>, body: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/v1/route`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })

  it('页面拿着旧策略表保存：带上依据的那一版，不盖掉进化 worker 刚提交的行', async () => {
    const opened = service.snapshot().config.intents
    const descOf = (items: IntentPolicy[], id: IntentPolicy['id']): string | undefined =>
      items.find((item) => item.id === id)?.description
    const proposal = opened.map((item) =>
      item.id === 'develop'
        ? { ...item, description: '长跑或按 plan 写代码与补测' }
        : item.id === 'gui'
          ? { ...item, description: '操作本机 macOS 窗口，有 live 的 codex 就复用' }
          : item
    )
    const submitted = await service.submitProposal({
      tag: null,
      summary: '收紧两档的说明',
      intents: proposal
    })
    expect(submitted.proposal.status).toBe('candidate')
    service.applyProposal(submitted.proposal.id)
    // 页面还没同步到这次提案，只改了「小改」档，把手里的整张旧表存回来
    const edited = opened.map((item) =>
      item.id === 'small' ? { ...item, model: 'gemini-4-carbon', effort: 'high' } : item
    )
    const saved = (await service.save({ intents: edited, intentsBase: opened })).config.intents
    expect(saved.find((item) => item.id === 'small')).toMatchObject({
      model: 'gemini-4-carbon',
      effort: 'high'
    })
    expect(descOf(saved, 'develop')).toBe('长跑或按 plan 写代码与补测')
    expect(descOf(saved, 'gui')).toBe('操作本机 macOS 窗口，有 live 的 codex 就复用')
    expect(loadIntentConfig(join(home, 'userData')).intents).toEqual(saved)
    // 台账里的提案没被悄悄撤销
    const ledger = service.evolve().ledger
    expect(ledger).toHaveLength(1)
    expect(ledger[0].after.map((item) => item.description)).toEqual([
      descOf(saved, 'develop'),
      descOf(saved, 'gui')
    ])
    // 不带依据的那一版仍是整表替换：其它调用方的行为不变
    const replaced = (await service.save({ intents: edited })).config.intents
    expect(descOf(replaced, 'develop')).toBe(descOf(opened, 'develop'))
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
    expect(body.advice).toMatchObject({ decision: 'dispatch', intent: 'lookup' })
    expect(model.requests[0]).toMatchObject({ path: '/v1/messages', key: 'kiro-client-key' })
    expect(service.snapshot().recent[0]).toMatchObject({ host: 'claude', decision: 'dispatch' })
  })

  it('请求体超过上限返回 413，而不是直接断开连接', async () => {
    const response = await post(
      { [INTENT_ROUTER_TOKEN_HEADER]: token() },
      { prompt: 'x'.repeat(INTENT_ROUTER_BODY_LIMIT + 1024), host: 'claude', inOrca: true }
    )
    expect(response.status).toBe(413)
    expect(model.requests).toHaveLength(0)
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
        { expected: 'lookup', prompt: '解释一下这段代码' },
        { expected: 'review', prompt: '评审并发逻辑' },
        { expected: 'develop', prompt: '实现一个开关' }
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

    it('逐条识别关着：hook 不注入、不调模型，带上终端，Orca 任务能对回这条消息', async () => {
      await service.save({ classifyEnabled: false })
      const before = model.requests.length
      expect(await hook('claude', prompt)).toBe('{}')
      expect(model.requests).toHaveLength(before)
      expect(service.snapshot().recent[0]).toMatchObject({ skip: 'recordOnly', decision: null })
      orca.tasks = [
        {
          taskId: 'task_free1',
          title: '梳理号池调度',
          status: 'completed',
          creator: 'term_test',
          createdAt: Date.now() + 1_000
        },
        // 别的终端派的任务不算在这条消息上
        {
          taskId: 'task_free2',
          title: '无关任务',
          status: 'failed',
          creator: 'term_other',
          createdAt: Date.now() + 1_000
        }
      ]
      await service.syncOrca()
      await service.syncOrca()
      const item = service.snapshot().recent[0]
      expect(item).toMatchObject({ skip: 'recordOnly', dispatchStatus: 'succeeded' })
      expect(item.feedback).toEqual(['dispatched', 'dispatchResult'])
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
  describe('反馈、学习与进化', () => {
    const route = async (
      prompt: string,
      session = 's1'
    ): Promise<{ advice: { id: string; decision: string; learned?: boolean } | null }> =>
      (await (
        await post(
          { [INTENT_ROUTER_TOKEN_HEADER]: token() },
          { prompt, host: 'claude', inOrca: true, session }
        )
      ).json()) as { advice: { id: string; decision: string; learned?: boolean } | null }
    const feedback = (body: unknown): Promise<Response> =>
      fetch(`http://127.0.0.1:${port}/v1/feedback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [INTENT_ROUTER_TOKEN_HEADER]: token() },
        body: JSON.stringify(body)
      })

    it('识别落盘带编号，同会话点名改执行者记为纠正，并计入统计', async () => {
      const first = await route('解释一下号池调度的实现')
      expect(first.advice).toMatchObject({ decision: 'dispatch' })
      const id = first.advice?.id ?? ''
      expect(service.snapshot().recent[0]).toMatchObject({ id, category: 'dispatchAgy' })
      await route('这次你自己做，不要派')
      expect(service.snapshot().recent[1]).toMatchObject({ id, feedback: ['correction'] })
      const stats = service.stats(7)
      expect(stats.counts).toMatchObject({ dispatchAgy: 1, self: 1 })
      expect(stats.feedback.corrections).toBe(1)
      expect(stats.daily).toHaveLength(7)
    })

    it('回报接口校验编号与选择，三次一致的选择变成偏好并产生建议', async () => {
      expect((await feedback({ id: 'zzzzzzzz', kind: 'answer', choice: 'codex' })).status).toBe(400)
      for (const suffix of ['', '的细节', '的流程']) {
        const result = await route(`解释一下号池调度的实现${suffix}`, `s-${suffix}`)
        const response = await feedback({
          id: result.advice?.id,
          kind: 'answer',
          choice: 'codex',
          source: 'command'
        })
        expect(response.status).toBe(200)
      }
      expect(
        (
          await feedback({
            id: (await route('解释号池', 'x')).advice?.id,
            kind: 'answer',
            choice: 'bogus'
          })
        ).status
      ).toBe(400)
      const learned = await route('解释一下号池调度的实现原理', 'fresh')
      expect(learned.advice).toMatchObject({ decision: 'dispatch', learned: true })
    })

    it('标注写进示例记忆，识别时带上相似示例；可选加进测试集', async () => {
      const result = await route('把告警阈值的判断逻辑讲清楚')
      const id = result.advice?.id ?? service.snapshot().recent[0].id
      const before = service.snapshot().config.testCases.length
      const snapshot = service.labelEvent(id, 'lookup', true)
      expect(snapshot.config.examples.at(-1)).toMatchObject({ intent: 'lookup' })
      expect(snapshot.config.testCases).toHaveLength(before + 1)
      expect(snapshot.recent.find((item) => item.id === id)?.labeled).toBe('lookup')
      await route('把告警阈值的判断逻辑讲清楚一点', 'other-session')
      const last = model.requests.at(-1) as { body: { system: string } }
      expect(last.body.system).toContain('用户确认过的相似消息')
      expect(last.body.system).toContain('把告警阈值的判断逻辑讲清楚」→ lookup')
    })

    it('同步 Orca：按标题里的编号写派发结果，重试计次', async () => {
      const result = await route('解释一下号池调度的实现')
      const id = result.advice?.id ?? ''
      orca.tasks = [
        { taskId: 'task_a', title: `读码 [ir:${id}]`, status: 'blocked', tag: id, evolve: false },
        { taskId: 'task_b', title: `读码 [ir:${id}]`, status: 'completed', tag: id, evolve: false }
      ]
      await service.syncOrca()
      await service.syncOrca()
      const item = service.snapshot().recent[0]
      expect(item).toMatchObject({ id, dispatchStatus: 'succeeded' })
      expect(item.feedback).toEqual(['dispatched', 'dispatchResult'])
      expect(service.stats(7).feedback).toMatchObject({ dispatchOk: 1, repeated: 1 })
    })

    it('进化 worker：生成任务说明并启动；提案经接口提交即生效进台账，无差异则舍弃', async () => {
      const evolve = await service.startEvolveWorker({
        agent: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'high',
        worktree: '/tmp/worktree-a'
      })
      const run = evolve.runs[0]
      expect(run).toMatchObject({
        agent: 'codex',
        taskId: 'task_evolve1',
        status: 'started',
        trigger: 'manual'
      })
      const started = orca.started[0]
      expect(started.title).toContain(`[ir-evolve:${run.id}]`)
      expect(readFileSync(started.specFile, 'utf8')).toContain(
        `propose /tmp/intent-proposal-${run.id}.json --tag ${run.id}`
      )
      expect(service.snapshot().config.evolveWorktree).toBe('/tmp/worktree-a')
      const intents = service
        .snapshot()
        .config.intents.map((item) =>
          item.id === 'small' ? { ...item, description: '只做机械整理' } : item
        )
      const proposalFile = join(home, 'proposal.json')
      writeFileSync(proposalFile, JSON.stringify({ summary: '收窄小改档说明', intents }))
      const { stdout } = await run_('propose', proposalFile, '--tag', run.id)
      expect(stdout).toContain('已提交候选提案')
      expect(stdout).toContain('未自动覆盖线上规则')
      const bad = join(home, 'bad.json')
      writeFileSync(bad, JSON.stringify({ intents: [{ id: 'other' }] }))
      await expect(run_('propose', bad)).rejects.toThrow()
      // 固定七档不支持新增或删除行
      await expect(
        service.submitProposal({
          tag: null,
          summary: '尝试删行',
          deltas: [{ op: 'remove', id: 'small' }]
        })
      ).rejects.toThrow(/固定七档/)
      const candidateId = service.evolve().proposals[0].id
      expect(
        service.snapshot().config.intents.find((item) => item.id === 'small')?.description
      ).not.toBe('只做机械整理')
      service.applyProposal(candidateId)
      expect(service.evolve().ledger[0]).toMatchObject({
        kind: 'rewrite',
        intentIds: ['small'],
        runId: run.id
      })
      expect(
        service.snapshot().config.intents.find((item) => item.id === 'small')?.description
      ).toBe('只做机械整理')
      const same = await run_('propose', proposalFile, '--tag', run.id)
      expect(same.stdout).toContain('没有差异，已舍弃')
      expect(service.evolve().ledger).toHaveLength(1)
      orca.tasks = [
        {
          taskId: 'task_evolve1',
          title: 'x',
          status: 'completed',
          tag: run.id,
          evolve: true,
          report: '收窄小改档说明\n\n理由：证据里两次误判'
        }
      ]
      await service.syncOrca()
      await service.syncOrca()
      expect(service.evolve().runs[0]).toMatchObject({
        status: 'succeeded',
        report: '收窄小改档说明\n\n理由：证据里两次误判'
      })
      const rolled = service.rollback(service.evolve().ledger[0].id)
      expect(rolled.ledger[0]).toMatchObject({ kind: 'rollback', runId: run.id })
      expect(
        service.snapshot().config.intents.find((item) => item.id === 'small')?.description
      ).not.toBe('只做机械整理')
      const logFile = service.evolve().logFile
      expect(logFile).toBe(join(home, 'userData', 'intent-router-evolve-log.jsonl'))
      expect(statSync(logFile).mode & 0o777).toBe(0o600)
      const logged = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(logged.map((item) => [item.type, item.outcome ?? item.status ?? null])).toEqual([
        ['start', null],
        ['submit', 'candidate'],
        ['applyProposal', null],
        ['submit', 'unchanged'],
        ['status', 'succeeded'],
        ['rollback', null]
      ])
      expect(logged[0]).toMatchObject({
        runId: run.id,
        trigger: 'manual',
        specFile: started.specFile
      })
      expect(logged[1]).toMatchObject({ runId: run.id, intentIds: ['small'] })
      expect(logged[4]).toMatchObject({ report: '收窄小改档说明\n\n理由：证据里两次误判' })
    })

    it('hook 子命令与 Claude PostToolUse 自动回报', async () => {
      const result = await route('解释一下号池调度的实现')
      const id = result.advice?.id ?? ''
      const { stdout } = await run_('feedback', id, 'codex')
      expect(stdout).toContain(`已记录：建议 ${id} → codex`)
      await expect(run_('feedback', 'zzzzzzzz', 'codex')).rejects.toThrow()
      const second = (await route('解释一下告警阈值的实现', 's9')).advice?.id ?? ''
      const question = `用哪个执行者？[ir:${second}]`
      const env = { PATH: process.env.PATH ?? '', HOME: home }
      const posted = execFile('python3', [HOOK, 'post', 'claude'], { env })
      posted.stdin?.end(
        JSON.stringify({
          tool_name: 'AskUserQuestion',
          tool_input: { questions: [{ question, header: '执行者', options: [] }] },
          tool_response: { answers: { [question]: '派 antigravity（gemini-4-neon xhigh）' } }
        })
      )
      await new Promise((done) => posted.on('close', done))
      const bash = execFile('python3', [HOOK, 'post', 'claude'], { env })
      bash.stdin?.end(
        JSON.stringify({
          tool_name: 'Bash',
          tool_input: {
            command: `orca orchestration worker-start --task-title "读码 [ir:${second}]"`
          },
          tool_response: {
            stdout: '{"ok":true,"result":{"dispatchId":"ctx_abc123","taskId":"task_xyz789"}}'
          }
        })
      )
      await new Promise((done) => bash.on('close', done))
      const items = service.snapshot().recent
      expect(items.find((item) => item.id === id)?.feedback).toContain('answer')
      expect(items.find((item) => item.id === second)?.feedback).toEqual(['answer', 'dispatched'])
    })
  })
})

describe('进化建议的执行者换算', () => {
  const event = (id: string, host: 'codex' | 'claude'): IntentRouteEvent => ({
    type: 'route',
    id,
    at: 1,
    host,
    session: 's',
    inOrca: true,
    prompt: `解释 ${id}`,
    skip: null,
    decision: 'ask',
    intent: 'develop',
    confidence: 0.7,
    scale: 'large',
    agent: 'antigravity',
    model: '',
    effort: '',
    downgrade: null,
    explicit: false,
    learned: false,
    latencyMs: 1,
    modelLabel: null
  })
  const answer = (id: string): IntentFeedbackEvent[] => [
    { type: 'feedback', id, at: 2, kind: 'answer', source: 'command', choice: 'self' }
  ]

  it('「自己做」按那次会话的宿主换算成 agent', () => {
    const routes = ['a', 'b', 'c'].map((id) => event(id, 'codex'))
    const suggestions = computeSuggestions(routes, answer, DEFAULT_INTENTS)
    expect(suggestions.find((item) => item.kind === 'executor')).toMatchObject({
      id: 'executor:develop:codex',
      target: { agent: 'codex', model: '', effort: '' }
    })
  })
})

describe('执行者模型清单', () => {
  it('agy 的分档 id 合并成基础模型，强度按从低到高排', () => {
    const models = parseAgyModels(
      [
        'Fetching available models...',
        'gemini-4-neon-high\tGemini 4 Neon (High)',
        'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
        'gemini-4-neon-low\tGemini 4 Neon (Low)',
        'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
        'gemini-pro-orchestrator\tOrchestrator (Carbon)'
      ].join('\n')
    )
    expect(models).toEqual([
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: ['medium'] },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] }
    ])
  })

  it('Cursor 的模型强度写在 id 里，不单独给', () => {
    expect(
      parseCursorModels(
        'Available models\n\nauto - Auto (default)\ngpt-5.3-codex-high - Codex 5.3 High\nTip: use --model'
      )
    ).toEqual([{ id: 'gpt-5.3-codex-high', label: 'Codex 5.3 High', efforts: [] }])
  })

  it('Codex 目录只取可见模型，Claude 按 Magpie 的开放档位收窄', () => {
    const catalog = JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          visibility: 'list',
          supported_reasoning_levels: [{ effort: 'ultra' }, { effort: 'low' }]
        },
        { slug: 'gpt-reserve', visibility: 'hide', supported_reasoning_levels: [] }
      ]
    })
    expect(parseCodexCatalog(catalog)).toEqual([
      { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'ultra'] }
    ])
    const settings = JSON.stringify({
      modelPicker: {
        options: [
          { model: 'devin/claude-opus-5-5[1m]', label: 'Claude Opus 5.5' },
          { model: 'group/x[1m]', label: 'X' }
        ]
      }
    })
    expect(parseClaudePicker(settings, { 'devin/claude-opus-5-5': ['max'] })).toEqual([
      { id: 'devin/claude-opus-5-5[1m]', label: 'Claude Opus 5.5', efforts: ['max'] },
      { id: 'group/x[1m]', label: 'X', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
    ])
    expect(codexCatalogPath('model = "x"\nmodel_catalog_json = "~/c.json"\n[a]\n', '/h')).toBe(
      '/h/c.json'
    )
    expect(codexCatalogPath('[a]\nmodel_catalog_json = "/no"\n', '/h')).toBe(
      '/h/.codex/models_cache.json'
    )
  })

  it('单个执行者探测失败不影响其它，结果按时长缓存', async () => {
    let now = 0
    let runs = 0
    const catalog = new AgentModelCatalog(
      {
        home: '/h',
        findBinary: (name) => (name === 'agy' ? '/bin/agy' : null),
        runCli: async () => {
          runs++
          return 'gemini-4-neon-high\tGemini 4 Neon (High)'
        },
        readText: () => {
          throw new Error('读不到')
        }
      },
      () => now
    )
    const first = await catalog.list()
    expect(first.find((item) => item.agent === 'antigravity')?.models).toHaveLength(1)
    expect(first.find((item) => item.agent === 'cursor')?.error).toContain('cursor-agent')
    expect(first.find((item) => item.agent === 'codex')?.error).toBe('读不到')
    await catalog.list()
    expect(runs).toBe(1)
    now = AGENT_MODELS_TTL_MS + 1
    await catalog.list()
    expect(runs).toBe(2)
    await catalog.list(true)
    expect(runs).toBe(3)
  })
})

describe('自进化定时复盘调度', () => {
  let home: string
  let model: Awaited<ReturnType<typeof fakeModel>>
  let orca: FakeOrca
  let service: IntentRouterService
  let now: number
  let logs: string[]
  let failStartError: Error | null

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'intent-schedule-'))
    model = await fakeModel()
    now = Date.UTC(2026, 5, 1, 0, 0, 0)
    logs = []
    failStartError = null
    orca = new FakeOrca()
    const baseStartWorker = orca.startWorker.bind(orca)
    orca.startWorker = async (options) => {
      if (failStartError) throw failStartError
      return baseStartWorker(options)
    }
    const port = await freePort()
    const kiroConfig = join(home, 'config.json')
    writeFileSync(kiroConfig, JSON.stringify({ apiKey: 'k', port: 1 }))
    service = new IntentRouterService({
      configDir: join(home, 'userData'),
      homeDir: join(home, ...INTENT_ROUTER_HOME_SEGMENTS),
      kiroConfigPath: () => kiroConfig,
      magpieGatewayPath: join(home, 'gateway.json'),
      hookSource: null,
      orca,
      now: () => now,
      log: (message) => logs.push(message)
    })
    await service.start()
    await service.save({
      classifyEnabled: true,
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
      activeModelId: 'fake',
      evolveWorktree: '/tmp/worktree-a',
      evolveAgent: 'codex',
      evolveModel: 'gpt-6.2-sol',
      evolveEffort: 'high'
    })
  })

  afterEach(async () => {
    await service.stop()
    await new Promise((done) => model.server.close(done))
  })

  const routeOnce = async (prompt: string): Promise<void> => {
    await service.route({ prompt, host: 'claude', inOrca: true, session: 'sched-s' })
  }

  it('周期关闭时不派发且下次复盘时间为 null', async () => {
    await routeOnce('解释一下号池调度的实现')
    expect(service.evolve().nextScheduledReviewAt).toBeNull()
    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(orca.started).toHaveLength(0)
  })

  it('没有新的非跳过非点名识别记录时跳过并记日志', async () => {
    await service.save({ evolveSchedule: '6h' })
    expect(service.evolve().nextScheduledReviewAt).toBe(now)
    // 太短跳过和点名记录都不算新识别记录
    await routeOnce('好')
    await routeOnce('这个交给 agy 去看一下')
    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(orca.started).toHaveLength(0)
    expect(logs.some((line) => line.includes('没有新的识别记录'))).toBe(true)
  })

  it('到期派发一次；未到期不派；上次 run 仍在进行跳过；完成后有新记录再次派发', async () => {
    const interval6h = INTENT_EVOLVE_INTERVAL_MS['6h']!
    await service.save({ evolveSchedule: '6h' })
    await routeOnce('解释一下号池调度的实现')
    now += 1_000

    // 首次到期派发
    expect(await service.checkScheduledEvolve()).toBe(true)
    expect(orca.started).toHaveLength(1)
    expect(orca.started[0]).toMatchObject({
      worktree: '/tmp/worktree-a',
      agent: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high'
    })
    const firstRun = service.evolve().runs[0]
    expect(firstRun.trigger).toBe('schedule')
    expect(service.evolve().nextScheduledReviewAt).toBe(firstRun.at + interval6h)

    // 未到期不派（即使有新识别记录）
    now += interval6h / 2
    await routeOnce('评审并发写入逻辑是否有竞态')
    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(orca.started).toHaveLength(1)

    // 到期但上次 run 仍处于 started 且未超 24 小时：跳过并记日志
    now = firstRun.at + interval6h + 1
    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(orca.started).toHaveLength(1)
    expect(logs.some((line) => line.includes('仍在进行中'))).toBe(true)

    // 同步 Orca 标记上次 run 已完成后，因有新记录且已到期，再次检查立即派发
    orca.tasks = [
      { taskId: 'task_evolve1', title: 'x', status: 'completed', tag: firstRun.id, evolve: true }
    ]
    await service.syncOrca()
    expect(await service.checkScheduledEvolve()).toBe(true)
    expect(orca.started).toHaveLength(2)

    // 上次 run 超过 24 小时仍处于 started 时，不再阻塞新一次定时复盘
    const secondRun = service.evolve().runs[0]
    now = secondRun.at + 24 * 3_600_000 + 1
    await routeOnce('解释一下自进化模块怎么工作')
    expect(await service.checkScheduledEvolve()).toBe(true)
    expect(orca.started).toHaveLength(3)
  })

  it('逐条识别关着：按主代理实际的派发和用户反应复盘，效果对比带上派发前后', async () => {
    await service.save({ classifyEnabled: false, evolveSchedule: '6h' })
    const send = (prompt: string): ReturnType<IntentRouterService['route']> =>
      service.route({
        prompt,
        host: 'claude',
        inOrca: true,
        session: 's1',
        terminal: 'term_main',
        cwd: '/work/textkit'
      })
    // 只有系统消息和 worker 提示词时不复盘
    await send('You have 1 orchestration message. Run `orca orchestration check --run run_zz9`.')
    await send('You are a dispatched worker. 任务：梳理号池调度的全部细节')
    expect(await service.checkScheduledEvolve()).toBe(false)
    await expect(
      service.startEvolveWorker({
        agent: 'codex',
        model: '',
        effort: '',
        worktree: '/tmp/worktree-a'
      })
    ).rejects.toThrow(/还没有可复盘的记录/)
    expect(orca.started).toHaveLength(0)

    // 只有主代理自己做、用户也没意见的普通消息，没有可调整的依据，不复盘
    await send('把导出文件名改成带日期的格式')
    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(logs.some((line) => line.includes('没有新的派发或用户反馈'))).toBe(true)

    const hits = model.requests.length
    expect(await send('给 textkit 加 wordcount 和 dedupe 两个命令，带测试和文档')).toMatchObject({
      skip: 'recordOnly',
      advice: null
    })
    expect(model.requests).toHaveLength(hits)
    now += 60_000
    const dispatchedTask = {
      taskId: 'task_w1',
      title: 'textkit 新增 wordcount 与 dedupe 命令',
      status: 'in_progress',
      creator: 'term_main',
      createdAt: now
    }
    orca.tasks = [dispatchedTask]
    now += 60_000
    await service.syncOrca()
    expect(service.snapshot().recent[0]).toMatchObject({
      skip: 'recordOnly',
      feedback: ['dispatched'],
      dispatchStatus: null
    })
    now += 60_000
    // 任务还没交回时叫停；短消息在只记录模式下也照记
    expect(await send('别派')).toMatchObject({ skip: 'recordOnly', advice: null })
    now += 10 * 60_000
    orca.tasks = [
      {
        ...dispatchedTask,
        status: 'completed',
        report: '已完成 wordcount 与 dedupe\n\n13 个测试通过'
      }
    ]
    await service.syncOrca()
    expect(service.snapshot().recent.find((item) => item.dispatchStatus)).toMatchObject({
      skip: 'recordOnly',
      dispatchStatus: 'succeeded'
    })
    now += 60_000

    expect(await service.checkScheduledEvolve()).toBe(true)
    expect(orca.started).toHaveLength(1)
    const spec = readFileSync(orca.started[0].specFile, 'utf8')
    expect(spec).toContain('# 派发策略复盘')
    expect(spec).toContain('起最近 3 条真实业务用户消息')
    expect(spec).toContain('主代理派发 1 条（成功 1，失败或卡住 0，还没结果 0')
    expect(spec).toContain('任务还没交回就被用户叫停 1 次')
    expect(spec).toContain('"action": "dispatch"')
    expect(spec).toContain('textkit 新增 wordcount 与 dedupe 命令')
    expect(spec).toContain('13 个测试通过')
    expect(spec).toContain('"signal": "stopped"')
    expect(spec).toContain('对派发指南正文的建议')
    // 系统消息和 worker 提示词不进证据
    expect(spec).not.toContain('run_zz9')
    expect(spec).not.toContain('梳理号池调度的全部细节')
    const run = service.evolve().runs[0]
    expect(spec).toContain(`propose /tmp/intent-proposal-${run.id}.json --tag ${run.id}`)

    const intents = service
      .snapshot()
      .config.intents.map((item) =>
        item.id === 'develop' ? { ...item, description: '用户叫停过的同类任务自己做' } : item
      )
    now += 60_000
    const submitted = await service.submitProposal({
      summary: '收紧实现类的派发条件',
      intents,
      tag: run.id
    })
    expect(submitted.proposal.status).toBe('candidate')
    service.applyProposal(submitted.proposal.id)
    const effect = service.evolve().effects[0]
    expect(effect.dispatch?.before).toMatchObject({
      messages: 3,
      dispatched: 1,
      ok: 1,
      fail: 0,
      stopped: 1
    })
    expect(effect.dispatch?.after).toMatchObject({ messages: 0, dispatched: 0 })

    // 上一次复盘之后没有新的派发或反馈：到期也不再派；任务结果晚到算新证据
    orca.tasks = [
      ...orca.tasks,
      { taskId: run.taskId ?? '', title: 'x', status: 'completed', tag: run.id, evolve: true }
    ]
    await service.syncOrca()
    now += INTENT_EVOLVE_INTERVAL_MS['6h']! + 1
    await send('顺便把 README 里的示例也更新一下')
    expect(await service.checkScheduledEvolve()).toBe(false)
    orca.tasks = orca.tasks.map((item) =>
      item.taskId === 'task_w1' ? { ...item, status: 'failed' } : item
    )
    await service.syncOrca()
    expect(await service.checkScheduledEvolve()).toBe(true)
    expect(orca.started).toHaveLength(2)
  })

  it('任务已经交回、结果还没同步到：这时说「你自己做」不算叫停', async () => {
    await service.save({ classifyEnabled: false })
    const send = (prompt: string): ReturnType<IntentRouterService['route']> =>
      service.route({
        prompt,
        host: 'claude',
        inOrca: true,
        session: 's1',
        terminal: 'term_main',
        cwd: '/work/textkit'
      })
    await send('给 textkit 加 wordcount 和 dedupe 两个命令，带测试和文档')
    now += 60_000
    const dispatchedTask = {
      taskId: 'task_w1',
      title: 'textkit 新增 wordcount 与 dedupe 命令',
      status: 'in_progress',
      creator: 'term_main',
      createdAt: now
    }
    orca.tasks = [dispatchedTask]
    await service.syncOrca()
    now += 5 * 60_000
    // 任务在这一刻交回；同步有间隔，结果两分钟后才记下来
    const completedAt = now
    now += 60_000
    await send('README 里的示例你自己做就行')
    now += 60_000
    orca.tasks = [{ ...dispatchedTask, status: 'completed', completedAt }]
    await service.syncOrca()

    await service.startEvolveWorker({
      agent: 'codex',
      model: '',
      effort: '',
      worktree: '/tmp/worktree-a'
    })
    const spec = readFileSync(orca.started[0].specFile, 'utf8')
    expect(spec).toContain('主代理派发 1 条（成功 1，失败或卡住 0，还没结果 0')
    expect(spec).toContain('任务还没交回就被用户叫停 0 次')
    expect(spec).not.toContain('"signal": "stopped"')
  })

  it('派发失败只写日志，不重试，等下一个周期', async () => {
    const interval6h = INTENT_EVOLVE_INTERVAL_MS['6h']!
    await service.save({ evolveSchedule: '6h' })
    await routeOnce('解释一下号池调度的实现')
    failStartError = new Error('Orca 临时不可用')

    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(orca.started).toHaveLength(0)
    expect(logs.some((line) => line.includes('定时复盘派发失败'))).toBe(true)
    expect(service.evolve().nextScheduledReviewAt).toBe(now + interval6h)

    // 下一个检查周期（10 分钟后）即使恢复也不重试
    failStartError = null
    now += 10 * 60_000
    expect(await service.checkScheduledEvolve()).toBe(false)
    expect(orca.started).toHaveLength(0)

    // 等满一个完整周期后再次尝试并成功派发
    now += interval6h
    expect(await service.checkScheduledEvolve()).toBe(true)
    expect(orca.started).toHaveLength(1)
  })
})

describe('本机 JEV 预判', () => {
  it('选项：其他拆成 4 项，概率按意图合并；自定义意图用名称加描述首句；超过 16 项不预判', () => {
    const options = jevOptions(DEFAULT_INTENTS)!
    expect(options.texts).toHaveLength(DEFAULT_INTENTS.length + JEV_OTHER_OPTIONS.length)
    expect(options.ids.filter((id) => id === 'other')).toHaveLength(JEV_OTHER_OPTIONS.length)
    const probs = options.ids.map((id) => (id === 'other' ? 0.15 : 0.04))
    expect(jevTop(options.ids, probs)).toMatchObject({ intent: 'other' })
    expect(jevTop(options.ids, probs).probability).toBeCloseTo(0.6)
    const custom: IntentPolicy = {
      ...DEFAULT_INTENTS[0],
      id: 'deploy' as unknown as IntentPolicy['id'],
      label: '部署',
      description: '把构建产物装到本机。不属于此类：只构建'
    }
    expect(jevOptions([custom])!.texts[0]).toBe('部署：把构建产物装到本机')
    const many = Array.from({ length: JEV_MAX_OPTIONS }, (_, i) => ({
      ...custom,
      id: `x${i}` as unknown as IntentPolicy['id']
    }))
    expect(jevOptions(many)).toBeNull()
  })

  it('state：有上一轮回复时带上，会话首条注明，读不到时只放消息', () => {
    expect(jevState('改成自动保存', undefined)).toBe('改成自动保存')
    expect(jevState('改成自动保存', '')).toContain('会话的第一条消息')
    expect(jevState('改成自动保存', '已加上保存按钮')).toBe(
      '上一轮助手回复（末尾）：已加上保存按钮\n\n用户这一轮的消息：改成自动保存'
    )
  })

  it('端口不能与意图路由服务相同；上下文只留末尾', () => {
    const base = defaultIntentRouterConfig()
    expect(() => mergeIntentConfig(base, { jevPort: base.port })).toThrow(/端口/)
    expect(mergeIntentConfig(base, { jevEnabled: false, jevPort: base.port }).jevEnabled).toBe(
      false
    )
    const long = 'a'.repeat(INTENT_ROUTE_CONTEXT_CHARS) + 'tail'
    const parsed = parseRouteRequest({ prompt: 'x', context: long })
    expect(parsed.context).toHaveLength(INTENT_ROUTE_CONTEXT_CHARS)
    expect(parsed.context?.endsWith('tail')).toBe(true)
    expect(parsed).toMatchObject({ prompt: 'x' })
    expect(parseRouteRequest({ prompt: 'x' })).not.toHaveProperty('context')
  })

  /** 假的 JEV：按 state 里的关键字给概率；可设延迟或报错 */
  class FakeJev implements JevClient {
    states: string[] = []
    applied: Array<[boolean, number]> = []
    fail = false
    delayMs = 0
    get ready(): boolean {
      return true
    }
    status(): { state: 'ready'; detail: null } {
      return { state: 'ready', detail: null }
    }
    async apply(enabled: boolean, port: number): Promise<void> {
      this.applied.push([enabled, port])
    }
    async stop(): Promise<void> {
      // 假进程，没什么可停的
    }
    async choose(state: string, options: string[]): Promise<{ probs: number[]; ms: number }> {
      this.states.push(state)
      if (this.delayMs) await new Promise((done) => setTimeout(done, this.delayMs))
      if (this.fail) throw new Error('JEV 挂了')
      const ids = jevOptions(DEFAULT_INTENTS)!.ids
      const target = state.includes('诊断')
        ? 'hardest'
        : state.includes('解释')
          ? 'lookup'
          : state.includes('含糊')
            ? 'small'
            : 'other'
      const sure = state.includes('含糊') ? 0.3 : 0.9
      const count = ids.filter((id) => id === target).length
      const probs = ids.map((id) =>
        id === target ? sure / count : (1 - sure) / (ids.length - count)
      )
      expect(probs).toHaveLength(options.length)
      return { probs, ms: 1 }
    }
  }

  /** 假识别模型：固定回 explain，可设延迟、可让它报 500 */
  function slowModel(delayMs: number): Promise<{
    server: Server
    url: string
    hits: { count: number; aborted: number }
    broken: { value: boolean }
  }> {
    const hits = { count: 0, aborted: 0 }
    const broken = { value: false }
    const server = createServer((req, res) => {
      hits.count += 1
      req.resume()
      const timer = setTimeout(() => {
        if (broken.value) {
          res.writeHead(500)
          res.end('down')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ intent: 'lookup', confidence: 0.95, scale: 'large' })
              }
            ]
          })
        )
      }, delayMs)
      res.on('close', () => {
        if (!res.writableEnded) {
          hits.aborted += 1
          clearTimeout(timer)
        }
      })
    })
    return new Promise((done) =>
      server.listen(0, '127.0.0.1', () =>
        done({
          server,
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          hits,
          broken
        })
      )
    )
  }

  let home: string
  let service: IntentRouterService
  let jev: FakeJev
  let model: Awaited<ReturnType<typeof slowModel>>
  const MODEL_DELAY_MS = 400

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'intent-jev-'))
    jev = new FakeJev()
    model = await slowModel(MODEL_DELAY_MS)
    service = new IntentRouterService({
      configDir: join(home, 'userData'),
      homeDir: join(home, ...INTENT_ROUTER_HOME_SEGMENTS),
      kiroConfigPath: () => join(home, 'missing.json'),
      magpieGatewayPath: join(home, 'gateway.json'),
      hookSource: HOOK,
      orca: null,
      jev
    })
    await service.start()
    await service.save({
      classifyEnabled: true,
      port: await freePort(),
      models: [
        {
          id: 'slow',
          label: 'Slow',
          protocol: 'anthropic',
          baseUrl: model.url,
          model: 'flash',
          keySource: 'none'
        }
      ],
      activeModelId: 'slow'
    })
  })

  afterEach(async () => {
    await service.stop()
    await new Promise((done) => model.server.close(done))
  })

  const route = (prompt: string, context?: string): ReturnType<IntentRouterService['route']> =>
    service.route({
      prompt,
      host: 'claude',
      inOrca: true,
      ...(context === undefined ? {} : { context })
    })

  it('跟随总开关与 JEV 开关拉起或停掉', async () => {
    expect(jev.applied.at(-1)).toEqual([true, defaultIntentRouterConfig().jevPort])
    await service.save({ jevEnabled: false })
    expect(jev.applied.at(-1)?.[0]).toBe(false)
    await service.save({ jevEnabled: true, enabled: false })
    expect(jev.applied.at(-1)?.[0]).toBe(false)
  })

  it('判成其他且有把握：直接采用、取消识别模型，不注入', async () => {
    jev.delayMs = 100
    const started = Date.now()
    const response = await route('好的，就按这个来吧')
    expect(Date.now() - started).toBeLessThan(MODEL_DELAY_MS)
    expect(response.advice).toMatchObject({ decision: 'none', intent: 'other' })
    expect(response.advice?.modelLabel).toContain('JEV')
    await new Promise((done) => setTimeout(done, 50))
    expect(model.hits).toEqual({ count: 1, aborted: 1 })
  })

  it('宿主自己做的意图且有把握：直接自己做', async () => {
    const response = await route('帮我诊断一下反代为什么偶发 502')
    expect(response.advice).toMatchObject({ decision: 'self', intent: 'hardest' })
    expect(response.advice?.modelLabel).toContain('JEV')
    // JEV 不判断规模，建议里不写规模
    expect(response.advice?.scale).toBeNull()
    expect(response.advice?.text).not.toContain('规模')
  })

  it('要派发的意图或拿不准：等识别模型的结果', async () => {
    for (const prompt of ['解释一下号池调度的实现', '这个需求说得有点含糊']) {
      const response = await route(prompt)
      expect(response.advice).toMatchObject({ decision: 'dispatch', intent: 'lookup' })
      expect(response.advice?.modelLabel).toBe('Slow')
    }
  })

  it('JEV 报错走识别模型；识别模型失败时用晚到的 JEV 结论', async () => {
    jev.fail = true
    expect((await route('好的，就按这个来吧')).advice?.modelLabel).toBe('Slow')
    jev.fail = false
    model.broken.value = true
    jev.delayMs = MODEL_DELAY_MS + 200
    const response = await route('好的，就按这个来吧')
    expect(response.advice).toMatchObject({ decision: 'none' })
    expect(response.advice?.modelLabel).toContain('JEV')
    expect((await route('解释一下号池调度的实现')).skip).toBe('classifyFailed')
  })

  it('关掉 JEV 不调用它', async () => {
    await service.save({ jevEnabled: false })
    expect((await route('好的，就按这个来吧')).advice?.modelLabel).toBe('Slow')
    expect(jev.states).toHaveLength(0)
  })

  it('hook 从会话记录读出上一轮回复交给 JEV（Claude Code 与 Codex 两种格式）', async () => {
    const claude = join(home, 'claude.jsonl')
    writeFileSync(
      claude,
      [
        { type: 'user', message: { content: '先看看' } },
        { type: 'assistant', message: { content: [{ type: 'text', text: '已加上保存按钮' }] } },
        { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }
      ]
        .map((item) => JSON.stringify(item))
        .join('\n')
    )
    const codex = join(home, 'codex.jsonl')
    writeFileSync(
      codex,
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '构建通过了' }]
        }
      })
    )
    const empty = join(home, 'empty.jsonl')
    writeFileSync(empty, JSON.stringify({ type: 'user', message: { content: '你好' } }))
    for (const [host, transcript] of [
      ['claude', claude],
      ['codex', codex],
      ['claude', empty]
    ]) {
      const child = execFile('python3', [HOOK, host], {
        env: { PATH: process.env.PATH ?? '', HOME: home, ORCA_TERMINAL_HANDLE: 'term_test' }
      })
      child.stdin?.end(
        JSON.stringify({ prompt: '好的，就按这个来吧', transcript_path: transcript })
      )
      await new Promise((done) => child.on('close', done))
    }
    expect(jev.states[0]).toContain('上一轮助手回复（末尾）：已加上保存按钮')
    expect(jev.states[1]).toContain('上一轮助手回复（末尾）：构建通过了')
    expect(jev.states[2]).toContain('会话的第一条消息')
  })
})

describe('策略表生成全局规则派发表', () => {
  const RULE = `# 规则\n\n前文不动。\n\n${DISPATCH_TABLE_BEGIN}\n旧表\n${DISPATCH_TABLE_END}\n\n后文不动。\n`
  let home: string
  let rulesFile: string
  let syncCalls: string[]
  let syncError: Error | null
  let service: IntentRouterService

  const build = (file: string): IntentRouterService =>
    new IntentRouterService({
      configDir: join(home, 'userData'),
      homeDir: join(home, ...INTENT_ROUTER_HOME_SEGMENTS),
      kiroConfigPath: () => join(home, 'config.json'),
      magpieGatewayPath: join(home, 'gateway.json'),
      hookSource: null,
      orca: null,
      dispatchRulesFile: file,
      runRulesSync: async (script) => {
        syncCalls.push(script)
        if (syncError) throw syncError
      }
    })

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'intent-rules-'))
    rulesFile = join(home, 'rules', 'auto-subagents.md')
    mkdirSync(dirname(rulesFile))
    writeFileSync(rulesFile, RULE)
    syncCalls = []
    syncError = null
  })

  afterEach(async () => {
    await service?.stop()
  })

  it('默认七档生成的段落（含两行标记）与约定 A 逐字一致', () => {
    const expected = [
      '<!-- proxy-rs:dispatch-table:begin -->',
      '> 这张表由 Proxy RS 意图路由页的策略表自动生成。换执行者、模型、强度或说明请在策略表里改，手改这一段会被覆盖。',
      '',
      '| 档 | 做什么 | 派发参数 |',
      '|---|---|---|',
      "| **最复杂** | 需求澄清、写规格与计划、技术选型、架构与接口和数据设计、迁移与回退方案、论证关键逻辑、梳理调用链、分析影响面、追溯行为变化、排查故障、定位性能瓶颈、重构、安全加固、写测试、验收交付物、监控告警、响应运行故障、写技术文档、编排多代理 | `--agent claude --model 'group/x[1m]'` |",
      "| **评审** | 评审方案或计划、代码评审、架构与兼容性评审、安全与依赖审计 | `--agent claude --model 'group/x[1m]'` |",
      '| **调研** | 外部技术调研：查 GitHub、官方文档或现成实现，给出有来源的结论 | `--agent antigravity --model gemini-4-carbon --effort high` |',
      '| **只读查找** | 定位代码、解释代码、核对已有日志 | `--agent antigravity --model gemini-4-carbon --effort high` |',
      '| **开发** | 按方案开发、按已知方案修 Bug、生成脚手架、执行已定迁移、实现界面与算法、优化已定位的性能瓶颈、跑测试与静态检查、构建打包、配置基础设施与 CI/CD、部署或回退、按模板填文档、写摘要、标题、提交说明和交接清单、回复客户支持 | `--agent antigravity --model gemini-4-neon-xhigh` |',
      '| **小改** | 局部行为小改、机械整理 | `--agent antigravity --model gemini-4-neon --effort medium` |',
      '| **界面** | 必须点本机 macOS 应用或外部浏览器窗口才能完成的操作，与难度无关 | `--agent codex --model gpt-6.2-sol --effort max` |',
      '<!-- proxy-rs:dispatch-table:end -->'
    ].join('\n')
    const rendered = replaceDispatchTable(
      `${DISPATCH_TABLE_BEGIN}\n旧内容\n${DISPATCH_TABLE_END}`,
      renderDispatchTable(DEFAULT_INTENTS)
    )
    expect(rendered).toBe(expected)
  })

  it('生成器支持 effort 为空/非空、完整说明不截断、竖线和换行转义与单引号规则', () => {
    const intents: IntentPolicy[] = [
      {
        id: 'hardest',
        label: '最复杂',
        description: '查根因。\n跨模块影响 | 深度评审',
        agent: 'claude',
        model: 'group/x[1m]',
        effort: ''
      },
      {
        id: 'develop',
        label: '开发',
        description: '按需求改代码',
        agent: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'xhigh'
      },
      {
        id: 'small',
        label: '小改',
        description: '局部小改与机械整理',
        agent: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'medium'
      },
      {
        id: 'gui',
        label: '界面',
        description: '操作桌面窗口',
        agent: 'codex',
        model: 'gpt-6.2-sol',
        effort: ''
      }
    ]
    const table = renderDispatchTable(intents)
    expect(table).toContain(
      "| **最复杂** | 查根因。 跨模块影响 \\| 深度评审 | `--agent claude --model 'group/x[1m]'` |"
    )
    expect(table).toContain(
      '| **开发** | 按需求改代码 | `--agent antigravity --model gemini-4-neon-xhigh` |'
    )
    expect(table).toContain(
      '| **小改** | 局部小改与机械整理 | `--agent antigravity --model gemini-4-neon --effort medium` |'
    )
    expect(table).toContain('| **界面** | 操作桌面窗口 | `--agent codex --model gpt-6.2-sol` |')
  })

  it('只换两个标记之间的内容，缺标记时不改', () => {
    const next = replaceDispatchTable(RULE, '新表')
    expect(next).toBe(RULE.replace('旧表', '新表'))
    expect(replaceDispatchTable('# 没有标记', '新表')).toBeNull()
  })

  it('启动时写入并跑一次 sync.sh；改策略表再同步，改别的设置不动规则', async () => {
    service = build(rulesFile)
    expect(service.snapshot().status.dispatchRules.state).toBe('pending')
    await service.start()
    const first = await service.waitDispatchRules()
    expect(first.state).toBe('synced')
    expect(syncCalls).toEqual([join(dirname(rulesFile), 'sync.sh')])
    const written = readFileSync(rulesFile, 'utf8')
    expect(written).toContain('前文不动。')
    expect(written).toContain('后文不动。')
    expect(written).not.toContain('旧表')
    expect(written).toContain('| **最复杂** |')

    await service.save({ timeoutMs: 7000 })
    await service.waitDispatchRules()
    expect(syncCalls).toHaveLength(1)

    const intents = service
      .snapshot()
      .config.intents.map((item) =>
        item.id === 'develop'
          ? { ...item, agent: 'codex' as const, model: 'gpt-6.2-sol', effort: '' }
          : item
      )
    await service.save({ intents })
    expect((await service.waitDispatchRules()).state).toBe('synced')
    expect(syncCalls).toHaveLength(2)
    expect(readFileSync(rulesFile, 'utf8')).toContain('`--agent codex --model gpt-6.2-sol`')
  })

  it('sync.sh 失败时显示原因，下次保存即使表格没变也重跑', async () => {
    service = build(rulesFile)
    syncError = new Error('python3 not found')
    await service.start()
    const failed = await service.waitDispatchRules()
    expect(failed.state).toBe('failed')
    expect(failed.message).toContain('python3 not found')
    expect(service.snapshot().status.dispatchRules.state).toBe('failed')

    syncError = null
    const before = readFileSync(rulesFile, 'utf8')
    // 等价写法（gemini-4-neon + xhigh 与 gemini-4-neon-xhigh 渲染结果一致）：表格不变，但上次失败仍重跑 sync.sh
    const intents = service
      .snapshot()
      .config.intents.map((item) =>
        item.id === 'develop' ? { ...item, model: 'gemini-4-neon', effort: 'xhigh' } : item
      )
    await service.save({ intents })
    expect((await service.waitDispatchRules()).state).toBe('synced')
    expect(readFileSync(rulesFile, 'utf8')).toBe(before)
    expect(syncCalls).toHaveLength(2)
  })

  it('规则文件不存在或没有标记时不写文件，状态说明原因', async () => {
    service = build(join(home, 'nope.md'))
    await service.start()
    expect((await service.waitDispatchRules()).state).toBe('missing')
    await service.stop()

    writeFileSync(rulesFile, '# 没有标记\n')
    service = build(rulesFile)
    await service.start()
    const status = await service.waitDispatchRules()
    expect(status.state).toBe('failed')
    expect(status.message).toContain('标记')
    expect(readFileSync(rulesFile, 'utf8')).toBe('# 没有标记\n')
    expect(syncCalls).toHaveLength(0)
  })

  it('没配规则文件时不同步，状态为 off', () => {
    service = new IntentRouterService({
      configDir: join(home, 'userData'),
      homeDir: join(home, ...INTENT_ROUTER_HOME_SEGMENTS),
      kiroConfigPath: () => join(home, 'config.json'),
      magpieGatewayPath: join(home, 'gateway.json'),
      hookSource: null,
      orca: null
    })
    expect(service.snapshot().status.dispatchRules.state).toBe('off')
  })
})

describe('主代理自主派发的复盘材料', () => {
  const base = Date.UTC(2026, 5, 1, 0, 0, 0)
  const MIN = 60_000
  const message = (
    id: string,
    at: number,
    prompt: string,
    extra: Partial<IntentRouteEvent> = {}
  ): IntentRouteEvent => ({
    type: 'route',
    id,
    at: base + at,
    host: 'claude',
    session: 's1',
    inOrca: true,
    terminal: 'term_a',
    prompt,
    skip: 'recordOnly',
    decision: null,
    intent: null,
    confidence: null,
    scale: null,
    agent: null,
    model: '',
    effort: '',
    downgrade: null,
    explicit: false,
    learned: false,
    latencyMs: null,
    modelLabel: null,
    ...extra
  })
  const task = (taskId: string, creator: string | undefined, at: number): OrcaTask => ({
    taskId,
    title: taskId,
    status: 'completed',
    ...(creator ? { creator } : {}),
    createdAt: base + at
  })

  it('Orca 的创建时间不带时区时按 UTC 解析', () => {
    expect(parseOrcaTime('2026-12-05 14:39:29')).toBe(Date.UTC(2026, 11, 5, 14, 39, 29))
    expect(parseOrcaTime('2026-12-05T14:59:16.749Z')).toBe(Date.UTC(2026, 11, 5, 14, 59, 16, 749))
    expect(parseOrcaTime('')).toBeUndefined()
    expect(parseOrcaTime('not a date')).toBeUndefined()
    expect(parseOrcaTime(42)).toBeUndefined()
  })

  it('任务挂到同一终端里创建之前最近的用户消息；系统消息、别的终端、带标记的不算', () => {
    const routes = [
      message('m1', 0, '第一件事情，改一下导出'),
      message('m3', 5 * MIN, '另一个终端里的事情', { terminal: 'term_b', session: 's2' }),
      message('m2', 10 * MIN, '第二件事情，加两个命令'),
      message('sys', 12 * MIN, 'You have 1 orchestration message.', { skip: 'systemMessage' }),
      message('old', 14 * MIN, '逐条识别时期的消息', {
        skip: null,
        decision: 'dispatch',
        intent: 'explain'
      })
    ]
    const linked = linkTasks(routes, [
      task('t1', 'term_a', 11 * MIN),
      task('t2', 'term_a', 15 * MIN),
      task('t3', 'term_b', 6 * MIN),
      { ...task('t4', 'term_a', 11 * MIN), tag: 'abc123', evolve: false },
      task('t5', 'term_a', -1 * MIN),
      // 创建时间只到秒：比消息早不到一秒的也算在这条消息之后
      { ...task('t8', 'term_b', 5 * MIN), createdAt: base + 5 * MIN - 500 },
      task('t6', undefined, 11 * MIN),
      task('t7', 'term_unknown', 11 * MIN)
    ])
    expect([...linked.keys()].sort()).toEqual(['m2', 'm3'])
    expect(linked.get('m2')?.map((item) => item.taskId)).toEqual(['t1', 't2'])
    expect(linked.get('m3')?.map((item) => item.taskId)).toEqual(['t8', 't3'])
  })

  it('推出派发、点名、叫停和重来；窗口统计与证据、任务说明', () => {
    const routes = [
      message('m1', 0, '给 textkit 加 wordcount 和 dedupe 两个命令，带测试和文档'),
      // 任务 25 分钟才交回：20 分钟时说「你自己做」是叫停
      message('m2', 20 * MIN, '别派了，你自己做'),
      // 交回之后再说「你自己做」是在交代另一件事，不算叫停
      message('m2b', 45 * MIN, '这个小改动你自己做'),
      message('m3', 60 * MIN, '把导出改成 CSV 格式并且补上表头'),
      message('m4', 61 * MIN, '还是不对，重来'),
      message('m5', 90 * MIN, '这个交给 agy 去做'),
      // 另一个会话：没有派发在前，「你自己做」不算叫停
      message('n1', 30 * MIN, '你自己做就行', { session: 's2', terminal: 'term_b' }),
      message('m6', 200 * MIN, '这个你自己做'),
      // 不在 Orca 里、系统消息、逐条识别时期的消息都不进复盘
      message('x1', 10 * MIN, '不在 Orca 里发的消息', { inOrca: false }),
      message('x2', 11 * MIN, '<task-notification>done</task-notification>', {
        skip: 'systemMessage'
      }),
      message('x3', 12 * MIN, '解释一下号池调度', {
        skip: null,
        decision: 'self',
        intent: 'explain'
      }),
      message('x4', 13 * MIN, '好', { skip: 'tooShort' })
    ].sort((a, b) => a.at - b.at)
    const feedback: Record<string, IntentFeedbackEvent[]> = {
      m1: [
        {
          type: 'feedback',
          id: 'm1',
          at: base + MIN,
          kind: 'dispatched',
          source: 'orca',
          taskId: 'task_w1',
          note: 'textkit 新增 wordcount 与 dedupe 命令'
        },
        {
          type: 'feedback',
          id: 'm1',
          at: base + 25 * MIN,
          kind: 'dispatchResult',
          source: 'orca',
          taskId: 'task_w1',
          status: 'succeeded',
          attempts: 1
        }
      ]
    }
    const feedbackOf = (id: string): IntentFeedbackEvent[] => feedback[id] ?? []
    const messages = reviewMessages(routes, feedbackOf)
    const byId = new Map(messages.map((item) => [item.event.id, item]))
    expect(messages.map((item) => item.event.id)).toEqual([
      'm1',
      'm2',
      'n1',
      'm2b',
      'm3',
      'm4',
      'm5',
      'm6'
    ])
    expect(byId.get('m1')).toMatchObject({
      dispatched: true,
      titles: ['textkit 新增 wordcount 与 dedupe 命令'],
      taskId: 'task_w1',
      status: 'succeeded',
      named: null,
      signal: null
    })
    expect(byId.get('m1')?.settledAt).toBe(base + 25 * MIN)
    expect(byId.get('m2')).toMatchObject({ dispatched: false, named: 'self', signal: 'stopped' })
    expect(byId.get('m2b')).toMatchObject({ named: 'self', signal: null })
    expect(byId.get('m4')).toMatchObject({ signal: 'retry' })
    expect(byId.get('m5')).toMatchObject({ named: 'antigravity', signal: null })
    expect(byId.get('n1')).toMatchObject({ named: 'self', signal: null })
    expect(byId.get('m6')).toMatchObject({ named: 'self', signal: null })

    const window = dispatchWindow(messages, base, base + 300 * MIN)
    expect(window).toEqual({
      messages: 8,
      dispatched: 1,
      ok: 1,
      fail: 0,
      stopped: 1,
      named: 1,
      retries: 1
    })
    // 窗口按消息时间切
    expect(dispatchWindow(messages, base + 50 * MIN, base + 100 * MIN)).toMatchObject({
      messages: 3,
      dispatched: 0,
      retries: 1,
      named: 1
    })

    const evidence = buildDispatchEvidence(
      messages,
      (taskId) => (taskId === 'task_w1' ? '已完成\n\n13 个测试通过' : undefined),
      100
    )
    expect(evidence.map((item) => item.session)).toEqual(['s1', 's2'])
    expect(evidence[0].messages[0]).toMatchObject({
      action: 'dispatch',
      tasks: ['textkit 新增 wordcount 与 dedupe 命令'],
      result: 'succeeded',
      report: '已完成\n\n13 个测试通过'
    })
    expect(evidence[0].messages[1]).toMatchObject({
      action: 'self',
      named: 'self',
      signal: 'stopped'
    })
    expect(evidence[0].messages[0]).not.toHaveProperty('named')
    // 只取最近 limit 条
    expect(
      buildDispatchEvidence(messages, () => undefined, 2).flatMap((item) => item.messages)
    ).toHaveLength(2)

    const summary = dispatchSummary(window)
    const spec = buildDispatchSpec({
      evolveId: 'abc123def0',
      summary,
      intents: DEFAULT_INTENTS,
      evidence,
      hookPath: '/tmp/intent-hook.py',
      rulesFile: '/tmp/rules/auto-subagents.md'
    })
    expect(spec).toContain('主代理派发 1 条（成功 1，失败或卡住 0，还没结果 0')
    expect(spec).toContain('用户点名派给某个执行者 1 次；要求重来或重发 1 次')
    expect(spec).toContain('/tmp/rules/auto-subagents.md')
    expect(spec).toContain(
      'python3 "/tmp/intent-hook.py" propose /tmp/intent-proposal-abc123def0.json --tag abc123def0'
    )
    expect(
      buildDispatchSpec({
        evolveId: 'abc123def0',
        summary,
        intents: DEFAULT_INTENTS,
        evidence,
        hookPath: '/tmp/intent-hook.py',
        rulesFile: null
      })
    ).not.toContain('派发指南全文在')

    // 还没有结果的派发记为 running
    const pending = reviewMessages([message('p1', 0, '梳理一下所有模块的调用链并写成文档')], () => [
      {
        type: 'feedback',
        id: 'p1',
        at: base + MIN,
        kind: 'dispatched',
        source: 'orca',
        taskId: 't'
      }
    ])
    expect(buildDispatchEvidence(pending, () => undefined, 10)[0].messages[0]).toMatchObject({
      action: 'dispatch',
      result: 'running',
      tasks: []
    })
    expect(dispatchSummary(dispatchWindow(pending, base, base + MIN))[0]).toContain('还没结果 1')

    // 台账的效果对比：窗口里有这类消息才带 dispatch
    const entry = {
      id: 'l1',
      at: base + 30 * MIN,
      kind: 'rewrite' as const,
      summary: 'x',
      intentIds: ['implement'],
      before: [],
      after: [],
      rolledBack: false
    }
    const effect = computeEffects([entry], routes, feedbackOf, base + 300 * MIN)[0]
    expect(effect.dispatch?.before).toMatchObject({ messages: 2, dispatched: 1, stopped: 1 })
    expect(effect.dispatch?.after).toMatchObject({ messages: 6, dispatched: 0, retries: 1 })

    // 卡住不算交回：这时说「别派」仍是叫停；一直没有结果的派发，超过两小时不再算
    const dispatchedOnly = (id: string, at: number): IntentFeedbackEvent => ({
      type: 'feedback',
      id,
      at: base + at,
      kind: 'dispatched',
      source: 'orca',
      taskId: `task_${id}`
    })
    const others = reviewMessages(
      [
        message('r1', 0, '把所有模块的调用链梳理成文档', { session: 's3' }),
        message('r2', 10 * MIN, '别派了', { session: 's3' }),
        message('q1', 0, '给导出模块补一套单元测试', { session: 's4' }),
        message('q2', 130 * MIN, '你自己做吧', { session: 's4' })
      ].sort((a, b) => a.at - b.at),
      (id) =>
        id === 'r1'
          ? [
              dispatchedOnly('r1', MIN),
              {
                type: 'feedback',
                id: 'r1',
                at: base + 5 * MIN,
                kind: 'dispatchResult',
                source: 'orca',
                status: 'stuck',
                attempts: 1
              }
            ]
          : id === 'q1'
            ? [dispatchedOnly('q1', MIN)]
            : []
    )
    const signalOf = (id: string): string | null | undefined =>
      others.find((item) => item.event.id === id)?.signal
    expect(others.find((item) => item.event.id === 'r1')).toMatchObject({
      status: 'stuck',
      settledAt: null
    })
    expect(signalOf('r2')).toBe('stopped')
    expect(signalOf('q2')).toBeNull()
    expect(
      computeEffects([entry], [routes.find((item) => item.id === 'x3')!], feedbackOf, base)[0]
    ).not.toHaveProperty('dispatch')
  })

  it('叫停按任务实际结束的时间算，不按同步到结果的时间；一次派发只算一次叫停', () => {
    // a1 的任务 5 分钟结束、7 分钟才同步到结果；b1 的任务 30 分钟结束、32 分钟同步到
    const timing: Record<string, { settled: number; synced: number }> = {
      a1: { settled: 5, synced: 7 },
      b1: { settled: 30, synced: 32 }
    }
    const feedbackOf = (id: string): IntentFeedbackEvent[] =>
      timing[id]
        ? [
            {
              type: 'feedback',
              id,
              at: base + MIN,
              kind: 'dispatched',
              source: 'orca',
              taskId: `task_${id}`
            },
            {
              type: 'feedback',
              id,
              at: base + timing[id].synced * MIN,
              kind: 'dispatchResult',
              source: 'orca',
              taskId: `task_${id}`,
              status: 'succeeded',
              attempts: 1,
              settledAt: base + timing[id].settled * MIN
            }
          ]
        : []
    const messages = reviewMessages(
      [
        message('a1', 0, '给导出模块补一套单元测试', { session: 's5' }),
        // 任务已经交回，只是结果还没同步到：不算叫停
        message('a2', 6 * MIN, 'README 里的示例你自己做就行', { session: 's5' }),
        message('b1', 0, '把所有模块的调用链梳理成文档', { session: 's6' }),
        message('b2', 10 * MIN, '别派了，你自己做', { session: 's6' }),
        // 这次派发已经叫停过：接着交代别的事不重复算
        message('b3', 12 * MIN, '顺手把 README 也改了，你自己做', { session: 's6' })
      ].sort((a, b) => a.at - b.at),
      feedbackOf
    )
    const byId = new Map(messages.map((item) => [item.event.id, item]))
    expect(byId.get('a1')?.settledAt).toBe(base + 5 * MIN)
    expect(byId.get('a2')).toMatchObject({ named: 'self', signal: null })
    expect(byId.get('b2')).toMatchObject({ named: 'self', signal: 'stopped' })
    expect(byId.get('b3')).toMatchObject({ named: 'self', signal: null })
    expect(dispatchWindow(messages, base, base + 60 * MIN).stopped).toBe(1)
  })
})

describe('意图路由页签：移除批量对比与旧状态回落', () => {
  it('仅保留服务、识别模型、策略表、自进化四个页签，旧选中状态 bench 回落到可见默认页签', () => {
    expect(INTENT_ROUTER_TABS).toEqual(['service', 'models', 'policies', 'evolve'])
    expect(INTENT_ROUTER_TABS).not.toContain('bench')
    expect(DEFAULT_INTENT_ROUTER_TAB).toBe('service')

    for (const tab of INTENT_ROUTER_TABS) {
      expect(normalizeIntentRouterTab(tab)).toBe(tab)
    }
    expect(normalizeIntentRouterTab('bench')).toBe('service')
    expect(normalizeIntentRouterTab('')).toBe('service')
    expect(normalizeIntentRouterTab(undefined)).toBe('service')
    expect(normalizeIntentRouterTab(null)).toBe('service')
    expect(normalizeIntentRouterTab('unknown-tab')).toBe('service')
  })

  it('页面源码与中英文文案已移除仅用于批量对比的前端引用和翻译键，保留其余共用项', () => {
    const pageSource = readFileSync(
      resolve(import.meta.dirname, '../../src/renderer/src/components/pages/IntentRouterPage.tsx'),
      'utf8'
    )
    expect(pageSource).not.toContain('BenchTab')
    expect(pageSource).not.toContain('tabBench')
    expect(pageSource).not.toContain("'bench'")
    expect(pageSource).not.toContain('onBenchmarkProgress')
    expect(pageSource).not.toContain('.benchmark(')
    expect(pageSource).toContain('normalizeIntentRouterTab')
    expect(pageSource).toContain('<ServiceTab')
    expect(pageSource).toContain('<ModelsTab')
    expect(pageSource).toContain('<PoliciesTab')
    expect(pageSource).toContain('<EvolveTab')

    const removedKeys = [
      'tabBench',
      'benchCases',
      'benchCasesHelp',
      'benchCasesInvalid',
      'benchUnknownIntent',
      'benchModels',
      'benchRepeat',
      'benchRun',
      'benchRunning',
      'benchEmpty',
      'colAccuracy',
      'colCorrect',
      'colErrors',
      'colAvg',
      'colP50',
      'colP95',
      'colRange',
      'recommended',
      'recommendHelp',
      'mismatches',
      'got',
      'useAsActive'
    ]
    const zh = intentRouterZh as Record<string, unknown>
    const en = intentRouterEn as Record<string, unknown>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const key of removedKeys) {
      expect(zh).not.toHaveProperty(key)
      expect(en).not.toHaveProperty(key)
    }
    for (const keptKey of [
      'tabService',
      'tabModels',
      'tabPolicies',
      'tabEvolve',
      'restoreDefaults',
      'expected',
      'model'
    ]) {
      expect(zh).toHaveProperty(keptKey)
      expect(en).toHaveProperty(keptKey)
    }
  })
})
