/**
 * 桌面悬浮收纳盒的持久化状态与纯函数（多分区、收窄 / 增删改排序 / 默认值）。
 * 不依赖 electron 与 DOM，主进程写盘与单测共用。
 */

export const BOX_TITLE_DEFAULT = '桌面收纳'
export const BOX_DEFAULT_PARTITION_TITLE = '常用'
export const BOX_MIN_WIDTH = 220
export const BOX_COLLAPSED_HEIGHT = 44
export const BOX_MAX_ITEMS = 200
export const BOX_MAX_PARTITIONS = 8
export const BOX_TITLE_MAX_LENGTH = 30
export const PARTITION_TITLE_MAX_LENGTH = 20

export interface DesktopBoxBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface DesktopBoxPartition {
  id: string
  title: string
  items: string[]
}

export interface DesktopBoxPersisted {
  title: string
  visible: boolean
  collapsed: boolean
  pinned: boolean
  bounds: DesktopBoxBounds
  /** 展开时记住的高度；折叠时窗口高度是 BOX_COLLAPSED_HEIGHT */
  expandedHeight: number
  partitions: DesktopBoxPartition[]
}

export interface DesktopBoxMoveInput {
  path: string
  toPartitionId: string
  index: number
}

export function defaultBoxState(): DesktopBoxPersisted {
  return {
    title: BOX_TITLE_DEFAULT,
    visible: false,
    collapsed: false,
    pinned: true,
    bounds: { x: 0, y: 0, width: 280, height: 320 },
    expandedHeight: 320,
    partitions: [{ id: 'p1', title: BOX_DEFAULT_PARTITION_TITLE, items: [] }]
  }
}

function toInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 窗口标题：trim、截断 30 字、空串回退默认。 */
export function sanitizeBoxTitle(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  return (text || BOX_TITLE_DEFAULT).slice(0, BOX_TITLE_MAX_LENGTH)
}

/** 取下一个分区 id：p1、p2…（现有最大数字 +1）。 */
export function nextPartitionId(partitions: DesktopBoxPartition[]): string {
  let max = 0
  for (const partition of partitions) {
    const match = /^p(\d+)$/.exec(partition.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `p${max + 1}`
}

function collectPath(raw: unknown, seen: Set<string>, out: string[]): void {
  if (typeof raw !== 'string') return
  const path = raw.trim()
  if (!path) return
  const key = path.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  out.push(path)
}

function sanitizePartitions(raw: unknown, seen: Set<string>): DesktopBoxPartition[] {
  const rawList = Array.isArray(raw) ? raw : []
  const list: DesktopBoxPartition[] = []
  const usedIds = new Set<string>()
  let totalItems = 0

  for (let index = 0; index < rawList.length; index += 1) {
    if (list.length >= BOX_MAX_PARTITIONS) break
    const entry = rawList[index]
    if (!entry || typeof entry !== 'object') continue
    const value = entry as Record<string, unknown>

    let id = typeof value.id === 'string' ? value.id.trim() : ''
    if (!id || usedIds.has(id)) id = nextPartitionId(list)
    usedIds.add(id)

    const rawTitle = typeof value.title === 'string' ? value.title.trim() : ''
    const fallbackTitle = `分区 ${id.replace(/^p/, '') || index + 1}`
    const title = (rawTitle || fallbackTitle).slice(0, PARTITION_TITLE_MAX_LENGTH)

    const items: string[] = []
    const rawItems = Array.isArray(value.items) ? value.items : []
    for (const item of rawItems) {
      if (totalItems >= BOX_MAX_ITEMS) break
      const before = items.length
      collectPath(item, seen, items)
      if (items.length > before) totalItems += 1
    }
    list.push({ id, title, items })
  }

  if (list.length === 0) {
    // 旧版单盒数据：{ items: string[] } 无损迁移成「常用」分区
    const items: string[] = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (items.length >= BOX_MAX_ITEMS) break
        collectPath(item, seen, items)
      }
    }
    list.push({ id: 'p1', title: BOX_DEFAULT_PARTITION_TITLE, items })
  }
  return list
}

/** 收窄磁盘上的盒子状态；旧版 items 自动迁移成「常用」分区；缺字段回退默认。 */
export function sanitizeBoxState(raw: unknown): DesktopBoxPersisted {
  const base = defaultBoxState()
  if (!raw || typeof raw !== 'object') return base
  const value = raw as Record<string, unknown>
  const title = sanitizeBoxTitle(value.title)

  const rawBounds =
    value.bounds && typeof value.bounds === 'object'
      ? (value.bounds as Record<string, unknown>)
      : {}
  const width = clamp(toInt(rawBounds.width, base.bounds.width), BOX_MIN_WIDTH, 2000)
  const height = clamp(toInt(rawBounds.height, base.bounds.height), 80, 2000)
  const expandedHeight = clamp(toInt(value.expandedHeight, height), 80, 2000)

  const seen = new Set<string>()
  const partitions = Array.isArray(value.partitions)
    ? sanitizePartitions(value.partitions, seen)
    : sanitizePartitions(value.items, seen)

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
    partitions
  }
}

