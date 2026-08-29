/**
 * 模型降级状态机（纯函数，可单测）。
 *
 * 两种「耗尽」来源：
 * - 被动熔断：请求失败命中超限签名 → bannedAt/unbanAt，退避按耗尽回合叠加
 *   （见 ban() 的回合判定：未到期重复熔断，或恢复试探宽限期内再超限为同一回合）
 * - 主动耗尽：窗口记账达到阈值 → proactiveUntil 窗口翻转时刻
 *
 * 活动目标 = 链上首个未耗尽项；全部耗尽时返回 null（放行原始请求，由调用方通知）。
 */

/** 链条目配置（见 README；duration 均为毫秒）。 */
export interface ChainEntry {
  provider: string
  model: string
  /** 套餐窗口长度（毫秒）；配置后启用主动记账。 */
  windowMs?: number
  /** 窗口内请求额度；与 windowMs 搭配用于主动提前切换。 */
  maxRequests?: number
  /** 主动切换阈值（0~1，默认 0.9）。 */
  threshold?: number
  /** 无 Retry-After 时的熔断恢复周期（毫秒，默认 5 小时）。 */
  resetEveryMs?: number
  /** 重熔断退避增量（毫秒，默认 30 分钟）。 */
  rebanBackoffMs?: number
  /** 连接类失败（TRANSPORT/TIMEOUT/SERVER）是否触发切换（默认开启）。 */
  unavailabilityFailover?: boolean
  /** 额外的超限消息正则（source，对 failure.message 匹配）。 */
  quotaPattern?: string
  /** 条目备注（显示用）。 */
  note?: string
}

/** 单个链条目的运行时状态。 */
export interface EntryState {
  /** 连续熔断次数（同一耗尽回合内叠加，回合判定见 ban()）。 */
  banCount: number
  /** 最近一次熔断时刻。 */
  bannedAt?: number
  /** 熔断解除时刻（bannedAt + retryAfter/resetEvery + 退避）。 */
  unbanAt?: number
  /** 上次熔断到期被观察（恢复试探放行）的时刻；ban() 用它判定重熔断是否属于同一耗尽回合。 */
  lastUnbanAt?: number
  /** 当前记账窗口锚点（窗口内首个请求时刻）。 */
  windowAnchor?: number
  /** 当前窗口内已用请求数。 */
  windowCount: number
  /** 主动耗尽截止时刻（窗口翻转即失效）。 */
  proactiveUntil?: number
  /** 连接类失败标记截止时刻（短 TTL，到期即自动试探，区别于配额熔断的长窗口）。 */
  unavailableUntil?: number
}

/** 失败快照（dsh agent/request-error 的 failure 子集）。 */
export interface FailureLike {
  code?: string
  message?: string
  status?: number
  providerRetryAfterMs?: number
}

export const DEFAULT_RESET_EVERY_MS = 5 * 60 * 60 * 1000
export const DEFAULT_REBAN_BACKOFF_MS = 30 * 60 * 1000
export const DEFAULT_THRESHOLD = 0.9

/** 恢复试探宽限：熔断到期后这么快又超限，视为同一耗尽回合（试探失败），退避继续叠加。
 *  到期观察与试探是同一个请求，试探失败总在宽限期内返回；正常服务一段时间后再超限
 *  则必然超出宽限，视为新回合。 */
export const PROBE_GRACE_MS = 60_000

/** quotaPattern 长度上限：正则匹配的是第三方端点的错误文案（半外部输入），
 *  限制长度以规避灾难性回溯把事件循环挂死。 */
export const QUOTA_PATTERN_MAX_LENGTH = 200

/** 连接类失败标记时长：短 TTL（连不上 ≠ 套餐耗尽，不该背上 5 小时熔断窗口）。
 *  到期后下一个真实请求即试探，成功则无感恢复，失败则重新标记。 */
export const UNREACHABLE_TTL_MS = 60_000

/** 不可用签名：dsh 稳定码（pi-ai 归一化，见 dsh-llm DEFAULT_RETRYABLE_CODES 词表——
 *  "Connection error" → TRANSPORT，超时 → TIMEOUT，5xx → SERVER）+ 窄口径 message 兜底。
 *  刻意不含 RATE_LIMIT（同模型瞬时限流归 dsh-llm-retry，维持错误分类学分工）。 */
