/**
 * 设置界面 HTTP API（webServer 在位时注册；同源回环访问，与宿主威胁模型一致）。
 *
 * - GET  /model-failover/api/config    当前生效配置
 * - PUT  /model-failover/api/config    整节保存（经 settings 服务，热生效）
 * - GET  /model-failover/api/status    链条实时状态（活动目标/熔断/窗口用量，结构化）
 * - GET  /model-failover/api/providers provider 及其模型枚举（设置页自动补全候选）
 */
import type { Context } from '@deepseek-ai/cordis'
import { normalizeConfigInput, type FailoverConfig } from './index.ts'
import type { EntryStatus } from './state.ts'

/** provider 及其模型枚举（UI 自动补全候选）。 */
export interface ProviderInfo {
  name: string
  displayName?: string
  models: string[]
}

/** dsh llm 服务的最小结构视图（对齐 dsh-llm 真实契约；字段可选以容忍宿主版本漂移）。
 *  - listProviders(): 同步，仅含已注册（adapter 激活）的 provider，{id: 路由键, name: 展示名}
 *  - listConfigurableProviders(): 同步，含休眠的配置声明 provider，带 displayName
 *  - listModels(provider): 异步返回 LlmModelInfo[]（{provider,id,name,...}），未注册 provider 抛 LlmError */
export interface LlmRegistryLike {
  listProviders?: () => Array<{ id?: string; name?: string }>
  listConfigurableProviders?: () => Array<{ provider?: string; displayName?: string }>
  listModels?: (provider: string) => Promise<unknown>
}

/** 异步枚举单个 provider 的模型目录，字符串/对象形态统一取 id 并去重。
 *  未注册/休眠 provider 的抛错与拒绝一律吞掉返回空列表。关键约束：异常与 Promise
 *  拒绝都绝不能逃逸出 HTTP 处理器——cordis 会把它升级为 fatal 杀进程（实测）。 */
export async function listModelsSafe(llm: LlmRegistryLike | undefined, provider: string): Promise<string[]> {
  try {
    const raw = await llm?.listModels?.(provider)
    if (!Array.isArray(raw)) return []
    const out: string[] = []
    for (const item of raw) {
      const id = typeof item === 'string'
        ? item
        : item !== null && typeof item === 'object'
          ? (item as { id?: unknown }).id ?? (item as { name?: unknown }).name
          : undefined
      const s = typeof id === 'string' ? id.trim() : ''
      if (s !== '') out.push(s)
    }
    return [...new Set(out)]
  } catch {
    return []
  }
}

/** 切换原因（结构化，UI 侧本地化展示）。 */
export type HistoryReason =
  | 'boot'                // 启动对齐
  | 'quota-failover'      // 超限被动降级
  | 'threshold'           // 窗口阈值主动降级
  | 'connection-failover' // 连接类失败（TRANSPORT/TIMEOUT/SERVER）切换
  | 'ban-expired'         // 熔断到期回升（恢复试探）
  | 'probe-failed'        // 恢复试探失败，切回
  | 'all-exhausted'       // 全链耗尽
  | 'all-recovered'       // 全链耗尽后恢复
  | 'config-apply'        // 配置变更引起的目标变化

/** 一次活动目标变化（环形缓冲，内存态）。 */
export interface SwitchEvent {
  at: number
  from: string | null
  to: string | null
  reason: HistoryReason
}

export interface StatusProvider {
  config: () => FailoverConfig
  states: () => {
    active: string | null
    lastAppliedKey: string | null
    entries: Array<{
      key: string
      status: EntryStatus
      /** banned/proactive：距恢复试探/窗口翻转的毫秒数。 */
      recoverInMs?: number
      /** 配置了窗口记账的条目：当前窗口用量。 */
      windowUsed?: number
      windowMax?: number
      /** provider 是否存在于 llm 注册表（已注册 ∪ 配置声明）。注册表不可读/为空时缺省（未知，不告警）。 */
      providerRegistered?: boolean
      /** 后端摘要（IM 通知语言），UI 仅作 tooltip。 */
      description: string
    }>
    history: SwitchEvent[]
  }
  providers: () => Promise<{ providers: ProviderInfo[] }>
  replaceConfig: (next: FailoverConfig) => Promise<void>
  /** 保存前检查：返回人读警告列表（如未注册 provider）；空数组 = 无警告。 */
  checkConfig: (next: FailoverConfig) => string[]
}

