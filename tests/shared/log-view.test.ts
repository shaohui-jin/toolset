import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLogView,
  classifyLogLine,
  levelAtLineStart,
  logLevelCounts,
  parseLogLines
} from '../../src/shared/log-view.ts'

test('日志：拆行、行号与级别识别', () => {
  const lines = parseLogLines(
    '2026-12-30 10:00:00 INFO 启动\r\nERROR boom\nwarn: 慢\ndebug trace\n普通行\n'
  )
  assert.equal(lines.length, 5)
  assert.deepEqual(
    lines.map((line) => line.no),
    [1, 2, 3, 4, 5]
  )
  assert.equal(lines[0]!.level, 'info')
  assert.equal(lines[1]!.level, 'error')
  assert.equal(lines[2]!.level, 'warn')
  assert.equal(lines[3]!.level, 'debug')
  assert.equal(lines[4]!.level, 'plain')
  assert.equal(classifyLogLine('操作 失败 了'), 'error')
  assert.equal(classifyLogLine('警告：磁盘'), 'warn')
  assert.deepEqual(logLevelCounts(lines), {
    error: 1,
    warn: 1,
    info: 1,
    debug: 1,
    plain: 1
  })
  assert.deepEqual(parseLogLines(''), [])
})

test('日志：行首级别前缀与行内级别共用同一套词表', () => {
  assert.equal(levelAtLineStart('ERROR boom'), 'error')
  assert.equal(levelAtLineStart('[warn] 慢'), 'warn')
  assert.equal(levelAtLineStart('(INFO): 启动'), 'info')
  assert.equal(levelAtLineStart('trace: 细节'), 'debug')
  assert.equal(levelAtLineStart('2026-12-30 10:00:00 INFO 启动'), null)
  assert.equal(classifyLogLine('panic 退出'), 'error')
  assert.equal(classifyLogLine('verbose 输出'), 'debug')
})

test('日志：关键词与正则过滤，只留最后 limit 条', () => {
  const lines = parseLogLines('INFO a\nERROR b\nINFO c\nERROR d\n')
  const all = buildLogView(lines, '', false, 2)
  assert.equal(all.error, null)
  assert.equal(all.total, 4)
  assert.equal(all.matched, 4)
  assert.deepEqual(
    all.rows.map((row) => row.no),
    [3, 4]
  )
  assert.equal(all.truncated, true)

  const errors = buildLogView(lines, 'error', false, 10)
  assert.deepEqual(
    errors.rows.map((row) => row.no),
    [2, 4]
  )
  assert.equal(errors.truncated, false)

  const re = buildLogView(lines, 'INFO [ac]', true, 10)
  assert.deepEqual(
    re.rows.map((row) => row.no),
    [1, 3]
  )

  const bad = buildLogView(lines, '(', true, 10)
  assert.ok(bad.error?.includes('正则表达式无效'))
  assert.deepEqual(bad.rows, [])
  assert.equal(bad.matched, 0)
})
