/**
 * 「模型切换」设置页：链编辑器 + 实时状态。
 * - 从已注册 provider/model 一键建链，策略自动填充（5h 套餐窗口 + 90% 阈值 + 5h 恢复 + 30m 退避）
 * - 每条链项：内联状态徽标（5s 轮询）、套餐窗口/按量兜底模式切换、自然语言策略摘要
 * - 脏状态跟踪（未保存标识 / 放弃更改）；颜色接入 dsw-alias 设计令牌，自动适配明暗主题
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ChangeEvent } from 'react'
import type { FailoverKey } from './locales.ts'

export interface FailoverSettingsTabInjected {
  t: (key: FailoverKey) => string
}

interface ChainItem {
  provider: string
  model: string
  windowHours: number
  maxRequests: number
  threshold: number
  resetEveryHours: number
  rebanBackoffMinutes: number
  quotaPattern: string
  note: string
}

interface FailoverConfigDto {
  chain: ChainItem[]
  notify: boolean
  maxFailoverRetriesPerTurn: number
}

interface StatusEntryDto {
  key: string
  status: 'healthy' | 'banned' | 'proactive' | 'unreachable'
  recoverInMs?: number
  windowUsed?: number
  windowMax?: number
  providerRegistered?: boolean
  description: string
}

interface StatusDto {
  active: string | null
  entries: StatusEntryDto[]
  history?: Array<{ at: number; from: string | null; to: string | null; reason: string }>
}

interface ProviderInfoDto {
  name: string
  displayName?: string
  models: string[]
}

const c = {
  text: 'var(--dsw-alias-label-primary, #1f2329)',
  textSecondary: 'var(--dsw-alias-label-secondary, #4e5969)',
  bgBase: 'var(--dsw-alias-bg-base, #ffffff)',
  bgLayer: 'var(--dsw-alias-bg-layer-1, #f7f8fa)',
  border: 'var(--dsw-alias-separator-primary, #e5e6eb)',
  accent: 'var(--dsw-alias-state-business-primary, #3370ff)',
  accentBg: 'var(--dsw-alias-state-business-primary-bg-hover, rgba(51,112,255,.08))',
  ok: 'var(--dsw-alias-state-success-primary, #00b42a)',
  warn: 'var(--dsw-alias-state-warning-primary, #ff7d00)',
  error: 'var(--dsw-alias-state-error-primary, #f53f3f)',
}

const inputStyle: CSSProperties = {
  padding: '4px 8px', borderRadius: 6, border: `1px solid ${c.border}`,
  background: c.bgBase, color: c.text, fontSize: 13, minWidth: 0, width: '100%',
}
const numInputStyle: CSSProperties = { ...inputStyle, maxWidth: 130 }
const btnStyle: CSSProperties = {
  padding: '4px 10px', borderRadius: 6, border: `1px solid ${c.border}`,
  background: c.bgBase, color: c.textSecondary, fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
}
const primaryBtn: CSSProperties = {
  ...btnStyle, background: c.accent, color: '#fff', border: 'none', fontWeight: 600, padding: '6px 22px', fontSize: 13,
}
const chipBtn: CSSProperties = {
  ...btnStyle, borderRadius: 999, padding: '3px 12px', color: c.text,
}
const statusChipStyle = (warn: boolean): CSSProperties => ({
  padding: '2px 10px', borderRadius: 999, fontSize: 12, whiteSpace: 'nowrap',
  border: `1px solid ${warn ? c.warn : c.ok}`, color: warn ? c.warn : c.ok, background: c.bgBase,
})
const segStyle = (on: boolean): CSSProperties => ({
  padding: '4px 12px', fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
  border: `1px solid ${on ? c.accent : c.border}`,
  background: on ? c.accent : c.bgBase, color: on ? '#fff' : c.textSecondary,
})
const fieldLabel: CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 3, color: c.textSecondary, fontSize: 12,
}

/** 新链项策略默认值：5h 滚动窗口是主流 Coding Plan（智谱/Claude/Codex 等）的常见长度；
 *  额度留 0 由用户按套餐填写（与窗口同时 >0 才启用主动切换，摘要里会提示）。 */
