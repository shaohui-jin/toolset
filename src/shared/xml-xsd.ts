/**
 * 轻量 XSD 校验：覆盖常见 XSD 1.0 结构，不依赖外部库。
 *
 * 支持：全局/局部 element、complexType（sequence / choice / all、mixed、simpleContent、
 * complexContent 的 extension / restriction）、attribute（use / fixed / 默认值）、
 * attributeGroup / group 引用、simpleType（restriction 的 enumeration / pattern /
 * minLength / maxLength / length / 上下界 / whiteSpace、list、union）与常见内置类型。
 * 不处理：xs:include / import、key/keyref/unique、通配 xs:any 的严格类型校验。
 * 命名空间用文档里声明的前缀解析（前缀原样保留）。
 */

import {
  attributeNamespaceUri,
  buildXmlIndex,
  childElements,
  elementText,
  namespaceUriOf,
  parseXml,
  splitQName,
  type XmlDocument,
  type XmlElement,
  type XmlIndex
} from './xml.ts'

const XSD_NS = 'http://www.w3.org/2001/XMLSchema'
const XSI_NS = 'http://www.w3.org/2001/XMLSchema-instance'
const XML_NS = 'http://www.w3.org/XML/1998/namespace'
const MAX_ISSUES = 200

export interface XsdIssue {
  path: string
  message: string
}

export interface XsdValidationResult {
  valid: boolean
  issues: XsdIssue[]
  /** 当前实现未校验的 XSD 结构提示（去重）。 */
  warnings: string[]
}

interface QName {
  namespace: string
  local: string
}

interface Occurs {
  min: number
  max: number
}

interface SimpleFacets {
  enumeration?: string[]
  patterns: string[]
  minLength?: number
  maxLength?: number
  length?: number
  minInclusive?: string
  maxInclusive?: string
  minExclusive?: string
  maxExclusive?: string
  whiteSpace?: 'preserve' | 'replace' | 'collapse'
}

interface XsdSimpleType {
  kind: 'simple'
  name?: string
  variety: 'atomic' | 'list' | 'union'
  base?: QName
  inlineBase?: XsdSimpleType
  facets: SimpleFacets
  itemType?: QName
  inlineItem?: XsdSimpleType
  memberTypes?: QName[]
  inlineMembers?: XsdSimpleType[]
}

interface XsdAttributeDecl {
  name: string
  namespace: string
  use: 'optional' | 'required' | 'prohibited'
  typeRef?: QName
  inlineType?: XsdSimpleType
  fixed?: string
  defaultValue?: string
}

interface XsdElementDecl {
  name: string
  namespace: string
  typeRef?: QName
  inlineType?: XsdType
  nillable: boolean
}

interface XsdComplexType {
  kind: 'complex'
  name?: string
  mixed: boolean
  model: GroupParticle | null
  attributes: XsdAttributeDecl[]
  anyAttribute: boolean
  simpleContent: XsdSimpleType | null
  baseComplex?: QName
  derivation?: 'extension' | 'restriction'
}

type XsdType = XsdSimpleType | XsdComplexType

interface ElementParticle {
  kind: 'element'
  name: string
  namespace: string
  typeRef?: QName
  inlineType?: XsdType
  occurs: Occurs
}

interface AnyParticle {
  kind: 'any'
  processContents: string
  occurs: Occurs
}

interface GroupParticle {
  kind: 'sequence' | 'choice' | 'all'
  items: Particle[]
  occurs: Occurs
}

type Particle = ElementParticle | AnyParticle | GroupParticle

interface SchemaContext {
  targetNamespace: string
  elementFormDefault: 'qualified' | 'unqualified'
  attributeFormDefault: 'qualified' | 'unqualified'
  elements: Map<string, XsdElementDecl>
  complexTypes: Map<string, XsdComplexType>
  simpleTypes: Map<string, XsdSimpleType>
  attributes: Map<string, XsdAttributeDecl>
  attributeGroups: Map<string, XmlElement>
  groups: Map<string, XmlElement>
  warnings: Set<string>
}

type ResolvedType = XsdSimpleType | XsdComplexType | { kind: 'any' } | { kind: 'anySimple' }

interface EffectiveComplex {
  any: boolean
  mixed: boolean
  model: GroupParticle | null
  attributes: Map<string, XsdAttributeDecl>
  anyAttribute: boolean
  simpleContent: XsdSimpleType | null
}

interface MatchState {
  index: number
  assigns: Map<XmlElement, ElementParticle>
}

interface ValidationState {
  ctx: SchemaContext
  issues: XsdIssue[]
  truncated: boolean
  index: XmlIndex
  effectiveCache: Map<XsdComplexType, EffectiveComplex>
}

const BUILTIN_TYPES = new Set([
  'string',
  'normalizedString',
  'token',
  'language',
  'Name',
  'NCName',
  'NMTOKEN',
  'NMTOKENS',
  'ID',
  'IDREF',
  'IDREFS',
  'ENTITY',
  'ENTITIES',
  'anyURI',
  'boolean',
  'decimal',
  'integer',
  'nonPositiveInteger',
  'negativeInteger',
  'long',
  'int',
  'short',
  'byte',
  'nonNegativeInteger',
  'unsignedLong',
  'unsignedInt',
  'unsignedShort',
  'unsignedByte',
  'positiveInteger',
  'float',
  'double',
  'date',
  'time',
  'dateTime',
  'duration',
  'gYear',
  'gYearMonth',
  'gMonth',
  'gMonthDay',
  'gDay',
  'base64Binary',
  'hexBinary',
  'QName',
  'NOTATION'
])

const INTEGER_RANGES: Record<string, [bigint | null, bigint | null]> = {
  integer: [null, null],
  nonPositiveInteger: [null, 0n],
  negativeInteger: [null, -1n],
  nonNegativeInteger: [0n, null],
  positiveInteger: [1n, null],
  long: [-9223372036854775808n, 9223372036854775807n],
  int: [-2147483648n, 2147483647n],
  short: [-32768n, 32767n],
  byte: [-128n, 127n],
  unsignedLong: [0n, 18446744073709551615n],
  unsignedInt: [0n, 4294967295n],
  unsignedShort: [0n, 65535n],
  unsignedByte: [0n, 255n]
}

function localName(element: XmlElement): string {
  return splitQName(element.name).local
}

function attr(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((item) => item.name === name)?.value
}

function childElementsByLocal(element: XmlElement, local: string): XmlElement[] {
  return childElements(element).filter((child) => localName(child) === local)
}

function firstChildByLocal(element: XmlElement, local: string): XmlElement | undefined {
  return childElements(element).find((child) => localName(child) === local)
}

function warn(ctx: SchemaContext, message: string): void {
  ctx.warnings.add(message)
}

