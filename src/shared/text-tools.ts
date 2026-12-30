/**
 * 文本实验台的变换。
 *
 * 全部是纯函数，渲染进程直接调用，不走 IPC。
 * YAML / TOML 只覆盖常见写法：映射、列表、标量。认不出就报错，不猜。
 */

import { formatXmlDocument, minifyXmlDocument, parseXml } from './xml.ts'

export type TextToolId =
  | 'json-format'
  | 'json-minify'
  | 'json-yaml'
  | 'yaml-json'
  | 'json-toml'
  | 'toml-json'
  | 'json-ts'
  | 'xml-format'
  | 'xml-minify'
  | 'base64-encode'
  | 'base64-decode'
  | 'url-encode'
  | 'url-decode'
  | 'html-encode'
  | 'html-decode'
  | 'encoding-fix'
  | 'case-convert'
  | 'text-count'
  | 'width-convert'
  | 'mask-text'
  | 'text-diff'
  | 'regex-test'
  | 'timestamp'
  | 'uuid'
  | 'jwt-decode'
  | 'cron-next'
  | 'curl-fetch'
  | 'color-convert'
  | 'cidr-info'
  | 'chmod-convert'
  | 'money-convert'

export interface TextToolDef {
  id: TextToolId
  group: string
  name: string
  hint: string
  placeholder: string
  action: string
  extra?: 'regex' | 'diff' | 'uuid'
}

