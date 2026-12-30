/**
 * JSON Schema 校验与生成（draft-07 常见子集），纯函数，不引依赖。
 *
 * 校验支持：type / enum / const / properties / required / additionalProperties /
 * patternProperties / propertyNames / minProperties / maxProperties / items（含元组）/
 * additionalItems / minItems / maxItems / uniqueItems / contains / minLength / maxLength /
 * pattern / format（常见格式）/ minimum / maximum / exclusiveMinimum / exclusiveMaximum /
 * multipleOf / allOf / anyOf / oneOf / not / if-then-else / $ref（本地 JSON Pointer）。
 * 生成：从 JSON 样本推断 Schema，对象数组会合并属性，required 取交集。
 */

import { jsonPathKey } from './data-viewer.ts'

export interface JsonSchemaIssue {
  path: string
  message: string
}

export interface JsonSchemaValidationResult {
  valid: boolean
  issues: JsonSchemaIssue[]
  /** 未校验的 Schema 关键字 / 格式提示（去重）。 */
  warnings: string[]
  truncated: boolean
}

interface ValidateContext {
  root: unknown
  issues: JsonSchemaIssue[]
  warnings: Set<string>
  truncated: boolean
}

const MAX_ISSUES = 200

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function addIssue(ctx: ValidateContext, path: string, message: string): void {
  if (ctx.issues.length >= MAX_ISSUES) {
    ctx.truncated = true
    return
  }
  ctx.issues.push({ path, message })
}

function warn(ctx: ValidateContext, message: string): void {
  ctx.warnings.add(message)
}

function childPath(parent: string, key: string | number): string {
  return jsonPathKey(parent, key)
}

function actualType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    default:
      return false
  }
}

const KNOWN_TYPES = new Set(['null', 'array', 'object', 'string', 'number', 'integer', 'boolean'])
const KNOWN_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$ref',
  '$defs',
  'definitions',
  'title',
  'description',
  'default',
  'examples',
  'readOnly',
  'writeOnly',
  'deprecated',
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'patternProperties',
  'propertyNames',
  'minProperties',
  'maxProperties',
  'items',
  'additionalItems',
  'minItems',
  'maxItems',
  'uniqueItems',
  'contains',
  'minContains',
  'maxContains',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'dependencies',
  'dependentRequired'
])

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    const keys = Object.keys(left)
    if (keys.length !== Object.keys(right).length) return false
    return keys.every(
      (key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key])
    )
  }
  return false
}

function stableKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`)
    .join(',')}}`
}

function isValidDateParts(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  const days = new Date(Date.UTC(2000, month, 0)).getUTCDate()
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  return day <= (month === 2 && leap ? 29 : days)
}

const FORMAT_VALIDATORS: Record<string, (value: string) => boolean> = {
  email: (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  uri: (value) => {
    try {
      const url = new URL(value)
      return Boolean(url.protocol)
    } catch {
      return false
    }
  },
  'uri-reference': (value) => {
    try {
      new URL(value, 'https://example.com')
      return true
    } catch {
      return false
    }
  },
  date: (value) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    return (
      Boolean(match) && isValidDateParts(Number(match![1]), Number(match![2]), Number(match![3]))
    )
  },
  time: (value) => {
    const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(value)
    if (!match) return false
    const hh = Number(match[1])
    const mm = Number(match[2])
    const ss = Number(match[3])
    return hh <= 23 && mm <= 59 && ss <= 59
  },
  'date-time': (value) => {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))$/.exec(
      value
    )
    if (!match) return false
    return FORMAT_VALIDATORS.date!(match[1]!) && FORMAT_VALIDATORS.time!(match[2]!)
  },
  ipv4: (value) =>
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) &&
    value.split('.').every((part) => Number(part) <= 255),
  ipv6: (value) => {
    if (!/^[0-9a-fA-F:]+$/.test(value) || !value.includes(':')) return false
    try {
      new URL(`http://[${value}]`)
      return true
    } catch {
      return false
    }
  },
  uuid: (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value),
  hostname: (value) =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(
      value
    )
}

function resolveLocalRef(ref: string, root: unknown): unknown {
  if (!ref.startsWith('#/')) return undefined
  const parts = ref
    .slice(2)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  let current: unknown = root
  for (const part of parts) {
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      current = current[Number(part)]
    } else if (current !== null && typeof current === 'object' && part in current) {
      current = (current as Record<string, unknown>)[part]
    } else {
      return undefined
    }
  }
  return current
}

