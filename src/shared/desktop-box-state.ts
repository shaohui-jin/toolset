/**
 * 桌面悬浮收纳盒的持久化状态与纯函数（多分区、记录模型、增删改排序、默认值）。
 *
 * 条目是自包含记录：加入时快照名称、图标与实际打开位置（target），
 * 之后打开 / 重命名 / 移出都只针对记录本身，与桌面上的原快捷方式或文件无关。
 * 不依赖 electron 与 DOM，主进程写盘与单测共用。
 */

export const BOX_TITLE_DEFAULT = '桌面收纳'
export const BOX_DEFAULT_PARTITION_TITLE = '常用'
export const BOX_MIN_WIDTH = 220
/** 折叠时窗口高度：头部 36px + 盒子上下 1px 边框，保证收起/展开头部几何完全一致。 */
export const BOX_COLLAPSED_HEIGHT = 38
export const BOX_MAX_ITEMS = 200
export const BOX_MAX_PARTITIONS = 8
export const BOX_TITLE_MAX_LENGTH = 30
export const PARTITION_TITLE_MAX_LENGTH = 20
export const BOX_ITEM_NAME_MAX_LENGTH = 60
/** 磁盘结构版本：2 起条目是自包含记录；3 起图标归一化；4 起支持 managed 托管条目。 */
export const BOX_STATE_VERSION = 4

export interface DesktopBoxBounds {
  x: number
  y: number
  width: number
  height: number
}

/** 收纳盒条目记录：加入时快照，后续操作只改这份记录。 */
export interface DesktopBoxEntry {
  id: string
  /** 添加时的来源路径（.lnk / 文件 / 文件夹）；仅作记录与提示，不作为打开依据。 */
  path: string
  /** 盒内显示名；重命名只改这里，不影响桌面文件。 */
  name: string
  /** 实际打开位置：快捷方式解析后的目标 / .url 的地址 / 普通路径自身。 */
  target: string
  /** 打开参数（.lnk 解析得到）；无则省略。 */
  targetArgs?: string
  /** 目标类型；仅网址快捷方式标记为 url，其余按本地路径处理。 */
  targetKind?: 'url'
  /** 添加时快照的图标 data URL；null 表示未取到。 */
  icon: string | null
  /** 普通文件/文件夹已移入整理目录下所属分区的子目录（target 是该子目录内路径，实物由应用管理）。 */
  managed?: true
  /** 旧版仅存路径迁移来的条目为 false，主进程 init 时补解析目标与图标后落盘。 */
  resolved?: false
}

export interface DesktopBoxPartition {
  id: string
  title: string
  entries: DesktopBoxEntry[]
}

export interface DesktopBoxPersisted {
  version: typeof BOX_STATE_VERSION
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
  id: string
  toPartitionId: string
  index: number
}

