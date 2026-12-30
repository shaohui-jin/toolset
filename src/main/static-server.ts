import { createReadStream } from 'node:fs'
import { realpath, readdir, stat } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import { extname, join, resolve, sep } from 'node:path'

/**
 * 只读静态文件服务：只监听 127.0.0.1 的随机端口，给 SSH 隧道共享目录用。
 *
 * 支持目录浏览、index.html、常见 MIME、单段 Range；所有路径都校验在共享根目录
 * （含符号链接真实路径）之内，只响应 GET / HEAD。停止时销毁连接。
 */

export interface StaticServerHandle {
  port: number
  close: () => Promise<void>
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf'
}

function contentTypeOf(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function errorPage(status: number, title: string, hint: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${status} ${escapeHtml(title)}</title><body style="font-family:system-ui;padding:24px;line-height:1.6"><h2>${status} ${escapeHtml(title)}</h2><p>${escapeHtml(hint)}</p></body></html>`
}

function listingPage(
  relativeUrl: string,
  absolutePath: string,
  items: { name: string; dir: boolean; size: number }[]
): string {
  const title = `目录 ${relativeUrl}`
  const rows = items
    .map((item) => {
      const href = `${encodeURIComponent(item.name)}${item.dir ? '/' : ''}`
      const label = `${item.name}${item.dir ? '/' : ''}`
      return `<tr><td><a href="${href}">${escapeHtml(label)}</a></td><td class="size">${item.dir ? '—' : escapeHtml(formatSize(item.size))}</td></tr>`
    })
    .join('')
  const parent =
    relativeUrl !== '/' ? '<tr><td><a href="../">../</a></td><td class="size">—</td></tr>' : ''
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;margin:0;padding:18px;background:#fafafa;color:#1a1a1a}h1{font-size:16px;margin:0 0 4px}p.path{margin:0 0 14px;color:#666;font-size:12px;word-break:break-all}table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #e5e5e5;border-radius:8px;overflow:hidden}td{padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:13px}tr:last-child td{border-bottom:0}a{color:#005fb8;text-decoration:none}a:hover{text-decoration:underline}td.size{width:96px;text-align:right;color:#666;white-space:nowrap;font-variant-numeric:tabular-nums}</style></head><body><h1>${escapeHtml(title)}</h1><p class="path">${escapeHtml(absolutePath)}</p><table>${parent}${rows}</table></body></html>`
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

interface ParsedRange {
  start: number
  end: number
}

function parseRange(header: string | undefined, size: number): ParsedRange | 'invalid' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return 'invalid'
  const [, left, right] = match
  if (!left && !right) return 'invalid'
  if (!left) {
    const suffix = Number(right)
    if (!Number.isInteger(suffix) || suffix <= 0) return 'invalid'
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }
  const start = Number(left)
  if (!Number.isInteger(start) || start >= size) return 'invalid'
  const end = right ? Math.min(Number(right), size - 1) : size - 1
  if (!Number.isInteger(end) || end < start) return 'invalid'
  return { start, end }
}

export async function startStaticServer(inputDir: string): Promise<StaticServerHandle> {
  const rootInput = typeof inputDir === 'string' ? inputDir.trim() : ''
  if (!rootInput) throw new Error('缺少共享目录路径')
  const root = resolve(rootInput)
  const rootInfo = await stat(root).catch(() => null)
  if (!rootInfo || !rootInfo.isDirectory()) {
    throw new Error(`目录不存在或不是文件夹：${rootInput}`)
  }
  const realRoot = await realpath(root)

  const sockets = new Set<Socket>()
  const server = http.createServer((req, res) => {
    void handleRequest(req, res)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  const sendError = (
    res: http.ServerResponse,
    status: number,
    title: string,
    hint: string
  ): void => {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy()
      return
    }
    const body = errorPage(status, title, hint)
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'x-content-type-options': 'nosniff'
    })
    res.end(body)
  }

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', 'GET, HEAD')
        sendError(res, 405, 'Method Not Allowed', '共享目录只支持 GET / HEAD 只读访问')
        return
      }
      let pathname: string
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        pathname = decodeURIComponent(url.pathname)
      } catch {
        sendError(res, 400, 'Bad Request', '路径无法解析')
        return
      }
      if (pathname.includes('\0')) {
        sendError(res, 400, 'Bad Request', '路径不合法')
        return
      }
      const relativePath = pathname.replace(/^\/+/, '')
      const target = resolve(root, relativePath)
      if (!isInside(root, target)) {
        sendError(res, 403, 'Forbidden', '不能访问共享目录之外的文件')
        return
      }

      let realTarget: string
      try {
        realTarget = await realpath(target)
      } catch {
        sendError(res, 404, 'Not Found', '文件或目录不存在')
        return
      }
      if (!isInside(realRoot, realTarget)) {
        sendError(res, 403, 'Forbidden', '不能访问共享目录之外的文件')
        return
      }

      const info = await stat(realTarget)
      if (info.isDirectory()) {
        const indexFile = join(realTarget, 'index.html')
        const indexInfo = await stat(indexFile).catch(() => null)
        if (indexInfo && indexInfo.isFile()) {
          // index.html 也要确认没有越界符号链接
          const realIndex = await realpath(indexFile)
          if (!isInside(realRoot, realIndex)) {
            sendError(res, 403, 'Forbidden', '不能访问共享目录之外的文件')
            return
          }
          await serveFile(req, res, realIndex, indexInfo.size)
          return
        }
        const entries = await readdir(realTarget, { withFileTypes: true })
        const items: { name: string; dir: boolean; size: number }[] = []
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue
          const entryPath = join(realTarget, entry.name)
          const entryInfo = await stat(entryPath).catch(() => null)
          if (!entryInfo) continue
          items.push({ name: entry.name, dir: entryInfo.isDirectory(), size: entryInfo.size })
        }
        items.sort((a, b) => {
          if (a.dir !== b.dir) return a.dir ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        const shownUrl = `/${relativePath}${relativePath && !relativePath.endsWith('/') ? '/' : ''}`
        const body = listingPage(shownUrl, realTarget, items)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff'
        })
        res.end(req.method === 'HEAD' ? undefined : body)
        return
      }
      if (!info.isFile()) {
        sendError(res, 404, 'Not Found', '目标不是普通文件')
        return
      }
      await serveFile(req, res, realTarget, info.size)
    } catch (error) {
      sendError(
        res,
        500,
        'Internal Server Error',
        error instanceof Error ? error.message : '读取失败'
      )
    }
  }

  const serveFile = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    filePath: string,
    size: number
  ): Promise<void> => {
    const baseHeaders: Record<string, string | number> = {
      'content-type': contentTypeOf(filePath),
      'accept-ranges': 'bytes',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff'
    }
    const range = parseRange(
      typeof req.headers.range === 'string' ? req.headers.range : undefined,
      size
    )
    if (range === 'invalid') {
      res.writeHead(416, {
        ...baseHeaders,
        'content-range': `bytes */${size}`
      })
      res.end()
      return
    }
    if (range) {
      const length = range.end - range.start + 1
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
        'content-length': length
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      const stream = createReadStream(filePath, { start: range.start, end: range.end })
      stream.on('error', () => {
        if (!res.destroyed) res.destroy()
      })
      stream.pipe(res)
      return
    }
    res.writeHead(200, { ...baseHeaders, 'content-length': size })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(filePath)
    stream.on('error', () => {
      if (!res.destroyed) res.destroy()
    })
    stream.pipe(res)
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address() as AddressInfo

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    for (const socket of [...sockets]) socket.destroy()
    sockets.clear()
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
  }

  return { port: address.port, close }
}
