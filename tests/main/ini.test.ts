/**
 * ini / npmrc / gitconfig 改写的边界测试。
 *
 * 重点在「只动该动的那一行」：这些文件是用户自己的配置，
 * 改坏一个 scope 源或一条 include，比不实现这个功能还糟。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readGitProxy, readIniKey, writeGitKey, writeIniKey } from '../../src/main/ini.ts'

test('读一个存在的键', () => {
  assert.equal(
    readIniKey('registry=https://a\nproxy=http://127.0.0.1:7890\n', 'proxy'),
    'http://127.0.0.1:7890'
  )
})

test('键不存在时返回 null，不猜默认值', () => {
  assert.equal(readIniKey('registry=https://a\n', 'proxy'), null)
})

test('改写只动目标行，其余逐字保留', () => {
  const input = 'registry=https://a\n@scope:registry=https://b\nproxy=http://old:1\n'
  const next = writeIniKey(input, 'proxy', 'http://new:2')

  assert.equal(next, 'registry=https://a\n@scope:registry=https://b\nproxy=http://new:2\n')
})

test('没有这个键时追加到末尾', () => {
  const next = writeIniKey('registry=https://a\n', 'proxy', 'http://127.0.0.1:7890')
  assert.equal(next, 'registry=https://a\nproxy=http://127.0.0.1:7890\n')
})

test('值为空串时删掉这一行', () => {
  const next = writeIniKey('registry=https://a\nproxy=http://x:1\n', 'proxy', '')
  assert.equal(next, 'registry=https://a\n')
})

test('幂等：写两次不会多长空行', () => {
  const once = writeIniKey('registry=https://a\n', 'proxy', 'http://x:1')
  const twice = writeIniKey(once, 'proxy', 'http://x:1')
  assert.equal(twice, once)
  // 末尾只有一个换行
  assert.equal(twice.endsWith('\n\n'), false)
})

test('CRLF 文件保持 CRLF', () => {
  const next = writeIniKey('registry=https://a\r\nproxy=http://old:1\r\n', 'proxy', 'http://new:2')
  assert.equal(next, 'registry=https://a\r\nproxy=http://new:2\r\n')
})

test('键名里的点要转义，不会误匹配', () => {
  // `http.proxy` 里的点如果不转义，`httpXproxy` 也会被当成同一个键
  const input = 'httpXproxy=keep\nhttp.proxy=old\n'
  const next = writeIniKey(input, 'http.proxy', 'new')
  assert.match(next, /httpXproxy=keep/)
  assert.match(next, /http\.proxy=new/)
})

test('读 gitconfig 里 [http] 段的 proxy', () => {
  const input = ['[user]', '\tname = ada', '[http]', '\tproxy = http://127.0.0.1:7890', ''].join(
    '\n'
  )
  assert.equal(readGitProxy(input, 'http', 'proxy'), 'http://127.0.0.1:7890')
})

test('读不到时返回 null', () => {
  assert.equal(readGitProxy('[user]\n\tname = ada\n', 'http', 'proxy'), null)
})

test('写 gitconfig 只动 [http] 段里的那一行', () => {
  const input = [
    '[user]',
    '\tname = ada',
    '[http]',
    '\tproxy = http://old:1',
    '\tsslVerify = false',
    ''
  ].join('\n')
  const next = writeGitKey(input, 'http', 'proxy', 'http://new:2')

  assert.match(next, /\[user\]\n\tname = ada/)
  assert.match(next, /\[http\]\n\tproxy = http:\/\/new:2\n\tsslVerify = false/)
})

test('段落不存在时新建', () => {
  const next = writeGitKey('[user]\n\tname = ada\n', 'http', 'proxy', 'http://x:1')
  assert.equal(next, '[user]\n\tname = ada\n[http]\n\tproxy = http://x:1\n')
})

test('值为空时删掉键，段落空了连段头一起删', () => {
  const input = ['[user]', '\tname = ada', '[http]', '\tproxy = http://old:1', ''].join('\n')
  const next = writeGitKey(input, 'http', 'proxy', '')
  assert.equal(next, '[user]\n\tname = ada\n')
})

test('段落里还有其他键时只删目标键', () => {
  const input = ['[http]', '\tproxy = http://old:1', '\tsslVerify = false', ''].join('\n')
  const next = writeGitKey(input, 'http', 'proxy', '')
  assert.equal(next, '[http]\n\tsslVerify = false\n')
})

test('gitconfig 写入幂等', () => {
  const once = writeGitKey('[user]\n\tname = ada\n', 'http', 'proxy', 'http://x:1')
  const twice = writeGitKey(once, 'http', 'proxy', 'http://x:1')
  assert.equal(twice, once)
})

test('多个段落时只改第一个匹配的段', () => {
  const input = ['[http]', '\tproxy = a', '[http]', '\tproxy = b', ''].join('\n')
  const next = writeGitKey(input, 'http', 'proxy', 'c')
  assert.equal(next, '[http]\n\tproxy = c\n[http]\n\tproxy = b\n')
})

test('清空 git 代理时 http 与 https 两段都要清掉', () => {
  // proxy.ts 写入时连调两次 writeGitKey（先 http 段再 https 段）。
  // 原来只在值非空时才写 https 段，于是「清空了代理，拉私有库还在走旧代理」。
  const input = [
    '[user]',
    '\tname = ada',
    '[http]',
    '\tproxy = http://old:1',
    '[https]',
    '\tproxy = http://old:2',
    ''
  ].join('\n')

  const cleared = writeGitKey(writeGitKey(input, 'http', 'proxy', ''), 'https', 'proxy', '')
  assert.equal(cleared, '[user]\n\tname = ada\n')
  assert.equal(readGitProxy(cleared, 'http', 'proxy'), null)
  assert.equal(readGitProxy(cleared, 'https', 'proxy'), null)
})
