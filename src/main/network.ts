import { promises as dns } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { domainToASCII } from 'node:url'
import type {
  NetAddress,
  NetDiagnosis,
  NetHttpHeader,
  NetHttpInfo,
  NetHttpRedirect,
  NetTlsCert,
  NetTlsInfo
} from '../shared/contract'

/**
 * 网络诊断：DNS 解析、TCP 连通耗时、远端 TLS 证书。
 *
 * 全部用 Node 自带模块，不引第三方依赖。探测类函数带超时，
 * 目标是连不上时尽快给出原因，而不是让页面一直转圈。
 */

const DEFAULT_PORT = 443
const TCP_TIMEOUT_MS = 5000
const TLS_TIMEOUT_MS = 6000
const HTTP_TIMEOUT_MS = 6000
const HTTP_MAX_REDIRECTS = 5
const HTTP_HEADER_LIMIT = 24

/** 常见 HTTP 端口：没写协议时按这些端口才顺手补一次 HTTP 探测。 */
const HTTP_PORTS = new Set([
  80, 443, 3000, 3001, 4200, 5000, 5173, 8000, 8001, 8080, 8081, 8088, 8443, 8888, 9000
])

/** 主机名标签：允许字母、数字、连字符与下划线（内网主机名里常见）。 */
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/i

export interface NetTarget {
  host: string
  port: number
}

/**
 * 解析用户输入的目标。
 *
 * 支持：`example.com`、`example.com:8443`、`https://example.com/path`、
 * `[::1]:443`、纯 IPv4 / IPv6。不写端口时 https 默认 443，其余默认 443。
 */
export function parseTarget(input: unknown): NetTarget {
  if (typeof input !== 'string') throw new Error('请输入域名或 host:port')
  let raw = input.trim()
  if (!raw) throw new Error('请输入域名或 host:port')

  let defaultPort = DEFAULT_PORT
  const scheme = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i)
  if (scheme) {
    const name = scheme[1]!.toLowerCase()
    if (name === 'http') defaultPort = 80
    else if (name === 'https') defaultPort = 443
    else throw new Error('只支持域名、host:port 或 http(s) 地址')
    raw = raw.slice(scheme[0].length)
  }

  // 去掉路径、查询串与 user:pass@ 前缀，只留 host[:port]
  raw = raw.split(/[/?#]/)[0] ?? ''
  const at = raw.lastIndexOf('@')
  if (at >= 0) raw = raw.slice(at + 1)
  if (!raw) throw new Error('请输入域名或 host:port')

  let host = raw
  let portText: string | null = null

  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end < 0) throw new Error('IPv6 地址缺少右括号')
    host = raw.slice(1, end)
    const rest = raw.slice(end + 1)
    if (rest.startsWith(':')) portText = rest.slice(1)
    else if (rest) throw new Error('地址格式不对')
    if (!net.isIPv6(host)) throw new Error('IPv6 地址无效')
  } else {
    const colons = (raw.match(/:/g) ?? []).length
    if (colons > 1) {
      if (!net.isIPv6(raw)) throw new Error('地址格式不对')
      host = raw
    } else if (colons === 1) {
      const [left, right] = raw.split(':')
      host = left ?? ''
      portText = right ?? ''
    }
    if (!net.isIP(host)) {
      const ascii = domainToASCII(host).toLowerCase()
      if (!ascii || !HOSTNAME.test(ascii)) throw new Error('主机名无效')
      host = ascii
    }
  }

  let port = defaultPort
  if (portText !== null) {
    if (!/^\d{1,5}$/.test(portText)) throw new Error('端口无效，应为 1–65535')
    port = Number(portText)
    if (port < 1 || port > 65535) throw new Error('端口无效，应为 1–65535')
  }
  return { host, port }
}

/** 把证书里的 subject / issuer 对象转成 `CN=xxx, O=yyy` 形式，CN 放最前。 */
export function describeName(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value || fallback
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      (pair): pair is [string, string] => typeof pair[1] === 'string'
    )
    if (entries.length === 0) return fallback
    entries.sort(([a], [b]) => (a === 'CN' ? -1 : b === 'CN' ? 1 : 0))
    return entries.map(([key, text]) => `${key}=${text}`).join(', ')
  }
  return fallback
}