function parseOccurs(element: XmlElement): Occurs {
  const minRaw = attr(element, 'minOccurs')
  const maxRaw = attr(element, 'maxOccurs')
  const min = minRaw === undefined ? 1 : Number(minRaw)
  let max: number
  if (maxRaw === 'unbounded') max = Number.POSITIVE_INFINITY
  else max = maxRaw === undefined ? 1 : Number(maxRaw)
  return {
    min: Number.isInteger(min) && min >= 0 ? min : 1,
    max: max === Number.POSITIVE_INFINITY ? max : Number.isInteger(max) && max >= 0 ? max : 1
  }
}

function occursSuffix(occurs: Occurs): string {
  if (occurs.min === 1 && occurs.max === 1) return ''
  if (occurs.min === 0 && occurs.max === 1) return '?'
  if (occurs.min === 0 && occurs.max === Number.POSITIVE_INFINITY) return '*'
  if (occurs.min === 1 && occurs.max === Number.POSITIVE_INFINITY) return '+'
  return `{${occurs.min},${occurs.max === Number.POSITIVE_INFINITY ? '*' : occurs.max}}`
}

/** 解析 XSD 里的 QName：已知内置类型归到 XSD 命名空间，其余按前缀/默认命名空间。 */
function resolveSchemaQName(raw: string, element: XmlElement, ctx: SchemaContext): QName {
  const { prefix, local } = splitQName(raw.trim())
  if (prefix) {
    return { namespace: element.namespaces[prefix] ?? '', local }
  }
  if (local === 'anyType' || local === 'anySimpleType' || BUILTIN_TYPES.has(local)) {
    return { namespace: XSD_NS, local }
  }
  const defaultNs = element.namespaces[''] ?? ''
  if (defaultNs && defaultNs !== XSD_NS) return { namespace: defaultNs, local }
  return { namespace: ctx.targetNamespace, local }
}

function buildFacets(element: XmlElement, ctx: SchemaContext): SimpleFacets {
  const facets: SimpleFacets = { patterns: [] }
  const enums: string[] = []
  for (const child of childElements(element)) {
    const name = localName(child)
    const value = attr(child, 'value') ?? ''
    if (name === 'enumeration') {
      enums.push(value)
    } else if (name === 'pattern') {
      facets.patterns.push(value)
    } else if (name === 'minLength' || name === 'maxLength' || name === 'length') {
      const num = Number(value)
      if (Number.isInteger(num) && num >= 0) facets[name] = num
    } else if (
      name === 'minInclusive' ||
      name === 'maxInclusive' ||
      name === 'minExclusive' ||
      name === 'maxExclusive'
    ) {
      facets[name] = value
    } else if (name === 'whiteSpace') {
      if (value === 'preserve' || value === 'replace' || value === 'collapse') {
        facets.whiteSpace = value
      }
    } else if (
      name !== 'annotation' &&
      name !== 'simpleType' &&
      name !== 'totalDigits' &&
      name !== 'fractionDigits' &&
      name !== 'explicitTimezone'
    ) {
      warn(ctx, `未校验的 XSD 约束 xs:${name}`)
    }
  }
  if (enums.length > 0) facets.enumeration = enums
  return facets
}

function buildSimpleType(element: XmlElement, ctx: SchemaContext): XsdSimpleType {
  const name = attr(element, 'name')
  const restriction = firstChildByLocal(element, 'restriction')
  if (restriction) {
    const baseAttr = attr(restriction, 'base')
    const base = baseAttr ? resolveSchemaQName(baseAttr, restriction, ctx) : undefined
    const inlineEl = firstChildByLocal(restriction, 'simpleType')
    const inlineBase = inlineEl ? buildSimpleType(inlineEl, ctx) : undefined
    if (!base && !inlineBase) warn(ctx, 'xs:simpleType 的 restriction 缺少 base，按 xs:string 处理')
    return {
      kind: 'simple',
      name,
      variety: 'atomic',
      base,
      inlineBase,
      facets: buildFacets(restriction, ctx)
    }
  }
  const list = firstChildByLocal(element, 'list')
  if (list) {
    const itemTypeRaw = attr(list, 'itemType')
    const itemType = itemTypeRaw ? resolveSchemaQName(itemTypeRaw, list, ctx) : undefined
    const inlineEl = firstChildByLocal(list, 'simpleType')
    return {
      kind: 'simple',
      name,
      variety: 'list',
      facets: emptyFacets(),
      itemType,
      inlineItem: inlineEl ? buildSimpleType(inlineEl, ctx) : undefined
    }
  }
  const union = firstChildByLocal(element, 'union')
  if (union) {
    const raw = attr(union, 'memberTypes')
    const memberTypes = raw
      ? raw
          .split(/\s+/)
          .filter(Boolean)
          .map((item) => resolveSchemaQName(item, union, ctx))
      : []
    const inlineMembers = childElementsByLocal(union, 'simpleType').map((item) =>
      buildSimpleType(item, ctx)
    )
    return {
      kind: 'simple',
      name,
      variety: 'union',
      facets: emptyFacets(),
      memberTypes,
      inlineMembers
    }
  }
  warn(ctx, 'xs:simpleType 缺少 restriction / list / union，按 xs:string 处理')
  return {
    kind: 'simple',
    name,
    variety: 'atomic',
    base: { namespace: XSD_NS, local: 'string' },
    facets: { patterns: [] }
  }
}

function buildAttributeDecl(element: XmlElement, ctx: SchemaContext): XsdAttributeDecl | null {
  const useRaw = attr(element, 'use')
  const use: XsdAttributeDecl['use'] =
    useRaw === 'required' || useRaw === 'prohibited' ? useRaw : 'optional'
  const refRaw = attr(element, 'ref')
  let name: string
  let namespace: string
  let typeRef: QName | undefined
  let inlineType: XsdSimpleType | undefined
  if (refRaw) {
    const ref = resolveSchemaQName(refRaw, element, ctx)
    const global = ctx.attributes.get(ref.local)
    name = ref.local
    namespace = ref.namespace || global?.namespace || ctx.targetNamespace
    typeRef = global?.typeRef
    inlineType = global?.inlineType
    if (!global) warn(ctx, `未找到引用的全局属性 ${refRaw}，按可选项跳过`)
  } else {
    const rawName = attr(element, 'name')
    if (!rawName) return null
    name = splitQName(rawName).local
    const form = attr(element, 'form') ?? ctx.attributeFormDefault
    namespace = form === 'qualified' ? ctx.targetNamespace : ''
    const typeRaw = attr(element, 'type')
    typeRef = typeRaw ? resolveSchemaQName(typeRaw, element, ctx) : undefined
    const inlineEl = firstChildByLocal(element, 'simpleType')
    inlineType = inlineEl ? buildSimpleType(inlineEl, ctx) : undefined
  }
  return {
    name,
    namespace,
    use,
    typeRef,
    inlineType,
    fixed: attr(element, 'fixed'),
    defaultValue: attr(element, 'default')
  }
}

