/**
 * 从重复出现的真实业务任务中提炼可复用的简短交接任务单建议。
 *
 * 只读产物：只给出命令、验收标准、边界与脱敏证据来源，绝不自动改全局规则、
 * 绝不安装技能、也绝不自动执行任务单。
 */
import type {
  IntentHandoverEvidenceSource,
  IntentHandoverTemplate,
  IntentLearningCase
} from '../../shared/intentRouter'
import type { ReviewMessage } from './dispatchReview'
import { sanitizeText } from './sanitize'

const MIN_OCCURRENCES = 2
const MAX_TEMPLATES = 5
const MAX_EVIDENCE_PER_TEMPLATE = 4

interface CategorySpec {
  id: string
  title: string
  pattern: RegExp
  defaultCommands: string[]
  acceptance: string[]
  boundaries: string[]
}

const TASK_CATEGORIES: readonly CategorySpec[] = [
  {
    id: 'local_regression',
    title: '本地回归与静态检查任务单',
    pattern: /回归|typecheck|vitest|pytest|cargo\s+test|单元测试|跑一遍测试|静态检查|lint/i,
    defaultCommands: ['npm --prefix proxy-rs run typecheck', 'npm --prefix proxy-rs run test:unit'],
    acceptance: [
      '报告实际执行的每条命令、原始退出码与通过/失败用例数',
      '如有失败项，给出精确文件行号与失败原因，不隐瞒跳过项',
      '明确区分夹具测试结果与真实环境未覆盖项'
    ],
    boundaries: [
      '仅在当前工作区执行只读校验或指定测试，不改无关业务源码',
      '不触碰运行中的配置、账号库、密钥，不部署、不重启应用、不 push'
    ]
  },
  {
    id: 'scoped_implementation',
    title: '明确范围功能改造与补测任务单',
    pattern: /改造|新增|实现|修复|补测|重构|导出|开关|页面|接口/i,
    defaultCommands: ['npm --prefix proxy-rs run typecheck', 'npx --prefix proxy-rs vitest run'],
    acceptance: [
      '先写针对性复现/失败用例，再验证修复及原有正常分支无回归',
      '列出改动文件范围、关键行号、验证命令与原始退出码',
      '验证通过后按要求完成本地 commit（不在主分支、不 push）'
    ],
    boundaries: [
      '仅修改本次任务涉及的源码与对应测试，不顺手重构无关代码',
      '不修改运行中配置/账号库/密钥/全局规则，不部署不重启'
    ]
  },
  {
    id: 'impact_analysis',
    title: '跨模块影响分析与只读排查任务单',
    pattern: /影响|调用链|上下游|波及|梳理|解释|读码|排查/i,
    defaultCommands: ['graphify-ready affected <目标符号> --depth 2'],
    acceptance: [
      '给出涉及模块、调用链上下游、关键符号与精确文件行号',
      '明确标出已核实证据与仍需进一步确认的缺口'
    ],
    boundaries: [
      '纯只读分析，不修改源码、不执行写操作或外部请求',
      '不读取用户家目录完整会话、隐藏推理、密钥或账号凭据'
    ]
  },
  {
    id: 'deep_review',
    title: '深度评审与风险核查任务单',
    pattern: /评审|审查|review|diff|并发|事务|权限|契约/i,
    defaultCommands: ['git diff --stat', 'npm --prefix proxy-rs run typecheck'],
    acceptance: [
      '按严重度列出真实缺陷（文件行号、触发路径、复现条件与最小修复建议）',
      '核对兼容迁移、边界条件、并发/幂等与权限回归风险'
    ],
    boundaries: [
      '独立只读评审，不直接覆盖作者代码、不自动改全局规则',
      '不凭猜测断言未读到的文件或上游字段'
    ]
  },
  {
    id: 'desktop_gui',
    title: '桌面界面核对与后台操作任务单',
    pattern: /桌面|窗口|截图|点击|界面|飞书|Proxy RS 窗口|浏览器/i,
    defaultCommands: ['orca computer --help'],
    acceptance: [
      '写清目标应用名与 Bundle ID、操作步骤与回报的界面状态',
      '高风险操作（发送/提交/删除/改权限）必须先拿到明确授权'
    ],
    boundaries: [
      '仅对 CLI/接口无法完成的步骤使用桌面操作，不抢占前台焦点',
      '禁止 osascript、System Events、cliclick 与前台 open -a'
    ]
  }
]