export const TEXT_TOOLS: TextToolDef[] = [
  {
    id: 'json-format',
    group: 'JSON',
    name: 'JSON 格式化',
    hint: '校验并展开，中文保持原文',
    placeholder: '{"name":"店铺","ok":true}',
    action: '格式化'
  },
  {
    id: 'json-minify',
    group: 'JSON',
    name: 'JSON 压缩',
    hint: '去掉空白',
    placeholder: '{\n  "name": "店铺"\n}',
    action: '压缩'
  },
  {
    id: 'json-yaml',
    group: 'JSON',
    name: 'JSON 转 YAML',
    hint: '常见对象与列表',
    placeholder: '{"name":"店铺","tags":["a","b"]}',
    action: '转换'
  },
  {
    id: 'yaml-json',
    group: 'JSON',
    name: 'YAML 转 JSON',
    hint: '常见缩进写法',
    placeholder: 'name: 店铺\ntags:\n  - a\n  - b',
    action: '转换'
  },
  {
    id: 'json-toml',
    group: 'JSON',
    name: 'JSON 转 TOML',
    hint: '对象转成表',
    placeholder: '{"name":"店铺","port":8080}',
    action: '转换'
  },
  {
    id: 'toml-json',
    group: 'JSON',
    name: 'TOML 转 JSON',
    hint: '键值与 [表]',
    placeholder: 'name = "店铺"\nport = 8080',
    action: '转换'
  },
  {
    id: 'json-ts',
    group: 'JSON',
    name: 'JSON 转类型',
    hint: '生成 TypeScript 类型',
    placeholder: '{"id":1,"name":"店铺"}',
    action: '生成'
  },
  {
    id: 'xml-format',
    group: 'XML',
    name: 'XML 格式化',
    hint: '缩进展开，报错带行列号',
    placeholder: '<root><item id="1">店铺</item></root>',
    action: '格式化'
  },
  {
    id: 'xml-minify',
    group: 'XML',
    name: 'XML 压缩',
    hint: '去掉多余空白',
    placeholder: '<root>\n  <item id="1">店铺</item>\n</root>',
    action: '压缩'
  },
  {
    id: 'base64-encode',
    group: '编解码',
    name: 'Base64 编码',
    hint: '按 UTF-8 编码',
    placeholder: '店铺',
    action: '编码'
  },
  {
    id: 'base64-decode',
    group: '编解码',
    name: 'Base64 解码',
    hint: '按 UTF-8 解码',
    placeholder: '5bqX6ZO6',
    action: '解码'
  },
  {
    id: 'url-encode',
    group: '编解码',
    name: 'URL 编码',
    hint: 'encodeURIComponent',
    placeholder: 'a=1&b=店铺',
    action: '编码'
  },
  {
    id: 'url-decode',
    group: '编解码',
    name: 'URL 解码',
    hint: 'decodeURIComponent',
    placeholder: 'a%3D1%26b%3D%E5%BA%97%E9%93%BA',
    action: '解码'
  },
  {
    id: 'html-encode',
    group: '编解码',
    name: 'HTML 实体',
    hint: '转成实体',
    placeholder: '<div class="x">店铺</div>',
    action: '编码'
  },
  {
    id: 'html-decode',
    group: '编解码',
    name: 'HTML 还原',
    hint: '实体还原成字符',
    placeholder: '&lt;div&gt;店铺&lt;/div&gt;',
    action: '还原'
  },
  {
    id: 'encoding-fix',
    group: '编解码',
    name: '乱码修复',
    hint: 'UTF-8 / GBK / Latin-1 互转，列出候选结果',
    placeholder: '粘贴乱码文本，例如 æµ‹è¯• 或 娴嬭瘯',
    action: '修复'
  },
  {
    id: 'case-convert',
    group: '文本',
    name: '命名转换',
    hint: 'camel / snake / kebab / Pascal',
    placeholder: 'shop_order_id',
    action: '转换'
  },
  {
    id: 'text-count',
    group: '文本',
    name: '字符计数',
    hint: '字符数和 UTF-8 字节数分开显示',
    placeholder: '店铺 Toolset',
    action: '统计'
  },
  {
    id: 'width-convert',
    group: '文本',
    name: '全角半角',
    hint: '全角半角、中文标点互换',
    placeholder: 'ＡＢＣ，店铺。',
    action: '转换'
  },
  {
    id: 'mask-text',
    group: '文本',
    name: '展示脱敏',
    hint: '手机号、邮箱、身份证打码',
    placeholder: '联系 13812345678，邮箱 a.b@example.com',
    action: '打码'
  },
  {
    id: 'text-diff',
    group: '文本',
    name: '文本对比',
    hint: '按行比较两段文本',
    placeholder: '第一段',
    action: '对比',
    extra: 'diff'
  },
  {
    id: 'regex-test',
    group: '文本',
    name: '正则测试',
    hint: '列出全部命中',
    placeholder: 'shop-12 shop-7',
    action: '匹配',
    extra: 'regex'
  },
  {
    id: 'timestamp',
    group: '时间',
    name: '时间戳',
    hint: '秒、毫秒、本地时间、ISO 8601',
    placeholder: '1735689600',
    action: '转换'
  },
  {
    id: 'uuid',
    group: '时间',
    name: 'UUID / ULID',
    hint: '生成新的标识',
    placeholder: '',
    action: '生成',
    extra: 'uuid'
  },
  {
    id: 'jwt-decode',
    group: '时间',
    name: 'JWT 解码',
    hint: '只解析 header 和 payload，不校验密钥',
    placeholder: 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.',
    action: '解码'
  },
  {
    id: 'cron-next',
    group: '时间',
    name: 'Cron',
    hint: '五段表达式的下几次运行时间',
    placeholder: '0 9 * * 1-5',
    action: '计算'
  },
  {
    id: 'curl-fetch',
    group: '其它',
    name: 'cURL 转换',
    hint: '转成 fetch、axios、Python requests',
    placeholder:
      "curl -X POST https://example.com/api -H 'Content-Type: application/json' -d '{\"a\":1}'",
    action: '转换'
  },
  {
    id: 'color-convert',
    group: '其它',
    name: '颜色',
    hint: 'HEX、RGB、HSL 互转',
    placeholder: '#22d3ee',
    action: '转换'
  },
  {
    id: 'cidr-info',
    group: '其它',
    name: 'CIDR',
    hint: '网络地址、掩码、可用主机',
    placeholder: '192.168.1.0/24',
    action: '计算'
  },
  {
    id: 'chmod-convert',
    group: '其它',
    name: 'chmod',
    hint: '数字权限与 rwx 互换',
    placeholder: '755',
    action: '转换'
  },
  {
    id: 'money-convert',
    group: '其它',
    name: '金额',
    hint: '元和分、中文大写',
    placeholder: '1234.56',
    action: '转换'
  }
]

export interface TextToolInput {
  text: string
  extra?: string
}

export interface TextToolResult {
  output: string
}

function fail(message: string): never {
  throw new Error(message)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    fail(error instanceof Error ? `JSON 无法解析：${error.message}` : 'JSON 无法解析')
  }
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  for (const byte of bytes) bin += String.fromCharCode(byte)
  return btoa(bin)
}

function decodeBase64(text: string): string {
  const clean = text.replace(/\s+/g, '')
  if (!clean) fail('请输入 Base64')
  try {
    const bin = atob(clean)
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  } catch {
    fail('Base64 无法解码')
  }
}