export function defaultBoxState(): DesktopBoxPersisted {
  return {
    version: BOX_STATE_VERSION,
    title: BOX_TITLE_DEFAULT,
    visible: false,
    collapsed: false,
    pinned: true,
    bounds: { x: 0, y: 0, width: 280, height: 320 },
    expandedHeight: 320,
    partitions: [{ id: 'p1', title: BOX_DEFAULT_PARTITION_TITLE, entries: [] }]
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

/** 条目显示名：trim、截断 60 字、空串回退原文件名。 */
export function sanitizeEntryName(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  const base = fallback.trim() || BOX_TITLE_DEFAULT
  return (text || base).slice(0, BOX_ITEM_NAME_MAX_LENGTH)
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

function baseNameOf(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed || path
}

/** 取下一批条目 id：e1、e2…（现有最大数字 +1 起，连续 count 个）。 */
export function nextEntryIds(partitions: DesktopBoxPartition[], count: number): string[] {
  let max = 0
  for (const partition of partitions) {
    for (const entry of partition.entries) {
      const match = /^e(\d+)$/.exec(entry.id)
      if (match) max = Math.max(max, Number(match[1]))
    }
  }
  return Array.from({ length: Math.max(0, count) }, (_, index) => `e${max + index + 1}`)
}

function cloneEntry(entry: DesktopBoxEntry): DesktopBoxEntry {
  return { ...entry }
}

function clonePartitions(partitions: DesktopBoxPartition[]): DesktopBoxPartition[] {
  return partitions.map((partition) => ({
    ...partition,
    entries: partition.entries.map(cloneEntry)
  }))
}

function countEntries(partitions: DesktopBoxPartition[]): number {
  return partitions.reduce((sum, partition) => sum + partition.entries.length, 0)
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

function createLegacyEntry(path: string, id: string): DesktopBoxEntry {
  return {
    id,
    path,
    name: baseNameOf(path).slice(0, BOX_ITEM_NAME_MAX_LENGTH),
    target: path,
    icon: null,
    resolved: false
  }
}

/** 旧版数据：分区里是 string[]（更早是顶层 items: string[]），迁移成待补全的记录。 */
function migrateLegacyPartitions(raw: unknown, seen: Set<string>): DesktopBoxPartition[] {
  const rawList = Array.isArray(raw) ? raw : []
  const list: DesktopBoxPartition[] = []
  const usedIds = new Set<string>()
  let totalItems = 0
  let autoId = 1

  const allocId = (): string => {
    while (usedIds.has(`e${autoId}`)) autoId += 1
    const id = `e${autoId}`
    autoId += 1
    usedIds.add(id)
    return id
  }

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

    const paths: string[] = []
    const rawItems = Array.isArray(value.items) ? value.items : []
    for (const item of rawItems) {
      if (totalItems >= BOX_MAX_ITEMS) break
      const before = paths.length
      collectPath(item, seen, paths)
      if (paths.length > before) totalItems += 1
    }
    list.push({ id, title, entries: paths.map((path) => createLegacyEntry(path, allocId())) })
  }

  if (list.length === 0) {
    const paths: string[] = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (totalItems >= BOX_MAX_ITEMS) break
        const before = paths.length
        collectPath(item, seen, paths)
        if (paths.length > before) totalItems += 1
      }
    }
    list.push({
      id: 'p1',
      title: BOX_DEFAULT_PARTITION_TITLE,
      entries: paths.map((path) => createLegacyEntry(path, allocId()))
    })
  }
  return list
}

function sanitizeEntry(
  raw: unknown,
  usedIds: Set<string>,
  allocateId: () => string
): DesktopBoxEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const path = typeof value.path === 'string' ? value.path.trim() : ''
  if (!path) return null
  const rawTarget = typeof value.target === 'string' ? value.target.trim() : ''
  const target = rawTarget || path
  const fallbackName = baseNameOf(path)
  let id = typeof value.id === 'string' ? value.id.trim() : ''
  if (!id || usedIds.has(id)) id = allocateId()
  usedIds.add(id)

  const rawArgs = typeof value.targetArgs === 'string' ? value.targetArgs.trim() : ''
  const rawIcon =
    typeof value.icon === 'string' && value.icon.startsWith('data:image/') ? value.icon : null

  const entry: DesktopBoxEntry = {
    id,
    path,
    name: sanitizeEntryName(value.name, fallbackName),
    target,
    icon: rawIcon
  }
  if (rawArgs) entry.targetArgs = rawArgs
  if (value.targetKind === 'url') entry.targetKind = 'url'
  if (value.managed === true) entry.managed = true
  if (value.resolved === false) entry.resolved = false
  return entry
}

function sanitizeEntries(raw: unknown, seenPaths: Set<string>): DesktopBoxPartition[] {
  const rawList = Array.isArray(raw) ? raw : []
  const list: DesktopBoxPartition[] = []
  const usedPartitionIds = new Set<string>()
  const usedEntryIds = new Set<string>()
  let totalItems = 0
  let autoEntryId = 1

  const allocateEntryId = (): string => {
    while (usedEntryIds.has(`e${autoEntryId}`)) autoEntryId += 1
    const id = `e${autoEntryId}`
    autoEntryId += 1
    usedEntryIds.add(id)
    return id
  }

  for (let index = 0; index < rawList.length; index += 1) {
    if (list.length >= BOX_MAX_PARTITIONS) break
    const entry = rawList[index]
    if (!entry || typeof entry !== 'object') continue
    const value = entry as Record<string, unknown>

    let id = typeof value.id === 'string' ? value.id.trim() : ''
    if (!id || usedPartitionIds.has(id)) id = nextPartitionId(list)
    usedPartitionIds.add(id)

    const rawTitle = typeof value.title === 'string' ? value.title.trim() : ''
    const fallbackTitle = `分区 ${id.replace(/^p/, '') || index + 1}`
    const title = (rawTitle || fallbackTitle).slice(0, PARTITION_TITLE_MAX_LENGTH)

    const entries: DesktopBoxEntry[] = []
    const rawEntries = Array.isArray(value.entries) ? value.entries : []
    for (const item of rawEntries) {
      if (totalItems >= BOX_MAX_ITEMS) break
      const parsed = sanitizeEntry(item, usedEntryIds, allocateEntryId)
      if (!parsed) continue
      const key = parsed.path.toLowerCase()
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      entries.push(parsed)
      totalItems += 1
    }
    list.push({ id, title, entries })
  }

  if (list.length === 0) {
    list.push({ id: 'p1', title: BOX_DEFAULT_PARTITION_TITLE, entries: [] })
  }
  return list
}

