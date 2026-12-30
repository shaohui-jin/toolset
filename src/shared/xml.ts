/**
 * XML 解析、索引与查看用的纯函数。
 *
 * 自己写一个轻量解析器：不引依赖，报错带行列号，不做 DTD / 外部实体展开；
 * 命名空间只记录前缀 → URI 的绑定（前缀原样保留），供 XPath 与 XSD 校验使用。
 */

export const MAX_XML_NODES = 200_000

export class XmlParseError extends Error {
  readonly line: number
  readonly column: number

  constructor(message: string, line: number, column: number) {
    super(`第 ${line} 行第 ${column} 列：${message}`)
    this.name = 'XmlParseError'
    this.line = line
    this.column = column
  }
}

export interface XmlAttribute {
  name: string
  value: string
  /** xmlns / xmlns:前缀 声明；前缀原样保留。 */
  namespace: boolean
}

export interface XmlElement {
  type: 'element'
  name: string
  attributes: XmlAttribute[]
  children: XmlNode[]
  /** 当前作用域内生效的命名空间绑定（含从祖先继承的），key 为空串表示默认命名空间。 */
  namespaces: Record<string, string>
  line: number
  column: number
}

export interface XmlText {
  type: 'text'
  value: string
}

export interface XmlCdata {
  type: 'cdata'
  value: string
}

export interface XmlComment {
  type: 'comment'
  value: string
}

export interface XmlPi {
  type: 'pi'
  target: string
  value: string
}

export type XmlNode = XmlElement | XmlText | XmlCdata | XmlComment | XmlPi

export interface XmlDeclaration {
  version: string
  encoding: string | null
  standalone: string | null
}

export interface XmlDocument {
  declaration: XmlDeclaration | null
  prolog: XmlNode[]
  root: XmlElement
  epilog: XmlNode[]
  elementCount: number
  nodeCount: number
}

const NAME_START = /^[A-Za-z_:\u00c0-\uffff]$/
const NAME_PATTERN = /^[A-Za-z_:\u00c0-\uffff][A-Za-z0-9_.:\-\u00b7\u00c0-\uffff]*$/
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace'