function htmlEncode(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function htmlDecode(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/* ---------- 乱码修复 ---------- */

/** Windows-1252 在 0x80–0x9F 区间有字符，而 Latin-1 没有；乱码里两种都可能出现。 */
const CP1252_EXTRA: Record<string, number> = {
  '\u20ac': 0x80,
  '\u201a': 0x82,
  '\u0192': 0x83,
  '\u201e': 0x84,
  '\u2026': 0x85,
  '\u2020': 0x86,
  '\u2021': 0x87,
  '\u02c6': 0x88,
  '\u2030': 0x89,
  '\u0160': 0x8a,
  '\u2039': 0x8b,
  '\u0152': 0x8c,
  '\u017d': 0x8e,
  '\u2018': 0x91,
  '\u2019': 0x92,
  '\u201c': 0x93,
  '\u201d': 0x94,
  '\u2022': 0x95,
  '\u2013': 0x96,
  '\u2014': 0x97,
  '\u02dc': 0x98,
  '\u2122': 0x99,
  '\u0161': 0x9a,
  '\u203a': 0x9b,
  '\u0153': 0x9c,
  '\u017e': 0x9e,
  '\u0178': 0x9f
}

/** 把字符串按 Latin-1 / Windows-1252 还原成字节；含无法映射的字符时返回 null。 */
function latin1Bytes(text: string): Uint8Array | null {
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= 0xff) {
      bytes[index] = code
      continue
    }
    const mapped = CP1252_EXTRA[text[index]!]
    if (mapped === undefined) return null
    bytes[index] = mapped
  }
  return bytes
}

function decodeStrict(bytes: Uint8Array, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** GBK 双字节到字符的反查表。TextDecoder 只能解码不能编码，这张表懒加载一次。 */
let gbkPairs: Map<string, number[]> | null = null

function gbkReverse(): Map<string, number[]> | null {
  if (gbkPairs) return gbkPairs
  try {
    const decoder = new TextDecoder('gbk', { fatal: true })
    const map = new Map<string, number[]>()
    for (let lead = 0x81; lead <= 0xfe; lead += 1) {
      for (let trail = 0x40; trail <= 0xfe; trail += 1) {
        if (trail === 0x7f) continue
        let char: string
        try {
          char = decoder.decode(Uint8Array.of(lead, trail))
        } catch {
          continue
        }
        if (char.length !== 1) continue
        const pair = (lead << 8) | trail
        const list = map.get(char)
        if (list) list.push(pair)
        else map.set(char, [pair])
      }
    }
    gbkPairs = map
    return map
  } catch {
    // 没有 GBK 解码器（极少数裁剪过的运行时）时不提供 GBK 相关候选。
    return null
  }
}

function gbkBytes(text: string): Uint8Array | null {
  const map = gbkReverse()
  if (!map) return null
  const out: number[] = []
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x7f) {
      out.push(code)
      continue
    }
    const pairs = map.get(char)
    if (!pairs || pairs.length === 0) return null
    const pair = pairs[0]!
    out.push(pair >> 8, pair & 0xff)
  }
  return Uint8Array.from(out)
}

/**
 * 乱码修复：把常见的几种「字节被按错误编码解读」的文本还原出来，全部列成候选。
 *
 * 不做自动判断谁对谁错 —— 有时两种解码都说得通，摆出来让人看最稳。
 */
function fixMojibake(text: string): string {
  if (!text.trim()) fail('请输入要修复的文本')
  if (text.includes('\uFFFD') || text.includes('锟斤拷')) {
    return [
      '文本里有替换字符（\uFFFD 或 锟斤拷），原始字节已经丢失，无法还原。',
      '只能从原始来源重新拿一份未损坏的文本。'
    ].join('\n')
  }

  const candidates: { label: string; value: string }[] = []
  const add = (label: string, value: string | null): void => {
    if (!value || value === text) return
    if (value.includes('\uFFFD')) return
    if (candidates.some((entry) => entry.value === value)) return
    candidates.push({ label, value })
  }

  const raw = latin1Bytes(text)
  if (raw) {
    add('UTF-8 字节被当作 Latin-1 / Windows-1252 读', decodeStrict(raw, 'utf-8'))
    add('GBK 字节被当作 Latin-1 / Windows-1252 读', decodeStrict(raw, 'gbk'))
  }
  const gbk = gbkBytes(text)
  if (gbk) add('UTF-8 字节被当作 GBK 读', decodeStrict(gbk, 'utf-8'))

  if (candidates.length === 0) {
    return '没有识别到常见乱码。原文可能不是乱码，或者已经损坏到无法恢复。'
  }
  return candidates.map((entry) => `【${entry.label}】\n${entry.value}`).join('\n\n')
}

function splitWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9\u4e00-\u9fff]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function toCamel(words: string[]): string {
  return words
    .map((word, index) => {
      const lower = word.toLowerCase()
      return index === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join('')
}

function yamlScalar(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const text = String(value)
  if (text === '' || /[:#{}[\],&*?|<>=!%@`]/.test(text) || /^\s|\s$/.test(text)) {
    return JSON.stringify(text)
  }
  return text
}

function toYaml(value: unknown, indent = 0): string {
  const pad = '  '.repeat(indent)
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`
    return value
      .map((item) => {
        if (item !== null && typeof item === 'object') {
          const nested = toYaml(item, indent + 1)
          return `${pad}-\n${nested}`
        }
        return `${pad}- ${yamlScalar(item)}`
      })
      .join('\n')
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return `${pad}{}`
    return entries
      .map(([key, item]) => {
        if (item !== null && typeof item === 'object') {
          return `${pad}${key}:\n${toYaml(item, indent + 1)}`
        }
        return `${pad}${key}: ${yamlScalar(item)}`
      })
      .join('\n')
  }
  return `${pad}${yamlScalar(value)}`
}

function parseYamlScalar(raw: string): unknown {
  const text = raw.trim()
  if (text === 'null' || text === '~' || text === '') return null
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^-?\d+$/.test(text)) return Number(text)
  if (/^-?\d+\.\d+$/.test(text)) return Number(text)
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    return text.slice(1, -1)
  }
  return text
}

function parseYaml(text: string): unknown {
  const lines = text.replace(/\t/g, '  ').split(/\r?\n/)
  const useful = lines
    .map((line, index) => ({ line, index }))
    .filter((item) => item.line.trim() && !item.line.trim().startsWith('#'))
  if (useful.length === 0) fail('请输入 YAML')

  type Frame = { indent: number; value: unknown }
  const root: { value: unknown } = { value: null }
  const stack: Frame[] = []

  const ensureContainer = (indent: number, asArray: boolean): unknown => {
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (!parent) {
      if (root.value === null) root.value = asArray ? [] : {}
      return root.value
    }
    return parent.value
  }

  for (const item of useful) {
    const indent = item.line.match(/^ */)?.[0].length ?? 0
    const body = item.line.trim()
    if (body.startsWith('- ')) {
      let container = ensureContainer(indent, true)
      if (
        container &&
        typeof container === 'object' &&
        !Array.isArray(container) &&
        Object.keys(container as object).length === 0
      ) {
        const parent = stack[stack.length - 1]
        const list: unknown[] = []
        const owner = (stack[stack.length - 2]?.value ?? root.value) as Record<
          string,
          unknown
        > | null
        if (owner && typeof owner === 'object' && !Array.isArray(owner)) {
          for (const [name, value] of Object.entries(owner)) {
            if (value === container) owner[name] = list
          }
        }
        if (parent && parent.value === container) parent.value = list
        if (root.value === container) root.value = list
        container = list
      }
      if (!Array.isArray(container)) fail(`第 ${item.index + 1} 行的列表位置不对`)
      const rest = body.slice(2)
      if (rest.includes(': ') || rest.endsWith(':')) {
        const obj: Record<string, unknown> = {}
        container.push(obj)
        stack.push({ indent, value: obj })
        const colon = rest.indexOf(':')
        const key = rest.slice(0, colon).trim()
        const value = rest.slice(colon + 1).trim()
        obj[key] = value ? parseYamlScalar(value) : {}
        if (!value) stack.push({ indent: indent + 2, value: obj[key] })
      } else {
        container.push(parseYamlScalar(rest))
      }
      continue
    }
    const colon = body.indexOf(':')
    if (colon <= 0) fail(`第 ${item.index + 1} 行不是键值`)
    const key = body.slice(0, colon).trim()
    const value = body.slice(colon + 1).trim()
    const container = ensureContainer(indent, false)
    if (Array.isArray(container) || container === null || typeof container !== 'object') {
      fail(`第 ${item.index + 1} 行不能写到这里`)
    }
    const obj = container as Record<string, unknown>
    if (!value) {
      obj[key] = {}
      stack.push({ indent, value: obj[key] })
    } else if (value === '[]') {
      obj[key] = []
    } else {
      obj[key] = parseYamlScalar(value)
    }
  }
  return root.value
}

function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) fail('TOML 没有 null')
  if (Array.isArray(value)) {
    if (value.some((item) => item !== null && typeof item === 'object')) {
      fail('TOML 这一版只转换标量数组')
    }
    return `[${value.map((item) => tomlValue(item)).join(', ')}]`
  }
  fail('TOML 这一版不支持这种值')
}

function toToml(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('JSON 转 TOML 需要一个对象')
  }
  const lines: string[] = []
  const tables: [string, Record<string, unknown>][] = []
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      tables.push([key, item as Record<string, unknown>])
    } else {
      lines.push(`${key} = ${tomlValue(item)}`)
    }
  }
  for (const [name, table] of tables) {
    lines.push('', `[${name}]`)
    for (const [key, item] of Object.entries(table)) {
      if (item !== null && typeof item === 'object') fail('TOML 这一版只展开一层表')
      lines.push(`${key} = ${tomlValue(item)}`)
    }
  }
  return lines.join('\n').trim()
}

function parseToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  let current = root
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const table = line.match(/^\[([A-Za-z0-9_.-]+)\]$/)
    if (table) {
      const name = table[1]!
      const next: Record<string, unknown> = {}
      root[name] = next
      current = next
      continue
    }
    const eq = line.indexOf('=')
    if (eq <= 0) fail(`第 ${index + 1} 行不是键值`)
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    current[key] = parseTomlValue(value, index + 1)
  }
  return root
}

function parseTomlValue(raw: string, line: number): unknown {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+$/.test(raw) || /^-?\d+\.\d+$/.test(raw)) return Number(raw)
  if (raw.startsWith('"') && raw.endsWith('"')) return JSON.parse(raw) as unknown
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1)
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map((item) => parseTomlValue(item.trim(), line))
  }
  fail(`第 ${line} 行的值无法识别`)
}

function tsType(value: unknown, name: string, bag: string[]): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    if (value.length === 0) return 'unknown[]'
    const inner = [...new Set(value.map((item) => tsType(item, name, bag)))]
    return inner.length === 1 ? `${inner[0]}[]` : `(${inner.join(' | ')})[]`
  }
  if (typeof value === 'object') {
    const typeName = name.replace(/[^A-Za-z0-9]/g, '') || 'Item'
    const fields = Object.entries(value as Record<string, unknown>).map(([key, item]) => {
      const safe = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? key : JSON.stringify(key)
      return `  ${safe}: ${tsType(item, key, bag)}`
    })
    bag.push(`export interface ${typeName} {\n${fields.join('\n')}\n}`)
    return typeName
  }
  return typeof value
}

function jsonToTs(text: string): string {
  const value = parseJson(text)
  const bag: string[] = []
  const root = tsType(value, 'Root', bag)
  if (bag.length === 0) return `export type Root = ${root}`
  return bag.reverse().join('\n\n')
}

function decodeJwtPart(part: string): unknown {
  const padded = part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4)
  return parseJson(decodeBase64(padded))
}

function parseTime(text: string): Date {
  const raw = text.trim()
  if (!raw) return new Date()
  if (/^\d{10}$/.test(raw)) return new Date(Number(raw) * 1000)
  if (/^\d{13}$/.test(raw)) return new Date(Number(raw))
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) fail('时间无法识别')
  return date
}

function formatTime(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return [
    `秒：${Math.floor(date.getTime() / 1000)}`,
    `毫秒：${date.getTime()}`,
    `本地：${local}`,
    `ISO 8601：${date.toISOString()}`
  ].join('\n')
}

function ulid(): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  let time = Date.now()
  let out = ''
  for (let i = 0; i < 10; i += 1) {
    out = alphabet[time % 32] + out
    time = Math.floor(time / 32)
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  for (let i = 0; i < 16; i += 1) out += alphabet[bytes[i]! % 32]
  return out
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const [range, stepRaw] = part.split('/')
    const step = stepRaw ? Number(stepRaw) : 1
    if (!Number.isInteger(step) || step <= 0) fail('Cron 步长无效')
    let start = min
    let end = max
    if (range !== '*') {
      const bits = range!.split('-')
      start = Number(bits[0])
      end = bits[1] === undefined ? start : Number(bits[1])
    }
    if (![start, end].every((n) => Number.isInteger(n) && n >= min && n <= max) || start > end) {
      fail('Cron 字段超出范围')
    }
    for (let n = start; n <= end; n += step) values.add(n)
  }
  return values
}

function nextCron(expr: string, count = 5): string[] {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) fail('Cron 需要五段：分 时 日 月 周')
  const minutes = parseCronField(fields[0]!, 0, 59)
  const hours = parseCronField(fields[1]!, 0, 23)
  const days = parseCronField(fields[2]!, 1, 31)
  const months = parseCronField(fields[3]!, 1, 12)
  const weeks = parseCronField(fields[4]!, 0, 6)
  const found: string[] = []
  const cursor = new Date()
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  for (let i = 0; i < 366 * 24 * 60 && found.length < count; i += 1) {
    if (
      minutes.has(cursor.getMinutes()) &&
      hours.has(cursor.getHours()) &&
      days.has(cursor.getDate()) &&
      months.has(cursor.getMonth() + 1) &&
      weeks.has(cursor.getDay())
    ) {
      found.push(formatTime(cursor).split('\n')[2]!.replace('本地：', ''))
    }
    cursor.setMinutes(cursor.getMinutes() + 1)
  }
  if (found.length === 0) fail('一年内没有下一次运行时间')
  return found
}

function parseCurl(text: string): {
  method: string
  url: string
  headers: Record<string, string>
  body: string | null
} {
  const tokens = text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  if (tokens[0] !== 'curl') fail('请输入以 curl 开头的命令')
  let method = 'GET'
  let url = ''
  const headers: Record<string, string> = {}
  let body: string | null = null
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!.replace(/^['"]|['"]$/g, '')
    if (token === '-X' || token === '--request') {
      method = (tokens[++i] ?? 'GET').replace(/^['"]|['"]$/g, '').toUpperCase()
    } else if (token === '-H' || token === '--header') {
      const header = (tokens[++i] ?? '').replace(/^['"]|['"]$/g, '')
      const colon = header.indexOf(':')
      if (colon > 0) headers[header.slice(0, colon).trim()] = header.slice(colon + 1).trim()
    } else if (token === '-d' || token === '--data' || token === '--data-raw') {
      body = (tokens[++i] ?? '').replace(/^['"]|['"]$/g, '')
      if (method === 'GET') method = 'POST'
    } else if (!token.startsWith('-') && !url) {
      url = token
    }
  }
  if (!url) fail('没有找到请求地址')
  return { method, url, headers, body }
}

function curlToCode(text: string): string {
  const req = parseCurl(text)
  const headerLit = JSON.stringify(req.headers, null, 2)
  const bodyLit = req.body === null ? '' : `,\n  body: ${JSON.stringify(req.body)}`
  const fetchCode = `await fetch(${JSON.stringify(req.url)}, {\n  method: ${JSON.stringify(req.method)},\n  headers: ${headerLit}${bodyLit}\n})`
  const axiosCode = `await axios({\n  method: ${JSON.stringify(req.method.toLowerCase())},\n  url: ${JSON.stringify(req.url)},\n  headers: ${headerLit}${req.body === null ? '' : `,\n  data: ${JSON.stringify(req.body)}`}\n})`
  const pyHeaders = JSON.stringify(req.headers)
  const py = `requests.request(${JSON.stringify(req.method)}, ${JSON.stringify(req.url)}, headers=${pyHeaders}${req.body === null ? '' : `, data=${JSON.stringify(req.body)}`})`
  return [`// fetch`, fetchCode, '', `// axios`, axiosCode, '', `# requests`, py].join('\n')
}

function parseColor(text: string): { r: number; g: number; b: number } {
  const raw = text.trim()
  const hex = raw.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const value = hex[1]!
    const full =
      value.length === 3
        ? value
            .split('')
            .map((ch) => ch + ch)
            .join('')
        : value
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16)
    }
  }
  const rgb = raw.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) }
  fail('颜色无法识别，可用 #22d3ee 或 rgb(34, 211, 238)')
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rr = r / 255
  const gg = g / 255
  const bb = b / 255
  const max = Math.max(rr, gg, bb)
  const min = Math.min(rr, gg, bb)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l: Math.round(l * 100) }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rr) h = (gg - bb) / d + (gg < bb ? 6 : 0)
  else if (max === gg) h = (bb - rr) / d + 2
  else h = (rr - gg) / d + 4
  return { h: Math.round(h * 60), s: Math.round(s * 100), l: Math.round(l * 100) }
}

