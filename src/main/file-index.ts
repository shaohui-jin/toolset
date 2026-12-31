import { existsSync, watch, type FSWatcher } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { FileHit, IndexStatus } from '../shared/contract'
import { shouldSkipDir, shouldSkipHidden } from './path-rules.ts'

/**
 * 文件索引与搜索。
 *
 * 没有 Everything 可用，只能自己扫。全盘扫一次很慢，所以是「后台建索引 +
 * 内存过滤」而不是每次现搜：现搜一个大盘要几十秒，那不叫搜索。
 *
 * 三条取舍：
 *   1. 索引只存路径与元信息，不存内容。存内容会让索引文件涨到几百 MB。
 *   2. 跳过依赖目录与系统目录。它们占全盘文件数的一大半，
 *      而用户从来不会去搜里面的东西。规则统一在 path-rules.ts。
 *   3. 单个根目录扫描失败不影响其它根。权限不够的目录直接跳过。
 */

/** 索引条目的最小形态。省掉多余字段能显著压小索引文件。 */
export interface IndexEntry {
  /** 完整路径 */
  p: string
  /** 文件名（小写，用于匹配） */
  n: string
  /** 字节数 */
  s: number
  /** 修改时间 */
  m: number
}

interface IndexFile {
  /** 建立索引的时间 */
  builtAt: number
  /** 扫过的根目录 */
  roots: string[]
  entries: IndexEntry[]
}

const MAX_ENTRIES = 500_000

/** 一次增量刷新里脏目录超过这个数，增量不划算，直接整盘重扫。 */
const MAX_DIRTY_DIRS = 200
/** 变化停下来多久后做一次增量刷新。 */
const REFRESH_DEBOUNCE_MS = 1200
/** 增量刷新后隔多久把索引写回磁盘（避免频繁整文件重写）。 */
const PERSIST_DEBOUNCE_MS = 30_000
/** 索引超过这个时长没更新，启动时在后台重扫一次，补上应用没运行期间的变化。 */
const STALE_MS = 12 * 60 * 60 * 1000

export interface IndexStore {
  read: () => Promise<IndexFile | null>
  write: (data: IndexFile) => Promise<void>
  file: () => string
}

let store: IndexStore | null = null

export function useIndexStore(next: IndexStore): void {
  store = next
}

let entries: IndexEntry[] = []
let builtAt = 0
let scanning = false
let scannedCount = 0
let currentRoot = ''
let lastError: string | null = null
/** 建索引时扫过的根，增量刷新与落盘都用它。 */
let scannedRoots: string[] = []

/* ---------- 自动跟随文件变化 ---------- */

let refreshing = false
let watching = false
let watchers: FSWatcher[] = []
const dirtyDirs = new Set<string>()
const dirtySubtrees = new Set<string>()
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let persistTimer: ReturnType<typeof setTimeout> | null = null
let changeListener: (() => void) | null = null

export function status(): IndexStatus {
  return {
    entries: entries.length,
    builtAt: builtAt || null,
    scanning,
    refreshing,
    watching,
    scannedCount,
    currentRoot,
    error: lastError
  }
}

/** 索引快照（只读）：重复文件扫描按它挑候选。 */
export function snapshot(): IndexEntry[] {
  return entries
}

/** 索引是不是已经太久没更新，需要在启动时后台重扫一次。 */
export function isStale(now: number = Date.now()): boolean {
  return builtAt > 0 && now - builtAt > STALE_MS
}

function rootsToScan(): string[] {
  const home = homedir()
  const roots = [home, join(home, 'Desktop'), join(home, 'Documents'), join(home, 'Downloads')]

  // 各盘根也扫，但只扫一层深度的常见目录，不做整盘递归：
  // 整盘递归在机械盘上要十几分钟，用户等不起。
  for (const letter of 'CDEFGH') {
    const root = `${letter}:\\`
    if (existsSync(root)) roots.push(root)
  }
  return [...new Set(roots)].filter((item) => existsSync(item))
}

/**
 * 按路径去重（不区分大小写），保留先出现的那条。
 *
 * 多个根会互相包含：用户目录在 C 盘里，桌面 / 文档 / 下载又在用户目录里。
 * 以前这些目录会被各扫一遍，索引里同一路径出现两三次；搜索出来就是
 * 两条一模一样的行，启动器按路径当 key 高亮还会一次亮两行。
 */