function parseDeclaration(raw: string, line: number, column: number): XmlDeclaration {
  const pick = (key: string): string | null => {
    const match = new RegExp(`\\b${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(raw)
    return match ? (match[1] ?? match[2] ?? '') : null
  }
  const version = pick('version')
  if (!version) throw new XmlParseError('XML 声明缺少 version', line, column)
  return {
    version,
    encoding: pick('encoding'),
    standalone: pick('standalone')
  }
}

class Parser {
  private index = 0
  private line = 1
  private column = 1
  private nodeCount = 0
  private elementCount = 0

  private readonly text: string

  constructor(text: string) {
    this.text = text
  }

  parseDocument(): XmlDocument {
    this.skipWhitespace()
    let declaration: XmlDeclaration | null = null
    if (this.startsWith('<?xml') && /[\s?]/.test(this.peek(5))) {
      const line = this.line
      const column = this.column
      this.consume(5)
      const end = this.text.indexOf('?>', this.index)
      if (end < 0) throw this.error('XML 声明未闭合')
      const raw = this.text.slice(this.index, end)
      this.consume(end - this.index + 2)
      declaration = parseDeclaration(raw, line, column)
    }

    const prolog: XmlNode[] = []
    while (true) {
      this.skipWhitespace()
      if (this.eof()) throw this.error('缺少根元素')
      if (this.startsWith('<!--')) {
        prolog.push(this.parseComment())
        continue
      }
      if (this.startsWith('<?')) {
        prolog.push(this.parsePi())
        continue
      }
      if (this.startsWith('<!DOCTYPE')) {
        this.skipDoctype()
        continue
      }
      if (this.peek() === '<') break
      throw this.error('根元素之前存在多余文本')
    }

    const root = this.parseElement({ xml: XML_NAMESPACE })
    const epilog: XmlNode[] = []
    while (true) {
      this.skipWhitespace()
      if (this.eof()) break
      if (this.startsWith('<!--')) {
        epilog.push(this.parseComment())
        continue
      }
      if (this.startsWith('<?')) {
        epilog.push(this.parsePi())
        continue
      }
      throw this.error('根元素之后不能再有内容')
    }

    return {
      declaration,
      prolog,
      root,
      epilog,
      elementCount: this.elementCount,
      nodeCount: this.nodeCount
    }
  }

  private error(message: string, line = this.line, column = this.column): XmlParseError {
    return new XmlParseError(message, line, column)
  }

  private eof(): boolean {
    return this.index >= this.text.length
  }

  private peek(offset = 0): string {
    return this.text[this.index + offset] ?? ''
  }

  private startsWith(token: string): boolean {
    return this.text.startsWith(token, this.index)
  }

  private consume(count = 1): string {
    const chunk = this.text.slice(this.index, this.index + count)
    for (const ch of chunk) {
      if (ch === '\n') {
        this.line++
        this.column = 1
      } else {
        this.column++
      }
    }
    this.index += chunk.length
    return chunk
  }

  private expect(token: string, what: string): void {
    if (!this.startsWith(token)) {
      throw this.error(`${what}：期望 ${JSON.stringify(token)}`)
    }
    this.consume(token.length)
  }

  private skipWhitespace(): void {
    while (!this.eof() && /\s/.test(this.peek())) this.consume(1)
  }

  private addNode(): void {
    this.nodeCount++
    if (this.nodeCount > MAX_XML_NODES) {
      throw this.error(`节点数超过上限 ${MAX_XML_NODES}，暂不解析`)
    }
  }

  private readName(what: string): string {
    const line = this.line
    const column = this.column
    let name = ''
    while (!this.eof()) {
      const ch = this.peek()
      if (ch === '' || /[\s<>/="']/.test(ch)) break
      name += ch
      this.consume(1)
    }
    if (!name) throw this.error(`缺少${what}名称`)
    if (!NAME_START.test(name[0]!) || !NAME_PATTERN.test(name)) {
      throw this.error(`${what}名称不合法：${name}`, line, column)
    }
    return name
  }

  private decodeEntities(raw: string, line: number, column: number): string {
    if (!raw.includes('&')) return raw
    let out = ''
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!
      if (ch !== '&') {
        out += ch
        continue
      }
      const semi = raw.indexOf(';', i + 1)
      if (semi < 0) throw this.error('实体引用缺少分号', line, column)
      const entity = raw.slice(i + 1, semi)
      let decoded: string | null = null
      if (entity === 'lt') decoded = '<'
      else if (entity === 'gt') decoded = '>'
      else if (entity === 'amp') decoded = '&'
      else if (entity === 'quot') decoded = '"'
      else if (entity === 'apos') decoded = "'"
      else if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16)
        if (Number.isInteger(code) && isValidCodePoint(code)) decoded = String.fromCodePoint(code)
      } else if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10)
        if (Number.isInteger(code) && isValidCodePoint(code)) decoded = String.fromCodePoint(code)
      }
      if (decoded === null) throw this.error(`不支持的实体 &${entity};`, line, column)
      out += decoded
      i = semi
    }
    return out
  }

  private parseComment(): XmlComment {
    this.consume(4)
    const end = this.text.indexOf('-->', this.index)
    if (end < 0) throw this.error('注释未闭合')
    const value = this.text.slice(this.index, end)
    this.consume(end - this.index + 3)
    this.addNode()
    return { type: 'comment', value }
  }

  private parsePi(): XmlPi {
    this.expect('<?', '处理指令')
    const target = this.readName('处理指令')
    const end = this.text.indexOf('?>', this.index)
    if (end < 0) throw this.error('处理指令未闭合')
    const value = this.text.slice(this.index, end).trim()
    this.consume(end - this.index + 2)
    this.addNode()
    return { type: 'pi', target, value }
  }

  private skipDoctype(): void {
    this.expect('<!DOCTYPE', 'DOCTYPE')
    let bracketDepth = 0
    let quote = ''
    while (!this.eof()) {
      const ch = this.peek()
      if (quote) {
        if (ch === quote) quote = ''
        this.consume(1)
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        this.consume(1)
        continue
      }
      if (ch === '[') {
        bracketDepth++
        this.consume(1)
        continue
      }
      if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1)
        this.consume(1)
        continue
      }
      if (ch === '>' && bracketDepth === 0) {
        this.consume(1)
        return
      }
      this.consume(1)
    }
    throw this.error('DOCTYPE 未闭合')
  }

  private parseCdata(): XmlCdata {
    this.consume(9)
    const end = this.text.indexOf(']]>', this.index)
    if (end < 0) throw this.error('CDATA 未闭合')
    const value = this.text.slice(this.index, end)
    this.consume(end - this.index + 3)
    this.addNode()
    return { type: 'cdata', value }
  }

  private parseElement(parentNamespaces: Record<string, string>): XmlElement {
    const line = this.line
    const column = this.column
    this.expect('<', '元素开始')
    const name = this.readName('元素')
    const attributes: XmlAttribute[] = []
    const namespaces: Record<string, string> = { ...parentNamespaces }
    const seen = new Set<string>()
    let selfClosing = false

    while (true) {
      this.skipWhitespace()
      if (this.eof()) throw this.error(`标签 <${name}> 未闭合`, line, column)
      if (this.startsWith('/>')) {
        this.consume(2)
        selfClosing = true
        break
      }
      if (this.startsWith('>')) {
        this.consume(1)
        break
      }
      const attrLine = this.line
      const attrColumn = this.column
      const attrName = this.readName('属性')
      if (seen.has(attrName)) throw this.error(`属性重复：${attrName}`, attrLine, attrColumn)
      seen.add(attrName)
      this.skipWhitespace()
      if (!this.startsWith('=')) throw this.error(`属性 ${attrName} 缺少 =`, attrLine, attrColumn)
      this.consume(1)
      this.skipWhitespace()
      const quote = this.peek()
      if (quote !== '"' && quote !== "'") {
        throw this.error(`属性 ${attrName} 的值需要用引号包裹`, attrLine, attrColumn)
      }
      this.consume(1)
      const valueEnd = this.text.indexOf(quote, this.index)
      if (valueEnd < 0) throw this.error(`属性 ${attrName} 的值未闭合`, attrLine, attrColumn)
      const rawValue = this.text.slice(this.index, valueEnd)
      this.consume(valueEnd - this.index + 1)
      if (rawValue.includes('<')) {
        throw this.error(`属性 ${attrName} 的值不能包含 <`, attrLine, attrColumn)
      }
      const value = this.decodeEntities(rawValue, attrLine, attrColumn)
      const isNs = attrName === 'xmlns' || attrName.startsWith('xmlns:')
      attributes.push({ name: attrName, value, namespace: isNs })
      if (isNs) {
        const prefix = attrName === 'xmlns' ? '' : attrName.slice(6)
        namespaces[prefix] = value
      }
    }

    this.addNode()
    this.elementCount++
    const element: XmlElement = {
      type: 'element',
      name,
      attributes,
      children: [],
      namespaces,
      line,
      column
    }
    if (selfClosing) return element

    while (true) {
      if (this.eof()) throw this.error(`标签 <${name}> 未闭合`, line, column)
      if (this.startsWith('</')) {
        const closeLine = this.line
        const closeColumn = this.column
        this.consume(2)
        const closeName = this.readName('结束标签')
        this.skipWhitespace()
        if (!this.startsWith('>')) throw this.error('结束标签缺少 >')
        this.consume(1)
        if (closeName !== name) {
          throw this.error(
            `结束标签 </${closeName}> 与开始标签 <${name}> 不匹配`,
            closeLine,
            closeColumn
          )
        }
        return element
      }
      if (this.startsWith('<!--')) {
        element.children.push(this.parseComment())
        continue
      }
      if (this.startsWith('<![CDATA[')) {
        element.children.push(this.parseCdata())
        continue
      }
      if (this.startsWith('<?')) {
        element.children.push(this.parsePi())
        continue
      }
      if (this.startsWith('<!')) throw this.error('元素内不支持 DOCTYPE 或声明')
      if (this.startsWith('<')) {
        element.children.push(this.parseElement(namespaces))
        continue
      }
      const textLine = this.line
      const textColumn = this.column
      const next = this.text.indexOf('<', this.index)
      const end = next < 0 ? this.text.length : next
      const raw = this.text.slice(this.index, end)
      if (raw.length === 0) continue
      this.consume(raw.length)
      const value = this.decodeEntities(raw, textLine, textColumn)
      this.addNode()
      element.children.push({ type: 'text', value })
    }
  }
}

function isValidCodePoint(code: number): boolean {
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
}

/** 解析 XML 文本；失败抛 XmlParseError（message 带行列号）。 */
export function parseXml(input: string): XmlDocument {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  return new Parser(text).parseDocument()
}

/* ---------- 命名空间 / 名称 ---------- */

export function splitQName(name: string): { prefix: string | null; local: string } {
  const index = name.indexOf(':')
  if (index <= 0) return { prefix: null, local: name }
  return { prefix: name.slice(0, index), local: name.slice(index + 1) }
}

/** 元素自身的命名空间 URI；未声明或前缀保留原样时返回空串。 */
export function namespaceUriOf(element: XmlElement): string {
  const { prefix } = splitQName(element.name)
  return element.namespaces[prefix ?? ''] ?? ''
}

/** 属性命名空间：无前缀属性永远没有命名空间；xmlns 声明不算。 */
export function attributeNamespaceUri(element: XmlElement, attribute: XmlAttribute): string {
  if (attribute.namespace) return ''
  const { prefix } = splitQName(attribute.name)
  if (!prefix) return ''
  return element.namespaces[prefix] ?? ''
}

/* ---------- 文本 / 索引 / 路径 ---------- */

/** 元素的所有后代文本（不含注释），文本与 CDATA 按顺序拼接。 */
export function elementText(element: XmlElement): string {
  let out = ''
  for (const child of element.children) {
    if (child.type === 'text' || child.type === 'cdata') out += child.value
    else if (child.type === 'element') out += elementText(child)
  }
  return out
}

export function childElements(element: XmlElement): XmlElement[] {
  return element.children.filter((child): child is XmlElement => child.type === 'element')
}

export interface XmlIndex {
  paths: Map<object, string>
  /** 每个节点 / 属性对应的父元素；根元素的父为 null。 */
  parents: Map<object, XmlElement | null>
  attributes: Map<object, XmlElement>
  elements: XmlElement[]
}

/** 建一次索引：每条路径（/root/item[1]/@id、/root/text()[1]）都唯一，树与搜索结果共用。 */
export function buildXmlIndex(doc: XmlDocument): XmlIndex {
  const paths = new Map<object, string>()
  const parents = new Map<object, XmlElement | null>()
  const attributes = new Map<object, XmlElement>()
  const elements: XmlElement[] = []
  const rootPath = `/${doc.root.name}`
  paths.set(doc.root, rootPath)
  parents.set(doc.root, null)

  const walk = (element: XmlElement, path: string): void => {
    elements.push(element)
    for (const attribute of element.attributes) {
      paths.set(attribute, `${path}/@${attribute.name}`)
      parents.set(attribute, element)
      attributes.set(attribute, element)
    }
    const siblingCounts = new Map<string, number>()
    let textIndex = 0
    let commentIndex = 0
    let piIndex = 0
    for (const child of element.children) {
      if (child.type === 'element') {
        const n = (siblingCounts.get(child.name) ?? 0) + 1
        siblingCounts.set(child.name, n)
        const childPath = `${path}/${child.name}[${n}]`
        paths.set(child, childPath)
        parents.set(child, element)
        walk(child, childPath)
      } else if (child.type === 'text' || child.type === 'cdata') {
        textIndex++
        paths.set(child, `${path}/text()[${textIndex}]`)
        parents.set(child, element)
      } else if (child.type === 'comment') {
        commentIndex++
        paths.set(child, `${path}/comment()[${commentIndex}]`)
        parents.set(child, element)
      } else {
        piIndex++
        paths.set(child, `${path}/processing-instruction()[${piIndex}]`)
        parents.set(child, element)
      }
    }
  }

  walk(doc.root, rootPath)
  return { paths, parents, attributes, elements }
}

/* ---------- 序列化 / 格式化 ---------- */

export function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;')
}

function serializeAttributes(element: XmlElement): string {
  return element.attributes
    .map((attribute) => ` ${attribute.name}="${escapeXmlAttribute(attribute.value)}"`)
    .join('')
}

/** 原样重组一个节点（属性顺序、空白文本保留）。 */
export function serializeXmlNode(node: XmlNode): string {
  if (node.type === 'text') return escapeXmlText(node.value)
  if (node.type === 'cdata') return `<![CDATA[${node.value}]]>`
  if (node.type === 'comment') return `<!--${node.value}-->`
  if (node.type === 'pi') return `<?${node.target}${node.value ? ` ${node.value}` : ''}?>`
  const open = `<${node.name}${serializeAttributes(node)}`
  if (node.children.length === 0) return `${open}/>`
  return `${open}>${node.children.map(serializeXmlNode).join('')}</${node.name}>`
}

function formatElement(element: XmlElement, depth: number): string {
  const pad = '  '.repeat(depth)
  const open = `<${element.name}${serializeAttributes(element)}`
  if (element.children.length === 0) return `${pad}${open}/>`

  const meaningful = element.children.filter(
    (child) => !(child.type === 'text' && child.value.trim() === '')
  )
  const hasText = meaningful.some((child) => child.type === 'text' && child.value.trim() !== '')
  const hasElement = meaningful.some((child) => child.type === 'element')
  if (!hasElement || hasText) {
    return `${pad}${open}>${element.children.map(serializeXmlNode).join('')}</${element.name}>`
  }
  const inner = meaningful
    .map((child) =>
      child.type === 'element'
        ? formatElement(child, depth + 1)
        : `${'  '.repeat(depth + 1)}${serializeXmlNode(child)}`
    )
    .join('\n')
  return `${pad}${open}>\n${inner}\n${pad}</${element.name}>`
}

function compactNode(node: XmlNode): string {
  if (node.type === 'text') return escapeXmlText(node.value)
  if (node.type === 'cdata') return `<![CDATA[${node.value}]]>`
  if (node.type === 'comment') return `<!--${node.value}-->`
  if (node.type === 'pi') return `<?${node.target}${node.value ? ` ${node.value}` : ''}?>`
  const open = `<${node.name}${serializeAttributes(node)}`
  const hasElementChild = node.children.some((child) => child.type === 'element')
  const children: XmlNode[] = []
  for (const child of node.children) {
    if (child.type === 'text') {
      if (hasElementChild) {
        // 元素之间用于排版的纯空白文本去掉
        if (child.value.trim() !== '') children.push(child)
      } else {
        // 叶子元素的文本去掉首尾排版空白
        const trimmed = child.value.trim()
        if (trimmed !== '') children.push({ ...child, value: trimmed })
      }
    } else {
      children.push(child)
    }
  }
  if (children.length === 0) return `${open}/>`
  return `${open}>${children.map(compactNode).join('')}</${node.name}>`
}

/** 压缩输出：去掉排版空白，保留声明、注释与处理指令。 */
export function minifyXmlDocument(doc: XmlDocument): string {
  const parts: string[] = []
  if (doc.declaration) {
    const attrs = [`version="${escapeXmlAttribute(doc.declaration.version)}"`]
    if (doc.declaration.encoding) {
      attrs.push(`encoding="${escapeXmlAttribute(doc.declaration.encoding)}"`)
    }
    if (doc.declaration.standalone) {
      attrs.push(`standalone="${escapeXmlAttribute(doc.declaration.standalone)}"`)
    }
    parts.push(`<?xml ${attrs.join(' ')}?>`)
  }
  for (const node of doc.prolog) parts.push(compactNode(node))
  parts.push(compactNode(doc.root))
  for (const node of doc.epilog) parts.push(compactNode(node))
  return parts.join('')
}

/** 格式化输出（复制用）：保留声明与根外的注释 / 处理指令。 */
export function formatXmlDocument(doc: XmlDocument): string {
  const lines: string[] = []
  if (doc.declaration) {
    const attrs = [`version="${escapeXmlAttribute(doc.declaration.version)}"`]
    if (doc.declaration.encoding) {
      attrs.push(`encoding="${escapeXmlAttribute(doc.declaration.encoding)}"`)
    }
    if (doc.declaration.standalone) {
      attrs.push(`standalone="${escapeXmlAttribute(doc.declaration.standalone)}"`)
    }
    lines.push(`<?xml ${attrs.join(' ')}?>`)
  }
  for (const node of doc.prolog) lines.push(serializeXmlNode(node))
  lines.push(formatElement(doc.root, 0))
  for (const node of doc.epilog) lines.push(serializeXmlNode(node))
  return `${lines.join('\n')}\n`
}

/* ---------- 搜索 ---------- */

export interface XmlSearchMatch {
  path: string
  kind: 'element' | 'attribute' | 'text' | 'cdata' | 'comment'
  label: string
  preview: string
  node: XmlElement | XmlAttribute | XmlNode
}

export interface XmlSearchResult {
  matches: XmlSearchMatch[]
  truncated: boolean
}

function clip(value: string, max = 120): string {
  const single = value.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

function elementSummary(element: XmlElement): string {
  const attrs = element.attributes.map((a) => `${a.name}="${a.value}"`).join(' ')
  if (attrs) return clip(attrs)
  const children = childElements(element)
  if (children.length > 0) return `${children.length} 个子元素`
  const text = elementText(element)
  return text.trim() ? clip(text) : ''
}

/**
 * 搜索标签名、属性名 / 值、文本、注释（不区分大小写），最多 max 条。
 * 纯空白文本节点不参与匹配。
 */
export function searchXml(
  doc: XmlDocument,
  rawQuery: string,
  max = 200,
  index?: XmlIndex
): XmlSearchResult {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return { matches: [], truncated: false }
  const tree = index ?? buildXmlIndex(doc)
  const matches: XmlSearchMatch[] = []
  let truncated = false

  const push = (match: XmlSearchMatch): boolean => {
    if (matches.length >= max) {
      truncated = true
      return false
    }
    matches.push(match)
    return true
  }

  for (const element of tree.elements) {
    if (truncated) break
    const path = tree.paths.get(element) ?? ''
    if (element.name.toLowerCase().includes(query)) {
      if (
        !push({
          path,
          kind: 'element',
          label: element.name,
          preview: elementSummary(element),
          node: element
        })
      ) {
        break
      }
    }
    for (const attribute of element.attributes) {
      if (
        attribute.name.toLowerCase().includes(query) ||
        attribute.value.toLowerCase().includes(query)
      ) {
        const attrPath = tree.paths.get(attribute) ?? path
        if (
          !push({
            path: attrPath,
            kind: 'attribute',
            label: `@${attribute.name}`,
            preview: clip(attribute.value),
            node: attribute
          })
        ) {
          break
        }
      }
    }
    for (const child of element.children) {
      if (truncated) break
      if (child.type === 'text' || child.type === 'cdata' || child.type === 'comment') {
        if (child.value.trim() === '') continue
        if (!child.value.toLowerCase().includes(query)) continue
        const nodePath = tree.paths.get(child) ?? path
        const kind =
          child.type === 'cdata' ? 'cdata' : child.type === 'comment' ? 'comment' : 'text'
        const label =
          child.type === 'cdata' ? 'CDATA' : child.type === 'comment' ? '#comment' : 'text()'
        if (!push({ path: nodePath, kind, label, preview: clip(child.value), node: child })) break
      }
    }
  }
  return { matches, truncated }
}
