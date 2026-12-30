/**
 * 桌面悬浮收纳盒的持久化状态与纯函数（收窄 / 增删条目 / 默认值）。
 * 不依赖 electron 与 DOM，主进程写盘与单测共用。
 */

export const BOX_TITLE_DEFAULT = '桌面收纳'
export const BOX_MIN_WIDTH = 220
export const BOX_COLLAPSED_HEIGHT = 44
export const BOX_MAX_ITEMS = 200

export interface DesktopBoxBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface DesktopBoxPersisted {
  title: string
  visible: boolean
  collapsed: boolean
  pinned: boolean
  bounds: DesktopBoxBounds
  /** 展开时记住的高度；折叠时窗口高度是 BOX_COLLAPSED_HEIGHT */
  expandedHeight: number
  items: string[]
}

export function defaultBoxState(): DesktopBoxPersisted {
  return {
    title: BOX_TITLE_DEFAULT,
    visible: false,
    collapsed: false,
    pinned: true,
    bounds: { x: 0, y: 0, width: 280, height: 320 },
    expandedHeight: 320,
    items: []
  }
}

function toInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 收窄磁盘上的盒子状态；缺字段/类型不对一律回退默认值，条目去重并封顶。 */
export function sanitizeBoxState(raw: unknown): DesktopBoxPersisted {
  const base = defaultBoxState()
  if (!raw || typeof raw !== 'object') return base
  const value = raw as Record<string, unknown>
  const titleRaw = typeof value.title === 'string' ? value.title.trim() : ''
  const title = (titleRaw || base.title).slice(0, 40)

  const rawBounds =
    value.bounds && typeof value.bounds === 'object'
      ? (value.bounds as Record<string, unknown>)
      : {}
  const width = clamp(toInt(rawBounds.width, base.bounds.width), BOX_MIN_WIDTH, 2000)
  const height = clamp(toInt(rawBounds.height, base.bounds.height), 80, 2000)
  const expandedHeight = clamp(toInt(value.expandedHeight, height), 80, 2000)

  const items: string[] = []
  const seen = new Set<string>()
  const rawItems = Array.isArray(value.items) ? value.items : []
  for (const item of rawItems) {
    if (typeof item !== 'string') continue
    const path = item.trim()
    if (!path) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    items.push(path)
    if (items.length >= BOX_MAX_ITEMS) break
  }

  return {
    title,
    visible: value.visible === true,
    collapsed: value.collapsed === true,
    pinned: value.pinned !== false,
    bounds: {
      x: toInt(rawBounds.x, base.bounds.x),
      y: toInt(rawBounds.y, base.bounds.y),
      width,
      height
    },
    expandedHeight,
    items
  }
}

/** 追加条目：不区分大小写去重、保持原有顺序、到上限停止。 */
export function addBoxItems(
  existing: string[],
  incoming: string[]
): { items: string[]; added: number } {
  const seen = new Set(existing.map((item) => item.toLowerCase()))
  const items = [...existing]
  let added = 0
  for (const raw of incoming) {
    const path = raw.trim()
    if (!path) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    if (items.length >= BOX_MAX_ITEMS) break
    seen.add(key)
    items.push(path)
    added += 1
  }
  return { items, added }
}

export function removeBoxItem(items: string[], target: string): string[] {
  const key = target.trim().toLowerCase()
  return items.filter((item) => item.toLowerCase() !== key)
}
