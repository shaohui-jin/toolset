/**
 * 轻量 Markdown 渲染（常见子集），纯函数、零依赖。
 *
 * 支持：标题、段落、围栏代码块、引用、有序 / 无序列表（含嵌套与任务列表）、
 * GFM 表格（左 / 中 / 右对齐）、分隔线；行内代码、粗体、斜体、删除线、链接。
 *
 * 安全：所有原文先转义，不执行原始 HTML；链接只放行 http(s) / mailto / 相对地址；
 * 图片不自动加载，只渲染成「图片：说明」链接，不请求任何外部资源。
 */

export function escapeMarkdownHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 链接白名单：http(s)、mailto、相对路径与 #锚点；其它协议（javascript: / data: 等）一律不放行。 */
function safeHref(raw: string): string | null {
  const url = raw.trim()
  if (!url) return null
  if (/^(?:javascript|data|vbscript|file):/i.test(url)) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(?:https?:|mailto:)/i.test(url)) return null
  return url
}

/** 强调语法在已转义文本上做；先粗体 / 删除线再斜体，避免 `**` 被 `*` 先吃掉。 */
function renderEmphasis(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^\w_])_([^_\n]+)_(?=$|[^\w_])/g, '$1<em>$2</em>')
}

function renderInline(raw: string): string {
  const tokens: string[] = []
  const stash = (html: string): string => {
    tokens.push(html)
    return `\uE000${tokens.length - 1}\uE001`
  }

  // 行内代码先抠走，后面不再参与任何语法替换
  let text = raw.replace(/`([^`\n]+)`/g, (_match, code: string) =>
    stash(`<code>${escapeMarkdownHtml(code)}</code>`)
  )

  // 图片：不加载，渲染成链接
  text = text.replace(
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_match, alt: string, url: string) => {
      const label = alt.trim() || '图片'
      const safe = safeHref(url)
      if (!safe) return stash(`<span class="md-img">图片：${escapeMarkdownHtml(label)}</span>`)
      return stash(
        `<a class="md-img" href="${escapeMarkdownHtml(safe)}" target="_blank" rel="noopener noreferrer">图片：${escapeMarkdownHtml(label)}</a>`
      )
    }
  )

  text = text.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_match, label: string, url: string) => {
      const safe = safeHref(url)
      const labelHtml = renderEmphasis(escapeMarkdownHtml(label))
      if (!safe) return stash(labelHtml)
      return stash(
        `<a href="${escapeMarkdownHtml(safe)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`
      )
    }
  )

  text = renderEmphasis(escapeMarkdownHtml(text))
  return text.replace(/\uE000(\d+)\uE001/g, (_match, index: string) => tokens[Number(index)] ?? '')
}

