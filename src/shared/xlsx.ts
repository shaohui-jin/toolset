/**
 * 极简 .xlsx（Office Open XML）写入器，零依赖。
 *
 * .xlsx 就是一个 ZIP，里面放几份 OOXML：
 *   [Content_Types].xml / _rels/.rels / xl/workbook.xml
 *   xl/_rels/workbook.xml.rels / xl/styles.xml / xl/worksheets/sheetN.xml
 *
 * 字符串统一写成 inlineStr（不建 sharedStrings），数字写数值单元格，不生成公式。
 * ZIP 默认只存储（store），需要压缩时由调用方传入 compress（主进程传 zlib.deflateRaw）；
 * 不依赖 Node API，渲染进程与单测都能直接跑。
 */

export const XLSX_MAX_ROWS = 1_048_576
export const XLSX_MAX_COLS = 16_384
export const XLSX_MAX_CELL_CHARS = 32_767

export type XlsxCell = string | number | null | undefined

export interface XlsxSheet {
  /** 工作表名；非法字符会被替换，超长截到 31 字，重名自动加序号。 */
  name?: string
  /** 行数据，第一行默认当表头。 */
  rows: XlsxCell[][]
  /** 第一行作表头：加粗、浅灰底、冻结首行。默认 true。 */
  header?: boolean
}

export interface XlsxBuildOptions {
  /** 可选压缩函数：返回 deflateRaw 后的字节；不传或结果不更小时按存储写入。 */
  compress?: (raw: Uint8Array) => Uint8Array
}

export interface XlsxBuildResult {
  data: Uint8Array
  /** 超过行上限被丢弃的行数。 */
  droppedRows: number
  /** 超过列上限被丢弃的单元格数。 */
  droppedCols: number
  /** 超过 32767 字符被截断的单元格数。 */
  truncatedCells: number
}

/* ---------- 单元格判定 ---------- */

const NUMERIC_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

/**
 * 能无损按数值写入的文本返回原串，否则 null。
 *
 * 要求规范写法（无前导零、无 `+` 号、无多余小数零）、Number → String 往返一致
 * （不丢小数精度）、有效数字不超过 Excel 的 15 位。因此 `00123`、手机号、身份证、
 * 18 位订单号、`1.50` 这类都保留为文本，不会被 Excel 悄悄改写。
 */
export function numericCellText(text: string): string | null {
  if (text.length === 0 || text.length > 32) return null
  if (!NUMERIC_RE.test(text)) return null
  const value = Number(text)
  if (!Number.isFinite(value)) return null
  if (String(value) !== text) return null
  const digits = text.replace(/^-/, '').replace('.', '').replace(/^0+/, '')
  if (digits.length > 15) return null
  return text
}

/** XML 1.0 不允许的字符去掉，孤立代理项去掉，CR 统一成 LF。 */
export function sanitizeXmlText(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x09 || code === 0x0a) {
      out += text[i]!
      continue
    }
    if (code === 0x0d) {
      // CRLF / CR 统一成 LF
      if (text.charCodeAt(i + 1) !== 0x0a) out += '\n'
      continue
    }
    if (code < 0x20 || code === 0xfffe || code === 0xffff) continue
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!
        i++
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue
    out += text[i]!
  }
  return out
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 0 起列号 → Excel 列名（0→A、25→Z、26→AA、16383→XFD）。 */
export function columnName(index: number): string {
  let n = index + 1
  let name = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    name = String.fromCharCode(65 + rem) + name
    n = Math.floor((n - 1) / 26)
  }
  return name
}

function clipCellText(text: string): { text: string; clipped: boolean } {
  if (text.length <= XLSX_MAX_CELL_CHARS) return { text, clipped: false }
  let cut = XLSX_MAX_CELL_CHARS
  const last = text.charCodeAt(cut - 1)
  // 别把代理对劈成两半
  if (last >= 0xd800 && last <= 0xdbff) cut--
  return { text: text.slice(0, cut), clipped: true }
}

