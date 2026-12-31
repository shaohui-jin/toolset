import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createCsvScan,
  finishCsvScan,
  scanCsvChunk,
  type CsvScanState
} from '../../src/shared/csv-stream.ts'
import { parseCsvRows } from '../../src/shared/data-viewer.ts'

const encoder = new TextEncoder()

/** 按给定切分点分块喂给扫描器，返回记录结束偏移。 */
function scanText(
  text: string,
  splits: number[] = [],
  delimiterByte = 0x2c,
  maxRecords = Infinity
): { ends: number[]; state: CsvScanState; truncated: boolean } {
  const bytes = encoder.encode(text)
  const state = createCsvScan(delimiterByte, 0)
  const ends: number[] = []
  let at = 0
  for (const split of splits) {
    const chunk = bytes.subarray(at, split)
    if (scanCsvChunk(state, chunk, ends, maxRecords)) return { ends, state, truncated: true }
    at = split
  }
  if (scanCsvChunk(state, bytes.subarray(at), ends, maxRecords)) {
    return { ends, state, truncated: true }
  }
  const truncated = finishCsvScan(state, ends, maxRecords)
  return { ends, state, truncated }
}

/** 把记录结束偏移还原成记录原文（不含末尾换行），用来和 parseCsvRows 对照。 */
function recordsOf(text: string, ends: number[]): string[] {
  const bytes = encoder.encode(text)
  let start = 0
  return ends.map((end) => {
    const raw = new TextDecoder().decode(bytes.subarray(start, end))
    start = end
    return raw.replace(/\r?\n$/, '')
  })
}

test('scanCsvChunk：LF / CRLF / 无末尾换行 / 空行', () => {
  const simple = scanText('a,b\n1,2\n3,4\n')
  assert.deepEqual(simple.ends, [4, 8, 12])
  assert.equal(simple.truncated, false)

  const crlf = scanText('a,b\r\n1,2\r\n')
  assert.deepEqual(crlf.ends, [5, 10])

  const noTrailing = scanText('a,b\n1,2')
  assert.deepEqual(noTrailing.ends, [4, 7])

  // 中间空行也记成一条记录；末尾连续空行裁掉
  const blanks = scanText('a\n\nb\n\n\n')
  assert.deepEqual(recordsOf('a\n\nb\n\n\n', blanks.ends), ['a', '', 'b'])
  assert.deepEqual(scanText('\n\n').ends, [])

  assert.deepEqual(scanText('').ends, [])
})

test('scanCsvChunk：引号内换行、"" 转义、分隔符在引号里不算', () => {
  const text = 'a,b\n"x\ny","p""q"\n'
  const result = scanText(text)
  assert.equal(result.ends.length, 2)
  assert.deepEqual(recordsOf(text, result.ends), ['a,b', '"x\ny","p""q"'])

  // 分号分隔，引号里的逗号与换行都不影响记录边界
  const semicolon = 'a;b\n"1,2\n3";4\n'
  const semi = scanText(semicolon, [], 0x3b)
  assert.deepEqual(recordsOf(semicolon, semi.ends), ['a;b', '"1,2\n3";4'])
})

test('scanCsvChunk：任意切分位置（\\r\\n、""、收尾引号、引号内换行跨块）结果一致', () => {
  const text = 'name,note\r\n"张三","说 ""你好""，\n换行"\r\n李四,普通\r\n"",尾\r\n'
  const baseline = scanText(text).ends

  for (let split = 1; split < text.length; split++) {
    const result = scanText(text, [split])
    assert.deepEqual(result.ends, baseline, `切在 ${split} 处结果不一致`)
  }

  // 每 3 字节切一块，验证多块连续跨边界
  const splits: number[] = []
  for (let at = 3; at < text.length; at += 3) splits.push(at)
  assert.deepEqual(scanText(text, splits).ends, baseline)
})

test('scanCsvChunk：与 parseCsvRows 的记录划分一致（含引号内换行与空行）', () => {
  const samples = [
    'a,b\n1,2\n3,4\n',
    'a,b\r\n"x\r\ny",2\r\n',
    'a,b\n\n1,2\n\n',
    'a,b\n"he said ""hi""",ok\n',
    'a,b\n"",1\n',
    'a\n\nb'
  ]
  for (const text of samples) {
    const { ends } = scanText(text)
    const expected = parseCsvRows(text, ',').rows
    const records = recordsOf(text, ends).map(
      (line) => parseCsvRows(`${line}\n`, ',', 1, false).rows[0] ?? []
    )
    assert.deepEqual(records, expected, `样本不一致：${JSON.stringify(text)}`)
  }
})

test('scanCsvChunk：达到 maxRecords 提前返回 truncated', () => {
  const text = 'a\nb\nc\nd\n'
  const capped = scanText(text, [], 0x2c, 2)
  assert.equal(capped.truncated, true)
  assert.equal(capped.ends.length, 2)

  const exact = scanText('a\nb\n', [], 0x2c, 2)
  assert.equal(exact.truncated, false)
  assert.equal(exact.ends.length, 2)

  // 最后一条无换行记录也受上限约束
  const tail = scanText('a\nb', [], 0x2c, 1)
  assert.equal(tail.truncated, true)
  assert.equal(tail.ends.length, 1)
})

test('scanCsvChunk：BOM 字节算进首条记录的范围，不影响边界', () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('a,b\n1,2\n')])
  const state = createCsvScan(0x2c, 0)
  const ends: number[] = []
  scanCsvChunk(state, bytes, ends)
  finishCsvScan(state, ends)
  assert.deepEqual(ends, [7, 11])
  assert.equal(
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(0, 7)),
    '\uFEFFa,b\n'
  )
})
