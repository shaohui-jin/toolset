<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import {
  MAX_CSV_ROWS,
  MAX_DATA_FILE_BYTES,
  decodeDataBytes,
  delimiterLabel,
  filterCsvRows,
  guessDataKind,
  guessPastedKind,
  isJsonContainer,
  jsonKindOf,
  jsonPathKey,
  jsonPreviewOf,
  parseCsv,
  searchJson,
  sortCsvRows,
  type CsvTable,
  type DataFileKind,
  type JsonKind
} from '../../../shared/data-viewer'
import {
  buildLogView,
  logLevelCounts,
  parseLogLines,
  type LogLine,
  type LogViewResult
} from '../../../shared/log-view'
import { renderMarkdown } from '../../../shared/markdown'
import {
  generateJsonSchemaText,
  validateJsonSchema,
  type JsonSchemaValidationResult
} from '../../../shared/json-schema'
import {
  buildXmlIndex,
  childElements,
  elementText,
  formatXmlDocument,
  parseXml,
  searchXml,
  serializeXmlNode,
  type XmlDocument,
  type XmlElement,
  type XmlIndex,
  type XmlNode
} from '../../../shared/xml'
import { evaluateXPath, type XPathResult } from '../../../shared/xml-xpath'
import { validateAgainstXsd, type XsdValidationResult } from '../../../shared/xml-xsd'
import type { CsvPagedInfo } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * JSON / CSV / XML / Markdown / 日志查看器。只读。
 *
 * JSON：折叠树 + 键值搜索（最多 200 条命中），大数组/对象每层只铺前 200 项；
 * CSV：表头排序、任意列过滤、分页，最多解析 5000 行数据；
 * XML：折叠树 + 标签/属性/文本搜索、XPath 查询（常用子集）、选 XSD 文件校验；
 * Markdown：本地渲染预览（不执行原始 HTML、不加载外部图片）；
 * 日志：按级别高亮、关键词 / 正则过滤，打开的文件还能「跟随文件」自动追新；
 * 全部在本机解析，不写回原文件；拖文件进来或点「打开文件」。
 */

const CSV_PAGE_SIZE = 200
const JSON_CHILD_LIMIT = 200
const JSON_SEARCH_LIMIT = 200
const XML_CHILD_LIMIT = 200
const XML_SEARCH_LIMIT = 200
const XPATH_LIMIT = 300
/** 展开后的属性 / 文本值最多显示这么多字符，超出才截断（避免巨型文本节点卡住界面）。 */
const XML_VALUE_LIMIT = 4000
/** 日志过滤后最多显示最后这么多行，避免几万行日志撑爆 DOM。 */
const LOG_DISPLAY_LIMIT = 2000
/** Markdown 超过这个体积不渲染（防止超大文本卡住界面）。 */
const MAX_MARKDOWN_CHARS = 2 * 1024 * 1024

interface LoadedFile {
  /** file：来自文件；paste：来自剪贴板内容（没有路径，显示为粘贴内容）。 */
  source: 'file' | 'paste'
  path: string
  name: string
  size: number
  encoding: string
  content: string
  /** 大 CSV：content 为空，按页从主进程读取。 */
  paged?: boolean
}

interface JsonRow {
  path: string
  label: string
  kind: JsonKind
  preview: string
  depth: number
  expandable: boolean
  expanded: boolean
  note?: string
}

interface XmlRow {
  key: string
  path: string
  label: string
  kind: 'element' | 'attribute' | 'text' | 'cdata' | 'comment' | 'pi' | 'note'
  preview: string
  depth: number
  expandable: boolean
  expanded: boolean
  note?: string
}

const payload = inject(ToolPayloadKey, null)
const openTool = inject(OpenToolKey, null)

const file = ref<LoadedFile | null>(null)
const kind = ref<DataFileKind>('json')
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

const jsonValue = ref<unknown>(null)
const jsonReady = ref(false)
const jsonError = ref<string | null>(null)
const expanded = ref<Set<string>>(new Set(['$']))
const jsonQuery = ref('')

const csv = ref<CsvTable | null>(null)
const csvError = ref<string | null>(null)
const csvQuery = ref('')
const csvSort = ref<{ column: number; dir: 'asc' | 'desc' } | null>(null)
const csvPage = ref(0)
const csvExporting = ref(false)

/** 大 CSV 分页模式（主进程按字节偏移读页，不整份载入）。 */
const csvPaged = ref<CsvPagedInfo | null>(null)
const csvPagedRows = ref<string[][]>([])
const csvPagedPage = ref(0)
const csvPagedLoading = ref(false)
const csvPagedError = ref<string | null>(null)
let csvPagedToken = 0

const schemaName = ref<string | null>(null)
const schemaResult = shallowRef<JsonSchemaValidationResult | null>(null)
const schemaError = ref<string | null>(null)
const schemaLoading = ref(false)

const xmlDoc = shallowRef<XmlDocument | null>(null)
const xmlError = ref<string | null>(null)
const xmlExpanded = ref<Set<string>>(new Set())
const xmlQuery = ref('')
const xpathQuery = ref('')
const xpathResult = shallowRef<XPathResult | null>(null)
const xpathError = ref<string | null>(null)
const xsdName = ref<string | null>(null)
const xsdResult = shallowRef<XsdValidationResult | null>(null)
const xsdError = ref<string | null>(null)
const xsdLoading = ref(false)

const mdHtml = ref('')
const mdError = ref<string | null>(null)
const logQuery = ref('')
const logRegex = ref(false)
const logFollow = ref(false)
const logBodyEl = ref<HTMLElement | null>(null)

const hasFile = computed(() => file.value !== null)

const displayEncoding = computed(() => csvPaged.value?.encoding || file.value?.encoding || '')

const canExportCsv = computed(() => {
  if (csvPaged.value) return csvPagedHeaders.value.length > 0 && csvPagedRows.value.length > 0
  return Boolean(csv.value && csv.value.headers.length > 0)
})

const mdHeadingCount = computed(() => (mdHtml.value.match(/<h[1-6][ >]/g) ?? []).length)

const logLines = computed<LogLine[] | null>(() => {
  if (kind.value !== 'log' || !file.value) return null
  return parseLogLines(file.value.content)
})

const logView = computed<LogViewResult | null>(() => {
  const lines = logLines.value
  if (!lines) return null
  return buildLogView(lines, logQuery.value, logRegex.value, LOG_DISPLAY_LIMIT)
})

const logCounts = computed(() => (logLines.value ? logLevelCounts(logLines.value) : null))

const canFollowLog = computed(
  () => kind.value === 'log' && file.value?.source === 'file' && Boolean(file.value.path)
)

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function clearMessages(): void {
  error.value = null
  notice.value = null
}

async function copyToClipboard(text: string, label: string): Promise<void> {
  clearMessages()
  const result = await window.toolset.copyText(text)
  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value = `已复制${label}`
}

/* ---------- 打开文件 ---------- */

function resetView(): void {
  jsonValue.value = null
  jsonReady.value = false
  jsonError.value = null
  expanded.value = new Set(['$'])
  jsonQuery.value = ''
  csv.value = null
  csvError.value = null
  csvQuery.value = ''
  csvSort.value = null
  csvPage.value = 0
  csvExporting.value = false
  csvPagedToken += 1
  csvPaged.value = null
  csvPagedRows.value = []
  csvPagedPage.value = 0
  csvPagedLoading.value = false
  csvPagedError.value = null
  schemaName.value = null
  schemaResult.value = null
  schemaError.value = null
  schemaLoading.value = false
  xmlDoc.value = null
  xmlError.value = null
  xmlExpanded.value = new Set()
  xmlQuery.value = ''
  xpathQuery.value = ''
  xpathResult.value = null
  xpathError.value = null
  xsdName.value = null
  xsdResult.value = null
  xsdError.value = null
  xsdLoading.value = false
  mdHtml.value = ''
  mdError.value = null
  logQuery.value = ''
  logRegex.value = false
  logFollow.value = false
  stopLogTail()
}

