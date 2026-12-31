import type { NetLocalContext } from './contract'

/**
 * 网络诊断的本机上下文：hosts 命中与系统代理。
 *
 * 这页的探测是直连，浏览器默认走系统代理 —— 两边表现不一样时，
 * 差的就是这两件事。这里只做纯计算（解析 hosts 行、匹配代理忽略列表），
 * 读文件与读注册表在 main/net-local.ts。
 */

/** 一条 hosts 命中最多留这么多行，避免某个域名被刷屏。 */
const MAX_HOSTS_HITS = 8

function normalizeHost(host: string): string {
  let value = host.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (value.endsWith('.')) value = value.slice(0, -1)
  return value
}

/**
 * 在 hosts 文件的行里找命中该主机的行。
 *
 * 只认 `IP 主机名 [别名…]` 这种写法，注释与空行跳过；返回的是去掉注释后的原行，
 * 界面直接展示给人看（例如 `127.0.0.1 example.com`）。
 */
export function findHostsHits(host: string, lines: string[]): string[] {
  const target = normalizeHost(host)
  if (!target) return []
  const hits: string[] = []
  for (const raw of lines) {
    if (hits.length >= MAX_HOSTS_HITS) break
    const line = raw.replace(/^\uFEFF/, '')
    const hash = line.indexOf('#')
    const body = (hash >= 0 ? line.slice(0, hash) : line).trim()
    if (!body) continue
    const parts = body.split(/\s+/)
    if (parts.length < 2) continue
    const names = parts.slice(1).map(normalizeHost)
    if (names.includes(target)) hits.push(body.replace(/\s+/g, ' '))
  }
  return hits
}

function escapeRegExp(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

/** `*` 通配：`*.example.com`、`10.*`、`192.168.*` 这类 Windows 代理忽略项。 */
function wildcardMatch(pattern: string, text: string): boolean {
  if (!pattern.includes('*')) return pattern === text
  const re = new RegExp('^' + pattern.split('*').map(escapeRegExp).join('.*') + '$')
  return re.test(text)
}

/**
 * 目标是否命中系统代理的忽略列表（Windows 的 ProxyOverride）。
 *
 * 语法是 Windows 自己的：分号分隔，支持 `*` 通配、`<local>`（不带点的主机名）、
 * `<loopback>`，以及 `host:port`。命中表示浏览器访问它时也直连。
 */
export function matchesProxyBypass(host: string, port: number, override: string): boolean {
  const target = normalizeHost(host)
  if (!target || !override.trim()) return false
  const tokens = override
    .split(/[;,]/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)

  for (const token of tokens) {
    if (token === '<local>') {
      if (!target.includes('.') && !target.includes(':')) return true
      continue
    }
    if (token === '<loopback>') {
      if (target === 'localhost' || target === '::1' || target.startsWith('127.')) return true
      continue
    }
    let pattern = token
    const colon = pattern.lastIndexOf(':')
    if (colon > 0 && !pattern.startsWith('[') && /^\d+$/.test(pattern.slice(colon + 1))) {
      if (Number(pattern.slice(colon + 1)) !== port) continue
      pattern = pattern.slice(0, colon)
    }
    if (wildcardMatch(pattern, target)) return true
  }
  return false
}

export interface LocalContextInput {
  host: string
  port: number
  /** hosts 文件里块内与块外的所有行。 */
  hostsLines: string[]
  /** 系统代理原始状态；读不到时传 null。 */
  systemProxy: { enable: boolean; server: string; override: string } | null
}

export function buildLocalContext(input: LocalContextInput): NetLocalContext {
  const proxy = input.systemProxy ?? { enable: false, server: '', override: '' }
  return {
    hostsHits: findHostsHits(input.host, input.hostsLines),
    systemProxy: proxy,
    bypassed: matchesProxyBypass(input.host, input.port, proxy.override)
  }
}
