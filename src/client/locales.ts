/** 「模型切换」设置页文案（zh/en）。{x} 占位符由 UI 侧 fmt() 插值。 */
export type FailoverKey =
  | 'nav'
  | 'activeNow'
  | 'activeUnset'
  | 'activeExhausted'
  | 'autoRefresh'
  | 'chainTitle'
  | 'dirty'
  | 'modePlan'
  | 'modePayg'
  | 'provider'
  | 'model'
  | 'note'
  | 'windowHours'
  | 'maxRequests'
  | 'threshold'
  | 'resetEveryHours'
  | 'rebanBackoffMinutes'
  | 'quotaPattern'
  | 'unregisteredProvider'
  | 'saveWarnings'
  | 'hintPlan'
  | 'hintHalf'
  | 'hintPayg'
  | 'hintReban'
  | 'addFromRegistry'
  | 'addManual'
  | 'inChain'
  | 'noModels'
  | 'noProvidersHint'
  | 'noChain'
  | 'globalTitle'
  | 'notify'
  | 'maxRetries'
  | 'save'
  | 'saved'
  | 'saveFailed'
  | 'discard'
  | 'loading'
  | 'statusError'
  | 'historyTitle'
  | 'histQuota'
  | 'histThreshold'
  | 'histConnection'
  | 'histExpired'
  | 'histProbe'
  | 'histExhausted'
  | 'histRecovered'
  | 'histConfig'
  | 'histBoot'
  | 'banned'
  | 'quotaReached'
  | 'unreachable'
  | 'healthy'

export const zh: Record<FailoverKey, string> = {
  nav: '模型切换',
  activeNow: '当前活动模型',
  activeUnset: '未配置降级链',
  activeExhausted: '全链耗尽',
  autoRefresh: '每 5 秒自动刷新',
  chainTitle: '降级链（按成本优先级，从上到下）',
  dirty: '有未保存更改',
  modePlan: '套餐窗口',
  modePayg: '按量兜底',
  provider: 'Provider',
  model: '模型',
  note: '备注',
  windowHours: '窗口（小时）',
  maxRequests: '窗口额度（次）',
  threshold: '阈值（%）',
  resetEveryHours: '恢复周期（小时）',
  rebanBackoffMinutes: '退避增量（分钟）',
  quotaPattern: '超限正则（可选）',
  unregisteredProvider: 'provider 未注册，请求将无法路由（对照已注册列表修正 ID）',
  saveWarnings: '警告',
  hintPlan: '窗口 {h} 小时内约 {n} 次（{p}%）后提前切换',
  hintHalf: '窗口与额度需同时大于 0，主动切换才生效（当前仅被动降级）',
  hintPayg: '按量兜底：不做主动记账，超限后被动降级',
  hintReban: '超限熔断 {h} 小时后恢复试探，重熔断每次多等 {m} 分钟',
  addFromRegistry: '从已注册模型添加（点击加入链尾，策略自动填充）',
  addManual: '手动添加',
  inChain: '已在链中',
  noModels: '未枚举到该 provider 的模型，请手动填写',
  noProvidersHint: '未枚举到已注册 provider，可手动添加链项（provider 本体在 llm-pi-ai / 内置适配器中配置）',
  noChain: '尚未配置模型链：从下方已注册模型点击添加，超限/余额不足时按序自动切换，窗口重置后自动切回。',
  globalTitle: '全局选项',
  notify: '切换时通知 IM 主人',
  maxRetries: '单轮降级重试上限',
  save: '保存',
  saved: '已保存并生效',
  saveFailed: '保存失败',
  discard: '放弃更改',
  loading: '加载中…',
  statusError: '状态获取失败',
  historyTitle: '最近切换',
  histQuota: '套餐超限降级',
  histThreshold: '窗口阈值主动降级',
  histConnection: '连接失败切换',
  histExpired: '熔断到期回升',
  histProbe: '恢复试探失败',
  histExhausted: '全链耗尽',
  histRecovered: '全链耗尽恢复',
  histConfig: '配置变更',
  histBoot: '启动对齐',
  banned: '已熔断',
  quotaReached: '已达阈值',
  unreachable: '连接异常',
  healthy: '正常',
}

export const en: Record<FailoverKey, string> = {
  nav: 'Model Failover',
  activeNow: 'Active model',
  activeUnset: 'No chain configured',
  activeExhausted: 'All models exhausted',
  autoRefresh: 'Auto-refreshes every 5s',
  chainTitle: 'Failover chain (cost priority, top first)',
  dirty: 'Unsaved changes',
  modePlan: 'Plan window',
  modePayg: 'Pay-as-you-go',
  provider: 'Provider',
  model: 'Model',
  note: 'Note',
  windowHours: 'Window (h)',
  maxRequests: 'Quota (req)',
  threshold: 'Threshold (%)',
  resetEveryHours: 'Reset every (h)',
  rebanBackoffMinutes: 'Backoff step (min)',
  quotaPattern: 'Quota regex (optional)',
  unregisteredProvider: 'Unregistered provider; requests will not route (fix the ID against the registered list)',
  saveWarnings: 'Warnings',
  hintPlan: 'Switch early after ~{n} requests ({p}%) within the {h}h window',
  hintHalf: 'Set both window and quota > 0 to enable proactive switching (passive-only now)',
  hintPayg: 'Pay-as-you-go: no proactive accounting, passive failover only',
  hintReban: 'Ban lifts after {h}h; each re-ban waits +{m} min',
  addFromRegistry: 'Add from registered models (click to append, strategy auto-filled)',
  addManual: 'Add manually',
  inChain: 'Already in chain',
  noModels: 'No models enumerated for this provider; type manually',
  noProvidersHint: 'No registered providers enumerated; add entries manually (providers are configured in llm-pi-ai / built-in adapters)',
  noChain: 'No chain configured yet. Add entries from registered models below; quota exhaustion switches automatically and resets switch back.',
  globalTitle: 'Global options',
  notify: 'Notify IM owner on switch',
  maxRetries: 'Max failover retries per turn',
  save: 'Save',
  saved: 'Saved and applied',
  saveFailed: 'Save failed',
  discard: 'Discard changes',
  loading: 'Loading…',
  statusError: 'Failed to load status',
  historyTitle: 'Recent switches',
  histQuota: 'Quota failover',
  histThreshold: 'Proactive (threshold)',
  histConnection: 'Connection failover',
  histExpired: 'Ban expired',
  histProbe: 'Recovery probe failed',
  histExhausted: 'All exhausted',
  histRecovered: 'Recovered from exhaustion',
  histConfig: 'Config change',
  histBoot: 'Boot alignment',
  banned: 'Banned',
  quotaReached: 'Threshold hit',
  unreachable: 'Unreachable',
  healthy: 'Healthy',
}
