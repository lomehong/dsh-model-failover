/**
 * dsh-model-failover：模型自动降级插件。
 *
 * 机制（详见 README）：
 * - 被动降级：agent/request-error 命中超限签名（QUOTA/402/自定义正则）→ 熔断该链项
 *   → 返回 {kind:'retry'} 让当前轮立即用链上下一个可用模型重试
 * - agent/request 守卫：请求目标为已耗尽链项时替换为活动目标（手动选健康模型不受影响）
 * - 窗口恢复：Retry-After/resetEvery 到期自动回升；重熔断叠加退避；按真实服务端反馈自纠
 * - 主动切换：配置套餐窗口的链项按请求次数记账，达到阈值提前降级，窗口翻转回升
 * - 全局默认：活动目标变化时经 agentDefaultModel.saveSelection 持久化（Web/桌面/IM 同步）
 * - 通知：im-channel 在位时推送各渠道 Owner；状态持久化于 ~/.dsh/model-failover/state.json
 *
 * 配置来源：settings.yaml 的 model-failover 节（installSettingsSection，UI 修改热生效），
 * 组合层 config 作为基线（settings 服务缺席时的取值）。
 */
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import {
  type ChainEntry,
  type EntryState,
  type FailureLike,
  activeIndex,
  ban,
  countRequest,
  describeEntry,
  entryKey,
  initialStates,
  isExhausted,
  isQuotaFailure,
} from './state.ts'
import { loadStates, saveStates, stateFilePath } from './persist.ts'
import { registerFailoverApi, type StatusProvider } from './api.ts'

/* ─────────────── 类型（结构化声明，避免引入重型 dsh 包） ─────────────── */

interface AgentRequestConfig {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
  [key: string]: unknown
}

interface AgentRequestErrorPayload {
  turn: number
  step: number
  provider: string
  failure: FailureLike
  signal?: { aborted: boolean }
  agent?: object
}

/** cordis 上下文的动态 waterfall 事件（dsh-agent 定义；根 ctx 监听覆盖全部 agent）。 */
interface WaterfallEvents {
  on(event: 'agent/request', listener: (payload: { turn: number; step: number }, next: () => Promise<AgentRequestConfig>) => Promise<AgentRequestConfig>): void
  on(event: 'agent/request-error', listener: (payload: AgentRequestErrorPayload, next: () => Promise<unknown>) => Promise<unknown>): void
}

interface AgentDefaultModelLike {
  currentSelection(): { provider: string; model: string; reasoningEffort?: string }
  saveSelection(selection: { provider: string; model: string; reasoningEffort?: string }): Promise<void>
}

interface ImChannelBindingLike { userId: string; isMaster?: boolean }
interface ImBotStatusLike { kind: 'feishu' | 'wechat' | 'wecom'; bindings: ImChannelBindingLike[] }
interface ImChannelLike {
  pushToUser(kind: 'feishu' | 'wechat' | 'wecom', userId: string, text: string, options?: { markdown?: boolean }): Promise<boolean>
  botsStatus(): ImBotStatusLike[]
}

/** 配置的运行时形态（schemastery z 推导不便，按字段显式声明）。 */
export interface FailoverConfig {
  chain: Array<{
    provider: string
    model: string
    windowHours: number
    maxRequests: number
    threshold: number
    resetEveryHours: number
    rebanBackoffMinutes: number
    quotaPattern: string
    note: string
  }>
  notify: boolean
  maxFailoverRetriesPerTurn: number
}

/* ─────────────── 配置 ─────────────── */

export const Config = z.object({
  /** 成本优先级降级链（provider 本体在 llm-pi-ai / llm-deepseek 配置）。 */
  chain: z.array(z.object({
    provider: z.string(),
    model: z.string(),
    windowHours: z.number().default(0),
    maxRequests: z.number().default(0),
    threshold: z.number().default(0.9),
    resetEveryHours: z.number().default(5),
    rebanBackoffMinutes: z.number().default(30),
    quotaPattern: z.string().default(''),
    note: z.string().default(''),
  })).default([]),
  notify: z.boolean().default(true),
  maxFailoverRetriesPerTurn: z.number().default(3),
})

