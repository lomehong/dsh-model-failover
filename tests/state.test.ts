import { describe, expect, it } from 'vitest'
import {
  type ChainEntry,
  type FailureLike,
  activeIndex,
  ban,
  countRequest,
  describeEntry,
  isExhausted,
  isQuotaFailure,
  rollWindow,
} from '../src/state.ts'

const HOUR = 3600_000
const T0 = 1_700_000_000_000

function entry(overrides: Partial<ChainEntry> = {}): ChainEntry {
  return { provider: 'p', model: 'm', ...overrides }
}

describe('isQuotaFailure', () => {
  const e = entry()
  it('QUOTA 稳定码直接命中', () => {
    expect(isQuotaFailure({ code: 'QUOTA' }, e)).toBe(true)
  })
  it('HTTP 402 命中（余额不足）', () => {
    expect(isQuotaFailure({ code: 'HTTP_402', status: 402 }, e)).toBe(true)
  })
  it('RATE_LIMIT 不命中（交给 llm-retry 同模型重试）', () => {
    expect(isQuotaFailure({ code: 'RATE_LIMIT', status: 429 }, e)).toBe(false)
  })
  it('自定义正则命中 message', () => {
    const e2 = entry({ quotaPattern: 'coding[_ ]?plan.*limit' })
    expect(isQuotaFailure({ code: 'PI_AI_ERROR', message: '429: your coding_plan quota limit reached' }, e2)).toBe(true)
    expect(isQuotaFailure({ code: 'PI_AI_ERROR', message: 'unrelated' }, e2)).toBe(false)
  })
  it('非法正则不抛错', () => {
    const bad = entry({ quotaPattern: '[' })
    expect(isQuotaFailure({ code: 'X', message: 'anything' }, bad)).toBe(false)
  })
})

describe('被动熔断与恢复', () => {
  it('熔断后 isExhausted，到期自动恢复且清零计数', () => {
    const e = entry({ resetEveryMs: 5 * HOUR })
    const st = { banCount: 0, windowCount: 0 }
    const unbanAt = ban(e, st, { code: 'QUOTA' }, T0)
    expect(unbanAt).toBe(T0 + 5 * HOUR)
    expect(isExhausted(e, st, T0 + HOUR)).toBe(true)
    expect(isExhausted(e, st, T0 + 5 * HOUR)).toBe(false)
    expect(st.banCount).toBe(0) // 恢复即清零
    expect(st.bannedAt).toBeUndefined()
  })
  it('Retry-After 优先于 resetEvery', () => {
    const e = entry({ resetEveryMs: 5 * HOUR })
    const st = { banCount: 0, windowCount: 0 }
    const unbanAt = ban(e, st, { code: 'QUOTA', providerRetryAfterMs: 60_000 }, T0)
    expect(unbanAt).toBe(T0 + 60_000)
  })
  it('连续熔断叠加退避', () => {
    const e = entry({ resetEveryMs: 5 * HOUR, rebanBackoffMs: 30 * 60_000 })
    const st = { banCount: 0, windowCount: 0 }
    ban(e, st, undefined, T0)
    expect(st.unbanAt).toBe(T0 + 5 * HOUR)
    ban(e, st, undefined, T0 + 6 * HOUR) // 第二次（恢复后又超限）
    expect(st.unbanAt).toBe(T0 + 6 * HOUR + 5 * HOUR + 30 * 60_000)
    ban(e, st, undefined, T0 + 20 * HOUR)
    expect(st.unbanAt).toBe(T0 + 20 * HOUR + 5 * HOUR + 60 * 60_000)
  })
})