function buildGroupParticle(element: XmlElement, ctx: SchemaContext): GroupParticle {
  const kind = localName(element) as 'sequence' | 'choice' | 'all'
  const occurs = parseOccurs(element)
  return { kind, items: buildParticles(element, ctx), occurs }
}

function groupParticleFromRef(element: XmlElement, ctx: SchemaContext): GroupParticle | null {
  const refRaw = attr(element, 'ref')
  if (!refRaw) return null
  const ref = resolveSchemaQName(refRaw, element, ctx)
  const global = ctx.groups.get(ref.local)
  const inner = global
    ? (firstChildByLocal(global, 'sequence') ??
      firstChildByLocal(global, 'choice') ??
      firstChildByLocal(global, 'all'))
    : undefined
  if (!inner) {
    warn(ctx, `未找到引用的 xs:group ${refRaw}，已跳过`)
    return null
  }
  const group = buildGroupParticle(inner, ctx)
  group.occurs = parseOccurs(element)
  return group
}

function buildParticles(container: XmlElement, ctx: SchemaContext): Particle[] {
  const items: Particle[] = []
  for (const child of childElements(container)) {
    const name = localName(child)
    if (name === 'element') {
      items.push(buildElementParticle(child, ctx))
    } else if (name === 'sequence' || name === 'choice' || name === 'all') {
      items.push(buildGroupParticle(child, ctx))
    } else if (name === 'any') {
      items.push({
        kind: 'any',
        processContents: attr(child, 'processContents') ?? 'strict',
        occurs: parseOccurs(child)
      })
    } else if (name === 'group') {
      const group = groupParticleFromRef(child, ctx)
      if (group) items.push(group)
    } else if (name !== 'annotation') {
      warn(ctx, `未校验的 XSD 内容模型 xs:${name}`)
    }
  }
  return items
}

function buildElementParticle(element: XmlElement, ctx: SchemaContext): ElementParticle {
  const occurs = parseOccurs(element)
  const refRaw = attr(element, 'ref')
  if (refRaw) {
    const ref = resolveSchemaQName(refRaw, element, ctx)
    const global = ctx.elements.get(ref.local)
    return {
      kind: 'element',
      name: ref.local,
      namespace: ref.namespace || global?.namespace || ctx.targetNamespace,
      occurs
    }
  }
  const rawName = attr(element, 'name') ?? ''
  const name = splitQName(rawName).local
  const form = attr(element, 'form') ?? ctx.elementFormDefault
  const namespace = form === 'qualified' ? ctx.targetNamespace : ''
  const typeRaw = attr(element, 'type')
  const typeRef = typeRaw ? resolveSchemaQName(typeRaw, element, ctx) : undefined
  const inlineEl = childElements(element).find((child) => {
    const local = localName(child)
    return local === 'complexType' || local === 'simpleType'
  })
  const inlineType = inlineEl
    ? localName(inlineEl) === 'complexType'
      ? buildComplexType(inlineEl, ctx)
      : buildSimpleType(inlineEl, ctx)
    : undefined
  return { kind: 'element', name, namespace, typeRef, inlineType, occurs }
}

function collectAttributes(
  container: XmlElement,
  ctx: SchemaContext,
  seenGroups: Set<string> = new Set()
): { attributes: XsdAttributeDecl[]; anyAttribute: boolean } {
  const attributes: XsdAttributeDecl[] = []
  let anyAttribute = false
  for (const child of childElements(container)) {
    const name = localName(child)
    if (name === 'attribute') {
      const decl = buildAttributeDecl(child, ctx)
      if (decl) attributes.push(decl)
    } else if (name === 'anyAttribute') {
      anyAttribute = true
    } else if (name === 'attributeGroup') {
      const refRaw = attr(child, 'ref')
      if (!refRaw) continue
      const ref = resolveSchemaQName(refRaw, child, ctx)
      if (seenGroups.has(ref.local)) continue
      const global = ctx.attributeGroups.get(ref.local)
      if (!global) {
        warn(ctx, `未找到引用的 xs:attributeGroup ${refRaw}，已跳过`)
        continue
      }
      seenGroups.add(ref.local)
      const nested = collectAttributes(global, ctx, seenGroups)
      seenGroups.delete(ref.local)
      attributes.push(...nested.attributes)
      anyAttribute = anyAttribute || nested.anyAttribute
    }
  }
  return { attributes, anyAttribute }
}

function buildComplexType(element: XmlElement, ctx: SchemaContext): XsdComplexType {
  const name = attr(element, 'name')
  const directAttrs = collectAttributes(element, ctx)
  const type: XsdComplexType = {
    kind: 'complex',
    name,
    mixed: attr(element, 'mixed') === 'true',
    model: null,
    attributes: directAttrs.attributes,
    anyAttribute: directAttrs.anyAttribute,
    simpleContent: null
  }
  for (const child of childElements(element)) {
    const childName = localName(child)
    if (childName === 'simpleContent') {
      const inner = childElements(child).find(
        (item) => localName(item) === 'extension' || localName(item) === 'restriction'
      )
      if (!inner) continue
      const baseRaw = attr(inner, 'base')
      if (baseRaw) {
        const base = resolveSchemaQName(baseRaw, inner, ctx)
        const facets = localName(inner) === 'restriction' ? buildFacets(inner, ctx) : emptyFacets()
        type.simpleContent = { kind: 'simple', variety: 'atomic', base, facets }
      }
      const nested = collectAttributes(inner, ctx)
      type.attributes.push(...nested.attributes)
      type.anyAttribute = type.anyAttribute || nested.anyAttribute
    } else if (childName === 'complexContent') {
      const inner = childElements(child).find(
        (item) => localName(item) === 'extension' || localName(item) === 'restriction'
      )
      if (!inner) continue
      const baseRaw = attr(inner, 'base')
      if (baseRaw) type.baseComplex = resolveSchemaQName(baseRaw, inner, ctx)
      type.derivation = localName(inner) === 'restriction' ? 'restriction' : 'extension'
      const nested = collectAttributes(inner, ctx)
      type.attributes.push(...nested.attributes)
      type.anyAttribute = type.anyAttribute || nested.anyAttribute
      const modelEl = childElements(inner).find((item) => {
        const local = localName(item)
        return local === 'sequence' || local === 'choice' || local === 'all'
      })
      if (modelEl) type.model = buildGroupParticle(modelEl, ctx)
      const groupEl = firstChildByLocal(inner, 'group')
      if (groupEl) {
        const group = groupParticleFromRef(groupEl, ctx)
        if (group) type.model = group
      }
      if (attr(inner, 'mixed') === 'true') type.mixed = true
    } else if (childName === 'sequence' || childName === 'choice' || childName === 'all') {
      type.model = buildGroupParticle(child, ctx)
    } else if (childName === 'group') {
      const group = groupParticleFromRef(child, ctx)
      if (group) type.model = group
    } else if (
      childName !== 'annotation' &&
      childName !== 'attribute' &&
      childName !== 'attributeGroup' &&
      childName !== 'anyAttribute'
    ) {
      warn(ctx, `未校验的 XSD 复杂类型内容 xs:${childName}`)
    }
  }
  return type
}

