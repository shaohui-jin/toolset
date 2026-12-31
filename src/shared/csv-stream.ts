/**
 * 大 CSV 的字节级扫描：只给每条记录记一个结束偏移。
 *
 * 为什么要字节级：分页读的时候要能直接跳到第 N 条记录，不能每次从头解析。
 * 而 CSV 的引号里可以有换行、`""` 是转义引号，所以「按行号切」是错的，
 * 必须按 RFC 4180 的状态机走一遍字节，才能得到真实的记录边界。
 *
 * 纯函数，不碰文件系统：主进程分块喂进来，单测可以直接切任意位置验证跨块。
 *
 * 约定：
 *   - 偏移是文件内的绝对字节偏移，起点由 createCsvScan 指定（一般是 0；BOM 不影响边界）。
 *   - 空行也记为一条记录（与整文件解析 parseCsvRows 的中间空行一致），
 *     文件末尾连续的空记录在 finishCsvScan 里裁掉，对应 parseCsvRows 的末尾去空。
 *   - 记录结束位置含换行符（\r\n 含两个字节）。
 *   - 第 k 条记录的字节范围是 [ends[k-1] ?? startOffset, ends[k])。
 */

const QUOTE = 0x22
const CR = 0x0d
const LF = 0x0a

export interface CsvScanState {
  /** 当前是否在引号内。 */
  inQuotes: boolean
  /** 处在字段开头（记录开头或分隔符之后）：只有这里出现的引号才开启引用。 */
  fieldStart: boolean
  /** 上一个字节是 \r，下一个若是 \n 属于同一个换行。 */
  skipLF: boolean
  /** 引号内的 " 落在块末尾：要等下一个字节才能判断是转义还是收尾。 */
  pendingQuote: boolean
  /** 当前记录已经出现过内容（非换行字节）。 */
  hasContent: boolean
  /** 末尾连续的空记录条数，finishCsvScan 时从 ends 里裁掉。 */
  blankTail: number
  /** 下一个待扫描字节的绝对偏移。 */
  offset: number
  /** 分隔符字节。 */
  delimiter: number
}

export function createCsvScan(delimiterByte: number, startOffset = 0): CsvScanState {
  return {
    inQuotes: false,
    fieldStart: true,
    skipLF: false,
    pendingQuote: false,
    hasContent: false,
    blankTail: 0,
    offset: startOffset,
    delimiter: delimiterByte
  }
}

/**
 * 扫一块字节，把结束的记录终点追加进 ends。
 *
 * 达到 maxRecords 时提前返回 true（调用方据此标 truncated）。
 * 块可以切在任意位置：\r\n 中间、"" 中间、引号里的换行，都由状态跨块续上。
 */
export function scanCsvChunk(
  state: CsvScanState,
  chunk: Uint8Array,
  ends: number[],
  maxRecords: number = Infinity
): boolean {
  let i = 0
  while (i < chunk.length) {
    const b = chunk[i]!
    const pos = state.offset

    if (state.skipLF) {
      state.skipLF = false
      if (b === LF) {
        // \r\n 里的 \n：上一条记录的终点往后挪一位，把整个换行算进去。
        if (ends.length > 0 && ends[ends.length - 1] === pos) ends[ends.length - 1] = pos + 1
        state.offset = pos + 1
        i++
        continue
      }
    }

    if (state.pendingQuote) {
      state.pendingQuote = false
      if (b === QUOTE) {
        // 转义引号 ""：留在引号内，跳过这一个
        state.offset = pos + 1
        i++
        continue
      }
      state.inQuotes = false
      // 引号在这里收尾；当前字节落到下面按普通字节处理
    }

    if (state.inQuotes) {
      if (b === QUOTE) {
        if (i + 1 < chunk.length) {
          if (chunk[i + 1] === QUOTE) {
            state.offset = pos + 2
            i += 2
            continue
          }
          state.inQuotes = false
        } else {
          state.pendingQuote = true
        }
      }
      state.offset = pos + 1
      i++
      continue
    }

    if (b === QUOTE && state.fieldStart) {
      state.inQuotes = true
      state.fieldStart = false
      state.hasContent = true
    } else if (b === state.delimiter) {
      state.fieldStart = true
      state.hasContent = true
    } else if (b === CR || b === LF) {
      if (ends.length >= maxRecords) return true
      ends.push(pos + 1)
      if (state.hasContent) state.blankTail = 0
      else state.blankTail += 1
      state.hasContent = false
      state.fieldStart = true
      if (b === CR) state.skipLF = true
    } else {
      state.fieldStart = false
      state.hasContent = true
    }
    state.offset = pos + 1
    i++
  }
  return false
}

/**
 * 文件扫完：最后一条没有换行结尾的记录补上，末尾连续空记录裁掉。
 * 返回是否超出 maxRecords。
 */
export function finishCsvScan(
  state: CsvScanState,
  ends: number[],
  maxRecords: number = Infinity
): boolean {
  if (state.hasContent) {
    if (ends.length >= maxRecords) return true
    ends.push(state.offset)
    state.hasContent = false
    state.blankTail = 0
  }
  if (state.blankTail > 0) {
    ends.length = Math.max(0, ends.length - state.blankTail)
    state.blankTail = 0
  }
  return false
}