describe('activeIndex 链条选择', () => {
  const chain: ChainEntry[] = [
    entry({ provider: 'glm', model: 'glm-5.3' }),
    entry({ provider: 'minimax', model: 'mm' }),
    entry({ provider: 'deepseek-official', model: 'flash' }),
  ]
  it('全部健康 → 首选链头', () => {
    const states = new Map([['glm/glm-5.3', { banCount: 0, windowCount: 0 }], ['minimax/mm', { banCount: 0, windowCount: 0 }], ['deepseek-official/flash', { banCount: 0, windowCount: 0 }]])
    expect(activeIndex(chain, states, T0)).toBe(0)
  })
  it('链头熔断 → 第二项；再熔断 → 第三项', () => {
    const states = new Map([
      ['glm/glm-5.3', { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 5 * HOUR }],
      ['minimax/mm', { banCount: 0, windowCount: 0 }],
      ['deepseek-official/flash', { banCount: 0, windowCount: 0 }],
    ])
    expect(activeIndex(chain, states, T0 + 1)).toBe(1)
    states.set('minimax/mm', { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 5 * HOUR })
    expect(activeIndex(chain, states, T0 + 1)).toBe(2)
  })
  it('全链熔断 → null（放行原错误）', () => {
    const states = new Map(chain.map((e) => [`${e.provider}/${e.model}`, { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 5 * HOUR }]))
    expect(activeIndex(chain, states, T0 + 1)).toBe(null)
  })
  it('链头熔断到期 → 自动回到 0（回升）', () => {
    const states = new Map([
      ['glm/glm-5.3', { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 5 * HOUR }],
      ['minimax/mm', { banCount: 0, windowCount: 0 }],
      ['deepseek-official/flash', { banCount: 0, windowCount: 0 }],
    ])
    expect(activeIndex(chain, states, T0 + 5 * HOUR + 1)).toBe(0)
  })
})

describe('主动记账', () => {
  const e = entry({ windowMs: 5 * HOUR, maxRequests: 100, threshold: 0.9 })
  it('达到阈值触发主动耗尽，窗口翻转后恢复', () => {
    const st = { banCount: 0, windowCount: 0 }
    let triggered = false
    for (let i = 0; i < 89; i++) triggered = countRequest(e, st, T0 + i) || triggered
    expect(triggered).toBe(false)
    expect(st.windowCount).toBe(89)
    // 第 90 次（=floor(100*0.9)）触发
    expect(countRequest(e, st, T0 + 100)).toBe(true)
    expect(isExhausted(e, st, T0 + 2 * HOUR)).toBe(true)
    // 窗口翻转：锚点 + 5h
    expect(isExhausted(e, st, T0 + 5 * HOUR + 1)).toBe(false)
    expect(st.windowCount).toBe(0)
    expect(st.windowAnchor).toBeUndefined()
  })
  it('窗口中途不误清零', () => {
    const st = { banCount: 0, windowCount: 0 }
    countRequest(e, st, T0)
    countRequest(e, st, T0 + 4 * HOUR)
    expect(st.windowCount).toBe(2)
    expect(st.windowAnchor).toBe(T0)
  })
  it('未配置窗口的条目不记账不触发', () => {
    const plain = entry()
    const st = { banCount: 0, windowCount: 0 }
    expect(countRequest(plain, st, T0)).toBe(false)
    expect(st.windowCount).toBe(0)
  })
})

describe('rollWindow / describeEntry', () => {
  it('rollWindow 只在过期时翻转', () => {
    const e = entry({ windowMs: HOUR })
    const st = { banCount: 0, windowCount: 5, windowAnchor: T0 }
    expect(rollWindow(e, st, T0 + HOUR - 1)).toBe(false)
    expect(st.windowCount).toBe(5)
    expect(rollWindow(e, st, T0 + HOUR)).toBe(true)
    expect(st.windowCount).toBe(0)
  })
  it('describeEntry 文案包含关键信息', () => {
    const e = entry({ provider: 'glm', model: 'glm-5.3', windowMs: HOUR, maxRequests: 10 })
    const st = { banCount: 0, windowCount: 3, windowAnchor: T0 }
    expect(describeEntry(e, st, T0 + 1)).toContain('窗口已用 3/10')
    const banned = { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 5 * HOUR }
    expect(describeEntry(e, banned, T0 + 1)).toContain('熔断中')
  })
})

describe('失败快照字段容错', () => {
  it('空 failure 不崩（isQuotaFailure false）', () => {
    const f: FailureLike = {}
    expect(isQuotaFailure(f, entry())).toBe(false)
  })
})