function cidrInfo(text: string): string {
  const match = text.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/)
  if (!match) fail('请输入 IPv4 CIDR，例如 192.168.1.0/24')
  const parts = match[1]!.split('.').map(Number)
  const prefix = Number(match[2])
  if (parts.some((n) => n > 255) || prefix > 32) fail('CIDR 超出范围')
  const ip = parts.reduce((sum, n) => (sum << 8) + n, 0) >>> 0
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  const network = (ip & mask) >>> 0
  const broadcast = (network | (~mask >>> 0)) >>> 0
  const toIp = (n: number): string =>
    [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
  const hosts = prefix >= 31 ? 0 : broadcast - network - 1
  return [
    `网络：${toIp(network)}`,
    `广播：${toIp(broadcast)}`,
    `掩码：${toIp(mask)}`,
    `可用主机：${hosts}`
  ].join('\n')
}

function chmodConvert(text: string): string {
  const raw = text.trim()
  if (/^[0-7]{3}$/.test(raw)) {
    const bits = raw.split('').map(Number)
    const rwx = bits
      .map((n) => `${n & 4 ? 'r' : '-'}${n & 2 ? 'w' : '-'}${n & 1 ? 'x' : '-'}`)
      .join('')
    return `${raw} → ${rwx}`
  }
  if (/^[rwx-]{9}$/.test(raw)) {
    const num = [0, 3, 6]
      .map((start) => {
        const slice = raw.slice(start, start + 3)
        return (slice[0] === 'r' ? 4 : 0) + (slice[1] === 'w' ? 2 : 0) + (slice[2] === 'x' ? 1 : 0)
      })
      .join('')
    return `${raw} → ${num}`
  }
  fail('请输入 755 或 rwxr-xr-x')
}

