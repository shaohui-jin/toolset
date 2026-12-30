/**
 * hosts 托管块的解析与合成。
 *
 * 这些用例守的是硬约束：只动自己那一段，块外内容一个字都不能变。
 * 出错代价很高 —— hosts 被写坏会直接断掉用户的内网访问。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BEGIN, END, compose, split, validateEntries } from '../../src/main/hosts-format.ts'

const SAMPLE = [
  '# Copyright (c) 1993-2009 Microsoft Corp.',
  '#',
  '10.20.30.40 build.internal.corp'
].join('\r\n')

test('没有托管块时，块外内容就是全文', () => {
  const result = split(SAMPLE)
  assert.equal(result.found, false)
  assert.deepEqual(result.managed, [])
  assert.equal(result.before, -1)
  assert.deepEqual(result.others, SAMPLE.split('\r\n'))
})

test('有托管块时正确拆出块内与块外', () => {
  const raw = [SAMPLE, '', BEGIN, '127.0.0.1 a.test', '127.0.0.1 b.test', END, ''].join('\r\n')
  const result = split(raw)
  assert.equal(result.found, true)
  assert.deepEqual(result.managed, ['127.0.0.1 a.test', '127.0.0.1 b.test'])
  // 块前 3 行非空内容
  assert.equal(result.before, 3)
  // 块外内容里不应出现标记行
  assert.equal(
    result.others.some((line) => line.includes('toolset managed')),
    false
  )
})

test('块内注释行不计入托管条目', () => {
  const raw = [BEGIN, '# 这行是注释', '127.0.0.1 a.test', END].join('\n')
  assert.deepEqual(split(raw).managed, ['127.0.0.1 a.test'])
})

test('compose 只替换托管块，块外逐字保留', () => {
  const raw = [SAMPLE, '', BEGIN, '127.0.0.1 old.test', END, ''].join('\r\n')
  const next = compose(raw, ['127.0.0.1 new.test'])

  assert.equal(next.includes('127.0.0.1 old.test'), false)
  assert.equal(next.includes('127.0.0.1 new.test'), true)
  // 块外内容一字不改
  assert.equal(next.includes('# Copyright (c) 1993-2009 Microsoft Corp.'), true)
  assert.equal(next.includes('10.20.30.40 build.internal.corp'), true)
})

test('compose 保留原文件的 CRLF', () => {
  const raw = [BEGIN, '127.0.0.1 old.test', END].join('\r\n')
  const next = compose(raw, ['127.0.0.1 new.test'])
  assert.equal(next.includes('\r\n'), true)
  // 不应该混进裸 LF 之外的行尾
  assert.equal(
    next.split('\n').every((line) => line === '' || line.endsWith('\r')),
    true
  )
})

test('compose 保留 BOM', () => {
  const raw = '\uFEFF' + [BEGIN, '127.0.0.1 old.test', END].join('\r\n')
  const next = compose(raw, ['127.0.0.1 new.test'])
  assert.equal(next.startsWith('\uFEFF'), true)
})

test('原文件没有 BOM 时不要凭空加一个', () => {
  const raw = [BEGIN, END].join('\n')
  assert.equal(compose(raw, ['127.0.0.1 a.test']).startsWith('\uFEFF'), false)
})

test('split 能容忍开头的 BOM', () => {
  const raw = '\uFEFF' + [BEGIN, '127.0.0.1 a.test', END].join('\n')
  const result = split(raw)
  assert.equal(result.found, true)
  assert.deepEqual(result.managed, ['127.0.0.1 a.test'])
})

test('原文件没有块时，compose 把块追加到末尾', () => {
  const next = compose(SAMPLE, ['127.0.0.1 a.test'])
  const result = split(next)
  assert.equal(result.found, true)
  assert.deepEqual(result.managed, ['127.0.0.1 a.test'])
  // 原有内容仍在
  assert.equal(next.includes('10.20.30.40 build.internal.corp'), true)
})

test('compose 是幂等的：同样的条目写两次结果一致', () => {
  const raw = [SAMPLE, '', BEGIN, END, ''].join('\r\n')
  const once = compose(raw, ['127.0.0.1 a.test'])
  const twice = compose(once, ['127.0.0.1 a.test'])
  assert.equal(once, twice)
})

test('条目校验：合法格式被规整', () => {
  assert.deepEqual(validateEntries(['127.0.0.1   a.test   b.test']), ['127.0.0.1 a.test b.test'])
  assert.deepEqual(validateEntries(['  10.0.0.1  x.corp  ']), ['10.0.0.1 x.corp'])
})

test('条目校验：空行被丢掉', () => {
  assert.deepEqual(validateEntries(['', '   ', '127.0.0.1 a.test']), ['127.0.0.1 a.test'])
})

test('条目校验：拒绝命令注入与非法格式', () => {
  for (const bad of ['127.0.0.1 a.test && del x', 'not-an-ip a.test', '127.0.0.1', '127.0.0.1 ']) {
    assert.throws(() => validateEntries([bad]), /不合法/, `应当拒绝：${bad}`)
  }
})

test('条目校验：重复行被去掉，保留首次出现的位置', () => {
  assert.deepEqual(
    validateEntries([
      '127.0.0.1 a.test',
      '127.0.0.1 b.test',
      '127.0.0.1   a.test',
      '127.0.0.1 b.test'
    ]),
    ['127.0.0.1 a.test', '127.0.0.1 b.test']
  )
})

test('条目校验：非数组与非字符串直接抛', () => {
  assert.throws(() => validateEntries('127.0.0.1 a.test'), /字符串数组/)
  assert.throws(() => validateEntries([123]), /必须是字符串/)
})
