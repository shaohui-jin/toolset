import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  generateJsonSchema,
  generateJsonSchemaText,
  validateJsonSchema
} from '../../src/shared/json-schema.ts'

function validate(schema: unknown, value: unknown) {
  return validateJsonSchema(schema, value)
}

function messages(result: ReturnType<typeof validate>): string {
  return result.issues.map((item) => `${item.path}: ${item.message}`).join('\n')
}

test('JSON Schema：type、required、properties 与 additionalProperties', () => {
  const schema = {
    type: 'object',
    required: ['name', 'age'],
    properties: {
      name: { type: 'string', minLength: 2 },
      age: { type: 'integer', minimum: 0 },
      email: { type: 'string', format: 'email' }
    },
    additionalProperties: false
  }
  const ok = validate(schema, { name: 'Ada', age: 36, email: 'a@b.co' })
  assert.equal(ok.valid, true, messages(ok))

  const missing = validate(schema, { age: 1 })
  assert.equal(missing.valid, false)
  assert.ok(missing.issues.some((i) => i.path === '$.name' && /必填/.test(i.message)))

  const wrongType = validate(schema, { name: 'Ada', age: '36' })
  assert.ok(wrongType.issues.some((i) => i.path === '$.age' && /类型应为 integer/.test(i.message)))

  const extra = validate(schema, { name: 'Ada', age: 1, role: 'admin' })
  assert.ok(extra.issues.some((i) => i.path === '$.role' && /额外属性/.test(i.message)))

  const short = validate(schema, { name: 'A', age: -1 })
  assert.match(messages(short), /长度不能小于 2/)
  assert.match(messages(short), /小于最小值 0/)
})

test('JSON Schema：枚举、常量、嵌套对象、数组与唯一性', () => {
  const schema = {
    $defs: {
      tag: { type: 'string', pattern: '^[a-z]+$' }
    },
    type: 'object',
    properties: {
      status: { enum: ['active', 'closed'] },
      version: { const: 1 },
      tags: {
        type: 'array',
        minItems: 1,
        uniqueItems: true,
        items: { $ref: '#/$defs/tag' }
      },
      pair: {
        type: 'array',
        items: [{ type: 'string' }, { type: 'integer' }],
        additionalItems: false
      },
      user: {
        type: 'object',
        properties: { id: { type: 'number' } },
        required: ['id']
      }
    }
  }
  const ok = validate(schema, {
    status: 'active',
    version: 1,
    tags: ['red', 'blue'],
    pair: ['x', 2],
    user: { id: 1.5 }
  })
  assert.equal(ok.valid, true, messages(ok))

  const bad = validate(schema, {
    status: 'pending',
    version: 2,
    tags: ['red', 'red', 'BAD'],
    pair: ['x', 'y', true],
    user: {}
  })
  assert.equal(bad.valid, false)
  assert.match(messages(bad), /枚举范围/)
  assert.match(messages(bad), /应等于 1/)
  assert.match(messages(bad), /\$\.tags\[1\]: 数组元素必须唯一/)
  assert.match(messages(bad), /\$\.tags\[2\].*不符合格式/)
  assert.match(messages(bad), /\$\.pair\[1\]: 类型应为 integer/)
  assert.match(messages(bad), /\$\.pair\[2\]: 不允许额外的数组元素/)
  assert.match(messages(bad), /\$\.user\.id: 缺少必填属性/)
})

