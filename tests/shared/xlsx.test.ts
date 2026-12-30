import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import {
  XLSX_MAX_CELL_CHARS,
  XLSX_MAX_COLS,
  buildXlsx,
  buildZip,
  columnName,
  crc32,
  numericCellText,
  sanitizeXmlText
} from '../../src/shared/xlsx.ts'

interface ZipReadEntry {
  method: number
  declaredCrc: number
  crcOk: boolean
  text: string
}

/** 测试用 ZIP 读取：只依赖 zlib 与中央目录，验证生成的文件结构完整。 */
function readZip(bytes: Uint8Array): Map<string, ZipReadEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  assert.ok(eocd >= 0, '缺少 EOCD')
  const count = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  const decoder = new TextDecoder()
  const out = new Map<string, ZipReadEntry>()
  let pos = cdOffset
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(pos, true), 0x02014b50, '中央目录签名')
    const method = view.getUint16(pos + 10, true)
    const declaredCrc = view.getUint32(pos + 16, true)
    const compSize = view.getUint32(pos + 20, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const localOffset = view.getUint32(pos + 42, true)
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen))
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, '本地文件头签名')
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    const start = localOffset + 30 + localNameLen + localExtraLen
    const raw = bytes.subarray(start, start + compSize)
    const data = method === 8 ? new Uint8Array(inflateRawSync(raw)) : raw
    out.set(name, {
      method,
      declaredCrc,
      crcOk: crc32(data) === declaredCrc,
      text: decoder.decode(data)
    })
    pos += 46 + nameLen + extraLen + commentLen
  }
  return out
}

const deflate = (raw: Uint8Array): Uint8Array => new Uint8Array(deflateRawSync(raw))
const inflateText = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

test('columnName：A..Z、AA、XFD', () => {
  assert.equal(columnName(0), 'A')
  assert.equal(columnName(25), 'Z')
  assert.equal(columnName(26), 'AA')
  assert.equal(columnName(701), 'ZZ')
  assert.equal(columnName(702), 'AAA')
  assert.equal(columnName(XLSX_MAX_COLS - 1), 'XFD')
})

test('numericCellText：只把规范、无损的数字写成数值', () => {
  const numeric = ['0', '42', '-7', '3.14', '-0.5', '123456789012345']
  for (const text of numeric) assert.equal(numericCellText(text), text, text)

  const textOnly = [
    '',
    '00123',
    '1.50',
    '+1',
    ' 42',
    '42 ',
    '1e5',
    '0x10',
    '1234567890123456',
    '12345678901234567',
    '0.12345678901234567',
    '-0',
    'NaN',
    'Infinity',
    '0012.5',
    '12,345',
    '=1+2'
  ]
  for (const text of textOnly) assert.equal(numericCellText(text), null, text)
})

test('sanitizeXmlText：去掉非法控制字符与孤立代理项，CR 统一为 LF', () => {
  assert.equal(sanitizeXmlText('a\r\nb\rc'), 'a\nb\nc')
  assert.equal(sanitizeXmlText('a\u0000b\u000bc\u001fd'), 'abcd')
  assert.equal(sanitizeXmlText('a\uD800b\uDC00c'), 'abc')
  assert.equal(sanitizeXmlText('a😀b\tc'), 'a😀b\tc')
})

test('buildXlsx：生成完整 OOXML 结构，表头、数字与文本区分正确', () => {
  const built = buildXlsx(
    [
      {
        name: 'CSV',
        rows: [
          ['姓名', '年龄', '编号'],
          ['张三', '18', '00123'],
          ['=SUM(A1:A2)', '+1', '1.50']
        ]
      }
    ],
    { compress: deflate }
  )
  assert.equal(built.droppedRows, 0)
  assert.equal(built.droppedCols, 0)
  assert.equal(built.truncatedCells, 0)

  const zip = readZip(built.data)
  for (const name of [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/worksheets/sheet1.xml'
  ]) {
    assert.ok(zip.has(name), name)
  }
  for (const entry of zip.values()) assert.equal(entry.crcOk, true)

  const sheet = zip.get('xl/worksheets/sheet1.xml')!
  assert.equal(sheet.method, 8)
  assert.match(
    sheet.text,
    /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/
  )
  assert.ok(
    sheet.text.includes(
      '<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">姓名</t></is></c>'
    )
  )
  assert.ok(sheet.text.includes('<c r="B2"><v>18</v></c>'))
  assert.ok(
    sheet.text.includes('<c r="C2" t="inlineStr"><is><t xml:space="preserve">00123</t></is></c>')
  )
  // 以 = + 开头、带结尾零的小数都按文本写，不生成公式
  assert.ok(sheet.text.includes('<t xml:space="preserve">=SUM(A1:A2)</t>'))
  assert.ok(sheet.text.includes('<t xml:space="preserve">+1</t>'))
  assert.ok(sheet.text.includes('<t xml:space="preserve">1.50</t>'))
  assert.ok(!sheet.text.includes('<f'))
  // 表头数字也强制文本，避免 "2024" 之类被转成数值
  const numericHeader = buildXlsx([
    {
      rows: [
        ['2024', '001'],
        ['x', 'y']
      ]
    }
  ])
  const headerSheet = readZip(numericHeader.data).get('xl/worksheets/sheet1.xml')!.text
  assert.ok(headerSheet.includes('<t xml:space="preserve">2024</t>'))
  assert.ok(headerSheet.includes('<t xml:space="preserve">001</t>'))
  assert.ok(!headerSheet.includes('<v>'))

  const workbook = zip.get('xl/workbook.xml')!.text
  assert.ok(workbook.includes('<sheet name="CSV" sheetId="1" r:id="rId1"/>'))
  const rels = zip.get('xl/_rels/workbook.xml.rels')!.text
  assert.ok(rels.includes('Target="worksheets/sheet1.xml"'))
  assert.ok(rels.includes('Target="styles.xml"'))
})