export const name = 'model-failover'
export const inject = ['llm']

const NS = settingsNamespace('model-failover')

/** 测试可覆盖的 DSH home：优先专用环境变量，其次跟随宿主的 DSH_HOME
 * （便携版/隔离实例经它重定向，避免状态漏写到宿主 ~/.dsh），兜底同 bind-store。 */
export function dshHome(): string {
  return process.env.DSH_MODEL_FAILOVER_HOME
    ?? process.env.DSH_HOME
    ?? join(homedir(), '.dsh')
}

/** 人性单位 → 毫秒；windowHours/maxRequests 任一未配置则不启用主动记账。 */
export function toChain(raw: FailoverConfig['chain']): ChainEntry[] {
  return raw.map((item) => {
    const windowMs = item.windowHours > 0 ? item.windowHours * 3600_000 : undefined
    const maxRequests = item.maxRequests > 0 ? item.maxRequests : undefined
    return {
      provider: item.provider,
      model: item.model,
      ...(windowMs !== undefined && maxRequests !== undefined ? { windowMs, maxRequests } : {}),
      threshold: item.threshold,
      resetEveryMs: item.resetEveryHours * 3600_000,
      rebanBackoffMs: item.rebanBackoffMinutes * 60_000,
      ...(item.quotaPattern !== '' ? { quotaPattern: item.quotaPattern } : {}),
      ...(item.note !== '' ? { note: item.note } : {}),
    }
  })
}

/** UI 提交的配置规范化与合法性检查（schema 数值校验由 settings 服务兜底）。 */
export function normalizeConfigInput(payload: unknown): FailoverConfig {
  if (payload === null || typeof payload !== 'object') throw new Error('配置必须是对象')
  const raw = payload as Record<string, unknown>
  const chainRaw = Array.isArray(raw.chain) ? raw.chain : []
  const num = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }
  const chain = chainRaw.map((item, index): FailoverConfig['chain'][number] => {
    if (item === null || typeof item !== 'object') throw new Error(`chain[${index}] 必须是对象`)
    const e = item as Record<string, unknown>
    const provider = String(e.provider ?? '').trim()
    const model = String(e.model ?? '').trim()
    if (provider === '' || model === '') throw new Error(`chain[${index}] 的 provider/model 不能为空`)
    return {
      provider,
      model,
      windowHours: num(e.windowHours, 0, 0, 24 * 30),
      maxRequests: num(e.maxRequests, 0, 0, 10_000_000),
      threshold: num(e.threshold, 0.9, 0.05, 1),
      resetEveryHours: num(e.resetEveryHours, 5, 0.001, 24 * 30),
      rebanBackoffMinutes: num(e.rebanBackoffMinutes, 30, 0, 24 * 60),
      quotaPattern: String(e.quotaPattern ?? ''),
      note: String(e.note ?? ''),
    }
  })
  const seen = new Set<string>()
  for (const item of chain) {
    const key = `${item.provider}/${item.model}`
    if (seen.has(key)) throw new Error(`链中存在重复条目 ${key}`)
    seen.add(key)
  }
  return {
    chain,
    notify: raw.notify !== false,
    maxFailoverRetriesPerTurn: Math.round(num(raw.maxFailoverRetriesPerTurn, 3, 0, 20)),
  }
}

