import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decodeDataBytes,
  detectCsvDelimiter,
  filterCsvRows,
  guessDataKind,
  guessPastedKind,
  hasCsvDelimiter,
  jsonPathKey,
  jsonPreviewOf,
  parseCsv,
  searchJson,
  sortCsvRows
} from '../../src/shared/data-viewer.ts'

test('decodeDataBytes：BOM 优先，严格 UTF-8 失败回退 GBK', () => {
  const utf8 = new TextEncoder().encode('hello')
  assert.deepEqual(decodeDataBytes(utf8), { text: 'hello', encoding: 'UTF-8' })

  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])
  assert.equal(decodeDataBytes(bom).encoding, 'UTF-8 BOM')
  assert.equal(decodeDataBytes(bom).text, 'hello')

  const gbk = new Uint8Array([0xb2, 0xe2, 0xca, 0xd4])
  const decoded = decodeDataBytes(gbk)
  assert.equal(decoded.text, '测试')
  assert.equal(decoded.encoding, 'GBK')

  const utf16 = new Uint8Array([0xff, 0xfe, 0x41, 0x00])
  assert.equal(decodeDataBytes(utf16).text, 'A')
  assert.equal(decodeDataBytes(utf16).encoding, 'UTF-16 LE')
})

test('detectCsvDelimiter：识别逗号、制表符、分号', () => {
  assert.equal(detectCsvDelimiter('a,b,c\n1,2,3'), ',')
  assert.equal(detectCsvDelimiter('a\tb\tc\n1\t2\t3'), '\t')
  assert.equal(detectCsvDelimiter('a;b;c\n1;2;3'), ';')
  assert.equal(detectCsvDelimiter('a|b|c\n"x,y"|2|3'), '|')
  assert.equal(detectCsvDelimiter('single'), ',')
})

test('parseCsv：引号、转义、字段内换行、CRLF 与列宽补齐', () => {
  const csv = 'name,note,age\r\n"张三","说 ""你好"",\n换行",18\r\n李四,普通,20\r\n'
  const table = parseCsv(csv)
  assert.deepEqual(table.headers, ['name', 'note', 'age'])
  assert.equal(table.delimiter, ',')
  assert.equal(table.truncated, false)
  assert.equal(table.rows.length, 2)
  assert.deepEqual(table.rows[0], ['张三', '说 "你好",\n换行', '18'])
  assert.deepEqual(table.rows[1], ['李四', '普通', '20'])
})

test('parseCsv：缺列补空、多列扩表头、空行忽略、超限截断', () => {
  const uneven = parseCsv('a,b\n1\n2,3,4\n\n')
  // 第三列补出「列 3」，第一行补空
  assert.deepEqual(uneven.headers, ['a', 'b', '列 3'])
  assert.deepEqual(uneven.rows, [
    ['1', '', ''],
    ['2', '3', '4']
  ])

  const big = parseCsv('a,b\n1,1\n2,2\n3,3\n', { maxRows: 2 })
  assert.equal(big.rows.length, 2)
  assert.equal(big.truncated, true)

  const exact = parseCsv('a,b\n1,1\n2,2\n', { maxRows: 2 })
  assert.equal(exact.rows.length, 2)
  assert.equal(exact.truncated, false)

  assert.deepEqual(parseCsv(''), { headers: [], rows: [], delimiter: ',', truncated: false })
})

test('filterCsvRows 与 sortCsvRows', () => {
  const rows = [
    ['b', '2'],
    ['a', '10'],
    ['c', '1'],
    ['d', '']
  ]
  assert.equal(filterCsvRows(rows, 'A').length, 1)
  assert.equal(filterCsvRows(rows, '1').length, 2)
  assert.equal(filterCsvRows(rows, '2').length, 1)
  assert.equal(filterCsvRows(rows, ' ').length, 4)

  // 数字列按数值排，空值始终在最后
  assert.deepEqual(
    sortCsvRows(rows, 1, 'asc').map((row) => row[0]),
    ['c', 'b', 'a', 'd']
  )
  assert.deepEqual(
    sortCsvRows(rows, 1, 'desc').map((row) => row[0]),
    ['a', 'b', 'c', 'd']
  )
  // 字符串列按字典序
  assert.deepEqual(
    sortCsvRows(rows, 0, 'desc').map((row) => row[0]),
    ['d', 'c', 'b', 'a']
  )
})

