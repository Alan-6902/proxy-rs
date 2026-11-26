import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultVariantId, groupCatalogModels } from '../src/lib/antigravity-models.ts'
import { quotaRows } from '../src/lib/antigravity-quota.ts'

const NOW_MS = Date.parse('2026-11-10T20:00:00Z')
const fiveHourReset = '2026-11-11T00:58:00Z'
const opusWeeklyReset = '2026-11-11T14:42:17Z'

const model = (id, fraction, displayName = id, resetTime = fiveHourReset) => ({
  id, displayName, remainingFraction: fraction, resetTime,
})
const bucket = (bucketId, window, fraction, resetTime = null, displayName = null) => ({
  bucketId, window, displayName, remainingFraction: fraction, resetTime,
})
const claudeGroup = (five, weekly) => ({
  displayName: 'Claude and GPT models',
  buckets: [bucket('3p-5h', '5h', ...five), bucket('3p-weekly', 'weekly', ...weekly)],
})
const geminiGroup = (five, weekly) => ({
  displayName: 'Gemini Models',
  buckets: [bucket('gemini-5h', '5h', ...five), bucket('gemini-weekly', 'weekly', ...weekly)],
})

const pooled = (id, displayName, pools) => ({
  id, displayName, remainingFraction: 0, resetTime: null, pools,
})

const ultraModels = [
  model('claude-opus-4-6-thinking', 1, 'Claude Opus 4.6 (Thinking)'),
  model('claude-sonnet-5-5-high', 0.5, 'Claude Sonnet 5.5 (High)'),
  model('claude-opus-5-5-high', 0, 'Claude Opus 5.5 (High)', opusWeeklyReset),
  model('claude-opus-5-5-low', 0, 'Claude Opus 5.5 (Low)', opusWeeklyReset),
  model('gemini-3-flash', 0.81, 'Gemini 3 Flash', '2026-11-10T20:16:22Z'),
  model('gemini-3.5-flash-lite', 1, 'Gemini 3.5 Flash Lite'),
  model('gemini-3.8-flash-high', 0.81, 'Gemini 3.8 Flash (High)', '2026-11-10T20:16:22Z'),
  model('gemini-3.8-flash-tiered', 0.81, null, '2026-11-10T20:16:22Z'),
  model('gemini-2.5-pro', 0.81, 'Gemini 2.5 Pro', '2026-11-10T20:16:22Z'),
  model('gemini-4-argon-high', 0.81, 'Gemini 4 Argon (High)', '2026-11-10T20:16:22Z'),
  model('gemini-4-carbon-high', 0.81, 'Gemini 4 Carbon (High)', '2026-11-10T20:16:22Z'),
  model('gemini-4-hydrogen-xhigh', 0.81, 'Gemini 4 Hydrogen (XHigh)', '2026-11-10T20:16:22Z'),
  model('gpt-oss-120b-medium', 0, 'GPT-OSS 120B (Medium)', opusWeeklyReset),
]

