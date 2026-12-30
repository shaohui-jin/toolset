/**
 * 压缩包列表的文件名解码。
 *
 * Windows 的 tar.exe 把文件名按系统 ANSI 代码页写到管道里。
 * 中文包里的 GBK 字节如果按 UTF-8 读，界面上就是乱码，
 * 单文件提取也会因为路径对不上而失败。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeArchiveOutput, parseListing } from '../../src/main/archive.ts'

/** 工号提权.zip 经 `tar -tf` 打出的原始字节。中文名是 GBK。 */
const GBK_LISTING = Buffer.from(
  '6c7372756e6173652f0d0a' +
    '6c7372756e6173652f4c53656e63727970742e6578650d0a' +
    '6c7372756e6173652f6c7372756e6173652e6578650d0a' +
    '6c7372756e6173652fd4cbd0d0d5e2b8f62e6261740d0a' +
    '6c7372756e6173652fb1d8b6c12e7478740d0a',
  'hex'
)

/**
 * `目录/说明.txt` 的 GBK 列表字节。
 * 这段字节恰好也是合法 UTF-8，按 UTF-8 读会变成 `Ŀ¼/˵÷.txt`。
 */
const GBK_MULU = Buffer.from('c4bfc2bc2fcbb5c3f72e7478740d0a', 'hex')

test('代码页 936 把 GBK 中文名解回来', () => {
  const text = decodeArchiveOutput(GBK_LISTING, 936)
  assert.equal(
    text,
    'lsrunase/\r\n' +
      'lsrunase/LSencrypt.exe\r\n' +
      'lsrunase/lsrunase.exe\r\n' +
      'lsrunase/运行这个.bat\r\n' +
      'lsrunase/必读.txt\r\n'
  )

  const entries = parseListing(text)
  assert.deepEqual(
    entries.map((item) => item.path).sort(),
    [
      'lsrunase',
      'lsrunase/LSencrypt.exe',
      'lsrunase/lsrunase.exe',
      'lsrunase/必读.txt',
      'lsrunase/运行这个.bat'
    ].sort()
  )
  assert.equal(entries.find((item) => item.path === 'lsrunase/必读.txt')?.name, '必读.txt')
  assert.equal(entries.find((item) => item.path === 'lsrunase/运行这个.bat')?.name, '运行这个.bat')
})

test('合法 UTF-8 的 GBK 字节仍按 936 解成中文', () => {
  const asUtf8 = GBK_MULU.toString('utf8')
  assert.equal(asUtf8.includes('Ŀ¼'), true)

  const text = decodeArchiveOutput(GBK_MULU, 936)
  assert.equal(text, '目录/说明.txt\r\n')
  assert.deepEqual(
    parseListing(text).map((item) => item.name),
    ['说明.txt']
  )
})

test('代码页 65001 时 UTF-8 中文保持原样', () => {
  const utf8 = Buffer.from('目录/说明.txt\r\n', 'utf8')
  assert.equal(decodeArchiveOutput(utf8, 65001), '目录/说明.txt\r\n')
})

test('纯 ASCII 列表不受代码页影响', () => {
  const ascii = Buffer.from('readme.txt\r\nsrc/index.ts\r\n', 'utf8')
  assert.equal(decodeArchiveOutput(ascii, 936), 'readme.txt\r\nsrc/index.ts\r\n')
  assert.equal(decodeArchiveOutput(ascii, 65001), 'readme.txt\r\nsrc/index.ts\r\n')
  assert.deepEqual(
    parseListing(decodeArchiveOutput(ascii, 936)).map((item) => item.path),
    ['readme.txt', 'src/index.ts']
  )
})
