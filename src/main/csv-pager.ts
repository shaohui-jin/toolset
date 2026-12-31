import { open, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type { CsvPageInput, CsvPageResult, CsvPagedInfo } from '../shared/contract'
import { decodeDataBytes, detectCsvDelimiter, parseCsvRows } from '../shared/data-viewer.ts'
import { createCsvScan, finishCsvScan, scanCsvChunk } from '../shared/csv-stream.ts'

/**
 * 大 CSV 的分页读取。
 *
 * 打开时按字节扫一遍，只记每条记录的结束偏移（内存里一个 number 一条）；
 * 之后按页只读该页的字节范围再解码解析。这样 30 MB / 5000 行不再是天花板，
 * 整份文件也从不进渲染进程。
 *
 * 只读，不写回原文件；UTF-16 的字节布局下字节级扫描不成立，明确拒绝。
 */

/** 分页读取支持的单个文件体积上限。 */
export const MAX_CSV_PAGED_BYTES = 1024 * 1024 * 1024
/** 扫描时最多索引多少条记录（含表头）。 */
export const MAX_CSV_INDEX_ROWS = 2_000_000
/** 单页最多读多少字节，防止一页里全是巨型单元格。 */
const MAX_CSV_PAGE_BYTES = 64 * 1024 * 1024
const SCAN_CHUNK_BYTES = 256 * 1024
const SAMPLE_BYTES = 64 * 1024
const MAX_PAGE_SIZE = 1000
const MAX_CACHED_FILES = 3

interface CsvIndex {
  stamp: { size: number; mtimeMs: number }
  encoding: string
  delimiter: string
  /** 每条记录的结束字节偏移（ends[0] 是表头）。 */
  ends: number[]
  headers: string[]
  /** 已索引的数据行数（不含表头）。 */
  totalRows: number
  /** 记录数超过索引上限，只索引了前 totalRows 行。 */
  truncated: boolean
}

const cache = new Map<string, CsvIndex>()

/** 清空缓存（测试用）。 */
export function resetCsvPagerCache(): void {
  cache.clear()
}

async function readRange(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
    if (bytesRead <= 0) break
    filled += bytesRead
  }
  return filled === length ? buffer : buffer.subarray(0, filled)
}

function decoderFor(encoding: string): TextDecoder {
  return encoding === 'GBK' ? new TextDecoder('gbk') : new TextDecoder('utf-8')
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.max(min, Math.min(max, n))
}

async function scanFile(path: string, info: { size: number; mtimeMs: number }): Promise<CsvIndex> {
  const handle = await open(path, 'r')
  try {
    const headLength = Math.min(info.size, SAMPLE_BYTES)
    const head = headLength > 0 ? await readRange(handle, 0, headLength) : Buffer.alloc(0)
    if (
      head.length >= 2 &&
      ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff))
    ) {
      throw new Error('UTF-16 编码的文件暂不支持分页读取，可先另存为 UTF-8 再打开')
    }

    // 采样解码表头附近的内容猜分隔符；stream: true 让采样截断的多字节字符不误判成非法 UTF-8。
    const bom = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf
    const headBody = bom ? head.subarray(3) : head
    let encoding = bom ? 'UTF-8 BOM' : 'UTF-8'
    let headText: string
    try {
      headText = new TextDecoder('utf-8', { fatal: true }).decode(headBody, { stream: true })
    } catch {
      encoding = 'GBK'
      headText = new TextDecoder('gbk').decode(headBody)
    }
    const delimiter = detectCsvDelimiter(headText)
    const delimiterByte = delimiter.charCodeAt(0)

    const state = createCsvScan(delimiterByte, 0)
    const ends: number[] = []
    const validator = new TextDecoder('utf-8', { fatal: true })
    let validating = encoding !== 'GBK'
    let truncated = false
    let position = 0

    while (position < info.size) {
      const want = Math.min(SCAN_CHUNK_BYTES, info.size - position)
      const chunk = await readRange(handle, position, want)
      if (chunk.length === 0) break
      if (validating) {
        try {
          validator.decode(chunk, { stream: true })
        } catch {
          validating = false
          encoding = 'GBK'
        }
      }
      if (scanCsvChunk(state, chunk, ends, MAX_CSV_INDEX_ROWS)) {
        truncated = true
        break
      }
      position += chunk.length
    }

    if (!truncated) {
      if (validating) {
        try {
          validator.decode()
        } catch {
          encoding = 'GBK'
        }
      }
      if (finishCsvScan(state, ends, MAX_CSV_INDEX_ROWS)) truncated = true
    }

    let headers: string[] = []
    if (ends.length > 0) {
      const headerEnd = ends[0]!
      const headerBytes =
        headerEnd <= head.length
          ? head.subarray(0, headerEnd)
          : await readRange(handle, 0, headerEnd)
      const parsed = parseCsvRows(decodeDataBytes(headerBytes).text, delimiter, 1)
      const first = parsed.rows[0] ?? []
      headers = first.map((name, index) => name.trim() || `列 ${index + 1}`)
    }

    return {
      stamp: { size: info.size, mtimeMs: info.mtimeMs },
      encoding,
      delimiter,
      ends,
      headers,
      totalRows: Math.max(0, ends.length - 1),
      truncated
    }
  } finally {
    await handle.close()
  }
}

