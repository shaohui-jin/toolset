import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseXml } from '../../src/shared/xml.ts'
import { validateAgainstXsd } from '../../src/shared/xml-xsd.ts'

function validate(xml: string, xsd: string) {
  return validateAgainstXsd(parseXml(xml), xsd)
}

const PERSON_XSD = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <xs:element name="person">
    <xs:complexType>
      <xs:sequence>
        <xs:element name="name" type="xs:string"/>
        <xs:element name="age" type="xs:integer"/>
        <xs:element name="email" type="xs:string" minOccurs="0" maxOccurs="unbounded"/>
      </xs:sequence>
      <xs:attribute name="id" type="xs:int" use="required"/>
    </xs:complexType>
  </xs:element>
</xs:schema>`

test('XSD：基本 sequence 与必填属性校验', () => {
  const ok = validate(
    '<person id="9"><name>Ada</name><age>36</age><email>a@b.c</email></person>',
    PERSON_XSD
  )
  assert.equal(ok.valid, true, JSON.stringify(ok.issues))
  assert.deepEqual(ok.issues, [])

  const missingAttr = validate('<person><name>Ada</name><age>36</age></person>', PERSON_XSD)
  assert.equal(missingAttr.valid, false)
  assert.ok(missingAttr.issues.some((i) => /缺少必需属性 @id/.test(i.message)))
  assert.equal(missingAttr.issues[0]?.path, '/person/@id')

  const badAge = validate('<person id="1"><name>Ada</name><age>abc</age></person>', PERSON_XSD)
  assert.ok(badAge.issues.some((i) => /不是有效的整数/.test(i.message)))
  assert.ok(badAge.issues.some((i) => i.path === '/person/age[1]'))

  const badAttr = validate('<person id="abc"><name>Ada</name><age>3</age></person>', PERSON_XSD)
  assert.ok(badAttr.issues.some((i) => i.path === '/person/@id' && /整数/.test(i.message)))

  const missingChild = validate('<person id="1"><age>3</age></person>', PERSON_XSD)
  assert.ok(missingChild.issues.some((i) => /不符合内容模型/.test(i.message)))
  assert.match(missingChild.issues[0]!.message, /期望：.*name.*age/)

  const extra = validate(
    '<person id="1"><name>A</name><age>3</age><email>a</email><other/></person>',
    PERSON_XSD
  )
  assert.ok(extra.issues.some((i) => /不符合内容模型/.test(i.message)))

  const order = validate('<person id="1"><age>3</age><name>A</name></person>', PERSON_XSD)
  assert.equal(order.valid, false)
})

test('XSD：命名 simpleType 的枚举、正则、长度与数值范围', () => {
  const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:simpleType name="Status">
      <xs:restriction base="xs:string">
        <xs:enumeration value="active"/>
        <xs:enumeration value="closed"/>
      </xs:restriction>
    </xs:simpleType>
    <xs:simpleType name="Code">
      <xs:restriction base="xs:string">
        <xs:pattern value="[A-Z]{2}-\\d{2}"/>
      </xs:restriction>
    </xs:simpleType>
    <xs:simpleType name="ShortText">
      <xs:restriction base="xs:string">
        <xs:minLength value="2"/>
        <xs:maxLength value="5"/>
      </xs:restriction>
    </xs:simpleType>
    <xs:complexType name="Item">
      <xs:sequence>
        <xs:element name="status" type="Status"/>
        <xs:element name="code" type="Code"/>
        <xs:element name="label" type="ShortText"/>
        <xs:element name="count">
          <xs:simpleType>
            <xs:restriction base="xs:integer">
              <xs:minInclusive value="1"/>
              <xs:maxInclusive value="10"/>
            </xs:restriction>
          </xs:simpleType>
        </xs:element>
      </xs:sequence>
    </xs:complexType>
    <xs:element name="item" type="Item"/>
  </xs:schema>`

  const ok = validate(
    '<item><status>active</status><code>AB-12</code><label>ok</label><count>10</count></item>',
    xsd
  )
  assert.equal(ok.valid, true, JSON.stringify(ok.issues))

  const bad = validate(
    '<item><status>pending</status><code>ab-1</code><label>x</label><count>11</count></item>',
    xsd
  )
  assert.equal(bad.valid, false)
  const messages = bad.issues.map((i) => i.message).join('\n')
  assert.match(messages, /不在枚举范围/)
  assert.match(messages, /不符合格式/)
  assert.match(messages, /长度不能小于 2/)
  assert.match(messages, /大于最大值 10/)
})