export function isUnavailabilityFailure(failure: FailureLike): boolean {
  const code = failure.code ?? ''
  if (code === 'TRANSPORT' || code === 'TIMEOUT' || code === 'SERVER') return true
  if (code === 'QUOTA' || code === 'RATE_LIMIT') return false
  // 兜底：宿主未归一化的传输层文案（窄口径，避免误伤配额类文案）
  return /\bconnection\b|\bnetwork\b|\bsocket\b|\bfetch failed\b|\btimed? ?out\b|\bECONN[A-Z]+\b/i.test(failure.message ?? '')
}

/** 标记条目连接不可用（短 TTL）。返回 unavailableUntil。 */
export function markUnreachable(state: EntryState, now: number): number {
  state.unavailableUntil = now + UNREACHABLE_TTL_MS
  return state.unavailableUntil
}

export function entryKey(entry: ChainEntry): string {
  return `${entry.provider}/${entry.model}`
}

export function initialStates(chain: readonly ChainEntry[]): Map<string, EntryState> {
  const states = new Map<string, EntryState>()
  for (const entry of chain) states.set(entryKey(entry), { banCount: 0, windowCount: 0 })
  return states
}

/** 超限判定：QUOTA 稳定码 / HTTP 402 / 条目自定义正则。 */
export function isQuotaFailure(failure: FailureLike, entry: ChainEntry): boolean {
  if (failure.code === 'QUOTA') return true
  if (failure.status === 402) return true
  const pattern = entry.quotaPattern
  if (pattern !== undefined && pattern !== '' && pattern.length <= QUOTA_PATTERN_MAX_LENGTH) {
    try {
      if (new RegExp(pattern, 'i').test(failure.message ?? '')) return true
    } catch {
      // 非法正则按不匹配处理
    }
  }
  return false
}

/** 窗口翻转检查：锚点过期则归零（含主动耗尽解除）。返回是否发生了翻转。 */
export function rollWindow(entry: ChainEntry, state: EntryState, now: number): boolean {
  if (entry.windowMs === undefined) return false
  if (state.windowAnchor === undefined) return false
  if (now - state.windowAnchor < entry.windowMs) return false
  delete state.windowAnchor
  state.windowCount = 0
  delete state.proactiveUntil
  return true
}

/** 该条目当前是否处于耗尽态（熔断中/主动耗尽中/连接不可用中）。先做窗口翻转再判定。 */
export function isExhausted(entry: ChainEntry, state: EntryState, now: number): boolean {
  rollWindow(entry, state, now)
  if (state.bannedAt !== undefined && state.unbanAt !== undefined && now < state.unbanAt) return true
  // 熔断已到期：视为恢复试探放行。记录观察时刻供 ban() 判定耗尽回合；
  // banCount 不在此清零——到期 ≠ 恢复，只有正常服务超过宽限期后的新超限才算新回合
  if (state.bannedAt !== undefined && state.unbanAt !== undefined && now >= state.unbanAt) {
    delete state.bannedAt
    delete state.unbanAt
    state.lastUnbanAt = now
  }
  if (state.proactiveUntil !== undefined && now < state.proactiveUntil) return true
  if (state.unavailableUntil !== undefined) {
    if (now < state.unavailableUntil) return true
    delete state.unavailableUntil // 短 TTL 到期：下一个真实请求即试探
  }
  return false
}

/** 首个未耗尽条目下标；全链耗尽返回 null。 */
export function activeIndex(
  chain: readonly ChainEntry[],
  states: Map<string, EntryState>,
  now: number,
): number | null {
  for (let i = 0; i < chain.length; i++) {
    const state = states.get(entryKey(chain[i]))
    if (state === undefined) continue
    if (!isExhausted(chain[i], state, now)) return i
  }
  return null
}

/** 熔断一个条目（被动超限）。返回本次 unbanAt。
 *
 *  退避按「耗尽回合」叠加（banCount 决定叠加量）：
 *  - 熔断未到期又失败（全链耗尽放行路径）：同一回合，继续叠加
 *  - 到期后 PROBE_GRACE_MS 内又超限（试探失败，到期观察与试探是同一请求）：同一回合
 *  - 正常服务/闲置超过宽限期后再超限：全新回合，从基础周期起算
 */
