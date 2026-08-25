/**
 * 设置界面 HTTP API（webServer 在位时注册；同源回环访问，与宿主威胁模型一致）。
 *
 * - GET  /model-failover/api/config    当前生效配置
 * - PUT  /model-failover/api/config    整节保存（经 settings 服务，热生效）
 * - GET  /model-failover/api/status    链条实时状态（活动目标/熔断/窗口用量）
 * - GET  /model-failover/api/providers 可选的 provider/model 枚举（datalist 候选）
 */
import type { Context } from '@deepseek-ai/cordis'
import { normalizeConfigInput, type FailoverConfig } from './index.ts'
import type { EntryState } from './state.ts'

export interface StatusProvider {
  config: () => FailoverConfig
  states: () => {
    active: string | null
    lastAppliedKey: string | null
    entries: Array<{ key: string; state: EntryState; description: string }>
  }
  providers: () => { providers: string[]; models: Record<string, string[]> }
  replaceConfig: (next: FailoverConfig) => Promise<void>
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

function readBody(req: ReqLike): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => { if (chunk !== undefined) chunks.push(chunk) })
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

    disposers.push(web.webServer.register({ kind: 'exact', path: '/model-failover/api/config', handler: async (req, res) => {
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
        sendJson(res, 200, { ok: true, config: parsed })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`配置保存失败：${message}`)
        sendJson(res, 400, { ok: false, error: message })
      }
    } }))

    disposers.push(web.webServer.register({ kind: 'exact', path: '/model-failover/api/status', handler: (_req, res) => {
      try {
        sendJson(res, 200, { ok: true, status: provider.states() })
      } catch (error) {
        // 任何异常都不得逃逸到 webserver（会被 cordis 视为 fatal 杀进程）
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    } }))

    disposers.push(web.webServer.register({ kind: 'exact', path: '/model-failover/api/providers', handler: (_req, res) => {
      try {
        sendJson(res, 200, { ok: true, ...provider.providers() })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    } }))

    web.effect(() => () => {
      for (const dispose of disposers) dispose()
    })
  })
}
