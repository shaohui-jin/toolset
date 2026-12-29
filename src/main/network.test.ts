import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildChain,
  certFromPeer,
  daysUntil,
  describeName,
  friendlyNetError,
  parseSan,
  parseTarget,
  type PeerCertNode
} from './network.ts'

test('解析目标：只写域名默认 443，写端口按端口来', () => {
  assert.deepEqual(parseTarget('example.com'), { host: 'example.com', port: 443 })
  assert.deepEqual(parseTarget('  Example.COM:8443 '), { host: 'example.com', port: 8443 })
  assert.deepEqual(parseTarget('localhost:3000'), { host: 'localhost', port: 3000 })
  assert.deepEqual(parseTarget('127.0.0.1:5432'), { host: '127.0.0.1', port: 5432 })
})

test('解析目标：URL 按协议取默认端口并去掉路径', () => {
  assert.deepEqual(parseTarget('https://example.com/a/b?x=1'), { host: 'example.com', port: 443 })
  assert.deepEqual(parseTarget('http://example.com/a'), { host: 'example.com', port: 80 })
  assert.deepEqual(parseTarget('https://example.com:9443/'), { host: 'example.com', port: 9443 })
  assert.deepEqual(parseTarget('https://user:pass@example.com/x'), {
    host: 'example.com',
    port: 443
  })
})

test('解析目标：IPv6 字面量', () => {
  assert.deepEqual(parseTarget('[::1]:8080'), { host: '::1', port: 8080 })
  assert.deepEqual(parseTarget('::1'), { host: '::1', port: 443 })
  assert.deepEqual(parseTarget('[2001:db8::1]'), { host: '2001:db8::1', port: 443 })
})

test('解析目标：中文域名转 punycode', () => {
  const { host } = parseTarget('中文.cn')
  assert.match(host, /^xn--[a-z0-9-]+\.cn$/)
})

test('解析目标：非法输入给出明确原因', () => {
  assert.throws(() => parseTarget(''), /请输入域名/)
  assert.throws(() => parseTarget('   '), /请输入域名/)
  assert.throws(() => parseTarget('http://'), /请输入域名/)
  assert.throws(() => parseTarget('ftp://example.com'), /只支持/)
  assert.throws(() => parseTarget('example.com:99999'), /端口无效/)
  assert.throws(() => parseTarget('example.com:abc'), /端口无效/)
  assert.throws(() => parseTarget('example.com:'), /端口无效/)
  assert.throws(() => parseTarget('bad host'), /主机名无效/)
  assert.throws(() => parseTarget('[::1'), /缺少右括号/)
  assert.throws(() => parseTarget('[not-ipv6]:443'), /IPv6 地址无效/)
})

test('证书名称：CN 放最前，缺省用备用名', () => {
  assert.equal(describeName({ O: 'Acme', CN: 'example.com' }, '—'), 'CN=example.com, O=Acme')
  assert.equal(describeName({ CN: 'only' }, '—'), 'CN=only')
  assert.equal(describeName(undefined, '未知'), '未知')
  assert.equal(describeName({}, '未知'), '未知')
  assert.equal(describeName('CN=raw', '未知'), 'CN=raw')
})

test('解析 SAN 列表', () => {
  assert.deepEqual(parseSan('DNS:a.com, DNS:*.a.com, IP Address:1.2.3.4'), [
    'a.com',
    '*.a.com',
    '1.2.3.4'
  ])
  assert.deepEqual(parseSan(undefined), [])
  assert.deepEqual(parseSan(''), [])
})

test('证书到期状态：正常 / 30 天内 / 已过期', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  const future = (days: number): string => new Date(now + days * 86400000).toISOString()
  assert.equal(daysUntil(future(100), now), 100)
  assert.equal(daysUntil(undefined, now), 0)

  const ok = certFromPeer(
    {
      subject: { CN: 'a.com' },
      valid_to: future(100),
      serialNumber: '01',
      subjectaltname: 'DNS:a.com'
    },
    now
  )
  assert.equal(ok.status, 'ok')
  assert.equal(ok.daysLeft, 100)
  assert.deepEqual(ok.san, ['a.com'])

  const soon = certFromPeer({ subject: { CN: 'a.com' }, valid_to: future(10) }, now)
  assert.equal(soon.status, 'soon')

  const expired = certFromPeer({ subject: { CN: 'a.com' }, valid_to: future(-2) }, now)
  assert.equal(expired.status, 'expired')
  assert.equal(expired.daysLeft, -2)
})

test('证书链：从签发者往上走，遇到自签或成环就停', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  const validTo = new Date(now + 200 * 86400000).toISOString()
  const root: PeerCertNode = {
    subject: { CN: 'Root CA' },
    issuer: { CN: 'Root CA' },
    valid_to: validTo,
    serialNumber: 'AA'
  }
  root.issuerCertificate = root
  const intermediate: PeerCertNode = {
    subject: { CN: 'Intermediate CA' },
    issuer: { CN: 'Root CA' },
    valid_to: validTo,
    serialNumber: 'BB',
    issuerCertificate: root
  }
  const leaf: PeerCertNode = {
    subject: { CN: 'example.com' },
    issuer: { CN: 'Intermediate CA' },
    valid_to: validTo,
    serialNumber: 'CC',
    issuerCertificate: intermediate
  }
  const chain = buildChain(leaf, now)
  assert.deepEqual(
    chain.map((cert) => cert.subject),
    ['CN=Intermediate CA', 'CN=Root CA']
  )

  // 自签证书：签发者就是自己，链为空
  const selfSigned: PeerCertNode = {
    subject: { CN: 'self' },
    issuer: { CN: 'self' },
    valid_to: validTo,
    serialNumber: 'DD'
  }
  selfSigned.issuerCertificate = selfSigned
  assert.deepEqual(buildChain(selfSigned, now), [])
})

test('网络错误翻译成人话', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
  assert.match(friendlyNetError(refused), /拒绝/)
  const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
  assert.match(friendlyNetError(notFound), /解析失败/)
  const other = Object.assign(new Error('boom'), { code: 'EACCES' })
  assert.equal(friendlyNetError(other), 'EACCES：boom')
})
