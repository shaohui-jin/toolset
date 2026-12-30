import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runTextTool } from '../../src/shared/text-tools.ts'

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

test('XML 格式化与压缩', () => {
  const formatted = runTextTool('xml-format', {
    text: '<?xml version="1.0"?><root><item id="1">店铺</item><empty/></root>'
  }).output
  assert.match(
    formatted,
    /^<\?xml version="1.0"\?>\n<root>\n {2}<item id="1">店铺<\/item>\n {2}<empty\/>\n<\/root>\n$/
  )

  const minified = runTextTool('xml-minify', {
    text: '<root>\n  <item>\n    店铺\n  </item>\n  <empty/>\n</root>'
  }).output
  assert.match(minified, /^<root><item>店铺<\/item><empty\/><\/root>$/)
  assert.throws(() => runTextTool('xml-format', { text: '<root><item></root>' }), /不匹配/)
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

test('乱码修复：UTF-8 字节被当作 Latin-1 读', () => {
  const result = runTextTool('encoding-fix', { text: 'æµ‹è¯•' })
  assert.match(result.output, /UTF-8 字节被当作 Latin-1/)
  assert.match(result.output, /测试/)
})

test('乱码修复：UTF-8 字节被当作 GBK 读', () => {
  const result = runTextTool('encoding-fix', { text: '娴嬭瘯' })
  assert.match(result.output, /UTF-8 字节被当作 GBK/)
  assert.match(result.output, /测试/)
})

test('乱码修复：GBK 字节被当作 Latin-1 读', () => {
  const result = runTextTool('encoding-fix', { text: '²âÊÔ' })
  assert.match(result.output, /GBK 字节被当作 Latin-1/)
  assert.match(result.output, /测试/)
})

test('乱码修复：正常文本不误报，损坏文本明确提示', () => {
  assert.match(runTextTool('encoding-fix', { text: '测试' }).output, /没有识别到常见乱码/)
  assert.match(runTextTool('encoding-fix', { text: '锟斤拷' }).output, /无法还原/)
  assert.match(runTextTool('encoding-fix', { text: 'text \uFFFD' }).output, /无法还原/)
  assert.throws(() => runTextTool('encoding-fix', { text: '   ' }), /请输入要修复的文本/)
})
