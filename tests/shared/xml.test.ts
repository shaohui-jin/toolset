import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  attributeNamespaceUri,
  buildXmlIndex,
  elementText,
  formatXmlDocument,
  namespaceUriOf,
  parseXml,
  searchXml,
  serializeXmlNode,
  splitQName,
  XmlParseError
} from '../../src/shared/xml.ts'

test('parseXml：声明、注释、DOCTYPE、CDATA、实体与自闭合标签', () => {
  const doc = parseXml(`\uFEFF<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE note [ <!ENTITY foo "bar"> ]>
<!-- 顶部注释 -->
<note id="1" lang="zh">
  <to>Ada &amp; Bob</to>
  <body><![CDATA[<b>raw</b> & 原样]]></body>
  <empty/>
  <?pi data?>
</note>
<!-- 尾部注释 -->`)

  assert.equal(doc.declaration?.version, '1.0')
  assert.equal(doc.declaration?.encoding, 'UTF-8')
  assert.equal(doc.prolog.length, 1)
  assert.equal(doc.epilog.length, 1)
  assert.equal(doc.root.name, 'note')
  assert.equal(doc.root.attributes[0]?.value, '1')
  assert.equal(doc.elementCount, 4)
  const to = doc.root.children.find((item) => item.type === 'element' && item.name === 'to')
  assert.ok(to && to.type === 'element')
  assert.equal(elementText(to), 'Ada & Bob')
  const body = doc.root.children.find((item) => item.type === 'element' && item.name === 'body')
  assert.ok(body && body.type === 'element')
  assert.equal(body.children[0]?.type, 'cdata')
  const empty = doc.root.children.find((item) => item.type === 'element' && item.name === 'empty')
  assert.ok(empty && empty.type === 'element')
  assert.equal(empty.children.length, 0)
  assert.equal(serializeXmlNode(doc.root).includes('<empty/>'), true)
})

test('parseXml：实体解码（数字字符引用）', () => {
  const doc = parseXml('<a x="a &quot;b&quot; &#65; &#x4e2d;">&lt;x&gt;</a>')
  assert.equal(doc.root.attributes[0]?.value, 'a "b" A 中')
  assert.equal(elementText(doc.root), '<x>')
})

test('parseXml：报错带行列号', () => {
  assert.throws(
    () => parseXml('<root>\n  <item>\n</root>'),
    (error: unknown) => {
      assert.ok(error instanceof XmlParseError)
      assert.match(error.message, /结束标签 <\/root> 与开始标签 <item> 不匹配/)
      assert.equal(error.line, 3)
      return true
    }
  )
  assert.throws(() => parseXml('<root><a></root>'), /不匹配/)
  assert.throws(() => parseXml('<root'), /未闭合/)
  assert.throws(() => parseXml('<root a="1" a="2"/>'), /属性重复：a/)
  assert.throws(() => parseXml('<root>&nbsp;</root>'), /不支持的实体 &nbsp;/)
  assert.throws(() => parseXml('<a/><b/>'), /根元素之后不能再有内容/)
  assert.throws(() => parseXml('hello<root/>'), /根元素之前存在多余文本/)
  assert.throws(() => parseXml('<1bad/>'), /元素名称不合法/)
  assert.throws(() => parseXml('<root><!-- 没闭合</root>'), /注释未闭合/)
  assert.throws(() => parseXml('<root><![CDATA[x</root>'), /CDATA 未闭合/)
  assert.throws(() => parseXml(''), /缺少根元素/)
})

