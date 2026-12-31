import type { DuplicateScanResult } from '../shared/contract'
import { hashGroups, sizeBuckets, type HashedFile } from '../shared/file-duplicates'
import { snapshot } from './file-index'
import { hashFile } from './file-hash'

/**
 * 在索引里找重复文件。
 *
 * 不新扫盘：候选只从内存里的索引来（体积相同的文件才可能重复），
 * 只对候选算 SHA-256。分组规则在 shared/file-duplicates.ts，这里只管读盘与预算。
 *
 * 只读：找到之后只给定位与复制路径，删除仍归「磁盘清理」。
 */

/** 一次最多算多少个文件的哈希。 */
const MAX_HASH_FILES = 500
/** 单个文件超过这个大小不算（读一遍太慢）。 */
const MAX_FILE_BYTES = 1024 * 1024 * 1024
/** 一次扫描总共最多读多少字节。 */
const MAX_TOTAL_BYTES = 3 * 1024 * 1024 * 1024

let running = false

export async function scan(): Promise<DuplicateScanResult> {
  if (running) throw new Error('正在扫描重复文件，请稍候')
  running = true
  const started = Date.now()
  try {
    const entries = snapshot()
    const mtimes = new Map<string, number>()
    for (const entry of entries) mtimes.set(entry.p.toLowerCase(), entry.m)

    const buckets = sizeBuckets(entries)
    const candidates = buckets.reduce((sum, bucket) => sum + bucket.paths.length, 0)

    const hashed: HashedFile[] = []
    let usedBytes = 0
    let truncated = false

    scan: for (const bucket of buckets) {
      if (bucket.size > MAX_FILE_BYTES) {
        truncated = true
        continue
      }
      for (const path of bucket.paths) {
        if (hashed.length >= MAX_HASH_FILES || usedBytes + bucket.size > MAX_TOTAL_BYTES) {
          truncated = true
          break scan
        }
        try {
          const result = await hashFile(path)
          hashed.push({
            path: result.path,
            size: result.size,
            mtime: mtimes.get(result.path.toLowerCase()) ?? 0,
            hash: result.sha256
          })
          usedBytes += result.size
        } catch {
          // 索引建立之后被删、被移动或读不了：跳过这一个，不影响其它文件。
        }
      }
    }

    return {
      groups: hashGroups(hashed),
      candidates,
      hashed: hashed.length,
      truncated,
      elapsedMs: Date.now() - started
    }
  } finally {
    running = false
  }
}
