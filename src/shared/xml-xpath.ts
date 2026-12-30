/**
 * 轻量 XPath 1.0 子集：支持常用位置路径、谓词、比较与字符串函数。
 *
 * 支持的写法：
 *   /root/item、//item、item/name、.、..、@id、//@id、text()、node()、comment()
 *   //item[1]、//item[last()]、//item[@id='1']、//item[price > 10]
 *   //item[contains(@name,'a') and not(@disabled)]、//*[local-name()='name']
 * 不支持：联合 |、算术（div/mod/加减）、命名空间绑定前缀到 URI 的改写（按原样前缀匹配）。
 * 命名空间函数 namespace-uri() 返回文档里声明的前缀对应的 URI。
 */

import {
  attributeNamespaceUri,
  buildXmlIndex,
  elementText,
  namespaceUriOf,
  splitQName,
  type XmlAttribute,
  type XmlCdata,
  type XmlComment,
  type XmlDocument,
  type XmlElement,
  type XmlIndex,
  type XmlNode,
  type XmlPi,
  type XmlText
} from './xml.ts'

export class XPathError extends Error {
  readonly position: number

  constructor(message: string, position: number) {
    super(`${message}（第 ${position + 1} 个字符）`)
    this.name = 'XPathError'
    this.position = position
  }
}

type StepAxis = 'child' | 'attribute' | 'self' | 'parent'

type NodeTest =
  | { kind: 'node' }
  | { kind: 'text' }
  | { kind: 'comment' }
  | { kind: 'pi'; target?: string }
  | { kind: 'wildcard' }
  | { kind: 'prefix'; prefix: string }
  | { kind: 'name'; name: string }

interface Step {
  axis: StepAxis
  test: NodeTest
  descendant: boolean
  predicates: Expr[]
}

type CompareOp = '=' | '!=' | '<' | '<=' | '>' | '>='

type Expr =
  | { type: 'or'; left: Expr; right: Expr }
  | { type: 'and'; left: Expr; right: Expr }
  | { type: 'compare'; op: CompareOp; left: Expr; right: Expr }
  | { type: 'literal'; value: string }
  | { type: 'number'; value: number }
  | { type: 'call'; name: string; args: Expr[] }
  | { type: 'path'; absolute: boolean; steps: Step[] }

interface Token {
  type: 'name' | 'number' | 'string' | 'op' | 'eof'
  value: string
  pos: number
}

const NODE_TEST_FUNCS = new Set(['text', 'node', 'comment', 'processing-instruction'])
const COMPARE_OPS = new Set(['=', '!=', '<', '<=', '>', '>='])

function isNameStart(ch: string): boolean {
  return /[A-Za-z_\u0080-\uffff]/.test(ch)
}

function isNameChar(ch: string): boolean {
  return /[A-Za-z0-9_.\-:\u0080-\uffff]/.test(ch)
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (/\s/.test(ch)) {
      i++
      continue
    }
    const start = i
    if (ch === '"' || ch === "'") {
      const end = input.indexOf(ch, i + 1)
      if (end < 0) throw new XPathError('字符串没有闭合', start)
      tokens.push({ type: 'string', value: input.slice(i + 1, end), pos: start })
      i = end + 1
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      let j = i
      while (j < input.length && /[0-9]/.test(input[j]!)) j++
      if (input[j] === '.') {
        j++
        while (j < input.length && /[0-9]/.test(input[j]!)) j++
      }
      tokens.push({ type: 'number', value: input.slice(i, j), pos: start })
      i = j
      continue
    }
    if (isNameStart(ch)) {
      let j = i
      while (j < input.length && isNameChar(input[j]!)) j++
      // ns:* 前缀通配
      if (input[j] === '*' && input[j - 1] === ':') j++
      tokens.push({ type: 'name', value: input.slice(i, j), pos: start })
      i = j
      continue
    }
    const two = input.slice(i, i + 2)
    if (two === '//' || two === '..' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ type: 'op', value: two, pos: start })
      i += 2
      continue
    }
    if ('/@[](),.=<>*'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, pos: start })
      i += 1
      continue
    }
    if (ch === '|') throw new XPathError('暂不支持 | 联合查询', start)
    throw new XPathError(`无法识别的字符 ${JSON.stringify(ch)}`, start)
  }
  tokens.push({ type: 'eof', value: '', pos: input.length })
  return tokens
}

