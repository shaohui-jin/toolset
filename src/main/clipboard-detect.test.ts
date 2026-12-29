import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectClipboard, isJwt } from '../shared/clipboard-detect.ts'

function b64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

const JWT = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
  JSON.stringify({ sub: '1', name: '店铺' })
)}.c2lnbmF0dXJl`

test('识别 JWT：给出解码动作，预览只留前缀', () => {
  assert.equal(isJwt(JWT), true)
  const hint = detectClipboard(`  ${JWT}  `)
  assert.ok(hint)
  assert.equal(hint.kind, 'jwt')
  assert.equal(hint.actions.length, 1)
  assert.equal(hint.actions[0]!.toolId, 'text')
  assert.equal(hint.actions[0]!.params.tool, 'jwt-decode')
  assert.equal(hint.actions[0]!.params.text, JWT)
  assert.equal(hint.shortTitle, 'JWT · 可解码')
  assert.ok(hint.preview.endsWith('…'))
  assert.equal(hint.preview.includes(JWT), false)
})

test('识别 JSON：对象和数组都算，Actions 指向格式化', () => {
  for (const text of ['{"name":"店铺"}', '[\n  {"id": 1}\n]']) {
    const hint = detectClipboard(text)
    assert.ok(hint)
    assert.equal(hint.kind, 'json')
    assert.equal(hint.actions[0]!.params.tool, 'json-format')
    assert.equal(hint.actions[0]!.params.text, text.trim())
  }
  // 标量 JSON 不当成「一段 JSON」打扰人
  assert.equal(detectClipboard('123'), null)
  assert.equal(detectClipboard('"hello"'), null)
  assert.equal(detectClipboard('true'), null)
  assert.equal(detectClipboard('{bad json'), null)
})

test('识别链接：网络诊断；带 %XX 时多一个解码动作', () => {
  const plain = detectClipboard('https://example.com:8443/api/v1?a=1')
  assert.ok(plain)
  assert.equal(plain.kind, 'url')
  assert.equal(plain.actions[0]!.toolId, 'network')
  assert.equal(plain.actions[0]!.params.target, 'https://example.com:8443/api/v1?a=1')
  assert.equal(plain.actions.length, 1)
  assert.equal(plain.shortTitle, '链接 · example.com')

  const encoded = detectClipboard('https://example.com/search?q=%E5%BA%97%E9%93%BA')
  assert.ok(encoded)
  assert.equal(encoded.actions.length, 2)
  assert.equal(encoded.actions[1]!.toolId, 'text')
  assert.equal(encoded.actions[1]!.params.tool, 'url-decode')
})

test('识别 host:port：localhost、IPv4、域名', () => {
  for (const text of ['localhost:3000', '127.0.0.1:8080', 'api.example.com:8443']) {
    const hint = detectClipboard(text)
    assert.ok(hint, text)
    assert.equal(hint.kind, 'target')
    assert.equal(hint.actions[0]!.toolId, 'network')
    assert.equal(hint.actions[0]!.params.target, text)
  }
  // 端口越界、没有端口、时间格式、文件路径都不算
  for (const text of ['localhost:70000', 'localhost:0', 'example.com', '12:30', 'C:\\app:1']) {
    assert.equal(detectClipboard(text), null, text)
  }
})

test('空白、超长与普通文本不产生提示', () => {
  assert.equal(detectClipboard(''), null)
  assert.equal(detectClipboard('   '), null)
  assert.equal(detectClipboard('一段普通的中文文本'), null)
  assert.equal(detectClipboard(`{"a":"${'x'.repeat(210_000)}"}`), null)
})

test('非合法 JWT 不误判', () => {
  assert.equal(isJwt('a.b.c'), false)
  assert.equal(isJwt(`${b64url('{"typ":"JWT"}')}.${b64url('{}')}.sig`), false)
  assert.equal(isJwt(`${b64url('{"alg":"HS256"}')}.${b64url('not-json')}.sig`), false)
  assert.equal(isJwt(`${b64url('{"alg":"HS256"}')}.${b64url('{}')}.sig!`), false)
})
