import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectClipboard, isJwt } from '../../src/shared/clipboard-detect.ts'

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
  assert.equal(hint.actions[0]!.params?.tool, 'jwt-decode')
  assert.equal(hint.actions[0]!.params?.text, JWT)
  assert.equal(hint.shortTitle, 'JWT · 可解码')
  assert.ok(hint.preview.endsWith('…'))
  assert.equal(hint.preview.includes(JWT), false)
})

test('识别 JSON：对象和数组都算，给出格式化与数据查看两个动作', () => {
  for (const text of ['{"name":"店铺"}', '[\n  {"id": 1}\n]']) {
    const hint = detectClipboard(text)
    assert.ok(hint)
    assert.equal(hint.kind, 'json')
    assert.equal(hint.actions.length, 2)
    assert.equal(hint.actions[0]!.toolId, 'text')
    assert.equal(hint.actions[0]!.params?.tool, 'json-format')
    assert.equal(hint.actions[0]!.params?.text, text.trim())
    assert.equal(hint.actions[1]!.toolId, 'dataview')
    assert.equal(hint.actions[1]!.params?.text, text.trim())
  }
  // 标量 JSON 不当成「一段 JSON」打扰人
  assert.equal(detectClipboard('123'), null)
  assert.equal(detectClipboard('"hello"'), null)
  assert.equal(detectClipboard('true'), null)
  assert.equal(detectClipboard('{bad json'), null)
})

test('识别 XML：能解析的整段 XML 给格式化与数据查看两个动作', () => {
  const text = '<?xml version="1.0"?><root><item id="1">店铺</item></root>'
  const hint = detectClipboard(text)
  assert.ok(hint)
  assert.equal(hint.kind, 'xml')
  assert.equal(hint.actions.length, 2)
  assert.equal(hint.actions[0]!.toolId, 'text')
  assert.equal(hint.actions[0]!.params?.tool, 'xml-format')
  assert.equal(hint.actions[1]!.toolId, 'dataview')
  assert.equal(hint.actions[1]!.params?.text, text)
  // 标签不完整 / 多根 HTML 片段不算 XML，不打扰人
  assert.equal(detectClipboard('<div>plain'), null)
  assert.equal(detectClipboard('<div>a</div><div>b</div>'), null)
  assert.equal(detectClipboard('<3'), null)
  // 自闭合单标签是合法 XML
  assert.equal(detectClipboard('<root/>')?.kind, 'xml')
})

test('识别链接：网络诊断；带 %XX 时多一个解码动作', () => {
  const plain = detectClipboard('https://example.com:8443/api/v1?a=1')
  assert.ok(plain)
  assert.equal(plain.kind, 'url')
  assert.equal(plain.actions[0]!.toolId, 'network')
  assert.equal(plain.actions[0]!.params?.target, 'https://example.com:8443/api/v1?a=1')
  assert.equal(plain.actions.length, 1)
  assert.equal(plain.shortTitle, '链接 · example.com')

  const encoded = detectClipboard('https://example.com/search?q=%E5%BA%97%E9%93%BA')
  assert.ok(encoded)
  assert.equal(encoded.actions.length, 2)
  assert.equal(encoded.actions[1]!.toolId, 'text')
  assert.equal(encoded.actions[1]!.params?.tool, 'url-decode')
})

test('识别 host:port：localhost、IPv4、域名', () => {
  for (const text of ['localhost:3000', '127.0.0.1:8080', 'api.example.com:8443']) {
    const hint = detectClipboard(text)
    assert.ok(hint, text)
    assert.equal(hint.kind, 'target')
    assert.equal(hint.actions[0]!.toolId, 'network')
    assert.equal(hint.actions[0]!.params?.target, text)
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

test('识别 Windows 文件路径：打开所在位置，盘符路径可复制 WSL 路径', () => {
  const file = String.raw`C:/Users/me/proj/src/app.ts`
  const hint = detectClipboard(file)
  assert.ok(hint)
  assert.equal(hint.kind, 'path')
  assert.equal(hint.shortTitle, '文件路径 · 可打开位置')
  assert.equal(hint.actions.length, 2)
  assert.deepEqual(hint.actions[0]!.direct, { kind: 'reveal', path: file })
  assert.deepEqual(hint.actions[1]!.direct, {
    kind: 'copy',
    text: '/mnt/c/Users/me/proj/src/app.ts'
  })
  assert.equal(hint.actions[0]!.toolId, undefined)

  // UNC 路径只给「打开所在位置」，没有 WSL 形式
  const unc = String.raw`\\server\share\dir\a.txt`
  const uncHint = detectClipboard(unc)
  assert.ok(uncHint)
  assert.equal(uncHint.kind, 'path')
  assert.equal(uncHint.actions.length, 1)

  // 相对路径、非法字符、相对盘符冒号、过长都不算
  for (const text of [
    'src/index.ts',
    './README.md',
    String.raw`C:/bad*file`,
    String.raw`C:/app:1`,
    'C://' + 'a'.repeat(320)
  ]) {
    assert.equal(detectClipboard(text), null, text)
  }
})

test('识别时间戳：2000–2100 之间的 10 / 13 位数字', () => {
  for (const text of ['1735689600', '1735689600000']) {
    const hint = detectClipboard(text)
    assert.ok(hint, text)
    assert.equal(hint.kind, 'timestamp')
    assert.equal(hint.shortTitle, '时间戳 · 可转日期')
    assert.equal(hint.actions[0]!.toolId, 'text')
    assert.equal(hint.actions[0]!.params?.tool, 'timestamp')
    assert.equal(hint.actions[0]!.params?.text, text)
  }
  for (const text of ['173568960', '17356896000', '9999999999', '42']) {
    assert.equal(detectClipboard(text), null, text)
  }
})

test('识别颜色值：HEX 与 rgb/rgba', () => {
  for (const text of ['#22d3ee', '#abc', 'rgb(34, 211, 238)', 'rgba(34, 211, 238, 0.5)']) {
    const hint = detectClipboard(text)
    assert.ok(hint, text)
    assert.equal(hint.kind, 'color')
    assert.equal(hint.actions[0]!.toolId, 'text')
    assert.equal(hint.actions[0]!.params?.tool, 'color-convert')
    assert.equal(hint.actions[0]!.params?.text, text)
  }
  for (const text of ['#12', '#12345', '#zzzzzz', 'rgb(300, 0, 0)', 'rgb(1, 2)']) {
    assert.equal(detectClipboard(text), null, text)
  }
})

test('识别 Base64：能解出可读文本才提示，普通单词不误判', () => {
  const cn = detectClipboard('5bqX6ZO6')
  assert.ok(cn)
  assert.equal(cn.kind, 'base64')
  assert.equal(cn.preview, '店铺')
  assert.equal(cn.actions[0]!.toolId, 'text')
  assert.equal(cn.actions[0]!.params?.tool, 'base64-decode')
  assert.equal(cn.actions[0]!.params?.text, '5bqX6ZO6')

  const en = detectClipboard('SGVsbG8gd29ybGQ=')
  assert.ok(en)
  assert.equal(en.kind, 'base64')
  assert.equal(en.preview, 'Hello world')

  for (const text of ['settings', 'aaaaaaaa', '12345678', 'aGVsbG8']) {
    assert.equal(detectClipboard(text), null, text)
  }
})
