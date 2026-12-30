/**
 * 数据库 SQL 历史与收藏。
 *
 * 纯函数：不碰 localStorage / IPC，渲染进程只管读写，单测直接测这里。
 * 只存 SQL 文本与执行元信息，不存结果集；同一连接、同一数据库里
 * 重复执行的同一条语句（只差空白）合并成一条，收藏状态保留。
 */

export interface SqlHistoryEntry {
  id: string
  /** 所属连接 id（连接删掉后历史仍保留，展示连接名）。 */
  instanceId: string
  instanceName: string
  /** 执行时的库名；文档库或没有库概念时为空串。 */
  database: string
  sql: string
  /** 最近一次执行时间（毫秒时间戳）。 */
  at: number
  durationMs: number
  /** 返回行数；执行失败时为 null。 */
  rowCount: number | null
  ok: boolean
  favorite: boolean
}

export type SqlHistoryInput = Omit<SqlHistoryEntry, 'favorite'>

export interface SqlHistoryFilter {
  query?: string
  scope?: 'all' | 'current' | 'favorite'
  instanceId?: string
}

export const MAX_SQL_HISTORY = 200
export const MAX_SQL_TEXT = 8000

/** 去重用的归一化：去掉首尾空白，把连续空白压成一个空格。 */
export function sqlHistoryKey(
  entry: Pick<SqlHistoryEntry, 'instanceId' | 'database' | 'sql'>
): string {
  const sql = entry.sql.trim().replace(/\s+/g, ' ')
  return `${entry.instanceId}\u0000${entry.database}\u0000${sql}`
}

/**
 * 记录一条 SQL。
 *
 * - 相同 key 的旧记录被替换并提到最前，原来的收藏状态带过来；
 * - 非收藏最多保留 `max` 条，收藏全部保留。
 */
export function pushSqlHistory(
  list: SqlHistoryEntry[],
  input: SqlHistoryInput,
  max = MAX_SQL_HISTORY
): SqlHistoryEntry[] {
  const sql = input.sql.trim().slice(0, MAX_SQL_TEXT)
  const fresh: SqlHistoryInput = { ...input, sql }
  const key = sqlHistoryKey(fresh)
  const existing = list.find((item) => sqlHistoryKey(item) === key)
  const entry: SqlHistoryEntry = { ...fresh, favorite: existing?.favorite ?? false }
  const next = [
    entry,
    ...list.filter((item) => sqlHistoryKey(item) !== key && item.id !== entry.id)
  ]
  let nonFavorite = 0
  const kept: SqlHistoryEntry[] = []
  for (const item of next) {
    if (item.favorite) {
      kept.push(item)
      continue
    }
    if (nonFavorite >= max) continue
    nonFavorite += 1
    kept.push(item)
  }
  return kept
}

export function toggleSqlFavorite(list: SqlHistoryEntry[], id: string): SqlHistoryEntry[] {
  return list.map((item) => (item.id === id ? { ...item, favorite: !item.favorite } : item))
}

export function removeSqlHistory(list: SqlHistoryEntry[], id: string): SqlHistoryEntry[] {
  return list.filter((item) => item.id !== id)
}

/** 清空非收藏；收藏保留。 */
export function clearSqlHistory(list: SqlHistoryEntry[]): SqlHistoryEntry[] {
  return list.filter((item) => item.favorite)
}

/** 按范围与关键词过滤；排序是「收藏在前，其余按时间倒序」。 */
export function filterSqlHistory(
  list: SqlHistoryEntry[],
  filter: SqlHistoryFilter = {}
): SqlHistoryEntry[] {
  const scope = filter.scope ?? 'all'
  const q = (filter.query ?? '').trim().toLowerCase()
  const filtered = list.filter((item) => {
    if (scope === 'favorite' && !item.favorite) return false
    if (scope === 'current' && item.instanceId !== (filter.instanceId ?? '')) return false
    if (!q) return true
    return `${item.sql}\n${item.instanceName}\n${item.database}`.toLowerCase().includes(q)
  })
  return filtered.sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.at - a.at)
}

/** 从 localStorage 读出来的值做一次校验与裁剪，坏数据直接丢弃。 */
export function sanitizeSqlHistory(raw: unknown): SqlHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const out: SqlHistoryEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const value = item as Record<string, unknown>
    if (
      typeof value.id !== 'string' ||
      typeof value.sql !== 'string' ||
      !value.sql.trim() ||
      typeof value.at !== 'number' ||
      !Number.isFinite(value.at)
    ) {
      continue
    }
    out.push({
      id: value.id,
      instanceId: typeof value.instanceId === 'string' ? value.instanceId : '',
      instanceName: typeof value.instanceName === 'string' ? value.instanceName : '',
      database: typeof value.database === 'string' ? value.database : '',
      sql: value.sql.slice(0, MAX_SQL_TEXT),
      at: value.at,
      durationMs:
        typeof value.durationMs === 'number' && Number.isFinite(value.durationMs)
          ? Math.max(0, value.durationMs)
          : 0,
      rowCount:
        typeof value.rowCount === 'number' && Number.isFinite(value.rowCount)
          ? value.rowCount
          : null,
      ok: value.ok !== false,
      favorite: value.favorite === true
    })
  }
  return out
}
