import type { HealthSnapshotDiff, HealthSnapshotSummary } from '../shared/contract'
import {
  diffSnapshots,
  redactSnapshotProxy,
  type HealthSnapshotData
} from '../shared/health-diff.ts'
import {
  appendHealthSnapshot,
  loadHealthSnapshots,
  removeHealthSnapshot,
  saveHealthSnapshots,
  summarizeHealthSnapshot,
  type StoredHealthSnapshot
} from './health-snapshot-store.ts'

/**
 * 环境体检快照：保存当前环境、列出历史、与当前或另一份快照对比。
 *
 * 只读采集，落盘到 userData 下的一份 JSON；采集函数由调用方注入（主进程传
 * env-snapshot.collectData），这样本模块不依赖 electron，单测可直接跑。
 */

export type SnapshotCollector = () => Promise<HealthSnapshotData>

function toList(list: StoredHealthSnapshot[]): HealthSnapshotSummary[] {
  return list.slice().reverse().map(summarizeHealthSnapshot)
}

export async function listSnapshots(file: string): Promise<HealthSnapshotSummary[]> {
  return toList(await loadHealthSnapshots(file))
}

export async function saveSnapshot(
  file: string,
  collect: SnapshotCollector
): Promise<HealthSnapshotSummary[]> {
  const data = redactSnapshotProxy(await collect())
  const stored = await loadHealthSnapshots(file)
  const next = appendHealthSnapshot(stored, data)
  await saveHealthSnapshots(file, next)
  return toList(next)
}

export async function removeSnapshot(
  file: string,
  payload: unknown
): Promise<HealthSnapshotSummary[]> {
  const id = typeof payload === 'string' ? payload.trim() : ''
  if (!id) throw new Error('缺少快照 id')
  const stored = await loadHealthSnapshots(file)
  const next = removeHealthSnapshot(stored, id)
  await saveHealthSnapshots(file, next)
  return toList(next)
}

export async function diffSnapshot(
  file: string,
  payload: unknown,
  collect: SnapshotCollector
): Promise<HealthSnapshotDiff> {
  const value = (payload ?? {}) as { beforeId?: unknown; afterId?: unknown }
  const beforeId = typeof value.beforeId === 'string' ? value.beforeId.trim() : ''
  const afterId = typeof value.afterId === 'string' ? value.afterId.trim() : ''
  if (!beforeId) throw new Error('缺少基准快照')

  const stored = await loadHealthSnapshots(file)
  const before = stored.find((item) => item.id === beforeId)
  if (!before) throw new Error('基准快照不存在或已被删除')

  let afterData: HealthSnapshotData
  let current: HealthSnapshotSummary | null = null
  if (afterId) {
    const after = stored.find((item) => item.id === afterId)
    if (!after) throw new Error('对比快照不存在或已被删除')
    afterData = after.data
    current = summarizeHealthSnapshot(after)
  } else {
    afterData = redactSnapshotProxy(await collect())
  }

  const result = diffSnapshots(before.data, afterData)
  return {
    baseline: summarizeHealthSnapshot(before),
    current,
    currentAt: afterData.generatedAt,
    entries: result.entries,
    summary: result.summary
  }
}
