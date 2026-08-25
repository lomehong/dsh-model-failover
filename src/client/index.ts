/**
 * dsh-model-failover 客户端插件：在 设置 → 插件 区注册「模型切换」Tab。
 * 链编辑器 + 实时状态（活动模型/熔断/窗口用量），经插件 HTTP API 读写。
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: 拉入设置页与插槽的类型合并
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { FailoverSettingsTab } from './FailoverSettingsTab.tsx'
import { en, zh, type FailoverKey } from './locales.ts'

export const inject = ['slots', 'locale']

const NS = 'model-failover'

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'model-failover: copy dictionaries')
  const t = ctx.locale.bind(NS) as (key: FailoverKey) => string

  ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
    name: 'settings.plugins.tab',
    id: 'model-failover',
    order: 20,
    label: () => t('nav'),
    locale: NS,
    inject: () => ({ t: (key: FailoverKey) => t(key) }),
  }, FailoverSettingsTab))
}