test('XSD：继承（complexContent extension）、choice 与未知属性', () => {
  const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:complexType name="Base">
      <xs:sequence>
        <xs:element name="id" type="xs:int"/>
      </xs:sequence>
      <xs:attribute name="version" type="xs:string"/>
    </xs:complexType>
    <xs:complexType name="Extended">
      <xs:complexContent>
        <xs:extension base="Base">
          <xs:sequence>
            <xs:choice>
              <xs:element name="a" type="xs:string"/>
              <xs:element name="b" type="xs:string"/>
            </xs:choice>
          </xs:sequence>
          <xs:attribute name="extra" type="xs:boolean"/>
        </xs:extension>
      </xs:complexContent>
    </xs:complexType>
    <xs:element name="doc" type="Extended"/>
  </xs:schema>`

  const ok = validate('<doc version="1" extra="true"><id>5</id><a>x</a></doc>', xsd)
  assert.equal(ok.valid, true, JSON.stringify(ok.issues))

  const badAttribute = validate('<doc extra="maybe"><id>5</id><b>x</b></doc>', xsd)
  assert.ok(badAttribute.issues.some((i) => /@extra/.test(i.message) && /布尔/.test(i.message)))

  const unknown = '<doc foo="1"><id>5</id><a>x</a></doc>'
  const unknownResult = validate(unknown, xsd)
  assert.ok(unknownResult.issues.some((i) => /未声明的属性 @foo/.test(i.message)))

  const both = validate('<doc><id>5</id><a>x</a><b>y</b></doc>', xsd)
  assert.equal(both.valid, false)
  assert.ok(both.issues.some((i) => /不符合内容模型/.test(i.message)))

  const noId = validate('<doc><a>x</a></doc>', xsd)
  assert.equal(noId.valid, false)
})

test('XSD：simpleContent 文本类型与属性', () => {
  const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:element name="price">
      <xs:complexType>
        <xs:simpleContent>
          <xs:extension base="xs:decimal">
            <xs:attribute name="currency" type="xs:string" use="required"/>
          </xs:extension>
        </xs:simpleContent>
      </xs:complexType>
    </xs:element>
  </xs:schema>`

  assert.equal(validate('<price currency="CNY">12.50</price>', xsd).valid, true)
  const badText = validate('<price currency="CNY">abc</price>', xsd)
  assert.ok(badText.issues.some((i) => /十进制数/.test(i.message)))
  const noCurrency = validate('<price>12</price>', xsd)
  assert.ok(noCurrency.issues.some((i) => /缺少必需属性 @currency/.test(i.message)))
  const child = validate('<price currency="CNY"><x/></price>', xsd)
  assert.ok(child.issues.some((i) => /不允许子元素 <x>/.test(i.message)))
})

test('XSD：targetNamespace、前缀与限定/非限定元素', () => {
  const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:demo"
      targetNamespace="urn:demo" elementFormDefault="qualified">
    <xs:element name="root" type="tns:RootType"/>
    <xs:complexType name="RootType">
      <xs:sequence>
        <xs:element name="item" type="xs:string" maxOccurs="unbounded"/>
      </xs:sequence>
    </xs:complexType>
  </xs:schema>`

  const defaultNs = validate('<root xmlns="urn:demo"><item>a</item><item>b</item></root>', xsd)
  assert.equal(defaultNs.valid, true, JSON.stringify(defaultNs.issues))

  const prefixed = validate('<d:root xmlns:d="urn:demo"><d:item>x</d:item></d:root>', xsd)
  assert.equal(prefixed.valid, true, JSON.stringify(prefixed.issues))

  const wrongChild = validate('<root xmlns="urn:demo"><other/></root>', xsd)
  assert.equal(wrongChild.valid, false)
})

test('XSD：mixed、attributeGroup、group 引用与无命名空间 schema', () => {
  const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:attributeGroup name="Common">
      <xs:attribute name="lang" type="xs:string"/>
      <xs:attribute name="rev" type="xs:integer" use="required"/>
    </xs:attributeGroup>
    <xs:group name="Body">
      <xs:sequence>
        <xs:element name="b" type="xs:string" minOccurs="0"/>
        <xs:element name="i" type="xs:string" minOccurs="0"/>
      </xs:sequence>
    </xs:group>
    <xs:element name="note">
      <xs:complexType mixed="true">
        <xs:sequence>
          <xs:group ref="Body"/>
        </xs:sequence>
        <xs:attributeGroup ref="Common"/>
      </xs:complexType>
    </xs:element>
  </xs:schema>`

  const ok = validate('<note rev="1" lang="zh">你好 <b>世界</b>!</note>', xsd)
  assert.equal(ok.valid, true, JSON.stringify(ok.issues))

  const missing = validate('<note lang="zh"/>', xsd)
  assert.ok(missing.issues.some((i) => /缺少必需属性 @rev/.test(i.message)))

  const badOrder = validate('<note rev="1"><i>x</i><b>y</b></note>', xsd)
  assert.equal(badOrder.valid, false)
})