function buildGlobalElement(element: XmlElement, ctx: SchemaContext): XsdElementDecl | null {
  const rawName = attr(element, 'name')
  if (!rawName) return null
  const typeRaw = attr(element, 'type')
  const inlineEl = childElements(element).find((child) => {
    const local = localName(child)
    return local === 'complexType' || local === 'simpleType'
  })
  return {
    name: splitQName(rawName).local,
    namespace: ctx.targetNamespace,
    typeRef: typeRaw ? resolveSchemaQName(typeRaw, element, ctx) : undefined,
    inlineType: inlineEl
      ? localName(inlineEl) === 'complexType'
        ? buildComplexType(inlineEl, ctx)
        : buildSimpleType(inlineEl, ctx)
      : undefined,
    nillable: attr(element, 'nillable') === 'true'
  }
}

function parseSchema(xsdDoc: XmlDocument): SchemaContext {
  const schema = xsdDoc.root
  if (localName(schema) !== 'schema') {
    throw new Error('XSD 根元素必须是 xs:schema')
  }
  const targetNamespace = attr(schema, 'targetNamespace') ?? ''
  const ctx: SchemaContext = {
    targetNamespace,
    elementFormDefault:
      attr(schema, 'elementFormDefault') === 'qualified' ? 'qualified' : 'unqualified',
    attributeFormDefault:
      attr(schema, 'attributeFormDefault') === 'qualified' ? 'qualified' : 'unqualified',
    elements: new Map(),
    complexTypes: new Map(),
    simpleTypes: new Map(),
    attributes: new Map(),
    attributeGroups: new Map(),
    groups: new Map(),
    warnings: new Set()
  }

  for (const child of childElements(schema)) {
    const name = localName(child)
    if (name === 'include' || name === 'import' || name === 'redefine') {
      warn(ctx, `未解析外部 schema（xs:${name}），只校验当前 XSD 文件`)
    }
  }

  // 先登记全局组件（引用可以指向后声明的类型），再构建定义
  for (const child of childElements(schema)) {
    const name = localName(child)
    if (name === 'complexType') {
      const type = buildComplexType(child, ctx)
      if (type.name) ctx.complexTypes.set(type.name, type)
    } else if (name === 'simpleType') {
      const type = buildSimpleType(child, ctx)
      if (type.name) ctx.simpleTypes.set(type.name, type)
    } else if (name === 'element') {
      const decl = buildGlobalElement(child, ctx)
      if (decl) ctx.elements.set(decl.name, decl)
    } else if (name === 'attribute') {
      const decl = buildAttributeDecl(child, ctx)
      if (decl) {
        decl.namespace = ctx.targetNamespace
        ctx.attributes.set(decl.name, decl)
      }
    } else if (name === 'attributeGroup') {
      const nameAttr = attr(child, 'name')
      if (nameAttr) ctx.attributeGroups.set(splitQName(nameAttr).local, child)
    } else if (name === 'group') {
      const nameAttr = attr(child, 'name')
      if (nameAttr) ctx.groups.set(splitQName(nameAttr).local, child)
    } else if (name === 'notation') {
      warn(ctx, '未校验 xs:notation')
    }
  }
  return ctx
}

/* ---------- 内置简单类型 ---------- */

function validDateParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  const days = new Date(Date.UTC(2000, month, 0)).getUTCDate()
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const maxDay = month === 2 && leap ? 29 : days
  return day <= maxDay
}

function validateTimeText(text: string): boolean {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(text)
  if (!match) return false
  const hh = Number(match[1])
  const mm = Number(match[2])
  const ss = Number(match[3])
  return hh <= 24 && mm <= 59 && ss <= 59 && (hh < 24 || (mm === 0 && ss === 0))
}

function validateDateText(text: string): boolean {
  const match = /^(-?\d{4,})-(\d{2})-(\d{2})(?:Z|[+-]\d{2}:\d{2})?$/.exec(text)
  if (!match) return false
  return validDateParts(Number(match[1]), Number(match[2]), Number(match[3]))
}

function validateDateTimeText(text: string): boolean {
  const parts = text.split('T')
  if (parts.length !== 2) return false
  return validateDateText(parts[0]!) && validateTimeText(parts[1]!)
}

function checkNameChars(value: string, pattern: RegExp, label: string): string | null {
  return pattern.test(value) ? null : `不是有效的 ${label}`
}

