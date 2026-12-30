import http from 'node:http'
import net from 'node:net'
import { createGzip } from 'node:zlib'
import { rewriteLocationHeader } from '../shared/tunnel.ts'

/**
 * 本机反向代理：只监听 127.0.0.1 的随机端口，把隧道转发进来的流量送给 dev server。
 *
 * 顺带处理三件 dev server 直接对外时容易出错的事：
 * - Host 改写成 localhost:<目标端口>，避开 Vite 新版 allowedHosts 的 403；
 * - Location 里写死的本机地址改回公网域名，并带 https；
 * - WebSocket 升级（Vite HMR）一起转发。
 */

export interface ProxyHandle {
  port: number
  close: () => Promise<void>
}

const COMPRESSIBLE_TYPE =
  /^(?:text\/|application\/(?:javascript|ecmascript|json|xml|x-javascript|x-www-form-urlencoded)|image\/svg\+xml)/i
/** 太小的响应压缩收益抵不过 gzip 头开销，直接原样发。 */
const MIN_COMPRESS_BYTES = 1024

/** 客户端是否明确接受 gzip；gzip;q=0 视为拒绝。 */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(',') : (header ?? '')
  if (!value) return false
  return value.split(',').some((part) => {
    const [coding, ...params] = part.trim().toLowerCase().split(';')
    if (coding?.trim() !== 'gzip') return false
    return !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param))
  })
}

function canConnect(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function resolveTargetHost(port: number): Promise<string> {
  if (await canConnect('127.0.0.1', port)) return '127.0.0.1'
  if (await canConnect('::1', port)) return '::1'
  throw new Error(`本机端口 ${port} 没有服务在监听，先启动项目再试`)
}

function errorPage(targetPort: number): string {
  return `<!doctype html><meta charset="utf-8"><title>无法连接本机服务</title><body style="font-family:system-ui;padding:24px;line-height:1.6"><h2>无法连接本机服务</h2><p>隧道还在，但 127.0.0.1:${targetPort} 没有响应。确认电脑上的项目还在运行，然后刷新本页。</p></body>`
}

function upgradeRequestLines(req: http.IncomingMessage, targetPort: number): string {
  const lines: string[] = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`]
  const raw = req.rawHeaders
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i]!
    const value = raw[i + 1] ?? ''
    const lower = key.toLowerCase()
    if (lower === 'host') lines.push(`${key}: localhost:${targetPort}`)
    else if (lower === 'origin') lines.push(`${key}: http://localhost:${targetPort}`)
    else lines.push(`${key}: ${value}`)
  }
  return `${lines.join('\r\n')}\r\n\r\n`
}

export async function startProxy(targetPort: number): Promise<ProxyHandle> {
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error('端口号无效，应为 1–65535')
  }
  const targetHost = await resolveTargetHost(targetPort)

  const sockets = new Set<net.Socket>()
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
  const server = http.createServer()

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  server.on('request', (req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers }
    headers.host = `localhost:${targetPort}`
    headers['x-forwarded-host'] = req.headers.host ?? ''
    headers['x-forwarded-proto'] = 'https'
    delete headers['proxy-connection']

    const upstream = http.request({
      host: targetHost,
      port: targetPort,
      method: req.method,
      path: req.url ?? '/',
      headers,
      agent
    })

    let responded = false
    const fail = (): void => {
      if (!responded) {
        responded = true
        res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' })
        res.end(errorPage(targetPort))
      } else if (!res.destroyed) {
        res.destroy()
      }
    }

    upstream.setTimeout(60_000, () => upstream.destroy(new Error('upstream timeout')))
    upstream.on('error', fail)
    upstream.on('response', (upstreamRes) => {
      responded = true
      const nextHeaders: Record<string, string | string[] | undefined> = { ...upstreamRes.headers }
      delete nextHeaders.connection
      delete nextHeaders['keep-alive']
      delete nextHeaders['transfer-encoding']
      const location = nextHeaders.location
      if (typeof location === 'string') {
        nextHeaders.location = rewriteLocationHeader(
          location,
          targetPort,
          req.headers.host ?? '',
          'https'
        )
      }

      const contentType = String(upstreamRes.headers['content-type'] ?? '')
      const rawLength = upstreamRes.headers['content-length']
      const knownLength = typeof rawLength === 'string' ? Number(rawLength) : Number.NaN
      const compress =
        req.method !== 'HEAD' &&
        upstreamRes.statusCode === 200 &&
        !upstreamRes.headers['content-encoding'] &&
        COMPRESSIBLE_TYPE.test(contentType) &&
        acceptsGzip(req.headers['accept-encoding']) &&
        (!Number.isFinite(knownLength) || knownLength >= MIN_COMPRESS_BYTES)

      if (compress) {
        delete nextHeaders['content-length']
        nextHeaders['content-encoding'] = 'gzip'
        const vary = nextHeaders.vary
        const varyText = Array.isArray(vary) ? vary.join(', ') : vary
        nextHeaders.vary =
          varyText && /accept-encoding/i.test(varyText)
            ? varyText
            : varyText
              ? `${varyText}, Accept-Encoding`
              : 'Accept-Encoding'
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, nextHeaders)
        const gzip = createGzip({ level: 5 })
        const cleanup = (): void => {
          upstreamRes.destroy()
          gzip.destroy()
          if (!res.destroyed) res.destroy()
        }
        upstreamRes.on('error', cleanup)
        gzip.on('error', cleanup)
        res.on('close', () => {
          if (!res.writableEnded) cleanup()
        })
        upstreamRes.pipe(gzip).pipe(res)
        return
      }

      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, nextHeaders)
      upstreamRes.pipe(res)
      upstreamRes.on('error', () => {
        if (!res.destroyed) res.destroy()
      })
    })
    req.on('aborted', () => upstream.destroy())
    req.pipe(upstream)
  })

  server.on('upgrade', (req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
    sockets.add(clientSocket)
    clientSocket.on('close', () => sockets.delete(clientSocket))
    clientSocket.on('error', () => {
      /* 客户端断开时由 close 清理 */
    })

    const upstream = net.connect(targetPort, targetHost)
    sockets.add(upstream)

    // 任何一侧结束都把两侧一起销毁：HTTP 的 upgrade socket 可能处于
    // 半关闭状态（只收到 FIN），只听 close 会留下另一侧的连接关不掉。
    const closeBoth = (): void => {
      sockets.delete(upstream)
      if (!upstream.destroyed) upstream.destroy()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }
    clientSocket.on('end', closeBoth)
    clientSocket.on('close', closeBoth)
    upstream.on('end', closeBoth)
    upstream.on('close', closeBoth)

    upstream.on('connect', () => {
      upstream.write(upgradeRequestLines(req, targetPort))
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        } catch {
          /* 写不进去就直接销毁 */
        }
      }
      closeBoth()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address !== 'object') {
    server.close()
    throw new Error('本机代理启动失败')
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const socket of [...sockets]) socket.destroy()
    sockets.clear()
    agent.destroy()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  return { port: address.port, close }
}