function branchIssues(
  schema: unknown,
  value: unknown,
  path: string,
  ctx: ValidateContext
): JsonSchemaIssue[] {
  const local: ValidateContext = { ...ctx, issues: [], truncated: false }
  validateNode(schema, value, path, local)
  if (local.truncated) ctx.truncated = true
  return local.issues
}

function formatIssueSummary(issues: JsonSchemaIssue[]): string {
  if (issues.length === 0) return ''
  return issues[0]!.message
}

function validateNumber(
  obj: Record<string, unknown>,
  value: number,
  path: string,
  ctx: ValidateContext
): void {
  const numeric = (key: string): number | null => {
    const raw = obj[key]
    if (raw === undefined) return null
    if (typeof raw === 'number') return raw
    warn(ctx, `Schema 的 ${key} 应为数字，已忽略`)
    return null
  }
  const minimum = numeric('minimum')
  if (minimum !== null && value < minimum) {
    addIssue(ctx, path, `值 ${value} 小于最小值 ${minimum}`)
  }
  const maximum = numeric('maximum')
  if (maximum !== null && value > maximum) {
    addIssue(ctx, path, `值 ${value} 大于最大值 ${maximum}`)
  }
  const exclusiveMinimum = numeric('exclusiveMinimum')
  if (exclusiveMinimum !== null && value <= exclusiveMinimum) {
    addIssue(ctx, path, `值 ${value} 必须大于 ${exclusiveMinimum}`)
  }
  const exclusiveMaximum = numeric('exclusiveMaximum')
  if (exclusiveMaximum !== null && value >= exclusiveMaximum) {
    addIssue(ctx, path, `值 ${value} 必须小于 ${exclusiveMaximum}`)
  }
  const multipleOf = numeric('multipleOf')
  if (multipleOf !== null) {
    if (multipleOf <= 0) {
      warn(ctx, 'Schema 的 multipleOf 应大于 0，已忽略')
    } else {
      const ratio = value / multipleOf
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
        addIssue(ctx, path, `值 ${value} 不是 ${multipleOf} 的倍数`)
      }
    }
  }
}

function validateString(
  obj: Record<string, unknown>,
  value: string,
  path: string,
  ctx: ValidateContext
): void {
  const length = [...value].length
  const minLength = obj.minLength
  if (typeof minLength === 'number' && length < minLength) {
    addIssue(ctx, path, `长度不能小于 ${minLength}（实际 ${length}）`)
  }
  const maxLength = obj.maxLength
  if (typeof maxLength === 'number' && length > maxLength) {
    addIssue(ctx, path, `长度不能大于 ${maxLength}（实际 ${length}）`)
  }
  if (typeof obj.pattern === 'string') {
    try {
      if (!new RegExp(obj.pattern, 'u').test(value)) {
        addIssue(ctx, path, `值不符合格式 ${obj.pattern}`)
      }
    } catch {
      warn(ctx, `无效的 pattern：${obj.pattern}`)
    }
  }
  if (typeof obj.format === 'string') {
    const validator = FORMAT_VALIDATORS[obj.format]
    if (!validator) {
      warn(ctx, `未校验的 format：${obj.format}`)
    } else if (!validator(value)) {
      addIssue(ctx, path, `值不是有效的 ${obj.format}`)
    }
  }
}