class XPathParser {
  private pos = 0
  private readonly tokens: Token[]

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  parse(): Expr {
    const expr = this.parseOr()
    const rest = this.peek()
    if (rest.type !== 'eof') {
      throw new XPathError(`多余的内容 ${JSON.stringify(rest.value)}`, rest.pos)
    }
    return expr
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? { type: 'eof', value: '', pos: 0 }
  }

  private next(): Token {
    const token = this.peek()
    this.pos++
    return token
  }

  private isOp(value: string, offset = 0): boolean {
    const token = this.peek(offset)
    return token.type === 'op' && token.value === value
  }

  private isKeyword(value: string): boolean {
    const token = this.peek()
    return token.type === 'name' && token.value === value
  }

  private expectOp(value: string, what: string): void {
    const token = this.peek()
    if (token.type !== 'op' || token.value !== value) {
      throw new XPathError(`${what}：期望 ${JSON.stringify(value)}`, token.pos)
    }
    this.pos++
  }

  private parseOr(): Expr {
    let left = this.parseAnd()
    while (this.isKeyword('or')) {
      this.next()
      left = { type: 'or', left, right: this.parseAnd() }
    }
    return left
  }

  private parseAnd(): Expr {
    let left = this.parseComparison()
    while (this.isKeyword('and')) {
      this.next()
      left = { type: 'and', left, right: this.parseComparison() }
    }
    return left
  }

  private parseComparison(): Expr {
    let left = this.parsePrimary()
    const token = this.peek()
    if (token.type === 'op' && COMPARE_OPS.has(token.value)) {
      this.next()
      left = {
        type: 'compare',
        op: token.value as CompareOp,
        left,
        right: this.parsePrimary()
      }
    }
    return left
  }

  private canStartStep(): boolean {
    const token = this.peek()
    if (token.type === 'name') return true
    if (token.type === 'op' && ['.', '..', '@', '*'].includes(token.value)) return true
    return false
  }

  private parsePrimary(): Expr {
    const token = this.peek()
    if (token.type === 'op' && token.value === '(') {
      this.next()
      const expr = this.parseOr()
      this.expectOp(')', '括号未闭合')
      return expr
    }
    if (token.type === 'string') {
      this.next()
      return { type: 'literal', value: token.value }
    }
    if (token.type === 'number') {
      this.next()
      return { type: 'number', value: Number(token.value) }
    }
    if (token.type === 'name' && this.isOp('(', 1)) {
      if (NODE_TEST_FUNCS.has(token.value)) {
        return this.parsePath()
      }
      this.next()
      this.expectOp('(', '函数调用')
      const args: Expr[] = []
      if (!this.isOp(')')) {
        while (true) {
          args.push(this.parseOr())
          if (this.isOp(',')) {
            this.next()
            continue
          }
          break
        }
      }
      this.expectOp(')', '函数参数')
      return { type: 'call', name: token.value, args }
    }
    if (
      token.type === 'name' ||
      (token.type === 'op' && ['/', '//', '.', '..', '@', '*'].includes(token.value))
    ) {
      return this.parsePath()
    }
    if (token.type === 'eof') throw new XPathError('表达式不完整', token.pos)
    throw new XPathError(`意外的符号 ${JSON.stringify(token.value)}`, token.pos)
  }

  private parsePath(): Expr {
    const steps: Step[] = []
    let absolute = false
    if (this.isOp('/') || this.isOp('//')) {
      absolute = true
      const slash = this.next()
      if (slash.value === '//') {
        steps.push(this.parseStep(true))
      } else if (this.canStartStep()) {
        steps.push(this.parseStep(false))
      }
    } else {
      steps.push(this.parseStep(false))
    }
    while (true) {
      if (this.isOp('//')) {
        this.next()
        steps.push(this.parseStep(true))
        continue
      }
      if (this.isOp('/')) {
        this.next()
        steps.push(this.parseStep(false))
        continue
      }
      break
    }
    return { type: 'path', absolute, steps }
  }

