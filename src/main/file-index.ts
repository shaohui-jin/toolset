import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
interface IndexEntry {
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

export function status(): IndexStatus {
  return {
    entries: entries.length,
    builtAt: builtAt || null,
    scanning,
    scannedCount,
    currentRoot,
    error: lastError
  }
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
    }
  } catch {
    // 索引文件损坏就当没有，用户点「重建」即可。
  }
  return status()
}