export function dedupeEntries(list: IndexEntry[]): IndexEntry[] {
  const seen = new Set<string>()
  const out: IndexEntry[] = []
  for (const item of list) {
    const key = item.p.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * 建索引。
 *
 * 分两阶段：先扫用户目录（快、命中率高），再扫各盘根（慢）。
 * 用户打开搜索页时通常第一阶段的已经有结果了。
 */
export async function build(onProgress?: () => void): Promise<IndexStatus> {
  if (scanning) return status()
  scanning = true
  scannedCount = 0
  lastError = null

  const collected: IndexEntry[] = []
  const roots = rootsToScan()
  scannedRoots = roots
  // 每个目录只进一次：用户目录、桌面 / 文档 / 下载与 C 盘根互相包含，
  // 不记已访问目录的话同一个文件会被扫进来两遍。
  const visitedDirs = new Set<string>()

  try {
    for (const root of roots) {
      currentRoot = root
      onProgress?.()
      await walk(root, 0, collected, onProgress, visitedDirs)
      if (collected.length >= MAX_ENTRIES) {
        lastError = `已到 ${MAX_ENTRIES} 条上限，索引可能不全`
        break
      }
    }

    entries = dedupeEntries(collected)
    builtAt = Date.now()
    await persist({ builtAt, roots, entries })
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
  } finally {
    scanning = false
    currentRoot = ''
    onProgress?.()
  }

  // 扫描期间收到过变化事件：补一次增量，免得那次变化被漏掉。
  if (dirtyDirs.size > 0 || dirtySubtrees.size > 0) scheduleRefresh()

  return status()
}

async function persist(data: IndexFile): Promise<void> {
  if (store) {
    try {
      await store.write(data)
    } catch {
      // 存不下不影响本次会话的搜索。
    }
  }
}

/* ---------- 增量刷新与监听 ---------- */

/** 目录路径统一成小写、以分隔符结尾，方便做前缀比较。 */
function normDir(path: string): string {
  const lower = path.toLowerCase()
  return lower.endsWith('\\') || lower.endsWith('/') ? lower : `${lower}\\`
}

/** 文件路径的父目录（小写），用来把一条索引项归到它所在的目录。 */
export function parentKey(path: string): string {
  const at = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  if (at <= 0) return path.toLowerCase()
  // 盘符根下的文件（C:\a.txt）父目录是 C:\，分隔符要留下。
  const end = path[at - 1] === ':' ? at + 1 : at
  return path.slice(0, end).toLowerCase()
}

/**
 * 监听哪些根。
 *
 * 用户目录在 C 盘里，各盘根也在监听列表里 —— 只留最外层的那几个，
 * 否则同一个文件的变化会被父子两个监听器各报一次。
 */
export function watchRoots(roots: string[]): string[] {
  return roots.filter((root) => {
    const key = normDir(root)
    return !roots.some((other) => other !== root && key.startsWith(normDir(other)))
  })
}

/** 路径是否落在索引会跳过的目录里（依赖、系统目录、点开头的目录）。 */
export function isIgnoredDir(path: string, roots: string[]): boolean {
  const lower = path.toLowerCase()
  for (const root of roots) {
    const key = normDir(root)
    if (!lower.startsWith(key)) continue
    for (const segment of lower.slice(key.length).split(/[\\/]/)) {
      if (!segment) continue
      if (shouldSkipDir(segment, 'index')) return true
      if (shouldSkipHidden('index') && segment.startsWith('.')) return true
    }
    return false
  }
  // 不在任何根下：索引本来就不管它。
  return true
}

function scheduleRefresh(): void {
  if (refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refresh()
  }, REFRESH_DEBOUNCE_MS)
}

function schedulePersist(): void {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    void persist({ builtAt, roots: scannedRoots, entries })
  }, PERSIST_DEBOUNCE_MS)
}

/** 收到一个文件变化事件：记下要重扫的目录与要清掉的旧子树。 */
function markDirty(changed: string): void {
  const parent = dirname(changed)
  if (isIgnoredDir(parent, scannedRoots)) return
  if (isIgnoredDir(changed, scannedRoots)) return
  dirtyDirs.add(parent)
  dirtySubtrees.add(changed)
  scheduleRefresh()
}

/** 只读一层目录里的文件（跳过隐藏文件与不可读项），用于增量刷新。 */
async function readFilesIn(dir: string, out: IndexEntry[], visited: Set<string>): Promise<void> {
  const key = dir.toLowerCase()
  if (visited.has(key)) return
  visited.add(key)

  let items
  try {
    items = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const item of items) {
    if (out.length >= MAX_ENTRIES) return
    if (!item.isFile()) continue
    const lower = item.name.toLowerCase()
    if (lower.startsWith('.')) continue
    const full = join(dir, item.name)
    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }
    out.push({ p: full, n: lower, s: info.size, m: info.mtimeMs })
  }
}