function validateBuiltin(local: string, raw: string): string[] {
  const text = raw.trim()
  if (local === 'string' || local === 'normalizedString') return []
  if (local === 'token' || local === 'anyURI') return []
  if (local === 'boolean') {
    return text === 'true' || text === 'false' || text === '1' || text === '0'
      ? []
      : [`"${text}" 不是有效的布尔值（true / false / 1 / 0）`]
  }
  if (local === 'decimal') {
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) ? [] : [`"${text}" 不是有效的十进制数`]
  }
  if (local in INTEGER_RANGES) {
    if (!/^[+-]?\d+$/.test(text)) return [`"${text}" 不是有效的整数`]
    try {
      const value = BigInt(text)
      const [min, max] = INTEGER_RANGES[local]!
      if (min !== null && value < min) return [`${text} 小于 xs:${local} 的最小值 ${min}`]
      if (max !== null && value > max) return [`${text} 大于 xs:${local} 的最大值 ${max}`]
      return []
    } catch {
      return [`"${text}" 不是有效的整数`]
    }
  }
  if (local === 'float' || local === 'double') {
    return /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?INF|NaN)$/.test(text)
      ? []
      : [`"${text}" 不是有效的浮点数`]
  }
  if (local === 'date') {
    return validateDateText(text) ? [] : [`"${text}" 不是有效的日期（YYYY-MM-DD）`]
  }
  if (local === 'time') {
    return validateTimeText(text) ? [] : [`"${text}" 不是有效的时间（hh:mm:ss）`]
  }
  if (local === 'dateTime') {
    return validateDateTimeText(text) ? [] : [`"${text}" 不是有效的日期时间（YYYY-MM-DDThh:mm:ss）`]
  }
  if (local === 'duration') {
    return /^-?P(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/.test(
      text
    )
      ? []
      : [`"${text}" 不是有效的 duration`]
  }
  if (local === 'gYear') {
    return /^-?\d{4,}(?:Z|[+-]\d{2}:\d{2})?$/.test(text) ? [] : [`"${text}" 不是有效的 gYear`]
  }
  if (local === 'gYearMonth') {
    return /^-?\d{4,}-\d{2}(?:Z|[+-]\d{2}:\d{2})?$/.test(text)
      ? []
      : [`"${text}" 不是有效的 gYearMonth`]
  }
  if (local === 'gMonth') {
    return /^--\d{2}(?:Z|[+-]\d{2}:\d{2})?$/.test(text) ? [] : [`"${text}" 不是有效的 gMonth`]
  }
  if (local === 'gMonthDay') {
    return /^--\d{2}-\d{2}(?:Z|[+-]\d{2}:\d{2})?$/.test(text)
      ? []
      : [`"${text}" 不是有效的 gMonthDay`]
  }
  if (local === 'gDay') {
    return /^---\d{2}(?:Z|[+-]\d{2}:\d{2})?$/.test(text) ? [] : [`"${text}" 不是有效的 gDay`]
  }
  if (local === 'hexBinary') {
    return /^(?:[0-9a-fA-F]{2})*$/.test(text) ? [] : [`"${text}" 不是有效的 hexBinary`]
  }
  if (local === 'base64Binary') {
    const compact = text.replace(/\s+/g, '')
    return compact.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(compact)
      ? []
      : [`"${text}" 不是有效的 base64Binary`]
  }
  if (local === 'language') {
    return checkNameChars(text, /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/, 'language') === null
      ? []
      : [`"${text}" 不是有效的 language`]
  }
  if (local === 'NCName' || local === 'ID' || local === 'IDREF' || local === 'ENTITY') {
    return /^[A-Za-z_\u0080-\uffff][A-Za-z0-9_.\-\u0080-\uffff]*$/.test(text)
      ? []
      : [`"${text}" 不是有效的 xs:${local}`]
  }
  if (local === 'Name') {
    return /^[A-Za-z_:\u0080-\uffff][A-Za-z0-9_.:\-\u0080-\uffff]*$/.test(text)
      ? []
      : [`"${text}" 不是有效的 xs:Name`]
  }
  if (local === 'NMTOKEN') {
    return /^[A-Za-z0-9_.:\-\u0080-\uffff]+$/.test(text) ? [] : [`"${text}" 不是有效的 xs:NMTOKEN`]
  }
  if (local === 'NMTOKENS' || local === 'IDREFS' || local === 'ENTITIES') {
    const tokens = text.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return [`"${text}" 不是有效的 xs:${local}`]
    const itemType = local === 'NMTOKENS' ? 'NMTOKEN' : 'NCName'
    for (const token of tokens) {
      const errors = validateBuiltin(itemType, token)
      if (errors.length > 0) return errors
    }
    return []
  }
  if (local === 'QName' || local === 'NOTATION') {
    return /^[A-Za-z_\u0080-\uffff][A-Za-z0-9_.\-\u0080-\uffff]*(?::[A-Za-z_\u0080-\uffff][A-Za-z0-9_.\-\u0080-\uffff]*)?$/.test(
      text
    )
      ? []
      : [`"${text}" 不是有效的 xs:${local}`]
  }
  return []
}

/* ---------- 类型解析 ---------- */

function emptyFacets(): SimpleFacets {
  return { patterns: [] }
}

function builtinSimple(local: string): XsdSimpleType {
  return {
    kind: 'simple',
    variety: 'atomic',
    base: { namespace: XSD_NS, local },
    facets: emptyFacets()
  }
}

function resolveType(qname: QName, ctx: SchemaContext): ResolvedType {
  if (qname.namespace === XSD_NS) {
    if (qname.local === 'anyType') return { kind: 'any' }
    if (qname.local === 'anySimpleType' || qname.local === 'anyAtomicType') {
      return { kind: 'anySimple' }
    }
    if (BUILTIN_TYPES.has(qname.local)) return builtinSimple(qname.local)
    warn(ctx, `未定义的 XSD 内置类型 xs:${qname.local}，按 xs:string 处理`)
    return builtinSimple('string')
  }
  const simple = ctx.simpleTypes.get(qname.local)
  if (simple) return simple
  const complex = ctx.complexTypes.get(qname.local)
  if (complex) return complex
  if (qname.local === 'anyType') return { kind: 'any' }
  if (BUILTIN_TYPES.has(qname.local)) return builtinSimple(qname.local)
  warn(ctx, `未定义的 XSD 类型 ${qname.local}，按 xs:string 处理`)
  return builtinSimple('string')
}

function normalizeWhitespace(value: string, mode?: 'preserve' | 'replace' | 'collapse'): string {
  if (mode === 'replace') return value.replace(/[\t\r\n]/g, ' ')
  if (mode === 'collapse') return value.replace(/\s+/g, ' ').trim()
  return value
}

function compareBound(value: string, bound: string): number | null {
  const a = Number(value.trim())
  const b = Number(bound.trim())
  if (value.trim() !== '' && bound.trim() !== '' && Number.isFinite(a) && Number.isFinite(b)) {
    return a === b ? 0 : a < b ? -1 : 1
  }
  if (!Number.isNaN(Date.parse(value.trim())) && !Number.isNaN(Date.parse(bound.trim()))) {
    const ta = Date.parse(value.trim())
    const tb = Date.parse(bound.trim())
    return ta === tb ? 0 : ta < tb ? -1 : 1
  }
  return value < bound ? -1 : value > bound ? 1 : 0
}

