import type { NetDiagnosis, NetTlsCert } from './contract'

/**
 * 网络诊断结果的「带走」格式。
 *
 * 两种都只依赖已拿到的诊断结果，不再发请求：
 *   - curl 命令：把这次诊断翻译成终端里能复现的一行；
 *   - 诊断摘要：一段纯文本，贴到聊天或工单里能直接看。
 */

function quoteShell(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`
}

/** 根据诊断结果拼一条 curl 命令（没有 HTTP 探测时按 TLS / 端口推断协议）。 */
export function buildCurlCommand(result: NetDiagnosis): string {
  let url = result.http?.url ?? ''
  if (!url) {
    const host =
      result.host.includes(':') && !result.host.startsWith('[') ? `[${result.host}]` : result.host
    const https =
      Boolean(result.tls) || Boolean(result.tlsError) || result.port === 443 || result.port === 8443
    const scheme = https ? 'https' : 'http'
    const defaultPort = https ? 443 : 80
    const portPart = result.port === defaultPort ? '' : `:${result.port}`
    url = `${scheme}://${host}${portPart}/`
  }
  return `curl -v ${quoteShell(url)}`
}

function certLine(label: string, cert: NetTlsCert): string {
  const state =
    cert.status === 'expired'
      ? '已过期'
      : cert.status === 'soon'
        ? `${cert.daysLeft} 天后到期`
        : `剩余 ${cert.daysLeft} 天`
  return `${label}：${cert.subject} · 颁发者 ${cert.issuer} · 至 ${cert.validTo.slice(0, 10)}（${state}）`
}

/** 把诊断结果写成多行纯文本摘要。 */
export function formatDiagnosisSummary(result: NetDiagnosis): string {
  const lines: string[] = []
  const target = result.host.includes(':')
    ? `[${result.host}]:${result.port}`
    : `${result.host}:${result.port}`
  lines.push(`网络诊断 ${target}`)

  if (result.addresses.length > 0) {
    lines.push(
      `DNS：${result.addresses.map((item) => `${item.family} ${item.address}`).join('、')}`
    )
  } else {
    lines.push(`DNS：失败${result.dnsError ? `（${result.dnsError}）` : ''}`)
  }
  if (result.cname.length > 0) lines.push(`CNAME：${result.cname.join(' → ')}`)

  if (result.tcp.ok) {
    lines.push(`TCP：可达，${result.tcp.ms} ms`)
  } else {
    lines.push(`TCP：不可达${result.tcp.error ? `（${result.tcp.error}）` : ''}`)
  }

  if (result.localContext) {
    const ctx = result.localContext
    lines.push(
      ctx.hostsHits.length > 0 ? `hosts：命中 ${ctx.hostsHits.join('；')}` : 'hosts：未命中'
    )
    if (ctx.systemProxy.enable) {
      const server = ctx.systemProxy.server || '（地址为空）'
      lines.push(`系统代理：已启用 ${server}${ctx.bypassed ? '（目标在忽略列表）' : ''}`)
      lines.push('说明：本次探测为直连，不经过系统代理')
    } else {
      lines.push('系统代理：未启用')
    }
  }

  if (result.tls?.cert) {
    lines.push(`TLS：${result.tls.protocol ?? '—'} / ${result.tls.cipher ?? '—'}`)
    lines.push(certLine('证书', result.tls.cert))
    for (const cert of result.tls.chain) lines.push(certLine('证书链', cert))
  } else if (result.tlsError) {
    lines.push(`TLS：握手失败（${result.tlsError}）`)
  } else if (!result.tcp.ok) {
    lines.push('TLS：端口不通，未检测')
  } else if (!result.tls) {
    lines.push('TLS：未做握手')
  }

  if (result.http) {
    const http = result.http
    if (http.status !== null) {
      lines.push(`HTTP：${http.status} ${http.statusText}`.trim() + ` · ${http.ms} ms`)
      lines.push(`最终地址：${http.finalUrl}`)
      for (const hop of http.redirects) {
        lines.push(`重定向：${hop.status} ${hop.url} → ${hop.location}`)
      }
      for (const header of http.headers) {
        lines.push(`  ${header.name}: ${header.value}`)
      }
    } else if (http.error) {
      lines.push(`HTTP：失败（${http.error}）`)
    }
  } else {
    lines.push('HTTP：未探测')
  }

  return lines.join('\n')
}
