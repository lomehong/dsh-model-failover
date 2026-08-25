/** 「模型切换」设置页文案（zh/en）。 */
export type FailoverKey =
  | 'nav'
  | 'activeNow'
  | 'noChain'
  | 'chainTitle'
  | 'addEntry'
  | 'moveUp'
  | 'moveDown'
  | 'remove'
  | 'provider'
  | 'model'
  | 'note'
  | 'windowHours'
  | 'maxRequests'
  | 'threshold'
  | 'resetEveryHours'
  | 'rebanBackoffMinutes'
  | 'quotaPattern'
  | 'globalTitle'
  | 'notify'
  | 'maxRetries'
  | 'save'
  | 'saved'
  | 'saveFailed'
  | 'loading'
  | 'statusError'
  | 'usage'
  | 'banned'
  | 'healthy'
  | 'windowHint'

export const zh: Record<FailoverKey, string> = {
  nav: '模型切换',
  activeNow: '当前活动模型',
  noChain: '尚未配置模型链：添加主套餐模型与备选，超限/余额不足时按序自动切换，窗口重置后自动切回。',
  chainTitle: '降级链（按成本优先级从上到下）',
  addEntry: '添加链项',
  moveUp: '上移',
  moveDown: '下移',
  remove: '删除',
  provider: 'Provider',
  model: '模型',
  note: '备注',
  windowHours: '窗口(时)',
  maxRequests: '窗口额度(次)',
  threshold: '阈值',
  resetEveryHours: '恢复周期(时)',
  rebanBackoffMinutes: '退避(分)',
  quotaPattern: '超限正则(可选)',
  globalTitle: '全局选项',
  notify: '切换时通知 IM 主人',
  maxRetries: '单轮降级重试上限',
  save: '保存',
  saved: '已保存并生效',
  saveFailed: '保存失败',
  loading: '加载中…',
  statusError: '状态获取失败',
  usage: '窗口用量',
  banned: '已熔断',
  healthy: '正常',
  windowHint: '窗口与额度都填 >0 才启用主动切换；只填恢复周期则为纯被动降级',
}

export const en: Record<FailoverKey, string> = {
  nav: 'Model Failover',
  activeNow: 'Active model',
  noChain: 'No chain configured yet. Add your plan model and fallbacks; quota exhaustion switches automatically and resets switch back.',
  chainTitle: 'Failover chain (cost priority, top first)',
  addEntry: 'Add entry',
  moveUp: 'Up',
  moveDown: 'Down',
  remove: 'Remove',
  provider: 'Provider',
  model: 'Model',
  note: 'Note',
  windowHours: 'Window (h)',
  maxRequests: 'Quota (req)',
  threshold: 'Threshold',
  resetEveryHours: 'Reset every (h)',
  rebanBackoffMinutes: 'Backoff (min)',
  quotaPattern: 'Quota regex (optional)',
  globalTitle: 'Global options',
  notify: 'Notify IM owner on switch',
  maxRetries: 'Max failover retries per turn',
  save: 'Save',
  saved: 'Saved and applied',
  saveFailed: 'Save failed',
  loading: 'Loading…',
  statusError: 'Failed to load status',
  usage: 'Window usage',
  banned: 'Banned',
  healthy: 'Healthy',
  windowHint: 'Both window and quota > 0 enable proactive switching; otherwise passive failover only',
}
