import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  csvCell,
  formatResult,
  rowsToObjects,
  toCsv,
  toJson,
  toMarkdown
} from '../../src/shared/db-export.ts'

const columns = [{ name: 'id' }, { name: 'name' }, { name: 'note' }]

test('CSV：转义逗号、引号、换行；空值留空；对象转 JSON', () => {
  assert.equal(csvCell('a,b'), '"a,b"')
  assert.equal(csvCell('say "hi"'), '"say ""hi"""')
  assert.equal(csvCell('line1\nline2'), '"line1\nline2"')
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(undefined), '')
  assert.equal(csvCell(42), '42')
  assert.equal(csvCell({ a: 1 }), '"{""a"":1}"')

  const csv = toCsv(columns, [
    [1, '店铺', 'fine'],
    [2, 'a,b', null],
    [3, 'x"y', 'two\nlines']
  ])
  assert.equal(csv, 'id,name,note\n1,店铺,fine\n2,"a,b",\n3,"x""y","two\nlines"\n')
  assert.equal(toCsv(columns, []), 'id,name,note\n')
})

test('JSON：表格结果按列名转对象；文档结果优先并原样保留结构', () => {
  const table = { columns, rows: [[1, '店铺', null]] }
  assert.deepEqual(JSON.parse(toJson(table)), [{ id: 1, name: '店铺', note: null }])
  assert.deepEqual(rowsToObjects(columns, [[1, 'a', 'b']]), [{ id: 1, name: 'a', note: 'b' }])

  const docs = {
    columns: [],
    rows: [],
    documents: ['{"_id":"1","nested":{"ok":true}}', 'not-json']
  }
  assert.deepEqual(JSON.parse(toJson(docs)), [{ _id: '1', nested: { ok: true } }, 'not-json'])
  assert.ok(toJson(table).endsWith('\n'))
})

test('Markdown：转义竖线与换行，空值留空', () => {
  const md = toMarkdown(columns, [
    [1, 'a|b', 'line1\nline2'],
    [2, null, 'ok']
  ])
  assert.equal(
    md,
    '| id | name | note |\n| --- | --- | --- |\n| 1 | a\\|b | line1<br>line2 |\n| 2 |  | ok |\n'
  )
})

test('formatResult 统一入口', () => {
  const result = { columns: [{ name: 'v' }], rows: [[1]], documents: [] }
  assert.equal(formatResult(result, 'csv'), 'v\n1\n')
  assert.equal(formatResult(result, 'markdown'), '| v |\n| --- |\n| 1 |\n')
  assert.equal(formatResult(result, 'json'), '[\n  {\n    "v": 1\n  }\n]\n')
})
