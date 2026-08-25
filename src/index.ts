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
 */
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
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

/** 测试可覆盖的 DSH home（默认与 bind-store 同款 ~/.dsh）。 */
function dshHome(): string {
  return process.env.DSH_MODEL_FAILOVER_HOME ?? join(homedir(), '.dsh')
}

/** 配置的运行时形态（schemastery z 推导不便，按字段显式声明）。 */
interface FailoverConfig {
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

export async function apply(ctx: Context, config: FailoverConfig): Promise<void> {
  const log = (line: string): void => {
    process.stdout.write(`[model-failover] ${line}\n`)
    try { ctx.logger.info(line) } catch { /* ignore */ }
  }

  if (config.chain.length === 0) {
    log('未配置 model-failover.chain，插件空转')
    return
  }

  // 人性单位 → 毫秒；windowHours/maxRequests 任一未配置则不启用主动记账
  const chain: ChainEntry[] = config.chain.map((raw: FailoverConfig['chain'][number]): ChainEntry => {
    const windowMs = raw.windowHours > 0 ? raw.windowHours * 3600_000 : undefined
    const maxRequests = raw.maxRequests > 0 ? raw.maxRequests : undefined
    return {
      provider: raw.provider,
      model: raw.model,
      ...(windowMs !== undefined && maxRequests !== undefined ? { windowMs, maxRequests } : {}),
      threshold: raw.threshold,
      resetEveryMs: raw.resetEveryHours * 3600_000,
      rebanBackoffMs: raw.rebanBackoffMinutes * 60_000,
      ...(raw.quotaPattern !== '' ? { quotaPattern: raw.quotaPattern } : {}),
      ...(raw.note !== '' ? { note: raw.note } : {}),
    }
  })
  const states = new Map<string, EntryState>(await loadStates(dshHome(), chain))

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
  const agentDefaultModel = (): AgentDefaultModelLike | undefined =>
    (ctx as unknown as { get(service: string): unknown }).get('agentDefaultModel') as AgentDefaultModelLike | undefined
  const imChannel = (): ImChannelLike | undefined => {
    if (!config.notify) return undefined
    return (ctx as unknown as { get(service: string): unknown }).get('im-channel') as ImChannelLike | undefined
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
    const entry = chain[index]
    void svc.saveSelection({ provider: entry.provider, model: entry.model }).catch((error) => {
      log(`agentDefaultModel.saveSelection 失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // 活动目标变化 → 持久化全局默认 + 通知。cause 提供切换原因文案。
  let lastAppliedKey: string | null = null
  const syncActive = (now: number, cause?: string): void => {
    const idx = activeIndex(chain, states, now)
    const key = idx === null ? '\u2205' : entryKey(chain[idx])
    if (key === lastAppliedKey) return
    const from = lastAppliedKey
    lastAppliedKey = key
    if (idx === null) {
      notify(`[模型降级] 全链耗尽：${chain.map((e, i) => describeEntry(e, states.get(entryKey(e)) ?? { banCount: 0, windowCount: 0 }, now) || String(i)).join('；')}。请充值/等待窗口重置，或手动选择链外模型`)
      persist()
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
    for (let i = 0; i < chain.length; i++) {
      if (chain[i].provider === provider && chain[i].model === model) return { entry: chain[i], index: i }
    }
    return undefined
  }
  const stateOf = (entry: ChainEntry): EntryState => states.get(entryKey(entry)) ?? { banCount: 0, windowCount: 0 }

  // 启动即对齐：若全局默认指向已耗尽的链项（跨重启降级），静默重设为活动目标
  const bootNow = Date.now()
  const bootActive = activeIndex(chain, states, bootNow)
  lastAppliedKey = bootActive === null ? '\u2205' : entryKey(chain[bootActive])
  const defaults = agentDefaultModel()
  if (defaults !== undefined && bootActive !== null) {
    try {
      const current = defaults.currentSelection()
      const currentEntry = current === undefined ? undefined : findByTarget(current.provider, current.model)
      if (currentEntry !== undefined && isExhausted(currentEntry.entry, stateOf(currentEntry.entry), bootNow)) {
        persistDefault(bootActive)
        log(`启动对齐：默认模型 ${current.provider}/${current.model} 处于耗尽态，已重设为 ${chain[bootActive].provider}/${chain[bootActive].model}`)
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
      const idx = activeIndex(chain, states, now)
      if (idx !== null && idx !== target.index) {
        provider = chain[idx].provider
        model = chain[idx].model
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
  const retryKey = (payload: AgentRequestErrorPayload): string => `${payload.turn}:${payload.step}`
  events.on('agent/request-error', async (payload, next) => {
    if (payload.signal?.aborted === true) return next()
    const matches = chain.filter((entry) => entry.provider === payload.provider)
    if (matches.length === 0) return next()
    if (!matches.some((entry) => isQuotaFailure(payload.failure, entry))) return next()

    const now = Date.now()
    for (const entry of matches) {
      ban(entry, stateOf(entry), payload.failure, now)
      log(`熔断 ${entryKey(entry)}：${payload.failure.code ?? ''}${payload.failure.status === undefined ? '' : ` (HTTP ${payload.failure.status})`} ${payload.failure.message?.slice(0, 160) ?? ''}`)
    }
    persist()

    const idx = activeIndex(chain, states, now)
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
      const key = retryKey(payload)
      const count = (perAgent.get(key) ?? 0) + 1
      perAgent.set(key, count)
      if (count > config.maxFailoverRetriesPerTurn) {
        log(`本轮降级重试已达上限（${config.maxFailoverRetriesPerTurn}），放行原始错误`)
        return next()
      }
    }
    return { kind: 'retry' }
  })

  // ── 定时巡检：熔断到期 / 窗口翻转 → 回升 ──
  const timer = setInterval(() => { syncActive(Date.now()) }, 30_000)
  ctx.effect(() => () => clearInterval(timer))

  log(`已加载：链 ${chain.map(entryKey).join(' → ')}；状态文件 ${stateFilePath(dshHome())}`)
}
