import type {
  IntentBenchCase,
  IntentBenchModelResult,
  IntentBenchProgress,
  IntentBenchResult,
  IntentModelEndpoint,
  IntentTestCase
} from '../../shared/intentRouter'

/** 最近秩法分位数：样本少时不插值，结果一定是真实测到的某次耗时 */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)))
  return sorted[rank - 1]
}

export function summarize(
  modelId: string,
  label: string,
  cases: IntentBenchCase[]
): IntentBenchModelResult {
  const latencies = cases
    .filter((item) => !item.error && item.latencyMs !== null)
    .map((item) => item.latencyMs as number)
    .sort((a, b) => a - b)
  const correct = cases.filter((item) => item.ok).length
  const errors = cases.filter((item) => item.error).length
  return {
    modelId,
    label,
    total: cases.length,
    correct,
    errors,
    accuracy: cases.length ? correct / cases.length : 0,
    avgMs: latencies.length
      ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)
      : null,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    minMs: latencies[0] ?? null,
    maxMs: latencies.at(-1) ?? null,
    cases
  }
}

export type ClassifyOnce = (
  endpoint: IntentModelEndpoint,
  prompt: string
) => Promise<{ intent: string; latencyMs: number }>

/**
 * 每个模型内部串行（避免把同一个上游打满、拉高耗时），不同模型并行。
 * 单条失败只记进结果，不中断整轮。
 */
export async function runBenchmark(options: {
  endpoints: IntentModelEndpoint[]
  testCases: IntentTestCase[]
  repeat: number
  classify: ClassifyOnce
  onProgress?: (progress: IntentBenchProgress) => void
  now?: () => number
}): Promise<IntentBenchResult> {
  const { endpoints, testCases, repeat, classify, onProgress } = options
  const now = options.now ?? Date.now
  const startedAt = now()
  const total = endpoints.length * testCases.length * repeat
  let done = 0
  const models = await Promise.all(
    endpoints.map(async (endpoint) => {
      const cases: IntentBenchCase[] = []
      for (let round = 0; round < repeat; round += 1) {
        for (const [index, testCase] of testCases.entries()) {
          try {
            const result = await classify(endpoint, testCase.prompt)
            cases.push({
              index,
              expected: testCase.expected,
              got: result.intent,
              ok: result.intent === testCase.expected,
              latencyMs: result.latencyMs
            })
          } catch (error) {
            cases.push({
              index,
              expected: testCase.expected,
              got: null,
              ok: false,
              latencyMs: null,
              error: (error as Error).message
            })
          }
          done += 1
          onProgress?.({ done, total, modelId: endpoint.id })
        }
      }
      return summarize(endpoint.id, endpoint.label || endpoint.model, cases)
    })
  )
  return { startedAt, finishedAt: now(), repeat, models }
}