/** 仅允许从脱敏文本中提取安全、只读/本地测试类命令，绝不带密钥、凭据或高危写命令 */
const SAFE_COMMAND_PATTERN =
  /\b(?:npm(?:\s+--prefix\s+[\w./-]+)?\s+run\s+(?:typecheck|lint|test(?::[\w-]+)?|build)|npx(?:\s+--prefix\s+[\w./-]+)?\s+vitest\s+run(?:\s+[\w./-]+)?|pnpm(?:\s+--dir\s+[\w./-]+)?\s+(?:test|typecheck|lint|build)|cargo\s+(?:test|check|clippy)(?:\s+--[\w-]+)*|pytest(?:\s+[\w./-]+)?|git\s+(?:status|diff(?:\s+--stat)?))\b/g

function extractSafeCommands(texts: string[], fallback: string[]): string[] {
  const found = new Set<string>()
  for (const raw of texts) {
    const clean = sanitizeText(raw)
    const matches = clean.match(SAFE_COMMAND_PATTERN) ?? []
    for (const cmd of matches) {
      if (!/token|secret|password|key|cookie|rm\s+-rf|push/i.test(cmd)) {
        found.add(cmd.trim())
      }
    }
  }
  return found.size > 0 ? [...found].slice(0, 4) : fallback
}

function outcomeTextOf(msg: ReviewMessage, learned?: IntentLearningCase): string {
  if (learned && learned.deliveryOutcome !== 'unknown') return learned.deliveryOutcome
  if (msg.taskOutcome) return msg.taskOutcome
  return msg.intendedAction
}

/**
 * 为重复出现的真实业务任务生成可复用的简短任务单建议。
 * 隔离探针、维护与未知来源样本，不混入未归属任务。
 */
export function buildHandoverTemplates(
  messages: ReviewMessage[],
  cases: IntentLearningCase[] = []
): IntentHandoverTemplate[] {
  const business = messages.filter((item) => item.sampleSource === 'business')
  if (business.length < MIN_OCCURRENCES) return []

  const casesByEventId = new Map<string, IntentLearningCase>()
  for (const item of cases) {
    if (item.eventId && item.sampleSource === 'business') {
      casesByEventId.set(item.eventId, item)
    }
  }

  const buckets = new Map<string, { spec: CategorySpec; items: ReviewMessage[] }>()
  for (const msg of business) {
    const text = `${msg.event.prompt}\n${msg.titles.join(' ')}`
    const spec = TASK_CATEGORIES.find((cat) => cat.pattern.test(text))
    if (!spec) continue
    const bucket = buckets.get(spec.id) ?? { spec, items: [] }
    bucket.items.push(msg)
    buckets.set(spec.id, bucket)
  }

  const templates: IntentHandoverTemplate[] = []
  for (const { spec, items } of buckets.values()) {
    if (items.length < MIN_OCCURRENCES) continue
    const reworkCount = items.filter((msg) => {
      const learned = casesByEventId.get(msg.event.id)
      return (
        learned?.deliveryOutcome === 'rework_quality' ||
        msg.intendedAction === 'follow_up' ||
        msg.attempts > 1 ||
        msg.signal === 'retry' ||
        msg.signal === 'stopped'
      )
    }).length

    const commands = extractSafeCommands(
      items.map((msg) => `${msg.event.prompt} ${msg.titles.join(' ')}`),
      spec.defaultCommands
    )
    const evidenceSources: IntentHandoverEvidenceSource[] = items
      .slice(-MAX_EVIDENCE_PER_TEMPLATE)
      .map((msg) => ({
        eventId: msg.event.id,
        ...(msg.taskId ? { taskId: msg.taskId } : {}),
        summary: sanitizeText(msg.event.prompt, 90),
        outcome: outcomeTextOf(msg, casesByEventId.get(msg.event.id))
      }))

    const markdown = [
      `#### ${spec.title}`,
      `- 建议命令：${commands.map((cmd) => `\`${cmd}\``).join('；')}`,
      `- 验收标准：${spec.acceptance.join('；')}`,
      `- 边界约束：${spec.boundaries.join('；')}`,
      `- 脱敏证据来源：${evidenceSources
        .map((src) => `${src.eventId}${src.taskId ? `/${src.taskId}` : ''}（${src.outcome}）`)
        .join('，')}`
    ].join('\n')

    templates.push({
      id: `handover:${spec.id}`,
      title: spec.title,
      category: spec.id,
      occurrences: items.length,
      reworkCount,
      commands,
      acceptance: spec.acceptance,
      boundaries: spec.boundaries,
      evidenceSources,
      markdown
    })
  }

  return templates
    .sort((a, b) => b.reworkCount - a.reworkCount || b.occurrences - a.occurrences)
    .slice(0, MAX_TEMPLATES)
}
