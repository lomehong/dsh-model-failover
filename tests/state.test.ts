import { describe, expect, it } from 'vitest'
import {
  type ChainEntry,
  type EntryState,
  type FailureLike,
  PROBE_GRACE_MS,
  UNREACHABLE_TTL_MS,
  activeIndex,
  ban,
  countRequest,
  describeEntry,
  entryStatus,
  isExhausted,
  isQuotaFailure,
  isUnavailabilityFailure,
  markUnreachable,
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
  it('超长正则直接跳过（防灾难性回溯）', () => {
    const long = entry({ quotaPattern: `${'x'.repeat(200)}|quota` })
    expect(isQuotaFailure({ code: 'X', message: 'quota exceeded' }, long)).toBe(false)
  })
})

describe('被动熔断与恢复（耗尽回合）', () => {
  it('熔断后 isExhausted，到期自动恢复并记录观察时刻', () => {
    const e = entry({ resetEveryMs: 5 * HOUR })
    const st = { banCount: 0, windowCount: 0 }
    const unbanAt = ban(e, st, { code: 'QUOTA' }, T0)
    expect(unbanAt).toBe(T0 + 5 * HOUR)
    expect(isExhausted(e, st, T0 + HOUR)).toBe(true)
    expect(isExhausted(e, st, T0 + 5 * HOUR)).toBe(false)
    expect(st.bannedAt).toBeUndefined()
    expect(st.lastUnbanAt).toBe(T0 + 5 * HOUR) // 恢复被观察，供回合判定
  })
  it('Retry-After 优先于 resetEvery', () => {
    const e = entry({ resetEveryMs: 5 * HOUR })
    const st = { banCount: 0, windowCount: 0 }
    const unbanAt = ban(e, st, { code: 'QUOTA', providerRetryAfterMs: 60_000 }, T0)
    expect(unbanAt).toBe(T0 + 60_000)
  })
  it('恢复试探失败（宽限期内）→ 同一耗尽回合，退避叠加', () => {
    const e = entry({ resetEveryMs: 5 * HOUR, rebanBackoffMs: 30 * 60_000 })
    const st = { banCount: 0, windowCount: 0 }
    ban(e, st, undefined, T0)
    isExhausted(e, st, T0 + 5 * HOUR) // 到期观察：恢复试探放行
    ban(e, st, undefined, T0 + 5 * HOUR + 5_000) // 试探又超限
    expect(st.banCount).toBe(2)
    expect(st.unbanAt).toBe(T0 + 5 * HOUR + 5_000 + 5 * HOUR + 30 * 60_000)
  })
  it('恢复正常服务较久后再超限 → 全新回合，从基础周期起算', () => {
    const e = entry({ resetEveryMs: 5 * HOUR, rebanBackoffMs: 30 * 60_000 })
    const st = { banCount: 0, windowCount: 0 }
    ban(e, st, undefined, T0)
    isExhausted(e, st, T0 + 5 * HOUR)
    ban(e, st, undefined, T0 + 6 * HOUR) // 距恢复观察 1h > 宽限期
    expect(st.banCount).toBe(1)
    expect(st.unbanAt).toBe(T0 + 6 * HOUR + 5 * HOUR)
  })
  it('宽限期边界：恰好 PROBE_GRACE_MS 内仍算同一回合', () => {
    const e = entry({ resetEveryMs: 5 * HOUR, rebanBackoffMs: 30 * 60_000 })
    const st = { banCount: 0, windowCount: 0 }
    ban(e, st, undefined, T0)
    isExhausted(e, st, T0 + 5 * HOUR)
    ban(e, st, undefined, T0 + 5 * HOUR + PROBE_GRACE_MS)
    expect(st.banCount).toBe(2)
  })
  it('未到期重复熔断（全链耗尽放行路径）继续叠加退避', () => {
    const e = entry({ resetEveryMs: 5 * HOUR, rebanBackoffMs: 30 * 60_000 })
    const st = { banCount: 0, windowCount: 0 }
    ban(e, st, undefined, T0)
    ban(e, st, undefined, T0 + 60_000) // 仍在熔断中
    expect(st.banCount).toBe(2)
    expect(st.unbanAt).toBe(T0 + 60_000 + 5 * HOUR + 30 * 60_000)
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

describe('entryStatus（结构化状态，供状态 API/UI）', () => {
  it('熔断中 → banned + 剩余毫秒', () => {
    const st: EntryState = { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 90 * 60_000 }
    expect(entryStatus(entry(), st, T0 + 30 * 60_000)).toEqual({ status: 'banned', recoverInMs: 60 * 60_000 })
  })
  it('主动耗尽 → proactive + 距窗口翻转毫秒', () => {
    const st: EntryState = { banCount: 0, windowCount: 90, windowAnchor: T0, proactiveUntil: T0 + 5 * HOUR }
    expect(entryStatus(entry(), st, T0 + HOUR)).toEqual({ status: 'proactive', recoverInMs: 4 * HOUR })
  })
  it('正常 → healthy（无剩余时长）', () => {
    expect(entryStatus(entry(), { banCount: 0, windowCount: 3 }, T0)).toEqual({ status: 'healthy' })
  })
})

describe('连接不可用（短 TTL，区别于配额长熔断）', () => {
  it('不可用签名：TRANSPORT/TIMEOUT/SERVER 命中，QUOTA/RATE_LIMIT 不命中', () => {
    expect(isUnavailabilityFailure({ code: 'TRANSPORT', message: 'Connection error' })).toBe(true)
    expect(isUnavailabilityFailure({ code: 'TIMEOUT', message: 'timed out' })).toBe(true)
    expect(isUnavailabilityFailure({ code: 'SERVER', message: '500' })).toBe(true)
    expect(isUnavailabilityFailure({ code: 'QUOTA', message: 'quota' })).toBe(false)
    expect(isUnavailabilityFailure({ code: 'RATE_LIMIT', message: 'rate limited' })).toBe(false)
    expect(isUnavailabilityFailure({})).toBe(false)
  })
  it('宿主未归一化时按窄口径 message 兜底', () => {
    expect(isUnavailabilityFailure({ code: 'PI_AI_ERROR', message: 'Connection error.' })).toBe(true)
    expect(isUnavailabilityFailure({ code: 'PI_AI_ERROR', message: 'fetch failed' })).toBe(true)
    expect(isUnavailabilityFailure({ code: 'PI_AI_ERROR', message: 'your coding_plan quota limit reached' })).toBe(false)
  })
  it('标记后 isExhausted，TTL 到期自动清除；不触碰熔断/窗口字段', () => {
    const e = entry()
    const st: EntryState = { banCount: 0, windowCount: 3, windowAnchor: T0 }
    markUnreachable(st, T0)
    expect(isExhausted(e, st, T0 + 1)).toBe(true)
    expect(entryStatus(e, st, T0 + 1)).toEqual({ status: 'unreachable', recoverInMs: UNREACHABLE_TTL_MS - 1 })
    expect(isExhausted(e, st, T0 + UNREACHABLE_TTL_MS + 1)).toBe(false)
    expect(st.unavailableUntil).toBeUndefined() // 到期即清除
    expect(st.windowCount).toBe(3) // 窗口记账不受影响
    expect(st.bannedAt).toBeUndefined() // 不是熔断
  })
  it('describeEntry 对不可用条目给出秒级提示', () => {
    const e = entry({ provider: 'glm', model: 'glm-5.3' })
    const st: EntryState = { banCount: 0, windowCount: 0 }
    markUnreachable(st, T0)
    expect(describeEntry(e, st, T0 + 5_000)).toContain('连接失败')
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