  private parseStep(descendant: boolean): Step {
    const token = this.peek()
    if (token.type === 'op' && token.value === '.') {
      this.next()
      return { axis: 'self', test: { kind: 'node' }, descendant, predicates: [] }
    }
    if (token.type === 'op' && token.value === '..') {
      this.next()
      return { axis: 'parent', test: { kind: 'node' }, descendant, predicates: [] }
    }
    if (token.type === 'op' && token.value === '@') {
      this.next()
      return {
        axis: 'attribute',
        test: this.parseNameTest(),
        descendant,
        predicates: this.parsePredicates()
      }
    }
    if (token.type === 'name' && NODE_TEST_FUNCS.has(token.value) && this.isOp('(', 1)) {
      const test = this.parseNodeTestFunc()
      return { axis: 'child', test, descendant, predicates: this.parsePredicates() }
    }
    if (token.type === 'op' && token.value === '*') {
      this.next()
      return {
        axis: 'child',
        test: { kind: 'wildcard' },
        descendant,
        predicates: this.parsePredicates()
      }
    }
    if (token.type === 'name') {
      this.next()
      const test: NodeTest = token.value.endsWith(':*')
        ? { kind: 'prefix', prefix: token.value.slice(0, -2) }
        : { kind: 'name', name: token.value }
      return { axis: 'child', test, descendant, predicates: this.parsePredicates() }
    }
    throw new XPathError(`位置步骤不合法：${token.value || '表达式结尾'}`, token.pos)
  }

  private parseNameTest(): NodeTest {
    const token = this.peek()
    if (token.type === 'op' && token.value === '*') {
      this.next()
      return { kind: 'wildcard' }
    }
    if (token.type === 'name') {
      this.next()
      if (token.value.endsWith(':*')) {
        return { kind: 'prefix', prefix: token.value.slice(0, -2) }
      }
      return { kind: 'name', name: token.value }
    }
    throw new XPathError('缺少节点名', token.pos)
  }

  private parseNodeTestFunc(): NodeTest {
    const token = this.next()
    this.expectOp('(', `${token.value}()`)
    if (token.value === 'processing-instruction') {
      let target: string | undefined
      if (this.peek().type === 'string') target = this.next().value
      this.expectOp(')', 'processing-instruction()')
      return { kind: 'pi', target }
    }
    this.expectOp(')', `${token.value}()`)
    if (token.value === 'text') return { kind: 'text' }
    if (token.value === 'comment') return { kind: 'comment' }
    return { kind: 'node' }
  }

  private parsePredicates(): Expr[] {
    const predicates: Expr[] = []
    while (this.isOp('[')) {
      this.next()
      const expr = this.parseOr()
      this.expectOp(']', '谓词')
      predicates.push(expr)
    }
    return predicates
  }
}

/* ---------- 求值 ---------- */

type ItemKind = 'document' | 'element' | 'attribute' | 'text' | 'cdata' | 'comment' | 'pi'

interface XItem {
  kind: ItemKind
  element?: XmlElement
  attribute?: XmlAttribute
  node?: XmlText | XmlCdata | XmlComment | XmlPi | XmlNode
  parent: XItem | null
}

type XValue =
  | { type: 'nodeset'; items: XItem[] }
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'boolean'; value: boolean }

interface EvalContext {
  item: XItem
  position: number
  size: number
}

