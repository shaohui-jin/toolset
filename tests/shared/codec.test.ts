import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeBase64, decodeBase64Url, encodeBase64 } from '../../src/shared/codec.ts'

test('Base64 编解码保留中文，严格模式拒绝非法 UTF-8', () => {
  const encoded = encodeBase64('店铺 ok')
  assert.equal(encoded, Buffer.from('店铺 ok', 'utf8').toString('base64'))
  assert.equal(decodeBase64(encoded), '店铺 ok')
  // 默认非严格：非法 UTF-8 用替换字符，而不是直接失败
  assert.equal(decodeBase64('/w=='), '\uFFFD')
  assert.equal(decodeBase64('/w==', true), null)
  // 非法 Base64 返回 null
  assert.equal(decodeBase64('not base64!'), null)
})

test('Base64URL 可省略填充，失败返回 null', () => {
  const part = Buffer.from('{"alg":"HS256"}', 'utf8').toString('base64url')
  assert.equal(decodeBase64Url(part), '{"alg":"HS256"}')
  assert.equal(decodeBase64Url(part, true), '{"alg":"HS256"}')
  assert.equal(decodeBase64Url('_w'), '\uFFFD')
  assert.equal(decodeBase64Url('_w', true), null)
  assert.equal(decodeBase64Url('!!!'), null)
})
