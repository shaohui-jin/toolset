/**
 * 文件索引匹配逻辑的测试。
 *
 * 重点是三件容易错的事：
 *   - 扩展名大小写与带点/不带点
 *   - 排序优先级（精确 > 前缀 > 包含，短的优先）
 *   - 没有关键词时不把整个索引倒出来
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dedupeEntries, filterEntries } from '../../src/main/file-index.ts'

/** 造一批索引条目。名字都用小写，和真实索引一致。 */
function pool() {
  return [
    { p: 'C:\\a\\package.json', n: 'package.json', s: 100, m: 1000 },
    { p: 'C:\\a\\tsconfig.json', n: 'tsconfig.json', s: 200, m: 2000 },
    { p: 'C:\\b\\index.ts', n: 'index.ts', s: 300, m: 3000 },
    { p: 'C:\\b\\main.ts', n: 'main.ts', s: 400, m: 4000 },
    { p: 'C:\\c\\readme.md', n: 'readme.md', s: 500, m: 5000 },
    { p: 'C:\\c\\package-lock.json', n: 'package-lock.json', s: 600, m: 6000 }
  ]
}

test('按名字子串匹配', () => {
  const hits = filterEntries(pool(), { keyword: 'package' })
  assert.deepEqual(
    hits.map((hit) => hit.name),
    ['package.json', 'package-lock.json']
  )
})

test('精确匹配排最前，其次前缀，最后包含', () => {
  const hits = filterEntries(pool(), { keyword: 'index' })
  assert.equal(hits[0]!.name, 'index.ts')

  // package 有精确的 package.json 和前缀的 package-lock.json
  const pkg = filterEntries(pool(), { keyword: 'package' })
  assert.equal(pkg[0]!.name, 'package.json')
})

test('名字短的优先', () => {
  const hits = filterEntries(pool(), { keyword: 'ts' })
  // tsconfig.json 是前缀匹配，比包含匹配优先
  assert.equal(hits[0]!.name, 'tsconfig.json')
})

test('扩展名筛选接受带点写法', () => {
  const hits = filterEntries(pool(), { keyword: '', extensions: ['.ts'] })
  assert.deepEqual(hits.map((hit) => hit.name).sort(), ['index.ts', 'main.ts'])
})

test('扩展名筛选大小写不敏感', () => {
  const hits = filterEntries(pool(), { keyword: '', extensions: ['JSON'] })
  assert.ok(hits.length >= 2)
})

test('多个扩展名取并集', () => {
  const hits = filterEntries(pool(), { keyword: '', extensions: ['ts', 'md'] })
  assert.equal(hits.length, 3)
})

test('没有扩展名的文件在筛选时被排除', () => {
  const entries = [{ p: 'C:\\x\\Makefile', n: 'makefile', s: 10, m: 1 }]
  const hits = filterEntries(entries, { keyword: '', extensions: ['ts'] })
  assert.equal(hits.length, 0)
})

test('最小体积筛选', () => {
  const hits = filterEntries(pool(), { keyword: '', minSize: 400 })
  assert.ok(hits.every((hit) => hit.size >= 400))
  assert.equal(hits.length, 3)
})

test('limit 生效', () => {
  const hits = filterEntries(pool(), { keyword: '', limit: 2 })
  assert.equal(hits.length, 2)
})

test('空关键词按修改时间倒序', () => {
  const hits = filterEntries(pool(), { keyword: '' })
  const times = hits.map((hit) => hit.mtime)
  assert.deepEqual(
    times,
    [...times].sort((a, b) => b - a)
  )
})

test('没有匹配时返回空数组', () => {
  assert.deepEqual(filterEntries(pool(), { keyword: 'zzzz' }), [])
})

test('空索引返回空数组', () => {
  assert.deepEqual(filterEntries([], { keyword: 'a' }), [])
})

test('关键词大小写不敏感', () => {
  const hits = filterEntries(pool(), { keyword: 'PACKAGE' })
  assert.equal(hits.length, 2)
})

test('同一路径重复出现时搜索结果只留一条', () => {
  const entries = [
    { p: 'C:\\Users\\me\\AppData\\uv\\python\\cpython-3.14\\BUILD', n: 'build', s: 0, m: 3000 },
    { p: 'c:\\users\\me\\appdata\\uv\\python\\cpython-3.14\\build', n: 'build', s: 0, m: 2000 },
    { p: 'D:\\work\\build', n: 'build', s: 0, m: 1000 }
  ]
  const hits = filterEntries(entries, { keyword: 'build' })
  assert.equal(hits.length, 2)
  assert.equal(hits[0]!.path, 'C:\\Users\\me\\AppData\\uv\\python\\cpython-3.14\\BUILD')
  assert.equal(hits[1]!.path, 'D:\\work\\build')
})

test('dedupeEntries：按路径去重并保留先出现的一条', () => {
  const list = [
    { p: 'C:\\a\\x.txt', n: 'x.txt', s: 1, m: 3 },
    { p: 'C:\\b\\y.txt', n: 'y.txt', s: 2, m: 2 },
    { p: 'c:\\A\\X.TXT', n: 'x.txt', s: 1, m: 1 }
  ]
  const out = dedupeEntries(list)
  assert.equal(out.length, 2)
  assert.equal(out[0]!.p, 'C:\\a\\x.txt')
  assert.equal(out[0]!.m, 3)
  assert.equal(out[1]!.p, 'C:\\b\\y.txt')
})
