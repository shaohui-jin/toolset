import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertCertStore, decorateCert, uniqueByThumbprint } from '../../src/main/certs.ts'
import { certDisplayName, certMatches } from '../../src/main/certs-parse.ts'

test('证书存储只接受白名单', () => {
  assert.equal(assertCertStore('CurrentUser\\My'), 'CurrentUser\\My')
  assert.throws(() => assertCertStore('CurrentUser\\My; calc'), /证书存储无效/)
})

test('三十天内到期标成即将过期', () => {
  const now = Date.parse('2026-12-24T00:00:00Z')
  const item = decorateCert(
    {
      store: 'CurrentUser\\My',
      thumbprint: 'ABC',
      subject: 'CN=localhost',
      issuer: 'CN=Dev',
      friendlyName: '',
      notBefore: '2026-01-01T00:00:00Z',
      notAfter: '2027-01-10T00:00:00Z',
      hasPrivateKey: false
    },
    now
  )
  assert.equal(item.status, 'soon')
})

test('展示名优先友好名，否则取 CN', () => {
  assert.equal(certDisplayName({ friendlyName: '开发证书', subject: 'CN=localhost' }), '开发证书')
  assert.equal(certDisplayName({ friendlyName: '', subject: 'CN=localhost, O=Dev' }), 'localhost')
})

test('同一指纹只保留一条，避免点一行高亮两行', () => {
  const base = decorateCert(
    {
      store: 'CurrentUser\\Root',
      thumbprint: 'f2de1bbf4a8f84d365fa37319574447bf70caa6a',
      subject: 'CN=sogal-PDC-CA',
      issuer: 'CN=sogal-PDC-CA',
      friendlyName: '',
      notBefore: '2017-01-01T00:00:00Z',
      notAfter: '2019-01-01T00:00:00Z',
      hasPrivateKey: false
    },
    Date.parse('2026-12-24T00:00:00Z')
  )
  const other = { ...base, thumbprint: 'AABB', subject: 'CN=other' }
  const unique = uniqueByThumbprint([
    base,
    { ...base, thumbprint: base.thumbprint.toUpperCase() },
    other
  ])
  assert.deepEqual(
    unique.map((item) => item.subject),
    ['CN=sogal-PDC-CA', 'CN=other']
  )
})

test('过滤能命中指纹', () => {
  assert.equal(
    certMatches(
      {
        store: 'CurrentUser\\My',
        thumbprint: 'AABBCC',
        subject: 'CN=localhost',
        issuer: 'CN=Dev',
        friendlyName: '',
        notBefore: '',
        notAfter: '',
        hasPrivateKey: false,
        daysLeft: 10,
        status: 'soon'
      },
      'aabb'
    ),
    true
  )
})