function parseCurrent(): void {
  const current = file.value
  if (!current) return
  error.value = null
  if (current.paged) {
    // 大 CSV：整份内容没读进渲染进程，只能按 CSV 分页查看。
    if (kind.value === 'csv') void openPagedCsv(current.path)
    return
  }
  if (kind.value === 'json') {
    jsonValue.value = null
    jsonReady.value = false
    jsonError.value = null
    try {
      jsonValue.value = JSON.parse(current.content) as unknown
      jsonReady.value = true
    } catch (caught) {
      jsonError.value =
        caught instanceof Error ? `JSON 解析失败：${caught.message}` : 'JSON 解析失败'
    }
    return
  }
  if (kind.value === 'xml') {
    xmlDoc.value = null
    xmlError.value = null
    try {
      const doc = parseXml(current.content)
      xmlDoc.value = doc
      xmlExpanded.value = new Set([`/${doc.root.name}`])
    } catch (caught) {
      xmlError.value = caught instanceof Error ? `XML 解析失败：${caught.message}` : 'XML 解析失败'
    }
    return
  }
  if (kind.value === 'md') {
    mdHtml.value = ''
    mdError.value = null
    if (current.content.length > MAX_MARKDOWN_CHARS) {
      mdError.value = `Markdown 超过 ${Math.round(MAX_MARKDOWN_CHARS / 1024 / 1024)} MB，暂不渲染预览`
      return
    }
    try {
      mdHtml.value = renderMarkdown(current.content)
    } catch (caught) {
      mdError.value =
        caught instanceof Error ? `Markdown 渲染失败：${caught.message}` : 'Markdown 渲染失败'
    }
    return
  }
  if (kind.value === 'log') return
  csvError.value = null
  csv.value = null
  try {
    const table = parseCsv(current.content, { maxRows: MAX_CSV_ROWS })
    csv.value = table
    // 超过 5000 行的文件有路径时自动切到分页模式，让后面的行也能看到。
    if (table.truncated && current.source === 'file' && current.path) {
      void openPagedCsv(current.path)
    }
  } catch (caught) {
    csvError.value = caught instanceof Error ? `CSV 解析失败：${caught.message}` : 'CSV 解析失败'
  }
}

function loadContent(data: LoadedFile, guess = true): void {
  file.value = data
  if (guess) kind.value = guessDataKind(data.name, data.content)
  resetView()
  clearMessages()
  parseCurrent()
}

async function pick(): Promise<void> {
  if (loading.value) return
  clearMessages()
  loading.value = true
  const result = await window.toolset.dataPickFile()
  loading.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (result.data) loadContent({ ...result.data, source: 'file' })
}

async function onDrop(event: DragEvent): Promise<void> {
  event.preventDefault()
  const dropped = event.dataTransfer?.files?.[0]
  if (!dropped || loading.value) return
  clearMessages()
  if (dropped.size > MAX_DATA_FILE_BYTES) {
    // 大 CSV 只要有本地路径就能分页读取（拖进来的文件用 preload 取真实路径）。
    const droppedPath = /\.(csv|tsv)$/i.test(dropped.name)
      ? window.toolset.desktopPathForFile(dropped)
      : ''
    if (droppedPath) {
      loadContent({
        source: 'file',
        path: droppedPath,
        name: dropped.name,
        size: dropped.size,
        encoding: '',
        content: '',
        paged: true
      })
      return
    }
    error.value = `文件超过 ${Math.round(MAX_DATA_FILE_BYTES / 1024 / 1024)} MB，暂不打开`
    return
  }
  loading.value = true
  try {
    const buffer = await dropped.arrayBuffer()
    const decoded = decodeDataBytes(new Uint8Array(buffer))
    loadContent({
      source: 'file',
      path: '',
      name: dropped.name,
      size: dropped.size,
      encoding: decoded.encoding,
      content: decoded.text
    })
  } catch (caught) {
    error.value = caught instanceof Error ? `读取失败：${caught.message}` : '读取文件失败'
  } finally {
    loading.value = false
  }
}

/* ---------- 粘贴内容 / 与文本实验台互通 ---------- */

function loadPasted(text: string): void {
  clearMessages()
  if (!text.trim()) {
    error.value = '剪贴板里没有文本'
    return
  }
  if (text.length > MAX_DATA_FILE_BYTES) {
    error.value = `内容超过 ${Math.round(MAX_DATA_FILE_BYTES / 1024 / 1024)} MB，暂不打开`
    return
  }
  const detected = guessPastedKind(text)
  if (!detected) {
    error.value = '内容看起来不是 JSON、CSV、XML、Markdown 或日志；普通文本可在文本实验台处理'
    return
  }
  kind.value = detected
  loadContent(
    {
      source: 'paste',
      path: '',
      name: '粘贴内容',
      size: text.length,
      encoding: '剪贴板',
      content: text
    },
    false
  )
}

async function pasteFromClipboard(): Promise<void> {
  if (loading.value) return
  clearMessages()
  loading.value = true
  const result = await window.toolset.clipReadFull()
  loading.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  loadPasted(result.data)
}

/** 页内 Ctrl+V：焦点不在输入框时，直接把剪贴板文本交给查看器。 */
function onWindowPaste(event: ClipboardEvent): void {
  const target = event.target as HTMLElement | null
  if (target?.closest('input, textarea, [contenteditable="true"]')) return
  const text = event.clipboardData?.getData('text/plain') ?? ''
  if (!text) return
  event.preventDefault()
  loadPasted(text)
}

/** 把当前查看的文本带去文本实验台继续加工。 */
function sendToTextLab(): void {
  const current = file.value
  if (!current || current.paged || !openTool) return
  openTool('text', {
    tool: kind.value === 'json' ? 'json-format' : 'text-count',
    text: current.content
  })
}

function applyPayload(value: ToolPayload): void {
  const text = typeof value.text === 'string' ? value.text : ''
  if (text) {
    loadPasted(text)
    return
  }
  // 压缩包「查看」等场景按路径直接打开（临时提取出来的文件）。
  const path = typeof value.path === 'string' ? value.path.trim() : ''
  if (path) void openPath(path)
}

async function openPath(path: string): Promise<void> {
  clearMessages()
  loading.value = true
  const result = await window.toolset.dataReadFile(path)
  loading.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  loadContent({ ...result.data, source: 'file' })
}

function switchKind(next: DataFileKind): void {
  if (kind.value === next) return
  kind.value = next
  resetView()
  clearMessages()
  parseCurrent()
}

/* ---------- JSON 树与搜索 ---------- */

const jsonRows = computed<JsonRow[]>(() => {
  if (kind.value !== 'json' || !jsonReady.value) return []
  const rows: JsonRow[] = []
  const walk = (value: unknown, label: string, path: string, depth: number): void => {
    const nodeKind = jsonKindOf(value)
    const expandable = isJsonContainer(value)
    const isExpanded = expandable && expanded.value.has(path)
    rows.push({
      path,
      label,
      kind: nodeKind,
      preview: jsonPreviewOf(value, depth === 0 ? 160 : 120),
      depth,
      expandable,
      expanded: isExpanded
    })
    if (!expandable || !isExpanded) return

    if (Array.isArray(value)) {
      const total = value.length
      const shown = Math.min(total, JSON_CHILD_LIMIT)
      for (let i = 0; i < shown; i++) {
        walk(value[i], `[${i}]`, jsonPathKey(path, i), depth + 1)
      }
      if (total > shown) {
        rows.push({
          path: `${path}#more`,
          label: '',
          kind: 'null',
          preview: '',
          depth: depth + 1,
          expandable: false,
          expanded: false,
          note: `还有 ${total - shown} 项未显示，可用上方搜索定位`
        })
      }
      return
    }

    const entries = Object.entries(value as Record<string, unknown>)
    const shown = entries.slice(0, JSON_CHILD_LIMIT)
    for (const [childKey, childValue] of shown) {
      walk(childValue, childKey, jsonPathKey(path, childKey), depth + 1)
    }
    if (entries.length > shown.length) {
      rows.push({
        path: `${path}#more`,
        label: '',
        kind: 'null',
        preview: '',
        depth: depth + 1,
        expandable: false,
        expanded: false,
        note: `还有 ${entries.length - shown.length} 项未显示，可用上方搜索定位`
      })
    }
  }
  walk(jsonValue.value, '$', '$', 0)
  return rows
})

const jsonSearch = computed(() => {
  if (kind.value !== 'json' || !jsonReady.value || !jsonQuery.value.trim()) return null
  return searchJson(jsonValue.value, jsonQuery.value, JSON_SEARCH_LIMIT)
})

