/**
 * 剪贴板内容的即时识别。
 *
 * 纯函数，不引 electron 也不读剪贴板：输入当前剪贴板文本，
 * 输出一行摘要和可执行的快捷动作（跳去文本实验台 / 网络诊断并带上内容）。
 *
 * 只识别四种一眼能认出的形态：JWT、JSON、http(s) 链接、host:port。
 * 认不出就返回 null，不在首页打扰人。
 */

export interface ClipAction {
  label: string
  /** 目标工具在注册表里的 id。 */
  toolId: string
  /** 传给目标页面的参数（经 App.vue 的 openTool 透传）。 */
  params: Record<string, string>
}

export interface ClipHint {
  kind: 'json' | 'jwt' | 'url' | 'target'
  title: string
  /** 光标旁提示小窗用的短标题，比 title 更简短。 */
  shortTitle: string
  /** 单行摘要，过长的截断；JWT 只露开头。 */
  preview: string
  actions: ClipAction[]
}

const MAX_LEN = 200_000
const PREVIEW_LEN = 64

/** host:port：localhost、IPv4 或带点的域名，加 1–5 位端口。 */
const HOST_PORT =
  /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}):(\d{1,5})$/i

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function previewOf(text: string, mask = false): string {
  const line = oneLine(text)
  if (mask) return line.length > 16 ? `${line.slice(0, 16)}…` : line
  return line.length > PREVIEW_LEN ? `${line.slice(0, PREVIEW_LEN)}…` : line
}

function decodeBase64Url(part: string): string | null {
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

const B64URL = /^[A-Za-z0-9_-]+$/

/** 三段式，且 header / payload 都能 base64url 解码成 JSON，header 里带 alg。 */
export function isJwt(text: string): boolean {
  const parts = text.split('.')
  if (parts.length !== 3) return false
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]
  if (!headerPart || !payloadPart) return false
  if (!B64URL.test(headerPart) || !B64URL.test(payloadPart)) return false
  if (signaturePart && !B64URL.test(signaturePart)) return false
  const header = decodeBase64Url(headerPart)
  const payload = decodeBase64Url(payloadPart)
  if (!header || !payload) return false
  try {
    const head = JSON.parse(header) as unknown
    const body = JSON.parse(payload) as unknown
    if (!head || typeof head !== 'object' || Array.isArray(head)) return false
    if (!body || typeof body !== 'object') return false
    return typeof (head as Record<string, unknown>).alg === 'string'
  } catch {
    return false
  }
}

function isJsonObject(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return false
  try {
    const value = JSON.parse(trimmed) as unknown
    return value !== null && typeof value === 'object'
  } catch {
    return false
  }
}

function parseUrl(text: string): URL | null {
  if (!/^https?:\/\/\S+$/i.test(text)) return null
  try {
    const url = new URL(text)
    return url.hostname ? url : null
  } catch {
    return null
  }
}

function isHostPort(text: string): boolean {
  const match = text.match(HOST_PORT)
  if (!match) return false
  const port = Number(match[1])
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function detectClipboard(raw: string): ClipHint | null {
  const text = raw.trim()
  if (!text || text.length > MAX_LEN) return null

  if (isJwt(text)) {
    return {
      kind: 'jwt',
      title: '剪贴板里是一段 JWT',
      shortTitle: 'JWT · 可解码',
      // Token 不在提示里露全文，只留前缀。
      preview: previewOf(text, true),
      actions: [{ label: '解码 JWT', toolId: 'text', params: { tool: 'jwt-decode', text } }]
    }
  }

  if (isJsonObject(text)) {
    return {
      kind: 'json',
      title: '剪贴板里是一段 JSON',
      shortTitle: 'JSON · 可格式化',
      preview: previewOf(text),
      actions: [{ label: '格式化 JSON', toolId: 'text', params: { tool: 'json-format', text } }]
    }
  }

  const url = parseUrl(text)
  if (url) {
    const actions: ClipAction[] = [
      { label: '网络诊断', toolId: 'network', params: { target: text } }
    ]
    if (/%[0-9a-f]{2}/i.test(text)) {
      actions.push({ label: '解码 URL', toolId: 'text', params: { tool: 'url-decode', text } })
    }
    return {
      kind: 'url',
      title: `剪贴板里是一个链接（${url.hostname}）`,
      shortTitle: `链接 · ${url.hostname}`,
      preview: previewOf(text),
      actions
    }
  }

  if (isHostPort(text)) {
    return {
      kind: 'target',
      title: '剪贴板里是一个主机地址',
      shortTitle: `主机地址 · ${text}`,
      preview: previewOf(text),
      actions: [{ label: '网络诊断', toolId: 'network', params: { target: text } }]
    }
  }

  return null
}