test('命名空间：前缀原样保留，记录继承的 xmlns 绑定', () => {
  const doc = parseXml(
    '<root xmlns="urn:default" xmlns:ns="urn:ns"><ns:item ns:attr="1" attr="2"><plain/></ns:item></root>'
  )
  const root = doc.root
  assert.equal(root.namespaces[''], 'urn:default')
  assert.equal(root.namespaces['ns'], 'urn:ns')
  const item = root.children.find((c) => c.type === 'element')!
  assert.ok(item.type === 'element')
  assert.equal(item.name, 'ns:item')
  assert.equal(namespaceUriOf(item), 'urn:ns')
  // 继承父级的默认命名空间
  assert.equal(item.namespaces[''], 'urn:default')
  assert.equal(splitQName(item.name).local, 'item')
  assert.equal(splitQName(item.name).prefix, 'ns')
  const nsAttr = item.attributes.find((a) => a.name === 'ns:attr')!
  const plainAttr = item.attributes.find((a) => a.name === 'attr')!
  assert.equal(nsAttr.namespace, false)
  assert.equal(attributeNamespaceUri(item, nsAttr), 'urn:ns')
  assert.equal(attributeNamespaceUri(item, plainAttr), '')
  const xmlnsAttr = root.attributes.find((a) => a.name === 'xmlns:ns')!
  assert.equal(xmlnsAttr.namespace, true)
  // 未声明的前缀保留原样，URI 为空
  const bare = parseXml('<a:b/>').root
  assert.equal(namespaceUriOf(bare), '')
})

test('buildXmlIndex：路径唯一，同名元素带序号', () => {
  const doc = parseXml(
    '<root><item id="1">a</item><!--c--><item id="2">b<sub/></item><item id="3"/></root>'
  )
  const index = buildXmlIndex(doc)
  const rootPath = index.paths.get(doc.root)
  assert.equal(rootPath, '/root')
  const items = index.elements.filter((el) => el.name === 'item')
  assert.deepEqual(
    items.map((el) => index.paths.get(el)),
    ['/root/item[1]', '/root/item[2]', '/root/item[3]']
  )
  const firstAttr = items[0]!.attributes[0]!
  assert.equal(index.paths.get(firstAttr), '/root/item[1]/@id')
  const textNode = items[0]!.children[0]!
  assert.equal(index.paths.get(textNode), '/root/item[1]/text()[1]')
  const comment = doc.root.children.find((c) => c.type === 'comment')!
  assert.equal(index.paths.get(comment), '/root/comment()[1]')
  assert.equal(index.parents.get(items[0]!), doc.root)
  assert.equal(index.parents.get(doc.root), null)
})

test('searchXml：搜标签、属性名/值、文本与注释，忽略纯空白文本', () => {
  const doc = parseXml(
    '<root><item id="abc">Hello World</item><!--needle comment--><other><item>HELLO again</item></other></root>'
  )
  const hitItem = searchXml(doc, 'item')
  assert.equal(hitItem.matches.length, 2)
  assert.equal(hitItem.matches[0]?.path, '/root/item[1]')
  assert.equal(hitItem.matches[0]?.kind, 'element')

  const hitAttr = searchXml(doc, 'abc')
  assert.equal(hitAttr.matches.length, 1)
  assert.equal(hitAttr.matches[0]?.kind, 'attribute')
  assert.equal(hitAttr.matches[0]?.path, '/root/item[1]/@id')

  const hitText = searchXml(doc, 'hello')
  assert.equal(hitText.matches.length, 2)
  assert.ok(hitText.matches.every((m) => m.kind === 'text'))

  const hitComment = searchXml(doc, 'needle')
  assert.equal(hitComment.matches.length, 1)
  assert.equal(hitComment.matches[0]?.kind, 'comment')

  const limited = searchXml(doc, 'item', 1)
  assert.equal(limited.matches.length, 1)
  assert.equal(limited.truncated, true)

  assert.equal(searchXml(doc, '   ').matches.length, 0)
})

test('formatXmlDocument：缩进输出，叶子与混合内容保持行内', () => {
  const doc = parseXml(
    '<?xml version="1.0" encoding="UTF-8"?><!--c--><root a="1"><item>text</item><group><sub/></group><mixed>hi<b>x</b></mixed></root>'
  )
  const formatted = formatXmlDocument(doc)
  assert.match(formatted, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<!--c-->\n<root a="1">/)
  assert.match(formatted, /\n {2}<item>text<\/item>/)
  assert.match(formatted, /\n {2}<group>\n {4}<sub\/>\n {2}<\/group>/)
  assert.match(formatted, /\n {2}<mixed>hi<b>x<\/b><\/mixed>/)
})