function checkSimpleType(
  type: XsdSimpleType,
  raw: string,
  ctx: SchemaContext,
  seen: Set<XsdSimpleType>
): string[] {
  if (seen.has(type)) return []
  seen.add(type)
  const errors: string[] = []
  const value = normalizeWhitespace(raw, type.facets.whiteSpace)

  if (type.variety === 'list') {
    const items = value.trim() === '' ? [] : value.trim().split(/\s+/)
    let itemErrors: string[] = []
    if (type.inlineItem) {
      for (const item of items) {
        const found = checkSimpleType(type.inlineItem, item, ctx, new Set(seen))
        if (found.length > 0) {
          itemErrors = [`第 ${items.indexOf(item) + 1} 项：${found.join('；')}`]
          break
        }
      }
    } else if (type.itemType) {
      const resolved = resolveType(type.itemType, ctx)
      if (resolved.kind === 'simple') {
        for (let i = 0; i < items.length; i++) {
          const found = checkSimpleType(resolved, items[i]!, ctx, new Set(seen))
          if (found.length > 0) {
            itemErrors = [`第 ${i + 1} 项：${found.join('；')}`]
            break
          }
        }
      } else if (resolved.kind !== 'anySimple') {
        itemErrors = ['xs:list 的 itemType 必须是简单类型']
      }
    }
    if (itemErrors.length > 0) return itemErrors
    return applyFacets(
      type.facets,
      value,
      [...value.trim().split(/\s+/).filter(Boolean)].length,
      ctx,
      errors
    )
  }

  if (type.variety === 'union') {
    const members: XsdSimpleType[] = []
    for (const member of type.memberTypes ?? []) {
      const resolved = resolveType(member, ctx)
      if (resolved.kind === 'simple') members.push(resolved)
      else if (resolved.kind !== 'anySimple') {
        warn(ctx, 'xs:union 的 memberTypes 包含复杂类型，已忽略')
      }
    }
    for (const member of type.inlineMembers ?? []) members.push(member)
    let ok = members.length === 0
    for (const member of members) {
      if (checkSimpleType(member, value, ctx, new Set(seen)).length === 0) {
        ok = true
        break
      }
    }
    if (!ok) {
      errors.push(`值 "${clip(value)}" 不符合 xs:union 的任一成员类型`)
      return errors
    }
    return applyFacets(type.facets, value, [...value].length, ctx, errors)
  }

  // atomic：先校 base，再叠自己的 facets
  if (type.inlineBase) {
    const baseErrors = checkSimpleType(type.inlineBase, value, ctx, new Set(seen))
    if (baseErrors.length > 0) errors.push(...baseErrors)
  } else if (type.base) {
    const base = type.base
    if (base.namespace === XSD_NS) {
      const builtinErrors = validateBuiltin(base.local, value)
      if (builtinErrors.length > 0) errors.push(...builtinErrors)
    } else if (ctx.simpleTypes.has(base.local)) {
      const baseErrors = checkSimpleType(
        ctx.simpleTypes.get(base.local)!,
        value,
        ctx,
        new Set(seen)
      )
      if (baseErrors.length > 0) errors.push(...baseErrors)
    } else if (ctx.complexTypes.has(base.local)) {
      const complex = ctx.complexTypes.get(base.local)!
      if (complex.simpleContent) {
        const baseErrors = checkSimpleType(complex.simpleContent, value, ctx, new Set(seen))
        if (baseErrors.length > 0) errors.push(...baseErrors)
      }
    } else if (BUILTIN_TYPES.has(base.local)) {
      const builtinErrors = validateBuiltin(base.local, value)
      if (builtinErrors.length > 0) errors.push(...builtinErrors)
    }
  }
  return applyFacets(type.facets, value, [...value].length, ctx, errors)
}

function applyFacets(
  facets: SimpleFacets,
  value: string,
  length: number,
  ctx: SchemaContext,
  errors: string[]
): string[] {
  if (facets.enumeration && !facets.enumeration.includes(value)) {
    errors.push(
      `值 "${clip(value)}" 不在枚举范围（${facets.enumeration.map((v) => clip(v, 40)).join('、')}）`
    )
  }
  if (facets.length !== undefined && length !== facets.length) {
    errors.push(`长度应为 ${facets.length}，实际 ${length}`)
  }
  if (facets.minLength !== undefined && length < facets.minLength) {
    errors.push(`长度不能小于 ${facets.minLength}（实际 ${length}）`)
  }
  if (facets.maxLength !== undefined && length > facets.maxLength) {
    errors.push(`长度不能大于 ${facets.maxLength}（实际 ${length}）`)
  }
  for (const pattern of facets.patterns) {
    let regex: RegExp
    try {
      regex = new RegExp(`^(?:${pattern})$`, 'u')
    } catch {
      warn(ctx, `无效的 XSD 正则：${pattern}`)
      continue
    }
    if (!regex.test(value)) {
      errors.push(`值 "${clip(value)}" 不符合格式 ${pattern}`)
    }
  }
  const bounds: [string | undefined, string, (cmp: number) => boolean][] = [
    [facets.minInclusive, '小于最小值', (cmp) => cmp < 0],
    [facets.maxInclusive, '大于最大值', (cmp) => cmp > 0],
    [facets.minExclusive, '必须大于', (cmp) => cmp <= 0],
    [facets.maxExclusive, '必须小于', (cmp) => cmp >= 0]
  ]
  for (const [bound, label, bad] of bounds) {
    if (bound === undefined) continue
    const cmp = compareBound(value, bound)
    if (cmp !== null && bad(cmp)) {
      errors.push(`值 ${clip(value)} ${label} ${bound}`)
    }
  }
  return errors
}

