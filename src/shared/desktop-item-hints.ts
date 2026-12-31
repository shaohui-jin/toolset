/**
 * 桌面收纳盒条目的展示提示：快捷方式目标目录、悬停完整信息、同名条目区分。
 * 纯字符串处理，渲染层与单测共用，不依赖 node:path 与 electron。
 */

export interface BoxHintItem {
  name: string
  path: string
  target?: string
  targetArgs?: string
}

/** 取 Windows/Unix 风格路径的父目录；没有分隔符时返回空串。 */
function parentDir(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  if (index < 0) return ''
  if (index === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3)
  return trimmed.slice(0, index)
}

/** 快捷方式目标所在目录；目标为空时返回空串。 */
export function shortcutTargetDir(target?: string): string {
  const value = target?.trim()
  return value ? parentDir(value) : ''
}

/** 条目悬停提示：完整路径，快捷方式再补真实目标与参数。 */
export function boxItemTooltip(item: BoxHintItem): string {
  const lines = [item.name, item.path]
  if (item.target) lines.push(`快捷方式 → ${item.target}`)
  if (item.targetArgs) lines.push(`参数：${item.targetArgs}`)
  return lines.join('\n')
}

/**
 * 界面上名称会被省略号截断，这里按截断后的可见前缀分组：
 * 两个 WorkBuddy（`WorkBuddy.lnk` 与 `WorkBuddy AI.lnk`）会落到同一组。
 */
const VISUAL_NAME_LIMIT = 8

function visualNameKey(name: string): string {
  return name.trim().toLowerCase().slice(0, VISUAL_NAME_LIMIT)
}

/**
 * 视觉上同名的条目才需要区分：返回 path → 目标目录（无目标时取快捷方式所在目录）。
 * 不冲突的条目不出现在结果里，界面保持紧凑。
 */
export function duplicateNameHints(items: readonly BoxHintItem[]): Map<string, string> {
  const counts = new Map<string, number>()
  for (const item of items) {
    const key = visualNameKey(item.name)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const hints = new Map<string, string>()
  for (const item of items) {
    const key = visualNameKey(item.name)
    if ((counts.get(key) ?? 0) < 2) continue
    const hint = shortcutTargetDir(item.target) || parentDir(item.path)
    if (hint) hints.set(item.path, hint)
  }
  return hints
}