test('JSON 预览、路径与搜索', () => {
  assert.equal(jsonPreviewOf('abc'), '"abc"')
  assert.equal(jsonPreviewOf('x'.repeat(200), 20).endsWith('…"'), true)
  assert.equal(jsonPreviewOf([1, 2]), '[ … 2 项 ]')
  assert.equal(jsonPreviewOf({ a: 1, b: 2 }), '{ … 2 项 }')
  assert.equal(jsonPreviewOf(null), 'null')

  assert.equal(jsonPathKey('$', 'name'), '$.name')
  assert.equal(jsonPathKey('$', 'a-b'), '$["a-b"]')
  assert.equal(jsonPathKey('$.list', 0), '$.list[0]')

  const doc = {
    name: 'shop',
    token: 'abc-TOKEN-123',
    list: [{ id: 1, note: 'hello token' }, { id: 2 }],
    nested: { tokenCount: 3 }
  }
  const found = searchJson(doc, 'token')
  assert.equal(found.truncated, false)
  const paths = found.matches.map((item) => item.path)
  assert.deepEqual(paths, ['$.token', '$.list[0].note', '$.nested.tokenCount'])
  assert.equal(found.matches[0]!.preview, '"abc-TOKEN-123"')

  const limited = searchJson(doc, 'token', 1)
  assert.equal(limited.matches.length, 1)
  assert.equal(limited.truncated, true)

  assert.deepEqual(searchJson(doc, '   '), { matches: [], truncated: false })
  assert.equal(searchJson(doc, 'zzz').matches.length, 0)
})

test('guessDataKind 按扩展名与内容判断', () => {
  assert.equal(guessDataKind('a.json', ''), 'json')
  assert.equal(guessDataKind('a.csv', ''), 'csv')
  assert.equal(guessDataKind('a.tsv', ''), 'csv')
  assert.equal(guessDataKind('data.txt', '  [1,2]'), 'json')
  assert.equal(guessDataKind('data.txt', 'a,b\n1,2'), 'csv')
  assert.equal(guessDataKind('pom.xml', ''), 'xml')
  assert.equal(guessDataKind('schema.xsd', ''), 'xml')
  assert.equal(guessDataKind('data.txt', '  <?xml version="1.0"?><a/>'), 'xml')
})

test('guessPastedKind：识别 JSON、CSV（含 Excel 制表符）与普通文本', () => {
  assert.equal(guessPastedKind('{"a":1}'), 'json')
  assert.equal(guessPastedKind('  [1, 2, 3]'), 'json')
  assert.equal(guessPastedKind('"hello"'), 'json')
  assert.equal(guessPastedKind('42'), 'json')
  assert.equal(guessPastedKind('true'), 'json')
  // 非法 JSON 但以 { 开头：仍按 JSON 走，让界面显示解析错误
  assert.equal(guessPastedKind('{bad'), 'json')

  assert.equal(guessPastedKind('a,b\n1,2'), 'csv')
  assert.equal(guessPastedKind('a\tb\tc\n1\t2\t3'), 'csv')
  assert.equal(guessPastedKind('a;b\n1;2'), 'csv')
  assert.equal(guessPastedKind('a|b\n1|2'), 'csv')
  // 数字里的逗号不是 JSON，按 CSV 看
  assert.equal(guessPastedKind('123,456'), 'csv')

  assert.equal(guessPastedKind('hello world'), null)
  assert.equal(guessPastedKind('   '), null)
  assert.equal(guessPastedKind('a,b|c'), 'csv')
  assert.equal(guessPastedKind('<root><a>1</a></root>'), 'xml')
  assert.equal(guessPastedKind('  <?xml version="1.0"?><a/>'), 'xml')
  assert.equal(hasCsvDelimiter('"a,b"'), false)
  assert.equal(hasCsvDelimiter('"a,b",c'), true)
})

test('guessDataKind / guessPastedKind：Markdown 与日志', () => {
  assert.equal(guessDataKind('README.md', '# 标题'), 'md')
  assert.equal(guessDataKind('note.markdown', ''), 'md')
  assert.equal(guessDataKind('app.log', ''), 'log')
  assert.equal(guessDataKind('note.txt', '# 标题\n\n- 列表'), 'md')
  assert.equal(
    guessDataKind('app.txt', '2026-12-30 10:00:00 INFO start\n2026-12-30 10:00:01 ERROR stop'),
    'log'
  )
  assert.equal(guessDataKind('data.txt', 'a,b\n1,2'), 'csv')

  assert.equal(guessPastedKind('# 标题\n\n正文'), 'md')
  assert.equal(guessPastedKind('| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 3 |'), 'md')
  assert.equal(
    guessPastedKind('2026-12-30 10:00:00 INFO start\n2026-12-30 10:00:01 ERROR stop'),
    'log'
  )
  assert.equal(guessPastedKind('a|b\n1|2'), 'csv')
  assert.equal(guessPastedKind('hello world'), null)
})
