import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTextTool } from '../shared/text-tools.ts'

test('JSON 格式化保留中文', () => {
  const result = runTextTool('json-format', { text: '{"name":"店铺"}' })
  assert.equal(result.output.includes('店铺'), true)
  assert.equal(result.output.includes('\\u'), false)
})

test('命名转换给出四种写法', () => {
  const result = runTextTool('case-convert', { text: 'shop_order_id' })
  assert.match(result.output, /shopOrderId/)
  assert.match(result.output, /ShopOrderId/)
  assert.match(result.output, /shop-order-id/)
})

test('字符数和 UTF-8 字节分开', () => {
  const result = runTextTool('text-count', { text: '店铺' })
  assert.match(result.output, /字符数：2/)
  assert.match(result.output, /UTF-8 字节：6/)
})

test('JWT 只解码不校验', () => {
  const token = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.'
  const result = runTextTool('jwt-decode', { text: token })
  assert.match(result.output, /"alg": "none"/)
  assert.match(result.output, /"sub": "1"/)
})

test('chmod 数字与 rwx 互换', () => {
  assert.equal(runTextTool('chmod-convert', { text: '755' }).output, '755 → rwxr-xr-x')
})

test('YAML 列表能转回 JSON 数组', () => {
  const result = runTextTool('yaml-json', { text: 'name: 店铺\ntags:\n  - a\n  - b' })
  assert.deepEqual(JSON.parse(result.output), { name: '店铺', tags: ['a', 'b'] })
})
