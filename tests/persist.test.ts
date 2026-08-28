import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadStates, saveStates, stateFilePath } from '../src/persist.ts'
import type { ChainEntry } from '../src/state.ts'

const dirs: string[] = []
async function tempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'failover-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

describe('状态持久化', () => {
  const chain: ChainEntry[] = [
    { provider: 'glm', model: 'glm-5.3', resetEveryMs: 5 * 3600_000 },
    { provider: 'deepseek-official', model: 'flash' },
  ]

  it('保存后可完整读回', async () => {
    const home = await tempHome()
    const states = new Map([
      ['glm/glm-5.3', { banCount: 2, windowCount: 7, bannedAt: 111, unbanAt: 222, lastUnbanAt: 333, windowAnchor: 444, proactiveUntil: 555 }],
      ['deepseek-official/flash', { banCount: 0, windowCount: 1 }],
    ])
    await saveStates(home, states)
    const loaded = await loadStates(home, chain)
    expect(loaded.get('glm/glm-5.3')).toEqual(states.get('glm/glm-5.3'))
    expect(loaded.get('deepseek-official/flash')).toEqual({ banCount: 0, windowCount: 1 })
  })

  it('文件损坏 / 不存在 → 全新状态', async () => {
    const home = await tempHome()
    const loaded = await loadStates(home, chain)
    expect(loaded.get('glm/glm-5.3')).toEqual({ banCount: 0, windowCount: 0 })
  })

  it('配置收缩后消失的条目状态被丢弃', async () => {
    const home = await tempHome()
    await saveStates(home, new Map([
      ['glm/glm-5.3', { banCount: 0, windowCount: 0 }],
      ['gone/model', { banCount: 9, windowCount: 9 }],
    ]))
    const loaded = await loadStates(home, chain)
    expect(loaded.has('gone/model')).toBe(false)
  })

  it('原子写：最终文件是合法 JSON', async () => {
    const home = await tempHome()
    await saveStates(home, new Map([['glm/glm-5.3', { banCount: 1, windowCount: 0 }]]))
    const raw = JSON.parse(await readFile(stateFilePath(home), 'utf8'))
    expect(raw.version).toBe(1)
    expect(raw.entries['glm/glm-5.3'].banCount).toBe(1)
  })
})