function clip(value: string, max = 120): string {
  const single = value.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

class Evaluator {
  private readonly documentItem: XItem
  private readonly rootItem: XItem
  private readonly items = new Map<object, XItem>()
  private readonly attributeItems = new Map<XmlElement, XItem[]>()

  private readonly doc: XmlDocument
  private readonly index: XmlIndex

  constructor(doc: XmlDocument, index: XmlIndex) {
    this.doc = doc
    this.index = index
    this.documentItem = { kind: 'document', parent: null }
    this.items.set(doc, this.documentItem)
    const build = (element: XmlElement, parent: XItem): XItem => {
      const item: XItem = { kind: 'element', element, parent }
      this.items.set(element, item)
      const attrs: XItem[] = []
      for (const attribute of element.attributes) {
        const attrItem: XItem = {
          kind: 'attribute',
          attribute,
          element,
          parent: item
        }
        this.items.set(attribute, attrItem)
        attrs.push(attrItem)
      }
      this.attributeItems.set(element, attrs)
      for (const child of element.children) {
        if (child.type === 'element') {
          build(child, item)
        } else {
          const childItem: XItem = {
            kind: child.type,
            node: child,
            parent: item
          }
          this.items.set(child, childItem)
        }
      }
      return item
    }
    this.rootItem = build(doc.root, this.documentItem)
  }

  evaluate(expression: Expr): XValue {
    return this.evalExpr(expression, {
      item: this.documentItem,
      position: 1,
      size: 1
    })
  }

  itemOf(element: XmlElement): XItem {
    return this.items.get(element) ?? this.documentItem
  }

  itemOfNode(node: XmlNode | XmlAttribute): XItem | undefined {
    return this.items.get(node)
  }

  private evalExpr(expr: Expr, context: EvalContext): XValue {
    switch (expr.type) {
      case 'or': {
        const left = this.evalExpr(expr.left, context)
        if (this.toBoolean(left)) return { type: 'boolean', value: true }
        return { type: 'boolean', value: this.toBoolean(this.evalExpr(expr.right, context)) }
      }
      case 'and': {
        const left = this.evalExpr(expr.left, context)
        if (!this.toBoolean(left)) return { type: 'boolean', value: false }
        return { type: 'boolean', value: this.toBoolean(this.evalExpr(expr.right, context)) }
      }
      case 'compare':
        return {
          type: 'boolean',
          value: this.compare(
            expr.op,
            this.evalExpr(expr.left, context),
            this.evalExpr(expr.right, context)
          )
        }
      case 'literal':
        return { type: 'string', value: expr.value }
      case 'number':
        return { type: 'number', value: expr.value }
      case 'call':
        return this.callFunction(expr.name, expr.args, context)
      case 'path':
        return this.evalPath(expr, context)
    }
  }

  private evalPath(expr: Extract<Expr, { type: 'path' }>, context: EvalContext): XValue {
    let items: XItem[] = expr.absolute ? [this.documentItem] : [context.item]
    if (expr.steps.length === 0) return { type: 'nodeset', items }

    for (const step of expr.steps) {
      const seeds = step.descendant ? this.descendantOrSelf(items) : items
      const next: XItem[] = []
      const seen = new Set<XItem>()
      for (const seed of seeds) {
        let candidates = this.axisCandidates(seed, step)
        candidates = this.applyPredicates(candidates, step.predicates)
        for (const candidate of candidates) {
          if (seen.has(candidate)) continue
          seen.add(candidate)
          next.push(candidate)
        }
      }
      items = next
      if (items.length === 0) break
    }
    return { type: 'nodeset', items }
  }

  private descendantOrSelf(items: XItem[]): XItem[] {
    const out: XItem[] = []
    const walk = (item: XItem): void => {
      if (item.kind === 'attribute') return
      out.push(item)
      for (const child of this.childItems(item)) walk(child)
    }
    for (const item of items) walk(item)
    return out
  }

  private childItems(item: XItem): XItem[] {
    if (item.kind === 'document') return [this.rootItem]
    if (item.kind !== 'element' || !item.element) return []
    const element = item.element
    const list: XItem[] = []
    for (const child of element.children) {
      if (child.type === 'element') {
        const childItem = this.items.get(child)
        if (childItem) list.push(childItem)
      } else {
        const childItem = this.items.get(child)
        if (childItem) list.push(childItem)
      }
    }
    return list
  }

  private axisCandidates(seed: XItem, step: Step): XItem[] {
    if (step.axis === 'self')
      return step.test.kind === 'node'
        ? [seed]
        : this.axisCandidates(seed, { ...step, axis: 'child' })
    if (step.axis === 'parent') return seed.parent ? [seed.parent] : []
    if (step.axis === 'attribute') {
      if (seed.kind !== 'element' || !seed.element) return []
      return (this.attributeItems.get(seed.element) ?? []).filter((item) =>
        this.matchesStepTest(step.test, item)
      )
    }
    return this.childItems(seed).filter((item) => this.matchesStepTest(step.test, item))
  }

  private matchesStepTest(test: NodeTest, item: XItem): boolean {
    switch (test.kind) {
      case 'node':
        return true
      case 'text':
        return item.kind === 'text' || item.kind === 'cdata'
      case 'comment':
        return item.kind === 'comment'
      case 'pi': {
        if (item.kind !== 'pi') return false
        if (!test.target) return true
        return (item.node as XmlPi | undefined)?.target === test.target
      }
      default: {
        if (item.kind !== 'element' && item.kind !== 'attribute') return false
        const name =
          item.kind === 'element' ? (item.element?.name ?? '') : (item.attribute?.name ?? '')
        if (test.kind === 'wildcard') return true
        if (test.kind === 'prefix') return name.startsWith(`${test.prefix}:`)
        return name === test.name
      }
    }
  }

  private applyPredicates(candidates: XItem[], predicates: Expr[]): XItem[] {
    let list = candidates
    for (const predicate of predicates) {
      const size = list.length
      const kept: XItem[] = []
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!
        const value = this.evalExpr(predicate, { item, position: i + 1, size })
        const keep = value.type === 'number' ? value.value === i + 1 : this.toBoolean(value)
        if (keep) kept.push(item)
      }
      list = kept
    }
    return list
  }

  private stringValue(item: XItem): string {
    if (item.kind === 'document') return elementText(this.doc.root)
    if (item.kind === 'element' && item.element) return elementText(item.element)
    if (item.kind === 'attribute' && item.attribute) return item.attribute.value
    if (item.node && 'value' in item.node) {
      const node = item.node as { value?: string }
      return node.value ?? ''
    }
    return ''
  }

  private itemName(item: XItem): string {
    if (item.kind === 'element') return item.element?.name ?? ''
    if (item.kind === 'attribute') return item.attribute?.name ?? ''
    if (item.kind === 'pi') return (item.node as XmlPi | undefined)?.target ?? ''
    return ''
  }

  private itemNamespace(item: XItem): string {
    if (item.kind === 'element' && item.element) return namespaceUriOf(item.element)
    if (item.kind === 'attribute' && item.element && item.attribute) {
      return attributeNamespaceUri(item.element, item.attribute)
    }
    return ''
  }

  private toBoolean(value: XValue): boolean {
    if (value.type === 'boolean') return value.value
    if (value.type === 'number') return value.value !== 0 && !Number.isNaN(value.value)
    if (value.type === 'string') return value.value.length > 0
    return value.items.length > 0
  }

  private toStringValue(value: XValue): string {
    if (value.type === 'string') return value.value
    if (value.type === 'number') {
      if (Number.isNaN(value.value)) return 'NaN'
      if (Number.isInteger(value.value)) return String(value.value)
      return String(value.value)
    }
    if (value.type === 'boolean') return value.value ? 'true' : 'false'
    return value.items.length > 0 ? this.stringValue(value.items[0]!) : ''
  }

  private toNumber(value: XValue): number {
    if (value.type === 'number') return value.value
    if (value.type === 'boolean') return value.value ? 1 : 0
    const text = this.toStringValue(value).trim()
    if (text === '') return Number.NaN
    return Number(text)
  }

  private compare(op: CompareOp, left: XValue, right: XValue): boolean {
    if (left.type === 'nodeset' || right.type === 'nodeset') {
      if (left.type === 'nodeset' && right.type === 'nodeset') {
        for (const a of left.items) {
          for (const b of right.items) {
            if (this.compareScalars(op, this.stringValue(a), this.stringValue(b))) return true
          }
        }
        return false
      }
      if (left.type === 'nodeset' && right.type !== 'nodeset') {
        return this.compareNodeSetToValue(left.items, right, op, false)
      }
      if (right.type === 'nodeset' && left.type !== 'nodeset') {
        return this.compareNodeSetToValue(right.items, left, op, true)
      }
      return false
    }
    if (left.type === 'boolean' || right.type === 'boolean') {
      const a = this.toBoolean(left)
      const b = this.toBoolean(right)
      if (op === '=') return a === b
      if (op === '!=') return a !== b
      return this.compareNumbers(op, a ? 1 : 0, b ? 1 : 0)
    }
    if (left.type === 'number' || right.type === 'number') {
      return this.compareNumbers(op, this.toNumber(left), this.toNumber(right))
    }
    return this.compareScalars(op, this.toStringValue(left), this.toStringValue(right))
  }

  private compareNodeSetToValue(
    items: XItem[],
    other: Exclude<XValue, { type: 'nodeset' }>,
    op: CompareOp,
    flip: boolean
  ): boolean {
    for (const item of items) {
      const text = this.stringValue(item)
      let ok = false
      if (other.type === 'number') {
        const num = Number(text.trim())
        ok = flip
          ? this.compareNumbers(flipOp(op), other.value, num)
          : this.compareNumbers(op, num, other.value)
      } else if (other.type === 'boolean') {
        const b = text.length > 0
        ok = op === '=' ? b === other.value : op === '!=' ? b !== other.value : false
      } else {
        ok = flip
          ? this.compareScalars(flipOp(op), other.value, text)
          : this.compareScalars(op, text, other.value)
      }
      if (ok) return true
    }
    return false
  }

  private compareNumbers(op: CompareOp, a: number, b: number): boolean {
    switch (op) {
      case '=':
        return a === b
      case '!=':
        return a !== b
      case '<':
        return a < b
      case '<=':
        return a <= b
      case '>':
        return a > b
      case '>=':
        return a >= b
    }
  }

  private compareScalars(op: CompareOp, a: string, b: string): boolean {
    if (op === '=') return a === b
    if (op === '!=') return a !== b
    const an = Number(a.trim())
    const bn = Number(b.trim())
    if (a.trim() !== '' && b.trim() !== '' && Number.isFinite(an) && Number.isFinite(bn)) {
      return this.compareNumbers(op, an, bn)
    }
    switch (op) {
      case '<':
        return a < b
      case '<=':
        return a <= b
      case '>':
        return a > b
      case '>=':
        return a >= b
    }
  }

  private firstNodeArg(args: Expr[], context: EvalContext): XItem | null {
    if (args.length === 0) return context.item
    const value = this.evalExpr(args[0]!, context)
    if (value.type !== 'nodeset') return null
    return value.items[0] ?? null
  }

  private callFunction(name: string, args: Expr[], context: EvalContext): XValue {
    const need = (min: number, max: number): void => {
      if (args.length < min || args.length > max) {
        const range = min === max ? `${min}` : `${min}–${max}`
        throw new XPathError(`函数 ${name}() 需要 ${range} 个参数`, 0)
      }
    }
    switch (name) {
      case 'position':
        need(0, 0)
        return { type: 'number', value: context.position }
      case 'last':
        need(0, 0)
        return { type: 'number', value: context.size }
      case 'count': {
        need(1, 1)
        const value = this.evalExpr(args[0]!, context)
        if (value.type !== 'nodeset') throw new XPathError('count() 需要节点集参数', 0)
        return { type: 'number', value: value.items.length }
      }
      case 'name':
      case 'local-name': {
        need(0, 1)
        const item = this.firstNodeArg(args, context)
        const full = item ? this.itemName(item) : ''
        if (name === 'name') return { type: 'string', value: full }
        return { type: 'string', value: splitQName(full).local }
      }
      case 'namespace-uri': {
        need(0, 1)
        const item = this.firstNodeArg(args, context)
        return { type: 'string', value: item ? this.itemNamespace(item) : '' }
      }
      case 'string': {
        need(0, 1)
        return {
          type: 'string',
          value:
            args.length === 0
              ? this.stringValue(context.item)
              : this.toStringValue(this.evalExpr(args[0]!, context))
        }
      }
      case 'number': {
        need(0, 1)
        return {
          type: 'number',
          value:
            args.length === 0
              ? this.toNumber({ type: 'string', value: this.stringValue(context.item) })
              : this.toNumber(this.evalExpr(args[0]!, context))
        }
      }
      case 'boolean': {
        need(1, 1)
        return { type: 'boolean', value: this.toBoolean(this.evalExpr(args[0]!, context)) }
      }
      case 'not': {
        need(1, 1)
        return { type: 'boolean', value: !this.toBoolean(this.evalExpr(args[0]!, context)) }
      }
      case 'true':
        need(0, 0)
        return { type: 'boolean', value: true }
      case 'false':
        need(0, 0)
        return { type: 'boolean', value: false }
      case 'contains':
      case 'starts-with':
      case 'ends-with': {
        need(2, 2)
        const a = this.toStringValue(this.evalExpr(args[0]!, context))
        const b = this.toStringValue(this.evalExpr(args[1]!, context))
        const ok =
          name === 'contains'
            ? a.includes(b)
            : name === 'starts-with'
              ? a.startsWith(b)
              : a.endsWith(b)
        return { type: 'boolean', value: ok }
      }
      case 'normalize-space': {
        need(0, 1)
        const text =
          args.length === 0
            ? this.stringValue(context.item)
            : this.toStringValue(this.evalExpr(args[0]!, context))
        return { type: 'string', value: text.replace(/\s+/g, ' ').trim() }
      }
      case 'string-length': {
        need(0, 1)
        const text =
          args.length === 0
            ? this.stringValue(context.item)
            : this.toStringValue(this.evalExpr(args[0]!, context))
        return { type: 'number', value: text.length }
      }
      case 'concat': {
        need(2, 20)
        const parts = args.map((arg) => this.toStringValue(this.evalExpr(arg, context)))
        return { type: 'string', value: parts.join('') }
      }
      default:
        throw new XPathError(`未知函数 ${name}()`, 0)
    }
  }

  makeMatch(item: XItem): XPathMatch {
    if (item.kind === 'document') {
      return {
        kind: 'document',
        path: '/',
        label: '#document',
        preview: `<${this.doc.root.name}>`,
        value: this.stringValue(item)
      }
    }
    const key: object =
      item.kind === 'element'
        ? item.element!
        : item.kind === 'attribute'
          ? item.attribute!
          : item.node!
    const path = this.index.paths.get(key) ?? '/'
    let label = ''
    switch (item.kind) {
      case 'element':
        label = item.element!.name
        break
      case 'attribute':
        label = `@${item.attribute!.name}`
        break
      case 'text':
        label = 'text()'
        break
      case 'cdata':
        label = 'CDATA'
        break
      case 'comment':
        label = '#comment'
        break
      case 'pi':
        label = '<?processing-instruction?>'
        break
    }
    const value = this.stringValue(item)
    return {
      kind: item.kind,
      path,
      label,
      preview: clip(value || (item.kind === 'element' ? `<${item.element!.name}/>` : '')),
      value,
      element: item.element,
      attribute: item.attribute,
      node: item.node
    }
  }
}

