/**
 * 数据库查询结果的导出转换。
 *
 * 纯函数：只负责把「列 + 行」转成 CSV / JSON / Markdown 文本，
 * 复制还是保存文件由界面决定。不引 Node API，渲染进程与单测共用。
 */

export interface ExportColumn {
  name: string
}

/** 只依赖导出需要的字段；DbQueryResult 可直接传入。 */
export interface Exportable {
  columns: ExportColumn[]
  rows: unknown[][]
  documents?: string[]
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (value instanceof Date) return value.toISOString()
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** CSV 单元格：含逗号、引号或换行时整体加引号，内部引号翻倍。 */
export function csvCell(value: unknown): string {
  const text = cellText(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

/** 行 + 列 → CSV。空结果也保留表头。 */
export function toCsv(columns: ExportColumn[], rows: unknown[][]): string {
  const lines: string[] = [columns.map((col) => csvCell(col.name)).join(',')]
  for (const row of rows) lines.push(row.map((cell) => csvCell(cell)).join(','))
  return `${lines.join('\n')}\n`
}

/** 行 → 以列名为键的对象；列名重复时后者覆盖前者（与多数导出工具一致）。 */
export function rowsToObjects(
  columns: ExportColumn[],
  rows: unknown[][]
): Record<string, unknown>[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = {}
    columns.forEach((col, index) => {
      out[col.name] = row[index] ?? null
    })
    return out
  })
}

/** 文档库：documents 里每项是一段 JSON 文本，解析失败则原样保留。 */
function parseDocuments(documents: string[]): unknown[] {
  return documents.map((doc) => {
    try {
      return JSON.parse(doc) as unknown
    } catch {
      return doc
    }
  })
}

/** 有文档结果（MongoDB）时导出文档数组，否则导出表格对象数组。 */
export function toJson(result: Exportable): string {
  const docs = result.documents ?? []
  const value = docs.length > 0 ? parseDocuments(docs) : rowsToObjects(result.columns, result.rows)
  return `${JSON.stringify(value, null, 2)}\n`
}

/** Markdown 表格：转义竖线与换行，空值留空。 */
export function toMarkdown(columns: ExportColumn[], rows: unknown[][]): string {
  const escape = (text: string): string => text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
  const header = `| ${columns.map((col) => escape(col.name)).join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => {
    const cells = columns.map((_, index) => escape(cellText(row[index])))
    return `| ${cells.join(' | ')} |`
  })
  return `${[header, divider, ...body].join('\n')}\n`
}

export type ExportFormat = 'csv' | 'json' | 'markdown'

/** 统一入口：按格式产出文本。CSV / Markdown 只对表格结果有意义。 */
export function formatResult(result: Exportable, format: ExportFormat): string {
  if (format === 'json') return toJson(result)
  if (format === 'csv') return toCsv(result.columns, result.rows)
  return toMarkdown(result.columns, result.rows)
}