test('模型目录将同款模型的思考档位合并为一行，保留 -lite/-image 独立并支持 Opus Max', () => {
  const catalog = [
    { id: 'claude-opus-5-5-low', upstreamModelId: 'claude-opus-5-5-low', module: 'claude', displayName: 'Claude Opus 5.5 (Low)', contextWindow: 1_000_000, enabled: false, accountIds: [1] },
    { id: 'claude-opus-5-5-high', upstreamModelId: 'claude-opus-5-5-high', module: 'claude', displayName: 'Claude Opus 5.5 (High)', contextWindow: 1_000_000, enabled: true, accountIds: [1, 2] },
    { id: 'claude-opus-5-5-max', upstreamModelId: 'claude-opus-5-5-high', module: 'claude', displayName: 'Claude Opus 5.5 (Max)', contextWindow: 1_000_000, enabled: false, accountIds: [1, 2] },
    { id: 'gemini-3.8-flash-low', upstreamModelId: 'gemini-3.8-flash-low', module: 'flash', displayName: 'Gemini 3.8 Flash (Low)', contextWindow: 1_048_576, enabled: false, accountIds: [1] },
    { id: 'gemini-3.8-flash-high', upstreamModelId: 'gemini-3.8-flash-high', module: 'flash', displayName: 'Gemini 3.8 Flash (High)', contextWindow: 1_048_576, enabled: true, accountIds: [1] },
    { id: 'gemini-3.8-flash-tiered', upstreamModelId: 'gemini-3.8-flash-tiered', module: 'flash', displayName: 'gemini-3.8-flash-tiered', contextWindow: 1_048_576, enabled: false, accountIds: [1] },
    { id: 'gemini-2.5-flash', upstreamModelId: 'gemini-2.5-flash', module: 'flash', displayName: 'Gemini 3.5 Flash Lite', contextWindow: 1_048_576, enabled: false, accountIds: [1] },
    { id: 'gemini-2.5-flash-thinking', upstreamModelId: 'gemini-2.5-flash-thinking', module: 'flash', displayName: 'Gemini 3.5 Flash Lite', contextWindow: 1_048_576, enabled: false, accountIds: [1] },
    { id: 'gemini-2.5-flash-lite', upstreamModelId: 'gemini-2.5-flash-lite', module: 'flash', displayName: 'Gemini 3.5 Flash Lite', contextWindow: 1_048_576, enabled: false, accountIds: [1] },
  ]
  const groups = groupCatalogModels(catalog)
  assert.deepEqual(groups.map((g) => [g.baseId, g.displayName]), [
    ['claude-opus-5-5', 'Claude Opus 5.5'],
    ['gemini-2.5-flash', 'Gemini 2.5 Flash'],
    ['gemini-2.5-flash-lite', 'Gemini 2.5 Flash Lite'],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
  ])
  const opus = groups[0]
  assert.deepEqual(opus.variants.map((v) => [v.mode, v.modeLabel, v.isFallback]), [
    ['low', '低', false],
    ['high', '高', false],
    ['max', '最高', true],
  ])
  assert.equal(defaultVariantId(opus), 'claude-opus-5-5-high')
  // 未选中的 -tiered 在已有显式档位时自动折叠
  assert.deepEqual(groups[3].variants.map((v) => v.mode), ['low', 'high'])
})

test('Gemini 与 Claude 分池展示，同款模型的多个思考档位合并为一个开关', () => {
  const selected = ['claude-opus-5-5-high', 'claude-opus-5-5-low', 'claude-sonnet-5-5-high', 'gemini-3.5-flash-lite', 'gpt-oss-120b-medium']
  const rows = quotaRows({ quota: { models: ultraModels }, quotaUpdatedMs: NOW_MS }, selected, NOW_MS)
  assert.deepEqual(rows.map((row) => [row.key, row.label]), [['gemini', 'Gemini'], ['claude', 'Claude']])
  assert.deepEqual(rows[0].models, [{
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite',
    modeLabels: [],
    modelIds: ['gemini-3.5-flash-lite'],
  }])
  assert.deepEqual(rows[1].models, [
    {
      id: 'claude-opus-5-5',
      label: 'Claude Opus 5.5',
      modeLabels: ['低', '高'],
      modelIds: ['claude-opus-5-5-high', 'claude-opus-5-5-low'],
    },
    {
      id: 'claude-sonnet-5-5',
      label: 'Claude Sonnet 5.5',
      modeLabels: ['高'],
      modelIds: ['claude-sonnet-5-5-high'],
    },
    {
      id: 'gpt-oss-120b',
      label: 'GPT-OSS 120B',
      modeLabels: ['中'],
      modelIds: ['gpt-oss-120b-medium'],
    },
  ])
})

test('只勾选合成的 Claude Opus 5.5 Max 时，通过 upstreamModelId 匹配账号 High 额度并展示单条状态', () => {
  const rows = quotaRows(
    { quota: { models: ultraModels }, quotaUpdatedMs: NOW_MS },
    [{ id: 'claude-opus-5-5-max', upstreamModelId: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (Max)' }],
    NOW_MS,
  )
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].models, [{
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    modeLabels: ['最高'],
    modelIds: ['claude-opus-5-5-max'],
  }])
  assert.deepEqual(rows[0].windows, [
    { label: '5h', fraction: null, resetTime: null },
    { label: 'Weekly', fraction: 0, resetTime: opusWeeklyReset },
  ])
})

