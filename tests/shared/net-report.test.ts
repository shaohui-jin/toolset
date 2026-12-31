import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { NetDiagnosis } from '../../src/shared/contract.ts'
import { buildCurlCommand, formatDiagnosisSummary } from '../../src/shared/net-report.ts'

function sample(overrides: Partial<NetDiagnosis> = {}): NetDiagnosis {
  return {
    host: 'example.com',
    port: 443,
    addresses: [{ address: '93.184.216.34', family: 'IPv4' }],
    dnsError: null,
    cname: [],
    tcp: { ok: true, ms: 42, error: null },
    tls: {
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      cert: {
        subject: 'CN=example.com',
        issuer: 'CN=Example CA',
        validFrom: '2026-01-01T00:00:00.000Z',
        validTo: '2026-12-31T00:00:00.000Z',
        daysLeft: 20,
        status: 'soon',
        serial: '01',
        san: ['example.com']
      },
      chain: []
    },
    tlsError: null,
    http: {
      url: 'https://example.com/',
      finalUrl: 'https://www.example.com/',
      status: 200,
      statusText: 'OK',
      ok: true,
      ms: 88,
      redirects: [
        { url: 'https://example.com/', status: 301, location: 'https://www.example.com/' }
      ],
      headers: [{ name: 'content-type', value: 'text/html' }],
      error: null
    },
    localContext: null,
    checkedAt: 1_700_000_000_000,
    ...overrides
  }
}

test('buildCurlCommand：有 HTTP 探测时用探测地址，没有时按端口推断协议', () => {
  assert.equal(buildCurlCommand(sample()), 'curl -v "https://example.com/"')

  const noHttp = sample({ http: null, tls: null, tlsError: null, port: 8080 })
  assert.equal(buildCurlCommand(noHttp), 'curl -v "http://example.com:8080/"')

  const local = sample({ http: null, tls: null, tlsError: null, host: 'localhost', port: 3000 })
  assert.equal(buildCurlCommand(local), 'curl -v "http://localhost:3000/"')

  const ipv6 = sample({ http: { ...sample().http!, url: 'https://[::1]:8443/a' } })
  assert.equal(buildCurlCommand(ipv6), 'curl -v "https://[::1]:8443/a"')
})

test('formatDiagnosisSummary：汇总 DNS / TCP / TLS / HTTP 关键事实', () => {
  const text = formatDiagnosisSummary(sample())
  assert.match(text, /网络诊断 example\.com:443/)
  assert.match(text, /DNS：IPv4 93\.184\.216\.34/)
  assert.match(text, /TCP：可达，42 ms/)
  assert.match(text, /TLS：TLSv1\.3/)
  assert.match(text, /证书：CN=example\.com · 颁发者 CN=Example CA/)
  assert.match(text, /20 天后到期/)
  assert.match(text, /HTTP：200 OK · 88 ms/)
  assert.match(text, /重定向：301 https:\/\/example\.com\/ → https:\/\/www\.example\.com\//)
  assert.match(text, /content-type: text\/html/)

  const failed = formatDiagnosisSummary(
    sample({
      addresses: [],
      dnsError: 'ENOTFOUND',
      tcp: { ok: false, ms: null, error: '连接被拒绝' },
      tls: null,
      tlsError: null,
      http: null
    })
  )
  assert.match(failed, /DNS：失败（ENOTFOUND）/)
  assert.match(failed, /TCP：不可达（连接被拒绝）/)
  assert.match(failed, /TLS：端口不通，未检测/)
  assert.match(failed, /HTTP：未探测/)
})