async function getIndex(path: string, info: { size: number; mtimeMs: number }): Promise<CsvIndex> {
  const key = resolve(path)
  const cached = cache.get(key)
  if (cached && cached.stamp.size === info.size && cached.stamp.mtimeMs === info.mtimeMs) {
    // 命中后挪到最新，保持 LRU 顺序
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }
  const index = await scanFile(key, info)
  cache.delete(key)
  cache.set(key, index)
  while (cache.size > MAX_CACHED_FILES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return index
}

export async function openCsvFile(input: unknown): Promise<CsvPagedInfo> {
  const target = typeof input === 'string' ? input.trim() : ''
  if (!target) throw new Error('缺少文件路径')
  const info = await stat(target)
  if (!info.isFile()) throw new Error('选中的不是文件')
  if (info.size > MAX_CSV_PAGED_BYTES) {
    throw new Error(
      `文件超过 ${Math.round(MAX_CSV_PAGED_BYTES / 1024 / 1024)} MB，暂不支持分页读取`
    )
  }
  const index = await getIndex(target, info)
  return {
    path: target,
    name: basename(target),
    size: info.size,
    encoding: index.encoding,
    delimiter: index.delimiter,
    totalRows: index.totalRows,
    headers: index.headers,
    truncated: index.truncated
  }
}

export async function readCsvPage(input: unknown): Promise<CsvPageResult> {
  const payload = (input ?? {}) as Partial<CsvPageInput>
  const target = typeof payload.path === 'string' ? payload.path.trim() : ''
  if (!target) throw new Error('缺少文件路径')
  const pageSize = clampInt(payload.pageSize, 1, MAX_PAGE_SIZE, 200)

  const info = await stat(target).catch(() => null)
  if (!info || !info.isFile()) throw new Error('文件不存在或已被移动')
  const key = resolve(target)
  const cached = cache.get(key)
  if (!cached || cached.stamp.size !== info.size || cached.stamp.mtimeMs !== info.mtimeMs) {
    throw new Error('文件在打开后发生了变化，请重新打开')
  }

  const totalPages = Math.max(1, Math.ceil(cached.totalRows / pageSize))
  const page = clampInt(payload.page, 0, totalPages - 1, 0)
  const startRow = page * pageSize
  const endRow = Math.min(startRow + pageSize, cached.totalRows)
  if (startRow >= endRow) {
    return { page, totalRows: cached.totalRows, rows: [] }
  }

  // 数据行 r 对应记录 r + 1：字节范围 [ends[r], ends[r + 1])。
  const byteStart = cached.ends[startRow]!
  const byteEnd = cached.ends[endRow]!
  const length = byteEnd - byteStart
  if (length > MAX_CSV_PAGE_BYTES) {
    throw new Error('这一页的数据过大，无法一次读取')
  }

  const handle = await open(key, 'r')
  let text: string
  try {
    const bytes = await readRange(handle, byteStart, length)
    text = decoderFor(cached.encoding).decode(bytes)
  } finally {
    await handle.close()
  }

  const expected = endRow - startRow
  const parsed = parseCsvRows(text, cached.delimiter, expected, false)
  const rows = parsed.rows.slice(0, expected)
  let width = cached.headers.length
  for (const row of rows) width = Math.max(width, row.length)
  const padded = rows.map((row) => {
    const out = row.slice()
    while (out.length < width) out.push('')
    return out
  })
  return { page, totalRows: cached.totalRows, rows: padded }
}
