/**
 * 敏感内容判定的测试。
 *
 * 这条规则的代价是不对称的：
 *   - 漏判（把密码记进历史）后果严重，且不可挽回
 *   - 误判（少记一条正常内容）只是少一条记录
 * 所以宁可误判。下面的用例里「不该记录」的都要判 true。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { looksSensitive } from '../../src/main/clipboard-filter.ts'

test('PEM 私钥判定为敏感', () => {
  assert.equal(looksSensitive('-----BEGIN RSA PRIVATE KEY-----\nMIIE...'), true)
  assert.equal(looksSensitive('-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn...'), true)
})

test('常见 Token 前缀判定为敏感', () => {
  assert.equal(looksSensitive('ghp_abcdefghijklmnopqrstuvwxyz1234'), true)
  assert.equal(looksSensitive('xoxb-123456789012-abcdefghij'), true)
  assert.equal(looksSensitive('sk-abcdefghijklmnopqrstuvwx'), true)
  assert.equal(looksSensitive('AKIAIOSFODNN7EXAMPLE'), true)
})

test('JWT 判定为敏感', () => {
  const jwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  assert.equal(looksSensitive(jwt), true)
})

test('键值形式的凭据判定为敏感', () => {
  assert.equal(looksSensitive('password=Hunter2!'), true)
  assert.equal(looksSensitive('token: abcdef123456'), true)
  assert.equal(looksSensitive('API_KEY=sk_live_abcdefg'), true)
  assert.equal(looksSensitive('  secret = mylongsecret'), true)
})

test('普通文本不误判', () => {
  assert.equal(looksSensitive('这是一段普通的复制内容'), false)
  assert.equal(looksSensitive('npm run build'), false)
  assert.equal(looksSensitive('https://example.com/path?q=1'), false)
  assert.equal(looksSensitive('const token = getToken()'), false)
})

test('空串不敏感', () => {
  assert.equal(looksSensitive(''), false)
})

test('只检查开头 8KB，超长文本不扫全文', () => {
  // 敏感内容在 8KB 之后：按设计不检查，返回 false
  const long = 'a'.repeat(9000) + ' password=secret123'
  assert.equal(looksSensitive(long), false)

  // 敏感内容在开头：能抓到
  const head = 'password=secret123 ' + 'a'.repeat(9000)
  assert.equal(looksSensitive(head), true)
})
