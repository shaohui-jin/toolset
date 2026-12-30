import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clearSqlHistory,
  filterSqlHistory,
  pushSqlHistory,
  removeSqlHistory,
  sanitizeSqlHistory,
  sqlHistoryKey,
  toggleSqlFavorite,
  type SqlHistoryEntry,
  type SqlHistoryInput
} from '../../src/shared/sql-history.ts'

function entry(overrides: Partial<SqlHistoryEntry> = {}): SqlHistoryEntry {
  return {
    id: 'h1',
    instanceId: 'db1',
    instanceName: '本地库',
    database: 'shop',
    sql: 'select * from orders',
    at: 1000,
    durationMs: 12,
    rowCount: 3,
    ok: true,
    favorite: false,
    ...overrides
  }
}

function input(overrides: Partial<SqlHistoryInput> = {}): SqlHistoryInput {
  return {
    id: 'h1',
    instanceId: 'db1',
    instanceName: '本地库',
    database: 'shop',
    sql: 'select * from orders',
    at: 1000,
    durationMs: 12,
    rowCount: 3,
    ok: true,
    ...overrides
  }
}

test('pushSqlHistory：新记录排最前，重复 SQL 合并并保留收藏', () => {
  let list = pushSqlHistory([], input())
  assert.equal(list.length, 1)
  assert.equal(list[0]!.favorite, false)

  list = toggleSqlFavorite(list, 'h1')
  assert.equal(list[0]!.favorite, true)

  // 只差空白与换行的同一条 SQL 合并，收藏保留、时间与耗时更新
  const merged = pushSqlHistory(
    list,
    input({ id: 'h2', sql: '  select *\nfrom orders  ', at: 2000, durationMs: 30, rowCount: 5 })
  )
  assert.equal(merged.length, 1)
  assert.equal(merged[0]!.id, 'h2')
  assert.equal(merged[0]!.favorite, true)
  assert.equal(merged[0]!.at, 2000)

  // 不同数据库或不同连接不算重复
  const otherDb = pushSqlHistory(merged, input({ id: 'h3', database: 'report' }))
  assert.equal(otherDb.length, 2)
  assert.equal(otherDb[0]!.id, 'h3')

  const otherConn = pushSqlHistory(
    otherDb,
    input({ id: 'h4', instanceId: 'db2', instanceName: '测试库' })
  )
  assert.equal(otherConn.length, 3)
})

test('pushSqlHistory：非收藏超限裁掉最旧，收藏不计入上限', () => {
  let list: SqlHistoryEntry[] = []
  for (let i = 0; i < 3; i++) {
    list = pushSqlHistory(list, input({ id: `n${i}`, sql: `select ${i}`, at: 1000 + i }), 2)
  }
  // 上限 2：最早的 n0 被裁掉
  assert.deepEqual(
    list.map((item) => item.id),
    ['n2', 'n1']
  )

  list = pushSqlHistory(list, input({ id: 'fav', sql: 'select 99' }), 2)
  list = toggleSqlFavorite(list, 'fav')
  list = pushSqlHistory(list, input({ id: 'x', sql: 'select x', at: 3000 }), 2)
  // fav 是收藏，不占非收藏名额
  assert.equal(
    list.some((item) => item.id === 'fav'),
    true
  )
  assert.equal(list.filter((item) => !item.favorite).length, 2)
})

test('收藏、删除与清空非收藏', () => {
  const list = [entry({ id: 'a' }), entry({ id: 'b', favorite: true }), entry({ id: 'c' })]
  const toggled = toggleSqlFavorite(list, 'a')
  assert.equal(toggled.find((item) => item.id === 'a')!.favorite, true)
  assert.equal(list.find((item) => item.id === 'a')!.favorite, false)

  assert.deepEqual(
    removeSqlHistory(list, 'c').map((item) => item.id),
    ['a', 'b']
  )
  assert.deepEqual(
    clearSqlHistory(list).map((item) => item.id),
    ['b']
  )
})

test('filterSqlHistory：范围、关键词与排序（收藏在前，其余按时间倒序）', () => {
  const list = [
    entry({ id: 'old', at: 100, sql: 'select * from users' }),
    entry({ id: 'fav', at: 50, favorite: true, sql: 'select * from orders' }),
    entry({ id: 'new', at: 300, sql: 'delete from cart' }),
    entry({ id: 'other', at: 400, instanceId: 'db2', instanceName: '测试库', sql: 'select 1' })
  ]

  assert.deepEqual(
    filterSqlHistory(list).map((item) => item.id),
    ['fav', 'other', 'new', 'old']
  )
  assert.deepEqual(
    filterSqlHistory(list, { scope: 'favorite' }).map((item) => item.id),
    ['fav']
  )
  assert.deepEqual(
    filterSqlHistory(list, { scope: 'current', instanceId: 'db2' }).map((item) => item.id),
    ['other']
  )
  assert.deepEqual(
    filterSqlHistory(list, { query: 'ORDERS' }).map((item) => item.id),
    ['fav']
  )
  assert.deepEqual(
    filterSqlHistory(list, { query: '测试库' }).map((item) => item.id),
    ['other']
  )
})

test('sanitizeSqlHistory：丢弃坏数据，补齐默认值', () => {
  assert.deepEqual(sanitizeSqlHistory(null), [])
  assert.deepEqual(sanitizeSqlHistory('x'), [])
  const list = sanitizeSqlHistory([
    { id: 'a', sql: 'select 1', at: 10 },
    { id: 'b', sql: '', at: 10 },
    { id: 'c', sql: 'select 2', at: 'bad' },
    null,
    {
      id: 'd',
      sql: 'select 3',
      at: 20,
      instanceId: 'db1',
      database: 'x',
      favorite: true,
      ok: false,
      rowCount: 4,
      durationMs: -5
    }
  ])
  assert.deepEqual(
    list.map((item) => item.id),
    ['a', 'd']
  )
  assert.equal(list[0]!.ok, true)
  assert.equal(list[0]!.favorite, false)
  assert.equal(list[0]!.database, '')
  assert.equal(list[1]!.ok, false)
  assert.equal(list[1]!.durationMs, 0)
  assert.equal(list[1]!.rowCount, 4)
  assert.equal(list[1]!.favorite, true)
})

test('sqlHistoryKey 归一化空白', () => {
  assert.equal(
    sqlHistoryKey({ instanceId: 'a', database: 'd', sql: ' select  1\n ' }),
    sqlHistoryKey({ instanceId: 'a', database: 'd', sql: 'select 1' })
  )
})
