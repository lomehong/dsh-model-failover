/**
 * 状态持久化：~/.dsh/model-failover/state.json（临时文件 + 原子重命名）。
 * 仅保存链上存在的条目；配置变化后消失的条目状态在加载时丢弃。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ChainEntry, EntryState } from './state.ts'
import { entryKey, initialStates } from './state.ts'

export interface PersistedState {
  version: 1
  entries: Record<string, EntryState>
}

export function stateFilePath(homeDir: string): string {
  return join(homeDir, 'model-failover', 'state.json')
}

export async function loadStates(
  homeDir: string,
  chain: readonly ChainEntry[],
): Promise<Map<string, EntryState>> {
  const states = initialStates(chain)
  try {
    const raw = JSON.parse(await readFile(stateFilePath(homeDir), 'utf8')) as PersistedState
    if (raw === null || typeof raw !== 'object' || raw.version !== 1) return states
    for (const entry of chain) {
      const key = entryKey(entry)
      const saved = raw.entries?.[key]
      if (saved === null || typeof saved !== 'object') continue
      states.set(key, {
        banCount: typeof saved.banCount === 'number' ? saved.banCount : 0,
        ...(typeof saved.bannedAt === 'number' ? { bannedAt: saved.bannedAt } : {}),
        ...(typeof saved.unbanAt === 'number' ? { unbanAt: saved.unbanAt } : {}),
        ...(typeof saved.lastUnbanAt === 'number' ? { lastUnbanAt: saved.lastUnbanAt } : {}),
        ...(typeof saved.windowAnchor === 'number' ? { windowAnchor: saved.windowAnchor } : {}),
        windowCount: typeof saved.windowCount === 'number' ? saved.windowCount : 0,
        ...(typeof saved.proactiveUntil === 'number' ? { proactiveUntil: saved.proactiveUntil } : {}),
        ...(typeof saved.unavailableUntil === 'number' ? { unavailableUntil: saved.unavailableUntil } : {}),
      })
    }
  } catch {
    // 文件不存在或损坏：全新状态
  }
  return states
}

export async function saveStates(
  homeDir: string,
  states: Map<string, EntryState>,
): Promise<void> {
  const path = stateFilePath(homeDir)
  const entries: Record<string, EntryState> = {}
  for (const [key, state] of states) entries[key] = state
  const payload: PersistedState = { version: 1, entries }
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}