interface CellBuild {
  xml: string
  clipped: boolean
}

function buildCell(
  value: XlsxCell,
  colIndex: number,
  rowNumber: number,
  forceText: boolean
): CellBuild {
  if (value === null || value === undefined || value === '') return { xml: '', clipped: false }
  const ref = `${columnName(colIndex)}${rowNumber}`
  const style = forceText ? ' s="1"' : ''

  if (!forceText) {
    if (typeof value === 'number') {
      if (Number.isFinite(value))
        return { xml: `<c r="${ref}"><v>${value}</v></c>`, clipped: false }
    } else {
      const numeric = numericCellText(value)
      if (numeric !== null) return { xml: `<c r="${ref}"><v>${numeric}</v></c>`, clipped: false }
    }
  }

  const raw = typeof value === 'string' ? value : String(value)
  const clean = sanitizeXmlText(raw)
  const { text, clipped } = clipCellText(clean)
  if (text === '') return { xml: '', clipped }
  // 字符串一律 inlineStr：以 = + - @ 开头也只是普通文本，不会被当成公式
  const xml = `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`
  return { xml, clipped }
}

function sanitizeSheetName(name: string | undefined, index: number, used: Set<string>): string {
  let base = (name ?? '')
    .replace(/[\\/?*[\]:]/g, '_')
    .replace(/^'+|'+$/g, '')
    .trim()
  if (!base) base = `Sheet${index + 1}`
  base = base.slice(0, 31)
  let candidate = base
  let seq = 2
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${seq})`
    candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`
    seq++
  }
  used.add(candidate.toLowerCase())
  return candidate
}

/* ---------- 工作表 XML ---------- */

interface SheetBuild {
  name: string
  xml: string
  droppedRows: number
  droppedCols: number
  truncatedCells: number
}

function buildSheet(sheet: XlsxSheet, name: string): SheetBuild {
  const header = sheet.header !== false
  const allRows = Array.isArray(sheet.rows) ? sheet.rows : []
  const rows = allRows.slice(0, XLSX_MAX_ROWS)
  const droppedRows = allRows.length - rows.length
  let droppedCols = 0
  let truncatedCells = 0

  let maxCols = 0
  for (const row of rows) {
    if (row.length > maxCols) maxCols = Math.min(row.length, XLSX_MAX_COLS)
  }

  // 列宽：按前 200 行估算（中文按 2 个字符宽），限制在 8–44。
  const widths = new Array<number>(maxCols).fill(0)
  for (const row of rows.slice(0, 200)) {
    const limit = Math.min(row.length, maxCols)
    for (let c = 0; c < limit; c++) {
      const value = row[c]
      if (value === null || value === undefined) continue
      const text = String(value).slice(0, 200)
      let width = 0
      for (const ch of text) width += (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1
      if (width > widths[c]!) widths[c] = width
    }
  }

  const parts: string[] = []
  parts.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>')
  parts.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">')
  const lastCol = maxCols > 0 ? columnName(maxCols - 1) : 'A'
  const lastRow = Math.max(rows.length, 1)
  parts.push(`<dimension ref="A1:${lastCol}${lastRow}"/>`)
  if (header) {
    parts.push(
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    )
  } else {
    parts.push('<sheetViews><sheetView workbookViewId="0"/></sheetViews>')
  }
  parts.push('<sheetFormatPr defaultRowHeight="15"/>')
  if (maxCols > 0) {
    parts.push('<cols>')
    for (let c = 0; c < maxCols; c++) {
      const width = Math.min(44, Math.max(8, widths[c]! + 2))
      parts.push(`<col min="${c + 1}" max="${c + 1}" width="${width}" customWidth="1"/>`)
    }
    parts.push('</cols>')
  }
  parts.push('<sheetData>')
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    const rowNumber = r + 1
    const isHeader = header && r === 0
    droppedCols += Math.max(0, row.length - XLSX_MAX_COLS)
    const limit = Math.min(row.length, XLSX_MAX_COLS)
    const cells: string[] = []
    for (let c = 0; c < limit; c++) {
      const built = buildCell(row[c], c, rowNumber, isHeader)
      if (built.clipped) truncatedCells++
      if (built.xml) cells.push(built.xml)
    }
    if (cells.length === 0) {
      parts.push(
        isHeader ? `<row r="${rowNumber}" s="1" customFormat="1"/>` : `<row r="${rowNumber}"/>`
      )
    } else {
      const rowStyle = isHeader ? ' s="1" customFormat="1"' : ''
      parts.push(`<row r="${rowNumber}"${rowStyle}>${cells.join('')}</row>`)
    }
  }
  parts.push('</sheetData></worksheet>')

  return {
    name,
    xml: parts.join(''),
    droppedRows,
    droppedCols,
    truncatedCells
  }
}

