import type { TunnelProvider } from './contract'

/**
 * SSH 隧道的纯函数：解析公网地址、拼 ssh 参数、校验自定义目标、改写重定向。
 * 不引 Node API，渲染进程与主进程共用。
 */

export interface ParsedCustomTarget {
  user: string
  host: string
  port: number
}

const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/
const USER_PATTERN = /^[A-Za-z0-9._-]+$/
const URL_PATTERN = /https?:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d+)?(?:\/[^\s"'<>]*)?/gi

/** 解析自定义 SSH 目标：user@host 或 user@host:端口。参数走数组传递，不拼 shell。 */
export function parseCustomTarget(raw: string): ParsedCustomTarget {
  const text = raw.trim()
  if (!text) throw new Error('请填写自定义 SSH 目标，例如 user@example.com')
  if (text.startsWith('-') || /\s/.test(text)) {
    throw new Error('SSH 目标格式应为 user@host 或 user@host:端口')
  }
  const at = text.lastIndexOf('@')
  if (at <= 0) throw new Error('SSH 目标格式应为 user@host 或 user@host:端口')
  const user = text.slice(0, at)
  let rest = text.slice(at + 1)
  let port = 22
  const colon = rest.lastIndexOf(':')
  if (colon >= 0) {
    const portText = rest.slice(colon + 1)
    rest = rest.slice(0, colon)
    if (!/^\d{1,5}$/.test(portText)) throw new Error('SSH 端口无效，应为 1–65535')
    port = Number(portText)
    if (port < 1 || port > 65535) throw new Error('SSH 端口无效，应为 1–65535')
  }
  if (!USER_PATTERN.test(user)) throw new Error('SSH 用户名不合法')
  if (!HOST_PATTERN.test(rest)) throw new Error('SSH 主机名不合法')
  return { user, host: rest, port }
}

/** 校验并归一化自定义公网地址；空串表示没填，返回空串。 */
export function normalizeCustomUrl(raw: string): string {
  const text = raw.trim()
  if (!text) return ''
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error('公网地址格式不正确，例如 https://dev.example.com')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('公网地址只支持 http:// 或 https://')
  }
  return `${url.protocol}//${url.host}`
}

/**
 * 拼 ssh 参数。
 *
 * - localhost.run：22 端口，免注册，自动 HTTPS，随机 *.lhr.life
 * - Pinggy：443 端口，22 被公司网/代理拦时兜底，免费版 60 分钟有效期
 * - custom：自己的服务器，远端 80 转发到本机临时代理端口
 */
export function buildTunnelArgs(
  provider: TunnelProvider,
  proxyPort: number,
  custom?: ParsedCustomTarget,
  customRemotePort = 80
): string[] {
  // 不能加 -N：localhost.run 要运行远端 shell 才会打印分配到的公网域名。
  const base = [
    '-T',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'UserKnownHostsFile=NUL',
    '-o',
    'ServerAliveInterval=25',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ConnectTimeout=12',
    '-o',
    'ExitOnForwardFailure=yes'
  ]
  if (provider === 'pinggy') {
    return ['-p', '443', ...base, '-R', `0:127.0.0.1:${proxyPort}`, 'free.pinggy.io']
  }
  if (provider === 'custom') {
    if (!custom) throw new Error('缺少自定义 SSH 目标')
    if (!Number.isInteger(customRemotePort) || customRemotePort < 1 || customRemotePort > 65535) {
      throw new Error('远端端口无效，应为 1–65535')
    }
    return [
      '-p',
      String(custom.port),
      ...base,
      '-R',
      `${customRemotePort}:127.0.0.1:${proxyPort}`,
      `${custom.user}@${custom.host}`
    ]
  }
  return ['-p', '22', ...base, '-R', `80:127.0.0.1:${proxyPort}`, 'nokey@localhost.run']
}

function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase()
  } catch {
    return null
  }
}

function isPublicHost(host: string): boolean {
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return false
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false
  return true
}

/**
 * 从 ssh 的输出里找公网地址。
 *
 * 免注册服务强制升级成 https（隧道入口由服务端终止 TLS）；自定义目标保留输出里的
 * 协议，多个候选时优先 https。本机地址与 IP 不算公网地址。
 */