const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const HR_RE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/
const FENCE_RE = /^\s{0,3}(```+|~~~+)\s*([\w.+#-]*)\s*$/
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/

function isTableDelimiter(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return false
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|')
  return cells.length > 0 && cells.every((cell) => /^\s*:?-{1,}:?\s*$/.test(cell))
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => cell.trim())
}

function alignOf(cell: string): 'left' | 'center' | 'right' | null {
  const text = cell.trim()
  const left = text.startsWith(':')
  const right = text.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return null
}

function renderTable(
  headers: string[],
  aligns: ('left' | 'center' | 'right' | null)[],
  rows: string[][]
): string {
  const cellHtml = (tag: 'th' | 'td', text: string, index: number): string => {
    const align = aligns[index]
    const cls = align ? ` class="md-${align}"` : ''
    return `<${tag}${cls}>${renderInline(text)}</${tag}>`
  }
  const head = `<thead><tr>${headers
    .map((header, index) => cellHtml('th', header, index))
    .join('')}</tr></thead>`
  const body =
    rows.length > 0
      ? `<tbody>${rows
          .map(
            (row) =>
              `<tr>${headers
                .map((_header, index) => cellHtml('td', row[index] ?? '', index))
                .join('')}</tr>`
          )
          .join('')}</tbody>`
      : ''
  return `<table>${head}${body}</table>`
}

interface ListEntry {
  indent: number
  ordered: boolean
  text: string
}

function renderList(entries: ListEntry[]): string {
  const html: string[] = []
  let index = 0
  while (index < entries.length) {
    const baseIndent = entries[index]!.indent
    const ordered = entries[index]!.ordered
    const tag = ordered ? 'ol' : 'ul'
    html.push(`<${tag}>`)
    while (
      index < entries.length &&
      entries[index]!.indent === baseIndent &&
      entries[index]!.ordered === ordered
    ) {
      const item = entries[index]!
      index += 1
      const nested: ListEntry[] = []
      while (index < entries.length && entries[index]!.indent > baseIndent) {
        nested.push(entries[index]!)
        index += 1
      }
      let body = item.text
      let task = ''
      const taskMatch = body.match(/^\[([ xX])\]\s+(.*)$/)
      if (taskMatch) {
        task = taskMatch[1]!.toLowerCase() === 'x' ? '☑ ' : '☐ '
        body = taskMatch[2]!
      }
      html.push(
        `<li>${task}${renderInline(body)}${nested.length > 0 ? renderList(nested) : ''}</li>`
      )
    }
    html.push(`</${tag}>`)
  }
  return html.join('')
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]!
  if (HEADING_RE.test(line)) return true
  if (FENCE_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (/^\s{0,3}>/.test(line)) return true
  if (LIST_ITEM_RE.test(line)) return true
  if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1]!)) {
    return true
  }
  return false
}

function renderBlocks(lines: string[]): string {
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    if (!line.trim()) {
      index += 1
      continue
    }

    const fence = line.match(FENCE_RE)
    if (fence) {
      const marker = fence[1]![0]!
      const fenceLength = fence[1]!.length
      const lang = fence[2] ?? ''
      const body: string[] = []
      index += 1
      while (index < lines.length) {
        const current = lines[index]!
        const close = current.match(/^\s{0,3}(```+|~~~+)\s*$/)
        if (close && close[1]![0] === marker && close[1]!.length >= fenceLength) {
          index += 1
          break
        }
        body.push(current)
        index += 1
      }
      const cls = lang ? ` class="language-${escapeMarkdownHtml(lang)}"` : ''
      out.push(
        `<pre class="md-pre"><code${cls}>${escapeMarkdownHtml(body.join('\n'))}</code></pre>`
      )
      continue
    }

    const heading = line.match(HEADING_RE)
    if (heading) {
      const level = heading[1]!.length
      out.push(`<h${level}>${renderInline(heading[2] ?? '')}</h${level}>`)
      index += 1
      continue
    }

    if (HR_RE.test(line)) {
      out.push('<hr />')
      index += 1
      continue
    }

    if (/^\s{0,3}>/.test(line)) {
      const inner: string[] = []
      while (index < lines.length && /^\s{0,3}>/.test(lines[index]!)) {
        inner.push(lines[index]!.replace(/^\s{0,3}>\s?/, ''))
        index += 1
      }
      out.push(`<blockquote>${renderBlocks(inner)}</blockquote>`)
      continue
    }

    if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1]!)) {
      const headers = splitTableRow(line)
      const aligns = splitTableRow(lines[index + 1]!).map(alignOf)
      index += 2
      const rows: string[][] = []
      while (index < lines.length && lines[index]!.trim() && lines[index]!.includes('|')) {
        rows.push(splitTableRow(lines[index]!))
        index += 1
      }
      out.push(renderTable(headers, aligns, rows))
      continue
    }

    if (LIST_ITEM_RE.test(line)) {
      const entries: ListEntry[] = []
      while (index < lines.length) {
        const current = lines[index]!
        const item = current.match(LIST_ITEM_RE)
        if (item) {
          entries.push({
            indent: item[1]!.replace(/\t/g, '  ').length,
            ordered: /\d/.test(item[2]!),
            text: item[3]!
          })
          index += 1
          continue
        }
        // 缩进续行：并入上一项
        if (entries.length > 0 && /^\s{2,}\S/.test(current)) {
          entries[entries.length - 1]!.text += ` ${current.trim()}`
          index += 1
          continue
        }
        // 空行后还是列表项，继续同一个列表块
        if (!current.trim() && index + 1 < lines.length && LIST_ITEM_RE.test(lines[index + 1]!)) {
          index += 1
          continue
        }
        break
      }
      out.push(renderList(entries))
      continue
    }

    const paragraph: string[] = []
    while (index < lines.length) {
      const current = lines[index]!
      if (!current.trim()) break
      if (paragraph.length > 0 && isBlockStart(lines, index)) break
      paragraph.push(current.trim())
      index += 1
    }
    out.push(`<p>${renderInline(paragraph.join(' '))}</p>`)
  }
  return out.join('\n')
}

/** 把 Markdown 原文渲染成安全的 HTML 片段（可直接 v-html）。 */
export function renderMarkdown(source: string): string {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  return renderBlocks(text.split('\n'))
}
