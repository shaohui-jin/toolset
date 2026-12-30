import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderMarkdown } from '../../src/shared/markdown.ts'

test('Markdown：标题、段落与行内语法', () => {
  const html = renderMarkdown('# 标题\n\n正文 **粗体** 与 *斜体* 与 `code` 与 ~~删除~~')
  assert.ok(html.includes('<h1>标题</h1>'))
  assert.ok(html.includes('<strong>粗体</strong>'))
  assert.ok(html.includes('<em>斜体</em>'))
  assert.ok(html.includes('<code>code</code>'))
  assert.ok(html.includes('<del>删除</del>'))
  assert.ok(html.includes('<p>正文'))
  // snake_case 不应被当成斜体
  assert.ok(renderMarkdown('snake_case_name').includes('snake_case_name'))
})

test('Markdown：围栏代码块保留原文并转义', () => {
  const html = renderMarkdown('```ts\nconst a = "<x>" & 1\n```')
  assert.ok(html.includes('<pre class="md-pre"><code class="language-ts">'))
  assert.ok(html.includes('const a = &quot;&lt;x&gt;&quot; &amp; 1'))
  assert.equal(html.includes('<x>'), false)
})

test('Markdown：原始 HTML 与危险链接被拦下，图片不自动加载', () => {
  const html = renderMarkdown(
    '<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n![图](https://a.com/x.png)'
  )
  assert.equal(html.includes('<script>'), false)
  assert.ok(html.includes('&lt;script&gt;'))
  assert.equal(html.includes('href="javascript:'), false)
  assert.equal(html.includes('<img'), false)
  assert.ok(html.includes('图片：图'))
  assert.ok(html.includes('href="https://a.com/x.png"'))
  assert.ok(
    renderMarkdown('[官网](https://example.com/a?b=1)').includes('href="https://example.com/a?b=1"')
  )
})

test('Markdown：列表（嵌套、有序、任务）', () => {
  const ul = renderMarkdown('- a\n  - b\n- c')
  assert.ok(ul.includes('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>'))
  const ol = renderMarkdown('1. 一\n2. 二')
  assert.ok(ol.includes('<ol><li>一</li><li>二</li></ol>'))
  const task = renderMarkdown('- [x] 完成\n- [ ] 待办')
  assert.ok(task.includes('<li>☑ 完成</li>'))
  assert.ok(task.includes('<li>☐ 待办</li>'))
})

test('Markdown：表格、引用与分隔线', () => {
  const table = renderMarkdown('| 名称 | 数量 |\n| :--- | ---: |\n| 苹果 | 3 |\n| 香蕉 | 5 |')
  assert.ok(table.includes('<table>'))
  assert.ok(table.includes('<th class="md-left">名称</th>'))
  assert.ok(table.includes('<th class="md-right">数量</th>'))
  assert.ok(table.includes('<td class="md-left">苹果</td>'))
  assert.ok(table.includes('<td class="md-right">5</td>'))

  const quote = renderMarkdown('> 引用 **粗**')
  assert.ok(quote.includes('<blockquote><p>引用 <strong>粗</strong></p></blockquote>'))
  assert.ok(renderMarkdown('a\n\n---\n\nb').includes('<hr />'))
})