test('JSON Schema：组合关键字 anyOf / oneOf / allOf / not / if-then-else', () => {
  assert.equal(validate({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, 3).valid, true)
  assert.equal(validate({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, true).valid, false)

  const oneOf = validate({ oneOf: [{ type: 'integer' }, { minimum: 0 }] }, 5)
  assert.equal(oneOf.valid, false)
  assert.match(messages(oneOf), /同时匹配了 oneOf/)
  assert.equal(validate({ oneOf: [{ type: 'integer' }, { type: 'string' }] }, 'x').valid, true)

  const allOf = validate({ allOf: [{ minimum: 0 }, { maximum: 10 }] }, 12)
  assert.match(messages(allOf), /大于最大值 10/)

  assert.equal(validate({ not: { type: 'string' } }, 1).valid, true)
  assert.equal(validate({ not: { type: 'string' } }, 'x').valid, false)

  const conditional = {
    if: { properties: { kind: { const: 'a' } }, required: ['kind'] },
    then: { required: ['x'] },
    else: { required: ['y'] }
  }
  assert.equal(validate(conditional, { kind: 'a', x: 1 }).valid, true)
  assert.equal(validate(conditional, { kind: 'a' }).valid, false)
  assert.equal(validate(conditional, { kind: 'b', y: 1 }).valid, true)
  assert.equal(validate(conditional, { kind: 'b', x: 1 }).valid, false)
})

test('JSON Schema：数值、字符串格式、模式属性与依赖', () => {
  const schema = {
    type: 'object',
    patternProperties: { '^x-': { type: 'string' } },
    propertyNames: { minLength: 1 },
    dependentRequired: { card: ['cvv'] },
    properties: {
      card: { type: 'string' },
      cvv: { type: 'string' },
      score: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100, multipleOf: 2 },
      code: { type: 'string', format: 'uuid' },
      day: { type: 'string', format: 'date' }
    }
  }
  const ok = validate(schema, {
    'x-trace': 'abc',
    card: '1234',
    cvv: '000',
    score: 42,
    code: '123e4567-e89b-12d3-a456-426614174000',
    day: '2026-12-30'
  })
  assert.equal(ok.valid, true, messages(ok))

  const bad = validate(schema, {
    'x-num': 1,
    card: '1234',
    score: -3,
    code: 'nope',
    day: '2026-02-30'
  })
  const text = messages(bad)
  assert.match(text, /\$\.cvv: 属性 "card" 存在时必须有属性 "cvv"/)
  assert.match(text, /multipleOf|倍数/)
  assert.match(text, /必须大于 0/)
  assert.match(text, /format|uuid/)
  assert.match(text, /\$\.day.*date/)
  assert.match(text, /\$\["x-num"\].*类型应为 string/)
})

test('JSON Schema：schema 本身异常与未支持关键字提示', () => {
  assert.equal(validateJsonSchema('nope', 1).valid, false)
  assert.equal(validateJsonSchema(true, { a: 1 }).valid, true)
  const falseSchema = validateJsonSchema(false, 1)
  assert.equal(falseSchema.valid, false)
  assert.match(messages(falseSchema), /false schema/)

  const unknown = validate(
    { type: 'object', unevaluatedProperties: false, customKeyword: true },
    {}
  )
  assert.equal(unknown.valid, true)
  assert.ok(unknown.warnings.some((w) => /unevaluatedProperties/.test(w)))
  assert.ok(unknown.warnings.some((w) => /customKeyword/.test(w)))
  // x- 扩展关键字不提示
  assert.equal(
    validate({ 'x-meta': 1 }, {}).warnings.some((w) => /x-meta/.test(w)),
    false
  )
  // 外部 $ref 与未知 format 给提示而不是崩
  const external = validate({ $ref: 'https://example.com/schema.json' }, 1)
  assert.equal(external.valid, true)
  assert.ok(external.warnings.some((w) => /外部 \$ref/.test(w)))
  const format = validate({ type: 'string', format: 'weird' }, 'x')
  assert.ok(format.warnings.some((w) => /weird/.test(w)))
})

test('从 JSON 样本生成 Schema：对象、数组与合并', () => {
  const schema = generateJsonSchema({
    id: 1,
    name: 'Ada',
    active: true,
    score: 9.5,
    meta: { city: '上海' },
    tags: ['a', 'b'],
    items: [{ a: 1, b: 'x' }, { a: 2 }],
    empty: [],
    mixed: [1, 1.5]
  })
  assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#')
  assert.equal(schema.type, 'object')
  assert.deepEqual(schema.required, [
    'id',
    'name',
    'active',
    'score',
    'meta',
    'tags',
    'items',
    'empty',
    'mixed'
  ])
  const props = schema.properties as Record<string, Record<string, unknown>>
  assert.deepEqual(props.id, { type: 'integer' })
  assert.deepEqual(props.score, { type: 'number' })
  assert.deepEqual(props.meta, {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city']
  })
  assert.deepEqual(props.tags, { type: 'array', items: { type: 'string' } })
  assert.deepEqual(props.empty, { type: 'array' })
  assert.deepEqual(props.mixed, { type: 'array', items: { type: 'number' } })
  assert.deepEqual(props.items, {
    type: 'array',
    items: {
      type: 'object',
      properties: { a: { type: 'integer' }, b: { type: 'string' } },
      required: ['a']
    }
  })

  // 生成的 Schema 能反过来通过校验
  const result = validate(schema, {
    id: 1,
    name: 'Ada',
    active: true,
    score: 9.5,
    meta: { city: '上海' },
    tags: ['a'],
    items: [{ a: 3, b: 'y' }],
    empty: [],
    mixed: [2]
  })
  assert.equal(result.valid, true, messages(result))

  assert.deepEqual(generateJsonSchema([]), {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'array'
  })
  assert.deepEqual(generateJsonSchema('x'), {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'string'
  })
  assert.ok(generateJsonSchemaText({ a: 1 }).includes('"type": "object"'))
})