/** 收窄磁盘上的盒子状态；旧版仅存路径的数据自动迁移成待补全的记录；缺字段回退默认。 */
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
  const version = typeof value.version === 'number' ? value.version : 0
  const isRecordState = version >= 2 && Array.isArray(value.partitions)
  const partitions = isRecordState
    ? sanitizeEntries(value.partitions, seen)
    : migrateLegacyPartitions(
        Array.isArray(value.partitions) ? value.partitions : value.items,
        seen
      )

  return {
    version: BOX_STATE_VERSION,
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

/** 追加记录到指定分区（找不到回退第一个）；按来源路径跨分区全局去重、总量 200 封顶。 */
export function addEntriesToPartition(
  partitions: DesktopBoxPartition[],
  partitionId: string,
  incoming: DesktopBoxEntry[]
): { partitions: DesktopBoxPartition[]; added: number } {
  const next = clonePartitions(partitions)
  const target = next.find((partition) => partition.id === partitionId) ?? next[0]
  if (!target) return { partitions: next, added: 0 }
  const seen = new Set<string>()
  for (const partition of next) {
    for (const entry of partition.entries) seen.add(entry.path.toLowerCase())
  }
  let total = countEntries(next)
  let added = 0
  for (const entry of incoming) {
    const key = entry.path.toLowerCase()
    if (seen.has(key)) continue
    if (total >= BOX_MAX_ITEMS) break
    seen.add(key)
    target.entries.push(cloneEntry(entry))
    total += 1
    added += 1
  }
  return { partitions: next, added }
}

/** 按记录 id 从所有分区移出（只移除记录，不碰文件）。 */
export function removeEntryFromPartitions(
  partitions: DesktopBoxPartition[],
  id: string
): DesktopBoxPartition[] {
  const targetId = id.trim()
  if (!targetId) return clonePartitions(partitions)
  return partitions.map((partition) => ({
    ...partition,
    entries: partition.entries.filter((entry) => entry.id !== targetId)
  }))
}

/** 重命名记录（只改盒内显示名）；空串忽略、截断 60 字。 */
export function renameEntryInPartitions(
  partitions: DesktopBoxPartition[],
  id: string,
  name: string
): DesktopBoxPartition[] {
  const targetId = id.trim()
  const text = typeof name === 'string' ? name.trim() : ''
  if (!targetId || !text) return clonePartitions(partitions)
  const nextName = text.slice(0, BOX_ITEM_NAME_MAX_LENGTH)
  return partitions.map((partition) => ({
    ...partition,
    entries: partition.entries.map((entry) =>
      entry.id === targetId ? { ...entry, name: nextName } : cloneEntry(entry)
    )
  }))
}

/**
 * 移动或排序记录：按 id 从原分区摘除后插入目标分区。
 * index 是摘除后列表里的插入位置（越界会 clamp 到 0..len）。
 */
export function moveBoxEntry(
  partitions: DesktopBoxPartition[],
  input: DesktopBoxMoveInput
): DesktopBoxPartition[] {
  const next = clonePartitions(partitions)
  const targetId = input.id.trim()
  const source = next.find((partition) => partition.entries.some((entry) => entry.id === targetId))
  if (!source) return next
  const target = next.find((partition) => partition.id === input.toPartitionId)
  if (!target) return next
  const sourceIndex = source.entries.findIndex((entry) => entry.id === targetId)
  const [moved] = source.entries.splice(sourceIndex, 1)
  if (!moved) return next
  const position = clamp(
    typeof input.index === 'number' && Number.isFinite(input.index) ? Math.round(input.index) : 0,
    0,
    target.entries.length
  )
  target.entries.splice(position, 0, moved)
  return next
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
    partitions: [...clonePartitions(partitions), { id, title: name, entries: [] }],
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
      ? { ...partition, title: name, entries: partition.entries.map(cloneEntry) }
      : { ...partition, entries: partition.entries.map(cloneEntry) }
  )
}

/** 删除分区（只移除记录）；只剩一个分区时抛错。 */
export function removePartition(
  partitions: DesktopBoxPartition[],
  id: string
): DesktopBoxPartition[] {
  if (partitions.length <= 1) throw new Error('至少保留一个分区')
  if (!partitions.some((partition) => partition.id === id)) return clonePartitions(partitions)
  return partitions
    .filter((partition) => partition.id !== id)
    .map((partition) => ({ ...partition, entries: partition.entries.map(cloneEntry) }))
}