/** 从现有索引里去掉要重扫的目录与子树：刷新时先清旧的，再把新读到的补进来。 */
export function pruneEntries(
  entries: IndexEntry[],
  dirs: string[],
  subtrees: string[]
): IndexEntry[] {
  const dirKeys = new Set(dirs.map((dir) => dir.toLowerCase()))
  const treeKeys = subtrees.map(normDir)
  return entries.filter(
    (entry) =>
      !dirKeys.has(parentKey(entry.p)) &&
      !treeKeys.some((key) => entry.p.toLowerCase().startsWith(key))
  )
}

/**
 * 增量刷新：只重扫变化过的目录，不整盘重来。
 *
 * 事件给的是被改动的那一项。它所在的目录重扫一遍（文件的增删改都落在这一层），
 * 它本身再当作子树清掉旧条目 —— 目录被删或被移走时，下面的条目跟着一起消失。
 */
export async function refresh(): Promise<IndexStatus> {
  if (scanning || refreshing) return status()
  if (dirtyDirs.size === 0 && dirtySubtrees.size === 0) return status()

  // 变化太多（npm install、解压大包）时增量不划算，整盘重扫一次更稳。
  if (dirtyDirs.size > MAX_DIRTY_DIRS) {
    dirtyDirs.clear()
    dirtySubtrees.clear()
    return build(changeListener ?? undefined)
  }

  refreshing = true
  changeListener?.()
  try {
    const dirs = [...dirtyDirs]
    const subtrees = [...dirtySubtrees]
    dirtyDirs.clear()
    dirtySubtrees.clear()

    const kept = pruneEntries(entries, dirs, subtrees)

    const fresh: IndexEntry[] = []
    const visited = new Set<string>()
    for (const dir of dirs) await readFilesIn(dir, fresh, visited)
    for (const tree of subtrees) {
      if (isIgnoredDir(tree, scannedRoots)) continue
      await walk(tree, 0, fresh, undefined, visited)
    }

    entries = dedupeEntries([...kept, ...fresh])
    builtAt = Date.now()
    schedulePersist()
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
  } finally {
    refreshing = false
    changeListener?.()
  }

  // 刷新期间又有新变化：接着排下一次。
  if (dirtyDirs.size > 0 || dirtySubtrees.size > 0) scheduleRefresh()
  return status()
}

/**
 * 开始监听文件变化。
 *
 * 用 Node 自带的递归 watch（Windows 上走 ReadDirectoryChangesW），不引依赖。
 * 监听失败（权限、网络盘、缓冲区溢出）就少一只监听器；全部失败时 watching 为 false，
 * 界面据此提示「自动更新未开启」，索引仍可手动重建。
 */
export function startWatching(onChange?: () => void): void {
  if (onChange) changeListener = onChange
  stopWatchers()
  const roots = watchRoots(scannedRoots.length > 0 ? scannedRoots : rootsToScan())
  for (const root of roots) {
    try {
      const watcher = watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return
        markDirty(join(root, filename.toString()))
      })
      watcher.on('error', () => dropWatcher(watcher))
      watchers.push(watcher)
    } catch {
      // 这个根监听不了，跳过；其余根照常。
    }
  }
  watching = watchers.length > 0
  changeListener?.()
}

function dropWatcher(watcher: FSWatcher): void {
  try {
    watcher.close()
  } catch {
    // 已经关掉就算了。
  }
  const before = watchers.length
  watchers = watchers.filter((item) => item !== watcher)
  if (watchers.length === before) return
  watching = watchers.length > 0
  changeListener?.()
}

function stopWatchers(): void {
  for (const watcher of watchers) {
    try {
      watcher.close()
    } catch {
      // 忽略关闭失败。
    }
  }
  watchers = []
  watching = false
}

/** 退出前收尾：关监听、清定时器，避免定时器在进程退出后还挂着。 */
export function stopWatching(): void {
  stopWatchers()
  if (refreshTimer) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  dirtyDirs.clear()
  dirtySubtrees.clear()
}