function toggleJson(path: string): void {
  const next = new Set(expanded.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  expanded.value = next
}

function collapseJson(): void {
  expanded.value = new Set()
}

function copyFormattedJson(): void {
  if (!jsonReady.value) return
  void copyToClipboard(JSON.stringify(jsonValue.value, null, 2), '格式化 JSON')
}

function copyGeneratedSchema(): void {
  if (!jsonReady.value) return
  void copyToClipboard(generateJsonSchemaText(jsonValue.value), 'JSON Schema')
}

async function pickSchema(): Promise<void> {
  if (!jsonReady.value || schemaLoading.value) return
  clearMessages()
  schemaError.value = null
  schemaLoading.value = true
  const result = await window.toolset.dataPickSchema()
  schemaLoading.value = false
  if (!result.ok) {
    schemaError.value = result.error
    return
  }
  if (!result.data) return
  schemaName.value = result.data.name
  let schema: unknown
  try {
    schema = JSON.parse(result.data.content) as unknown
  } catch (caught) {
    schemaResult.value = null
    schemaError.value = `Schema 解析失败：${caught instanceof Error ? caught.message : '不是合法 JSON'}`
    return
  }
  schemaResult.value = validateJsonSchema(schema, jsonValue.value)
}

function clearSchema(): void {
  schemaName.value = null
  schemaResult.value = null
  schemaError.value = null
}

/* ---------- XML 树、搜索、XPath 与 XSD ---------- */

const xmlIndex = computed<XmlIndex | null>(() =>
  kind.value === 'xml' && xmlDoc.value ? buildXmlIndex(xmlDoc.value) : null
)

function clipXml(value: string, max = 100): string {
  const single = value.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

/** 展开后的完整值：保留原始空白，只限制最大长度。 */
function truncateXmlValue(value: string, max = XML_VALUE_LIMIT): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function attrSummary(element: XmlElement, max = 100): string {
  if (element.attributes.length === 0) return ''
  return clipXml(
    element.attributes.map((attribute) => `${attribute.name}="${attribute.value}"`).join(' '),
    max
  )
}

function meaningfulChildren(element: XmlElement): XmlNode[] {
  return element.children.filter((child) => !(child.type === 'text' && child.value.trim() === ''))
}

const xmlRows = computed<XmlRow[]>(() => {
  const doc = xmlDoc.value
  const index = xmlIndex.value
  if (kind.value !== 'xml' || !doc || !index) return []
  const rows: XmlRow[] = []
  const walkElement = (element: XmlElement, path: string, depth: number): void => {
    const kids = childElements(element)
    const text = elementText(element)
    const attrs = attrSummary(element)
    const children = meaningfulChildren(element)
    const expanded = xmlExpanded.value.has(path)
    let preview = attrs
    if (kids.length > 0) {
      preview = attrs ? `${attrs} · ${kids.length} 个子元素` : `${kids.length} 个子元素`
    } else if (text.trim() !== '') {
      const snippet = clipXml(text, 100)
      preview = attrs ? `${attrs} · "${snippet}"` : `"${snippet}"`
    }
    rows.push({
      key: path,
      path,
      label: element.name,
      kind: 'element',
      preview,
      depth,
      expandable: element.attributes.length > 0 || children.length > 0,
      expanded
    })
    if (!expanded) return
    for (const attribute of element.attributes) {
      const attrPath = index.paths.get(attribute) ?? `${path}/@${attribute.name}`
      rows.push({
        key: attrPath,
        path: attrPath,
        label: `@${attribute.name}`,
        kind: 'attribute',
        preview: `"${truncateXmlValue(attribute.value)}"`,
        depth: depth + 1,
        expandable: false,
        expanded: false
      })
    }
    const shown = children.slice(0, XML_CHILD_LIMIT)
    for (const child of shown) {
      const childPath = index.paths.get(child) ?? path
      if (child.type === 'element') {
        walkElement(child, childPath, depth + 1)
      } else if (child.type === 'text' || child.type === 'cdata') {
        rows.push({
          key: childPath,
          path: childPath,
          label: child.type === 'cdata' ? 'CDATA' : 'text()',
          kind: child.type === 'cdata' ? 'cdata' : 'text',
          preview: `"${truncateXmlValue(child.value)}"`,
          depth: depth + 1,
          expandable: false,
          expanded: false
        })
      } else if (child.type === 'comment') {
        rows.push({
          key: childPath,
          path: childPath,
          label: '#comment',
          kind: 'comment',
          preview: clipXml(child.value, 120),
          depth: depth + 1,
          expandable: false,
          expanded: false
        })
      } else {
        rows.push({
          key: childPath,
          path: childPath,
          label: `<?${child.target}?>`,
          kind: 'pi',
          preview: clipXml(child.value, 120),
          depth: depth + 1,
          expandable: false,
          expanded: false
        })
      }
    }
    if (children.length > shown.length) {
      rows.push({
        key: `${path}#more`,
        path: `${path}#more`,
        label: '',
        kind: 'note',
        preview: '',
        depth: depth + 1,
        expandable: false,
        expanded: false,
        note: `还有 ${children.length - shown.length} 个子节点未显示，可用搜索或 XPath 定位`
      })
    }
  }
  walkElement(doc.root, index.paths.get(doc.root) ?? `/${doc.root.name}`, 0)
  return rows
})

const xmlSearch = computed(() => {
  const doc = xmlDoc.value
  if (kind.value !== 'xml' || !doc || !xmlQuery.value.trim()) return null
  return searchXml(doc, xmlQuery.value, XML_SEARCH_LIMIT, xmlIndex.value ?? undefined)
})

function toggleXml(key: string): void {
  const next = new Set(xmlExpanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  xmlExpanded.value = next
}

function collapseXml(): void {
  xmlExpanded.value = new Set()
}

function copyFormattedXml(): void {
  const doc = xmlDoc.value
  if (!doc) return
  void copyToClipboard(formatXmlDocument(doc), '格式化 XML')
}

function copyXmlElement(element: XmlElement): void {
  void copyToClipboard(serializeXmlNode(element), '节点 XML')
}

function runXpath(): void {
  const doc = xmlDoc.value
  if (!doc) return
  xpathError.value = null
  if (!xpathQuery.value.trim()) {
    xpathResult.value = null
    xpathError.value = '请输入 XPath 表达式'
    return
  }
  try {
    xpathResult.value = evaluateXPath(
      doc,
      xpathQuery.value,
      { max: XPATH_LIMIT },
      xmlIndex.value ?? undefined
    )
    xmlQuery.value = ''
  } catch (caught) {
    xpathResult.value = null
    xpathError.value = caught instanceof Error ? caught.message : 'XPath 查询失败'
  }
}

function clearXpath(): void {
  xpathQuery.value = ''
  xpathResult.value = null
  xpathError.value = null
}

async function pickXsd(): Promise<void> {
  const doc = xmlDoc.value
  if (!doc || xsdLoading.value) return
  clearMessages()
  xsdError.value = null
  xsdLoading.value = true
  const result = await window.toolset.dataPickXsd()
  xsdLoading.value = false
  if (!result.ok) {
    xsdError.value = result.error
    return
  }
  if (!result.data) return
  try {
    xsdResult.value = validateAgainstXsd(doc, result.data.content)
    xsdName.value = result.data.name
  } catch (caught) {
    xsdResult.value = null
    xsdName.value = result.data.name
    xsdError.value = caught instanceof Error ? caught.message : 'XSD 校验失败'
  }
}

function clearXsd(): void {
  xsdName.value = null
  xsdResult.value = null
  xsdError.value = null
}

/* ---------- CSV 表格 ---------- */

const csvFiltered = computed(() => (csv.value ? filterCsvRows(csv.value.rows, csvQuery.value) : []))

const csvSorted = computed(() => {
  const rows = csvFiltered.value
  if (!csvSort.value) return rows
  return sortCsvRows(rows, csvSort.value.column, csvSort.value.dir)
})

const csvTotalPages = computed(() => Math.max(1, Math.ceil(csvSorted.value.length / CSV_PAGE_SIZE)))

const csvPageRows = computed(() => {
  const page = Math.min(csvPage.value, csvTotalPages.value - 1)
  return csvSorted.value.slice(page * CSV_PAGE_SIZE, (page + 1) * CSV_PAGE_SIZE)
})

const csvRowOffset = computed(() => {
  const page = Math.min(csvPage.value, csvTotalPages.value - 1)
  return page * CSV_PAGE_SIZE
})

/* ---------- 大 CSV 分页（主进程按字节偏移读页） ---------- */

const csvPagedTotalPages = computed(() => {
  const info = csvPaged.value
  if (!info) return 1
  return Math.max(1, Math.ceil(info.totalRows / CSV_PAGE_SIZE))
})

const csvPagedHeaders = computed<string[]>(() => {
  const info = csvPaged.value
  if (!info) return []
  let width = info.headers.length
  for (const row of csvPagedRows.value) width = Math.max(width, row.length)
  const out = info.headers.slice()
  for (let i = out.length; i < width; i++) out.push(`列 ${i + 1}`)
  return out
})

const csvPagedRowOffset = computed(() => csvPagedPage.value * CSV_PAGE_SIZE)

async function openPagedCsv(path: string): Promise<void> {
  const token = ++csvPagedToken
  csvPaged.value = null
  csvPagedRows.value = []
  csvPagedPage.value = 0
  csvPagedError.value = null
  csvPagedLoading.value = true
  const result = await window.toolset.dataCsvOpen(path)
  if (token !== csvPagedToken) return
  if (!result.ok) {
    csvPagedLoading.value = false
    csvPagedError.value = result.error
    return
  }
  csvPaged.value = result.data
  csvPagedLoading.value = false
  if (result.data.totalRows > 0) await fetchCsvPagedPage(0)
}

async function fetchCsvPagedPage(page: number): Promise<void> {
  const info = csvPaged.value
  if (!info) return
  const totalPages = Math.max(1, Math.ceil(info.totalRows / CSV_PAGE_SIZE))
  const target = Math.max(0, Math.min(page, totalPages - 1))
  const token = ++csvPagedToken
  csvPagedLoading.value = true
  csvPagedError.value = null
  const result = await window.toolset.dataCsvPage({
    path: info.path,
    page: target,
    pageSize: CSV_PAGE_SIZE
  })
  if (token !== csvPagedToken) return
  csvPagedLoading.value = false
  if (!result.ok) {
    csvPagedError.value = result.error
    return
  }
  csvPagedPage.value = result.data.page
  csvPagedRows.value = result.data.rows
}

function prevCsvPagedPage(): void {
  if (csvPagedLoading.value) return
  const target = Math.max(0, Math.min(csvPagedPage.value, csvPagedTotalPages.value - 1) - 1)
  if (target !== csvPagedPage.value) void fetchCsvPagedPage(target)
}

function nextCsvPagedPage(): void {
  if (csvPagedLoading.value) return
  const target = Math.min(
    csvPagedTotalPages.value - 1,
    Math.min(csvPagedPage.value, csvPagedTotalPages.value - 1) + 1
  )
  if (target !== csvPagedPage.value) void fetchCsvPagedPage(target)
}

function toggleCsvSort(column: number): void {
  if (csvSort.value?.column === column) {
    csvSort.value = { column, dir: csvSort.value.dir === 'asc' ? 'desc' : 'asc' }
  } else {
    csvSort.value = { column, dir: 'asc' }
  }
  csvPage.value = 0
}

function prevCsvPage(): void {
  csvPage.value = Math.max(0, Math.min(csvPage.value, csvTotalPages.value - 1) - 1)
}

function nextCsvPage(): void {
  csvPage.value = Math.min(
    csvTotalPages.value - 1,
    Math.min(csvPage.value, csvTotalPages.value - 1) + 1
  )
}

watch(csvQuery, () => {
  csvPage.value = 0
})

function csvExportName(): string {
  const current = file.value
  const raw = current?.source === 'file' ? current.name : 'table'
  const base =
    raw
      .replace(/\.(csv|tsv)$/i, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim() || 'table'
  return `${base}.xlsx`
}

async function exportCsvAsXlsx(): Promise<void> {
  const headers = csvPaged.value ? csvPagedHeaders.value : csv.value?.headers
  const rows = csvPaged.value ? csvPagedRows.value : csvSorted.value
  if (!headers || headers.length === 0 || csvExporting.value) return
  clearMessages()
  csvExporting.value = true
  try {
    const saved = await window.toolset.saveXlsxFile({
      name: csvExportName(),
      sheetName: 'CSV',
      rows: [headers, ...rows]
    })
    if (!saved.ok) {
      error.value = saved.error
      return
    }
    if (!saved.data.saved) return
    const extra: string[] = []
    if (saved.data.droppedRows > 0) extra.push(`超出 Excel 行上限丢弃 ${saved.data.droppedRows} 行`)
    if (saved.data.droppedCols > 0) {
      extra.push(`超出列上限丢弃 ${saved.data.droppedCols} 个单元格`)
    }
    if (saved.data.truncatedCells > 0) {
      extra.push(`${saved.data.truncatedCells} 个超长单元格截到 32767 字符`)
    }
    const scope = csvPaged.value ? '当前页' : ''
    notice.value = `已导出 Excel（${scope}${rows.length} 行 × ${headers.length} 列）到 ${saved.data.path}${extra.length > 0 ? `；${extra.join('，')}` : ''}`
  } catch (caught) {
    error.value = caught instanceof Error ? `导出失败：${caught.message}` : '导出失败'
  } finally {
    csvExporting.value = false
  }
}

/* ---------- Markdown 复制 ---------- */

function copyMarkdownHtml(): void {
  if (!mdHtml.value) return
  void copyToClipboard(mdHtml.value, '渲染后的 HTML')
}

/* ---------- 日志：复制当前显示 / 跟随文件 ---------- */

function copyLogView(): void {
  const view = logView.value
  if (!view || view.rows.length === 0) return
  void copyToClipboard(view.rows.map((row) => row.text).join('\n'), '当前显示的日志')
}

let logTailTimer: ReturnType<typeof setInterval> | undefined
let tailInFlight = false

function stopLogTail(): void {
  if (logTailTimer) {
    clearInterval(logTailTimer)
    logTailTimer = undefined
  }
}

async function pollLogTail(): Promise<void> {
  const current = file.value
  if (
    tailInFlight ||
    kind.value !== 'log' ||
    !logFollow.value ||
    !current ||
    current.source !== 'file' ||
    !current.path
  ) {
    return
  }
  tailInFlight = true
  const result = await window.toolset.dataTailFile(current.path)
  tailInFlight = false
  if (!result.ok) {
    error.value = result.error
    logFollow.value = false
    return
  }
  if (!result.data.changed || !result.data.file) return
  const latest = file.value
  if (!latest || latest.path !== current.path) return
  file.value = {
    ...latest,
    content: result.data.file.content,
    size: result.data.file.size,
    encoding: result.data.file.encoding
  }
}

function syncLogTail(): void {
  const shouldRun =
    kind.value === 'log' &&
    logFollow.value &&
    file.value?.source === 'file' &&
    Boolean(file.value.path)
  if (shouldRun && !logTailTimer) {
    logTailTimer = setInterval(() => {
      void pollLogTail()
    }, 1000)
  } else if (!shouldRun) {
    stopLogTail()
  }
}

function scrollLogToBottom(): void {
  void nextTick(() => {
    const el = logBodyEl.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

watch([logFollow, canFollowLog], () => {
  syncLogTail()
  if (logFollow.value) scrollLogToBottom()
})

watch(
  logView,
  () => {
    if (!logFollow.value) return
    const el = logBodyEl.value
    if (el) el.scrollTop = el.scrollHeight
  },
  { flush: 'post' }
)

onMounted(() => {
  window.addEventListener('paste', onWindowPaste)
  const value = payload?.value
  if (value) applyPayload(value)
})

onUnmounted(() => {
  window.removeEventListener('paste', onWindowPaste)
  stopLogTail()
})

watch(
  () => payload?.value,
  (value) => {
    if (value) applyPayload(value)
  }
)
</script>

<template>
  <section class="page dv-page" @dragover.prevent @drop="onDrop">
    <PageHead
      icon="dataview"
      title="数据查看"
      sub="打开、拖入或粘贴 JSON / CSV / XML / Markdown / 日志；JSON 与 XML 可折叠搜索，JSON 支持 Schema 校验与生成，XML 支持 XPath 查询与 XSD 校验，CSV 可排序筛选并导出 Excel（大 CSV 自动按页读取），Markdown 本地渲染预览，日志按级别高亮并可过滤、跟随文件。只读，不改原文件。"
    >
      <template #actions>
        <button v-if="hasFile && !file?.paged" class="ghost" type="button" @click="sendToTextLab">
          发到文本实验台
        </button>
        <button class="ghost" type="button" :disabled="loading" @click="pasteFromClipboard">
          粘贴剪贴板
        </button>
        <button class="ghost primary" type="button" :disabled="loading" @click="pick">
          {{ loading ? '读取中' : '打开文件' }}
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <div v-if="!hasFile" class="dv-drop" @click="pick">
      <b>把 JSON / CSV / XML / Markdown / 日志文件拖到这里，或直接按 Ctrl+V 粘贴</b>
      <span
        >也可以点右上角「打开文件」「粘贴剪贴板」；从 Excel 复制的表格也能直接看。普通文件最大
        {{ Math.round(MAX_DATA_FILE_BYTES / 1024 / 1024) }} MB，更大的 CSV / TSV
        会自动按页读取；只读不改原文件</span
      >
    </div>

    <template v-else-if="file">
      <div class="facts">
        <div class="fact wide">
          {{ file.source === 'paste' ? '来源' : '文件'
          }}<b :title="file.path || file.name">{{ file.name }}</b>
        </div>
        <div class="fact">
          {{ file.source === 'paste' ? '字符数' : '大小'
          }}<b>{{
            file.source === 'paste' ? file.content.length.toLocaleString() : formatSize(file.size)
          }}</b>
        </div>
        <div v-if="file.source === 'file' && displayEncoding" class="fact">
          编码<b>{{ displayEncoding }}</b>
        </div>
        <div v-if="kind === 'csv' && csv" class="fact">
          规模<b>{{ csv.rows.length }} 行 × {{ csv.headers.length }} 列</b>
        </div>
        <div v-else-if="kind === 'csv' && csvPaged" class="fact">
          规模<b>{{ csvPaged.totalRows.toLocaleString() }} 行 × {{ csvPagedHeaders.length }} 列</b>
        </div>
        <div v-else-if="kind === 'json' && jsonReady" class="fact">
          根节点<b>{{ jsonKindOf(jsonValue) }}</b>
        </div>
        <div v-else-if="kind === 'xml' && xmlDoc" class="fact">
          根元素<b>{{ xmlDoc.root.name }}</b>
        </div>
        <div v-else-if="kind === 'md' && mdHtml" class="fact">
          标题<b>{{ mdHeadingCount }} 个</b>
        </div>
        <div v-else-if="kind === 'log' && logView" class="fact">
          行数<b>{{ logView.total.toLocaleString() }}</b>
        </div>
        <div v-if="kind === 'xml' && xmlDoc" class="fact">
          元素<b>{{ xmlDoc.elementCount.toLocaleString() }}</b>
        </div>
        <div v-if="kind === 'log' && logCounts" class="fact">
          错误 / 警告<b>{{ logCounts.error }} / {{ logCounts.warn }}</b>
        </div>
      </div>

      <div class="dv-bar">
        <div class="seg" role="group" aria-label="解析为">
          <button
            type="button"
            :aria-pressed="kind === 'json'"
            :disabled="Boolean(file.paged)"
            @click="switchKind('json')"
          >
            JSON
          </button>
          <button type="button" :aria-pressed="kind === 'csv'" @click="switchKind('csv')">
            CSV
          </button>
          <button
            type="button"
            :aria-pressed="kind === 'xml'"
            :disabled="Boolean(file.paged)"
            @click="switchKind('xml')"
          >
            XML
          </button>
          <button
            type="button"
            :aria-pressed="kind === 'md'"
            :disabled="Boolean(file.paged)"
            @click="switchKind('md')"
          >
            Markdown
          </button>
          <button
            type="button"
            :aria-pressed="kind === 'log'"
            :disabled="Boolean(file.paged)"
            @click="switchKind('log')"
          >
            日志
          </button>
        </div>

        <template v-if="kind === 'json'">
          <input
            v-model="jsonQuery"
            class="dv-filter"
            type="search"
            placeholder="搜索键或值（最多显示 200 条）"
            spellcheck="false"
          />
          <button class="ghost" type="button" :disabled="!jsonReady" @click="copyFormattedJson">
            复制 JSON
          </button>
          <button
            class="ghost"
            type="button"
            :disabled="!jsonReady || schemaLoading"
            @click="pickSchema"
          >
            {{ schemaLoading ? '校验中…' : '校验 Schema' }}
          </button>
          <button
            class="ghost"
            type="button"
            :disabled="!jsonReady"
            title="按当前 JSON 推断 Schema 并复制"
            @click="copyGeneratedSchema"
          >
            生成 Schema
          </button>
          <button class="texty" type="button" :disabled="!jsonReady" @click="collapseJson">
            折叠全部
          </button>
        </template>
        <template v-else-if="kind === 'csv'">
          <input
            v-model="csvQuery"
            class="dv-filter"
            type="search"
            :placeholder="csvPaged ? '分页模式不支持整表过滤' : '过滤：任意列包含…'"
            spellcheck="false"
            :disabled="Boolean(csvPaged)"
          />
          <button
            class="ghost"
            type="button"
            :disabled="!canExportCsv || csvExporting"
            :title="
              csvPaged
                ? '导出当前页（含表头）为 .xlsx'
                : '导出当前筛选、排序后的结果（含表头）为 .xlsx'
            "
            @click="exportCsvAsXlsx"
          >
            {{ csvExporting ? '导出中…' : csvPaged ? '导出本页' : '导出 Excel' }}
          </button>
          <span v-if="csvPaged" class="meta">
            {{ csvPaged.totalRows.toLocaleString() }} 行 · 分页读取 · 分隔符
            {{ delimiterLabel(csvPaged.delimiter) }}
          </span>
          <span v-else-if="csv" class="meta">
            {{ csvFiltered.length }} / {{ csv.rows.length }} 行 · 分隔符
            {{ delimiterLabel(csv.delimiter) }}
          </span>
        </template>
        <template v-else-if="kind === 'xml'">
          <input
            v-model="xmlQuery"
            class="dv-filter"
            type="search"
            placeholder="搜索标签、属性或文本（最多显示 200 条）"
            spellcheck="false"
          />
          <button class="ghost" type="button" :disabled="!xmlDoc" @click="copyFormattedXml">
            复制 XML
          </button>
          <button class="ghost" type="button" :disabled="!xmlDoc || xsdLoading" @click="pickXsd">
            {{ xsdLoading ? '校验中…' : '校验 XSD' }}
          </button>
          <button class="texty" type="button" :disabled="!xmlDoc" @click="collapseXml">
            折叠全部
          </button>
        </template>
        <template v-else-if="kind === 'md'">
          <button class="ghost" type="button" :disabled="!mdHtml" @click="copyMarkdownHtml">
            复制 HTML
          </button>
          <span v-if="mdHtml" class="meta">标题 {{ mdHeadingCount }} 个</span>
        </template>
        <template v-else>
          <input
            v-model="logQuery"
            class="dv-filter"
            type="search"
            placeholder="过滤日志行（关键词；勾选正则可写表达式）"
            spellcheck="false"
          />
          <label class="checkline">
            <input v-model="logRegex" type="checkbox" />
            正则
          </label>
          <label
            v-if="canFollowLog"
            class="checkline"
            title="每秒检查文件是否追加，有新内容自动滚到底部"
          >
            <input v-model="logFollow" type="checkbox" />
            跟随文件
          </label>
          <button
            class="ghost"
            type="button"
            :disabled="!logView || logView.rows.length === 0"
            @click="copyLogView"
          >
            复制当前显示
          </button>
          <span v-if="logView" class="meta">
            {{
              logView.matched === logView.total
                ? `${logView.total} 行`
                : `${logView.matched} / ${logView.total} 行`
            }}
          </span>
        </template>
      </div>

      <template v-if="kind === 'xml' && xmlDoc">
        <div class="dv-xpath">
          <input
            v-model="xpathQuery"
            class="dv-filter"
            type="text"
            placeholder="XPath 查询：//item[@id='1']/name 或 count(//item)"
            spellcheck="false"
            @keydown.enter="runXpath"
          />
          <button class="ghost" type="button" @click="runXpath">查询</button>
          <button v-if="xpathResult || xpathError" class="texty" type="button" @click="clearXpath">
            清除
          </button>
        </div>
        <p v-if="xpathError" class="notice danger">{{ xpathError }}</p>
      </template>

      <div
        v-if="kind === 'xml' && (xsdResult || xsdError)"
        class="dv-xsd"
        :class="{ ok: xsdResult?.valid, bad: xsdResult && !xsdResult.valid }"
      >
        <div class="dv-xsd-head">
          <b v-if="xsdError">XSD 校验失败</b>
          <b v-else-if="xsdResult?.valid">XSD 校验通过</b>
          <b v-else>XSD 校验未通过</b>
          <span v-if="xsdName" class="meta">{{ xsdName }}</span>
          <span v-if="xsdResult && !xsdResult.valid" class="meta">
            {{ xsdResult.issues.length }} 处问题
          </span>
          <span class="dv-grow" />
          <button class="texty" type="button" @click="clearXsd">关闭</button>
        </div>
        <p v-if="xsdError" class="dv-xsd-error">{{ xsdError }}</p>
        <template v-else-if="xsdResult">
          <div v-if="!xsdResult.valid" class="dv-xsd-issues">
            <div v-for="(issue, index) in xsdResult.issues" :key="index" class="dv-xsd-issue">
              <code class="dv-match-path" :title="issue.path">{{ issue.path }}</code>
              <span class="dv-xsd-msg">{{ issue.message }}</span>
            </div>
          </div>
          <p v-if="xsdResult.warnings.length" class="meta dv-xsd-warn">
            未校验的结构：{{ xsdResult.warnings.join('；') }}
          </p>
        </template>
      </div>

      <div
        v-if="kind === 'json' && (schemaResult || schemaError)"
        class="dv-xsd"
        :class="{ ok: schemaResult?.valid, bad: schemaResult && !schemaResult.valid }"
      >
        <div class="dv-xsd-head">
          <b v-if="schemaError">Schema 校验失败</b>
          <b v-else-if="schemaResult?.valid">Schema 校验通过</b>
          <b v-else>Schema 校验未通过</b>
          <span v-if="schemaName" class="meta">{{ schemaName }}</span>
          <span v-if="schemaResult && !schemaResult.valid" class="meta">
            {{ schemaResult.issues.length }} 处问题
          </span>
          <span v-if="schemaResult?.truncated" class="meta">仅显示前 200 条</span>
          <span class="dv-grow" />
          <button class="texty" type="button" @click="clearSchema">关闭</button>
        </div>
        <p v-if="schemaError" class="dv-xsd-error">{{ schemaError }}</p>
        <template v-else-if="schemaResult">
          <div v-if="!schemaResult.valid" class="dv-xsd-issues">
            <div v-for="(issue, index) in schemaResult.issues" :key="index" class="dv-xsd-issue">
              <code class="dv-match-path" :title="issue.path">{{ issue.path }}</code>
              <span class="dv-xsd-msg">{{ issue.message }}</span>
            </div>
          </div>
          <p v-if="schemaResult.warnings.length" class="meta dv-xsd-warn">
            未校验的结构：{{ schemaResult.warnings.join('；') }}
          </p>
        </template>
      </div>

      <!-- JSON -->
      <template v-if="kind === 'json'">
        <p v-if="jsonError" class="notice danger">{{ jsonError }}</p>
        <div v-else-if="jsonReady" class="dv-body">
          <template v-if="jsonSearch">
            <div class="dv-json-list">
              <p v-if="jsonSearch.matches.length === 0" class="empty">没有匹配的键或值</p>
              <div
                v-for="(match, index) in jsonSearch.matches"
                :key="`${index}-${match.path}`"
                class="dv-match"
              >
                <code class="dv-match-path" :title="match.path">{{ match.path }}</code>
                <span class="dv-j-val" :class="`j-${match.kind}`">{{ match.preview }}</span>
                <button class="texty" type="button" @click="copyToClipboard(match.path, '路径')">
                  复制路径
                </button>
              </div>
              <p v-if="jsonSearch.truncated" class="meta dv-more">
                匹配超过 {{ JSON_SEARCH_LIMIT }} 条，只显示前
                {{ JSON_SEARCH_LIMIT }} 条；缩小关键词可看全
              </p>
            </div>
          </template>
          <div v-else class="dv-json-tree">
            <div
              v-for="row in jsonRows"
              :key="row.path"
              class="dv-json-row"
              :class="{ 'is-note': row.note }"
              :style="{ paddingLeft: `${10 + row.depth * 16}px` }"
            >
              <span v-if="row.note" class="meta">{{ row.note }}</span>
              <template v-else>
                <button
                  v-if="row.expandable"
                  class="dv-caret"
                  type="button"
                  :aria-expanded="row.expanded"
                  :title="row.expanded ? '折叠' : '展开'"
                  @click="toggleJson(row.path)"
                >
                  {{ row.expanded ? '▾' : '▸' }}
                </button>
                <span v-else class="dv-caret-ph" aria-hidden="true" />
                <span class="dv-j-key" :class="{ root: row.depth === 0 }">{{ row.label }}</span>
                <span class="dv-j-colon">:</span>
                <span class="dv-j-val" :class="`j-${row.kind}`">{{ row.preview }}</span>
              </template>
            </div>
          </div>
        </div>
      </template>

      <!-- CSV -->
      <template v-else-if="kind === 'csv'">
        <p v-if="csvError" class="notice danger">{{ csvError }}</p>
        <p v-if="csvPagedError" class="notice danger">{{ csvPagedError }}</p>
        <template v-if="csvPaged">
          <p v-if="csvPaged.truncated" class="notice">
            文件行数超过索引上限，只索引并显示前 {{ csvPaged.totalRows.toLocaleString() }} 行。
          </p>
          <p v-if="csvPaged.headers.length === 0" class="empty">文件是空的，没有可显示的表头</p>
          <template v-else>
            <div class="dv-body">
              <div class="dv-table-wrap">
                <table class="dv-table">
                  <thead>
                    <tr>
                      <th class="dv-rowno">#</th>
                      <th v-for="(header, index) in csvPagedHeaders" :key="`${index}-${header}`">
                        <span class="dv-th-name" :title="header">{{ header }}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="(row, rowIndex) in csvPagedRows"
                      :key="`${csvPagedPage}-${rowIndex}`"
                    >
                      <td class="dv-rowno">{{ csvPagedRowOffset + rowIndex + 1 }}</td>
                      <td
                        v-for="(cell, cellIndex) in row"
                        :key="cellIndex"
                        :title="cell"
                        :class="{ 'is-null': cell === '' }"
                      >
                        {{ cell === '' ? '—' : cell }}
                      </td>
                    </tr>
                  </tbody>
                </table>
                <p v-if="csvPaged.totalRows === 0" class="empty dv-table-empty">
                  文件只有表头，没有数据行
                </p>
                <p
                  v-else-if="csvPagedLoading && csvPagedRows.length === 0"
                  class="empty dv-table-empty"
                >
                  正在读取…
                </p>
              </div>
            </div>
            <div v-if="csvPaged.totalRows > 0" class="dv-pager">
              <button
                class="texty"
                type="button"
                :disabled="csvPagedLoading || csvPagedPage <= 0"
                @click="prevCsvPagedPage"
              >
                上一页
              </button>
              <span class="meta">
                第 {{ csvPagedPage + 1 }} / {{ csvPagedTotalPages }} 页 · 每页
                {{ CSV_PAGE_SIZE }} 行 · 共 {{ csvPaged.totalRows.toLocaleString() }} 行{{
                  csvPagedLoading ? ' · 读取中…' : ''
                }}
              </span>
              <button
                class="texty"
                type="button"
                :disabled="csvPagedLoading || csvPagedPage >= csvPagedTotalPages - 1"
                @click="nextCsvPagedPage"
              >
                下一页
              </button>
            </div>
          </template>
        </template>
        <p v-else-if="csvPagedLoading" class="empty">正在扫描大文件并建立行索引…</p>
        <template v-else-if="csv">
          <p v-if="csv.truncated" class="notice">
            数据行超过 {{ MAX_CSV_ROWS }} 行，只解析并显示前 {{ MAX_CSV_ROWS }} 行。
          </p>
          <p v-if="csv.headers.length === 0" class="empty">文件是空的，没有可显示的表头</p>
          <template v-else>
            <div class="dv-body">
              <div class="dv-table-wrap">
                <table class="dv-table">
                  <thead>
                    <tr>
                      <th class="dv-rowno">#</th>
                      <th
                        v-for="(header, index) in csv.headers"
                        :key="`${index}-${header}`"
                        :aria-sort="
                          csvSort?.column === index
                            ? csvSort.dir === 'asc'
                              ? 'ascending'
                              : 'descending'
                            : 'none'
                        "
                      >
                        <button type="button" class="dv-th-btn" @click="toggleCsvSort(index)">
                          <span class="dv-th-name" :title="header">{{ header }}</span>
                          <span v-if="csvSort?.column === index" class="dv-th-dir">
                            {{ csvSort.dir === 'asc' ? '▲' : '▼' }}
                          </span>
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, rowIndex) in csvPageRows" :key="rowIndex">
                      <td class="dv-rowno">{{ csvRowOffset + rowIndex + 1 }}</td>
                      <td
                        v-for="(cell, cellIndex) in row"
                        :key="cellIndex"
                        :title="cell"
                        :class="{ 'is-null': cell === '' }"
                      >
                        {{ cell === '' ? '—' : cell }}
                      </td>
                    </tr>
                  </tbody>
                </table>
                <p v-if="csv.rows.length === 0" class="empty dv-table-empty">
                  文件只有表头，没有数据行
                </p>
                <p v-else-if="csvFiltered.length === 0" class="empty dv-table-empty">
                  没有匹配的行
                </p>
              </div>
            </div>
            <div v-if="csv.rows.length > 0" class="dv-pager">
              <button class="texty" type="button" :disabled="csvPage <= 0" @click="prevCsvPage">
                上一页
              </button>
              <span class="meta">
                第 {{ Math.min(csvPage, csvTotalPages - 1) + 1 }} / {{ csvTotalPages }} 页 · 每页
                {{ CSV_PAGE_SIZE }} 行
              </span>
              <button
                class="texty"
                type="button"
                :disabled="Math.min(csvPage, csvTotalPages - 1) >= csvTotalPages - 1"
                @click="nextCsvPage"
              >
                下一页
              </button>
            </div>
          </template>
        </template>
        <p v-else-if="file.paged" class="empty">大文件分页读取未成功，见上方错误说明</p>
      </template>

      <!-- XML -->
      <template v-else-if="kind === 'xml'">
        <p v-if="xmlError" class="notice danger">{{ xmlError }}</p>
        <div v-else-if="xmlDoc" class="dv-body">
          <template v-if="xmlSearch">
            <div class="dv-json-list">
              <p v-if="xmlSearch.matches.length === 0" class="empty">没有匹配的标签、属性或文本</p>
              <div
                v-for="(match, index) in xmlSearch.matches"
                :key="`${index}-${match.path}`"
                class="dv-match"
              >
                <code class="dv-match-path" :title="match.path">{{ match.path }}</code>
                <span class="dv-j-val" :class="`x-${match.kind}`">
                  {{ match.preview || match.label }}
                </span>
                <button class="texty" type="button" @click="copyToClipboard(match.path, '路径')">
                  复制路径
                </button>
              </div>
              <p v-if="xmlSearch.truncated" class="meta dv-more">
                匹配超过 {{ XML_SEARCH_LIMIT }} 条，只显示前
                {{ XML_SEARCH_LIMIT }} 条；缩小关键词可看全
              </p>
            </div>
          </template>
          <template v-else-if="xpathResult">
            <div class="dv-json-list">
              <p v-if="xpathResult.scalar !== null" class="dv-xpath-scalar">
                结果：<code>{{ xpathResult.scalar }}</code>
              </p>
              <p v-else-if="xpathResult.matches.length === 0" class="empty">没有匹配的节点</p>
              <template v-else>
                <div
                  v-for="(match, index) in xpathResult.matches"
                  :key="`${index}-${match.path}`"
                  class="dv-match"
                >
                  <code class="dv-match-path" :title="match.path">{{ match.path }}</code>
                  <span class="dv-j-val" :class="`x-${match.kind}`">
                    {{ match.preview || match.label }}
                  </span>
                  <button class="texty" type="button" @click="copyToClipboard(match.value, '值')">
                    复制值
                  </button>
                  <button
                    v-if="match.element"
                    class="texty"
                    type="button"
                    @click="copyXmlElement(match.element)"
                  >
                    复制节点
                  </button>
                  <button class="texty" type="button" @click="copyToClipboard(match.path, '路径')">
                    复制路径
                  </button>
                </div>
                <p v-if="xpathResult.truncated" class="meta dv-more">
                  共命中 {{ xpathResult.count }} 条，只显示前 {{ XPATH_LIMIT }} 条；缩小范围可看全
                </p>
              </template>
            </div>
          </template>
          <div v-else class="dv-json-tree">
            <div
              v-for="row in xmlRows"
              :key="row.key"
              class="dv-json-row"
              :class="{ 'is-note': row.note }"
              :style="{ paddingLeft: `${10 + row.depth * 16}px` }"
            >
              <span v-if="row.note" class="meta">{{ row.note }}</span>
              <template v-else>
                <button
                  v-if="row.expandable"
                  class="dv-caret"
                  type="button"
                  :aria-expanded="row.expanded"
                  :title="row.expanded ? '折叠' : '展开'"
                  @click="toggleXml(row.key)"
                >
                  {{ row.expanded ? '▾' : '▸' }}
                </button>
                <span v-else class="dv-caret-ph" aria-hidden="true" />
                <span class="dv-x-label" :class="`x-${row.kind}`">{{ row.label }}</span>
                <template v-if="row.preview">
                  <span v-if="row.kind === 'attribute'" class="dv-j-colon">=</span>
                  <span class="dv-x-val" :class="`x-${row.kind}`">{{ row.preview }}</span>
                </template>
              </template>
            </div>
          </div>
        </div>
      </template>

      <!-- Markdown -->
      <template v-else-if="kind === 'md'">
        <p v-if="mdError" class="notice danger">{{ mdError }}</p>
        <div v-else-if="!mdHtml.trim()" class="empty">文件是空的，没有可预览的内容</div>
        <div v-else class="dv-body">
          <!-- renderMarkdown 已转义全部原文并过滤链接，这里 v-html 是安全的 -->
          <!-- eslint-disable-next-line vue/no-v-html -->
          <article class="dv-md" v-html="mdHtml" />
        </div>
      </template>

      <!-- 日志 -->
      <template v-else>
        <template v-if="logView">
          <p v-if="logView.error" class="notice danger">{{ logView.error }}</p>
          <div v-else class="dv-body">
            <p v-if="logView.total === 0" class="empty dv-log-empty">文件是空的，没有日志行</p>
            <p v-else-if="logView.matched === 0" class="empty dv-log-empty">没有匹配的日志行</p>
            <template v-else>
              <p v-if="logView.truncated" class="dv-log-note">
                匹配 {{ logView.matched }} 行，只显示最后
                {{ LOG_DISPLAY_LIMIT }} 行；缩小关键词可看全
              </p>
              <div ref="logBodyEl" class="dv-log-list">
                <div
                  v-for="row in logView.rows"
                  :key="row.no"
                  class="dv-log-row"
                  :class="`lg-${row.level}`"
                >
                  <span class="dv-log-no">{{ row.no }}</span>
                  <span class="dv-log-text">{{ row.text }}</span>
                </div>
              </div>
            </template>
          </div>
        </template>
      </template>
    </template>
  </section>
</template>

<style scoped>
.dv-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

:global(.content:has(> .dv-page)) {
  overflow: hidden;
}

.dv-drop {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 180px;
  border: 1px dashed var(--line-2);
  border-radius: var(--radius-card);
  background: var(--bg-1);
  cursor: pointer;
}

.dv-drop b {
  color: var(--ink);
  font-size: var(--fs-title);
}

.dv-drop span {
  color: var(--muted);
  font-size: var(--fs-meta);
}

.dv-bar {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 2px 0 8px;
}

.dv-filter {
  flex: 1;
  min-width: 180px;
}

.dv-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

/* JSON 搜索命中的结构 */
.dv-json-list {
  flex: 1;
  min-height: 0;
  padding: 6px 0;
  overflow: auto;
}

.dv-match {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 12px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-meta);
  line-height: 18px;
}

.dv-match:hover {
  background: var(--bg-hover);
}

.dv-match-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--accent);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.dv-match .dv-j-val {
  max-width: 45%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dv-more {
  margin: 6px 12px 0;
}

/* JSON 折叠树 */
.dv-json-tree {
  flex: 1;
  min-height: 0;
  padding: 6px 0 10px;
  overflow: auto;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: 21px;
}

.dv-json-row {
  display: flex;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
  padding-right: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

.dv-json-row.is-note {
  font-family: inherit;
  font-style: italic;
}

.dv-json-row:not(.is-note):hover {
  background: var(--bg-hover);
}

.dv-caret {
  flex: none;
  width: 16px;
  height: 21px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dim);
  font-size: 10px;
  line-height: 21px;
  text-align: center;
}

.dv-caret:hover {
  color: var(--accent);
}

.dv-caret-ph {
  flex: none;
  width: 16px;
}

.dv-j-key {
  flex: none;
  max-width: 42%;
  overflow: hidden;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.dv-j-key.root {
  color: var(--ink);
  font-weight: 600;
}

.dv-j-colon {
  flex: none;
  color: var(--faint);
}

.dv-j-val {
  min-width: 0;
  user-select: text;
}

.dv-j-val.j-string {
  color: var(--ok);
}

.dv-j-val.j-number {
  color: var(--accent);
}

.dv-j-val.j-boolean {
  color: var(--warn);
}

.dv-j-val.j-null {
  color: var(--faint);
  font-style: italic;
}

.dv-j-val.j-object,
.dv-j-val.j-array {
  color: var(--muted);
}

/* XML 树 / XPath / XSD */
.dv-xpath {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
}

.dv-x-label {
  flex: none;
  font-weight: 600;
  white-space: nowrap;
  user-select: text;
}

.dv-x-label.x-element {
  color: var(--accent);
}

.dv-x-label.x-element::before {
  content: '<';
  color: var(--faint);
  font-weight: 400;
}

.dv-x-label.x-element::after {
  content: '>';
  color: var(--faint);
  font-weight: 400;
}

.dv-x-label.x-attribute {
  color: var(--warn);
}

.dv-x-label.x-text,
.dv-x-label.x-cdata {
  color: var(--muted);
  font-weight: 400;
}

.dv-x-label.x-comment {
  color: var(--faint);
  font-style: italic;
  font-weight: 400;
}

.dv-x-label.x-pi {
  color: var(--violet);
  font-weight: 400;
}

.dv-x-val {
  min-width: 0;
  user-select: text;
}

.dv-x-val.x-element {
  color: var(--muted);
}

.dv-x-val.x-attribute,
.dv-x-val.x-text,
.dv-x-val.x-cdata {
  color: var(--ok);
}

.dv-x-val.x-comment {
  color: var(--faint);
  font-style: italic;
}

.dv-x-val.x-pi {
  color: var(--violet);
}

.dv-j-val.x-element {
  color: var(--accent);
}

.dv-j-val.x-attribute,
.dv-j-val.x-text,
.dv-j-val.x-cdata {
  color: var(--ok);
}

.dv-j-val.x-comment {
  color: var(--faint);
  font-style: italic;
}

.dv-j-val.x-pi,
.dv-j-val.x-document {
  color: var(--violet);
}

.dv-xpath-scalar {
  margin: 0;
  padding: 8px 12px;
  color: var(--muted);
  font-size: var(--fs-meta);
}

.dv-xpath-scalar code {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--code-ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  user-select: text;
}

.dv-xsd {
  flex: none;
  margin: 0 0 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
  font-size: var(--fs-meta);
}

.dv-xsd.ok {
  border-color: var(--ok);
  background: var(--ok-soft);
}

.dv-xsd.bad {
  border-color: var(--danger);
}

.dv-xsd-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}

.dv-xsd-head b {
  color: var(--ink);
}

.dv-xsd.ok .dv-xsd-head b {
  color: var(--ok);
}

.dv-xsd.bad .dv-xsd-head b {
  color: var(--danger);
}

.dv-xsd-head .meta {
  color: var(--muted);
  font-size: var(--fs-caption);
}

.dv-grow {
  flex: 1;
}

.dv-xsd-error {
  margin: 6px 0 0;
  color: var(--danger);
  white-space: pre-wrap;
  word-break: break-word;
}

.dv-xsd-issues {
  max-height: 180px;
  margin-top: 6px;
  overflow: auto;
  border-top: 1px solid var(--line-1);
}

.dv-xsd-issue {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px solid var(--line-1);
  line-height: 18px;
}

.dv-xsd-issue .dv-match-path {
  flex: 0 0 auto;
  max-width: 42%;
}

.dv-xsd-msg {
  min-width: 0;
  color: var(--ink);
  word-break: break-word;
  user-select: text;
}

.dv-xsd-warn {
  margin: 6px 0 0;
  color: var(--warn);
  font-size: var(--fs-caption);
  line-height: 1.5;
}

/* CSV 表格 */
.dv-table-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.dv-table {
  width: max-content;
  min-width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: var(--fs-meta);
  line-height: 18px;
}

.dv-table th {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 0;
  border-bottom: 1px solid var(--line);
  background: var(--bg-1);
  text-align: left;
  white-space: nowrap;
}

.dv-th-btn {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 320px;
  height: 30px;
  padding: 0 10px;
  border: 0;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-meta);
  font-weight: 600;
}

.dv-th-btn:hover {
  color: var(--accent);
}

.dv-th-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dv-th-dir {
  flex: none;
  color: var(--accent);
  font-size: 9px;
}

.dv-table td {
  max-width: 420px;
  padding: 4px 10px;
  overflow: hidden;
  border-bottom: 1px solid var(--line-1);
  color: var(--ink);
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.dv-table tbody tr:hover td {
  background: var(--bg-hover);
}

.dv-table td.is-null {
  color: var(--faint);
}

.dv-rowno {
  width: 44px;
  min-width: 44px;
  color: var(--faint) !important;
  font-variant-numeric: tabular-nums;
  text-align: right !important;
}

.dv-table .dv-rowno {
  padding-left: 8px;
  padding-right: 8px;
}

.dv-table-empty {
  padding: 18px 12px;
}

.dv-pager {
  display: flex;
  flex: none;
  align-items: center;
  gap: 12px;
  padding: 6px 10px;
  border-top: 1px solid var(--line-1);
}

.dv-pager .meta {
  color: var(--faint);
  font-size: var(--fs-caption);
}

/* Markdown 预览 */
.dv-md {
  flex: 1;
  min-height: 0;
  padding: 14px 20px 24px;
  overflow: auto;
  color: var(--ink);
  font-size: var(--fs-body);
  line-height: 1.75;
  user-select: text;
}

.dv-md :deep(h1),
.dv-md :deep(h2),
.dv-md :deep(h3),
.dv-md :deep(h4),
.dv-md :deep(h5),
.dv-md :deep(h6) {
  margin: 1.1em 0 0.55em;
  font-weight: 600;
  line-height: 1.35;
}

.dv-md :deep(h1:first-child) {
  margin-top: 0;
}

.dv-md :deep(h1) {
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-h1);
}

.dv-md :deep(h2) {
  padding-bottom: 4px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-hero);
}

.dv-md :deep(h3) {
  font-size: var(--fs-title);
}

.dv-md :deep(h4) {
  font-size: var(--fs-body);
}

.dv-md :deep(h5),
.dv-md :deep(h6) {
  color: var(--muted);
  font-size: var(--fs-body);
}

.dv-md :deep(p) {
  margin: 0 0 0.75em;
}

.dv-md :deep(a) {
  color: var(--accent);
  text-decoration: none;
}

.dv-md :deep(a:hover) {
  text-decoration: underline;
}

.dv-md :deep(strong) {
  font-weight: 600;
}

.dv-md :deep(del) {
  color: var(--dim);
}

.dv-md :deep(hr) {
  margin: 1em 0;
  border: 0;
  border-top: 1px solid var(--line-1);
}

.dv-md :deep(code) {
  padding: 1px 5px;
  border: 1px solid var(--code-line);
  border-radius: var(--radius-ctl);
  background: var(--code-bg);
  color: var(--code-ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 0.92em;
}

.dv-md :deep(pre.md-pre) {
  margin: 0 0 0.9em;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--code-line);
  border-radius: var(--radius-card);
  background: var(--code-bg);
  line-height: 1.6;
}

.dv-md :deep(pre.md-pre code) {
  padding: 0;
  border: 0;
  background: transparent;
  font-size: var(--fs-ctl);
  white-space: pre;
}

.dv-md :deep(blockquote) {
  margin: 0 0 0.9em;
  padding: 2px 12px;
  border-left: 3px solid var(--accent-line);
  color: var(--muted);
}

.dv-md :deep(blockquote > p:last-child) {
  margin-bottom: 0;
}

.dv-md :deep(ul),
.dv-md :deep(ol) {
  margin: 0 0 0.8em;
  padding-left: 1.6em;
}

.dv-md :deep(li) {
  margin: 2px 0;
}

.dv-md :deep(li > ul),
.dv-md :deep(li > ol) {
  margin: 2px 0;
}

.dv-md :deep(table) {
  margin: 0 0 0.9em;
  border-collapse: collapse;
  font-size: var(--fs-meta);
}

.dv-md :deep(th),
.dv-md :deep(td) {
  padding: 5px 10px;
  border: 1px solid var(--line-1);
  text-align: left;
}

.dv-md :deep(th) {
  background: var(--bg-1);
  font-weight: 600;
}

.dv-md :deep(.md-center) {
  text-align: center;
}

.dv-md :deep(.md-right) {
  text-align: right;
}

.dv-md :deep(.md-img) {
  color: var(--muted);
}

/* 日志 */
.dv-log-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: var(--lh-body);
}

.dv-log-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  padding: 0 10px;
}

.dv-log-row:hover {
  background: var(--bg-hover);
}

.dv-log-no {
  flex: none;
  width: 48px;
  color: var(--dim);
  font-variant-numeric: tabular-nums;
  text-align: right;
  user-select: none;
}

.dv-log-text {
  flex: 1;
  min-width: 0;
  color: var(--ink);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}

.dv-log-row.lg-error .dv-log-text {
  color: var(--danger);
}

.dv-log-row.lg-warn .dv-log-text {
  color: var(--warn);
}

.dv-log-row.lg-info .dv-log-text {
  color: var(--accent);
}

.dv-log-row.lg-debug .dv-log-text {
  color: var(--muted);
}

.dv-log-note {
  margin: 0;
  padding: 5px 10px;
  border-bottom: 1px solid var(--line-1);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: var(--fs-caption);
}

.dv-log-empty {
  padding: 18px 12px;
}
</style>
