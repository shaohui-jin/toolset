/**
 * 桌面收纳盒条目的展示提示：打开位置、悬停完整信息、同名条目区分标签。
 * 纯字符串处理，渲染层与单测共用，不依赖 node:path 与 electron。
 */

export interface BoxHintItem {
  id: string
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

/** 取路径最后一段（目录名或文件名）。 */
function baseName(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return ''
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return index >= 0 ? trimmed.slice(index + 1) : trimmed
}

/** 快捷方式目标所在目录；目标为空时返回空串。 */
export function shortcutTargetDir(target?: string): string {
  const value = target?.trim()
  return value ? parentDir(value) : ''
}

/** 条目悬停提示：显示名、打开位置；目标与来源不同再补来源，有参数补参数。 */
export function boxItemTooltip(item: BoxHintItem): string {
  const target = item.target?.trim() ?? ''
  const location = target || item.path
  const lines = [item.name, location]
  if (target && item.path && target !== item.path) lines.push(`来源：${item.path}`)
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
 * 候选短标签，按「短且直观」到「长但唯一」排列：
 * 目标目录的末段名（WorkBuddyAI / WorkBuddy）→ 目标目录全路径 → 目标文件名 → 完整位置。
 */
function candidateLabels(item: BoxHintItem): string[] {
  const location = item.target?.trim() || item.path
  const dir = parentDir(location)
  const labels = [baseName(dir), dir, baseName(location), location]
  return labels.filter((label) => label !== '')
}

/**
 * 视觉上同名的条目才需要区分：返回 条目 id → 能彼此区分的短标签。
 * 取候选里第一个组内互不相同的层级，避免两条路径前缀相同、截断后仍一样。
 * 不冲突的条目不出现，界面保持紧凑。
 */
export function duplicateNameHints(items: readonly BoxHintItem[]): Map<string, string> {
  const groups = new Map<string, BoxHintItem[]>()
  for (const item of items) {
    const key = visualNameKey(item.name)
    const list = groups.get(key) ?? []
    list.push(item)
    groups.set(key, list)
  }

  const hints = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const candidates = group.map(candidateLabels)
    const levelCount = Math.max(...candidates.map((list) => list.length))
    let picked: string[] | null = null
    for (let level = 0; level < levelCount && !picked; level += 1) {
      const attempt = group.map((_, index) => {
        const list = candidates[index]!
        return list[level] ?? list[list.length - 1] ?? ''
      })
      if (attempt.every((label) => label !== '') && new Set(attempt).size === attempt.length) {
        picked = attempt
      }
    }
    group.forEach((item, index) => {
      const label =
        picked?.[index] ?? candidates[index]![candidates[index]!.length - 1] ?? item.path
      if (label) hints.set(item.id, label)
    })
  }
  return hints
}
