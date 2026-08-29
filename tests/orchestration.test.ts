/**
 * 编排层集成测试：mock 宿主 cordis 上下文（事件瀑布 / 服务发现 / webServer 路由），
 * 走 apply() 全流程验证守卫替换、熔断重试、重试上限、全链耗尽、恢复回升与通知滞回、
 * 窗口阈值主动降级、providers 异步枚举、启动对齐与切换历史。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'

vi.mock('@deepseek-ai/dsh-settings', () => ({
  installSettingsSection: vi.fn(),
  settingsNamespace: (ns: string) => ns,
}))

import { apply } from '../src/index.ts'
import { saveStates } from '../src/persist.ts'

const HOUR = 3600_000
const T0 = 1_700_000_000_000

type Listener = (payload: any, next: () => Promise<any>) => Promise<any>

interface RouteHandler {
  (req: { method?: string; headers: Record<string, string>; on: (event: string, cb: (c?: Buffer) => void) => void },
   res: { writeHead: (status: number, headers?: Record<string, string>) => void; end: (body: string) => void }): void | Promise<void>
}

function defaultModelService(initial: { provider: string; model: string }) {
  const selections: Array<{ provider: string; model: string }> = []
  let current = { ...initial }
  return {
    selections,
    svc: {
      currentSelection: () => ({ ...current }),
      saveSelection: async (sel: { provider: string; model: string }) => {
        current = { ...sel }
        selections.push({ ...sel })
      },
    },
  }
}

function makeHarness(services: Record<string, unknown> = {}) {
  const listeners: Record<string, Listener[]> = {}
  const disposers: Array<() => void> = []
  const routes: Record<string, RouteHandler> = {}
  const logs: string[] = []
  const webServer = {
    register: (route: { path: string; handler: RouteHandler }) => {
      routes[route.path] = route.handler
      return () => { delete routes[route.path] }
    },
  }
  const emit = async (event: string, payload: any, next: () => Promise<any>): Promise<any> => {
    const listener = listeners[event]?.[0]
    if (listener === undefined) throw new Error(`no listener for ${event}`)
    return listener(payload, next)
  }
  const call = async (path: string, init?: { method?: string; body?: any }): Promise<any> => {
    const handler = routes[path]
    if (handler === undefined) throw new Error(`no route: ${path}`)
    const req = {
      method: init?.method ?? 'GET',
      headers: {} as Record<string, string>,
      on: (event: string, cb: (c?: Buffer) => void) => {
        if (event === 'data' && init?.body !== undefined) cb(Buffer.from(JSON.stringify(init.body)))
        if (event === 'end') cb()
      },
    }
    let raw = ''
    await handler(req, { writeHead: () => {}, end: (body: string) => { raw = body } })
    return JSON.parse(raw)
  }
  const ctx = {
    // 模拟 cordis LoggerService：方法依赖 this——detached 调用（const info = logger.info; info(...)）
    // 必须在测试期就抛错，与真实宿主行为一致
    logger: {
      prefix: '[mf]',
      info(this: { prefix?: string }, line: string) {
        if (this === undefined || this.prefix === undefined) throw new TypeError('this is not a function')
        logs.push(`${this.prefix}${line}`)
      },
    },
    get: (name: string) => services[name],
    on: (event: string, listener: Listener) => { (listeners[event] ??= []).push(listener) },
    inject: (names: string[], fn: (scoped: any) => void) => {
      fn(names.includes('webServer')
        ? { webServer, effect: (factory: () => () => void) => { disposers.push(factory()) } }
        : { settings: { replace: async () => {} } })
    },
    effect: (factory: () => () => void) => { disposers.push(factory()) },
  }
  // 持久 agent 实例：真实宿主中同一轮的多次错误共享同一 agent 对象（重试上限按它记账）
  const persistentAgent: object = {}
  return {
    ctx,
    logs,
    routes,
    emit,
    emitError: (provider: string, failure: any, turn = 1, step = 1, agent: object = persistentAgent): Promise<any> =>
      emit('agent/request-error', { turn, step, provider, failure, agent, signal: { aborted: false } }, () => Promise.resolve('original-error')),
    emitRequest: (resolvedConfig: any): Promise<any> =>
      emit('agent/request', { turn: 1, step: 1 }, () => Promise.resolve(resolvedConfig)),
    call,
    status: async (): Promise<any> => (await call('/model-failover/api/status')).status,
  }
}

function rawEntry(provider: string, model: string, overrides: Record<string, unknown> = {}) {
  return {
    provider, model, windowHours: 0, maxRequests: 0, threshold: 0.9,
    resetEveryHours: 5, rebanBackoffMinutes: 30, quotaPattern: '', note: '',
    ...overrides,
  }
}

async function boot(config: any, services: Record<string, unknown> = {}) {
  const h = makeHarness(services)
  await apply(h.ctx as unknown as Context, config)
  return h
}

describe('编排层（apply 全流程，mock 宿主）', () => {
  let home = ''

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    home = await mkdtemp(join(tmpdir(), 'mf-orch-'))
    process.env.DSH_MODEL_FAILOVER_HOME = home
  })

  afterEach(async () => {
    vi.useRealTimers()
    delete process.env.DSH_MODEL_FAILOVER_HOME
    await rm(home, { recursive: true, force: true })
  })

  const twoEntryConfig = (overrides: Partial<{ maxRetries: number }> = {}): any => ({
    chain: [rawEntry('glm', 'glm-5.3'), rawEntry('minimax', 'mm')],
    notify: true,
    maxFailoverRetriesPerTurn: overrides.maxRetries ?? 3,
  })

  it('超限熔断 → 当轮 {kind:retry} + 全局默认降级 + 历史记录', async () => {
    const dm = defaultModelService({ provider: 'glm', model: 'glm-5.3' })
    const h = await boot(twoEntryConfig(), { agentDefaultModel: dm.svc })

    const action = await h.emitError('glm', { code: 'QUOTA' })
    expect(action).toEqual({ kind: 'retry' })
    expect(dm.selections.at(-1)).toEqual({ provider: 'minimax', model: 'mm' })

    const status = await h.status()
    expect(status.active).toBe('minimax/mm')
    expect(status.history).toEqual([
      expect.objectContaining({ from: null, to: 'glm/glm-5.3', reason: 'boot' }),
      expect.objectContaining({ from: 'glm/glm-5.3', to: 'minimax/mm', reason: 'quota-failover' }),
    ])
    expect(status.entries[0].status).toBe('banned')
    expect(status.entries[1].status).toBe('healthy')
  })

  it('单轮降级重试上限：超限后放行原始错误', async () => {
    const h = await boot(twoEntryConfig({ maxRetries: 2 }))
    expect(await h.emitError('glm', { code: 'QUOTA' })).toEqual({ kind: 'retry' })
    expect(await h.emitError('glm', { code: 'QUOTA' })).toEqual({ kind: 'retry' })
    // 同一 turn:step 第 3 次 → 超过上限 → next() 放行
    expect(await h.emitError('glm', { code: 'QUOTA' })).toBe('original-error')
    // 新 turn 计数独立
    expect(await h.emitError('glm', { code: 'QUOTA' }, 2)).toEqual({ kind: 'retry' })
  })

  it('守卫替换：熔断目标 → 活动目标（丢 reasoningEffort）；健康/链外目标放行', async () => {
    const h = await boot(twoEntryConfig())
    await h.emitError('glm', { code: 'QUOTA' })

    const substituted = await h.emitRequest({ provider: 'glm', model: 'glm-5.3', reasoningEffort: 'high' })
    expect(substituted).toEqual({ provider: 'minimax', model: 'mm' })

    const healthy = await h.emitRequest({ provider: 'minimax', model: 'mm', reasoningEffort: 'high' })
    expect(healthy).toEqual({ provider: 'minimax', model: 'mm', reasoningEffort: 'high' })

    const offChain = await h.emitRequest({ provider: 'other', model: 'x' })
    expect(offChain).toEqual({ provider: 'other', model: 'x' })
  })

  it('全链耗尽：放行原始错误 + 记录 all-exhausted', async () => {
    const h = await boot(twoEntryConfig())
    await h.emitError('glm', { code: 'QUOTA' })
    expect(await h.emitError('minimax', { status: 402 })).toBe('original-error')

    const status = await h.status()
    expect(status.active).toBeNull()
    expect(status.history.at(-1)).toEqual(expect.objectContaining({ from: 'minimax/mm', to: null, reason: 'all-exhausted' }))
  })

  it('熔断到期回升 + 恢复试探失败滞回 + 多轮后回升静默', async () => {
    const dm = defaultModelService({ provider: 'glm', model: 'glm-5.3' })
    const h = await boot(twoEntryConfig(), { agentDefaultModel: dm.svc })
    await h.emitError('glm', { code: 'QUOTA' }) // T0 熔断，unbanAt = T0 + 5h

    // 到期回升：minimax → glm，首次试探（banCount=1）通知
    vi.setSystemTime(T0 + 5 * HOUR + 1_000)
    const resolved = await h.emitRequest({ provider: 'glm', model: 'glm-5.3' })
    expect(resolved).toEqual({ provider: 'glm', model: 'glm-5.3' }) // 已恢复，不替换
    expect(dm.selections.at(-1)).toEqual({ provider: 'glm', model: 'glm-5.3' })
    expect(h.logs.some((l) => l.includes('（熔断到期，恢复试探）'))).toBe(true)

    // 2 秒后试探失败：精准的「试探失败」消息而非泛化降级，退避叠加（+30min）
    vi.setSystemTime(T0 + 5 * HOUR + 3_000)
    expect(await h.emitError('glm', { code: 'QUOTA' })).toEqual({ kind: 'retry' })
    expect(h.logs.some((l) => l.includes('恢复试探失败'))).toBe(true)
    let status = await h.status()
    expect(status.history.at(-1)).toEqual(expect.objectContaining({ from: 'glm/glm-5.3', to: 'minimax/mm', reason: 'probe-failed' }))
    const banned = status.entries.find((e: any) => e.key === 'glm/glm-5.3')
    expect(banned.status).toBe('banned')
    // 5h + 30min 退避叠加
    expect(banned.recoverInMs).toBeGreaterThan(5 * HOUR)

    // 第二轮回升：banCount=2 ≥ 2 → 静默只记历史，不再通知
    vi.setSystemTime(T0 + 5 * HOUR + 3_000 + 5 * HOUR + 30 * 60_000 + 1_000)
    await h.emitRequest({ provider: 'glm', model: 'glm-5.3' })
    status = await h.status()
    expect(status.active).toBe('glm/glm-5.3')
    expect(status.history.at(-1)).toEqual(expect.objectContaining({ reason: 'ban-expired' }))
    expect(h.logs.filter((l) => l.includes('（熔断到期，恢复试探）')).length).toBe(1) // 第二次不再 notify
    expect(h.logs.some((l) => l.includes('静默'))).toBe(true)
  })

  it('窗口记账：达到阈值主动降级并计入历史，替换请求算到新目标头上', async () => {
    const config: any = {
      chain: [rawEntry('glm', 'glm-5.3', { windowHours: 1, maxRequests: 10, threshold: 0.9 }), rawEntry('minimax', 'mm')],
      notify: true,
      maxFailoverRetriesPerTurn: 3,
    }
    const h = await boot(config, { agentDefaultModel: defaultModelService({ provider: 'glm', model: 'glm-5.3' }).svc })

    // 预算 = floor(10 × 0.9) = 9：第 9 次触发主动耗尽（该请求仍放行原目标），第 10 次起替换
    for (let i = 0; i < 8; i++) {
      const r = await h.emitRequest({ provider: 'glm', model: 'glm-5.3' })
      expect(r).toEqual({ provider: 'glm', model: 'glm-5.3' })
    }
    expect((await h.emitRequest({ provider: 'glm', model: 'glm-5.3' }))).toEqual({ provider: 'glm', model: 'glm-5.3' })
    expect((await h.emitRequest({ provider: 'glm', model: 'glm-5.3' }))).toEqual({ provider: 'minimax', model: 'mm' })

    const status = await h.status()
    expect(status.history.some((e: any) => e.reason === 'threshold')).toBe(true)
    const glm = status.entries.find((e: any) => e.key === 'glm/glm-5.3')
    expect(glm.status).toBe('proactive')
    expect(glm.windowUsed).toBe(9)
    expect(glm.windowMax).toBe(10)
  })

  it('providers 端点：异步合并已注册与配置声明注册表，休眠/异常 provider 模型为空', async () => {
    const h = await boot(twoEntryConfig(), {
      llm: {
        listProviders: () => [{ id: 'glm-coding', name: '智谱 Coding' }],
        listConfigurableProviders: () => [
          { provider: 'glm-coding', displayName: '智谱 Coding Plan' },
          { provider: 'payg', displayName: '按量 Provider' },
        ],
        listModels: (p: string) =>
          p === 'glm-coding'
            ? Promise.resolve([{ provider: p, id: 'glm-5.3', name: 'GLM-5.3' }])
            : Promise.reject(new Error('no adapter')),
      },
    })
    const body = await h.call('/model-failover/api/providers')
    expect(body.ok).toBe(true)
    expect(body.providers).toEqual([
      { name: 'glm-coding', displayName: '智谱 Coding Plan', models: ['glm-5.3'] },
      { name: 'payg', displayName: '按量 Provider', models: [] },
    ])
  })

  it('启动对齐：默认模型指向已熔断链项时静默重设', async () => {
    await saveStates(home, new Map([
      ['glm/glm-5.3', { banCount: 1, windowCount: 0, bannedAt: T0, unbanAt: T0 + 5 * HOUR }],
    ]))
    const dm = defaultModelService({ provider: 'glm', model: 'glm-5.3' })
    const h = await boot(twoEntryConfig(), { agentDefaultModel: dm.svc })

    expect(dm.selections).toEqual([{ provider: 'minimax', model: 'mm' }])
    expect(h.logs.some((l) => l.includes('启动对齐'))).toBe(true)
    // 健康默认不受启动对齐影响（saveSelection 不被调用）
    const dm2 = defaultModelService({ provider: 'minimax', model: 'mm' })
    const h2 = await boot(twoEntryConfig(), { agentDefaultModel: dm2.svc })
    expect(h2.logs.some((l) => l.includes('启动对齐'))).toBe(false)
    void dm2
  })

  it('真 cordis 冒烟：真实 LoggerService（this 依赖方法）上 apply 不抛错', async () => {
    // 回归测试：log() 曾把 ctx.logger.info 摘出 detached 调用，真实 cordis 的
    // LoggerService 方法依赖 this → 'this is not a function' → cordis 升级为 fatal，
    // 宿主整体无法启动（mock 普通对象暴露不了，本用例用真实 Context 拦截）。
    const ctx = new Context()
    await expect(apply(ctx, {
      chain: [rawEntry('glm', 'glm-5.3'), rawEntry('minimax', 'mm')],
      notify: true,
      maxFailoverRetriesPerTurn: 3,
    } as any)).resolves.toBeUndefined()
  })

  it('连接失败（TRANSPORT）→ 当轮切换下一可用项 + 短标记（不走配额熔断）', async () => {
    const dm = defaultModelService({ provider: 'glm', model: 'glm-5.3' })
    const h = await boot(twoEntryConfig(), { agentDefaultModel: dm.svc })

    // llm-retry 5/5 耗尽后抛出的 Connection error（宿主归一化为 TRANSPORT）
    const action = await h.emitError('glm', { code: 'TRANSPORT', message: 'Connection error' })
    expect(action).toEqual({ kind: 'retry' })
    expect(dm.selections.at(-1)).toEqual({ provider: 'minimax', model: 'mm' })

    const status = await h.status()
    expect(status.active).toBe('minimax/mm')
    const glm = status.entries.find((e: any) => e.key === 'glm/glm-5.3')
    expect(glm.status).toBe('unreachable')
    expect(glm.recoverInMs).toBeLessThanOrEqual(60_000)
    expect(status.history.at(-1)).toEqual(expect.objectContaining({ from: 'glm/glm-5.3', to: 'minimax/mm', reason: 'connection-failover' }))

    // TTL 到期自动回升（区别于配额 5 小时熔断）
    vi.setSystemTime(T0 + 61_000)
    expect(await h.emitRequest({ provider: 'glm', model: 'glm-5.3' })).toEqual({ provider: 'glm', model: 'glm-5.3' })
    expect((await h.status()).active).toBe('glm/glm-5.3')
  })

  it('unavailabilityFailover: false 的条目对连接失败放行（配额熔断仍生效）', async () => {
    const config: any = {
      chain: [
        { ...rawEntry('glm', 'glm-5.3'), unavailabilityFailover: false },
        rawEntry('minimax', 'mm'),
      ],
      notify: true,
      maxFailoverRetriesPerTurn: 3,
    }
    const h = await boot(config)
    // 连接失败：条目关闭了切换 → 放行原始错误
    expect(await h.emitError('glm', { code: 'TRANSPORT', message: 'Connection error' })).toBe('original-error')
    let status = await h.status()
    expect(status.active).toBe('glm/glm-5.3')
    // 配额失败不受该开关影响：照常熔断切换
    expect(await h.emitError('glm', { code: 'QUOTA' })).toEqual({ kind: 'retry' })
    status = await h.status()
    expect(status.active).toBe('minimax/mm')
  })

  it('providerRegistered：注册表命中 true / 未注册 false / 注册表未知缺省', async () => {
    // 场景取自真机实测：用户把显示名 DeepSeek 手敲进链，注册表里只有 deepseek-official
    const llm = {
      listProviders: () => [{ id: 'zai-coding-cn', name: '智谱 Coding' }],
      listConfigurableProviders: () => [{ provider: 'deepseek-official', displayName: 'DeepSeek' }],
    }
    const h = await boot({
      chain: [rawEntry('zai-coding-cn', 'glm-5.3-flash'), rawEntry('DeepSeek', 'deepseek-v4-flash'), rawEntry('minimax', 'mm')],
      notify: true,
      maxFailoverRetriesPerTurn: 3,
    }, { llm })
    const status = await h.status()
    const byKey = Object.fromEntries(status.entries.map((e: any) => [e.key, e]))
    expect(byKey['zai-coding-cn/glm-5.3-flash'].providerRegistered).toBe(true)
    expect(byKey['DeepSeek/deepseek-v4-flash'].providerRegistered).toBe(false)
    expect(byKey['minimax/mm'].providerRegistered).toBe(false)

    // 无 llm 服务 → 注册表未知 → 不标注（避免误报）
    const h2 = await boot({ chain: [rawEntry('glm', 'm')], notify: true, maxFailoverRetriesPerTurn: 3 })
    expect((await h2.status()).entries[0].providerRegistered).toBeUndefined()
  })

  it('保存响应附带未注册 provider 警告；合法配置无警告字段', async () => {
    const llm = {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listConfigurableProviders: () => [],
    }
    const h = await boot({
      chain: [rawEntry('DeepSeek', 'deepseek-v4-flash')],
      notify: true,
      maxFailoverRetriesPerTurn: 3,
    }, { llm })

    const bad = await h.call('/model-failover/api/config', {
      method: 'PUT',
      body: { chain: [rawEntry('DeepSeek', 'deepseek-v4-flash')], notify: true, maxFailoverRetriesPerTurn: 3 },
    })
    expect(bad.ok).toBe(true) // 软警告：保存始终成功
    expect(bad.warnings).toEqual(['DeepSeek/deepseek-v4-flash：provider 未注册，请求将无法路由（注册表中不存在此 ID）'])

    const good = await h.call('/model-failover/api/config', {
      method: 'PUT',
      body: { chain: [rawEntry('deepseek-official', 'deepseek-v4-flash')], notify: true, maxFailoverRetriesPerTurn: 3 },
    })
    expect(good.ok).toBe(true)
    expect(good.warnings).toBeUndefined()
  })
})