function clip(value: string, max = 60): string {
  const single = value.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

/* ---------- 复杂类型 ---------- */

function attributeKey(namespace: string, name: string): string {
  return `${namespace}\u0000${name}`
}

function attributeMap(declarations: XsdAttributeDecl[]): Map<string, XsdAttributeDecl> {
  return new Map(
    declarations.map((item): [string, XsdAttributeDecl] => [
      attributeKey(item.namespace, item.name),
      item
    ])
  )
}

function effectiveComplex(
  type: XsdComplexType,
  state: ValidationState,
  stack: Set<XsdComplexType> = new Set()
): EffectiveComplex {
  const cached = state.effectiveCache.get(type)
  if (cached) return cached
  if (stack.has(type)) {
    warn(state.ctx, '检测到循环的 complexType 继承，已忽略基点')
    return {
      any: false,
      mixed: type.mixed,
      model: type.model,
      attributes: attributeMap(type.attributes),
      anyAttribute: type.anyAttribute,
      simpleContent: type.simpleContent
    }
  }
  stack.add(type)

  let result: EffectiveComplex = {
    any: false,
    mixed: type.mixed,
    model: type.model,
    attributes: attributeMap(type.attributes),
    anyAttribute: type.anyAttribute,
    simpleContent: type.simpleContent
  }

  if (type.baseComplex) {
    const base = resolveType(type.baseComplex, state.ctx)
    if (base.kind === 'any') {
      result = {
        any: true,
        mixed: true,
        model: null,
        attributes: new Map(),
        anyAttribute: true,
        simpleContent: null
      }
    } else if (base.kind === 'complex') {
      const parent = effectiveComplex(base, state, stack)
      const merged = new Map(parent.attributes)
      for (const [key, item] of result.attributes) {
        merged.set(key, item)
      }
      let model: GroupParticle | null
      if (type.derivation === 'restriction') {
        model = result.model ?? parent.model
      } else {
        if (parent.model && result.model) {
          model = {
            kind: 'sequence',
            items: [parent.model, result.model],
            occurs: { min: 1, max: 1 }
          }
        } else {
          model = result.model ?? parent.model
        }
      }
      result = {
        any: parent.any,
        mixed: parent.mixed || result.mixed,
        model,
        attributes: merged,
        anyAttribute: parent.anyAttribute || result.anyAttribute,
        simpleContent: result.simpleContent ?? parent.simpleContent
      }
    }
  }
  stack.delete(type)
  state.effectiveCache.set(type, result)
  return result
}

function particleMatchesElement(particle: ElementParticle, element: XmlElement): boolean {
  if (splitQName(element.name).local !== particle.name) return false
  // 未限定（无命名空间）的局部元素不强制命名空间，避免典型 xmlns 默认命名空间误报
  if (!particle.namespace) return true
  return namespaceUriOf(element) === particle.namespace
}

function mergeAssigns(
  base: Map<XmlElement, ElementParticle>,
  extra: Map<XmlElement, ElementParticle>
): Map<XmlElement, ElementParticle> {
  if (extra.size === 0) return base
  const merged = new Map(base)
  for (const [key, value] of extra) merged.set(key, value)
  return merged
}

function matchOne(particle: Particle, kids: XmlElement[], index: number): MatchState[] {
  if (particle.kind === 'element') {
    if (index >= kids.length) return []
    const kid = kids[index]!
    if (!particleMatchesElement(particle, kid)) return []
    return [{ index: index + 1, assigns: new Map([[kid, particle]]) }]
  }
  if (particle.kind === 'any') {
    if (index >= kids.length) return []
    return [{ index: index + 1, assigns: new Map() }]
  }
  if (particle.kind === 'sequence') {
    let states: MatchState[] = [{ index, assigns: new Map() }]
    for (const item of particle.items) {
      const next: MatchState[] = []
      for (const current of states) {
        for (const end of matchOccurs(item, kids, current.index)) {
          next.push({
            index: end.index,
            assigns: mergeAssigns(current.assigns, end.assigns)
          })
          if (next.length > 500) break
        }
      }
      if (next.length === 0) return []
      states = dedupeStates(next)
    }
    return states
  }
  if (particle.kind === 'choice') {
    const out: MatchState[] = []
    for (const item of particle.items) {
      out.push(...matchOccurs(item, kids, index))
      if (out.length > 500) break
    }
    return dedupeStates(out)
  }
  return matchAll(particle.items, kids, index)
}

function dedupeStates(states: MatchState[]): MatchState[] {
  const seen = new Set<number>()
  const out: MatchState[] = []
  for (const state of states) {
    if (seen.has(state.index)) continue
    seen.add(state.index)
    out.push(state)
  }
  return out.slice(0, 500)
}

function matchAll(particles: Particle[], kids: XmlElement[], start: number): MatchState[] {
  const results: MatchState[] = []
  const counts = new Array<number>(particles.length).fill(0)
  const seenIndexes = new Set<number>()
  const visit = (index: number, assigns: Map<XmlElement, ElementParticle>): void => {
    const minOk = particles.every((item, i) => counts[i]! >= item.occurs.min)
    if (minOk && !seenIndexes.has(index)) {
      seenIndexes.add(index)
      results.push({ index, assigns: new Map(assigns) })
    }
    if (index >= kids.length || results.length > 500) return
    const kid = kids[index]!
    for (let i = 0; i < particles.length; i++) {
      const item = particles[i]!
      if (counts[i]! >= item.occurs.max) continue
      let matched = false
      if (item.kind === 'element') matched = particleMatchesElement(item, kid)
      else if (item.kind === 'any') matched = true
      if (!matched) continue
      counts[i]!++
      const previous = assigns.get(kid)
      if (item.kind === 'element') assigns.set(kid, item)
      visit(index + 1, assigns)
      if (previous) assigns.set(kid, previous)
      else assigns.delete(kid)
      counts[i]!--
    }
  }
  visit(start, new Map())
  return results
}

function matchOccurs(particle: Particle, kids: XmlElement[], start: number): MatchState[] {
  const { min, max } = particle.occurs
  const results: MatchState[] = []
  let current: MatchState[] = [{ index: start, assigns: new Map() }]
  let count = 0
  while (true) {
    if (count >= min) results.push(...current)
    if (count >= max) break
    const next: MatchState[] = []
    for (const state of current) {
      for (const one of matchOne(particle, kids, state.index)) {
        if (one.index === state.index && count >= 1) continue
        next.push({
          index: one.index,
          assigns: mergeAssigns(state.assigns, one.assigns)
        })
      }
    }
    const deduped = dedupeStates(next)
    if (deduped.length === 0) break
    if (deduped.every((item) => item.index === start) && count >= 1) break
    current = deduped
    count++
    if (count > kids.length + 2) break
  }
  return dedupeStates(results)
}

function matchModel(
  model: GroupParticle,
  kids: XmlElement[]
): { ok: boolean; assigns?: Map<XmlElement, ElementParticle> } {
  // 顶层内容模型只匹配一次；sequence 等自身的 occurs 在 XSD 里不参与顶层重复
  const saved = model.occurs
  model.occurs = { min: 1, max: 1 }
  const states = matchOne(model, kids, 0)
  model.occurs = saved
  const ok = states.find((state) => state.index === kids.length)
  return ok ? { ok: true, assigns: ok.assigns } : { ok: false }
}

function describeParticle(particle: Particle): string {
  if (particle.kind === 'element') return `${particle.name}${occursSuffix(particle.occurs)}`
  if (particle.kind === 'any') return `any${occursSuffix(particle.occurs)}`
  const inner = particle.items.map(describeParticle).join(', ')
  return `${particle.kind}(${inner})${occursSuffix(particle.occurs)}`
}

function describeGroup(group: GroupParticle): string {
  return `${group.kind}(${group.items.map(describeParticle).join(', ')})`
}

function findParticleForChild(model: GroupParticle, child: XmlElement): ElementParticle | null {
  for (const item of model.items) {
    if (item.kind === 'element') {
      if (particleMatchesElement(item, child)) return item
    } else if (item.kind === 'sequence' || item.kind === 'choice' || item.kind === 'all') {
      const found = findParticleForChild(item, child)
      if (found) return found
    }
  }
  return null
}

/* ---------- 校验入口 ---------- */

function addIssue(state: ValidationState, path: string, message: string): void {
  if (state.issues.length >= MAX_ISSUES) {
    state.truncated = true
    return
  }
  state.issues.push({ path, message })
}

function pathOf(state: ValidationState, object: object, fallback: string): string {
  return state.index.paths.get(object) ?? fallback
}

function validateAttributes(
  element: XmlElement,
  effective: EffectiveComplex,
  state: ValidationState,
  path: string
): void {
  if (effective.any) return
  const used = new Set<XsdAttributeDecl>()
  for (const attribute of element.attributes) {
    if (attribute.namespace) continue
    const namespace = attributeNamespaceUri(element, attribute)
    const local = splitQName(attribute.name).local
    if (namespace === XSI_NS || namespace === XML_NS || attribute.name.startsWith('xsi:')) continue
    const decl = effective.attributes.get(attributeKey(namespace, local))
    const attrPath = pathOf(state, attribute, `${path}/@${attribute.name}`)
    if (!decl) {
      if (!effective.anyAttribute) {
        addIssue(state, attrPath, `未声明的属性 @${attribute.name}`)
      }
      continue
    }
    used.add(decl)
    if (decl.use === 'prohibited') {
      addIssue(state, attrPath, `属性 @${attribute.name} 不允许出现`)
      continue
    }
    if (decl.fixed !== undefined && attribute.value !== decl.fixed) {
      addIssue(state, attrPath, `属性 @${attribute.name} 的值应为 "${decl.fixed}"`)
    }
    if (!decl.typeRef && !decl.inlineType) continue
    const type = decl.inlineType ?? resolveType(decl.typeRef!, state.ctx)
    if (type.kind === 'simple') {
      const errors = checkSimpleType(type, attribute.value, state.ctx, new Set())
      for (const error of errors) addIssue(state, attrPath, `属性 @${attribute.name} ${error}`)
    } else if (type.kind === 'complex') {
      warn(state.ctx, 'XSD 属性声明了复杂类型，已跳过值校验')
    }
  }
  for (const decl of effective.attributes.values()) {
    if (decl.use === 'required' && !used.has(decl)) {
      addIssue(state, `${path}/@${decl.name}`, `缺少必需属性 @${decl.name}`)
    }
  }
  // 同名属性声明去重后 used 以对象身份比较，声明对象来自同一 Map，引用一致
}

function validateElement(
  element: XmlElement,
  typeRef: QName | undefined,
  inlineType: XsdType | undefined,
  state: ValidationState
): void {
  const path = pathOf(state, element, '/')
  let resolved: ResolvedType
  if (inlineType) resolved = inlineType
  else if (typeRef) resolved = resolveType(typeRef, state.ctx)
  else resolved = { kind: 'any' }

  if (resolved.kind === 'any') return

  if (resolved.kind === 'anySimple') {
    for (const child of childElements(element)) {
      addIssue(
        state,
        pathOf(state, child, `${path}/${child.name}`),
        `简单内容元素不允许子元素 <${child.name}>`
      )
    }
    return
  }

  if (resolved.kind === 'simple') {
    for (const attribute of element.attributes) {
      if (attribute.namespace) continue
      const namespace = attributeNamespaceUri(element, attribute)
      if (namespace === XSI_NS || namespace === XML_NS || attribute.name.startsWith('xsi:')) {
        continue
      }
      addIssue(
        state,
        pathOf(state, attribute, `${path}/@${attribute.name}`),
        `简单类型元素不允许属性 @${attribute.name}`
      )
    }
    for (const child of childElements(element)) {
      addIssue(
        state,
        pathOf(state, child, `${path}/${child.name}`),
        `简单类型元素不允许子元素 <${child.name}>`
      )
    }
    if (childElements(element).length > 0) return
    const errors = checkSimpleType(resolved, elementText(element), state.ctx, new Set())
    for (const error of errors) addIssue(state, path, error)
    return
  }

  const effective = effectiveComplex(resolved, state)
  if (effective.any) return
  validateAttributes(element, effective, state, path)

  const kids = childElements(element)
  if (effective.simpleContent) {
    for (const child of kids) {
      addIssue(
        state,
        pathOf(state, child, `${path}/${child.name}`),
        `简单内容元素不允许子元素 <${child.name}>`
      )
    }
    if (kids.length > 0) return
    const text = element.children
      .filter((child) => child.type === 'text' || child.type === 'cdata')
      .map((child) => child.value)
      .join('')
    const errors = checkSimpleType(effective.simpleContent, text, state.ctx, new Set())
    for (const error of errors) addIssue(state, path, error)
    return
  }

  if (!effective.mixed) {
    const textNode = element.children.find(
      (child) => (child.type === 'text' || child.type === 'cdata') && child.value.trim() !== ''
    )
    if (textNode && (textNode.type === 'text' || textNode.type === 'cdata')) {
      addIssue(state, path, `不允许文本内容："${clip(textNode.value, 40)}"`)
    }
  }

  if (!effective.model) {
    for (const child of kids) {
      addIssue(state, pathOf(state, child, `${path}/${child.name}`), `不允许子元素 <${child.name}>`)
    }
    return
  }

  const match = matchModel(effective.model, kids)
  if (!match.ok) {
    const actual = kids.length > 0 ? kids.map((child) => `<${child.name}>`).join('、') : '无'
    addIssue(
      state,
      path,
      `子元素不符合内容模型，期望：${describeGroup(effective.model)}；实际：${actual}`
    )
  }

  for (const child of kids) {
    const particle = match.assigns?.get(child) ?? findParticleForChild(effective.model, child)
    if (!particle) continue
    let typeRef = particle.typeRef
    let inlineType = particle.inlineType
    if (!typeRef && !inlineType) {
      const global = state.ctx.elements.get(particle.name)
      if (global) {
        typeRef = global.typeRef
        inlineType = global.inlineType
      }
    }
    validateElement(child, typeRef, inlineType, state)
  }
}

/**
 * 用 XSD 校验 XML。XSD 解析失败会抛 Error；XML 内容与 schema 不符时返回 issues。
 */
export function validateAgainstXsd(xmlDoc: XmlDocument, xsdText: string): XsdValidationResult {
  let xsdDoc: XmlDocument
  try {
    xsdDoc = parseXml(xsdText)
  } catch (caught) {
    throw new Error(`XSD 解析失败：${caught instanceof Error ? caught.message : '格式错误'}`)
  }
  const ctx = parseSchema(xsdDoc)
  const state: ValidationState = {
    ctx,
    issues: [],
    truncated: false,
    index: buildXmlIndex(xmlDoc),
    effectiveCache: new Map()
  }

  const root = xmlDoc.root
  const rootLocal = splitQName(root.name).local
  const decl = ctx.elements.get(rootLocal)
  if (!decl) {
    addIssue(state, pathOf(state, root, `/${root.name}`), `未在 XSD 中声明的根元素 <${root.name}>`)
  } else {
    validateElement(root, decl.typeRef, decl.inlineType, state)
  }

  if (state.truncated) {
    state.issues.push({
      path: '/',
      message: `校验错误超过 ${MAX_ISSUES} 条，只显示前 ${MAX_ISSUES} 条`
    })
  }
  return {
    valid: state.issues.length === 0,
    issues: state.issues,
    warnings: [...ctx.warnings]
  }
}