test('单元格文本：XML 转义、控制字符清理、emoji 与换行保留', () => {
  const input = 'a<b>&"\'\u0000\u000b\u001f\uFFFE😀\r\n第二行\r第三行'
  const built = buildXlsx([{ rows: [[input]], header: false }])
  const sheet = readZip(built.data).get('xl/worksheets/sheet1.xml')!.text
  assert.ok(sheet.includes('a&lt;b&gt;&amp;&quot;&apos;'))
  assert.ok(sheet.includes('😀\n第二行\n第三行'))
  for (const ch of sheet) {
    const code = ch.charCodeAt(0)
    assert.ok(
      !(code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d),
      `残留控制字符 ${code}`
    )
  }
  const match = sheet.match(/<t xml:space="preserve">([\s\S]*?)<\/t>/)
  assert.ok(match)
  assert.equal(inflateText(match[1]!), 'a<b>&"\'😀\n第二行\n第三行')
})

test('超过 32767 字符的单元格截断并计数', () => {
  const long = 'x'.repeat(XLSX_MAX_CELL_CHARS + 5)
  const built = buildXlsx([{ name: 'T', rows: [[long]], header: false }])
  assert.equal(built.truncatedCells, 1)
  const sheet = readZip(built.data).get('xl/worksheets/sheet1.xml')!.text
  const match = sheet.match(/<t xml:space="preserve">(x+)<\/t>/)
  assert.ok(match)
  assert.equal(match[1]!.length, XLSX_MAX_CELL_CHARS)
})

test('超出列上限的单元格丢弃并计数', () => {
  const row = new Array<string>(XLSX_MAX_COLS + 2).fill('x')
  const built = buildXlsx([{ rows: [row], header: false }], { compress: deflate })
  assert.equal(built.droppedCols, 2)
  const sheet = readZip(built.data).get('xl/worksheets/sheet1.xml')!.text
  assert.ok(sheet.includes('<dimension ref="A1:XFD1"/>'))
  assert.ok(sheet.includes('<c r="XFD1"'))
  assert.ok(!sheet.includes('<c r="XFE1"'))
})

test('工作表名：非法字符替换、超长截断、重名加序号', () => {
  const built = buildXlsx([
    { name: 'a/b:c*d?e[f]g', rows: [] },
    { name: 'a_b_c_d_e_f_g', rows: [] },
    { name: 'x'.repeat(40), rows: [] },
    { name: '', rows: [] }
  ])
  const workbook = readZip(built.data).get('xl/workbook.xml')!.text
  const names = [...workbook.matchAll(/<sheet name="([^"]+)"/g)].map((match) => match[1]!)
  assert.equal(names.length, 4)
  assert.equal(names[0], 'a_b_c_d_e_f_g')
  assert.equal(names[1], 'a_b_c_d_e_f_g (2)')
  assert.ok((names[2] ?? '').length <= 31)
  assert.equal(names[3], 'Sheet4')
})

test('多工作表：Content_Types 与 rels 一一对应', () => {
  const built = buildXlsx([
    { name: '一', rows: [['a']] },
    { name: '二', rows: [['b']] }
  ])
  const zip = readZip(built.data)
  assert.ok(zip.has('xl/worksheets/sheet1.xml'))
  assert.ok(zip.has('xl/worksheets/sheet2.xml'))
  const types = zip.get('[Content_Types].xml')!.text
  assert.ok(types.includes('/xl/worksheets/sheet1.xml'))
  assert.ok(types.includes('/xl/worksheets/sheet2.xml'))
  const rels = zip.get('xl/_rels/workbook.xml.rels')!.text
  assert.ok(rels.includes('Id="rId1"'))
  assert.ok(rels.includes('Id="rId2"'))
  assert.ok(rels.includes('Id="rId3"'))
  assert.ok(rels.includes('Target="styles.xml"'))
})

test('ZIP：不传 compress 按存储写入；压缩失败或变大回退存储；CRC 正确', () => {
  const raw = new TextEncoder().encode('hello 你好')
  const store = readZip(buildZip([{ name: 'a.txt', data: raw }]))
  assert.equal(store.get('a.txt')!.method, 0)
  assert.equal(store.get('a.txt')!.text, 'hello 你好')
  assert.equal(store.get('a.txt')!.crcOk, true)

  const fallback = readZip(
    buildZip([{ name: 'a.txt', data: raw }], () => {
      throw new Error('boom')
    })
  )
  assert.equal(fallback.get('a.txt')!.method, 0)
  assert.equal(fallback.get('a.txt')!.text, 'hello 你好')

  const bigger = readZip(
    buildZip([{ name: 'a.txt', data: raw }], () => new Uint8Array(raw.length + 10))
  )
  assert.equal(bigger.get('a.txt')!.method, 0)
  assert.equal(bigger.get('a.txt')!.text, 'hello 你好')
})

test('空工作簿与空单元格行也能生成合法文件', () => {
  const built = buildXlsx([])
  const zip = readZip(built.data)
  assert.ok(zip.get('xl/worksheets/sheet1.xml')!.text.includes('<sheetData></sheetData>'))

  const empty = buildXlsx([{ rows: [[], [null, undefined, '']], header: false }])
  const sheet = readZip(empty.data).get('xl/worksheets/sheet1.xml')!.text
  assert.ok(sheet.includes('<row r="1"/>'))
  assert.ok(sheet.includes('<row r="2"/>'))
})
