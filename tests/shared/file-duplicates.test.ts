/**
 * 重复文件分组的测试。
 *
 * 重点是三件容易错的事：
 *   - 空文件与只出现一次的体积不能进桶
 *   - 同体积但哈希不同不能并成一组
 *   - 排序按「可回收空间」而不是文件大小
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hashGroups, sizeBuckets, sortGroups } from '../../src/shared/file-duplicates.ts'

test('sizeBuckets：只留同体积且至少两个的文件，空文件不进桶', () => {
  const buckets = sizeBuckets([
    { p: 'C:\\a\\one.bin', s: 100 },
    { p: 'C:\\a\\two.bin', s: 100 },
    { p: 'C:\\a\\only.bin', s: 200 },
    { p: 'C:\\a\\empty1', s: 0 },
    { p: 'C:\\a\\empty2', s: 0 }
  ])
  assert.equal(buckets.length, 1)
  assert.equal(buckets[0]!.size, 100)
  assert.deepEqual(buckets[0]!.paths, ['C:\\a\\one.bin', 'C:\\a\\two.bin'])
})

test('sizeBuckets：按可回收空间倒序，不是按文件大小', () => {
  const buckets = sizeBuckets([
    // 两个 5000 字节：可省 5000
    { p: 'C:\\big1', s: 5000 },
    { p: 'C:\\big2', s: 5000 },
    // 五个 2000 字节：可省 8000
    { p: 'C:\\m1', s: 2000 },
    { p: 'C:\\m2', s: 2000 },
    { p: 'C:\\m3', s: 2000 },
    { p: 'C:\\m4', s: 2000 },
    { p: 'C:\\m5', s: 2000 }
  ])
  assert.deepEqual(
    buckets.map((bucket) => bucket.size),
    [2000, 5000]
  )
})

test('hashGroups：同体积同哈希才成组，同体积不同内容拆开', () => {
  const groups = hashGroups([
    { path: 'C:\\a\\x.txt', size: 10, mtime: 1, hash: 'aaa' },
    { path: 'C:\\b\\x-copy.txt', size: 10, mtime: 2, hash: 'aaa' },
    { path: 'C:\\c\\x-other.txt', size: 10, mtime: 3, hash: 'bbb' },
    { path: 'C:\\d\\solo.txt', size: 10, mtime: 4, hash: 'ccc' }
  ])
  assert.equal(groups.length, 1)
  assert.equal(groups[0]!.hash, 'aaa')
  assert.equal(groups[0]!.size, 10)
  assert.equal(groups[0]!.files.length, 2)
  assert.equal(groups[0]!.wastedBytes, 10)
  assert.deepEqual(
    groups[0]!.files.map((file) => file.name),
    ['x.txt', 'x-copy.txt']
  )
})

test('hashGroups：哈希相同但体积不同不并组（数据不一致的兜底）', () => {
  const groups = hashGroups([
    { path: 'C:\\a', size: 10, mtime: 1, hash: 'same' },
    { path: 'C:\\b', size: 11, mtime: 1, hash: 'same' }
  ])
  assert.equal(groups.length, 0)
})

test('hashGroups：三份相同文件，可回收空间是两份的体积', () => {
  const groups = hashGroups([
    { path: 'C:\\a\\big.zip', size: 1000, mtime: 1, hash: 'h' },
    { path: 'D:\\b\\big.zip', size: 1000, mtime: 2, hash: 'h' },
    { path: 'E:\\c\\big.zip', size: 1000, mtime: 3, hash: 'h' }
  ])
  assert.equal(groups[0]!.wastedBytes, 2000)
})

test('sortGroups：可回收空间大的在前，一样大时文件大的在前', () => {
  const sorted = sortGroups([
    {
      hash: 'a',
      size: 100,
      files: [
        { path: 'p1', name: 'p1', size: 100, mtime: 1 },
        { path: 'p2', name: 'p2', size: 100, mtime: 1 }
      ],
      wastedBytes: 100
    },
    {
      hash: 'b',
      size: 900,
      files: [
        { path: 'q1', name: 'q1', size: 900, mtime: 1 },
        { path: 'q2', name: 'q2', size: 900, mtime: 1 }
      ],
      wastedBytes: 100
    },
    {
      hash: 'c',
      size: 50,
      files: [
        { path: 'r1', name: 'r1', size: 50, mtime: 1 },
        { path: 'r2', name: 'r2', size: 50, mtime: 1 },
        { path: 'r3', name: 'r3', size: 50, mtime: 1 }
      ],
      wastedBytes: 100
    }
  ])
  assert.deepEqual(
    sorted.map((group) => group.hash),
    ['b', 'a', 'c']
  )
})

test('hashGroups：没有重复时返回空数组', () => {
  assert.deepEqual(
    hashGroups([
      { path: 'C:\\a', size: 1, mtime: 1, hash: 'x' },
      { path: 'C:\\b', size: 2, mtime: 1, hash: 'y' }
    ]),
    []
  )
})