/** 解析 subjectaltname 字符串：`DNS:a.com, DNS:*.a.com, IP Address:1.2.3.4`。 */
export function parseSan(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  return raw
    .split(/,\s*/)
    .map((part) => part.replace(/^(DNS|IP Address|IP|email|URI):/i, '').trim())
    .filter(Boolean)
}

export function daysUntil(dateText: string | undefined, now = Date.now()): number {
  const end = dateText ? Date.parse(dateText) : Number.NaN
  if (!Number.isFinite(end)) return 0
  return Math.ceil((end - now) / 86400000)
}

function certStatus(daysLeft: number): NetTlsCert['status'] {
  if (daysLeft < 0) return 'expired'
  return daysLeft <= 30 ? 'soon' : 'ok'
}

/** 证书对象里我们关心的字段。单独定成接口，单测不用构造真的 TLS 连接。 */
export interface PeerCertLike {
  subject?: unknown
  issuer?: unknown
  valid_from?: string
  valid_to?: string
  serialNumber?: string
  subjectaltname?: string
}

function isoOf(text: string | undefined): string {
  if (!text) return ''
  const time = Date.parse(text)
  return Number.isFinite(time) ? new Date(time).toISOString() : ''
}

export function certFromPeer(peer: PeerCertLike, now = Date.now()): NetTlsCert {
  const daysLeft = daysUntil(peer.valid_to, now)
  return {
    subject: describeName(peer.subject, '（未知主题）'),
    issuer: describeName(peer.issuer, '（未知颁发者）'),
    validFrom: isoOf(peer.valid_from),
    validTo: isoOf(peer.valid_to),
    daysLeft,
    status: certStatus(daysLeft),
    serial: peer.serialNumber ?? '',
    san: parseSan(peer.subjectaltname)
  }
}

export interface PeerCertNode extends PeerCertLike {
  issuerCertificate?: PeerCertNode
}

/** 证书链：从叶子证书的签发者往上走，遇到自签或成环就停。 */
export function buildChain(leaf: PeerCertNode, now = Date.now()): NetTlsCert[] {
  const chain: NetTlsCert[] = []
  const seen = new Set<string>()
  let current = leaf.issuerCertificate
  while (current && current !== leaf) {
    const serial = current.serialNumber ?? ''
    if (serial && seen.has(serial)) break
    if (serial) seen.add(serial)
    chain.push(certFromPeer(current, now))
    const next = current.issuerCertificate
    if (!next || next === current) break
    current = next
  }
  return chain.slice(0, 5)
}

/**
 * 明确写了 `http://` 的目标跳过 TLS 握手。
 *
 * 只看协议前缀，不看端口：`http://example.com:8443` 也是明文，握手只会得到
 * 「协议不对」的假故障。`https://` 与裸 host:port 照常握手。
 */
export function shouldSkipTls(input: unknown): boolean {
  return typeof input === 'string' && /^http:\/\//i.test(input.trim())
}

/**
 * 决定这次诊断要不要做 HTTP 探测，以及探测哪个 URL。
 *
 * 写了 http(s):// 的按原地址（去掉账号密码）；否则只在常见 HTTP 端口上补一次，
 * 避免对 22、3306 这种端口发 HTTP 请求制造噪音。
 */
export function resolveHttpProbe(input: unknown, target: NetTarget): string | null {
  if (typeof input === 'string' && /^https?:\/\//i.test(input.trim())) {
    try {
      const url = new URL(input.trim())
      if (!url.hostname) return null
      url.username = ''
      url.password = ''
      return url.toString()
    } catch {
      return null
    }
  }
  if (!HTTP_PORTS.has(target.port)) return null
  const scheme = target.port === 443 || target.port === 8443 ? 'https' : 'http'
  const host = net.isIPv6(target.host) ? `[${target.host}]` : target.host
  return `${scheme}://${host}:${target.port}/`
}

