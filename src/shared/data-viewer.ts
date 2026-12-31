/**
 * JSON / CSV / XML 文件查看器的纯函数。
 *
 * 不依赖 DOM 与 electron：解码、CSV 解析、筛选排序、JSON 搜索都在这里，
 * 主进程读文件与渲染进程渲染共用，单测直接跑。
 */

import { levelAtLineStart } from './log-view.ts'

export type DataFileKind = 'json' | 'csv' | 'xml' | 'md' | 'log'

/** 文件体积上限，超过就不再打开，避免把界面卡死。 */
export const MAX_DATA_FILE_BYTES = 30 * 1024 * 1024
/** CSV 最多解析的数据行数（不含表头）。 */
export const MAX_CSV_ROWS = 5000

export interface DecodedText {
  text: string
  encoding: string
}

/**
 * 字节 → 文本。
 *
 * 依次看 BOM → 严格 UTF-8 → GBK 兜底；中文 Windows 导出的 CSV
 * 很多是 GBK，严格 UTF-8 解不开时回退，而不是显示一片乱码。
 */
export function decodeDataBytes(bytes: Uint8Array): DecodedText {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      text: new TextDecoder('utf-8').decode(bytes.subarray(3)),
      encoding: 'UTF-8 BOM'
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      text: new TextDecoder('utf-16le').decode(bytes.subarray(2)),
      encoding: 'UTF-16 LE'
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      text: new TextDecoder('utf-16be').decode(bytes.subarray(2)),
      encoding: 'UTF-16 BE'
    }
  }
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      encoding: 'UTF-8'
    }
  } catch {
    return {
      text: new TextDecoder('gbk').decode(bytes),
      encoding: 'GBK'
    }
  }
}

const XML_EXTENSIONS = ['.xml', '.xsd', '.xsl', '.xslt', '.svg', '.plist']
const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdx']

/** 表头行 + 下一行是 |---|---| 形式的分隔行。 */
function hasMarkdownTable(text: string): boolean {
  const lines = text.split(/\r?\n/)
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const header = lines[index]!
    const delimiter = lines[index + 1]!
    if (
      header.includes('|') &&
      /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(delimiter)
    ) {
      return true
    }
  }
  return false
}

/**
 * 像不像 Markdown：按强特征打分（标题 / 围栏代码 / 表格各 2 分，列表 / 链接 / 引用各 1 分），
 * 够 2 分才认，避免把普通带横线的文本误判成 Markdown。
 */