interface ReqLike {
  method?: string
  headers: Record<string, string | string[] | undefined>
  on: (event: string, cb: (chunk?: Buffer) => void) => void
}

interface ResLike {
  writeHead: (status: number, headers: Record<string, string>) => void
  end: (body: string) => void
}

interface WebServerLike {
  register: (route: { kind: 'exact'; path: string; handler: (req: ReqLike, res: ResLike) => void | Promise<void> }) => () => void
}

/** webServer 可选注入 + effect 清理的最小结构视图。 */
interface ScopedCtx {
  webServer: WebServerLike
  effect: (fn: () => () => void) => void
}

/** 配置是小型 JSON，超限直接拒绝（防异常请求撑爆内存）。 */
const MAX_BODY_BYTES = 1024 * 1024

function readBody(req: ReqLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk) => {
      if (chunk === undefined) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 1MB 上限'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ResLike, status: number, payload: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

/** 跨站写入防护：带 Origin 的请求必须同源（浏览器 PUT fetch 亦带 Origin，须匹配）。 */
function sameOrigin(req: ReqLike): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(String(origin)).host === host
  } catch {
    return false
  }
}

export function registerFailoverApi(ctx: Context, provider: StatusProvider, log: (line: string) => void): void {
  ;(ctx as unknown as { inject: (names: string[], fn: (scoped: unknown) => void) => void }).inject(['webServer'], (scoped: unknown) => {
    const web = (scoped as unknown as ScopedCtx)
    const disposers: Array<() => void> = []

    // 统一防逃逸包装：处理器任何异常/拒绝都拦在 handler 内转 500——
    // 逃逸到 webserver 的异常会被 cordis 升级为 fatal 杀死整个进程（实测）
    const safe = (handler: (req: ReqLike, res: ResLike) => void | Promise<void>): ((req: ReqLike, res: ResLike) => Promise<void>) => {
      return async (req, res) => {
        try {
          await handler(req, res)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log(`HTTP 处理器异常：${message}`)
          try { sendJson(res, 500, { ok: false, error: message }) } catch { /* 响应头已发出 */ }
        }
      }
    }

    disposers.push(web.webServer.register({ kind: 'exact', path: '/model-failover/api/config', handler: safe(async (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, config: provider.config() })
        return
      }
      if (req.method !== 'PUT') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (!sameOrigin(req)) {
        sendJson(res, 403, { ok: false, error: 'cross-origin denied' })
        return
      }
      try {
        const body = await readBody(req)
        const parsed = normalizeConfigInput(JSON.parse(body))
        await provider.replaceConfig(parsed)
        // 保存成功但配置存疑（如未注册 provider）时附带警告；保存本身始终成功
        const warnings = provider.checkConfig(parsed)
        sendJson(res, 200, { ok: true, config: parsed, ...(warnings.length > 0 ? { warnings } : {}) })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`配置保存失败：${message}`)
        sendJson(res, 400, { ok: false, error: message })
      }
    }) }))

    disposers.push(web.webServer.register({ kind: 'exact', path: '/model-failover/api/status', handler: safe((_req, res) => {
      sendJson(res, 200, { ok: true, status: provider.states() })
    }) }))

    disposers.push(web.webServer.register({ kind: 'exact', path: '/model-failover/api/providers', handler: safe(async (_req, res) => {
      sendJson(res, 200, { ok: true, ...(await provider.providers()) })
    }) }))

    web.effect(() => () => {
      for (const dispose of disposers) dispose()
    })
  })
}