function pickHttpHeaders(raw: http.IncomingHttpHeaders): NetHttpHeader[] {
  const out: NetHttpHeader[] = []
  for (const [name, value] of Object.entries(raw)) {
    if (!value || name.toLowerCase() === 'set-cookie') continue
    out.push({
      name,
      value: Array.isArray(value) ? value.join(', ') : String(value)
    })
    if (out.length >= HTTP_HEADER_LIMIT) break
  }
  return out
}

interface HttpHop {
  status: number
  statusText: string
  headers: http.IncomingHttpHeaders
}

function requestHttpHop(url: string, timeoutMs: number): Promise<HttpHop> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const isTls = parsed.protocol === 'https:'
    const options: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isTls ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: { Accept: '*/*', 'User-Agent': 'toolset-netdiag', Connection: 'close' },
      rejectUnauthorized: false,
      timeout: timeoutMs
    }
    const onResponse = (response: http.IncomingMessage): void => {
      // 只看状态与响应头，不下载响应体。
      response.on('error', () => {
        /* 主动断开时的错误忽略 */
      })
      response.resume()
      resolve({
        status: response.statusCode ?? 0,
        statusText: response.statusMessage ?? '',
        headers: response.headers
      })
      response.destroy()
    }
    const req = isTls ? https.request(options, onResponse) : http.request(options, onResponse)
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP 请求超时（${Math.round(timeoutMs / 1000)} 秒）`))
    })
    req.on('error', (error: NodeJS.ErrnoException) => reject(error))
    req.end()
  })
}

/** 发 GET 请求，手动跟随最多 5 次重定向；只读状态码与响应头。 */
export async function probeHttp(
  startUrl: string,
  timeoutMs = HTTP_TIMEOUT_MS
): Promise<NetHttpInfo> {
  const started = Date.now()
  const redirects: NetHttpRedirect[] = []
  let current = startUrl
  let status: number | null = null
  let statusText = ''
  let headers: NetHttpHeader[] = []
  let error: string | null = null

  for (let hop = 0; hop <= HTTP_MAX_REDIRECTS; hop++) {
    try {
      const response = await requestHttpHop(current, timeoutMs)
      status = response.status
      statusText = response.statusText
      headers = pickHttpHeaders(response.headers)
      const locationRaw = response.headers.location
      const location = Array.isArray(locationRaw) ? locationRaw[0] : locationRaw
      if (status >= 300 && status < 400 && location) {
        if (hop === HTTP_MAX_REDIRECTS) {
          error = `重定向超过 ${HTTP_MAX_REDIRECTS} 次`
          break
        }
        let next: string
        try {
          next = new URL(location, current).toString()
        } catch {
          error = `重定向地址无效：${location}`
          break
        }
        redirects.push({ url: current, status, location: next })
        current = next
        continue
      }
      break
    } catch (caught) {
      const err = caught as NodeJS.ErrnoException
      error =
        err && err.code
          ? friendlyNetError(err)
          : err instanceof Error
            ? err.message
            : 'HTTP 请求失败'
      break
    }
  }

  const ok = error === null && status !== null && status < 400
  return {
    url: startUrl,
    finalUrl: current,
    status,
    statusText,
    ok,
    ms: Math.max(0, Date.now() - started),
    redirects,
    headers,
    error
  }
}

/** 把 Node 的网络错误码翻译成人话。 */
export function friendlyNetError(error: NodeJS.ErrnoException): string {
  switch (error.code) {
    case 'ECONNREFUSED':
      return '连接被拒绝，端口上没有服务在监听'
    case 'ENOTFOUND':
      return '域名解析失败，找不到这个主机'
    case 'ETIMEDOUT':
      return '连接超时'
    case 'EHOSTUNREACH':
      return '主机不可达'
    case 'ENETUNREACH':
      return '网络不可达'
    case 'ECONNRESET':
      return '连接被对端重置'
    case 'EAI_AGAIN':
      return 'DNS 暂时不可用，稍后再试'
    default:
      return error.code ? `${error.code}：${error.message}` : error.message
  }
}

export function probeTcp(
  host: string,
  port: number,
  timeoutMs = TCP_TIMEOUT_MS
): Promise<NetDiagnosis['tcp']> {
  return new Promise((resolve) => {
    const started = Date.now()
    let settled = false
    const socket = new net.Socket()
    const done = (value: NetDiagnosis['tcp']): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      done({ ok: true, ms: Math.max(0, Date.now() - started), error: null })
    })
    socket.once('timeout', () => {
      done({ ok: false, ms: null, error: `连接超时（${Math.round(timeoutMs / 1000)} 秒）` })
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      done({ ok: false, ms: null, error: friendlyNetError(error) })
    })
    socket.connect({ host, port })
  })
}

export function probeTls(
  host: string,
  port: number,
  timeoutMs = TLS_TIMEOUT_MS
): Promise<NetTlsInfo> {
  return new Promise((resolve, reject) => {
    let settled = false
    // 不校验证书链：目标是「把证书摆出来给人看」，自签和过期证书也要能读。
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: false,
      timeout: timeoutMs
    })
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    socket.once('secureConnect', () => {
      if (settled) return
      settled = true
      try {
        const cipher = socket.getCipher()
        const peer = socket.getPeerCertificate(true)
        const now = Date.now()
        const hasCert = Boolean(peer && Object.keys(peer).length > 0)
        const node = peer as unknown as PeerCertNode
        const info: NetTlsInfo = {
          protocol: socket.getProtocol(),
          cipher: cipher?.name ?? null,
          cert: hasCert ? certFromPeer(node, now) : null,
          chain: hasCert ? buildChain(node, now) : []
        }
        socket.end()
        resolve(info)
      } catch (error) {
        socket.destroy()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    socket.once('timeout', () => {
      fail(new Error(`TLS 握手超时（${Math.round(timeoutMs / 1000)} 秒）`))
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      fail(new Error(friendlyNetError(error)))
    })
  })
}

export async function diagnose(input: unknown): Promise<NetDiagnosis> {
  const { host, port } = parseTarget(input)
  const httpUrl = resolveHttpProbe(input, { host, port })

  let addresses: NetAddress[] = []
  let dnsError: string | null = null
  let cname: string[] = []
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) === 6 ? 'IPv6' : 'IPv4' }]
  } else {
    const [lookupResult, cnameResult] = await Promise.allSettled([
      dns.lookup(host, { all: true, verbatim: true }),
      dns.resolveCname(host)
    ])
    if (lookupResult.status === 'fulfilled') {
      addresses = lookupResult.value.map((entry) => ({
        address: entry.address,
        family: entry.family === 6 ? 'IPv6' : 'IPv4'
      }))
    } else {
      dnsError = friendlyNetError(lookupResult.reason as NodeJS.ErrnoException)
    }
    if (cnameResult.status === 'fulfilled') cname = cnameResult.value
  }

  const tcp = await probeTcp(host, port).catch((error: unknown): NetDiagnosis['tcp'] => ({
    ok: false,
    ms: null,
    error: error instanceof Error ? error.message : '连接失败'
  }))

  let tlsInfo: NetTlsInfo | null = null
  let tlsError: string | null = null
  let httpInfo: NetHttpInfo | null = null
  if (tcp.ok) {
    // 明确写了 http:// 的目标不做 TLS 握手，避免把「协议不对」当成证书故障。
    const skipTls = shouldSkipTls(input)
    const [tlsResult, httpResult] = await Promise.allSettled([
      skipTls ? Promise.resolve<NetTlsInfo | null>(null) : probeTls(host, port),
      httpUrl ? probeHttp(httpUrl) : Promise.resolve<NetHttpInfo | null>(null)
    ])
    if (tlsResult.status === 'fulfilled') tlsInfo = tlsResult.value
    else tlsError = tlsResult.reason instanceof Error ? tlsResult.reason.message : 'TLS 握手失败'
    if (httpResult.status === 'fulfilled') httpInfo = httpResult.value
  }

  return {
    host,
    port,
    addresses,
    dnsError,
    cname,
    tcp,
    tls: tlsInfo,
    tlsError,
    http: httpInfo,
    // 本机上下文要读 hosts 与注册表，由主进程在拿到结果后补上；这里只发网络探测。
    localContext: null,
    checkedAt: Date.now()
  }
}
