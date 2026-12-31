import type { DuplicateGroup, DuplicateFile } from './contract'

/**
 * 重复文件分组。
 *
 * 两阶段，和「大文件与重复文件」的通用做法一致：
 *   1. 先按体积分桶 —— 体积不同的文件不可能重复，不用读盘；
 *   2. 只对同体积的桶算哈希，哈希相同的才算真重复。
 *
 * 纯函数，不碰文件系统：算哈希在主进程（duplicates.ts），这里只做分组与排序，
 * 所以能直接单测。删除不归这里管 —— 找出来之后只给定位与复制路径。
 */

export interface SizeEntry {
  /** 完整路径。 */
  p: string
  /** 字节数。 */
  s: number
}

export interface SizeBucket {
  size: number
  paths: string[]
}

/** 按体积分桶：只留非空、同体积且至少两个文件的桶，按「最多能省多少」倒序。 */
export function sizeBuckets(entries: SizeEntry[]): SizeBucket[] {
  const map = new Map<number, string[]>()
  for (const entry of entries) {
    // 空文件天然「都一样」，全算进来只会刷屏，没有参考价值。
    if (entry.s <= 0) continue
    const list = map.get(entry.s)
    if (list) list.push(entry.p)
    else map.set(entry.s, [entry.p])
  }

  const out: SizeBucket[] = []
  for (const [size, paths] of map) {
    if (paths.length < 2) continue
    out.push({ size, paths })
  }
  out.sort((a, b) => b.size * (b.paths.length - 1) - a.size * (a.paths.length - 1))
  return out
}

export interface HashedFile {
  path: string
  size: number
  mtime: number
  hash: string
}

function fileNameOf(path: string): string {
  const at = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  return at >= 0 ? path.slice(at + 1) : path
}

/** 把算过哈希的文件按「体积 + 哈希」分组，只保留真正重复的组，按可回收空间倒序。 */
export function hashGroups(files: HashedFile[]): DuplicateGroup[] {
  const map = new Map<string, HashedFile[]>()
  for (const file of files) {
    // 体积必须进 key：哈希相同但体积不同说明数据有问题，不能并到一组。
    const key = `${file.size}:${file.hash}`
    const list = map.get(key)
    if (list) list.push(file)
    else map.set(key, [file])
  }

  const groups: DuplicateGroup[] = []
  for (const list of map.values()) {
    if (list.length < 2) continue
    const first = list[0]!
    const members: DuplicateFile[] = list.map((file) => ({
      path: file.path,
      name: fileNameOf(file.path),
      size: file.size,
      mtime: file.mtime
    }))
    groups.push({
      hash: first.hash,
      size: first.size,
      files: members,
      wastedBytes: first.size * (members.length - 1)
    })
  }
  return sortGroups(groups)
}

/** 可回收空间大的排前面；一样大时先看文件大的。 */
export function sortGroups(groups: DuplicateGroup[]): DuplicateGroup[] {
  return [...groups].sort((a, b) => {
    if (b.wastedBytes !== a.wastedBytes) return b.wastedBytes - a.wastedBytes
    if (b.size !== a.size) return b.size - a.size
    return b.files.length - a.files.length
  })
}
