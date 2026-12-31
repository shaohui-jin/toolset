/**
 * 网络诊断本机上下文的测试：hosts 行匹配与系统代理忽略列表。
 *
 * 这两处都是「照 Windows 自己的语法来」：hosts 一行可以带多个别名、
 * 注释用 # 开头；ProxyOverride 分号分隔、支持 * 通配与 <local> / <loopback>。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLocalContext,
  findHostsHits,
  matchesProxyBypass
} from '../../src/shared/net-context.ts'

test('findHostsHits：精确命中主机名，注释与空行跳过', () => {
  const lines = [
    '# 公司内网',
    '',
    '127.0.0.1 example.com',
    '10.0.0.5 intranet.local alias.local # 内网别名',
    '10.0.0.6 notexample.com'
  ]
  assert.deepEqual(findHostsHits('example.com', lines), ['127.0.0.1 example.com'])
  assert.deepEqual(findHostsHits('EXAMPLE.COM', lines), ['127.0.0.1 example.com'])
  assert.deepEqual(findHostsHits('alias.local', lines), ['10.0.0.5 intranet.local alias.local'])
  assert.deepEqual(findHostsHits('missing.com', lines), [])
})

test('findHostsHits：不会把子串当成命中', () => {
  const lines = ['10.0.0.6 notexample.com', '10.0.0.7 example.com.cn']
  assert.deepEqual(findHostsHits('example.com', lines), [])
})

test('findHostsHits：IPv6 与末尾的点', () => {
  const lines = ['::1 localhost', '127.0.0.1 localhost']
  assert.equal(findHostsHits('localhost', lines).length, 2)
  assert.equal(findHostsHits('localhost.', lines).length, 2)
  assert.equal(findHostsHits('[::1]', ['::1 myhost']).length, 0)
  assert.equal(findHostsHits('::1', ['::1 myhost']).length, 0)
})

test('matchesProxyBypass：精确主机与 * 通配', () => {
  assert.equal(matchesProxyBypass('example.com', 443, 'example.com'), true)
  assert.equal(matchesProxyBypass('api.example.com', 443, '*.example.com'), true)
  assert.equal(matchesProxyBypass('example.com', 443, '*.example.com'), false)
  assert.equal(matchesProxyBypass('10.1.2.3', 80, '10.*'), true)
  assert.equal(matchesProxyBypass('192.168.1.9', 80, '192.168.*'), true)
  assert.equal(matchesProxyBypass('172.16.0.1', 80, '192.168.*'), false)
})

test('matchesProxyBypass：<local> 只匹配不带点的主机名', () => {
  assert.equal(matchesProxyBypass('myhost', 80, '<local>'), true)
  assert.equal(matchesProxyBypass('myhost.local', 80, '<local>'), false)
  assert.equal(matchesProxyBypass('localhost', 80, '<local>'), true)
})

test('matchesProxyBypass：<loopback> 匹配回环', () => {
  assert.equal(matchesProxyBypass('localhost', 80, '<loopback>'), true)
  assert.equal(matchesProxyBypass('127.0.0.1', 80, '<loopback>'), true)
  assert.equal(matchesProxyBypass('::1', 80, '<loopback>'), true)
  assert.equal(matchesProxyBypass('example.com', 80, '<loopback>'), false)
})

test('matchesProxyBypass：host:port 只在该端口生效', () => {
  assert.equal(matchesProxyBypass('example.com', 8080, 'example.com:8080'), true)
  assert.equal(matchesProxyBypass('example.com', 443, 'example.com:8080'), false)
})

test('matchesProxyBypass：逗号分隔也认，空值不命中', () => {
  assert.equal(matchesProxyBypass('example.com', 443, 'localhost; example.com , 10.*'), true)
  assert.equal(matchesProxyBypass('example.com', 443, ''), false)
  assert.equal(matchesProxyBypass('example.com', 443, ';'), false)
})

test('buildLocalContext：系统代理没开时 bypassed 仍按忽略列表算，读不到代理按未启用', () => {
  const off = buildLocalContext({
    host: 'example.com',
    port: 443,
    hostsLines: ['127.0.0.1 example.com'],
    systemProxy: { enable: false, server: '', override: '' }
  })
  assert.equal(off.hostsHits.length, 1)
  assert.equal(off.systemProxy.enable, false)
  assert.equal(off.bypassed, false)

  const none = buildLocalContext({
    host: 'example.com',
    port: 443,
    hostsLines: [],
    systemProxy: null
  })
  assert.deepEqual(none.systemProxy, { enable: false, server: '', override: '' })
  assert.deepEqual(none.hostsHits, [])
})
