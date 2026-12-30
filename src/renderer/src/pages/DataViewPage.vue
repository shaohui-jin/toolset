<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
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
import PageHead from '../components/PageHead.vue'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * JSON / CSV 文件查看器。只读。
 *
 * JSON：折叠树 + 键值搜索（最多 200 条命中），大数组/对象每层只铺前 200 项；
 * CSV：表头排序、任意列过滤、分页，最多解析 5000 行数据。
 * 两者都在本机解析，不写回原文件；拖文件进来或点「打开文件」。
 */

const CSV_PAGE_SIZE = 200
const JSON_CHILD_LIMIT = 200
const JSON_SEARCH_LIMIT = 200

interface LoadedFile {
  /** file：来自文件；paste：来自剪贴板内容（没有路径，显示为粘贴内容）。 */
  source: 'file' | 'paste'
  path: string
  name: string
  size: number
  encoding: string
  content: string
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

const hasFile = computed(() => file.value !== null)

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
}

function parseCurrent(): void {
  const current = file.value
  if (!current) return
  error.value = null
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
  csvError.value = null
  csv.value = null
  try {
    csv.value = parseCsv(current.content, { maxRows: MAX_CSV_ROWS })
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
    error.value = '内容看起来既不是 JSON 也不是 CSV；普通文本可在文本实验台处理'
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
  if (!current || !openTool) return
  openTool('text', {
    tool: kind.value === 'json' ? 'json-format' : 'text-count',
    text: current.content
  })
}

function applyPayload(value: ToolPayload): void {
  const text = typeof value.text === 'string' ? value.text : ''
  if (text) loadPasted(text)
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

onMounted(() => {
  window.addEventListener('paste', onWindowPaste)
  const value = payload?.value
  if (value) applyPayload(value)
})

onUnmounted(() => {
  window.removeEventListener('paste', onWindowPaste)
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
      sub="打开、拖入或粘贴 JSON / CSV；JSON 可折叠搜索，CSV 可排序筛选。只读，不改原文件。"
    >
      <template #actions>
        <button v-if="hasFile" class="ghost" type="button" @click="sendToTextLab">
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
      <b>把 JSON / CSV 文件拖到这里，或直接按 Ctrl+V 粘贴</b>
      <span
        >也可以点右上角「打开文件」「粘贴剪贴板」；从 Excel 复制的表格也能直接看。最大
        {{ Math.round(MAX_DATA_FILE_BYTES / 1024 / 1024) }} MB，只读不改原文件</span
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
        <div v-if="file.source === 'file'" class="fact">
          编码<b>{{ file.encoding }}</b>
        </div>
        <div v-if="kind === 'csv' && csv" class="fact">
          规模<b>{{ csv.rows.length }} 行 × {{ csv.headers.length }} 列</b>
        </div>
        <div v-else-if="kind === 'json' && jsonReady" class="fact">
          根节点<b>{{ jsonKindOf(jsonValue) }}</b>
        </div>
      </div>

      <div class="dv-bar">
        <div class="seg" role="group" aria-label="解析为">
          <button type="button" :aria-pressed="kind === 'json'" @click="switchKind('json')">
            JSON
          </button>
          <button type="button" :aria-pressed="kind === 'csv'" @click="switchKind('csv')">
            CSV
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
          <button class="texty" type="button" :disabled="!jsonReady" @click="collapseJson">
            折叠全部
          </button>
        </template>
        <template v-else>
          <input
            v-model="csvQuery"
            class="dv-filter"
            type="search"
            placeholder="过滤：任意列包含…"
            spellcheck="false"
          />
          <span v-if="csv" class="meta">
            {{ csvFiltered.length }} / {{ csv.rows.length }} 行 · 分隔符
            {{ delimiterLabel(csv.delimiter) }}
          </span>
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
      <template v-else>
        <p v-if="csvError" class="notice danger">{{ csvError }}</p>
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
</style>
