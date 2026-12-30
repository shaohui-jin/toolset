/**
 * 编解码纯函数：Base64 / Base64URL 与 UTF-8 文本互转。
 *
 * 不依赖 electron 与 DOM，主进程、渲染进程与单测共用。
 * 文本工具需要的中文报错留给调用方，这里只返回结果或 null。
 */

/** UTF-8 文本编码为 Base64。 */
export function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * Base64 解码为 UTF-8 文本。
 *
 * fatal 为 true 时遇到非法 UTF-8 字节返回 null；默认用替换字符（与 TextDecoder 一致）。
 * 非法 Base64 一律返回 null。
 */
export function decodeBase64(text: string, fatal = false): string | null {
  try {
    const binary = atob(text)
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal }).decode(bytes)
  } catch {
    return null
  }
}

/** Base64URL（可省略填充）解码为 UTF-8 文本；失败返回 null。 */
export function decodeBase64Url(part: string, fatal = false): string | null {
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  return decodeBase64(padded, fatal)
}