/* ---------- ZIP ---------- */

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipEntry {
  name: string
  data: Uint8Array
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear())
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** 生成 ZIP（UTF-8 文件名；compress 可选 deflateRaw）。 */
export function buildZip(
  entries: ZipEntry[],
  compress?: (raw: Uint8Array) => Uint8Array
): Uint8Array {
  const encoder = new TextEncoder()
  const { time, date } = dosDateTime(new Date())
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = entry.data
    const crc = crc32(raw)
    let payload = raw
    let method = 0
    if (compress) {
      try {
        const deflated = compress(raw)
        if (deflated.length < raw.length) {
          payload = deflated
          method = 8
        }
      } catch {
        // 压缩失败就退回存储
      }
    }

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint16(10, time, true)
    lv.setUint16(12, date, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, payload.length, true)
    lv.setUint32(22, raw.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)
    chunks.push(local, payload)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, time, true)
    cv.setUint16(14, date, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, payload.length, true)
    cv.setUint32(24, raw.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    central.push(cd)

    offset += local.length + payload.length
  }

  const centralSize = central.reduce((sum, item) => sum + item.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)

  return concatBytes([...chunks, ...central, end])
}

/* ---------- 工作簿 ---------- */

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

const STYLES_XML =
  `${XML_HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFEFEFEF"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>'

/** 把若干工作表写成 .xlsx 字节。传空数组时生成一个空白工作表。 */
export function buildXlsx(sheets: XlsxSheet[], options: XlsxBuildOptions = {}): XlsxBuildResult {
  const input: XlsxSheet[] = sheets.length > 0 ? sheets : [{ rows: [] }]
  const usedNames = new Set<string>()
  const built = input.map((sheet, index) =>
    buildSheet(sheet, sanitizeSheetName(sheet.name, index, usedNames))
  )

  let droppedRows = 0
  let droppedCols = 0
  let truncatedCells = 0
  for (const item of built) {
    droppedRows += item.droppedRows
    droppedCols += item.droppedCols
    truncatedCells += item.truncatedCells
  }

  const sheetCount = built.length
  const contentTypes =
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    built
      .map(
        (_, index) =>
          `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join('') +
    '</Types>'

  const rootRels =
    `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'

  const workbook =
    `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    '<sheets>' +
    built
      .map(
        (item, index) =>
          `<sheet name="${escapeXml(item.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`
      )
      .join('') +
    '</sheets></workbook>'

  const workbookRels =
    `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    built
      .map(
        (_, index) =>
          `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>'

  const encoder = new TextEncoder()
  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
    { name: '_rels/.rels', data: encoder.encode(rootRels) },
    { name: 'xl/workbook.xml', data: encoder.encode(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(workbookRels) },
    { name: 'xl/styles.xml', data: encoder.encode(STYLES_XML) },
    ...built.map((item, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      data: encoder.encode(item.xml)
    }))
  ]

  return {
    data: buildZip(entries, options.compress),
    droppedRows,
    droppedCols,
    truncatedCells
  }
}