export function looksLikeMarkdown(text: string): boolean {
  const source = text.replace(/^\uFEFF/, '')
  if (!source.trim()) return false
  let score = 0
  if (/^#{1,6}\s+\S/m.test(source)) score += 2
  if (/^\s{0,3}```/m.test(source)) score += 2
  if (/^\s{0,3}[-*+]\s+\S/m.test(source)) score += 1
  if (/\[[^\]\n]+\]\([^)\s]+\)/.test(source)) score += 1
  if (/^\s{0,3}>\s?\S/m.test(source)) score += 1
  if (hasMarkdownTable(source)) score += 2
  return score >= 2
}

/** 像不像日志：前 200 个非空行里至少两行以时间戳或日志级别开头。 */
export function looksLikeLog(text: string): boolean {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .slice(0, 200)
  if (lines.length === 0) return false
  let hits = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?/.test(trimmed)) {
      hits += 1
      continue
    }
    if (levelAtLineStart(trimmed)) {
      hits += 1
      continue
    }
    const stripped = trimmed.replace(/^\[[^\]]{1,48}\]\s*/, '').replace(/^(?:[-|:]\s*)+/, '')
    if (stripped !== trimmed && levelAtLineStart(stripped)) hits += 1
  }
  return hits >= 2
}

/** 按扩展名与内容猜是 JSON、CSV、XML、Markdown 还是日志。 */
export function guessDataKind(name: string, text: string): DataFileKind {
  const lower = name.toLowerCase()
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) return 'csv'
  if (lower.endsWith('.json')) return 'json'
  if (XML_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'xml'
  if (MARKDOWN_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'md'
  if (lower.endsWith('.log')) return 'log'
  const head = text.trimStart()
  if (head.startsWith('{') || head.startsWith('[')) return 'json'
  if (/^<[A-Za-z_!?]/.test(head)) return 'xml'
  if (looksLikeMarkdown(text)) return 'md'
  if (looksLikeLog(text)) return 'log'
  return 'csv'
}

/** 样本行里是否出现过任一常见分隔符（引号内不算）。 */
export function hasCsvDelimiter(text: string): boolean {
  const candidates = [',', '\t', ';', '|']
  const sample = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .slice(0, 5)
  if (sample.length === 0) return false
  for (const delimiter of candidates) {
    for (const line of sample) {
      let quoted = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!
        if (ch === '"') {
          if (quoted && line[i + 1] === '"') i++
          else quoted = !quoted
        } else if (!quoted && ch === delimiter) {
          return true
        }
      }
    }
  }
  return false
}

/**
 * 判断粘贴进来的文本是 JSON、CSV、XML、Markdown、日志，还是都不像。
 *
 * 与文件按扩展名判断不同，粘贴没有文件名：先看是不是 JSON（对象 / 数组，
 * 或能完整解析的 JSON 标量），再看像不像带标签的 XML、Markdown、日志，
 * 最后看有没有常见分隔符；都不是返回 null，不去猜「单列 CSV」，
 * 避免把任意一段话显示成表格。
 */
export function guessPastedKind(text: string): DataFileKind | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json'
  if (/^<[A-Za-z_!?]/.test(trimmed)) return 'xml'
  if (/^["\-0-9tfn]/.test(trimmed)) {
    try {
      JSON.parse(trimmed)
      return 'json'
    } catch {
      /* 不是合法 JSON，继续按 Markdown / 日志 / CSV 判断（例如 123,456） */
    }
  }
  if (looksLikeMarkdown(text)) return 'md'
  if (looksLikeLog(text)) return 'log'
  return hasCsvDelimiter(text) ? 'csv' : null
}

export interface CsvTable {
  headers: string[]
  rows: string[][]
  delimiter: string
  /** 数据行超过上限被截断。 */
  truncated: boolean
}

/** 从开头几行里挑出现次数最多的分隔符（逗号 / 制表符 / 分号 / 竖线）。 */
export function detectCsvDelimiter(text: string): string {
  const candidates = [',', '\t', ';', '|']
  const sample = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .slice(0, 5)
  if (sample.length === 0) return ','

  let best = ','
  let bestCount = 0
  for (const delimiter of candidates) {
    let count = 0
    for (const line of sample) {
      let quoted = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]!
        if (ch === '"') {
          if (quoted && line[i + 1] === '"') i++
          else quoted = !quoted
        } else if (!quoted && ch === delimiter) {
          count++
        }
      }
    }
    if (count > bestCount) {
      bestCount = count
      best = delimiter
    }
  }
  return best
}

export function delimiterLabel(delimiter: string): string {
  if (delimiter === '\t') return '制表符'
  if (delimiter === ',') return '逗号'
  if (delimiter === ';') return '分号'
  if (delimiter === '|') return '竖线'
  return JSON.stringify(delimiter)
}

/**
 * 解析成原始记录（不做表头处理，也不按列数补齐）。
 *
 * RFC 4180 风格：引号包裹、"" 转义、字段内可换行；末尾空行去掉。
 * maxRecords 限制记录条数（含表头那一条），超出时标记 truncated。
 * 单独抽出来是为了大 CSV 的分页读取能直接复用同一套解析规则。
 */
export function parseCsvRows(
  text: string,
  delimiter: string,
  maxRecords: number = Infinity,
  trimTrailingEmpty: boolean = true
): { rows: string[][]; truncated: boolean } {
  const rawRows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let truncated = false
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (rawRows.length >= maxRecords) {
        truncated = true
        break
      }
      rawRows.push(row)
      row = []
    } else {
      field += ch
    }
  }

  if (!truncated && (field !== '' || row.length > 0)) {
    if (rawRows.length >= maxRecords) {
      truncated = true
    } else {
      row.push(field)
      rawRows.push(row)
    }
  }

  // 去掉末尾空行（结束换行或空文件）；分页读取时按记录边界切，不能丢末尾空行
  if (trimTrailingEmpty) {
    while (rawRows.length > 0) {
      const last = rawRows[rawRows.length - 1]!
      if (last.length === 1 && last[0] === '') rawRows.pop()
      else break
    }
  }

  return { rows: rawRows, truncated }
}

/**
 * 解析 CSV（RFC 4180 风格：引号包裹、"" 转义、字段内可换行）。
 *
 * 第一条记录当表头；超过 maxRows 的数据行会被截断并标记 truncated，
 * 避免大文件把 DOM 撑爆。按列数补齐、空表头命名「列 N」。
 */
export function parseCsv(
  text: string,
  options: { delimiter?: string; maxRows?: number } = {}
): CsvTable {
  const delimiter = options.delimiter ?? detectCsvDelimiter(text)
  const maxRows = Math.max(0, options.maxRows ?? MAX_CSV_ROWS)
  const parsed = parseCsvRows(text, delimiter, maxRows + 1)
  const rawRows = parsed.rows
  const truncated = parsed.truncated

  if (rawRows.length === 0) {
    return { headers: [], rows: [], delimiter, truncated }
  }

  const first = rawRows[0]!
  const data = rawRows.slice(1)
  let width = first.length
  for (const item of data) width = Math.max(width, item.length)

  const headers: string[] = []
  for (let i = 0; i < width; i++) {
    const name = (first[i] ?? '').trim()
    headers.push(name || `列 ${i + 1}`)
  }
  const rows = data.map((item) => {
    const out = item.slice()
    while (out.length < width) out.push('')
    return out
  })
  return { headers, rows, delimiter, truncated }
}

/** 任意列包含关键词的行（大小写不敏感）。 */
export function filterCsvRows(rows: string[][], query: string): string[][] {
  const q = query.trim().toLowerCase()
  if (!q) return rows
  return rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
}

/** 按列排序，空值始终排在最后。 */
export function sortCsvRows(
  rows: string[][],
  column: number,
  direction: 'asc' | 'desc'
): string[][] {
  const dir = direction === 'asc' ? 1 : -1
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const av = a.row[column] ?? ''
      const bv = b.row[column] ?? ''
      if (av === '' && bv === '') return a.index - b.index
      if (av === '') return 1
      if (bv === '') return -1
      const an = Number(av)
      const bn = Number(bv)
      let cmp: number
      if (av.trim() !== '' && bv.trim() !== '' && Number.isFinite(an) && Number.isFinite(bn)) {
        cmp = an - bn
      } else {
        cmp = av < bv ? -1 : av > bv ? 1 : 0
      }
      return cmp !== 0 ? cmp * dir : a.index - b.index
    })
    .map((item) => item.row)
}

/* ---------- JSON ---------- */

export type JsonKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

export function jsonKindOf(value: unknown): JsonKind {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  const type = typeof value
  if (type === 'object') return 'object'
  if (type === 'number') return 'number'
  if (type === 'boolean') return 'boolean'
  return 'string'
}

export function isJsonContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object'
}

export function jsonContainerSize(value: unknown): number {
  if (Array.isArray(value)) return value.length
  if (value !== null && typeof value === 'object') return Object.keys(value).length
  return 0
}

/** 树里展示的单行预览；字符串带引号并截断。 */
export function jsonPreviewOf(value: unknown, maxLength = 120): string {
  const kind = jsonKindOf(value)
  if (kind === 'string') {
    const text = JSON.stringify(value as string)
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…"` : text
  }
  if (kind === 'number' || kind === 'boolean' || kind === 'null') return String(value)
  if (kind === 'array') return `[ … ${(value as unknown[]).length} 项 ]`
  return `{ … ${Object.keys(value as Record<string, unknown>).length} 项 }`
}

/** 给对象键 / 数组下标生成 JSONPath 风格路径。 */
export function jsonPathKey(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`
  if (/^[A-Za-z_$][\w$]*$/.test(key)) return `${parent}.${key}`
  return `${parent}[${JSON.stringify(key)}]`
}

export interface JsonMatch {
  path: string
  key: string
  kind: JsonKind
  preview: string
}

export interface JsonSearchResult {
  matches: JsonMatch[]
  truncated: boolean
}

/**
 * 搜索 JSON 的键与原始值（不区分大小写）。
 *
 * 容器按 key 命中时也会列出来，便于找到整个对象；结果最多 max 条。
 */
export function searchJson(value: unknown, rawQuery: string, max = 200): JsonSearchResult {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return { matches: [], truncated: false }
  const matches: JsonMatch[] = []
  let truncated = false

  const visit = (node: unknown, key: string, path: string): void => {
    if (truncated) return
    const keyHit = key.toLowerCase().includes(q)
    const kind = jsonKindOf(node)
    let valueHit = false
    if (kind === 'string') valueHit = (node as string).toLowerCase().includes(q)
    else if (kind === 'number' || kind === 'boolean')
      valueHit = String(node).toLowerCase().includes(q)

    if ((keyHit || valueHit) && key !== '') {
      if (matches.length >= max) {
        truncated = true
        return
      }
      matches.push({ path, key, kind, preview: jsonPreviewOf(node) })
    }

    if (kind === 'array') {
      const list = node as unknown[]
      for (let i = 0; i < list.length; i++) {
        visit(list[i], `[${i}]`, jsonPathKey(path, i))
      }
      return
    }
    if (kind === 'object') {
      for (const [childKey, childValue] of Object.entries(node as Record<string, unknown>)) {
        visit(childValue, childKey, jsonPathKey(path, childKey))
      }
    }
  }

  visit(value, '', '$')
  return { matches, truncated }
}
