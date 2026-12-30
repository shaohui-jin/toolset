/**
 * 剪贴板内容的即时识别。
 *
 * 纯函数，不引 electron 也不读剪贴板：输入当前剪贴板文本，
 * 输出一行摘要和可执行的快捷动作（跳去对应工具 / 直接打开位置 / 复制文本）。
 *
 * 识别九种一眼能认出的形态：JWT、JSON、XML、http(s) 链接、host:port、
 * Windows 路径、时间戳、颜色值、Base64。规则宁可漏报不误报，
 * 认不出就返回 null，不在首页打扰人。
 */

import type { CopyHintKind } from './contract'
import { parseXml } from './xml.ts'

export interface ClipAction {
  label: string
  /** 目标工具在注册表里的 id；直接执行的动作（direct）时为空。 */
  toolId?: string
  /** 传给目标页面的参数（经 App.vue 的 openTool 透传）。 */
  params?: Record<string, string>
  /** 不打开工具页，直接在系统里执行（打开位置 / 写剪贴板）。 */
  direct?: { kind: 'reveal'; path: string } | { kind: 'copy'; text: string }
}

export interface ClipHint {
  kind: CopyHintKind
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

/** 像 XML 且能真正解析通过：只有一份结构，避免把 HTML 片段或普通尖括号文本当 XML。 */
function isXmlSnippet(text: string): boolean {
  if (text.length < 4 || text.length > MAX_LEN) return false
  if (!/^<[A-Za-z_?!]/.test(text)) return false
  try {
    parseXml(text)
    return true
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

/* ---------- 以下为扩展识别的四种类型 ---------- */

/** Windows 绝对路径：盘符或 UNC 开头；后续字符里不允许出现 : < > " | ? *。 */
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+\\[^\\/\s]+)[^<>:"|?*\r\n]*$/

export function isWindowsPath(text: string): boolean {
  if (text.length < 4 || text.length > 300) return false
  return WINDOWS_PATH.test(text)
}

/** 把盘符路径转成 WSL 路径；UNC 或非盘符路径返回 null。 */
export function toWslPath(path: string): string | null {
  const match = path.match(/^([A-Za-z]):[\\/](.*)$/)
  if (!match) return null
  const drive = match[1]!.toLowerCase()
  const rest = match[2]!.replace(/\\/g, '/').replace(/\/+$/, '')
  return `/mnt/${drive}${rest ? `/${rest}` : ''}`
}

function isTimestamp(text: string): boolean {
  if (!/^\d{10}$|^\d{13}$/.test(text)) return false
  const value = Number(text)
  if (text.length === 10) return value >= 946_684_800 && value < 4_102_444_800
  return value >= 946_684_800_000 && value < 4_102_444_800_000
}

function isColor(text: string): boolean {
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text)) return true
  const match = text.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/i
  )
  if (!match) return false
  return [match[1], match[2], match[3]].every((part) => Number(part) <= 255)
}

/** Base64：只接受能按 UTF-8 解出可读文本、且带填充或结构符号的串，避免把普通单词当 Base64。 */
export function decodeReadableBase64(text: string): string | null {
  if (text.length < 8 || text.length > 4096 || text.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  let decoded: string
  try {
    const binary = atob(text)
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
  if (decoded.trim().length < 2 || decoded.length > 2048) return null
  for (const ch of decoded) {
    const code = ch.codePointAt(0)!
    if ((code < 32 && ch !== '\n' && ch !== '\r' && ch !== '\t') || code === 127) return null
  }
  const padded = text.endsWith('=')
  const structured = /[^\x20-\x7e]/.test(decoded) || /[\s{}[\]:/"'.,?&=<>_-]/.test(decoded)
  if (!padded && !structured) return null
  return decoded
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

  if (isXmlSnippet(text)) {
    return {
      kind: 'xml',
      title: '剪贴板里是一段 XML',
      shortTitle: 'XML · 可查看',
      preview: previewOf(text),
      actions: [
        { label: '格式化 XML', toolId: 'text', params: { tool: 'xml-format', text } },
        { label: '在数据查看中打开', toolId: 'dataview', params: { text } }
      ]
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

  if (isWindowsPath(text)) {
    const actions: ClipAction[] = [
      { label: '打开所在位置', direct: { kind: 'reveal', path: text } }
    ]
    const wsl = toWslPath(text)
    if (wsl) actions.push({ label: '复制 WSL 路径', direct: { kind: 'copy', text: wsl } })
    return {
      kind: 'path',
      title: '剪贴板里是一个文件路径',
      shortTitle: '文件路径 · 可打开位置',
      preview: previewOf(text),
      actions
    }
  }

  if (isTimestamp(text)) {
    return {
      kind: 'timestamp',
      title: '剪贴板里是一个时间戳',
      shortTitle: '时间戳 · 可转日期',
      preview: text,
      actions: [{ label: '转为时间', toolId: 'text', params: { tool: 'timestamp', text } }]
    }
  }

  if (isColor(text)) {
    return {
      kind: 'color',
      title: '剪贴板里是一个颜色值',
      shortTitle: `颜色 · ${text}`,
      preview: text,
      actions: [{ label: '转换颜色', toolId: 'text', params: { tool: 'color-convert', text } }]
    }
  }

  const decoded = decodeReadableBase64(text)
  if (decoded !== null) {
    return {
      kind: 'base64',
      title: '剪贴板里是一段 Base64',
      shortTitle: 'Base64 · 可解码',
      preview: previewOf(decoded),
      actions: [{ label: '解码 Base64', toolId: 'text', params: { tool: 'base64-decode', text } }]
    }
  }

  return null
}