function strategyDefaults(): ChainItem {
  return {
    provider: '', model: '', windowHours: 5, maxRequests: 0, threshold: 0.9,
    resetEveryHours: 5, rebanBackoffMinutes: 30, quotaPattern: '', note: '',
  }
}

/** {x} 占位符插值（文案表保持纯字符串）。 */
function fmt(tpl: string, vars: Record<string, string | number>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''))
}

/** 数字去尾零：5 → "5"，0.5 → "0.5"。 */
function numText(n: number): string {
  return String(Math.round(n * 100) / 100)
}

/** 套餐窗口模式：窗口/额度任一 >0 即视为套餐模式（两者同时 >0 才真正启用主动记账）。 */
function isPlanMode(item: ChainItem): boolean {
  return item.windowHours > 0 || item.maxRequests > 0
}

/** 自然语言策略摘要：让每个条目的行为无需换算即可核对。 */
function strategySummary(item: ChainItem, t: (key: FailoverKey) => string): string {
  const parts: string[] = []
  if (item.windowHours > 0 && item.maxRequests > 0) {
    const budget = Math.max(1, Math.floor(item.maxRequests * item.threshold))
    parts.push(fmt(t('hintPlan'), { h: numText(item.windowHours), n: budget, p: Math.round(item.threshold * 100) }))
  } else if (isPlanMode(item)) {
    parts.push(t('hintHalf'))
  } else {
    parts.push(t('hintPayg'))
  }
  parts.push(fmt(t('hintReban'), { h: numText(item.resetEveryHours), m: item.rebanBackoffMinutes }))
  return parts.join('；')
}

function StatusChip({ st, t }: { st: StatusEntryDto; t: (key: FailoverKey) => string }): React.ReactElement {
  const remainMin = st.recoverInMs !== undefined ? Math.max(1, Math.ceil(st.recoverInMs / 60000)) : undefined
  const remainSec = st.recoverInMs !== undefined ? Math.max(1, Math.ceil(st.recoverInMs / 1000)) : undefined
  const head = st.status === 'banned' ? t('banned')
    : st.status === 'proactive' ? t('quotaReached')
    : st.status === 'unreachable' ? t('unreachable')
    : t('healthy')
  const parts = [head]
  if (st.windowUsed !== undefined && st.windowMax !== undefined) parts.push(`${st.windowUsed}/${st.windowMax}`)
  if (st.status === 'unreachable' && remainSec !== undefined) parts.push(`${remainSec}s`)
  else if (remainMin !== undefined) parts.push(`${remainMin}min`)
  return <span style={statusChipStyle(st.status !== 'healthy')} title={st.description}>{parts.join(' · ')}</span>
}

/** 切换原因 → 本地化文案。 */
const reasonKey: Record<string, FailoverKey> = {
  'quota-failover': 'histQuota',
  threshold: 'histThreshold',
  'connection-failover': 'histConnection',
  'ban-expired': 'histExpired',
  'probe-failed': 'histProbe',
  'all-exhausted': 'histExhausted',
  'all-recovered': 'histRecovered',
  'config-apply': 'histConfig',
  boot: 'histBoot',
}