function validateObject(
  obj: Record<string, unknown>,
  value: Record<string, unknown>,
  path: string,
  ctx: ValidateContext
): void {
  const keys = Object.keys(value)
  if (typeof obj.minProperties === 'number' && keys.length < obj.minProperties) {
    addIssue(ctx, path, `属性数量不能少于 ${obj.minProperties}（实际 ${keys.length}）`)
  }
  if (typeof obj.maxProperties === 'number' && keys.length > obj.maxProperties) {
    addIssue(ctx, path, `属性数量不能多于 ${obj.maxProperties}（实际 ${keys.length}）`)
  }

  if (Array.isArray(obj.required)) {
    for (const key of obj.required) {
      if (typeof key !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        addIssue(ctx, childPath(path, key), `缺少必填属性 "${key}"`)
      }
    }
  }

  const properties = asRecord(obj.properties) ?? {}
  if (obj.properties !== undefined && !asRecord(obj.properties)) {
    warn(ctx, 'Schema 的 properties 应为对象，已忽略')
  }
  const patterns: { source: string; regex: RegExp; schema: unknown }[] = []
  const patternProps = asRecord(obj.patternProperties)
  if (patternProps) {
    for (const [pattern, schema] of Object.entries(patternProps)) {
      try {
        patterns.push({ source: pattern, regex: new RegExp(pattern, 'u'), schema })
      } catch {
        warn(ctx, `无效的 patternProperties 正则：${pattern}`)
      }
    }
  }

  const additional = obj.additionalProperties
  for (const key of keys) {
    const keyPath = childPath(path, key)
    const declared = Object.prototype.hasOwnProperty.call(properties, key)
    if (declared) {
      validateNode(properties[key], value[key], keyPath, ctx)
    }
    let matchedPattern = false
    for (const item of patterns) {
      if (item.regex.test(key)) {
        matchedPattern = true
        validateNode(item.schema, value[key], keyPath, ctx)
      }
    }
    if (additional !== undefined && additional !== null && additional !== true) {
      if (!declared && !matchedPattern) {
        if (additional === false) {
          addIssue(ctx, keyPath, `不允许额外属性 "${key}"`)
        } else {
          validateNode(additional, value[key], keyPath, ctx)
        }
      }
    }
    if (obj.propertyNames !== undefined) {
      const nameIssues = branchIssues(obj.propertyNames, key, keyPath, ctx)
      if (nameIssues.length > 0) {
        addIssue(
          ctx,
          keyPath,
          `属性名 "${key}" 不符合 propertyNames：${formatIssueSummary(nameIssues)}`
        )
      }
    }
  }

  // 属性依赖：dependentRequired / draft-07 dependencies 里的字符串数组写法
  const applyDependent = (name: string, list: unknown): void => {
    if (!Array.isArray(list)) return
    if (!Object.prototype.hasOwnProperty.call(value, name)) return
    for (const dep of list) {
      if (typeof dep !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(value, dep)) {
        addIssue(ctx, childPath(path, dep), `属性 "${name}" 存在时必须有属性 "${dep}"`)
      }
    }
  }
  const dependentRequired = asRecord(obj.dependentRequired)
  if (dependentRequired) {
    for (const [name, list] of Object.entries(dependentRequired)) applyDependent(name, list)
  }
  const dependencies = asRecord(obj.dependencies)
  if (dependencies) {
    for (const [name, dep] of Object.entries(dependencies)) {
      if (Array.isArray(dep)) applyDependent(name, dep)
      else warn(ctx, '未校验 Schema 关键字 dependencies 的 schema 依赖写法')
    }
  }
}

function validateArray(
  obj: Record<string, unknown>,
  value: unknown[],
  path: string,
  ctx: ValidateContext
): void {
  if (typeof obj.minItems === 'number' && value.length < obj.minItems) {
    addIssue(ctx, path, `数组元素不能少于 ${obj.minItems} 个（实际 ${value.length} 个）`)
  }
  if (typeof obj.maxItems === 'number' && value.length > obj.maxItems) {
    addIssue(ctx, path, `数组元素不能多于 ${obj.maxItems} 个（实际 ${value.length} 个）`)
  }
  if (obj.uniqueItems === true && value.length > 1) {
    const seen = new Map<string, number>()
    for (let i = 0; i < value.length; i++) {
      const key = stableKey(value[i])
      const first = seen.get(key)
      if (first !== undefined) {
        addIssue(ctx, childPath(path, i), `数组元素必须唯一（与第 ${first + 1} 项重复）`)
      } else {
        seen.set(key, i)
      }
    }
  }

  if (Array.isArray(obj.items)) {
    for (let i = 0; i < value.length; i++) {
      if (i < obj.items.length) {
        validateNode(obj.items[i], value[i], childPath(path, i), ctx)
      } else if (obj.additionalItems === false) {
        addIssue(ctx, childPath(path, i), '不允许额外的数组元素')
      } else if (obj.additionalItems !== undefined && obj.additionalItems !== true) {
        validateNode(obj.additionalItems, value[i], childPath(path, i), ctx)
      }
    }
  } else if (obj.items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      validateNode(obj.items, value[i], childPath(path, i), ctx)
    }
  }

  if (obj.contains !== undefined) {
    let matched = 0
    for (let i = 0; i < value.length; i++) {
      if (branchIssues(obj.contains, value[i], childPath(path, i), ctx).length === 0) {
        matched++
      }
    }
    const minContains =
      typeof obj.minContains === 'number' && obj.minContains >= 0 ? obj.minContains : 1
    const maxContains =
      typeof obj.maxContains === 'number' && obj.maxContains >= 0 ? obj.maxContains : null
    if (matched < minContains) {
      addIssue(ctx, path, `数组中没有足够的元素符合 contains 约束（至少 ${minContains} 个）`)
    }
    if (maxContains !== null && matched > maxContains) {
      addIssue(ctx, path, `数组中有 ${matched} 个元素符合 contains 约束，超过上限 ${maxContains}`)
    }
  }
}

