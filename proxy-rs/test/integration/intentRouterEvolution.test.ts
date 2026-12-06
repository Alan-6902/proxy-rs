import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_INTENTS,
  INTENT_ROUTER_CHANNEL,
  INTENT_ROUTER_HOME_SEGMENTS,
  type IntentPolicy,
  type IntentRouteEvent
} from '../../src/shared/intentRouter'
import {
  buildDispatchEvidence,
  reconcileOrcaTasks,
  reviewMessages
} from '../../src/main/intentRouter/dispatchReview'
import { INTENT_EVENTS_FILE } from '../../src/main/intentRouter/events'
import { INTENT_EVOLVE_FILE } from '../../src/main/intentRouter/evolve'
import type { OrcaClient, OrcaTask } from '../../src/main/intentRouter/orca'
import {
  createModelRouteJudge,
  parseJudgeReply,
  type RouteJudge
} from '../../src/main/intentRouter/proposalEval'
import { policyVersionOf, sanitizeText } from '../../src/main/intentRouter/sanitize'
import { IntentRouterService } from '../../src/main/intentRouter/service'
import { intentRouterEn, intentRouterZh } from '../../src/renderer/src/i18n/locales/intentRouter'

const runExec = promisify(execFile)
const HOOK = resolve(import.meta.dirname, '../../resources/intent-router/intent-hook.py')