function moneyConvert(text: string): string {
  const raw = text.trim().replace(/,/g, '')
  if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) fail('请输入金额，最多两位小数')
  const negative = raw.startsWith('-')
  const [yuanRaw, fenRaw = ''] = raw.replace('-', '').split('.')
  const fen = Number(yuanRaw) * 100 + Number((fenRaw + '00').slice(0, 2))
  const digits = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖']
  const units = ['', '拾', '佰', '仟']
  const sections = ['', '万', '亿']
  const yuan = Math.floor(fen / 100)
  const jiao = Math.floor((fen % 100) / 10)
  const cent = fen % 10
  const sectionText = (n: number): string => {
    let out = ''
    let zero = false
    for (let i = 0; i < 4; i += 1) {
      const d = Math.floor(n / 10 ** (3 - i)) % 10
      if (d === 0) zero = out.length > 0
      else {
        if (zero) out += '零'
        out += digits[d]! + units[3 - i]
        zero = false
      }
    }
    return out
  }
  let chinese = ''
  let rest = yuan
  for (let i = 0; rest > 0 && i < sections.length; i += 1) {
    const part = rest % 10000
    if (part) chinese = sectionText(part) + sections[i] + chinese
    rest = Math.floor(rest / 10000)
  }
  if (!chinese) chinese = '零'
  chinese += '元'
  if (jiao === 0 && cent === 0) chinese += '整'
  else {
    if (jiao) chinese += digits[jiao] + '角'
    if (cent) chinese += digits[cent] + '分'
  }
  return [
    `元：${negative ? '-' : ''}${(fen / 100).toFixed(2)}`,
    `分：${negative ? '-' : ''}${fen}`,
    `大写：${negative ? '负' : ''}${chinese}`
  ].join('\n')
}