function validateNode(schema: unknown, value: unknown, path: string, ctx: ValidateContext): void {
  let current = schema
  const seenRefs = new Set<string>()
  // 先展开 $ref 链（draft-07 下与 $ref 同级的其他关键字忽略）
  while (true) {
    if (typeof current === 'boolean') {
      if (!current) addIssue(ctx, path, '不允许任何值（false schema）')
      return
    }
    const obj = asRecord(current)
    if (!obj) {
      warn(ctx, 'Schema 节点应为对象或布尔值，已跳过')
      return
    }
    if (typeof obj.$ref === 'string') {
      const ref = obj.$ref
      if (!ref.startsWith('#/')) {
        warn(ctx, `未解析外部 $ref：${ref}`)
        return
      }
      if (seenRefs.has(ref)) {
        addIssue(ctx, path, `Schema 的 $ref 循环引用：${ref}`)
        return
      }
      seenRefs.add(ref)
      const target = resolveLocalRef(ref, ctx.root)
      if (target === undefined) {
        addIssue(ctx, path, `Schema 的 $ref 无法解析：${ref}`)
        return
      }
      current = target
      continue
    }
    break
  }

  const obj = asRecord(current)!
  for (const key of Object.keys(obj)) {
    if (!KNOWN_KEYWORDS.has(key) && !key.startsWith('x-')) {
      warn(ctx, `未校验的 Schema 关键字：${key}`)
    }
  }

  if (Array.isArray(obj.type)) {
    const types = obj.type.filter((item): item is string => typeof item === 'string')
    if (types.length > 0 && !types.some((type) => matchesType(value, type))) {
      addIssue(ctx, path, `类型应为 ${types.join(' / ')}，实际 ${actualType(value)}`)
      return
    }
  } else if (typeof obj.type === 'string') {
    if (!KNOWN_TYPES.has(obj.type)) {
      warn(ctx, `未知的 type：${obj.type}`)
    } else if (!matchesType(value, obj.type)) {
      addIssue(ctx, path, `类型应为 ${obj.type}，实际 ${actualType(value)}`)
      return
    }
  } else if (obj.type !== undefined) {
    warn(ctx, 'Schema 的 type 应为字符串或字符串数组，已忽略')
  }

  if (Array.isArray(obj.enum) && !obj.enum.some((item) => deepEqual(item, value))) {
    addIssue(
      ctx,
      path,
      `值不在枚举范围（${obj.enum.map((item) => JSON.stringify(item)).join('、')}）`
    )
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'const') && !deepEqual(obj.const, value)) {
    addIssue(ctx, path, `值应等于 ${JSON.stringify(obj.const)}`)
  }

  if (Array.isArray(obj.allOf)) {
    for (const item of obj.allOf) validateNode(item, value, path, ctx)
  }
  if (Array.isArray(obj.anyOf)) {
    if (!obj.anyOf.some((item) => branchIssues(item, value, path, ctx).length === 0)) {
      addIssue(ctx, path, '值不符合 anyOf 中任一 schema')
    }
  }
  if (Array.isArray(obj.oneOf)) {
    const matched = obj.oneOf.filter((item) => branchIssues(item, value, path, ctx).length === 0)
    if (matched.length === 0) {
      addIssue(ctx, path, '值不符合 oneOf 中任一 schema')
    } else if (matched.length > 1) {
      addIssue(ctx, path, `值同时匹配了 oneOf 中 ${matched.length} 个 schema，应只匹配 1 个`)
    }
  }
  if (obj.not !== undefined && branchIssues(obj.not, value, path, ctx).length === 0) {
    addIssue(ctx, path, '值不应满足 not 指定的 schema')
  }
  if (obj.if !== undefined) {
    const matched = branchIssues(obj.if, value, path, ctx).length === 0
    if (matched && obj.then !== undefined) validateNode(obj.then, value, path, ctx)
    if (!matched && obj.else !== undefined) validateNode(obj.else, value, path, ctx)
  }

  if (typeof value === 'number') validateNumber(obj, value, path, ctx)
  if (typeof value === 'string') validateString(obj, value, path, ctx)
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    validateObject(obj, value as Record<string, unknown>, path, ctx)
  }
  if (Array.isArray(value)) validateArray(obj, value, path, ctx)
}