test('XSD：xs:all、xs:union、xs:list 与元素 ref', () => {
  const xsd = `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:tns="urn:t" targetNamespace="urn:t" elementFormDefault="qualified">
    <xs:simpleType name="Size">
      <xs:union memberTypes="xs:integer">
        <xs:simpleType>
          <xs:restriction base="xs:string">
            <xs:enumeration value="small"/>
            <xs:enumeration value="large"/>
          </xs:restriction>
        </xs:simpleType>
      </xs:union>
    </xs:simpleType>
    <xs:simpleType name="IntList">
      <xs:list itemType="xs:integer"/>
    </xs:simpleType>
    <xs:element name="id" type="xs:int"/>
    <xs:element name="score" type="IntList"/>
    <xs:complexType name="Bag">
      <xs:all>
        <xs:element ref="tns:id"/>
        <xs:element name="size" type="tns:Size"/>
        <xs:element name="score" type="tns:IntList" minOccurs="0"/>
        <xs:element name="note" type="xs:string" minOccurs="0"/>
      </xs:all>
    </xs:complexType>
    <xs:element name="bag" type="tns:Bag"/>
  </xs:schema>`

  const ok = validate(
    '<bag xmlns="urn:t"><note>hi</note><size>small</size><id>7</id><score>1 2 3</score></bag>',
    xsd
  )
  assert.equal(ok.valid, true, JSON.stringify(ok.issues))

  const okNumber = validate('<bag xmlns="urn:t"><size>42</size><id>7</id></bag>', xsd)
  assert.equal(okNumber.valid, true, JSON.stringify(okNumber.issues))

  const badUnion = validate('<bag xmlns="urn:t"><size>medium</size><id>7</id></bag>', xsd)
  assert.equal(badUnion.valid, false)
  assert.ok(badUnion.issues.some((i) => /xs:union/.test(i.message)))

  const badList = validate(
    '<bag xmlns="urn:t"><size>small</size><id>7</id><score>1 x 3</score></bag>',
    xsd
  )
  assert.ok(badList.issues.some((i) => /第 2 项/.test(i.message)))

  const dup = validate('<bag xmlns="urn:t"><size>small</size><id>7</id><id>8</id></bag>', xsd)
  assert.equal(dup.valid, false)
})

test('XSD：根元素未声明、XSD 解析失败与未支持结构提示', () => {
  const xml = parseXml('<unknown/>')
  const unknownRoot = validateAgainstXsd(xml, PERSON_XSD)
  assert.equal(unknownRoot.valid, false)
  assert.match(unknownRoot.issues[0]!.message, /未在 XSD 中声明的根元素 <unknown>/)

  assert.throws(
    () =>
      validateAgainstXsd(
        parseXml('<a/>'),
        '<xs:notSchema xmlns:xs="http://www.w3.org/2001/XMLSchema"/>'
      ),
    /XSD 根元素必须是 xs:schema/
  )
  assert.throws(() => validateAgainstXsd(parseXml('<a/>'), '<xs:schema'), /XSD 解析失败/)

  const withInclude = validateAgainstXsd(
    parseXml('<note rev="1"/>'),
    `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
      <xs:include schemaLocation="other.xsd"/>
      <xs:element name="note">
        <xs:complexType>
          <xs:attribute name="rev" type="xs:integer" use="required"/>
          <xs:simpleType/>
        </xs:complexType>
      </xs:element>
    </xs:schema>`
  )
  assert.equal(withInclude.valid, true, JSON.stringify(withInclude.issues))
  assert.ok(withInclude.warnings.some((w) => /xs:include/.test(w)))
})
