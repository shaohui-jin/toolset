import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCsvFile, readCsvPage, resetCsvPagerCache } from '../../src/main/csv-pager.ts'

function withTempDir(fn: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'toolset-csv-'))
    resetCsvPagerCache()
    try {
      await fn(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

test(
  'openCsvFile / readCsvPage：表头、总行数、按页读取与越界收窄',
  withTempDir(async (root) => {
    const file = join(root, 'big.csv')
    const lines = ['id,name,note']
    for (let i = 1; i <= 450; i++) lines.push(`${i},name-${i},"note ${i}"`)
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')

    const info = await openCsvFile(file)
    assert.equal(info.name, 'big.csv')
    assert.equal(info.encoding, 'UTF-8')
    assert.equal(info.delimiter, ',')
    assert.deepEqual(info.headers, ['id', 'name', 'note'])
    assert.equal(info.totalRows, 450)
    assert.equal(info.truncated, false)

    const first = await readCsvPage({ path: file, page: 0, pageSize: 200 })
    assert.equal(first.page, 0)
    assert.equal(first.totalRows, 450)
    assert.equal(first.rows.length, 200)
    assert.deepEqual(first.rows[0], ['1', 'name-1', 'note 1'])
    assert.deepEqual(first.rows[199], ['200', 'name-200', 'note 200'])

    const second = await readCsvPage({ path: file, page: 1, pageSize: 200 })
    assert.equal(second.rows.length, 200)
    assert.deepEqual(second.rows[0], ['201', 'name-201', 'note 201'])

    const last = await readCsvPage({ path: file, page: 2, pageSize: 200 })
    assert.equal(last.rows.length, 50)
    assert.deepEqual(last.rows[49], ['450', 'name-450', 'note 450'])

    // 页号越界收窄到最后一页
    const clamped = await readCsvPage({ path: file, page: 99, pageSize: 200 })
    assert.equal(clamped.page, 2)
    assert.deepEqual(clamped.rows[49], ['450', 'name-450', 'note 450'])
  })
)

test(
  'readCsvPage：引号内换行、"" 转义跨页边界仍然正确',
  withTempDir(async (root) => {
    const file = join(root, 'quoted.csv')
    const rows: string[] = ['a,b']
    for (let i = 0; i < 6; i++) {
      rows.push(`"第一行\n第二行 ${i}","说 ""好"" ${i}"`)
    }
    writeFileSync(file, `${rows.join('\r\n')}\r\n`, 'utf8')

    const info = await openCsvFile(file)
    assert.equal(info.totalRows, 6)

    const p0 = await readCsvPage({ path: file, page: 0, pageSize: 4 })
    assert.equal(p0.rows.length, 4)
    assert.deepEqual(p0.rows[0], ['第一行\n第二行 0', '说 "好" 0'])
    assert.deepEqual(p0.rows[3], ['第一行\n第二行 3', '说 "好" 3'])

    const p1 = await readCsvPage({ path: file, page: 1, pageSize: 4 })
    assert.equal(p1.rows.length, 2)
    assert.deepEqual(p1.rows[0], ['第一行\n第二行 4', '说 "好" 4'])
    assert.deepEqual(p1.rows[1], ['第一行\n第二行 5', '说 "好" 5'])
  })
)

test(
  'openCsvFile：UTF-8 BOM 与 GBK 编码都能识别并按页解码',
  withTempDir(async (root) => {
    const bomFile = join(root, 'bom.csv')
    writeFileSync(
      bomFile,
      new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('a,b\n1,2\n')])
    )
    const bom = await openCsvFile(bomFile)
    assert.equal(bom.encoding, 'UTF-8 BOM')
    assert.deepEqual(bom.headers, ['a', 'b'])
    assert.deepEqual((await readCsvPage({ path: bomFile, page: 0, pageSize: 10 })).rows, [
      ['1', '2']
    ])

    const gbkFile = join(root, 'gbk.csv')
    // 「名称,值\n测试,1\n」的 GBK 字节
    const gbk = new Uint8Array([
      0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xd6, 0xb5, 0x0a, 0xb2, 0xe2, 0xca, 0xd4, 0x2c, 0x31, 0x0a
    ])
    writeFileSync(gbkFile, gbk)
    const info = await openCsvFile(gbkFile)
    assert.equal(info.encoding, 'GBK')
    assert.deepEqual(info.headers, ['名称', '值'])
    assert.equal(info.totalRows, 1)
    assert.deepEqual((await readCsvPage({ path: gbkFile, page: 0, pageSize: 10 })).rows, [
      ['测试', '1']
    ])
  })
)

test(
  'openCsvFile：空文件、只有表头、缺列补齐与多列扩宽',
  withTempDir(async (root) => {
    const empty = join(root, 'empty.csv')
    writeFileSync(empty, '', 'utf8')
    const emptyInfo = await openCsvFile(empty)
    assert.deepEqual(emptyInfo.headers, [])
    assert.equal(emptyInfo.totalRows, 0)
    assert.deepEqual((await readCsvPage({ path: empty, page: 0, pageSize: 10 })).rows, [])

    const headerOnly = join(root, 'header.csv')
    writeFileSync(headerOnly, 'a,b\n', 'utf8')
    const headerInfo = await openCsvFile(headerOnly)
    assert.deepEqual(headerInfo.headers, ['a', 'b'])
    assert.equal(headerInfo.totalRows, 0)

    const uneven = join(root, 'uneven.csv')
    writeFileSync(uneven, 'a,b\n1\n2,3,4\n', 'utf8')
    const unevenInfo = await openCsvFile(uneven)
    assert.equal(unevenInfo.totalRows, 2)
    assert.deepEqual((await readCsvPage({ path: uneven, page: 0, pageSize: 10 })).rows, [
      ['1', '', ''],
      ['2', '3', '4']
    ])
  })
)

test(
  'openCsvFile：UTF-16 拒绝分页；文件变化后读页报错',
  withTempDir(async (root) => {
    const utf16 = join(root, 'utf16.csv')
    writeFileSync(utf16, new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0x62, 0x00]))
    await assert.rejects(() => openCsvFile(utf16), /UTF-16/)

    const file = join(root, 'change.csv')
    writeFileSync(file, 'a,b\n1,2\n', 'utf8')
    await openCsvFile(file)
    writeFileSync(file, 'a,b\n1,2\n3,4\n', 'utf8')
    await assert.rejects(() => readCsvPage({ path: file, page: 0, pageSize: 10 }), /发生了变化/)

    await assert.rejects(() => openCsvFile(''), /缺少文件路径/)
    await assert.rejects(() => readCsvPage({ path: '', page: 0, pageSize: 10 }), /缺少文件路径/)
    await assert.rejects(() => openCsvFile(join(root, 'missing.csv')), /ENOENT/)
  })
)
