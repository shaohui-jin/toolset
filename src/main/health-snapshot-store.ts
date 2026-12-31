import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { HealthSnapshotSummary } from '../shared/contract'
import type { HealthSnapshotData } from '../shared/health-diff.ts'

/**
 * 环境体检快照的落盘存储（纯 fs，不依赖 electron，方便单测）。
 *
 * 只保留最近 MAX_HEALTH_SNAPSHOTS 份，按时间升序存放；
 * 列表展示时由调用方反转成新的在前。文件损坏或格式不对时当空列表处理，不抛错。
 */

export interface StoredHealthSnapshot {
  id: string
  at: number
  data: HealthSnapshotData
}

export const MAX_HEALTH_SNAPSHOTS = 20

function isStoredSnapshot(value: unknown): value is StoredHealthSnapshot {
  if (value === null || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || typeof item.at !== 'number') return false
  const data = item.data
  if (data === null || typeof data !== 'object') return false
  const record = data as Record<string, unknown>
  return typeof record.os === 'string' && typeof record.generatedAt === 'number'
}

export async function loadHealthSnapshots(file: string): Promise<StoredHealthSnapshot[]> {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isStoredSnapshot)
  } catch {
    return []
  }
}

export async function saveHealthSnapshots(
  file: string,
  list: StoredHealthSnapshot[]
): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(list), 'utf8')
}

/** 追加一份快照；同一毫秒重复保存时给 id 加序号；超出上限裁掉最旧的。 */
export function appendHealthSnapshot(
  list: StoredHealthSnapshot[],
  data: HealthSnapshotData,
  max: number = MAX_HEALTH_SNAPSHOTS
): StoredHealthSnapshot[] {
  const at = data.generatedAt
  let id = String(at)
  let seq = 1
  while (list.some((item) => item.id === id)) {
    id = `${at}-${seq}`
    seq += 1
  }
  const next = [...list, { id, at, data }]
  return next.length > max ? next.slice(next.length - max) : next
}

export function removeHealthSnapshot(
  list: StoredHealthSnapshot[],
  id: string
): StoredHealthSnapshot[] {
  return list.filter((item) => item.id !== id)
}

export function summarizeHealthSnapshot(snapshot: StoredHealthSnapshot): HealthSnapshotSummary {
  const data = snapshot.data
  return {
    id: snapshot.id,
    at: snapshot.at,
    counts: data.report ? { ...data.report.counts } : null,
    nodeCurrent: data.nodeCurrent,
    gitVersion: data.gitVersion,
    registry: data.proxy?.registry || null,
    packages: data.globalPackages.length,
    pathEntries: data.path ? data.path.entries.length : null
  }
}
