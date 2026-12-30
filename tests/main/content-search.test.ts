import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createMatcher,
  decodeText,
  matchText,
  normalizeExtensions,
  searchContent
} from '../../src/main/content-search.ts'

const META = { path: 'C:\\proj\\a.ts', name: 'a.ts', size: 100, mtime: 1 }

test('匹配器：普通文本忽略大小写，可选区分；正则无效时给出提示', () => {
  const plain = createMatcher('Needle', false, false)
  assert.equal(plain.find('a needle here'), 2)
  assert.equal(createMatcher('Needle', false, true).find('a needle here'), -1)
  assert.equal(createMatcher('needle', false, true).find('a needle here'), 2)
  const re = createMatcher('n(e)edle\\s+\\d+', true, false)
  assert.equal(re.find('xx NEEDLE 42 yy'), 3)
  assert.throws(() => createMatcher('(', true, false), /正则表达式无效/)
  assert.throws(() => createMatcher('   ', false, false), /请输入要搜索的内容/)
})

test('逐行匹配：行号从 1 开始，保留上下文，limit 生效', () => {
  const content = ['const a = 1', '// needle here', 'nothing', 'second NEEDLE end'].join('\r\n')
  const hits = matchText(content, META, createMatcher('needle', false, false), 10)
  assert.deepEqual(
    hits.map((hit) => [hit.line, hit.text]),
    [
      [2, '// needle here'],
      [4, 'second NEEDLE end']
    ]
  )
  assert.equal(hits[0]!.path, META.path)
  assert.equal(hits[0]!.name, 'a.ts')
  assert.equal(matchText(content, META, createMatcher('needle', false, false), 1).length, 1)
})

test('超长行围绕命中位置截取，两端加省略号', () => {
  const line = `${'a'.repeat(300)} needle ${'b'.repeat(300)}`
  const hits = matchText(line, META, createMatcher('needle', false, false), 5)
  assert.equal(hits.length, 1)
  assert.ok(hits[0]!.text.includes('needle'))
  assert.ok(hits[0]!.text.startsWith('…'))
  assert.ok(hits[0]!.text.endsWith('…'))
  assert.ok(hits[0]!.text.length < 240)
})

test('扩展名归一：去掉点与空白、转小写、去重', () => {
  assert.deepEqual(normalizeExtensions(['.TS', ' ts ', '', 'vue', 'Vue']), ['ts', 'vue'])
  assert.deepEqual(normalizeExtensions(undefined), [])
})

test('文本解码：UTF-8 优先，非 UTF-8 回退 GBK', () => {
  assert.equal(decodeText(Buffer.from('店铺 ok', 'utf8')), '店铺 ok')
  // GBK 的「你好」
  assert.equal(decodeText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])), '你好')
})

test('目录搜索：跳过依赖目录、二进制与超大文件；支持扩展名与上限', async () => {
  const root = await mkdtemp(join(tmpdir(), 'toolset-content-'))
  try {
    await writeFile(join(root, 'a.ts'), 'const a = 1\n// needle here\n', 'utf8')
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'b.md'), 'draft\nNEEDLE upper\n', 'utf8')
    await mkdir(join(root, 'node_modules'))
    await writeFile(join(root, 'node_modules', 'x.js'), 'needle in dependency', 'utf8')
    await writeFile(
      join(root, 'bin.dat'),
      Buffer.concat([Buffer.from('needle'), Buffer.from([0, 1, 2])])
    )
    await writeFile(
      join(root, 'big.log'),
      Buffer.concat([Buffer.from('needle\n'), Buffer.alloc(1_600_000, 97)])
    )
    await writeFile(join(root, 'c.txt'), 'nothing here', 'utf8')

    const all = await searchContent({ root, keyword: 'needle', limit: 50 })
    assert.equal(all.cancelled, false)
    assert.equal(all.truncated, false)
    assert.deepEqual(
      all.hits.map((hit) => `${hit.name}:${hit.line}`),
      ['a.ts:2', 'b.md:2']
    )

    const onlyTs = await searchContent({ root, keyword: 'needle', extensions: ['.TS'], limit: 50 })
    assert.deepEqual(
      onlyTs.hits.map((hit) => hit.name),
      ['a.ts']
    )

    const limited = await searchContent({ root, keyword: 'needle', limit: 1 })
    assert.equal(limited.hits.length, 1)
    assert.equal(limited.truncated, true)

    const regex = await searchContent({
      root,
      keyword: 'needle\\s+(here|upper)',
      regex: true,
      caseSensitive: true,
      limit: 50
    })
    assert.deepEqual(
      regex.hits.map((hit) => hit.name),
      ['a.ts']
    )

    await assert.rejects(() => searchContent({ root: '', keyword: 'x' }), /先选择要搜索的目录/)
    await assert.rejects(
      () => searchContent({ root: join(root, 'nope'), keyword: 'x' }),
      /目录不存在或无法访问/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