function toHalf(text: string): string {
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/，/g, ',')
    .replace(/。/g, '.')
    .replace(/；/g, ';')
    .replace(/：/g, ':')
    .replace(/？/g, '?')
    .replace(/！/g, '!')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
}

function toFull(text: string): string {
  return text
    .replace(/[\u0021-\u007E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
    .replace(/ /g, '\u3000')
}

function maskText(text: string): string {
  return text
    .replace(/\b1\d{10}\b/g, (item) => `${item.slice(0, 3)}****${item.slice(7)}`)
    .replace(/\b\d{17}[\dXx]\b/g, (item) => `${item.slice(0, 4)}**********${item.slice(14)}`)
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      (item) => `${item[0]}***${item.slice(item.indexOf('@'))}`
    )
}

function diffLines(left: string, right: string): string {
  const a = left.split(/\r?\n/)
  const b = right.split(/\r?\n/)
  const max = Math.max(a.length, b.length)
  const lines: string[] = []
  for (let i = 0; i < max; i += 1) {
    const l = a[i]
    const r = b[i]
    if (l === r) lines.push(`  ${l ?? ''}`)
    else {
      if (l !== undefined) lines.push(`- ${l}`)
      if (r !== undefined) lines.push(`+ ${r}`)
    }
  }
  return lines.join('\n')
}

export function runTextTool(id: TextToolId, input: TextToolInput): TextToolResult {
  const text = input.text
  switch (id) {
    case 'json-format':
      return { output: JSON.stringify(parseJson(text), null, 2) }
    case 'json-minify':
      return { output: JSON.stringify(parseJson(text)) }
    case 'json-yaml':
      return { output: toYaml(parseJson(text)) }
    case 'yaml-json':
      return { output: JSON.stringify(parseYaml(text), null, 2) }
    case 'json-toml':
      return { output: toToml(parseJson(text)) }
    case 'toml-json':
      return { output: JSON.stringify(parseToml(text), null, 2) }
    case 'json-ts':
      return { output: jsonToTs(text) }
    case 'xml-format':
      return { output: formatXmlDocument(parseXml(text)) }
    case 'xml-minify':
      return { output: minifyXmlDocument(parseXml(text)) }
    case 'base64-encode':
      return { output: encodeBase64(text) }
    case 'base64-decode':
      return { output: decodeBase64(text) }
    case 'url-encode':
      return { output: encodeURIComponent(text) }
    case 'url-decode':
      try {
        return { output: decodeURIComponent(text) }
      } catch {
        fail('URL 无法解码')
      }
      break
    case 'html-encode':
      return { output: htmlEncode(text) }
    case 'html-decode':
      return { output: htmlDecode(text) }
    case 'encoding-fix':
      return { output: fixMojibake(text) }
    case 'case-convert': {
      const words = splitWords(text)
      if (words.length === 0) fail('请输入要转换的名字')
      return {
        output: [
          `camelCase：${toCamel(words)}`,
          `PascalCase：${words.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join('')}`,
          `snake_case：${words.map((word) => word.toLowerCase()).join('_')}`,
          `kebab-case：${words.map((word) => word.toLowerCase()).join('-')}`
        ].join('\n')
      }
    }
    case 'text-count':
      return {
        output: [
          `字符数：${[...text].length}`,
          `UTF-8 字节：${utf8Bytes(text)}`,
          `行数：${text ? text.split(/\r?\n/).length : 0}`
        ].join('\n')
      }
    case 'width-convert':
      return { output: `半角：\n${toHalf(text)}\n\n全角：\n${toFull(toHalf(text))}` }
    case 'mask-text':
      return { output: maskText(text) }
    case 'text-diff':
      return { output: diffLines(text, input.extra ?? '') }
    case 'regex-test': {
      const pattern = input.extra ?? ''
      if (!pattern) fail('请输入正则')
      let regex: RegExp
      try {
        regex = new RegExp(pattern, 'g')
      } catch (error) {
        fail(error instanceof Error ? error.message : '正则无效')
      }
      const hits = [...text.matchAll(regex)].map((item, index) => `${index + 1}. ${item[0]}`)
      return { output: hits.length ? hits.join('\n') : '没有命中' }
    }
    case 'timestamp':
      return { output: formatTime(parseTime(text)) }
    case 'uuid':
      return { output: `UUID：${crypto.randomUUID()}\nULID：${ulid()}` }
    case 'jwt-decode': {
      const parts = text.trim().split('.')
      if (parts.length < 2) fail('JWT 至少要有 header 和 payload')
      return {
        output: JSON.stringify(
          { header: decodeJwtPart(parts[0]!), payload: decodeJwtPart(parts[1]!) },
          null,
          2
        )
      }
    }
    case 'cron-next':
      return { output: nextCron(text).join('\n') }
    case 'curl-fetch':
      return { output: curlToCode(text) }
    case 'color-convert': {
      const { r, g, b } = parseColor(text)
      const hex = `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`
      const hsl = rgbToHsl(r, g, b)
      return {
        output: `HEX：${hex}\nRGB：rgb(${r}, ${g}, ${b})\nHSL：hsl(${hsl.h}, ${hsl.s}%, ${hsl.l}%)`
      }
    }
    case 'cidr-info':
      return { output: cidrInfo(text) }
    case 'chmod-convert':
      return { output: chmodConvert(text) }
    case 'money-convert':
      return { output: moneyConvert(text) }
    default:
      fail('未知工具')
  }
}
