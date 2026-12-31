import type { NetLocalContext } from '../shared/contract'
import { buildLocalContext } from '../shared/net-context'
import * as hostsApi from './hosts'
import { systemProxyRaw } from './proxy'

/**
 * 网络诊断的本机上下文。
 *
 * hosts 走 hosts.ts 的 snapshot（块内 + 块外一起看），系统代理走 proxy.ts 的只读读取。
 * 两边任何一边读不到都按「没有」处理，不让上下文拖垮整次诊断。
 */
export async function collect(host: string, port: number): Promise<NetLocalContext> {
  const [hosts, proxy] = await Promise.all([
    hostsApi.snapshot().catch(() => null),
    systemProxyRaw().catch(() => null)
  ])
  const hostsLines = hosts ? [...hosts.managed, ...hosts.others] : []
  return buildLocalContext({ host, port, hostsLines, systemProxy: proxy })
}