export function extractTunnelUrl(text: string, provider: TunnelProvider): string | null {
  const matches = text.match(URL_PATTERN) ?? []
  let fallback: string | null = null
  for (const raw of matches) {
    const host = hostOf(raw)
    if (!host) continue
    if (provider === 'localhost.run') {
      if (host.endsWith('.lhr.life') || host.endsWith('.lhr.rocks')) return `https://${host}`
      continue
    }
    if (provider === 'pinggy') {
      const known =
        host.endsWith('.pinggy-free.link') ||
        host.endsWith('.pinggy.link') ||
        host.endsWith('.pinggy.net')
      if (!known) continue
      // 新版会同时给出 *.free.pinggy.net 与 *.run.pinggy-free.link，优先后者
      if (host.endsWith('.pinggy-free.link')) return `https://${host}`
      if (!fallback) fallback = `https://${host}`
      continue
    }
    if (!isPublicHost(host)) continue
    const url = raw.replace(/\/+$/, '')
    if (url.startsWith('https://')) return url
    if (!fallback) fallback = url
  }
  return fallback
}

/** Pinggy 会先打印一个备用地址再打印主地址；主地址后缀优先。 */
export function isPreferredTunnelUrl(url: string, provider: TunnelProvider): boolean {
  if (provider !== 'pinggy') return true
  const host = hostOf(url)
  return Boolean(host && host.endsWith('.pinggy-free.link'))
}

/** 把 ssh 的报错翻成能直接照做的提示。 */
export function explainSshError(output: string): string {
  const text = output ?? ''
  const lower = text.toLowerCase()
  if (lower.includes('permission denied')) {
    return 'SSH 认证被拒绝：自定义目标请检查账号与密钥'
  }
  if (
    lower.includes('could not resolve hostname') ||
    lower.includes('name or service not known') ||
    lower.includes('temporary failure in name resolution')
  ) {
    return '无法解析隧道服务域名，检查网络或 DNS 设置'
  }
  if (lower.includes('remote port forwarding failed') || lower.includes('forwarding failed')) {
    return '远端端口转发失败：端口可能被占用或服务端不允许转发'
  }
  if (lower.includes('host key verification failed')) {
    return '主机密钥校验失败，已中止连接'
  }
  if (
    lower.includes('connection refused') ||
    lower.includes('timed out') ||
    lower.includes('connection closed') ||
    lower.includes('network is unreachable') ||
    lower.includes('kex_exchange_identification')
  ) {
    return '连不上隧道服务：可能网络不通或被防火墙拦截，可改用 Pinggy（443 端口）或自定义 SSH'
  }
  if (lower.includes('connection reset') || lower.includes('broken pipe')) {
    return '隧道连接被中断，检查网络后重试'
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  return last ? `SSH 隧道异常：${last.slice(0, 160)}` : 'SSH 进程异常退出'
}

/**
 * 上游把 Location 写成 http://127.0.0.1:5173/xxx 时，改成访客实际访问的地址；
 * 相对地址与外部地址保持原样。直接在本机访问代理时（Host 是回环地址）不改写。
 */
export function rewriteLocationHeader(
  location: string,
  targetPort: number,
  requestHost: string,
  protocol: 'http' | 'https' = 'http'
): string {
  if (!location || !requestHost) return location
  const host = requestHost.toLowerCase()
  if (host.startsWith('127.0.0.1') || host.startsWith('localhost') || host.startsWith('[::1]')) {
    return location
  }
  const localHosts = [`localhost:${targetPort}`, `127.0.0.1:${targetPort}`, `[::1]:${targetPort}`]
  for (const localHost of localHosts) {
    for (const scheme of ['http', 'https']) {
      const prefix = `${scheme}://${localHost}`
      if (
        location === prefix ||
        location.startsWith(`${prefix}/`) ||
        location.startsWith(`${prefix}?`)
      ) {
        return `${protocol}://${requestHost}${location.slice(prefix.length)}`
      }
    }
  }
  return location
}