export function ban(
  entry: ChainEntry,
  state: EntryState,
  failure: FailureLike | undefined,
  now: number,
): number {
  const stillBanned = state.bannedAt !== undefined && state.unbanAt !== undefined && now < state.unbanAt
  const failedProbe = !stillBanned
    && state.lastUnbanAt !== undefined
    && now - state.lastUnbanAt <= PROBE_GRACE_MS
  if (!stillBanned && !failedProbe) state.banCount = 0
  state.banCount += 1
  state.bannedAt = now
  const base = failure?.providerRetryAfterMs
    ?? entry.resetEveryMs
    ?? DEFAULT_RESET_EVERY_MS
  const backoff = entry.rebanBackoffMs ?? DEFAULT_REBAN_BACKOFF_MS
  // 连续熔断每次多等一个退避增量；首熔断（banCount=1）不叠加
  state.unbanAt = now + base + backoff * (state.banCount - 1)
  return state.unbanAt
}

/** 记一次请求（仅对配置了窗口的条目有意义）。返回是否触发主动耗尽。 */
export function countRequest(entry: ChainEntry, state: EntryState, now: number): boolean {
  if (entry.windowMs === undefined) return false
  rollWindow(entry, state, now)
  if (state.windowAnchor === undefined) state.windowAnchor = now
  state.windowCount += 1
  if (entry.maxRequests === undefined) return false
  if (state.proactiveUntil !== undefined) return false
  const threshold = entry.threshold ?? DEFAULT_THRESHOLD
  const budget = Math.max(1, Math.floor(entry.maxRequests * threshold))
  if (state.windowCount >= budget) {
    // 主动耗尽持续到窗口翻转（锚点 + windowMs）
    state.proactiveUntil = state.windowAnchor + entry.windowMs!
    return true
  }
  return false
}

/** 条目瞬时状态（状态 API / UI 徽标用；结构化，避免前端嗅探展示文案）。 */
export type EntryStatus = 'healthy' | 'banned' | 'proactive' | 'unreachable'

/** 当前瞬时状态与剩余时长。须在 rollWindow/isExhausted 之后调用（本函数不做翻转）。 */
export function entryStatus(
  entry: ChainEntry,
  state: EntryState,
  now: number,
): { status: EntryStatus; recoverInMs?: number } {
  if (state.bannedAt !== undefined && state.unbanAt !== undefined && now < state.unbanAt) {
    return { status: 'banned', recoverInMs: state.unbanAt - now }
  }
  if (state.proactiveUntil !== undefined && now < state.proactiveUntil) {
    return { status: 'proactive', recoverInMs: state.proactiveUntil - now }
  }
  if (state.unavailableUntil !== undefined && now < state.unavailableUntil) {
    return { status: 'unreachable', recoverInMs: state.unavailableUntil - now }
  }
  return { status: 'healthy' }
}

/** 当前展示用摘要（日志/IM 通知）。 */
export function describeEntry(entry: ChainEntry, state: EntryState, now: number): string {
  const key = entryKey(entry)
  const { status, recoverInMs } = entryStatus(entry, state, now)
  if (status === 'banned' && recoverInMs !== undefined) {
    const remainMin = Math.ceil(recoverInMs / 60000)
    return `${key} 熔断中（约 ${remainMin} 分钟后恢复试探）`
  }
  if (status === 'proactive' && recoverInMs !== undefined) {
    const remainMin = Math.ceil(recoverInMs / 60000)
    return `${key} 已达阈值（约 ${remainMin} 分钟后窗口翻转恢复）`
  }
  if (status === 'unreachable' && recoverInMs !== undefined) {
    const remainSec = Math.max(1, Math.ceil(recoverInMs / 1000))
    return `${key} 连接失败（约 ${remainSec} 秒后自动试探）`
  }
  if (entry.maxRequests !== undefined) {
    return `${key} 正常（窗口已用 ${state.windowCount}/${entry.maxRequests}）`
  }
  return `${key} 正常`
}
