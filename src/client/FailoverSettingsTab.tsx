/**
 * 「模型切换」设置页：链编辑器 + 实时状态。
 * 颜色接入 DSH 前端的 dsw-alias 设计令牌，自动适配明暗主题。
 */
import { useCallback, useEffect, useState, type CSSProperties, type ChangeEvent } from 'react'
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

interface StatusDto {
  active: string | null
  lastAppliedKey: string | null
  entries: Array<{ key: string; description: string }>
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
const btnStyle: CSSProperties = {
  padding: '4px 10px', borderRadius: 6, border: `1px solid ${c.border}`,
  background: c.bgBase, color: c.textSecondary, fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
}
const primaryBtn: CSSProperties = {
  ...btnStyle, background: c.accent, color: '#fff', border: 'none', fontWeight: 600, padding: '6px 22px', fontSize: 13,
}

function emptyItem(): ChainItem {
  return {
    provider: '', model: '', windowHours: 0, maxRequests: 0, threshold: 0.9,
    resetEveryHours: 5, rebanBackoffMinutes: 30, quotaPattern: '', note: '',
  }
}

export function FailoverSettingsTab({ t }: FailoverSettingsTabInjected): React.ReactElement {
  const [config, setConfig] = useState<FailoverConfigDto | undefined>(undefined)
  const [status, setStatus] = useState<StatusDto | undefined>(undefined)
  const [providers, setProviders] = useState<{ providers: string[]; models: Record<string, string[]> }>({ providers: [], models: {} })
  const [message, setMessage] = useState<{ ok: boolean; text: string } | undefined>(undefined)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void fetch('/model-failover/api/config').then(r => r.json()).then((d: { ok: boolean; config?: FailoverConfigDto }) => {
      if (d.ok && d.config !== undefined) setConfig(d.config)
    }).catch(() => {})
    void fetch('/model-failover/api/providers').then(r => r.json()).then((d: { ok: boolean; providers?: string[]; models?: Record<string, string[]> }) => {
      if (d.ok) setProviders({ providers: d.providers ?? [], models: d.models ?? {} })
    }).catch(() => {})
    const timer = window.setInterval(() => {
      void fetch('/model-failover/api/status').then(r => r.json()).then((d: { ok: boolean; status?: StatusDto }) => {
        if (d.ok && d.status !== undefined) setStatus(d.status)
      }).catch(() => {})
    }, 5000)
    void fetch('/model-failover/api/status').then(r => r.json()).then((d: { ok: boolean; status?: StatusDto }) => {
      if (d.ok && d.status !== undefined) setStatus(d.status)
    }).catch(() => {})
    return () => window.clearInterval(timer)
  }, [])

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
      const data = await resp.json() as { ok: boolean; error?: string }
      setMessage(data.ok ? { ok: true, text: t('saved') } : { ok: false, text: `${t('saveFailed')}: ${data.error ?? resp.status}` })
    } catch (error) {
      setMessage({ ok: false, text: `${t('saveFailed')}: ${error instanceof Error ? error.message : String(error)}` })
    } finally {
      setSaving(false)
    }
  }, [config, t])

  if (config === undefined) {
    return <div style={{ padding: 24, color: c.textSecondary }}>{t('loading')}</div>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, color: c.text, fontSize: 13 }}>
      {/* 实时状态 */}
      <div style={{ border: `1px solid ${c.border}`, borderRadius: 10, padding: '10px 14px', background: c.bgLayer }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ color: c.textSecondary }}>{t('activeNow')}:</span>
          <span style={{ fontWeight: 600, color: status?.active === null || status?.active === undefined ? c.warn : c.ok }}>
            {status === undefined ? t('statusError') : (status.active ?? '—')}
          </span>
        </div>
        {status?.entries !== undefined && status.entries.length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            {status.entries.map(entry => {
              const banned = entry.description.includes('熔断') || entry.description.includes('阈值')
              return (
                <span key={entry.key} style={{
                  padding: '2px 10px', borderRadius: 999, fontSize: 12,
                  border: `1px solid ${banned ? c.warn : c.border}`,
                  color: banned ? c.warn : c.textSecondary, background: c.bgBase,
                }}>{entry.description}</span>
              )
            })}
          </div>
        )}
      </div>

      {/* 链编辑器 */}
      <div>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>{t('chainTitle')}</div>
        {config.chain.length === 0 && <div style={{ color: c.textSecondary, marginBottom: 8 }}>{t('noChain')}</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {config.chain.map((item, index) => (
            <div key={index} style={{ border: `1px solid ${c.border}`, borderRadius: 10, padding: '10px 12px', background: c.bgLayer, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ color: c.accent, fontWeight: 700, minWidth: 18 }}>{index + 1}</span>
                <input style={inputStyle} list="mf-providers" placeholder={t('provider')} value={item.provider}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { provider: e.target.value })} />
                <input style={inputStyle} list="mf-models" placeholder={t('model')} value={item.model}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { model: e.target.value })} />
                <input style={{ ...inputStyle, maxWidth: 120 }} placeholder={t('note')} value={item.note}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { note: e.target.value })} />
                <button type="button" style={btnStyle} onClick={() => move(index, -1)} disabled={index === 0}>↑</button>
                <button type="button" style={btnStyle} onClick={() => move(index, 1)} disabled={index === config.chain.length - 1}>↓</button>
                <button type="button" style={{ ...btnStyle, color: c.error }} onClick={() => setConfig(prev => prev === undefined ? prev : { ...prev, chain: prev.chain.filter((_, i) => i !== index) })}>✕</button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 8 }}>
                {([
                  ['windowHours', t('windowHours'), 'number'],
                  ['maxRequests', t('maxRequests'), 'number'],
                  ['threshold', t('threshold'), 'number', '0.05'],
                  ['resetEveryHours', t('resetEveryHours'), 'number'],
                  ['rebanBackoffMinutes', t('rebanBackoffMinutes'), 'number'],
                ] as const).map(([field, label, kind, step]) => (
                  <label key={field} style={{ display: 'flex', flexDirection: 'column', gap: 3, color: c.textSecondary, fontSize: 12 }}>
                    {label}
                    <input type={kind === 'number' ? 'number' : 'text'} step={step === undefined ? undefined : step}
                      style={inputStyle} value={String(item[field] ?? 0)}
                      onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { [field]: kind === 'number' ? Number(e.target.value || 0) : e.target.value } as Partial<ChainItem>)} />
                  </label>
                ))}
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3, color: c.textSecondary, fontSize: 12, gridColumn: 'span 2' }}>
                  {t('quotaPattern')}
                  <input style={inputStyle} value={item.quotaPattern} placeholder="e.g. coding[_ ]?plan.*limit"
                    onChange={(e: ChangeEvent<HTMLInputElement>) => patchItem(index, { quotaPattern: e.target.value })} />
                </label>
              </div>
            </div>
          ))}
        </div>
        <datalist id="mf-providers">
          {providers.providers.map(p => <option key={p} value={p} />)}
        </datalist>
        <datalist id="mf-models">
          {Object.values(providers.models).flat().filter((v, i, a) => a.indexOf(v) === i).map(m => <option key={m} value={m} />)}
        </datalist>
        <div style={{ marginTop: 8 }}>
          <button type="button" style={btnStyle} onClick={() => setConfig(prev => prev === undefined ? prev : { ...prev, chain: [...prev.chain, emptyItem()] })}>+ {t('addEntry')}</button>
        </div>
        <div style={{ color: c.textSecondary, fontSize: 12, marginTop: 6 }}>{t('windowHint')}</div>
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
          <input type="number" style={{ ...inputStyle, width: 70 }} value={config.maxFailoverRetriesPerTurn}
            onChange={(e) => setConfig(prev => prev === undefined ? prev : { ...prev, maxFailoverRetriesPerTurn: Number(e.target.value || 0) })} />
        </label>
      </div>

      {/* 保存 */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        <button type="button" style={primaryBtn} disabled={saving} onClick={() => { void save() }}>{t('save')}</button>
        {message !== undefined && (
          <span style={{ color: message.ok ? c.ok : c.error }}>{message.text}</span>
        )}
      </div>
    </div>
  )
}
