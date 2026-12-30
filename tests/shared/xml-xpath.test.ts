import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseXml } from '../../src/shared/xml.ts'
import { evaluateXPath, XPathError } from '../../src/shared/xml-xpath.ts'

const STORE_XML = `<store>
  <item id="1" kind="book"><name>Alpha</name><price>10</price></item>
  <item id="2" kind="book"><name>Beta</name><price>25</price></item>
  <item id="3" kind="toy"><name>Gamma</name><price>5</price></item>
</store>`

const store = parseXml(STORE_XML)

test('XPath：绝对路径、后代路径与索引路径', () => {
  const items = evaluateXPath(store, '/store/item')
  assert.equal(items.kind, 'nodeset')
  assert.equal(items.count, 3)
  assert.deepEqual(
    items.matches.map((m) => m.path),
    ['/store/item[1]', '/store/item[2]', '/store/item[3]']
  )
  assert.equal(items.matches[0]?.label, 'item')
  assert.match(items.matches[0]!.value, /Alpha/)
  assert.equal(items.scalar, null)

  const names = evaluateXPath(store, '//name')
  assert.deepEqual(
    names.matches.map((m) => m.value),
    ['Alpha', 'Beta', 'Gamma']
  )
  assert.equal(evaluateXPath(store, '/store/unknown').count, 0)
  // 相对顶层路径也能从文档根走下去
  assert.equal(evaluateXPath(store, 'store/item').count, 3)
  // 只取文档根
  assert.equal(evaluateXPath(store, '/').matches[0]?.kind, 'document')
})

test('XPath：属性轴、谓词、位置与最后一个', () => {
  const byId = evaluateXPath(store, "//item[@id='2']/price")
  assert.equal(byId.count, 1)
  assert.equal(byId.matches[0]?.value, '25')
  assert.equal(byId.matches[0]?.path, '/store/item[2]/price[1]')

  const ids = evaluateXPath(store, '//@id')
  assert.deepEqual(
    ids.matches.map((m) => m.value),
    ['1', '2', '3']
  )
  assert.equal(ids.matches[0]?.kind, 'attribute')
  assert.equal(ids.matches[0]?.label, '@id')

  const first = evaluateXPath(store, '//item[1]/name')
  assert.equal(first.count, 1)
  assert.equal(first.matches[0]?.value, 'Alpha')

  const last = evaluateXPath(store, '//item[last()]/name')
  assert.equal(last.matches[0]?.value, 'Gamma')

  const second = evaluateXPath(store, '//item[position()=2]/@id')
  assert.equal(second.matches[0]?.value, '2')
})

test('XPath：比较运算、逻辑运算与常用函数', () => {
  const cheap = evaluateXPath(store, '//item[price < 10]/name')
  assert.deepEqual(
    cheap.matches.map((m) => m.value),
    ['Gamma']
  )

  const range = evaluateXPath(store, '//item[price > 10 and price < 30]/name')
  assert.deepEqual(
    range.matches.map((m) => m.value),
    ['Beta']
  )

  const contains = evaluateXPath(store, "//item[contains(@kind,'oo')]/@id")
  assert.deepEqual(
    contains.matches.map((m) => m.value),
    ['1', '2']
  )

  const starts = evaluateXPath(store, "//item[starts-with(name,'A')]/@id")
  assert.deepEqual(
    starts.matches.map((m) => m.value),
    ['1']
  )

  const missing = evaluateXPath(store, '//item[not(@missing)]')
  assert.equal(missing.count, 3)

  const localName = evaluateXPath(store, "//*[local-name()='name']")
  assert.equal(localName.count, 3)

  const count = evaluateXPath(store, 'count(//item)')
  assert.equal(count.kind, 'number')
  assert.equal(count.scalar, '3')

  const text = evaluateXPath(store, 'string(/store/item[1]/name)')
  assert.equal(text.kind, 'string')
  assert.equal(text.scalar, 'Alpha')

  const flag = evaluateXPath(store, "boolean(//item[@id='3'])")
  assert.equal(flag.kind, 'boolean')
  assert.equal(flag.scalar, 'true')

  const norm = evaluateXPath(store, "normalize-space('  a   b  ')")
  assert.equal(norm.scalar, 'a b')
  const inline = evaluateXPath(store, '//item[string-length(name) = 4]/@id')
  assert.deepEqual(
    inline.matches.map((m) => m.value),
    ['2']
  )
  const concat = evaluateXPath(store, "concat(/store/item[1]/name, '-', /store/item[2]/name)")
  assert.equal(concat.scalar, 'Alpha-Beta')
})

test('XPath：文本节点、注释与截断上限', () => {
  const doc = parseXml('<root><!-- 注释 --><a>one</a><a>two</a></root>')
  const comments = evaluateXPath(doc, '//comment()')
  assert.equal(comments.count, 1)
  assert.equal(comments.matches[0]?.kind, 'comment')
  assert.equal(comments.matches[0]?.value, ' 注释 ')

  const texts = evaluateXPath(doc, '//a/text()')
  assert.deepEqual(
    texts.matches.map((m) => m.value),
    ['one', 'two']
  )
  assert.equal(texts.matches[0]?.kind, 'text')

  const limited = evaluateXPath(store, '//item', { max: 2 })
  assert.equal(limited.count, 3)
  assert.equal(limited.matches.length, 2)
  assert.equal(limited.truncated, true)
})

test('XPath：命名空间前缀按原样匹配，namespace-uri 取声明值', () => {
  const doc = parseXml(
    '<s:root xmlns:s="urn:s" xml:lang="zh"><s:item>v</s:item><item>plain</item></s:root>'
  )
  assert.equal(evaluateXPath(doc, '//s:item').count, 1)
  assert.equal(evaluateXPath(doc, '//item').count, 1)
  const found = evaluateXPath(doc, '//s:item')
  assert.equal(found.matches[0]?.value, 'v')
  assert.equal(evaluateXPath(doc, 'namespace-uri(//s:item)').scalar, 'urn:s')
  assert.equal(evaluateXPath(doc, 'local-name(//s:item)').scalar, 'item')
  assert.equal(evaluateXPath(doc, 'name(//s:item)').scalar, 's:item')
  assert.equal(evaluateXPath(doc, '//s:*').count, 2)
  assert.equal(
    evaluateXPath(doc, 'namespace-uri(//@xml:lang)').scalar,
    'http://www.w3.org/XML/1998/namespace'
  )
})

test('XPath：语法与函数错误给出可读提示', () => {
  assert.throws(() => evaluateXPath(store, ''), /请输入 XPath 表达式/)
  assert.throws(() => evaluateXPath(store, '//item[price'), XPathError)
  assert.throws(() => evaluateXPath(store, '//item[contains(@id)]'), /需要 2 个参数/)
  assert.throws(() => evaluateXPath(store, 'foo()'), /未知函数 foo/)
  assert.throws(() => evaluateXPath(store, '//name | //price'), /暂不支持 \| 联合查询/)
  assert.throws(() => evaluateXPath(store, '//item['), /表达式不完整|谓词/)
  assert.throws(() => evaluateXPath(store, '/store/item]'), /多余的内容/)
})
