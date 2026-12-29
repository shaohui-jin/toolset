/**
 * 全局启动器的查询解析与相关度排序。
 *
 * 纯函数，不依赖界面：输入一个原始查询，拆出前缀范围与关键词；
 * 搜索时按「名称权重高、说明 / 路径等次要字段降权」打分，
 * 分组按组内最佳命中排序，保证最相关的结果在第一行。
 */

export type LauncherMode = 'all' | 'tools' | 'projects' | 'files' | 'clips' | 'ports'

export interface ParsedLauncherQuery {
  mode: LauncherMode
  /** 前缀对应的中文范围名；没有前缀时为空串。 */
  label: string
  /** 规范化后的搜索词（小写、去首尾空白）。 */
  q: string
  /** 原始输入（trim 后），智能识别用。 */
  raw: string
}

/**
 * 解析前缀：
 *   `> foo`  只搜工具与设置
 *   `p foo`  只搜项目
 *   `f foo`  只搜文件
 *   `c foo`  只搜剪贴板历史
 *   `# 3000` 只搜端口与进程（`#22d3ee` 这类颜色值仍按全部范围识别）
 */
export function parseLauncherQuery(raw: unknown): ParsedLauncherQuery {
  const text = String(raw ?? '').replace(/^\s+/, '')
  const trimmed = text.replace(/\s+$/, '')

  if (trimmed.startsWith('>')) {
    return { mode: 'tools', label: '工具', q: trimmed.slice(1).trim().toLowerCase(), raw: trimmed }
  }
  let match = trimmed.match(/^p\s+(.*)$/i)
  if (match) {
    return { mode: 'projects', label: '项目', q: match[1]!.trim().toLowerCase(), raw: trimmed }
  }
  match = trimmed.match(/^f\s+(.*)$/i)
  if (match) {
    return { mode: 'files', label: '文件', q: match[1]!.trim().toLowerCase(), raw: trimmed }
  }
  match = trimmed.match(/^c\s+(.*)$/i)
  if (match) {
    return { mode: 'clips', label: '剪贴板', q: match[1]!.trim().toLowerCase(), raw: trimmed }
  }
  if (trimmed.startsWith('#')) {
    const rest = trimmed.slice(1).trim()
    // 空（只输了个 #）或纯端口号才当作端口前缀；#abc / #22d3ee 留给颜色识别。
    if (!rest || /^\d{1,5}$/.test(rest)) {
      return { mode: 'ports', label: '端口', q: rest.toLowerCase(), raw: trimmed }
    }
  }
  return { mode: 'all', label: '', q: trimmed.toLowerCase(), raw: trimmed }
}

/**
 * 单条打分的语义：
 *   完全相等 100 / 前缀命中 80 / 包含命中 60 - 位置（最低 40）
 * 第 0 个字段（通常是名称）保持权重，后面的字段乘 0.75。
 */
export function scoreFields(q: string, fields: (string | undefined | null)[]): number {
  if (!q) return 1
  let best = 0
  for (let i = 0; i < fields.length; i++) {
    const value = fields[i]
    if (!value) continue
    const s = String(value).toLowerCase()
    let current = 0
    if (s === q) current = 100
    else if (s.startsWith(q)) current = 80
    else {
      const at = s.indexOf(q)
      if (at >= 0) current = 60 - Math.min(at, 20)
    }
    if (i > 0) current *= 0.75
    if (current > best) best = current
  }
  return best
}

export interface RankedEntry<T> {
  item: T
  score: number
}

/** 过滤并按分数从高到低排列；同分保持传入顺序。 */
export function rankByQuery<T>(
  items: T[],
  q: string,
  fieldsOf: (item: T) => (string | undefined | null)[]
): RankedEntry<T>[] {
  const scored: { item: T; score: number; order: number }[] = []
  items.forEach((item, order) => {
    const score = q ? scoreFields(q, fieldsOf(item)) : 1
    if (score > 0) scored.push({ item, score, order })
  })
  scored.sort((a, b) => b.score - a.score || a.order - b.order)
  return scored.map((entry) => ({ item: entry.item, score: entry.score }))
}

export interface LauncherGroupDraft<T> {
  title: string
  items: T[]
  topScore: number
}

/** 有搜索词时按各组最佳命中分数排序；无搜索词时保留业务顺序。 */
export function sortLauncherGroups<T extends { topScore: number }>(
  groups: T[],
  activeSearch: boolean
): T[] {
  if (!activeSearch) return groups.slice()
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => b.group.topScore - a.group.topScore || a.index - b.index)
    .map((entry) => entry.group)
}