export async function apply(ctx: Context, config: FailoverConfig): Promise<void> {
  const log = (line: string): void => {
    process.stdout.write(`[model-failover] ${line}\n`)
    try { ctx.logger.info(line) } catch { /* ignore */ }
  }

  // ── 配置来源：settings 节（热重载），组合层 config 为基线 ──
  let readConfig: () => FailoverConfig = () => config
  installSettingsSection(ctx, NS, Config, config, {
    setSource: (source: () => FailoverConfig) => { readConfig = source },
    onChange: () => {
      try {
        rebuild(readConfig())
      } catch (error) {
        log(`配置变更应用失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  })

  // ── 运行时（链条可变，事件监听器始终读当前值） ──
  const states = new Map<string, EntryState>(await loadStates(dshHome(), toChain(config.chain)))
  const rt: { chain: ChainEntry[]; notify: boolean; maxRetries: number } = {
    chain: toChain(config.chain),
    notify: config.notify,
    maxRetries: config.maxFailoverRetriesPerTurn,
  }
  function rebuild(next: FailoverConfig): void {
    rt.chain = toChain(next.chain)
    rt.notify = next.notify
    rt.maxRetries = next.maxFailoverRetriesPerTurn
    // 配置中消失的条目：丢弃状态；新增的条目：补初始状态（activeIndex 遇缺项会跳过）
    for (const key of [...states.keys()]) {
      if (!rt.chain.some((entry) => entryKey(entry) === key)) states.delete(key)
    }
    for (const entry of rt.chain) {
      const key = entryKey(entry)
      if (!states.has(key)) states.set(key, { banCount: 0, windowCount: 0 })
    }
    lastAppliedKey = null // 让下一次 syncActive 重新对齐默认模型
    syncActive(Date.now())
    persist()
    log(`配置已应用：链 ${rt.chain.map(entryKey).join(' → ')}`)
  }

  // ── 持久化（去抖落盘，退出兜底） ──
  let persistTimer: NodeJS.Timeout | undefined
  let pendingSave = false
  const persist = (): void => {
    pendingSave = true
    if (persistTimer !== undefined) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      if (!pendingSave) return
      pendingSave = false
      void saveStates(dshHome(), states).catch((error) => {
        log(`状态写入失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }, 500)
  }
  ctx.effect(() => () => {
    if (persistTimer !== undefined) clearTimeout(persistTimer)
    if (pendingSave) void saveStates(dshHome(), states).catch(() => {})
  })

  // ── 工具 ──
  const events = ctx as unknown as WaterfallEvents
  const service = (name: string): unknown =>
    (ctx as unknown as { get(service: string): unknown }).get(name)
  const agentDefaultModel = (): AgentDefaultModelLike | undefined => service('agentDefaultModel') as AgentDefaultModelLike | undefined
  const imChannel = (): ImChannelLike | undefined => {
    if (!rt.notify) return undefined
    return service('im-channel') as ImChannelLike | undefined
  }

  const notify = (text: string): void => {
    log(text)
    const svc = imChannel()
    if (svc === undefined) return
    try {
      for (const bot of svc.botsStatus()) {
        for (const binding of bot.bindings ?? []) {
          if (binding.isMaster !== true) continue
          void svc.pushToUser(bot.kind, binding.userId, text).catch(() => {})
        }
      }
    } catch { /* im-channel 服务异常不影响主流程 */ }
  }

  const persistDefault = (index: number): void => {
    const svc = agentDefaultModel()
    if (svc === undefined) return
    const entry = rt.chain[index]
    void svc.saveSelection({ provider: entry.provider, model: entry.model }).catch((error) => {
      log(`agentDefaultModel.saveSelection 失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // 活动目标变化 → 持久化全局默认 + 通知。cause 提供切换原因文案。
  // 空链视为「插件未启用」：静默跳过，不报全链耗尽。
  let lastAppliedKey: string | null = null
  const syncActive = (now: number, cause?: string): void => {
    if (rt.chain.length === 0) {
      lastAppliedKey = '\u2205'
      return
    }
    const idx = activeIndex(rt.chain, states, now)
    const key = idx === null ? '\u2205' : entryKey(rt.chain[idx])
    if (key === lastAppliedKey) return
    const from = lastAppliedKey
    lastAppliedKey = key
    if (idx === null) {
      if (from !== null) {
        notify(`[模型降级] 全链耗尽：${rt.chain.map((e) => describeEntry(e, states.get(entryKey(e)) ?? { banCount: 0, windowCount: 0 }, now)).join('；')}。请充值/等待窗口重置，或手动选择链外模型`)
        persist()
      }
      return
    }
    persistDefault(idx)
    persist()
    if (from !== null) {
      notify(`[模型切换] ${from} → ${key}${cause === undefined ? '' : `（${cause}）`}`)
    } else if (cause !== undefined) {
      log(`活动目标：${key}（${cause}）`)
    }
  }

  const findByTarget = (provider: string, model: string): { entry: ChainEntry; index: number } | undefined => {
    for (let i = 0; i < rt.chain.length; i++) {
      if (rt.chain[i].provider === provider && rt.chain[i].model === model) return { entry: rt.chain[i], index: i }
    }
    return undefined
  }
  const stateOf = (entry: ChainEntry): EntryState => states.get(entryKey(entry)) ?? { banCount: 0, windowCount: 0 }

  // 启动即对齐：若全局默认指向已耗尽的链项（跨重启降级），静默重设为活动目标
  const bootNow = Date.now()
  const bootActive = activeIndex(rt.chain, states, bootNow)
  lastAppliedKey = bootActive === null ? '\u2205' : entryKey(rt.chain[bootActive])
  const defaults = agentDefaultModel()
  if (defaults !== undefined && bootActive !== null) {
    try {
      const current = defaults.currentSelection()
      const currentEntry = current === undefined ? undefined : findByTarget(current.provider, current.model)
      if (currentEntry !== undefined && isExhausted(currentEntry.entry, stateOf(currentEntry.entry), bootNow)) {
        persistDefault(bootActive)
        log(`启动对齐：默认模型 ${current.provider}/${current.model} 处于耗尽态，已重设为 ${rt.chain[bootActive].provider}/${rt.chain[bootActive].model}`)
      }
    } catch { /* currentSelection 失败不影响启动 */ }
  }

  // ── agent/request：守卫替换 + 窗口记账 ──
  events.on('agent/request', async (_payload, next) => {
    const resolved = await next()
    const now = Date.now()
    const target = findByTarget(resolved.provider, resolved.model)
    let provider = resolved.provider
    let model = resolved.model
    let substituted = false
    if (target !== undefined && isExhausted(target.entry, stateOf(target.entry), now)) {
      const idx = activeIndex(rt.chain, states, now)
      if (idx !== null && idx !== target.index) {
        provider = rt.chain[idx].provider
        model = rt.chain[idx].model
        substituted = true
      }
      // idx === null（全链耗尽）或 idx === target.index（时间刚翻转）：放行原配置
    }
    // 记账作用于最终目标（替换后的请求算到新模型头上）
    const finalEntry = findByTarget(provider, model)
    if (finalEntry !== undefined && !isExhausted(finalEntry.entry, stateOf(finalEntry.entry), now)) {
      if (countRequest(finalEntry.entry, stateOf(finalEntry.entry), now)) {
        syncActive(now, '窗口额度达阈值，主动降级')
      }
    }
    // 熔断到期/窗口翻转可能已让活动目标回升，统一检测一次
    syncActive(now)
    if (!substituted) return resolved
    const { reasoningEffort: _dropped, ...rest } = resolved
    return { ...rest, provider, model }
  })

  // ── agent/request-error：超限熔断 + 降级重试 ──
  const failoverRetries = new WeakMap<object, Map<string, number>>()
  events.on('agent/request-error', async (payload, next) => {
    if (payload.signal?.aborted === true) return next()
    const matches = rt.chain.filter((entry) => entry.provider === payload.provider)
    if (matches.length === 0) return next()
    if (!matches.some((entry) => isQuotaFailure(payload.failure, entry))) return next()

    const now = Date.now()
    for (const entry of matches) {
      ban(entry, stateOf(entry), payload.failure, now)
      log(`熔断 ${entryKey(entry)}：${payload.failure.code ?? ''}${payload.failure.status === undefined ? '' : ` (HTTP ${payload.failure.status})`} ${payload.failure.message?.slice(0, 160) ?? ''}`)
    }
    persist()

    const idx = activeIndex(rt.chain, states, now)
    if (idx === null) {
      syncActive(now, '超限且全链耗尽')
      return next()
    }
    syncActive(now, '套餐超限/余额不足，自动降级')

    // 单轮降级重试上限（防止链上连环失败时无限循环）
    const agent = payload.agent
    if (agent !== undefined) {
      let perAgent = failoverRetries.get(agent)
      if (perAgent === undefined) { perAgent = new Map(); failoverRetries.set(agent, perAgent) }
      const key = `${payload.turn}:${payload.step}`
      const count = (perAgent.get(key) ?? 0) + 1
      perAgent.set(key, count)
      if (count > rt.maxRetries) {
        log(`本轮降级重试已达上限（${rt.maxRetries}），放行原始错误`)
        return next()
      }
    }
    return { kind: 'retry' }
  })

  // ── 定时巡检：熔断到期 / 窗口翻转 → 回升 ──
  const timer = setInterval(() => { syncActive(Date.now()) }, 30_000)
  ctx.effect(() => () => clearInterval(timer))

  // ── HTTP API（webServer 在位时；供设置界面读写配置与查看状态） ──
  const statusProvider: StatusProvider = {
    config: () => readConfig(),
    states: () => {
      const now = Date.now()
      const entries = rt.chain.map((entry) => {
        const state = stateOf(entry)
        // describe 前先 roll 一次，保证展示与判定一致
        isExhausted(entry, state, now)
        return {
          key: entryKey(entry),
          state,
          description: describeEntry(entry, state, now),
        }
      })
      const idx = activeIndex(rt.chain, states, now)
      return {
        active: idx === null ? null : entryKey(rt.chain[idx]),
        entries,
        lastAppliedKey,
      }
    },
    providers: () => {
      // 只枚举 provider 名（listProviders 纯注册表读取）。不调 listModels：
      // 对无适配器的 provider（如未配 Key 的内置项）调用会抛错，cordis 会把
      // 该异常升级为 fatal load failure 直接杀死进程（实测）。
      const llm = service('llm') as
        | { listProviders?: () => Array<{ name?: string; id?: string }> }
        | undefined
      try {
        const raw = llm?.listProviders?.() ?? []
        const providers = raw.map((item) => String(item.name ?? item.id ?? '')).filter((item) => item !== '')
        return { providers, models: {} }
      } catch {
        return { providers: [], models: {} }
      }
    },
    replaceConfig: async (next) => {
      if (writeSettings !== undefined) {
        await writeSettings(next)
        return
      }
      throw new Error('settings 服务不可用（组合层为只读基线）')
    },
  }
  // settings 服务级整节写入（installSettingsSection 已把本命名空间注册到该服务）；
  // 服务缺席时 replaceConfig 报错，UI 显示「设置服务不可用」。
  let writeSettings: ((section: FailoverConfig) => Promise<void>) | undefined
  ctx.inject(['settings'], (sctx: unknown) => {
    const svc = (sctx as { settings: { replace?: (ns: string, section: unknown) => Promise<void>; update?: (ns: string, patch: unknown) => Promise<void> } }).settings
    if (svc.replace !== undefined) {
      writeSettings = async (next) => { await svc.replace!(NS, next) }
    } else if (svc.update !== undefined) {
      writeSettings = async (next) => { await svc.update!(NS, next) }
    }
  })

  registerFailoverApi(ctx, statusProvider, log)

  log(`已加载：链 ${rt.chain.map(entryKey).join(' → ')}；状态文件 ${stateFilePath(dshHome())}`)
}