function flipOp(op: CompareOp): CompareOp {
  switch (op) {
    case '<':
      return '>'
    case '<=':
      return '>='
    case '>':
      return '<'
    case '>=':
      return '<='
    default:
      return op
  }
}

export type XPathMatchKind =
  'document' | 'element' | 'attribute' | 'text' | 'cdata' | 'comment' | 'pi'

export interface XPathMatch {
  kind: XPathMatchKind
  path: string
  label: string
  preview: string
  value: string
  element?: XmlElement
  attribute?: XmlAttribute
  node?: XmlNode
}

export interface XPathResult {
  kind: 'nodeset' | 'string' | 'number' | 'boolean'
  matches: XPathMatch[]
  count: number
  truncated: boolean
  /** 表达式返回标量（count / string / boolean）时的文本结果。 */
  scalar: string | null
}

export interface XPathOptions {
  max?: number
}

/**
 * 执行 XPath 表达式。返回节点集列表，或标量结果（count(...) 等）。
 * 只读，不修改文档。
 */
export function evaluateXPath(
  doc: XmlDocument,
  expression: string,
  options: XPathOptions = {},
  index?: XmlIndex
): XPathResult {
  const text = expression.trim()
  if (!text) throw new XPathError('请输入 XPath 表达式', 0)
  const ast = new XPathParser(tokenize(text)).parse()
  const tree = index ?? buildXmlIndex(doc)
  const evaluator = new Evaluator(doc, tree)
  const value = evaluator.evaluate(ast)
  if (value.type !== 'nodeset') {
    const scalar =
      value.type === 'string'
        ? value.value
        : value.type === 'number'
          ? Number.isInteger(value.value)
            ? String(value.value)
            : String(value.value)
          : value.value
            ? 'true'
            : 'false'
    return {
      kind: value.type,
      matches: [],
      count: 0,
      truncated: false,
      scalar
    }
  }
  const max = Math.max(1, options.max ?? 300)
  const truncated = value.items.length > max
  const matches = value.items.slice(0, max).map((item) => evaluator.makeMatch(item))
  return {
    kind: 'nodeset',
    matches,
    count: value.items.length,
    truncated,
    scalar: null
  }
}
