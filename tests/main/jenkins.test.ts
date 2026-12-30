/**
 * 构建历史列表的解析。
 *
 * 这些用例对应真实实例上遇到过的脏数据，不是凑覆盖率：
 * - 构建记录缺 number（有些插件会塞半成品条目）
 * - duration 是 null / 字符串，直接算会变成 NaN
 * - 顺序不是倒序（部分版本在插件影响下不稳定）
 * - 整个 builds 字段缺失（job 从没构建过）
 * 任何一种都不该让页面崩或显示 undefined。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clampBuildLimit, parseBuilds } from '../../src/main/jenkins-parse.ts'

test('正常响应按构建号倒序', () => {
  const result = parseBuilds({
    builds: [
      { number: 1, result: 'SUCCESS', building: false, timestamp: 1000, duration: 5000 },
      { number: 3, result: null, building: true, timestamp: 3000, duration: 0 },
      { number: 2, result: 'FAILURE', building: false, timestamp: 2000, duration: 4000 }
    ]
  })

  assert.deepEqual(
    result.builds.map((item) => item.number),
    [3, 2, 1]
  )
  assert.equal(result.builds[0]?.building, true)
  assert.equal(result.builds[0]?.result, null)
  assert.equal(result.builds[1]?.result, 'FAILURE')
  assert.equal(result.total, 3)
})

test('缺 number 的条目被丢掉，不影响其他条目', () => {
  const result = parseBuilds({
    builds: [
      { number: 5, result: 'SUCCESS', building: false, timestamp: 1, duration: 2 },
      { result: 'SUCCESS' },
      { number: null, result: 'FAILURE' },
      { number: 4, result: 'ABORTED', building: false, timestamp: 1, duration: 2 }
    ]
  })

  assert.deepEqual(
    result.builds.map((item) => item.number),
    [5, 4]
  )
})

test('duration 缺失或非法时归零，不产生 NaN', () => {
  const result = parseBuilds({
    builds: [{ number: 2, duration: null }, { number: 1, duration: '1200' }, { number: 3 }]
  })

  for (const item of result.builds) {
    assert.equal(item.durationMs, 0)
    assert.equal(Number.isNaN(item.durationMs), false)
  }
})

test('result 不是字符串时归为 null', () => {
  const result = parseBuilds({ builds: [{ number: 1, result: 42 }] })
  assert.equal(result.builds[0]?.result, null)
})

test('builds 字段整个缺失时返回空列表', () => {
  assert.deepEqual(parseBuilds({}), { builds: [], total: 0 })
  assert.deepEqual(parseBuilds(null), { builds: [], total: 0 })
  assert.deepEqual(parseBuilds({ builds: null }), { builds: [], total: 0 })
  assert.deepEqual(parseBuilds({ builds: 'oops' }), { builds: [], total: 0 })
})

test('limit 截断列表，但 total 仍报真实条数', () => {
  const builds = Array.from({ length: 8 }, (_, index) => ({
    number: index + 1,
    result: 'SUCCESS',
    building: false,
    timestamp: 0,
    duration: 0
  }))

  const result = parseBuilds({ builds }, 3)
  assert.deepEqual(
    result.builds.map((item) => item.number),
    [8, 7, 6]
  )
  // total 是「Jenkins 上有多少条」，页面据此提示只显示了最近几次
  assert.equal(result.total, 8)
})

test('timestamp 缺失时归零，页面显示为占位符', () => {
  const result = parseBuilds({ builds: [{ number: 1, timestamp: undefined }] })
  assert.equal(result.builds[0]?.timestamp, 0)
})

test('limit 来自 IPC 时被夹到合法区间', () => {
  // 非法值退回默认 20
  assert.equal(clampBuildLimit(undefined), 20)
  assert.equal(clampBuildLimit(Number.NaN), 20)
  assert.equal(clampBuildLimit('30'), 20)
  // 太小与太大都夹住
  assert.equal(clampBuildLimit(0), 1)
  assert.equal(clampBuildLimit(-5), 1)
  assert.equal(clampBuildLimit(1000), 100)
  // 小数取整
  assert.equal(clampBuildLimit(12.9), 12)
})
