import { afterEach, describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dedupeChain, dshHome, toChain } from '../src/index.ts'
import { listModelsSafe, type LlmRegistryLike } from '../src/api.ts'

const HOUR = 3600_000

function rawItem(overrides: Partial<Parameters<typeof toChain>[0][number]> = {}): Parameters<typeof toChain>[0][number] {
  return {
    provider: 'p', model: 'm', windowHours: 0, maxRequests: 0, threshold: 0.9,
    resetEveryHours: 5, rebanBackoffMinutes: 30, quotaPattern: '', note: '',
    ...overrides,
  }
}

describe('dshHome 环境变量优先级', () => {
  const keys = ['DSH_MODEL_FAILOVER_HOME', 'DSH_HOME'] as const
  const saved = keys.map((k) => [k, process.env[k]] as const)
  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('DSH_MODEL_FAILOVER_HOME > DSH_HOME > ~/.dsh', () => {
    process.env.DSH_MODEL_FAILOVER_HOME = '/data/mf'
    process.env.DSH_HOME = '/data/dsh'
    expect(dshHome()).toBe('/data/mf')
    delete process.env.DSH_MODEL_FAILOVER_HOME
    expect(dshHome()).toBe('/data/dsh')
    delete process.env.DSH_HOME
    expect(dshHome()).toBe(join(homedir(), '.dsh'))
  })
})

describe('toChain 配置转换', () => {
  it('窗口与额度均 >0 才启用主动记账（毫秒换算）', () => {
    const [entry] = toChain([rawItem({ windowHours: 5, maxRequests: 100 })])
    expect(entry.windowMs).toBe(5 * HOUR)
    expect(entry.maxRequests).toBe(100)
    expect(entry.resetEveryMs).toBe(5 * HOUR)
    expect(entry.rebanBackoffMs).toBe(30 * 60_000)
  })
  it('窗口或额度任一为 0 → 不携带主动记账字段', () => {
    const [onlyWindow] = toChain([rawItem({ windowHours: 5, maxRequests: 0 })])
    expect('windowMs' in onlyWindow).toBe(false)
    expect('maxRequests' in onlyWindow).toBe(false)
    const [onlyQuota] = toChain([rawItem({ windowHours: 0, maxRequests: 100 })])
    expect('windowMs' in onlyQuota).toBe(false)
    expect('maxRequests' in onlyQuota).toBe(false)
  })
  it('空串 quotaPattern/note 不携带对应字段', () => {
    const [entry] = toChain([rawItem()])
    expect('quotaPattern' in entry).toBe(false)
    expect('note' in entry).toBe(false)
    const [full] = toChain([rawItem({ quotaPattern: 'x', note: '备注' })])
    expect(full.quotaPattern).toBe('x')
    expect(full.note).toBe('备注')
  })
})

describe('dedupeChain（YAML 手改路径的重复条目防护）', () => {
  it('重复 provider/model 保留首个并维持顺序', () => {
    const first = { provider: 'p', model: 'm', resetEveryMs: HOUR }
    const second = { provider: 'p', model: 'm', resetEveryMs: 2 * HOUR }
    const other = { provider: 'q', model: 'x' }
    expect(dedupeChain([first, second, other])).toEqual([first, other])
  })
  it('无重复时原样返回', () => {
    const a = { provider: 'p', model: 'm' }
    const b = { provider: 'p', model: 'm2' }
    expect(dedupeChain([a, b])).toEqual([a, b])
  })
})

describe('listModelsSafe（模型枚举容错，供设置页自动补全）', () => {
  it('异步解析 LlmModelInfo 形态并去重', async () => {
    const llm: LlmRegistryLike = {
      listModels: async () => ['a', { id: 'b' }, { name: 'd' }, 'a', { id: 42 }, { id: '  ' }],
    }
    expect(await listModelsSafe(llm, 'p')).toEqual(['a', 'b', 'd'])
  })
  it('provider 抛错/拒绝（无适配器）→ 空列表，异常不逃逸', async () => {
    const throwing: LlmRegistryLike = { listModels: () => { throw new Error('no adapter') } }
    const rejecting: LlmRegistryLike = { listModels: () => Promise.reject(new Error('no adapter')) }
    expect(await listModelsSafe(throwing, 'p')).toEqual([])
    expect(await listModelsSafe(rejecting, 'p')).toEqual([])
  })
  it('非数组返回 / listModels 缺席 / llm 缺席 → 空列表', async () => {
    expect(await listModelsSafe({ listModels: async () => 'x' }, 'p')).toEqual([])
    expect(await listModelsSafe({}, 'p')).toEqual([])
    expect(await listModelsSafe(undefined, 'p')).toEqual([])
  })
})