/** 递归扫目录。深度上限 8：再深的地方基本不是用户要找的东西。 */
async function walk(
  dir: string,
  depth: number,
  out: IndexEntry[],
  onProgress?: () => void,
  visitedDirs?: Set<string>
): Promise<void> {
  if (depth > 8 || out.length >= MAX_ENTRIES) return
  if (visitedDirs) {
    const key = dir.toLowerCase()
    if (visitedDirs.has(key)) return
    visitedDirs.add(key)
  }

  let items
  try {
    items = await readdir(dir, { withFileTypes: true })
  } catch {
    // 权限不够、目录已删、被占用 —— 都跳过，不中断整个扫描。
    return
  }

  for (const item of items) {
    if (out.length >= MAX_ENTRIES) return

    const full = join(dir, item.name)
    const lower = item.name.toLowerCase()

    if (item.isDirectory()) {
      if (shouldSkipDir(lower, 'index')) continue
      // 点开头的目录多半是工具缓存，跳过能省大量时间。
      if (shouldSkipHidden('index') && lower.startsWith('.')) continue
      await walk(full, depth + 1, out, onProgress, visitedDirs)
      continue
    }

    if (!item.isFile()) continue
    // 隐藏文件不进索引：用户搜的是自己的文件。
    if (lower.startsWith('.')) continue

    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }

    out.push({ p: full, n: lower, s: info.size, m: info.mtimeMs })
    scannedCount = out.length
    // 每 500 条刷一次界面，太频繁会拖慢扫描。
    if (out.length % 500 === 0) onProgress?.()
  }
}

/* ---------- 搜索 ---------- */

export interface SearchOptions {
  keyword: string
  /** 只找这些扩展名，不含点。空数组表示不限。 */
  extensions?: string[]
  /** 最小字节数。 */
  minSize?: number
  limit?: number
}

/**
 * 内存过滤。
 *
 * 索引常驻内存，所以搜索是纯内存操作，几十万条也能在百毫秒内出结果。
 * 匹配顺序：文件名包含关键词，按「名字越短越可能是要找的」排序。
 */
export function search(options: SearchOptions): FileHit[] {
  return filterEntries(entries, options)
}

/**
 * 真正的匹配逻辑。
 *
 * 抽成独立函数是为了能单测：`search()` 读模块级索引，
 * 而这份逻辑才是容易出错的地方（扩展名大小写、排序优先级）。
 */
export function filterEntries(pool: IndexEntry[], options: SearchOptions): FileHit[] {
  const needle = options.keyword.trim().toLowerCase()
  const exts = (options.extensions ?? []).map((item) => item.replace(/^\./, '').toLowerCase())
  const minSize = options.minSize ?? 0
  const limit = Math.max(0, options.limit ?? 200)

  const seen = new Set<string>()
  const hits: FileHit[] = []
  for (const entry of pool) {
    if (entry.s < minSize) continue

    // 旧索引里同一路径可能存了多份（根目录互相包含时各扫了一遍），
    // 搜索时按路径再去一次，免得列表里出现两条一模一样的行。
    const pathKey = entry.p.toLowerCase()
    if (seen.has(pathKey)) continue

    if (exts.length > 0) {
      const dot = entry.n.lastIndexOf('.')
      if (dot < 0) continue
      if (!exts.includes(entry.n.slice(dot + 1))) continue
    }

    if (needle && !entry.n.includes(needle)) continue

    seen.add(pathKey)
    hits.push({ path: entry.p, name: entry.n, size: entry.s, mtime: entry.m })

    // 结果够多了就停，不为了一屏看不到的排序把整个索引走完。
    if (!needle && hits.length >= limit) break
  }

  // 有关键词时按「名字短的优先、越像的越前」排，再截断。
  if (needle) {
    hits.sort((a, b) => {
      const exactA = a.name === needle ? 0 : a.name.startsWith(needle) ? 1 : 2
      const exactB = b.name === needle ? 0 : b.name.startsWith(needle) ? 1 : 2
      if (exactA !== exactB) return exactA - exactB
      if (a.name.length !== b.name.length) return a.name.length - b.name.length
      return b.mtime - a.mtime
    })
  } else {
    hits.sort((a, b) => b.mtime - a.mtime)
  }

  return hits.slice(0, limit)
}

/** 启动时从磁盘恢复索引，不重新扫。 */
export async function load(): Promise<IndexStatus> {
  if (!store) return status()
  try {
    const saved = await store.read()
    if (saved && Array.isArray(saved.entries)) {
      // 老版本落盘的索引里有重复路径；恢复时顺手去重，不用等用户重建。
      entries = dedupeEntries(saved.entries)
      builtAt = saved.builtAt
      if (Array.isArray(saved.roots) && saved.roots.length > 0) scannedRoots = saved.roots
    }
  } catch {
    // 索引文件损坏就当没有，用户点「重建」即可。
  }
  return status()
}