function clonePartitions(partitions: DesktopBoxPartition[]): DesktopBoxPartition[] {
  return partitions.map((partition) => ({ ...partition, items: [...partition.items] }))
}

function countItems(partitions: DesktopBoxPartition[]): number {
  return partitions.reduce((sum, partition) => sum + partition.items.length, 0)
}

/** 追加条目到指定分区（找不到回退第一个）；跨分区全局去重、总量 200 封顶。 */
export function addItemsToPartition(
  partitions: DesktopBoxPartition[],
  partitionId: string,
  incoming: string[]
): { partitions: DesktopBoxPartition[]; added: number } {
  const next = clonePartitions(partitions)
  const target = next.find((partition) => partition.id === partitionId) ?? next[0]
  if (!target) return { partitions: next, added: 0 }
  const seen = new Set<string>()
  for (const partition of next) {
    for (const item of partition.items) seen.add(item.toLowerCase())
  }
  let total = countItems(next)
  let added = 0
  for (const raw of incoming) {
    if (typeof raw !== 'string') continue
    const path = raw.trim()
    if (!path) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    if (total >= BOX_MAX_ITEMS) break
    seen.add(key)
    target.items.push(path)
    total += 1
    added += 1
  }
  return { partitions: next, added }
}

/** 从所有分区移除某个路径（只移除引用，不碰文件）。 */
export function removeItemFromPartitions(
  partitions: DesktopBoxPartition[],
  target: string
): DesktopBoxPartition[] {
  const key = target.trim().toLowerCase()
  if (!key) return clonePartitions(partitions)
  return partitions.map((partition) => ({
    ...partition,
    items: partition.items.filter((item) => item.toLowerCase() !== key)
  }))
}

/**
 * 移动或排序条目：从原分区摘除后插入目标分区。
 * index 是摘除后列表里的插入位置（越界会 clamp 到 0..len）。
 */
export function moveBoxItem(
  partitions: DesktopBoxPartition[],
  input: DesktopBoxMoveInput
): DesktopBoxPartition[] {
  const next = clonePartitions(partitions)
  const key = input.path.trim().toLowerCase()
  const source = next.find((partition) =>
    partition.items.some((item) => item.toLowerCase() === key)
  )
  if (!source) return next
  const target = next.find((partition) => partition.id === input.toPartitionId)
  if (!target) return next
  const sourceIndex = source.items.findIndex((item) => item.toLowerCase() === key)
  const [moved] = source.items.splice(sourceIndex, 1)
  if (!moved) return next
  const position = clamp(
    typeof input.index === 'number' && Number.isFinite(input.index) ? Math.round(input.index) : 0,
    0,
    target.items.length
  )
  target.items.splice(position, 0, moved)
  return next
}

function baseNameOf(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/** 分区内按文件名排序（中文按拼音顺序）。 */
export function sortPartitionByName(
  partitions: DesktopBoxPartition[],
  partitionId: string
): DesktopBoxPartition[] {
  return partitions.map((partition) => {
    if (partition.id !== partitionId) return { ...partition, items: [...partition.items] }
    return {
      ...partition,
      items: [...partition.items].sort((a, b) =>
        baseNameOf(a).localeCompare(baseNameOf(b), 'zh-CN')
      )
    }
  })
}

/** 新建分区；超过 8 个抛错；默认标题「分区 N」（N 取 id 的数字后缀）。 */
export function addPartition(
  partitions: DesktopBoxPartition[],
  title?: string
): { partitions: DesktopBoxPartition[]; id: string } {
  if (partitions.length >= BOX_MAX_PARTITIONS) {
    throw new Error(`最多 ${BOX_MAX_PARTITIONS} 个分区`)
  }
  const id = nextPartitionId(partitions)
  const rawTitle = typeof title === 'string' ? title.trim() : ''
  const fallback = `分区 ${id.replace(/^p/, '')}`
  const name = (rawTitle || fallback).slice(0, PARTITION_TITLE_MAX_LENGTH)
  return {
    partitions: [...clonePartitions(partitions), { id, title: name, items: [] }],
    id
  }
}

/** 分区改名：空串忽略、截断 20 字。 */
export function renamePartition(
  partitions: DesktopBoxPartition[],
  id: string,
  title: string
): DesktopBoxPartition[] {
  const trimmed = typeof title === 'string' ? title.trim() : ''
  if (!trimmed) return clonePartitions(partitions)
  const name = trimmed.slice(0, PARTITION_TITLE_MAX_LENGTH)
  return partitions.map((partition) =>
    partition.id === id
      ? { ...partition, title: name, items: [...partition.items] }
      : { ...partition, items: [...partition.items] }
  )
}

/** 删除分区（只移除引用）；只剩一个分区时抛错。 */
export function removePartition(
  partitions: DesktopBoxPartition[],
  id: string
): DesktopBoxPartition[] {
  if (partitions.length <= 1) throw new Error('至少保留一个分区')
  if (!partitions.some((partition) => partition.id === id)) return clonePartitions(partitions)
  return partitions
    .filter((partition) => partition.id !== id)
    .map((partition) => ({ ...partition, items: [...partition.items] }))
}