class StubOrca implements OrcaClient {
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
    return {
      taskId: `task_evolve_${this.started.length}`,
      dispatchId: `ctx_evolve_${this.started.length}`
    }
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

async function runPostHook(
  home: string,
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
  host = 'claude'
): Promise<void> {
  const child = execFile('python3', [HOOK, 'post', host], {
    env: { PATH: process.env.PATH ?? '', HOME: home, ...env }
  })
  child.stdin?.end(JSON.stringify(payload))
  await new Promise((done) => child.on('close', done))
}

describe('派发自进化完整闭环与边界验收', () => {
  let home: string
  let orca: StubOrca
  let service: IntentRouterService
  let now: number
  let port: number

  const createService = async (judge?: RouteJudge | null): Promise<IntentRouterService> => {
    const kiroConfig = join(home, 'config.json')
    writeFileSync(kiroConfig, JSON.stringify({ apiKey: 'k', port: 1 }))
    const svc = new IntentRouterService({
      configDir: join(home, 'userData'),
      homeDir: join(home, ...INTENT_ROUTER_HOME_SEGMENTS),
      kiroConfigPath: () => kiroConfig,
      magpieGatewayPath: join(home, 'gateway.json'),
      hookSource: HOOK,
      orca,
      routeJudge: judge,
      now: () => now
    })
    await svc.start()
    await svc.save({ classifyEnabled: false, port })
    return svc
  }

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'intent-evo-full-'))
    orca = new StubOrca()
    now = Date.UTC(2026, 11, 6, 10, 0, 0)
    port = await freePort()
    service = await createService(null)
  })

  afterEach(async () => {
    await service.stop()
  })

  describe('1. 可追溯决策、结构化回执、幂等/乱序、续发与未关联隔离', () => {
    it('无终端结构化主会话经 PostToolUse 捕获 worker-start 回执，Orca creator/pane 为 null 仍可靠关联并幂等', async () => {
      const routed = await service.route({
        prompt: '改造账户模块的导出流程，补齐单元测试并跑通检查',
        host: 'claude',
        inOrca: true,
        session: 'sess-structured-1',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      expect(routed.eventId).toBeTruthy()
      expect(routed.policyVersion).toBe(policyVersionOf(service.snapshot().config.intents))

      const postEvent = {
        session_id: 'sess-structured-1',
        cwd: '/Users/ma/cache/AI/kiro-rs',
        tool_name: 'Bash',
        tool_input: {
          command:
            'orca orchestration worker-start --environment local --worktree current --agent antigravity --model gemini-4-neon-xhigh --task-title "改造账户导出流程" --spec-file /tmp/s.md --json'
        },
        tool_response: {
          stdout:
            '{"ok":true,"result":{"taskId":"task_struct_1","dispatchId":"ctx_struct_1","delivery":"started_fresh"}}'
        }
      }
      // 同一回执连续重放两次：验证幂等
      await runPostHook(home, postEvent)
      await runPostHook(home, postEvent)

      now += 60_000
      // Orca 上该任务成功，但 creator 与 creatorPane 均为缺失/null
      orca.tasks = [
        {
          taskId: 'task_struct_1',
          title: '改造账户导出流程',
          status: 'completed',
          createdAt: now - 30_000,
          completedAt: now,
          report: '已完成导出改造\n\n单元测试全部通过'
        }
      ]
      await service.syncOrca()
      await service.syncOrca()

      const recent = service.snapshot().recent[0]
      expect(recent.feedback).toEqual(['dispatched', 'dispatchResult'])
      expect(recent.dispatchStatus).toBe('succeeded')

      const evolve = service.evolve()
      expect(evolve.unlinked).toHaveLength(0)
      const sample = evolve.overview.reviewSamples.find((item) => item.eventId === routed.eventId)
      expect(sample).toMatchObject({
        intendedAction: 'dispatch',
        actuallyDispatched: true,
        taskOutcome: 'succeeded',
        attribution: 'resolved',
        matchedBy: 'session_receipt',
        taskIds: ['task_struct_1'],
        dispatchIds: ['ctx_struct_1'],
        deliveryOutcome: 'unknown'
      })
      // 成功退出不能直接当成一次通过，必须单列为「已退出待验收」
      expect(evolve.overview.delivery.succeededExitPendingReview).toBe(1)
      expect(evolve.overview.delivery.acceptedFirstPass).toBe(0)
    })

    it('时间邻近的不同会话严格隔离，且无可靠关联键的 Orca 任务单列为可观测未归属（不计 self 也不算失败）', async () => {
      const a = await service.route({
        prompt: '给导出工具补齐 JSON 校验和单元测试',
        host: 'claude',
        inOrca: true,
        session: 'sess-alpha',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      now += 1_000
      const b = await service.route({
        prompt: '排查为什么导出页面翻页偶尔空白',
        host: 'claude',
        inOrca: true,
        session: 'sess-beta',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })

      // 尽管 sess-beta 时间更近，sess-alpha 的回执只绑定 sess-alpha
      await runPostHook(home, {
        session_id: 'sess-alpha',
        tool_name: 'Bash',
        tool_input: {
          command:
            'orca orchestration worker-start --agent antigravity --task-title "补 JSON 校验" --spec-file /tmp/a.md --json'
        },
        tool_response: {
          stdout: '{"ok":true,"result":{"taskId":"task_alpha","dispatchId":"ctx_alpha"}}'
        }
      })

      now += 5_000
      // 另有一条 Orca 任务无 tag、无 creator、无回执：必须单列未关联，绝不按最近时间猜给 sess-beta
      orca.tasks = [
        {
          taskId: 'task_alpha',
          title: '补 JSON 校验',
          status: 'completed',
          createdAt: now - 3_000,
          completedAt: now
        },
        {
          taskId: 'task_orphan_no_creator',
          title: '排查为什么导出页面翻页偶尔空白',
          status: 'failed',
          createdAt: now - 2_000,
          completedAt: now
        }
      ]
      await service.syncOrca()

      const evolve = service.evolve()
      const sampleA = evolve.overview.reviewSamples.find((item) => item.eventId === a.eventId)
      const sampleB = evolve.overview.reviewSamples.find((item) => item.eventId === b.eventId)
      expect(sampleA).toMatchObject({
        intendedAction: 'dispatch',
        actuallyDispatched: true,
        taskOutcome: 'succeeded',
        taskIds: ['task_alpha']
      })
      // sess-beta 无证据：保持 unknown，既不计为 self，也不把孤儿失败任务算到它头上
      expect(sampleB).toMatchObject({
        intendedAction: 'unknown',
        actuallyDispatched: null,
        taskOutcome: null,
        taskIds: []
      })
      expect(evolve.unlinked).toHaveLength(1)
      expect(evolve.unlinked[0]).toMatchObject({
        taskId: 'task_orphan_no_creator',
        attribution: 'observable_unattributed',
        gapReason: 'missing_creator_and_receipt',
        status: 'failed'
      })
    })

    it('乱序恢复：Orca 先观测到无 creator 的任务入未关联，随后受信任回执到达自动认领结果', async () => {
      const routed = await service.route({
        prompt: '给路由服务加上并发限流与单元测试',
        host: 'claude',
        inOrca: true,
        session: 'sess-ooo',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      now += 10_000
      orca.tasks = [
        {
          taskId: 'task_ooo_1',
          dispatchId: 'ctx_ooo_1',
          title: '并发限流与单测',
          status: 'completed',
          createdAt: now - 5_000,
          completedAt: now
        }
      ]
      await service.syncOrca()
      expect(service.evolve().unlinked).toHaveLength(1)
      expect(service.evolve().unlinked[0].gapReason).toBe('missing_creator_and_receipt')

      // 晚到的受信任回执到达：自动认领结果并清空未关联
      await runPostHook(home, {
        session_id: 'sess-ooo',
        tool_name: 'Bash',
        tool_input: {
          command:
            'orca orchestration worker-start --agent antigravity --task-title "并发限流与单测" --spec-file /tmp/o.md --json'
        },
        tool_response: {
          stdout: '{"ok":true,"result":{"taskId":"task_ooo_1","dispatchId":"ctx_ooo_1"}}'
        }
      })

      const after = service.evolve()
      expect(after.unlinked).toHaveLength(0)
      const sample = after.overview.reviewSamples.find((item) => item.eventId === routed.eventId)
      expect(sample).toMatchObject({
        intendedAction: 'dispatch',
        actuallyDispatched: true,
        taskOutcome: 'succeeded',
        attribution: 'resolved'
      })
    })

    it('续发原 worker（send --to dispatch:ctx_...）与明确自己做（decision self）以及启动失败正确区分四态', async () => {
      const m1 = await service.route({
        prompt: '把刚才 worker 改完的按钮文案再微调一下并补测',
        host: 'claude',
        inOrca: true,
        session: 'sess-four',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      await runPostHook(home, {
        session_id: 'sess-four',
        tool_name: 'Bash',
        tool_input: {
          command:
            'orca orchestration send --to dispatch:ctx_prev_99 --subject "微调按钮文案并补测" --body-file /tmp/rework.md --json'
        },
        tool_response: {
          stdout:
            '{"ok":true,"result":{"delivery":"reopened","dispatchId":"ctx_followup_100","taskId":"task_followup_100"}}'
        }
      })

      now += 2_000
      const m2 = await service.route({
        prompt: '这里只需改 2 行日志文案，范围很小',
        host: 'claude',
        inOrca: true,
        session: 'sess-four',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      await runExec(
        'python3',
        [
          HOOK,
          'decision',
          'self',
          '--id',
          m2.eventId!,
          '--policy',
          'tidy',
          '--reason',
          '2行小改动直接自做'
        ],
        { env: { PATH: process.env.PATH ?? '', HOME: home } }
      )

      now += 2_000
      const m3 = await service.route({
        prompt: '重构整个配置导入模块并迁移调用方',
        host: 'claude',
        inOrca: true,
        session: 'sess-four',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      await runPostHook(home, {
        session_id: 'sess-four',
        tool_name: 'Bash',
        tool_input: {
          command:
            'orca orchestration worker-start --agent antigravity --task-title "重构配置导入" --spec-file /tmp/f.md --json'
        },
        tool_response: {
          stdout:
            '{"ok":false,"error":{"code":"runtime_unavailable","message":"start-unconfirmed"}}'
        }
      })

      now += 2_000
      const m4 = await service.route({
        prompt: '先看看这段逻辑是怎么写的',
        host: 'claude',
        inOrca: true,
        session: 'sess-four',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })

      const samples = service.evolve().overview.reviewSamples
      expect(samples.find((item) => item.eventId === m1.eventId)).toMatchObject({
        intendedAction: 'follow_up',
        actuallyDispatched: true,
        followUpOf: 'ctx_prev_99',
        dispatchIds: ['ctx_followup_100'],
        taskIds: ['task_followup_100']
      })
      expect(samples.find((item) => item.eventId === m2.eventId)).toMatchObject({
        intendedAction: 'self',
        actuallyDispatched: false,
        policyId: 'tidy',
        attribution: 'resolved'
      })
      expect(samples.find((item) => item.eventId === m3.eventId)).toMatchObject({
        intendedAction: 'dispatch',
        actuallyDispatched: false,
        taskOutcome: 'launch_failed',
        deliveryOutcome: 'env_failure'
      })
      expect(samples.find((item) => item.eventId === m4.eventId)).toMatchObject({
        intendedAction: 'unknown',
        actuallyDispatched: null,
        attribution: 'unobserved'
      })
      // 启动/环境故障计入 delivery.envFailure，绝不扣成路由偏好错误
      expect(service.evolve().overview.delivery.envFailure).toBe(1)
      expect(service.evolve().overview.routing.corrected).toBe(0)
    })

    it('旧终端正常路径兼容，且同终端短时间多原生会话重叠时拒绝猜测归入未关联', () => {
      const baseAt = now
      const makeRoute = (
        id: string,
        at: number,
        session: string,
        terminal: string
      ): IntentRouteEvent => ({
        type: 'route' as const,
        id,
        at,
        host: 'claude' as const,
        session,
        sessionReliable: true,
        inOrca: true,
        terminal,
        sampleSource: 'business' as const,
        prompt: `任务 ${id}`,
        skip: 'recordOnly' as const,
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
        modelLabel: null
      })

      const res = reconcileOrcaTasks({
        routes: [
          makeRoute('ok1', baseAt, 's-ok', 'term_single'),
          makeRoute('amb1', baseAt, 's-1', 'term_shared'),
          makeRoute('amb2', baseAt + 5_000, 's-2', 'term_shared')
        ],
        tasks: [
          {
            taskId: 't_ok',
            title: '单会话终端任务',
            status: 'completed',
            creator: 'term_single',
            createdAt: baseAt + 2_000
          },
          {
            taskId: 't_amb',
            title: '多会话歧义任务',
            status: 'completed',
            creator: 'term_shared',
            createdAt: baseAt + 6_000
          }
        ],
        eventIdByOrcaRef: () => undefined,
        now: baseAt + 10_000
      })

      expect(res.linked.get('ok1')?.[0]).toMatchObject({
        matchedBy: 'terminal',
        task: { taskId: 't_ok' }
      })
      expect(res.linked.has('amb1')).toBe(false)
      expect(res.linked.has('amb2')).toBe(false)
      expect(res.unlinked).toHaveLength(1)
      expect(res.unlinked[0]).toMatchObject({
        taskId: 't_amb',
        gapReason: 'ambiguous_terminal_session'
      })
    })
  })

  describe('2. 样本隔离、轻量标例入口与脱敏保护', () => {
    it('隔离探针、规则维护与未知来源，保留供核对但不混入真实业务证据；全面脱敏密钥、账户与隐藏推理', async () => {
      // 探针样本
      await service.route({
        prompt: 'dispatch-e2e 探针验证：检查派发链路',
        host: 'claude',
        inOrca: true,
        session: 's-probe',
        cwd: '/Users/ma/Downloads/test-project/dispatch-e2e'
      })
      // 规则维护样本
      await service.route({
        prompt: '更新 @AI/rules 里的 auto-subagents.md 规则条款',
        host: 'claude',
        inOrca: true,
        session: 's-maint',
        cwd: '/Users/ma/cache/sparrow-doc/@AI/rules'
      })
      // 未知来源样本（无 cwd）
      await service.route({
        prompt: '无工作区上下文的历史风格消息',
        host: 'claude',
        inOrca: true,
        session: 's-unk'
      })
      // 真实业务样本（故意掺杂密钥、邮箱、用户名路径、隐藏推理）
      const biz = await service.route({
        prompt:
          '<thinking>隐藏的内部推理不能落盘</thinking> 给 /Users/alice/repo 的导出模块补测，注意别泄露 sk-ant-secret1234567890 和 alice@corp.example',
        host: 'claude',
        inOrca: true,
        session: 's-biz',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })

      // 通过 hook CLI `correct` 录入轻量纠正案例
      await runExec(
        'python3',
        [
          HOOK,
          'correct',
          biz.eventId!,
          'dispatch',
          '--delivery',
          'rework_quality',
          '--context',
          'plan_agreed,cross_module_work',
          '--context-note',
          '方案已定 Bearer tok_very_secret_token_999',
          '--agent',
          'antigravity',
          '--counter-prompt',
          '只是讨论方案先别派',
          '--counter-action',
          'self',
          '--note',
          '验收标准明确'
        ],
        { env: { PATH: process.env.PATH ?? '', HOME: home } }
      )

      const evolve = service.evolve()
      expect(evolve.overview.samples).toEqual({
        total: 4,
        business: 1,
        probe: 1,
        maintenance: 1,
        unknown: 1
      })
      expect(evolve.cases).toHaveLength(1)
      expect(evolve.cases[0]).toMatchObject({
        eventId: biz.eventId,
        sampleSource: 'business',
        expectedAction: 'dispatch',
        expectedAgent: 'antigravity',
        deliveryOutcome: 'rework_quality',
        preContext: ['plan_agreed', 'cross_module_work']
      })
      expect(evolve.cases[0].counterExample).toMatchObject({
        promptSummary: '只是讨论方案先别派',
        expectedAction: 'self'
      })

      // 校验脱敏：落盘 JSONL、evolve.json、复盘 spec 全部不含原始密钥、邮箱、本机用户名或隐藏推理
      await service.startEvolveWorker({
        agent: 'codex',
        model: '',
        effort: '',
        worktree: '/tmp/worktree-a'
      })
      const spec = readFileSync(orca.started[0].specFile, 'utf8')
      const eventsDisk = readFileSync(join(home, 'userData', INTENT_EVENTS_FILE), 'utf8')
      const evolveDisk = readFileSync(join(home, 'userData', INTENT_EVOLVE_FILE), 'utf8')
      for (const blob of [spec, eventsDisk, evolveDisk]) {
        expect(blob).not.toContain('隐藏的内部推理不能落盘')
        expect(blob).not.toContain('sk-ant-secret1234567890')
        expect(blob).not.toContain('alice@corp.example')
        expect(blob).not.toContain('tok_very_secret_token_999')
        expect(blob).not.toContain('/Users/alice/')
      }
      // 探针、维护与未知来源未混入真实业务复盘证据
      expect(spec).not.toContain('dispatch-e2e 探针验证')
      expect(spec).not.toContain('无工作区上下文的历史风格消息')
      expect(spec).toContain('导出模块补测')
      expect(sanitizeText('api_key=abc123456789 user@a.com')).not.toContain('abc123456789')
    })

    it('无证据 recordOnly 消息在复盘证据中保持 unknown，绝不伪造为 self', () => {
      const messages = reviewMessages(
        [
          {
            type: 'route',
            id: 'ev1',
            at: now,
            host: 'claude',
            session: 'sess-u',
            inOrca: true,
            sampleSource: 'business',
            prompt: '排查为什么某个接口超时',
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
            modelLabel: null
          }
        ],
        () => []
      )
      const evidence = buildDispatchEvidence(messages, () => undefined, 10)
      expect(evidence[0].messages[0].action).toBe('unknown')
      expect(evidence[0].messages[0].actuallyDispatched).toBeNull()
    })
  })

  describe('3. 候选规则按行增量验证、留出集保护、反例防退化、版本冲突与不锁死手工配置', () => {
    const seedBusinessCases = (svc: IntentRouterService): void => {
      // 4 条真实业务案例（含 2 条留出集、2 条不该派 self 反例）+ 1 条环境故障（应被过滤不扣派发偏好）+ 1 条换需求（应被过滤）
      svc.saveLearningCase({
        sampleSource: 'business',
        promptSummary: '方案已定：给订单服务新增分页导出与完整单测',
        preContext: ['plan_agreed', 'cross_module_work'],
        actualAction: 'self',
        expectedAction: 'dispatch',
        expectedAgent: 'antigravity',
        deliveryOutcome: 'unknown',
        split: 'train'
      })
      svc.saveLearningCase({
        sampleSource: 'business',
        promptSummary: '只是讨论一下要不要拆分数据库表结构，先别动手',
        preContext: ['discussing_only'],
        actualAction: 'dispatch',
        expectedAction: 'self',
        deliveryOutcome: 'unknown',
        split: 'train'
      })
      svc.saveLearningCase({
        sampleSource: 'business',
        promptSummary: '方案已定：重构报表面板导出组件并补齐测试',
        preContext: ['plan_agreed', 'cross_module_work'],
        actualAction: 'self',
        expectedAction: 'dispatch',
        expectedAgent: 'antigravity',
        deliveryOutcome: 'unknown',
        split: 'holdout',
        counterExample: {
          promptSummary: '只把按钮颜色从蓝色改成灰色',
          preContext: ['small_local_edit'],
          expectedAction: 'self'
        }
      })
      svc.saveLearningCase({
        sampleSource: 'business',
        promptSummary: '先讨论下告警阈值怎么设比较合理',
        preContext: ['discussing_only'],
        actualAction: 'self',
        expectedAction: 'self',
        deliveryOutcome: 'unknown',
        split: 'holdout'
      })
      // 噪声案例：环境故障与换需求都不应被当作路由偏好验证样本
      svc.saveLearningCase({
        sampleSource: 'business',
        promptSummary: '模型启动失败导致的失败任务',
        preContext: ['plan_agreed'],
        actualAction: 'dispatch',
        expectedAction: 'self',
        deliveryOutcome: 'env_failure'
      })
      svc.saveLearningCase({
        sampleSource: 'business',
        promptSummary: '用户后来临时改了字段需求',
        preContext: ['plan_agreed'],
        actualAction: 'dispatch',
        expectedAction: 'self',
        deliveryOutcome: 'scope_change'
      })
    }

    it('无可用裁判时如实标为 unevaluated，忽略提案作者自报放行，且用户手工改表与回滚不受锁死', async () => {
      const original = service.snapshot().config.intents
      const proposed: IntentPolicy[] = original.map((item) =>
        item.id === 'implement' ? { ...item, note: '方案已定且跨模块直接派发' } : item
      )
      // 模拟提案作者在 JSON 中伪造自报结果
      const { proposal } = await service.submitProposal({
        tag: null,
        summary: '尝试未经独立验证就放行',
        intents: proposed,
        ...({ evaluation: { status: 'passed' }, approved: true } as Record<string, unknown>)
      })
      expect(proposal.status).toBe('candidate')
      expect(proposal.evaluation?.status).toBe('unevaluated')
      expect(proposal.evaluation?.blockedReasons).toContain('no_judge_model')
      expect(
        service.snapshot().config.intents.find((item) => item.id === 'implement')?.note
      ).not.toBe('方案已定且跨模块直接派发')

      // 用户手工配置与回滚完全不被案例少或无裁判锁死
      const manual = original.map((item) =>
        item.id === 'tidy' ? { ...item, note: '手工直接改写不受锁死' } : item
      )
      const saved = await service.save({ intents: manual })
      expect(saved.config.intents.find((item) => item.id === 'tidy')?.note).toBe(
        '手工直接改写不受锁死'
      )
    })

    it('独立裁判在留出集与不该派反例上验证：破坏反例则拦截保留；全部通过则生效入台账且不派真实 worker', async () => {
      await service.stop()
      // 假裁判：规则 note 含「激进全派」时把所有案例全判 dispatch（破坏反例）；含「方案已定即派」时只对 plan_agreed 判 dispatch、其余守住 self
      const judge: RouteJudge = {
        label: 'TestOfflineJudge',
        async judge(intents, sample) {
          const impl = intents.find((item) => item.id === 'implement')
          const note = impl?.note ?? ''
          if (note.includes('激进全派')) {
            return {
              action: 'dispatch',
              policyId: 'implement',
              agent: 'antigravity',
              reason: '激进全派'
            }
          }
          if (note.includes('方案已定即派') && sample.preContext.includes('plan_agreed')) {
            return {
              action: 'dispatch',
              policyId: 'implement',
              agent: 'antigravity',
              reason: '方案已定满足派发'
            }
          }
          return { action: 'self', policyId: null, agent: null, reason: '默认保守自做' }
        }
      }
      service = await createService(judge)
      seedBusinessCases(service)

      // 1. 激进提案：在反例上把 self 错判为 dispatch -> 拦截保留并标出反例破防
      const baseIntents = service.snapshot().config.intents
      const aggressive = baseIntents.map((item) =>
        item.id === 'implement' ? { ...item, note: '激进全派：所有任务都派' } : item
      )
      const blocked = await service.submitProposal({
        tag: null,
        summary: '激进全派提案',
        intents: aggressive
      })
      expect(blocked.proposal.status).toBe('candidate')
      expect(blocked.proposal.evaluation?.status).toBe('blocked')
      expect(blocked.proposal.evaluation?.blockedReasons).toContain('counter_example_regression')
      expect(blocked.proposal.evaluation?.counterExampleViolations).toBeGreaterThan(0)
      expect(orca.started).toHaveLength(0)

      // 2. 合理提案：在训练集与留出集上均有新增纠正，且不该派反例全部保住 -> 通过并生效，写入台账
      const baseVersion = policyVersionOf(baseIntents)
      const good = baseIntents.map((item) =>
        item.id === 'implement' ? { ...item, note: '方案已定即派；仅在讨论或局部小改自己做' } : item
      )
      const passed = await service.submitProposal({
        tag: null,
        summary: '明确方案已定派发且守住讨论/小改反例',
        basePolicyVersion: baseVersion,
        intents: good
      })
      expect(passed.proposal.status).toBe('applied')
      expect(passed.proposal.evaluation?.status).toBe('passed')
      expect(passed.proposal.evaluation?.holdoutImproved).toBeGreaterThan(0)
      expect(passed.proposal.evaluation?.holdoutRegressed).toBe(0)
      expect(passed.proposal.evaluation?.counterExampleViolations).toBe(0)
      // 验证环境故障和换需求两条噪声没有被纳入验证集（4 条业务 + 1 条相邻反例 = 5 条）
      expect(passed.proposal.evaluation?.totalCases).toBe(5)
      expect(
        service.snapshot().config.intents.find((item) => item.id === 'implement')?.note
      ).toContain('方案已定即派')
      // 全程离线路由评估，未派任何 worker，classifyEnabled 保持 false
      expect(orca.started).toHaveLength(0)
      expect(service.snapshot().config.classifyEnabled).toBe(false)
    })

    it('按行版本冲突检测：用户手工改了同一行时提案保留冲突原因不覆盖；改了不同行时按行安全合并', async () => {
      await service.stop()
      const judge: RouteJudge = {
        label: 'TestConflictJudge',
        async judge(intents, sample) {
          const impl = intents.find((item) => item.id === 'implement')
          if (impl?.note.includes('方案已定即派') && sample.preContext.includes('plan_agreed')) {
            return {
              action: 'dispatch',
              policyId: 'implement',
              agent: 'antigravity',
              reason: '派发'
            }
          }
          return { action: 'self', policyId: null, agent: null, reason: '自做' }
        }
      }
      service = await createService(judge)
      seedBusinessCases(service)

      const v1Intents = service.snapshot().config.intents
      const v1Version = policyVersionOf(v1Intents)
      const implBase = v1Intents.find((item) => item.id === 'implement')!

      // 用户手工改了 implement 同一行 -> 产生行级冲突
      await service.save({
        intents: v1Intents.map((item) =>
          item.id === 'implement' ? { ...item, note: '用户刚手工改过的条件' } : item
        )
      })
      const conflicted = await service.submitProposal({
        tag: null,
        summary: '基于旧版本改 implement',
        basePolicyVersion: v1Version,
        deltas: [
          {
            op: 'update',
            id: 'implement',
            base: implBase,
            after: { ...implBase, note: '方案已定即派' }
          }
        ]
      })
      expect(conflicted.proposal.status).toBe('candidate')
      expect(conflicted.proposal.evaluation?.blockedReasons).toContain('rule_conflict')
      expect(conflicted.proposal.evaluation?.conflictIds).toEqual(['implement'])
      expect(service.snapshot().config.intents.find((item) => item.id === 'implement')?.note).toBe(
        '用户刚手工改过的条件'
      )

      // 用户改的是另一行（tidy），提案只改 implement（无行冲突）-> 按行合并保留用户的 tidy 修改！
      const v2Intents = service.snapshot().config.intents
      const implV2 = v2Intents.find((item) => item.id === 'implement')!
      await service.save({
        intents: v2Intents.map((item) =>
          item.id === 'tidy' ? { ...item, note: '用户保留的轻量整理规则' } : item
        )
      })
      const nonConflicted = await service.submitProposal({
        tag: null,
        summary: '按行增量改 implement 不碰 tidy',
        basePolicyVersion: policyVersionOf(v2Intents),
        deltas: [
          {
            op: 'update',
            id: 'implement',
            base: implV2,
            after: { ...implV2, note: '方案已定即派' }
          }
        ]
      })
      expect(nonConflicted.proposal.status).toBe('applied')
      const finalIntents = service.snapshot().config.intents
      expect(finalIntents.find((item) => item.id === 'implement')?.note).toBe('方案已定即派')
      expect(finalIntents.find((item) => item.id === 'tidy')?.note).toBe('用户保留的轻量整理规则')
    })

    it('复盘启动时自动保留留出集案例不进入 worker spec 证据，防止过拟合', async () => {
      await service.route({
        prompt: '给导出模块增加单元测试与静态检查',
        host: 'claude',
        inOrca: true,
        session: 's-holdout-check',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      seedBusinessCases(service)
      await service.startEvolveWorker({
        agent: 'codex',
        model: '',
        effort: '',
        worktree: '/tmp/worktree-a'
      })
      const spec = readFileSync(orca.started[0].specFile, 'utf8')
      // 训练集出现在 spec 里，留出集绝不出现在 spec 里
      expect(spec).toContain('给订单服务新增分页导出与完整单测')
      expect(spec).not.toContain('重构报表面板导出组件并补齐测试')
      expect(spec).not.toContain('先讨论下告警阈值怎么设比较合理')
      const run = service.evolve().runs[0]
      expect(run.trainingCaseIds?.length).toBeGreaterThan(0)
      expect(run.holdoutCaseIds?.length).toBeGreaterThanOrEqual(2)
    })
  })

  describe('4. 可复用任务单建议、旧数据兼容与契约一致性', () => {
    it('重复真实业务任务沉淀可复用简短任务单建议（含安全命令、验收、边界与脱敏来源），不自动执行或改规则', async () => {
      const e1 = await service.route({
        prompt: '帮我跑一遍 proxy-rs 本地回归：npm --prefix proxy-rs run typecheck 和单元测试',
        host: 'claude',
        inOrca: true,
        session: 's-reg-1',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      await runPostHook(home, {
        session_id: 's-reg-1',
        tool_name: 'Bash',
        tool_input: {
          command:
            'orca orchestration worker-start --agent antigravity --task-title "本地回归检查1" --spec-file /tmp/r1.md --json'
        },
        tool_response: {
          stdout: '{"ok":true,"result":{"taskId":"task_reg_1","dispatchId":"ctx_reg_1"}}'
        }
      })
      now += 60_000
      const e2 = await service.route({
        prompt: '再次执行本地回归和静态检查 npx --prefix proxy-rs vitest run',
        host: 'claude',
        inOrca: true,
        session: 's-reg-2',
        cwd: '/Users/ma/cache/AI/kiro-rs'
      })
      service.saveLearningCase({
        eventId: e2.eventId,
        sampleSource: 'business',
        expectedAction: 'dispatch',
        deliveryOutcome: 'rework_quality',
        preContext: ['plan_agreed']
      })

      const snap = service.evolve()
      const tpl = snap.handoverTemplates.find((item) => item.category === 'local_regression')
      expect(tpl).toBeDefined()
      expect(tpl!.occurrences).toBe(2)
      expect(tpl!.reworkCount).toBeGreaterThanOrEqual(1)
      expect(tpl!.commands.join(' ')).toContain('npm --prefix proxy-rs run typecheck')
      expect(tpl!.acceptance.length).toBeGreaterThan(0)
      expect(tpl!.boundaries.length).toBeGreaterThan(0)
      expect(tpl!.evidenceSources.map((item) => item.eventId)).toEqual([e1.eventId, e2.eventId])
      expect(tpl!.markdown).toContain('验收标准')
      expect(tpl!.markdown).toContain('边界约束')
      // 只读建议，不自动派发任何任务
      expect(orca.started).toHaveLength(0)
    })

    it('旧版 JSONL 与 evolve.json 迁移兼容：保留历史记录且未知来源不直接当作真实训练证据', async () => {
      await service.stop()
      const userData = join(home, 'userData')
      mkdirSync(userData, { recursive: true })
      // 写入旧版格式（无 sampleSource、无 cases/unlinked、无 deltas/basePolicyVersion）
      writeFileSync(
        join(userData, INTENT_EVENTS_FILE),
        `${JSON.stringify({
          type: 'route',
          id: 'legacy0001',
          at: now - 60_000,
          host: 'claude',
          session: 'legacy-s',
          inOrca: true,
          terminal: 'term_old',
          prompt: '旧版本记录下来的普通开发消息',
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
          modelLabel: null
        })}\n`
      )
      writeFileSync(
        join(userData, INTENT_EVOLVE_FILE),
        JSON.stringify({ proposals: [], ledger: [], runs: [] })
      )

      service = await createService(null)
      const evolve = service.evolve()
      expect(evolve.overview.samples.total).toBe(1)
      expect(evolve.overview.samples.unknown).toBe(1)
      expect(evolve.overview.samples.business).toBe(0)
      expect(evolve.overview.reviewSamples[0]).toMatchObject({
        eventId: 'legacy0001',
        sampleSource: 'unknown',
        intendedAction: 'unknown'
      })
      // 历史 unknown 来源保留核对，不直接作为真实业务复盘证据
      await expect(
        service.startEvolveWorker({
          agent: 'codex',
          model: '',
          effort: '',
          worktree: '/tmp/worktree-a'
        })
      ).rejects.toThrow(/还没有可复盘的记录/)

      // 用户手动将其确认为真实业务后即可参与复盘
      const updated = service.updateSampleSource('legacy0001', 'business')
      expect(updated.overview.samples.business).toBe(1)
      expect(updated.overview.samples.unknown).toBe(0)
    })

    it('i18n 中英文键集与 IPC 通道声明两侧完全一致', () => {
      const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
        Object.entries(obj)
          .flatMap(([k, v]) =>
            v && typeof v === 'object' && !Array.isArray(v)
              ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
              : [`${prefix}${k}`]
          )
          .sort()
      expect(flatten(intentRouterZh)).toEqual(flatten(intentRouterEn))

      const mainIpc = readFileSync(
        resolve(import.meta.dirname, '../../src/main/intentRouter/ipc-handlers.ts'),
        'utf8'
      )
      const preload = readFileSync(
        resolve(import.meta.dirname, '../../src/preload/index.ts'),
        'utf8'
      )
      for (const key of Object.keys(INTENT_ROUTER_CHANNEL)) {
        expect(mainIpc).toContain(`INTENT_ROUTER_CHANNEL.${key}`)
        expect(preload).toContain(`INTENT_ROUTER_CHANNEL.${key}`)
      }
    })

    it('生产默认 ModelRouteJudge 经本地回环端点完成真实 HTTP 离线路由评估（不派发 worker、不开启逐条识别）', async () => {
      const server = createServer((req, res) => {
        let body = ''
        req.on('data', (chunk) => (body += chunk))
        req.on('end', () => {
          const parsed = JSON.parse(body) as {
            system?: string
            messages?: Array<{ content: string }>
          }
          const system = parsed.system ?? ''
          const user = parsed.messages?.[0]?.content ?? ''
          const wantsDispatch = system.includes('离线模型裁判触发派发') && user.includes('方案已定')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    wantsDispatch
                      ? {
                          action: 'dispatch',
                          policyId: 'implement',
                          agent: 'antigravity',
                          reason: '方案已定按策略派发'
                        }
                      : { action: 'self', policyId: null, agent: null, reason: '默认自己做' }
                  )
                }
              ]
            })
          )
        })
      })
      const baseUrl = await new Promise<string>((done) =>
        server.listen(0, '127.0.0.1', () =>
          done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
        )
      )
      try {
        await service.stop()
        // 不传 routeJudge（undefined），走生产默认 resolveRouteJudge() -> createModelRouteJudge()
        service = await createService(undefined)
        await service.save({
          classifyEnabled: false,
          models: [
            {
              id: 'local-judge',
              label: 'LocalJudge',
              protocol: 'anthropic',
              baseUrl,
              model: 'deepseek-chat',
              keySource: 'none'
            }
          ],
          activeModelId: 'local-judge'
        })
        // 写入 4 条真实业务案例（含留出集与不该派反例）
        for (const item of [
          {
            sampleSource: 'business' as const,
            promptSummary: '方案已定：补齐导出模块测试',
            preContext: ['plan_agreed' as const],
            actualAction: 'self' as const,
            expectedAction: 'dispatch' as const,
            expectedAgent: 'antigravity' as const,
            split: 'train' as const
          },
          {
            sampleSource: 'business' as const,
            promptSummary: '仅在讨论：先别动手',
            preContext: ['discussing_only' as const],
            actualAction: 'self' as const,
            expectedAction: 'self' as const,
            split: 'train' as const
          },
          {
            sampleSource: 'business' as const,
            promptSummary: '方案已定：重构配置校验并补测',
            preContext: ['plan_agreed' as const],
            actualAction: 'self' as const,
            expectedAction: 'dispatch' as const,
            expectedAgent: 'antigravity' as const,
            split: 'holdout' as const
          },
          {
            sampleSource: 'business' as const,
            promptSummary: '局部小改动：改一个错别字',
            preContext: ['small_local_edit' as const],
            actualAction: 'self' as const,
            expectedAction: 'self' as const,
            split: 'holdout' as const
          }
        ]) {
          service.saveLearningCase(item)
        }
        const nextIntents = service
          .snapshot()
          .config.intents.map((item) =>
            item.id === 'implement' ? { ...item, note: '离线模型裁判触发派发' } : item
          )
        const { proposal } = await service.submitProposal({
          tag: null,
          summary: '真实 HTTP 裁判通过验证',
          intents: nextIntents
        })
        expect(proposal.status).toBe('applied')
        expect(proposal.evaluation?.judgeLabel).toBe('LocalJudge')
        expect(proposal.evaluation?.status).toBe('passed')
        expect(proposal.evaluation?.holdoutImproved).toBe(1)
        expect(proposal.evaluation?.counterExampleViolations).toBe(0)
        expect(orca.started).toHaveLength(0)

        // agy 禁止模型不会被选作裁判
        expect(
          createModelRouteJudge({
            endpoint: {
              id: 'b',
              label: 'agy-cli',
              protocol: 'anthropic',
              baseUrl,
              model: 'agy/gemini',
              keySource: 'none'
            },
            apiKey: null,
            timeoutMs: 3000,
            maxTokens: 200
          })
        ).toBeNull()
        expect(
          parseJudgeReply('无 JSON 文本', new Set(DEFAULT_INTENTS.map((i) => i.id)))
        ).toMatchObject({
          action: 'unknown'
        })
      } finally {
        await new Promise((done) => server.close(done))
      }
    })

    it('复盘视图 IntentRouterEvolve.tsx 引用的全部静态翻译键均存在于中英文文案中', () => {
      const flatten = (obj: Record<string, unknown>, prefix = ''): Set<string> =>
        new Set(
          Object.entries(obj).flatMap(([k, v]) =>
            v && typeof v === 'object' && !Array.isArray(v)
              ? [...flatten(v as Record<string, unknown>, `${prefix}${k}.`)]
              : [`${prefix}${k}`]
          )
        )
      const zhKeys = flatten(intentRouterZh)
      const enKeys = flatten(intentRouterEn)
      const evolveTsx = readFileSync(
        resolve(
          import.meta.dirname,
          '../../src/renderer/src/components/pages/intentRouter/IntentRouterEvolve.tsx'
        ),
        'utf8'
      )
      const referenced = [...evolveTsx.matchAll(/\bs\('([a-zA-Z0-9_.]+)'/g)].map((m) => m[1])
      expect(referenced.length).toBeGreaterThan(30)
      for (const key of referenced) {
        expect(zhKeys.has(key), `中文文案缺少键 ${key}`).toBe(true)
        expect(enKeys.has(key), `英文文案缺少键 ${key}`).toBe(true)
      }
    })
  })
})
