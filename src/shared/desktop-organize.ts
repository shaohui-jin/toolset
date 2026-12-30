import type {
  DesktopCategory,
  DesktopOrganizeConfig,
  DesktopRuleCategory,
  DesktopRules,
  DesktopSkipped
} from './contract'

/**
 * 桌面自动归类的纯函数：扩展名 → 类别、目标重名处理、移动计划。
 * 不碰文件系统，主进程与单测共用。
 */

/** 一键整理的目标根目录名：<桌面>/整理 */
export const ORGANIZE_FOLDER = '整理'

export const CATEGORY_ORDER: DesktopCategory[] = [
  'folder',
  'shortcut',
  'image',
  'document',
  'archive',
  'installer',
  'media',
  'other'
]

/** 中文名同时用作整理目录下的子文件夹名。 */
export const CATEGORY_LABELS: Record<DesktopCategory, string> = {
  folder: '文件夹',
  shortcut: '快捷方式',
  image: '图片',
  document: '文档',
  archive: '压缩包',
  installer: '安装包',
  media: '音视频',
  other: '其他'
}

/** 会被一键整理移动的类别（文件夹与快捷方式不动）。 */
export const MOVABLE_CATEGORIES: DesktopCategory[] = [
  'image',
  'document',
  'archive',
  'installer',
  'media',
  'other'
]

/** 可编辑分类规则的类别（folder / shortcut 固定，other 为兜底）。 */
export const RULE_CATEGORIES: DesktopRuleCategory[] = [
  'image',
  'document',
  'archive',
  'installer',
  'media'
]

/** 默认扩展名规则（图片 / 文档 / 压缩包 / 安装包 / 音视频）；other 是兜底类别没有列表。 */
export const DEFAULT_RULES: DesktopRules = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'avif', 'heic'],
  document: ['txt', 'md', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'rtf', 'wps'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'],
  installer: ['exe', 'msi', 'msix', 'bat', 'cmd'],
  media: [
    'mp3',
    'wav',
    'flac',
    'aac',
    'm4a',
    'ogg',
    'mp4',
    'mkv',
    'avi',
    'mov',
    'wmv',
    'webm',
    'flv'
  ]
}

export const DEFAULT_ORGANIZE_CONFIG: DesktopOrganizeConfig = {
  targetDir: null,
  rules: DEFAULT_RULES
}

/** 收窄用户配置的规则：小写、去点、去非法字符、跨类别先到先得；空列表回退默认。 */
export function normalizeDesktopRules(input: unknown): DesktopRules {
  const raw =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {}
  const seen = new Set<string>()
  const result = {} as DesktopRules
  for (const category of RULE_CATEGORIES) {
    const rawList = Array.isArray(raw[category]) ? (raw[category] as unknown[]) : null
    const list: string[] = []
    if (rawList) {
      for (const item of rawList) {
        if (typeof item !== 'string') continue
        const ext = item.trim().toLowerCase().replace(/^\.+/, '')
        if (!/^[a-z0-9+_-]+$/.test(ext)) continue
        if (seen.has(ext)) continue
        seen.add(ext)
        list.push(ext)
      }
    }
    if (list.length > 0) {
      result[category] = list
      continue
    }
    const fallback = DEFAULT_RULES[category].filter((ext) => !seen.has(ext))
    for (const ext of fallback) seen.add(ext)
    result[category] = fallback
  }
  return result
}

const IGNORED_NAMES = new Set(['desktop.ini', 'thumbs.db'])

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return ''
  return name.slice(dot + 1).toLowerCase()
}

export function isShortcutExtension(ext: string): boolean {
  const lower = ext.toLowerCase()
  return lower === 'lnk' || lower === 'url'
}

export function isIgnoredDesktopName(name: string): boolean {
  return name.startsWith('.') || IGNORED_NAMES.has(name.toLowerCase())
}

export interface DesktopClassifyInput {
  name: string
  isDir: boolean
  ext: string
}

export function categoryOf(
  entry: DesktopClassifyInput,
  rules: DesktopRules = DEFAULT_RULES
): DesktopCategory {
  if (entry.isDir) return 'folder'
  const ext = entry.ext.toLowerCase()
  if (isShortcutExtension(ext)) return 'shortcut'
  for (const category of RULE_CATEGORIES) {
    const list = rules[category] ?? DEFAULT_RULES[category]
    if (list.includes(ext)) return category
  }
  return 'other'
}

export function isOrganizable(
  entry: DesktopClassifyInput,
  rules: DesktopRules = DEFAULT_RULES
): boolean {
  if (entry.isDir) return false
  if (isIgnoredDesktopName(entry.name)) return false
  return categoryOf(entry, rules) !== 'shortcut'
}

/**
 * 冲突时在扩展名前加 ` (2)`、` (3)`…；不区分大小写判重（Windows 语义）。
 * 无扩展名（或只有开头的点）直接追加编号。
 */
export function uniqueTargetName(name: string, taken: Set<string>): string {
  const lowerTaken = new Set<string>()
  for (const item of taken) lowerTaken.add(item.toLowerCase())
  if (!lowerTaken.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const hasExt = dot > 0
  const stem = hasExt ? name.slice(0, dot) : name
  const ext = hasExt ? name.slice(dot) : ''
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${stem} (${index})${ext}`
    if (!lowerTaken.has(candidate.toLowerCase())) return candidate
  }
  throw new Error('同名文件太多，无法生成目标文件名')
}

export interface PlannedMove {
  name: string
  category: DesktopCategory
  targetName: string
}

export interface DesktopMovePlan {
  moves: PlannedMove[]
  skipped: DesktopSkipped[]
}

/**
 * 生成移动计划。
 *
 * existing 是整理目录里各分类文件夹当前已有的文件名（键为类别 id）；
 * 规划出的目标名会同时避开已有文件与本次其它计划（不区分大小写）。
 */
export function planDesktopMoves(
  entries: DesktopClassifyInput[],
  existing: Partial<Record<DesktopCategory, string[]>>,
  rules: DesktopRules = DEFAULT_RULES
): DesktopMovePlan {
  const taken: Partial<Record<DesktopCategory, Set<string>>> = {}
  for (const category of MOVABLE_CATEGORIES) {
    taken[category] = new Set((existing[category] ?? []).map((item) => item.toLowerCase()))
  }
  const sorted = [...entries].sort((a, b) => {
    const order =
      CATEGORY_ORDER.indexOf(categoryOf(a, rules)) - CATEGORY_ORDER.indexOf(categoryOf(b, rules))
    return order !== 0 ? order : a.name.localeCompare(b.name, 'zh-CN')
  })
  const moves: PlannedMove[] = []
  const skipped: DesktopSkipped[] = []
  for (const entry of sorted) {
    if (isIgnoredDesktopName(entry.name)) {
      skipped.push({ name: entry.name, reason: '隐藏或系统文件' })
      continue
    }
    if (entry.isDir) {
      skipped.push({ name: entry.name, reason: '文件夹不移动' })
      continue
    }
    const category = categoryOf(entry, rules)
    if (category === 'shortcut') {
      skipped.push({ name: entry.name, reason: '快捷方式不移动' })
      continue
    }
    const bucket = taken[category] ?? new Set<string>()
    taken[category] = bucket
    const targetName = uniqueTargetName(entry.name, bucket)
    bucket.add(targetName.toLowerCase())
    moves.push({ name: entry.name, category, targetName })
  }
  return { moves, skipped }
}