/** 用 JSON Schema 校验一个已 JSON.parse 的值；返回带路径的问题列表。 */
export function validateJsonSchema(schema: unknown, value: unknown): JsonSchemaValidationResult {
  if (schema === null || (typeof schema !== 'object' && typeof schema !== 'boolean')) {
    return {
      valid: false,
      issues: [{ path: '$', message: 'Schema 必须是对象或布尔值' }],
      warnings: [],
      truncated: false
    }
  }
  const ctx: ValidateContext = {
    root: schema,
    issues: [],
    warnings: new Set(),
    truncated: false
  }
  validateNode(schema, value, '$', ctx)
  return {
    valid: ctx.issues.length === 0,
    issues: ctx.issues,
    warnings: [...ctx.warnings],
    truncated: ctx.truncated
  }
}

/* ---------- 从 JSON 样本生成 Schema ---------- */

type Schema = Record<string, unknown>

function schemaKey(schema: Schema): string {
  return stableKey(schema)
}

function uniqueSchemas(list: Schema[]): Schema[] {
  const seen = new Set<string>()
  const out: Schema[] = []
  for (const item of list) {
    const key = schemaKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function mergeSchemas(list: Schema[], depth: number): Schema {
  const unique = uniqueSchemas(list)
  if (unique.length === 0) return {}
  if (unique.length === 1) return unique[0]!

  const types = new Set(
    unique.map((item) => (typeof item.type === 'string' ? item.type : 'unknown'))
  )
  if (types.has('integer') && types.size === 2 && types.has('number')) return { type: 'number' }
  if (types.size === 1) {
    const type = [...types][0]
    if (type === 'object') {
      const properties: Record<string, Schema> = {}
      const allKeys = new Set<string>()
      for (const item of unique) {
        const props = asRecord(item.properties) ?? {}
        for (const key of Object.keys(props)) allKeys.add(key)
      }
      for (const key of allKeys) {
        const candidates: Schema[] = []
        for (const item of unique) {
          const props = asRecord(item.properties) ?? {}
          if (Object.prototype.hasOwnProperty.call(props, key)) {
            candidates.push((asRecord(props[key]) ?? {}) as Schema)
          }
        }
        properties[key] = mergeSchemas(candidates, depth + 1)
      }
      let required: string[] | undefined
      for (const item of unique) {
        const req = Array.isArray(item.required)
          ? item.required.filter((key): key is string => typeof key === 'string')
          : []
        required = required === undefined ? req : required.filter((key) => req.includes(key))
      }
      const schema: Schema = { type: 'object', properties }
      if (required && required.length > 0) schema.required = required
      return schema
    }
    if (type === 'array') {
      const itemSchemas = unique
        .map((item) => asRecord(item.items))
        .filter((item): item is Record<string, unknown> => Boolean(item))
      if (itemSchemas.length === 0) return { type: 'array' }
      return { type: 'array', items: mergeSchemas(itemSchemas, depth + 1) }
    }
    if (
      type === 'null' ||
      type === 'boolean' ||
      type === 'string' ||
      type === 'number' ||
      type === 'integer'
    ) {
      return { type }
    }
  }
  return { anyOf: unique }
}

function inferSchema(value: unknown, depth: number): Schema {
  if (depth > 20) return {}
  if (value === null) return { type: 'null' }
  if (Array.isArray(value)) {
    if (value.length === 0) return { type: 'array' }
    const items = value.map((item) => inferSchema(item, depth + 1))
    return { type: 'array', items: mergeSchemas(items, depth + 1) }
  }
  if (typeof value === 'string') return { type: 'string' }
  if (typeof value === 'boolean') return { type: 'boolean' }
  if (typeof value === 'number') {
    return { type: Number.isInteger(value) ? 'integer' : 'number' }
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 0) return { type: 'object' }
    const properties: Record<string, Schema> = {}
    for (const key of keys) properties[key] = inferSchema(record[key], depth + 1)
    return { type: 'object', properties, required: keys }
  }
  return {}
}

/** 从 JSON 样本推断一份 draft-07 Schema（对象数组合并属性，required 取交集）。 */
export function generateJsonSchema(sample: unknown): Record<string, unknown> {
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    ...inferSchema(sample, 0)
  }
}

/** 生成格式化后的 Schema JSON 文本，供复制 / 保存。 */
export function generateJsonSchemaText(sample: unknown): string {
  return `${JSON.stringify(generateJsonSchema(sample), null, 2)}\n`
}
