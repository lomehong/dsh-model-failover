/**
 * dsh-model-failover：模型自动降级插件。
 *
 * 机制（详见 README）：
 * - 被动降级：agent/request-error 命中超限签名（QUOTA/402/自定义正则）→ 熔断该链项
 *   → 返回 {kind:'retry'} 让当前轮立即用链上下一个可用模型重试
 * - agent/request 守卫：请求目标为已耗尽链项时替换为活动目标（手动选健康模型不受影响）
 * - 窗口恢复：Retry-After/resetEvery 到期自动回升；试探失败（宽限期内）按同一耗尽回合
 *   叠加退避，正常服务较久后的新超限重新起算——不依赖本地计时起点，靠服务端反馈自纠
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
  entryStatus,
  isExhausted,
  isQuotaFailure,
  isUnavailabilityFailure,
  markUnreachable,
  PROBE_GRACE_MS,
  QUOTA_PATTERN_MAX_LENGTH,
  UNREACHABLE_TTL_MS,
} from './state.ts'
import { loadStates, saveStates, stateFilePath } from './persist.ts'
import {
  listModelsSafe,
  registerFailoverApi,
  type HistoryReason,
  type LlmRegistryLike,
  type StatusProvider,
  type SwitchEvent,
  type ProviderInfo,
} from './api.ts'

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
    unavailabilityFailover: boolean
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
    unavailabilityFailover: z.boolean().default(true),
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
      ...(item.unavailabilityFailover === false ? { unavailabilityFailover: false as const } : {}),
      ...(item.quotaPattern !== '' ? { quotaPattern: item.quotaPattern } : {}),
      ...(item.note !== '' ? { note: item.note } : {}),
    }
  })
}

/** YAML 手改路径可能绕过 UI 保存时的重复校验；重复条目共享状态键会导致记账/退避错乱，保留首个。 */
export function dedupeChain(chain: ChainEntry[]): ChainEntry[] {
  const seen = new Set<string>()
  return chain.filter((entry) => {
    const key = entryKey(entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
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
    const quotaPattern = String(e.quotaPattern ?? '').trim()
    if (quotaPattern.length > QUOTA_PATTERN_MAX_LENGTH) {
      throw new Error(`chain[${index}] 的超限正则过长（≤ ${QUOTA_PATTERN_MAX_LENGTH} 字符）`)
    }
    if (quotaPattern !== '') {
      try {
        new RegExp(quotaPattern, 'i')
      } catch {
        throw new Error(`chain[${index}] 的超限正则非法：${quotaPattern}`)
      }
    }
    return {
      provider,
      model,
      windowHours: num(e.windowHours, 0, 0, 24 * 30),
      maxRequests: num(e.maxRequests, 0, 0, 10_000_000),
      threshold: num(e.threshold, 0.9, 0.05, 1),
      resetEveryHours: num(e.resetEveryHours, 5, 0.001, 24 * 30),
      rebanBackoffMinutes: num(e.rebanBackoffMinutes, 30, 0, 24 * 60),
      unavailabilityFailover: e.unavailabilityFailover !== false,
      quotaPattern,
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
  // 优先宿主 logger（直写 stdout 会与其重复）；logger 缺席时退回直写。
  // 注意必须以成员调用 logger.info(line) 保持 this 绑定——cordis LoggerService
  // 的方法依赖 this，摘出函数引用 detached 调用会抛 TypeError 并被 cordis 升级为 fatal
  const log: (line: string) => void = (() => {
    try {
      const logger = (ctx as { logger?: { info?: (line: string) => void } }).logger
      if (logger !== undefined && typeof logger.info === 'function') {
        const info = logger.info.bind(logger)
        return (line: string) => {
          try { info(line) } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    return (line: string) => { process.stdout.write(`[model-failover] ${line}\n`) }
  })()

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
  const states = new Map<string, EntryState>(await loadStates(dshHome(), dedupeChain(toChain(config.chain))))
  const rt: { chain: ChainEntry[]; notify: boolean; maxRetries: number } = {
    chain: dedupeChain(toChain(config.chain)),
    notify: config.notify,
    maxRetries: config.maxFailoverRetriesPerTurn,
  }
  function rebuild(next: FailoverConfig): void {
    const converted = toChain(next.chain)
    const nextChain = dedupeChain(converted)
    if (nextChain.length !== converted.length) {
      log('配置链存在重复的 provider/model 条目，已去重保留首个（重复条目会共享熔断状态并重复记账）')
    }
    rt.chain = nextChain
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
    // 活动目标未因配置变化而改变时保留 lastAppliedKey：syncActive 会提前返回，
    // 不重写全局默认——避免一次普通的配置编辑覆盖用户手动选择的链外模型
    const now = Date.now()
    const idx = activeIndex(rt.chain, states, now)
    const key = idx === null ? EMPTY_KEY : entryKey(rt.chain[idx])
    if (key !== lastAppliedKey) {
      if (lastAppliedKey !== null) {
        record(now, lastAppliedKey === EMPTY_KEY ? null : lastAppliedKey, key === EMPTY_KEY ? null : key, 'config-apply')
      }
      lastAppliedKey = null // 活动目标确实变了：走 syncActive 对齐（from=null，静默不通知）
      syncActive(now)
    }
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
  /** llm 注册表快照（已注册 ∪ 配置声明，含休眠）：provider → displayName?。
   *  供 /providers 枚举与 providerRegistered 判定共用；不可读时返回空 Map（视为未知，不告警）。 */
  const registrySnapshot = (): Map<string, { displayName?: string }> => {
    const merged = new Map<string, { displayName?: string }>()
    const llm = service('llm') as LlmRegistryLike | undefined
    for (const item of llm?.listProviders?.() ?? []) {
      const key = String(item?.id ?? '').trim()
      if (key === '') continue
      const display = typeof item?.name === 'string' && item.name !== '' && item.name !== key ? item.name : undefined
      const info: { displayName?: string } = {}
      if (display !== undefined) info.displayName = display
      merged.set(key, info)
    }
    for (const item of llm?.listConfigurableProviders?.() ?? []) {
      const key = String(item?.provider ?? '').trim()
      if (key === '') continue
      const display = typeof item?.displayName === 'string' && item.displayName !== '' ? item.displayName : undefined
      const existing = merged.get(key)
      const info: { displayName?: string } = {}
      if (display !== undefined) info.displayName = display
      else if (existing?.displayName !== undefined) info.displayName = existing.displayName
      merged.set(key, info)
    }
    return merged
  }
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

  // 活动目标变化 → 记录切换历史 + 持久化全局默认 + 通知。
  // 空链视为「插件未启用」：静默跳过，不报全链耗尽。
  const EMPTY_KEY = '\u2205'
  let lastAppliedKey: string | null = null
  // 切换历史（内存环形缓冲，重启即清空；供设置页排查「为什么切」）
  const history: SwitchEvent[] = []
  const record = (now: number, from: string | null, to: string | null, reason: HistoryReason): void => {
    history.push({ at: now, from, to, reason })
    if (history.length > 50) history.shift()
  }
  const syncActive = (now: number, reason?: 'quota-failover' | 'threshold' | 'connection-failover'): void => {
    if (rt.chain.length === 0) {
      lastAppliedKey = EMPTY_KEY
      return
    }
    const idx = activeIndex(rt.chain, states, now)
    const key = idx === null ? EMPTY_KEY : entryKey(rt.chain[idx])
    if (key === lastAppliedKey) return
    const from = lastAppliedKey
    lastAppliedKey = key
    if (idx === null) {
      if (from !== null) {
        notify(`[模型降级] 全链不可用：${rt.chain.map((e) => describeEntry(e, states.get(entryKey(e)) ?? { banCount: 0, windowCount: 0 }, now)).join('；')}。请检查网络与套餐额度，或手动选择链外模型`)
        record(now, from, null, 'all-exhausted')
        persist()
      }
      return
    }
    persistDefault(idx)
    persist()
    if (from !== null) {
      if (from === EMPTY_KEY) {
        record(now, from, key, 'all-recovered')
        notify(`[模型切换] 全链耗尽恢复：${key} 重新可用`)
        return
      }
      // 通知滞回：刚恢复（宽限期内）的条目又被重新熔断 = 恢复试探失败，
      // 发精准的「试探失败 + 下次试探时间」而非泛化的「超限降级」
      const fromState = states.get(from)
      const probeFailed = fromState?.bannedAt !== undefined
        && fromState.lastUnbanAt !== undefined
        && now - fromState.lastUnbanAt <= PROBE_GRACE_MS
      const toState = states.get(key)
      // 新活动条目的 lastUnbanAt 刚被本次 activeIndex 观察写入 → 本次切换即熔断到期回升
      const recovered = toState?.lastUnbanAt !== undefined && now - toState.lastUnbanAt <= PROBE_GRACE_MS
      if (probeFailed) {
        const remainMin = fromState?.unbanAt !== undefined ? Math.max(1, Math.ceil((fromState.unbanAt - now) / 60000)) : 0
        record(now, from, key, 'probe-failed')
        notify(`[模型降级] ${from} 恢复试探失败（仍超限），切回 ${key}，约 ${remainMin} 分钟后再次试探`)
        return
      }
      record(now, from, key, reason ?? (recovered ? 'ban-expired' : 'config-apply'))
      // 同一条目反复试探失败（第 ≥2 轮耗尽回合）后，回升切换静默只记历史，抑制振荡通知
      if (recovered && (toState?.banCount ?? 0) >= 2) {
        log(`[模型切换] ${from} → ${key}（熔断到期回升，第 ${toState?.banCount ?? 0} 轮试探，静默）`)
        return
      }
      const cause = reason === 'threshold' ? '（窗口额度达阈值，主动降级）'
        : reason === 'quota-failover' ? '（套餐超限/余额不足，自动降级）'
        : reason === 'connection-failover' ? '（连接失败，自动切换）'
        : recovered ? '（熔断到期，恢复试探）'
        : ''
      notify(`[模型切换] ${from} → ${key}${cause}`)
    } else if (reason !== undefined) {
      log(`活动目标：${key}`)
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
  lastAppliedKey = bootActive === null ? EMPTY_KEY : entryKey(rt.chain[bootActive])
  if (rt.chain.length > 0) {
    record(bootNow, null, bootActive === null ? null : entryKey(rt.chain[bootActive]), 'boot')
  }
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
        syncActive(now, 'threshold')
      } else {
        persist() // 窗口记账去抖落盘，重启不丢用量（阈值触发时 syncActive 已持久化）
      }
    }
    // 熔断到期/窗口翻转可能已让活动目标回升，统一检测一次
    syncActive(now)
    if (!substituted) return resolved
    const { reasoningEffort: _dropped, ...rest } = resolved
    return { ...rest, provider, model }
  })

  // ── agent/request-error：两类切换签名 → 熔断/标记 + 降级重试 ──
  const failoverRetries = new WeakMap<object, Map<string, number>>()
  events.on('agent/request-error', async (payload, next) => {
    if (payload.signal?.aborted === true) return next()
    const matches = rt.chain.filter((entry) => entry.provider === payload.provider)
    if (matches.length === 0) return next()

    // 配额耗尽（QUOTA/402/正则）→ 长熔断；连接类不可用（TRANSPORT/TIMEOUT/SERVER，
    // 真机实测 "Connection error" 即此族）→ 短标记 + 当轮切换，不走 5 小时熔断窗口
    const quotaEntries = matches.filter((entry) => isQuotaFailure(payload.failure, entry))
    const unavailableEntries = quotaEntries.length === 0
      ? matches.filter((entry) => entry.unavailabilityFailover !== false && isUnavailabilityFailure(payload.failure))
      : []
    if (quotaEntries.length === 0 && unavailableEntries.length === 0) return next()

    const now = Date.now()
    const reason: 'quota-failover' | 'connection-failover' = quotaEntries.length > 0 ? 'quota-failover' : 'connection-failover'
    if (quotaEntries.length > 0) {
      for (const entry of quotaEntries) {
        ban(entry, stateOf(entry), payload.failure, now)
        log(`熔断 ${entryKey(entry)}：${payload.failure.code ?? ''}${payload.failure.status === undefined ? '' : ` (HTTP ${payload.failure.status})`} ${payload.failure.message?.slice(0, 160) ?? ''}`)
      }
    } else {
      for (const entry of unavailableEntries) {
        markUnreachable(stateOf(entry), now)
        log(`连接失败 ${entryKey(entry)}：${payload.failure.code ?? ''} ${payload.failure.message?.slice(0, 160) ?? ''}（${Math.round(UNREACHABLE_TTL_MS / 1000)}s 后自动试探，当轮切换下一可用项）`)
      }
    }
    persist()

    const idx = activeIndex(rt.chain, states, now)
    if (idx === null) {
      syncActive(now, reason)
      return next()
    }
    syncActive(now, reason)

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
      const registry = registrySnapshot()
      const registryKnown = registry.size > 0
      const entries = rt.chain.map((entry) => {
        const state = stateOf(entry)
        // 展示前先 roll 一次，保证展示与判定一致
        isExhausted(entry, state, now)
        const { status, recoverInMs } = entryStatus(entry, state, now)
        const registered = registryKnown ? registry.has(entry.provider) : undefined
        return {
          key: entryKey(entry),
          status,
          ...(recoverInMs !== undefined ? { recoverInMs } : {}),
          ...(entry.maxRequests !== undefined
            ? { windowUsed: state.windowCount, windowMax: entry.maxRequests }
            : {}),
          ...(registered !== undefined ? { providerRegistered: registered } : {}),
          description: describeEntry(entry, state, now),
        }
      })
      const idx = activeIndex(rt.chain, states, now)
      return {
        active: idx === null ? null : entryKey(rt.chain[idx]),
        entries,
        lastAppliedKey,
        history: [...history],
      }
    },
    providers: async () => {
      // 合并两个注册表（registrySnapshot：已注册 id=路由键 / 配置声明含休眠带 displayName），
      // 再逐 provider 异步取模型目录。listModels 对未注册 provider 会抛 LlmError
      //（rejected Promise 形态，同步 try/catch 兜不住），listModelsSafe 逐个 await+捕获——
      // 异常与拒绝都绝不能逃逸出 HTTP 处理器（cordis 升级 fatal / 进程级 unhandled rejection 同样致命）
      const llm = service('llm') as LlmRegistryLike | undefined
      const out: ProviderInfo[] = []
      try {
        for (const [name, info] of registrySnapshot()) {
          out.push({ name, ...info, models: await listModelsSafe(llm, name) })
        }
      } catch {
        // 注册表不可读：返回空列表，设置页退回手动填写
      }
      return { providers: out }
    },
    checkConfig: (next) => {
      // 软警告：provider 不在注册表（已注册 ∪ 配置声明）时保存仍成功，
      // 但请求将无法路由（NO_ADAPTER 不是超限签名，不会触发熔断/降级）——必须让用户当场看到
      const registry = registrySnapshot()
      if (registry.size === 0) return []
      return next.chain
        .filter((entry) => !registry.has(entry.provider))
        .map((entry) => `${entry.provider}/${entry.model}：provider 未注册，请求将无法路由（注册表中不存在此 ID）`)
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