export function FailoverSettingsTab({ t }: FailoverSettingsTabInjected): React.ReactElement {
  const [config, setConfig] = useState<FailoverConfigDto | undefined>(undefined)
  const [status, setStatus] = useState<StatusDto | undefined>(undefined)
  const [providerInfos, setProviderInfos] = useState<ProviderInfoDto[]>([])
  const [message, setMessage] = useState<{ ok: boolean; text: string } | undefined>(undefined)
  const [saveWarnings, setSaveWarnings] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const baselineRef = useRef('')

  const pollStatus = useCallback((): void => {
    void fetch('/model-failover/api/status').then(r => r.json()).then((d: { ok: boolean; status?: StatusDto }) => {
      if (d.ok && d.status !== undefined) setStatus(d.status)
    }).catch(() => {})
  }, [])

  useEffect(() => {
    void fetch('/model-failover/api/config').then(r => r.json()).then((d: { ok: boolean; config?: FailoverConfigDto }) => {
      if (d.ok && d.config !== undefined) {
        setConfig(d.config)
        baselineRef.current = JSON.stringify(d.config)
      }
    }).catch(() => {})
    void fetch('/model-failover/api/providers').then(r => r.json()).then((d: { ok: boolean; providers?: ProviderInfoDto[] }) => {
      if (d.ok && d.providers !== undefined) setProviderInfos(d.providers)
    }).catch(() => {})
    pollStatus()
    const timer = window.setInterval(pollStatus, 5000)
    return () => window.clearInterval(timer)
  }, [pollStatus])

  const dirty = useMemo(
    () => config !== undefined && JSON.stringify(config) !== baselineRef.current,
    [config],
  )

  const statusByKey = useMemo(() => {
    const map: Record<string, StatusEntryDto> = {}
    for (const entry of status?.entries ?? []) map[entry.key] = entry
    return map
  }, [status])

  /** 模型 datalist 按行内 provider 动态指向；注册表外的 provider 退回全量候选。 */
  const modelListId = useCallback((provider: string): string => {
    const hit = providerInfos.some(p => p.name === provider)
    return hit ? `mf-models-${provider.replace(/[^a-zA-Z0-9_-]/g, '_')}` : 'mf-models-all'
  }, [providerInfos])

  /** 已配置 provider 的枚举模型（空 = 未枚举到，退回手填）。 */
  const modelsOf = useCallback((provider: string): string[] =>
    providerInfos.find(p => p.name === provider)?.models ?? [], [providerInfos])

  const patchItem = useCallback((index: number, patch: Partial<ChainItem>): void => {
    setConfig(prev => {
      if (prev === undefined) return prev
      const chain = prev.chain.map((item, i) => i === index ? { ...item, ...patch } : item)
      return { ...prev, chain }
    })
  }, [])

  const move = useCallback((index: number, delta: number): void => {
    setConfig(prev => {
      if (prev === undefined) return prev
      const target = index + delta
      if (target < 0 || target >= prev.chain.length) return prev
      const chain = [...prev.chain]
      const [item] = chain.splice(index, 1)
      chain.splice(target, 0, item)
      return { ...prev, chain }
    })
  }, [])

  const removeItem = useCallback((index: number): void => {
    setConfig(prev => prev === undefined ? prev : { ...prev, chain: prev.chain.filter((_, i) => i !== index) })
  }, [])

  const appendEntry = useCallback((item: ChainItem): void => {
    setConfig(prev => prev === undefined ? prev : { ...prev, chain: [...prev.chain, item] })
  }, [])

  const addFromRegistry = useCallback((provider: string, model: string): void => {
    appendEntry({ ...strategyDefaults(), provider, model })
  }, [appendEntry])

  /** 模式切换：套餐窗口补默认 5h 窗口；按量兜底清零主动记账字段。 */
  const setMode = useCallback((index: number, plan: boolean): void => {
    setConfig(prev => {
      if (prev === undefined) return prev
      const item = prev.chain[index]
      if (item === undefined) return prev
      const patch = plan
        ? { windowHours: item.windowHours > 0 ? item.windowHours : 5 }
        : { windowHours: 0, maxRequests: 0 }
      const chain = prev.chain.map((it, i) => i === index ? { ...it, ...patch } : it)
      return { ...prev, chain }
    })
  }, [])

  const save = useCallback(async (): Promise<void> => {
    if (config === undefined) return
    setSaving(true)
    setMessage(undefined)
    try {
      const resp = await fetch('/model-failover/api/config', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(config),
      })
      const data = await resp.json() as { ok: boolean; config?: FailoverConfigDto; error?: string; warnings?: string[] }
      if (data.ok && data.config !== undefined) {
        setConfig(data.config) // 采纳服务端规范化结果（数值收敛等）
        baselineRef.current = JSON.stringify(data.config)
        setMessage({ ok: true, text: t('saved') })
        setSaveWarnings(data.warnings ?? [])
        pollStatus()
      } else {
        setMessage({ ok: false, text: `${t('saveFailed')}: ${data.error ?? resp.status}` })
        setSaveWarnings([])
      }
    } catch (error) {
      setMessage({ ok: false, text: `${t('saveFailed')}: ${error instanceof Error ? error.message : String(error)}` })
    } finally {
      setSaving(false)
    }
  }, [config, t, pollStatus])

  const discard = useCallback((): void => {
    void fetch('/model-failover/api/config').then(r => r.json()).then((d: { ok: boolean; config?: FailoverConfigDto }) => {
      if (d.ok && d.config !== undefined) {
        setConfig(d.config)
        baselineRef.current = JSON.stringify(d.config)
        setMessage(undefined)
        setSaveWarnings([])
      }
    }).catch(() => {})
  }, [])

  if (config === undefined) {
    return <div style={{ padding: 24, color: c.textSecondary }}>{t('loading')}</div>
  }

  const activeText = status === undefined ? t('statusError')
    : status.active !== null ? status.active
    : config.chain.length === 0 ? t('activeUnset')
    : t('activeExhausted')
  const activeWarn = status?.active === null && config.chain.length > 0

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, color: c.text, fontSize: 13 }}>
      {/* 实时状态栏 */}
      <div style={{ border: `1px solid ${c.border}`, borderRadius: 10, padding: '10px 14px', background: c.bgLayer, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ color: c.textSecondary }}>{t('activeNow')}:</span>
          <span style={{ fontWeight: 600, color: activeWarn ? c.warn : c.ok }}>● {activeText}</span>
          <span style={{ marginLeft: 'auto', color: c.textSecondary, fontSize: 12 }}>{t('autoRefresh')}</span>
        </div>
        {status?.history !== undefined && status.history.length > 0 && (
          <div>
            <div style={{ color: c.textSecondary, fontSize: 12, marginBottom: 4 }}>{t('historyTitle')}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 132, overflowY: 'auto' }}>
              {[...status.history].reverse().slice(0, 20).map((event, i) => {
                const reason = reasonKey[event.reason] !== undefined ? t(reasonKey[event.reason]) : event.reason
                const flip = event.reason === 'probe-failed' || event.reason === 'all-exhausted' || event.reason === 'threshold'
                return (
                  <div key={`${event.at}-${i}`} style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'baseline' }}>
                    <span style={{ color: c.textSecondary, whiteSpace: 'nowrap' }}>{new Date(event.at).toLocaleTimeString()}</span>
                    <span style={{ color: flip ? c.warn : c.text }}>
                      {event.from ?? '—'} → {event.to ?? '—'}
                    </span>
                    <span style={{ color: c.textSecondary }}>· {reason}</span>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>

      {/* 链编辑器 */}
      <div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 8 }}>
          <span style={{ fontWeight: 600 }}>{t('chainTitle')}</span>
          {dirty && <span style={{ color: c.warn, fontSize: 12 }}>● {t('dirty')}</span>}
        </div>
        {config.chain.length === 0 && <div style={{ color: c.textSecondary, marginBottom: 8 }}>{t('noChain')}</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {config.chain.map((item, index) => {
            const st = item.provider !== '' && item.model !== '' ? statusByKey[`${item.provider}/${item.model}`] : undefined
            const plan = isPlanMode(item)
            // 未注册判定：后端 status（权威）与前端已拉取的注册表（即时）双通道，任一判负即警示；
            // 注册表数据不可用（providers 为空）时不误报
            const frontendUnregistered = item.provider !== '' && providerInfos.length > 0 && !providerInfos.some(p => p.name === item.provider)
            const misconfigured = st?.providerRegistered === false || frontendUnregistered
            return (
              <div key={index} style={{
                border: `1px solid ${c.border}`, borderLeft: `3px solid ${misconfigured ? c.error : st === undefined ? c.border : st.status === 'healthy' ? c.ok : c.warn}`,
                borderRadius: 10, padding: '10px 12px', background: c.bgLayer, display: 'flex', flexDirection: 'column', gap: 8,
              }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{ color: c.accent, fontWeight: 700, minWidth: 18 }}>{index + 1}</span>
                  {providerInfos.length > 0 ? (
                    // 受限下拉：只能选已配置的 provider——从源头杜绝未注册 ID；
                    // 存量非法值（如手改 YAML）以 ⚠ 选项原样显示，不静默改写
                    <select style={{ ...inputStyle, maxWidth: 230 }} value={item.provider}
                      onChange={(e: ChangeEvent<HTMLSelectElement>) => patchItem(index, { provider: e.target.value, model: '' })}>
                      <option value="" disabled>{t('provider')}</option>
                      {providerInfos.map(p => (
                        <option key={p.name} value={p.name}>
                          {p.displayName !== undefined && p.displayName !== p.name ? `${p.displayName}（${p.name}）` : p.name}
                        </option>
                      ))}
                      {item.provider !== '' && !providerInfos.some(p => p.name === item.provider) && (
                        <option value={item.provider}>⚠ {item.provider}</option>
                      )}
                    </select>
                  ) : (
                    <input style={{ ...inputStyle, maxWidth: 190 }} list="mf-providers" placeholder={t('provider')} value={item.provider}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { provider: e.target.value })} />
                  )}
                  <span style={{ color: c.textSecondary }}>/</span>
                  {modelsOf(item.provider).length > 0 ? (
                    // 受限下拉：只能选该 provider 枚举到的模型
                    <select style={{ ...inputStyle, maxWidth: 230 }} value={item.model}
                      onChange={(e: ChangeEvent<HTMLSelectElement>) => patchItem(index, { model: e.target.value })}>
                      <option value="" disabled>{t('model')}</option>
                      {modelsOf(item.provider).map(m => <option key={m} value={m}>{m}</option>)}
                      {item.model !== '' && !modelsOf(item.provider).includes(item.model) && (
                        <option value={item.model}>⚠ {item.model}</option>
                      )}
                    </select>
                  ) : (
                    <input style={{ ...inputStyle, maxWidth: 190 }} list={modelListId(item.provider)}
                      placeholder={providerInfos.some(p => p.name === item.provider) ? t('noModels') : t('model')} value={item.model}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { model: e.target.value })} />
                  )}
                  {st !== undefined && <StatusChip st={st} t={t} />}
                  <input style={{ ...inputStyle, maxWidth: 130 }} placeholder={t('note')} value={item.note}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { note: e.target.value })} />
                  <button type="button" style={{ ...btnStyle, marginLeft: 'auto' }} onClick={() => move(index, -1)} disabled={index === 0}>↑</button>
                  <button type="button" style={btnStyle} onClick={() => move(index, 1)} disabled={index === config.chain.length - 1}>↓</button>
                  <button type="button" style={{ ...btnStyle, color: c.error }} onClick={() => removeItem(index)}>✕</button>
                </div>
                {frontendUnregistered && (
                  <div style={{ color: c.error, fontSize: 12 }}>⚠ {t('unregisteredProvider')}</div>
                )}
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button type="button" style={segStyle(plan)} onClick={() => setMode(index, true)}>{t('modePlan')}</button>
                  <button type="button" style={segStyle(!plan)} onClick={() => setMode(index, false)}>{t('modePayg')}</button>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: 8, flex: 1, minWidth: 260 }}>
                    {plan && (
                      <>
                        <label style={fieldLabel}>
                          {t('windowHours')}
                          <input type="number" step="any" min={0} style={numInputStyle} value={String(item.windowHours ?? 0)}
                            onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { windowHours: Number(e.target.value || 0) })} />
                        </label>
                        <label style={fieldLabel}>
                          {t('maxRequests')}
                          <input type="number" step="any" min={0} placeholder="e.g. 500" style={numInputStyle} value={String(item.maxRequests ?? 0)}
                            onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { maxRequests: Number(e.target.value || 0) })} />
                        </label>
                        <label style={fieldLabel}>
                          {t('threshold')}
                          <input type="number" step="any" min={5} max={100} style={numInputStyle} value={String(Math.round(item.threshold * 100))}
                            onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { threshold: Number(e.target.value || 0) / 100 })} />
                        </label>
                      </>
                    )}
                    <label style={fieldLabel}>
                      {t('resetEveryHours')}
                      <input type="number" step="any" min={0} style={numInputStyle} value={String(item.resetEveryHours ?? 0)}
                        onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { resetEveryHours: Number(e.target.value || 0) })} />
                    </label>
                    <label style={fieldLabel}>
                      {t('rebanBackoffMinutes')}
                      <input type="number" step="any" min={0} style={numInputStyle} value={String(item.rebanBackoffMinutes ?? 0)}
                        onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { rebanBackoffMinutes: Number(e.target.value || 0) })} />
                    </label>
                  </div>
                </div>
                <label style={{ ...fieldLabel, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <span style={{ whiteSpace: 'nowrap' }}>{t('quotaPattern')}</span>
                  <input style={{ ...inputStyle, maxWidth: 420 }} value={item.quotaPattern} placeholder="e.g. coding[_ ]?plan.*limit"
                    onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { quotaPattern: e.target.value })} />
                </label>
                <div style={{ color: c.textSecondary, fontSize: 12 }}>{strategySummary(item, t)}</div>
              </div>
            )
          })}
        </div>

        {/* 添加链项 */}
        <div style={{ marginTop: 10, border: `1px dashed ${c.border}`, borderRadius: 10, padding: '10px 12px' }}>
          {providerInfos.length > 0 ? (
            <>
              <div style={{ color: c.textSecondary, fontSize: 12, marginBottom: 6 }}>{t('addFromRegistry')}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxHeight: 132, overflowY: 'auto' }}>
                {providerInfos.map(p => (
                  p.models.length > 0
                    ? p.models.map(m => {
                        const inChain = config.chain.some(e => e.provider === p.name && e.model === m)
                        return (
                          <button key={`${p.name}/${m}`} type="button" disabled={inChain}
                            title={inChain ? t('inChain') : (p.displayName ?? p.name)}
                            onClick={() => addFromRegistry(p.name, m)}
                            style={{ ...chipBtn, opacity: inChain ? 0.45 : 1, cursor: inChain ? 'default' : 'pointer' }}>
                            {p.name} / {m}
                          </button>
                        )
                      })
                    : (
                        <button key={p.name} type="button" title={`${p.displayName ?? p.name}：${t('noModels')}`}
                          onClick={() => appendEntry({ ...strategyDefaults(), provider: p.name, model: '' })}
                          style={chipBtn}>
                          {p.name} / ?
                        </button>
                      )
                ))}
              </div>
            </>
          ) : (
            <div style={{ color: c.textSecondary, fontSize: 12 }}>{t('noProvidersHint')}</div>
          )}
          <div style={{ marginTop: 8 }}>
            <button type="button" style={btnStyle} onClick={() => appendEntry(strategyDefaults())}>+ {t('addManual')}</button>
          </div>
        </div>

        {/* datalist：provider 全量 + 按注册表 provider 分组的模型候选 + 链外兜底全量 */}
        <datalist id="mf-providers">
          {providerInfos.map(p => <option key={p.name} value={p.name} />)}
        </datalist>
        {providerInfos.map(p => (
          <datalist key={p.name} id={`mf-models-${p.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`}>
            {p.models.map(m => <option key={m} value={m} />)}
          </datalist>
        ))}
        <datalist id="mf-models-all">
          {[...new Set(providerInfos.flatMap(p => p.models))].map(m => <option key={m} value={m} />)}
        </datalist>
      </div>

      {/* 全局选项 */}
      <div style={{ border: `1px solid ${c.border}`, borderRadius: 10, padding: '10px 14px', background: c.bgLayer, display: 'flex', gap: 24, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600 }}>{t('globalTitle')}</span>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
          <input type="checkbox" checked={config.notify} onChange={(e) => setConfig(prev => prev === undefined ? prev : { ...prev, notify: e.target.checked })} />
          {t('notify')}
        </label>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {t('maxRetries')}
          <input type="number" min={0} max={20} style={{ ...inputStyle, width: 70 }} value={config.maxFailoverRetriesPerTurn}
            onChange={(e) => setConfig(prev => prev === undefined ? prev : { ...prev, maxFailoverRetriesPerTurn: Number(e.target.value || 0) })} />
        </label>
      </div>

      {/* 保存 / 放弃 */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" style={{ ...primaryBtn, opacity: !dirty || saving ? 0.5 : 1 }} disabled={!dirty || saving} onClick={() => { void save() }}>{t('save')}</button>
        <button type="button" style={btnStyle} disabled={!dirty || saving} onClick={discard}>{t('discard')}</button>
        {message !== undefined && (
          <span style={{ color: message.ok ? c.ok : c.error }}>{message.text}</span>
        )}
        {saveWarnings.length > 0 && (
          <span style={{ color: c.warn, fontSize: 12 }}>⚠ {t('saveWarnings')}：{saveWarnings.join('；')}</span>
        )}
      </div>
    </div>
  )
}
