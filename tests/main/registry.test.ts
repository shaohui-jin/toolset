/**
 * npm 源那一行的读写测试。
 *
 * 重点两条：
 *   - 只动 registry 那一行，scope 源与 token 逐字保留
 *   - 空串表示清空，删掉那一行而不是留一个 `registry=`
 *
 * 第二条是踩出来的：留空值时 npm 会把它当成「空源」，报错信息
 * 比不配置更难查；而且下次还得手工把那行删掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readRegistry, writeRegistry } from '../../src/main/registry-ini.ts'

test('读 registry，没有时返回 null', () => {
  assert.equal(readRegistry('registry=https://a\n'), 'https://a')
  assert.equal(readRegistry('proxy=http://127.0.0.1:7890\n'), null)
})

test('改写只动 registry 那一行，其余逐字保留', () => {
  const input =
    'registry=https://a\n@scope:registry=https://b\n//npm.pkg.github.com/:_authToken=xxx\n'
  const next = writeRegistry(input, 'https://c')

  assert.equal(
    next,
    'registry=https://c\n@scope:registry=https://b\n//npm.pkg.github.com/:_authToken=xxx\n'
  )
})

test('没有 registry 行时追加到末尾', () => {
  assert.equal(
    writeRegistry('proxy=http://x:1\n', 'https://a'),
    'proxy=http://x:1\nregistry=https://a\n'
  )
})

test('空串表示清空：删掉那一行，不留 registry=', () => {
  const next = writeRegistry('registry=https://a\nproxy=http://x:1\n', '')
  assert.equal(next, 'proxy=http://x:1\n')
  assert.equal(next.includes('registry='), false)
})

test('只有 registry 一行时清空成空文件', () => {
  assert.equal(writeRegistry('registry=https://a\n', ''), '')
})

test('幂等：写两次不会多长空行', () => {
  const once = writeRegistry('proxy=http://x:1\n', 'https://a')
  assert.equal(writeRegistry(once, 'https://a'), once)
  assert.equal(once.endsWith('\n\n'), false)
})

test('CRLF 文件保持 CRLF', () => {
  assert.equal(
    writeRegistry('registry=https://a\r\nproxy=http://x:1\r\n', 'https://b'),
    'registry=https://b\r\nproxy=http://x:1\r\n'
  )
})
