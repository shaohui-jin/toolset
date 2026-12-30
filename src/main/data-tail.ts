import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { DataFileContent, DataTailResult } from '../shared/contract'
import { MAX_DATA_FILE_BYTES, decodeDataBytes } from '../shared/data-viewer.ts'

/**
 * 日志查看的「跟随文件」：按 size / mtimeMs 判断文件有没有变，变了才整份重读。
 *
 * 和 data-file 的读盘规则保持一致（同一套解码与 30 MB 上限），只读不写；
 * 不依赖 electron，方便 node --test 直接跑。
 */

interface Stamp {
  size: number
  mtimeMs: number
}

const stamps = new Map<string, Stamp>()

/** 清空缓存的快照时间戳（测试用）。 */
export function resetTailStamps(): void {
  stamps.clear()
}

export async function tailFile(input: unknown): Promise<DataTailResult> {
  const path = typeof input === 'string' ? input.trim() : ''
  if (!path) throw new Error('缺少文件路径')
  const info = await stat(path).catch(() => null)
  if (!info || !info.isFile()) throw new Error('文件不存在或已被移动')
  if (info.size > MAX_DATA_FILE_BYTES) {
    throw new Error(`文件超过 ${Math.round(MAX_DATA_FILE_BYTES / 1024 / 1024)} MB，无法继续跟随`)
  }
  const previous = stamps.get(path)
  if (previous && previous.size === info.size && previous.mtimeMs === info.mtimeMs) {
    return { changed: false, file: null }
  }
  stamps.set(path, { size: info.size, mtimeMs: info.mtimeMs })
  const buffer = await readFile(path)
  const { text, encoding } = decodeDataBytes(buffer)
  const file: DataFileContent = {
    path,
    name: basename(path),
    size: info.size,
    content: text,
    encoding
  }
  return { changed: true, file }
}
