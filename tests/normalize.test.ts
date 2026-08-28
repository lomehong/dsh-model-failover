import { describe, expect, it } from 'vitest'
import { normalizeConfigInput } from '../src/index.ts'

describe('normalizeConfigInput（UI 提交规范化）', () => {
  it('空对象 → 默认全局项 + 空链', () => {
    const cfg = normalizeConfigInput({})
    expect(cfg.chain).toEqual([])
    expect(cfg.notify).toBe(true)
    expect(cfg.maxFailoverRetriesPerTurn).toBe(3)
  })

  it('数值越界收敛到合法区间', () => {
    const cfg = normalizeConfigInput({
      chain: [{ provider: 'p', model: 'm', threshold: 99, resetEveryHours: -5, windowHours: '2' }],
      notify: false,
      maxFailoverRetriesPerTurn: 999,
    })
    expect(cfg.chain[0].threshold).toBe(1)
    expect(cfg.chain[0].resetEveryHours).toBe(0.001)
    expect(cfg.chain[0].windowHours).toBe(2)
    expect(cfg.notify).toBe(false)
    expect(cfg.maxFailoverRetriesPerTurn).toBe(20)
  })

  it('缺失 provider/model 报错', () => {
    expect(() => normalizeConfigInput({ chain: [{ provider: '', model: 'm' }] })).toThrow(/provider\/model/)
    expect(() => normalizeConfigInput({ chain: [{ provider: 'p' }] })).toThrow(/provider\/model/)
  })

  it('重复链项报错', () => {
    expect(() => normalizeConfigInput({
      chain: [
        { provider: 'p', model: 'm' },
        { provider: 'p', model: 'm' },
      ],
    })).toThrow(/重复/)
  })

  it('非法 quotaPattern 保存时拒绝（而非静默永不匹配）', () => {
    expect(() => normalizeConfigInput({
      chain: [{ provider: 'p', model: 'm', quotaPattern: '[' }],
    })).toThrow(/正则非法/)
  })

  it('超长 quotaPattern 拒绝', () => {
    expect(() => normalizeConfigInput({
      chain: [{ provider: 'p', model: 'm', quotaPattern: 'a'.repeat(201) }],
    })).toThrow(/过长/)
  })

  it('合法 quotaPattern 原样保留', () => {
    const cfg = normalizeConfigInput({
      chain: [{ provider: 'p', model: 'm', quotaPattern: ' coding[_ ]?plan.*limit ' }],
    })
    expect(cfg.chain[0].quotaPattern).toBe('coding[_ ]?plan.*limit')
  })

  it('非对象报错；非数组链归一为空链', () => {
    expect(() => normalizeConfigInput(null)).toThrow()
    expect(() => normalizeConfigInput('x')).toThrow()
    expect(normalizeConfigInput({ chain: 'x' }).chain).toEqual([])
  })
})