test('Flash、Carbon、Hydrogen、Argon 归 Gemini 池，同款多档合并', () => {
  const selected = ['gemini-3.8-flash-high', 'gemini-3.8-flash-tiered', 'gemini-4-argon-high', 'gemini-4-carbon-high', 'gemini-4-hydrogen-xhigh']
  const rows = quotaRows({ quota: { models: ultraModels }, quotaUpdatedMs: NOW_MS }, selected, NOW_MS)
  assert.deepEqual(rows.map((row) => [row.key, row.label]), [['gemini', 'Gemini']])
  assert.deepEqual(rows[0].models.map((entry) => entry.id), [
    'gemini-3.8-flash',
    'gemini-4-argon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
  ])
})

test('Gemini 4 Argon 并入 Gemini 池，共享 5h 与周额', () => {
  const argonReset = '2026-11-17T04:09:32Z'
  const gemWeeklyReset = '2026-11-14T07:35:22Z'
  const rows = quotaRows({
    quota: {
      models: [
        model('gemini-4-argon-high', 1, 'Gemini 4 Argon (High)', argonReset),
        model('gemini-3.8-flash-high', 0.73, 'Gemini 3.8 Flash (High)', gemWeeklyReset),
      ],
      groups: [geminiGroup([1, fiveHourReset], [0.73, gemWeeklyReset])],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['gemini-4-argon-high', 'gemini-3.8-flash-high'], NOW_MS)
  assert.deepEqual(rows.map((row) => [row.key, row.windows, row.models.map((m) => m.id)]), [
    ['gemini', [
      { label: '5h', fraction: 1, resetTime: fiveHourReset },
      { label: 'Weekly', fraction: 0.73, resetTime: gemWeeklyReset },
    ], ['gemini-4-argon', 'gemini-3.8-flash']],
  ])
})

test('全不选即不显示；账号不支持勾选项时不回退到未勾选模型；重复勾选只保留一次', () => {
  const account = { quota: { models: ultraModels }, quotaUpdatedMs: NOW_MS }
  assert.deepEqual(quotaRows(account, [], NOW_MS), [])
  assert.deepEqual(quotaRows(account, ['gemini-new-model'], NOW_MS), [])
  assert.deepEqual(quotaRows({ quota: null }, ['gemini-4-carbon-high'], NOW_MS), [])
  const rows = quotaRows(account, ['gemini-3-flash', 'gemini-3-flash'], NOW_MS)
  assert.deepEqual(rows[0].models.map((m) => m.id), ['gemini-3-flash'])
})

test('未知 Gemini 模型归 Gemini，其余新模型归 Claude 池，缺展示名时保留完整 ID', () => {
  const models = [model('gemini-new-model', 0.4, 'Gemini New'), model('new-provider-model', 0.3, null)]
  const rows = quotaRows({ quota: { models }, quotaUpdatedMs: NOW_MS }, undefined, NOW_MS)
  assert.deepEqual(rows.map((row) => [row.key, row.models.map((m) => [m.id, m.label]), row.windows[0].fraction]), [
    ['gemini', [['gemini-new-model', 'Gemini New']], 0.4],
    ['claude', [['new-provider-model', 'new-provider-model']], 0.3],
  ])
})

test('Gemini 与 Claude 都展示 5h / 周双窗口，以分组桶为准', () => {
  const gem5hReset = '2026-11-10T20:16:22Z'
  const gemWeeklyReset = '2026-11-14T07:35:22Z'
  const claudeWeeklyReset = '2026-11-17T20:00:00Z'
  const rows = quotaRows({
    quota: {
      models: ultraModels,
      groups: [
        claudeGroup([0.69, fiveHourReset], [0.85, claudeWeeklyReset]),
        geminiGroup([0.81, gem5hReset], [0.88, gemWeeklyReset]),
      ],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['claude-opus-5-5-high', 'gemini-3.8-flash-high', 'gemini-4-carbon-high'], NOW_MS)

  assert.deepEqual(rows[0].windows, [
    { label: '5h', fraction: 0.81, resetTime: gem5hReset },
    { label: 'Weekly', fraction: 0.88, resetTime: gemWeeklyReset },
  ])
  assert.deepEqual(rows[1].windows, [
    { label: '5h', fraction: 0.69, resetTime: fiveHourReset },
    { label: 'Weekly', fraction: 0.85, resetTime: claudeWeeklyReset },
  ])
})

test('分池快照：CCPA 单模型报 0 而分组桶有余量时，周额按分组桶显示', () => {
  const ccpaModelReset = '2026-11-14T06:29:28Z'
  const weeklyReset = '2026-11-17T04:13:00Z'
  const rows = quotaRows({
    quota: {
      models: [pooled('claude-opus-5-5-high', 'Claude Opus 5.5 (High)', {
        ccpa: { remainingFraction: 0, resetTime: ccpaModelReset },
        aicode: { remainingFraction: 1, resetTime: fiveHourReset },
      })],
      groups: [claudeGroup([0.69, fiveHourReset], [0.85, weeklyReset])],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['claude-opus-5-5-high'], NOW_MS)
  assert.deepEqual(rows[0].windows, [
    { label: '5h', fraction: 0.69, resetTime: fiveHourReset },
    { label: 'Weekly', fraction: 0.85, resetTime: weeklyReset },
    { label: '独立池', fraction: 1, resetTime: fiveHourReset },
  ])
})

test('某窗口缺分组桶时用单模型桶顶上', () => {
  const rows = quotaRows({
    quota: {
      models: [model('claude-opus-5-5-high', 0, 'Claude Opus 5.5 (High)', opusWeeklyReset)],
      groups: [{ displayName: 'Claude and GPT models', buckets: [bucket('3p-5h', '5h', 0.7, fiveHourReset)] }],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['claude-opus-5-5-high'], NOW_MS)
  assert.deepEqual(rows[0].windows, [
    { label: '5h', fraction: 0.7, resetTime: fiveHourReset },
    { label: 'Weekly', fraction: 0, resetTime: opusWeeklyReset },
  ])
})

test('Claude 池合并 3p 分组桶与单模型桶，各窗口取最紧约束', () => {
  const activeOpus = [model('claude-opus-5-5-high', 0.99992, 'Claude Opus 5.5 (High)', fiveHourReset)]
  const legacy46Reset = '2026-11-14T08:00:00Z'
  const rows = quotaRows({
    quota: {
      models: activeOpus,
      groups: [claudeGroup([0.97984, fiveHourReset], [0.65, legacy46Reset])],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['claude-opus-5-5-high'], NOW_MS)
  assert.deepEqual(rows[0].windows, [
    { label: '5h', fraction: 0.97984, resetTime: fiveHourReset },
    { label: 'Weekly', fraction: 0.65, resetTime: legacy46Reset },
  ])
})

test('同池未勾选档位的单模型约束不参与合并', () => {
  const rows = quotaRows({ quota: { models: [
    model('claude-opus-5-5-high', 0.2, 'Opus High'),
    model('claude-opus-5-5-low', 0.9, 'Opus Low'),
  ] }, quotaUpdatedMs: NOW_MS }, ['claude-opus-5-5-low'], NOW_MS)
  assert.equal(rows[0].windows[0].fraction, 0.9)
  assert.equal(rows[0].models.length, 1)
})

test('周额临近重置不足 5h 时，单模型投影按同源 resetTime 归入周额而非 5h', () => {
  const soonWeeklyReset = '2026-11-10T22:00:00Z'
  const rows = quotaRows({
    quota: {
      models: [model('gemini-4-carbon-high', 0.12, 'Gemini 4 Carbon (High)', soonWeeklyReset)],
      groups: [{
        displayName: 'Gemini Models',
        buckets: [
          bucket('gemini-5h', null, 1, fiveHourReset, 'Five Hour Limit Remaining'),
          bucket('gemini-weekly', null, 0.12, soonWeeklyReset, 'Weekly Limit Remaining'),
        ],
      }],
    },
    quotaUpdatedMs: NOW_MS,
  }, undefined, NOW_MS)

  assert.deepEqual(rows[0].windows, [
    { label: '5h', fraction: 1, resetTime: fiveHourReset },
    { label: 'Weekly', fraction: 0.12, resetTime: soonWeeklyReset },
  ])
})

test('Gemini 分组缺失时未知周额窗口为 null', () => {
  const rows = quotaRows({ quota: { models: ultraModels }, quotaUpdatedMs: NOW_MS }, ['gemini-2.5-pro'], NOW_MS)
  assert.equal(rows[0].windows[0].fraction, 0.81)
  assert.equal(rows[0].windows[1].fraction, null)
})

test('分池快照：Claude 的 5h / 周额只看共享池，号自己的独立池单独一块', () => {
  const sharedWeeklyReset = '2026-11-17T06:29:28Z'
  const ownReset = '2026-11-12T03:02:24Z'
  const rows = quotaRows({
    quota: {
      models: [pooled('claude-opus-5-5-high', 'Claude Opus 5.5 (High)', {
        ccpa: { remainingFraction: 0.99, resetTime: fiveHourReset },
        aicode: { remainingFraction: 0.15, resetTime: ownReset },
      })],
      groups: [claudeGroup([0.99, fiveHourReset], [0.998, sharedWeeklyReset])],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['claude-opus-5-5-high'], NOW_MS)
  assert.deepEqual(rows.map((row) => [row.key, row.windows]), [
    ['claude', [
      { label: '5h', fraction: 0.99, resetTime: fiveHourReset },
      { label: 'Weekly', fraction: 0.998, resetTime: sharedWeeklyReset },
      { label: '独立池', fraction: 0.15, resetTime: ownReset },
    ]],
  ])
})

test('分池快照：模型只在独立池时不展示共享池的分组额度；只在共享池的模型不出独立池', () => {
  const ownReset = '2026-11-12T19:42:00Z'
  const account = {
    quota: {
      models: [
        pooled('claude-opus-5-5-high', 'Claude Opus 5.5 (High)', { aicode: { remainingFraction: 0, resetTime: ownReset } }),
        pooled('gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)', { ccpa: { remainingFraction: 0.97, resetTime: fiveHourReset } }),
      ],
      groups: [
        claudeGroup([1, fiveHourReset], [1, '2026-11-17T20:00:00Z']),
        geminiGroup([0.97, fiveHourReset], [0.99, '2026-11-15T17:45:09Z']),
      ],
    },
    quotaUpdatedMs: NOW_MS,
  }
  const rows = quotaRows(account, ['claude-opus-5-5-high', 'gemini-4-hydrogen-xhigh'], NOW_MS)
  assert.deepEqual(rows.map((row) => [row.key, row.windows.map((w) => [w.label, w.fraction])]), [
    ['gemini', [['5h', 0.97], ['Weekly', 0.99]]],
    ['claude', [['独立池', 0]]],
  ])
})

test('分池快照：独立池取所选模型中最紧的一个', () => {
  const rows = quotaRows({
    quota: {
      models: [
        pooled('claude-opus-5-5-high', 'Claude Opus 5.5 (High)', {
          ccpa: { remainingFraction: 1, resetTime: fiveHourReset },
          aicode: { remainingFraction: 0.6, resetTime: fiveHourReset },
        }),
        pooled('gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)', {
          ccpa: { remainingFraction: 1, resetTime: fiveHourReset },
          aicode: { remainingFraction: 0.4, resetTime: opusWeeklyReset },
        }),
      ],
    },
    quotaUpdatedMs: NOW_MS,
  }, ['claude-opus-5-5-high', 'gpt-oss-120b-medium'], NOW_MS)
  assert.deepEqual(rows[0].windows.at(-1), { label: '独立池', fraction: 0.4, resetTime: opusWeeklyReset })
})
