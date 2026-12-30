<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type {
  DbCatalog,
  DbColumn,
  DbFilterGroup,
  DbFilterOp,
  DbInstance,
  DbKind,
  DbQueryResult,
  DbTable
} from '../../../shared/contract'
import {
  buildFilteredSelect,
  buildSelectAll as sharedBuildSelectAll,
  inlineParams
} from '../../../shared/db-sql'
import { formatResult, type ExportFormat } from '../../../shared/db-export'
import {
  clearSqlHistory,
  filterSqlHistory,
  pushSqlHistory,
  removeSqlHistory,
  sanitizeSqlHistory,
  toggleSqlFavorite,
  MAX_SQL_TEXT,
  type SqlHistoryEntry,
  type SqlHistoryInput
} from '../../../shared/sql-history'
import PageHead from '../components/PageHead.vue'
import SearchSelect from '../components/SearchSelect.vue'
import SqlEditor from '../components/SqlEditor.vue'
import DbForm from '../components/DbForm.vue'

/**
 * 数据库：连自己的库、浏览表、跑 SQL。
 *
 * 一条硬原则：**不解析用户写的 SQL**，原样透传给数据库。
 * 数据库最懂自己的方言；自己写解析器对各家支持不全，遇到复杂语句反而
 * 会拦住执行。可视化（点表、翻页）只负责「生成」SQL，并始终把它显示
 * 在下方 —— 用户能看到、能复制、能切到编辑模式继续改，不是黑盒。
 *
 * 布局：左栏是库 → 表，右栏是**多标签页**。
 * 每个标签记住自己的 SQL、结果、偏移和选中的表 —— 排查数据时经常要
 * 在几张表之间来回对照，单查询的话每次都要重写一遍。
 */

/**
 * 一个查询标签。
 *
 * 把「编辑器内容 + 结果 + 翻页位置」打包成一个对象，切换标签时整体换掉。
 * 不这样做的话（比如只存 SQL、结果另存），切回来会发现结果和 SQL 对不上。
 */
interface DbTab {
  /** 标签唯一键。 */
  id: string
  /** 标签标题：表名，或「查询 N」。 */
  title: string
  /** 编辑器里的 SQL / JSON 查询。 */
  sql: string
  /** 执行结果。 */
  result: DbQueryResult | null
  /** 点表时记下来，翻页要用。手写 SQL 时为 null。 */
  table: DbTable | null
  /** 这张表的列定义，用来找主键排序、也用来生成筛选器。 */
  columns: DbColumn[]
  offset: number
  /**
   * 列筛选条件，按组组织。
   *
   * 只在「看某张表」时生效 —— 手写 SQL 时不拼 WHERE，
   * 因为那时用户的 SQL 才是唯一意图。
   *
   * 结构是「组内 AND、组间 OR」：多个组时生成 `(A AND B) OR (C)`。
   * 见 `DbFilterGroup` 的注释 —— 扁平列表加 OR 开关会被 SQL 优先级咬。
   */
  filterGroups: DbFilterGroup[]
}

let tabSeq = 0

function newTab(title?: string): DbTab {
  tabSeq += 1
  return {
    id: `tab-${tabSeq}`,
    title: title ?? `查询 ${tabSeq}`,
    sql: '',
    result: null,
    table: null,
    columns: [],
    offset: 0,
    filterGroups: []
  }
}

const tabs = ref<DbTab[]>([newTab('查询 1')])
const activeTabId = ref(tabs.value[0]!.id)

/** 当前标签。永远不为 null —— 关掉最后一个会立刻补一个新的。 */
const tab = computed<DbTab>(
  () => tabs.value.find((item) => item.id === activeTabId.value) ?? tabs.value[0]!
)

const instances = ref<DbInstance[]>([])
const activeId = ref('')
const active = computed(() => instances.value.find((item) => item.id === activeId.value) ?? null)

const catalog = ref<DbCatalog | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const exporting = ref(false)

/* ---------- SQL 历史与收藏（只存本机 localStorage，不存结果集） ---------- */

const HISTORY_KEY = 'toolset.db.history.v1'
const history = ref<SqlHistoryEntry[]>([])
const historyOpen = ref(false)
const historyQuery = ref('')
const historyScope = ref<'all' | 'current' | 'favorite'>('all')
const historyClearPending = ref(false)
let historySeq = 0

function loadHistory(): void {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    history.value = sanitizeSqlHistory(raw ? (JSON.parse(raw) as unknown) : [])
  } catch {
    history.value = []
  }
}

function persistHistory(): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value))
  } catch {
    /* 存不下不影响本次使用 */
  }
}

const visibleHistory = computed(() =>
  filterSqlHistory(history.value, {
    query: historyQuery.value,
    scope: historyScope.value,
    instanceId: activeId.value
  })
)

const SCOPE_OPTIONS: { id: 'all' | 'current' | 'favorite'; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'current', label: '当前连接' },
  { id: 'favorite', label: '收藏' }
]

function recordHistory(
  sql: string,
  durationMs: number,
  ok: boolean,
  rowCount: number | null
): void {
  if (!activeId.value) return
  const text = sql.trim().slice(0, MAX_SQL_TEXT)
  if (!text) return
  historySeq += 1
  const input: SqlHistoryInput = {
    id: `h-${Date.now().toString(36)}-${historySeq}`,
    instanceId: activeId.value,
    instanceName: active.value?.name ?? '未知连接',
    database: catalog.value?.current ?? '',
    sql: text,
    at: Date.now(),
    durationMs: Math.max(0, Math.round(durationMs)),
    rowCount,
    ok
  }
  history.value = pushSqlHistory(history.value, input)
  persistHistory()
}

function toggleHistoryOpen(): void {
  historyOpen.value = !historyOpen.value
  historyClearPending.value = false
}

function useHistory(item: SqlHistoryEntry): void {
  tab.value.sql = item.sql
  historyOpen.value = false
  historyClearPending.value = false
}

async function copyHistorySql(item: SqlHistoryEntry): Promise<void> {
  error.value = null
  const result = await window.toolset.copyText(item.sql)
  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value = '已复制 SQL'
}

function toggleHistoryFavorite(id: string): void {
  history.value = toggleSqlFavorite(history.value, id)
  persistHistory()
}

function deleteHistory(id: string): void {
  history.value = removeSqlHistory(history.value, id)
  persistHistory()
}

function clearHistory(): void {
  if (!historyClearPending.value) {
    historyClearPending.value = true
    return
  }
  history.value = clearSqlHistory(history.value)
  historyClearPending.value = false
  persistHistory()
}

function formatHistoryTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const historyHasNonFavorite = computed(() => history.value.some((item) => !item.favorite))

const canExportRows = computed(() => (tab.value.result?.rows.length ?? 0) > 0)
const canExportDocs = computed(() => (tab.value.result?.documents?.length ?? 0) > 0)
const canExport = computed(() => canExportRows.value || canExportDocs.value)

/**
 * 这个连接是文档库（MongoDB）。
 *
 * 界面据此切到另一套 UI：集合列表 + JSON 查询 + 文档树。
 * 不直接判 kind，而是看 catalog 给的 document 标记 ——
 * 那是主进程确认过的事实，比前端再判一次 kind 可靠。
 */
const isDocument = computed(() => catalog.value?.document === true)

/**
 * 表搜索关键词。
 *
 * 只过滤左栏列表，不改查询、不动标签 —— 它是「找表」的辅助，
 * 不是筛选数据。清空后恢复全部。
 */
const tableKeyword = ref('')

/** 过滤后的表列表。匹配表名与 schema（表名常带前缀，用户可能按 schema 搜）。 */
const visibleTables = computed(() => {
  const list = catalog.value?.tables ?? []
  const key = tableKeyword.value.trim().toLowerCase()
  if (!key) return list
  return list.filter(
    (item) => item.label.toLowerCase().includes(key) || item.name.toLowerCase().includes(key)
  )
})

/** 库下拉的选项。 */
const databaseOptions = computed(() =>
  (catalog.value?.databases ?? []).map((name) => ({ value: name, label: name }))
)

/** 连接下拉的选项。 */
const instanceOptions = computed(() =>
  instances.value.map((item) => ({
    value: item.id,
    label: item.name,
    hint: KIND_LABELS[item.kind]
  }))
)

/** 列筛选里「列」的选项。 */
const columnOptions = computed(() =>
  (tab.value.columns ?? []).map((col) => ({ value: col.name, label: col.name, hint: col.rawType }))
)

/** 补全用的表名列表（当前库的全部表）。 */
const tableOptions = computed(() =>
  (catalog.value?.tables ?? []).map((item) => ({ name: item.name, label: item.label }))
)

/** 列筛选里「操作符」的选项。 */
const OP_OPTIONS = [
  { value: 'contains', label: '包含' },
  { value: 'eq', label: '等于' },
  { value: 'gt', label: '大于' },
  { value: 'lt', label: '小于' },
  { value: 'notnull', label: '非空' },
  { value: 'null', label: '为空' }
]

const running = ref(false)
/** 危险语句确认。非 null 时弹确认框。 */
const pendingDanger = ref<{ sql: string; message: string } | null>(null)

const limit = ref(200)

/* ---------- 标签操作 ---------- */

function addTab(): void {
  const created = newTab()
  tabs.value.push(created)
  activeTabId.value = created.id
}

function closeTab(id: string): void {
  const index = tabs.value.findIndex((item) => item.id === id)
  if (index < 0) return
  tabs.value.splice(index, 1)
  // 关掉最后一个就补一个新的，界面上永远有一个可编辑的标签
  if (tabs.value.length === 0) {
    const created = newTab()
    tabs.value.push(created)
    activeTabId.value = created.id
    return
  }
  // 关的是当前标签时，落到相邻的那个
  if (activeTabId.value === id) {
    const next = tabs.value[Math.min(index, tabs.value.length - 1)]
    activeTabId.value = next!.id
  }
}

/** 编辑器内容变化。直接写进标签，切走再切回来还在。 */
function setSql(value: string): void {
  tab.value.sql = value
}

/* ---------- 列筛选 ---------- */

let groupSeq = 0

/** 新建一个空条件组。 */
function newFilterGroup(): DbFilterGroup {
  groupSeq += 1
  return { id: `g-${groupSeq}`, filters: [] }
}

/**
 * 加一条筛选。
 *
 * 默认加到**最后一组**（没有组就新建一个）。想放到新组里用 `addFilterGroup`。
 * 不传列名时用第一列，让「+ 添加条件」直接可用。
 */
function addFilter(column?: string): void {
  const fallback = tab.value.columns[0]?.name ?? ''
  const groups = tab.value.filterGroups
  if (groups.length === 0) groups.push(newFilterGroup())
  groups[groups.length - 1]!.filters.push({
    column: column || fallback,
    op: 'contains',
    value: ''
  })
}

/** 往指定组里再加一条条件（组内 AND）。 */
function addFilterToGroup(groupIndex: number): void {
  const group = tab.value.filterGroups[groupIndex]
  if (!group) return
  const fallback = tab.value.columns[0]?.name ?? ''
  group.filters.push({ column: fallback, op: 'contains', value: '' })
}

/** 删掉某条筛选。组空了就把组也删掉，不留空壳。 */
function removeFilter(groupIndex: number, filterIndex: number): void {
  const groups = tab.value.filterGroups
  const group = groups[groupIndex]
  if (!group) return
  group.filters.splice(filterIndex, 1)
  if (group.filters.length === 0) groups.splice(groupIndex, 1)
}

/** 新增一个条件组（组间是 OR）。 */
function addFilterGroup(): void {
  const fallback = tab.value.columns[0]?.name ?? ''
  const group = newFilterGroup()
  group.filters.push({ column: fallback, op: 'contains', value: '' })
  tab.value.filterGroups.push(group)
}

/** 删掉整组。 */
function removeFilterGroup(groupIndex: number): void {
  tab.value.filterGroups.splice(groupIndex, 1)
}

/** 当前是否已有条件（用于按钮显隐）。 */
const hasFilters = computed(() => tab.value.filterGroups.some((group) => group.filters.length > 0))

/**
 * 筛选区折叠状态。
 *
 * 条件多的时候（比如 5 行 + 多组）筛选区会长到 300px 以上，把结果表格挤成 0 ——
 * 表格才是这个页面的主体，不能因为条件多就看不见。折叠后只留一行摘要。
 *
 * 默认展开；折叠是全局状态（切标签不会自己弹开，否则等于没折）。
 */
const filtersCollapsed = ref(false)

/** 折叠时显示的一行摘要，例如「5 个条件 · 2 组」。 */
const filtersSummary = computed(() => {
  const groups = tab.value.filterGroups.filter((group) => group.filters.length > 0)
  const count = groups.reduce((sum, group) => sum + group.filters.length, 0)
  if (count === 0) return '没有条件'
  if (groups.length === 1) return `${count} 个条件`
  return `${count} 个条件 · ${groups.length} 组（组间 OR）`
})

/**
 * 应用筛选。
 *
 * 除了执行，还要把生成的 SQL **回填到编辑器** —— 筛选是「可视化生成语法」，
 * 生成结果必须看得见、能继续改。只执行不回填的话，编辑器里还留着上一次的
 * 旧语句，和结果对不上。
 */
async function applyFilters(): Promise<void> {
  if (!tab.value.table) return
  tab.value.offset = 0
  const built = filteredStatement(tab.value)
  if (built) tab.value.sql = built.sql
  await run(true, { record: false })
}

/** 清空所有筛选。 */
async function clearFilters(): Promise<void> {
  tab.value.filterGroups = []
  await applyFilters()
}

/* ---------- 设置 ---------- */

const settingsOpen = ref(false)
const formOpen = ref(false)
const editingId = ref('')
const form = ref({
  name: '',
  kind: 'mysql' as DbKind,
  host: '127.0.0.1',
  port: 3306,
  database: '',
  username: '',
  password: '',
  ssl: false
})
const formBusy = ref(false)
const formError = ref<string | null>(null)

const KIND_LABELS: Record<DbKind, string> = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  mssql: 'SQL Server',
  sqlite: 'SQLite',
  mongodb: 'MongoDB'
}

/* ---------- 加载 ---------- */

async function loadInstances(): Promise<void> {
  const res = await window.toolset.dbInstances()
  if (!res.ok) {
    error.value = res.error
    return
  }
  instances.value = res.data
  if (!activeId.value && res.data.length > 0) {
    activeId.value = res.data[0]!.id
  }
  if (activeId.value && !res.data.some((item) => item.id === activeId.value)) {
    activeId.value = res.data[0]?.id ?? ''
    catalog.value = null
  }
}

async function loadCatalog(database?: string): Promise<void> {
  if (!activeId.value) return
  loading.value = true
  error.value = null
  const res = await window.toolset.dbCatalog(activeId.value, database)
  loading.value = false
  if (!res.ok) {
    error.value = res.error
    catalog.value = null
    return
  }
  catalog.value = res.data
}

async function switchDatabase(database: string): Promise<void> {
  if (!catalog.value || catalog.value.current === database) return
  await loadCatalog(database)
}

/* ---------- 点表 ---------- */

/**
 * 点表：开一个新标签，或复用已打开该表的标签。
 *
 * 复用是关键：同一张表反复点时不该堆出十几个同名标签。
 * 用主键排序，翻页结果才稳定 —— 不排序时同一 OFFSET 可能重复或漏行。
 */
async function openTable(table: DbTable): Promise<void> {
  const existing = tabs.value.find((item) => item.table?.name === table.name)
  if (existing) {
    activeTabId.value = existing.id
    return
  }

  // 当前标签还是空的（没 SQL 也没结果），就直接用它，不新开
  const current = tab.value
  const useCurrent = !current.sql && !current.result
  const target = useCurrent ? current : newTab(table.label)
  if (!useCurrent) {
    tabs.value.push(target)
    activeTabId.value = target.id
  } else {
    target.title = table.label
  }

  /*
   * 传 schema + label，不传 table.name。
   * name 是「schema.table」拼出来的唯一标识，表名里带点号时按它拆会拆错。
   */
  const schema = table.schema || catalog.value?.current || ''
  const colsResult = await window.toolset.dbColumns(activeId.value, schema, table.label)
  target.columns = colsResult.ok ? colsResult.data : []
  target.table = table
  target.offset = 0
  /*
   * 预置一行筛选条件。
   *
   * 之前是空的，要用户先点「+ 列名」chip 才出现一行 —— 多一步操作。
   * 现在直接给一行（列名预填主键，没主键用第一列），填个值就能用。
   * 值为空时 buildWhere 会跳过，不影响默认的「看全表」。
   */
  const firstColumn = target.columns.find((col) => col.primary) ?? target.columns[0]
  target.filterGroups = firstColumn
    ? [
        {
          id: `g-${++groupSeq}`,
          filters: [{ column: firstColumn.name, op: 'contains', value: '' }]
        }
      ]
    : []

  /*
   * 文档库（MongoDB）：编辑器里放 JSON 过滤器而不是 SQL。
   * 它没有「表」的概念，左边列表是集合。
   */
  if (isDocument.value) {
    target.sql = '{}'
    await run(true, { record: false })
    return
  }

  const orderBy = target.columns.find((col) => col.primary)?.name
  target.sql = buildSelectAll(table, limit.value, 0, orderBy)
  await run(true, { record: false })
}

/**
 * 拼浏览语句。
 *
 * 直接调 shared 层 —— 它按方言处理引号与分页（mssql 要用
 * `OFFSET ... FETCH NEXT` 且必须带 ORDER BY，这里原来一律写 LIMIT，
 * 在 SQL Server 上会直接语法错误）。
 *
 * table 的 schema 与 label 分开传，表名里的点号不会被误拆。
 */
function buildSelectAll(table: DbTable, take: number, skip: number, orderBy?: string): string {
  return sharedBuildSelectAll(
    active.value?.kind ?? 'mysql',
    { schema: table.schema, name: table.label },
    { limit: take, offset: skip, orderBy }
  )
}

/**
 * 把筛选条件拼进 SQL，用于「回填编辑器」。
 *
 * 直接调 shared 层的 `buildFilteredSelect` —— 主进程执行时用的是**同一个函数**，
 * 所以编辑器里显示的和真正执行的必然一致。
 *
 * 之前这里有一份自己的实现（`previewSql`），它看到 SQL 里已有 WHERE 就再插一遍
 * 条件，导致底部「执行的 SQL」出现 `LIKE '%1%' AND "id" LIKE '%2%' AND "id" LIKE ?`
 * 这种重复。现在只保留一个来源。
 */
function filteredStatement(current: DbTab): { sql: string; params: unknown[] } | null {
  const table = current.table
  const groups = current.filterGroups.filter((group) => group.filters.length > 0)
  if (!table || groups.length === 0) return null

  const kind = active.value?.kind ?? 'mysql'
  // 列类型要带上，数字列才能走 CAST(... AS TEXT) 而不是裸 LIKE
  const typeOf = (name: string): string | undefined =>
    current.columns.find((col) => col.name === name)?.type

  const orderBy = current.columns.find((col) => col.primary)?.name
  /*
   * SQL Server 的分页必须带 ORDER BY，没有主键时退到第一列 ——
   * 否则生成的语句在 mssql 上直接语法错误。
   */
  const fallbackOrder =
    kind === 'mssql' && !orderBy && current.columns[0] ? current.columns[0].name : undefined

  return buildFilteredSelect(
    kind,
    { schema: table.schema, name: table.label },
    {
      limit: limit.value,
      offset: current.offset,
      orderBy: orderBy ?? fallbackOrder,
      groups: groups.map((group) => ({
        filters: group.filters.map((filter) => ({
          column: filter.column,
          op: filter.op,
          value: filter.value,
          type: typeOf(filter.column)
        }))
      }))
    }
  )
}

/* ---------- 执行 ---------- */

/**
 * 「执行的 SQL」这一行显示的文本。
 *
 * 结果里存的是带占位符的模板（`LIKE ?`）加上独立的 params。直接显示模板会让人
 * 以为参数没传进去 —— 实际上参数一直在走参数化绑定。这里把值内联回去，
 * 让人一眼看到真正在跑什么。
 *
 * 只用于显示；执行路径永远走参数化，不拼字符串。
 */
const executedSqlText = computed(() => {
  const result = tab.value.result
  if (!result) return ''
  if (isDocument.value) return result.sql
  return inlineParams(result.sql, result.params ?? [], active.value?.kind ?? 'mysql')
})

async function run(confirmed = false, options: { record?: boolean } = {}): Promise<void> {
  if (!activeId.value || running.value) return
  const current = tab.value
  const text = current.sql.trim()
  if (!text) return

  /*
   * 危险语句先弹确认。
   * 用户明确要求不做只读限制，所以这里只确认、不阻断 ——
   * 成本几乎为零，但能挡住「点错表」这类手滑。
   */
  if (!confirmed) {
    const danger = detectDanger(text)
    if (danger) {
      pendingDanger.value = { sql: text, message: danger }
      return
    }
  }

  running.value = true
  error.value = null
  notice.value = null
  const record = options.record !== false
  const startedAt = Date.now()

  /*
   * 参数从筛选条件来（值走参数化，不拼进 SQL）。
   *
   * 用 filteredStatement 现算一次而不是缓存在标签里：它会按当前 offset 生成，
   * 翻页后偏移量变了也能对上。SQL 仍以编辑器里的为准 —— 用户可能手改过。
   */
  const built = isDocument.value ? null : filteredStatement(current)

  const res = built
    ? await window.toolset.dbQuery(activeId.value, text, {
        limit: limit.value,
        offset: current.offset,
        params: built.params
      })
    : await window.toolset.dbQuery(activeId.value, text, {
        limit: limit.value,
        offset: current.offset,
        database: catalog.value?.current,
        collection: isDocument.value ? current.table?.name : undefined
      })
  running.value = false

  if (!res.ok) {
    error.value = res.error
    current.result = null
    if (record) recordHistory(text, Date.now() - startedAt, false, null)
    return
  }
  current.result = res.data
  if (record) {
    const count = isDocument.value ? (res.data.documents?.length ?? 0) : res.data.rows.length
    recordHistory(text, res.data.durationMs, true, count)
  }
  if (res.data.rows.length === 0 && !res.data.documents?.length) {
    notice.value = '执行成功，没有返回行'
  }
}

/**
 * 危险语句检测（渲染进程版）。
 *
 * 主进程也有一份（guard.ts），但那份只在执行前用。这里为了「点执行前
 * 立刻弹确认」，需要在前端也能判一次。两边逻辑保持一致。
 */
function detectDanger(text: string): string | null {
  const bare = stripNoise(text).trim()
  if (!bare) return null
  const first = bare.split(';')[0]!.trim().toUpperCase()
  if (!first) return null

  if (/^DROP\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW)/.test(first)) {
    return '这条语句会删除表或库，数据不可恢复'
  }
  if (/^TRUNCATE\b/.test(first)) return '这条语句会清空整张表，数据不可恢复'
  if (/^ALTER\s+TABLE/.test(first)) return '这条语句会修改表结构'
  if (/^DELETE\s+FROM\b/.test(first) && !/\bWHERE\b/.test(first)) {
    return '这条 DELETE 没有 WHERE，会删除整张表的数据'
  }
  if (/^UPDATE\b/.test(first) && !/\bWHERE\b/.test(first)) {
    return '这条 UPDATE 没有 WHERE，会改动整张表的数据'
  }
  return null
}

/** 剥掉注释与字符串字面量，避免误判。与主进程 guard.ts 同一套规则。 */
function stripNoise(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    const next = text[i + 1]
    if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < text.length) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

function confirmDanger(): void {
  const pending = pendingDanger.value
  pendingDanger.value = null
  if (pending) {
    tab.value.sql = pending.sql
    void run(true)
  }
}

/* ---------- 翻页 ---------- */

async function nextPage(): Promise<void> {
  const current = tab.value
  if (!current.table || !current.result) return
  current.offset += limit.value
  current.sql = buildPageSql(current)
  await run(true, { record: false })
}

/**
 * 翻页时的 SQL：有筛选就带上 WHERE，没有就是纯浏览。
 *
 * 不能只用 buildSelectAll —— 那样翻到第二页筛选条件就丢了，
 * 用户会看到「明明筛了却出现别的行」。
 */
function buildPageSql(current: DbTab): string {
  const built = filteredStatement(current)
  if (built) return built.sql
  const orderBy = current.columns.find((col) => col.primary)?.name
  return current.table
    ? buildSelectAll(current.table, limit.value, current.offset, orderBy)
    : current.sql
}

async function prevPage(): Promise<void> {
  const current = tab.value
  if (!current.table || current.offset === 0) return
  current.offset = Math.max(0, current.offset - limit.value)
  current.sql = buildPageSql(current)
  await run(true, { record: false })
}

/* ---------- 设置 ---------- */

/**
 * 打开/收起某条连接的行内表单。
 *
 * 传 instance = 编辑它（再点一次同一行则收起）；不传 = 新增。
 * 「收起」这个行为很重要：同一行反复点不该反复重填，也不该把表单堆在别处。
 */
function openForm(instance?: DbInstance): void {
  settingsOpen.value = true
  formError.value = null

  // 点的是正在编辑的那一行 → 收起
  if (instance && formOpen.value && editingId.value === instance.id) {
    cancelForm()
    return
  }

  formOpen.value = true
  if (instance) {
    editingId.value = instance.id
    form.value = {
      name: instance.name,
      kind: instance.kind,
      host: instance.host,
      port: instance.port,
      database: instance.database,
      username: instance.username,
      password: '',
      ssl: instance.ssl
    }
  } else {
    editingId.value = ''
    form.value = {
      name: '',
      kind: 'mysql',
      host: '127.0.0.1',
      port: 3306,
      database: '',
      username: '',
      password: '',
      ssl: false
    }
  }
}

/** 收起表单并清掉错误。 */
function cancelForm(): void {
  formOpen.value = false
  editingId.value = ''
  formError.value = null
}

/** 新增时草稿行右侧显示的连接串，让人边填边看到结果长什么样。 */
const draftUrl = computed(() => {
  const value = form.value
  if (value.kind === 'sqlite') return value.database || '（还没选文件）'
  const host = value.host || '?'
  const port = value.port || '?'
  const database = value.database || '?'
  return `${host}:${port} / ${database}`
})

async function pickSqliteFile(): Promise<void> {
  const res = await window.toolset.dbPickFile()
  if (res.ok && res.data) {
    form.value.database = res.data
    // 文件名当默认连接名，省一次输入
    if (!form.value.name) {
      const name = res.data.split(/[\\/]/).pop() ?? ''
      form.value.name = name.replace(/\.(db|sqlite3?|db3)$/i, '')
    }
  }
}

async function save(): Promise<void> {
  if (formBusy.value) return
  formBusy.value = true
  formError.value = null
  const res = await window.toolset.dbSaveInstance({
    id: editingId.value,
    name: form.value.name,
    kind: form.value.kind,
    host: form.value.host,
    port: form.value.port,
    database: form.value.database,
    username: form.value.username,
    password: form.value.password,
    ssl: form.value.ssl
  })
  formBusy.value = false
  if (!res.ok) {
    formError.value = res.error
    return
  }
  instances.value = res.data
  const saved = res.data.find((item) => item.name === form.value.name.trim())
  if (saved) activeId.value = saved.id
  // 保存成功就收起表单（与「取消」共用同一段收尾，避免两处写法跑偏）
  cancelForm()
  await loadCatalog()
}

async function remove(instance: DbInstance): Promise<void> {
  const res = await window.toolset.dbRemoveInstance(instance.id)
  if (!res.ok) {
    error.value = res.error
    return
  }
  instances.value = res.data
  if (activeId.value === instance.id) {
    activeId.value = res.data[0]?.id ?? ''
    catalog.value = null
    // 换连接后旧结果没意义，把所有标签清空
    resetTabs()
  }
}

/** 换连接时把所有标签清空 —— 旧 SQL 指向的表在新库里可能不存在。 */
function resetTabs(): void {
  for (const item of tabs.value) {
    item.result = null
    item.table = null
    item.columns = []
    item.offset = 0
  }
}

async function test(): Promise<void> {
  if (!activeId.value) return
  notice.value = '正在连接…'
  const res = await window.toolset.dbTest(activeId.value)
  if (!res.ok) {
    notice.value = null
    error.value = res.error
    return
  }
  notice.value = `连上了：${res.data.version}，${res.data.tableCount} 张表`
}

async function selectInstance(id: string): Promise<void> {
  activeId.value = id
  catalog.value = null
  resetTabs()
  await loadCatalog()
}

onMounted(async () => {
  loadHistory()
  await loadInstances()
  if (activeId.value) await loadCatalog()
})

/* ---------- 结果导出 ---------- */

function exportBaseName(): string {
  const title = tab.value.table?.label || tab.value.title || 'query-result'
  const safe = title.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'query-result'
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${safe}-${stamp}`
}

async function copyResult(format: ExportFormat): Promise<void> {
  const result = tab.value.result
  if (!result) return
  error.value = null
  const content = formatResult(result, format)
  const copied = await window.toolset.copyText(content)
  if (!copied.ok) {
    error.value = copied.error
    return
  }
  const label = format === 'csv' ? 'CSV' : format === 'json' ? 'JSON' : 'Markdown'
  const count = result.rows.length > 0 ? result.rows.length : (result.documents?.length ?? 0)
  notice.value = `已复制 ${label}（${count} 条）`
}

async function saveResult(format: 'csv' | 'json'): Promise<void> {
  const result = tab.value.result
  if (!result || exporting.value) return
  error.value = null
  exporting.value = true
  try {
    const content = formatResult(result, format)
    // CSV 带 BOM，Excel 打开中文不乱码
    const saved = await window.toolset.saveTextFile({
      name: `${exportBaseName()}.${format}`,
      content: format === 'csv' ? `\uFEFF${content}` : content,
      filterName: format === 'csv' ? 'CSV 文件' : 'JSON 文件',
      extensions: [format]
    })
    if (!saved.ok) {
      error.value = saved.error
      return
    }
    if (saved.data.saved) notice.value = `已保存到 ${saved.data.path}`
  } finally {
    exporting.value = false
  }
}

/* ---------- 展示辅助 ---------- */

/** 单元格显示：null 用灰字，长文本截断。 */
function showCell(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  const text = String(value)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

function isNull(value: unknown): boolean {
  return value === null || value === undefined
}

/** 列类型配色，和全局语义色对齐。 */
function typeClass(type: string): string {
  return `t-${type}`
}

/**
 * 这一批表是否跨多个 schema。
 *
 * 只有一个时不显示 schema —— MySQL 下所有表的 schema 都等于库名，
 * 每行重复同一个词只是噪音。只有真跨 schema（PostgreSQL 常见）才标出来。
 */
const multiSchema = computed(() => {
  const schemas = new Set((catalog.value?.tables ?? []).map((item) => item.schema))
  return schemas.size > 1
})

const noInstances = computed(() => instances.value.length === 0)
</script>

<template>
  <section class="page db">
    <PageHead
      icon="database"
      title="数据库"
      sub="连 PostgreSQL / MySQL / MariaDB / SQL Server / SQLite / MongoDB，浏览表、跑 SQL。"
    >
      <template #actions>
        <SearchSelect
          v-if="instances.length > 0"
          :model-value="activeId"
          :options="instanceOptions"
          :min-width="150"
          class="db-select"
          @update:model-value="selectInstance"
        />
        <button class="ghost" type="button" :disabled="!activeId || loading" @click="loadCatalog()">
          {{ loading ? '连接中' : '刷新' }}
        </button>
        <button class="ghost" type="button" :disabled="!activeId" @click="test">测试连接</button>
        <button class="ghost" type="button" @click="settingsOpen = !settingsOpen">
          {{ settingsOpen ? '收起设置' : '设置' }}
        </button>
      </template>
    </PageHead>

    <!-- 设置：实例列表，编辑就地展开在该行下方 -->
    <div v-if="settingsOpen" class="db-panel">
      <div class="toolbar">
        <button class="ghost primary" type="button" @click="openForm()">新增连接</button>
        <span v-if="instances.length > 0" class="meta">共 {{ instances.length }} 个</span>
      </div>

      <!--
        方案 5：行内就地编辑。
        每个连接是一行；点「编辑」在**该行下方**展开表单，
        而不是在页面顶部弹一个独立表单 —— 「改的是哪一条」一眼可见。
        新增时没有现成行，所以在列表末尾追加一个草稿行。
      -->
      <div v-if="instances.length > 0 || formOpen" class="db-inst-list">
        <div v-for="item in instances" :key="item.id" class="db-inst-block">
          <div class="db-inst" :class="{ editing: editingId === item.id }">
            <span class="db-inst-name">{{ item.name }}</span>
            <span class="db-inst-meta">{{ KIND_LABELS[item.kind] }}</span>
            <span class="db-inst-url">{{
              item.kind === 'sqlite' ? item.database : `${item.host}:${item.port}/${item.database}`
            }}</span>
            <button class="texty" type="button" :disabled="formBusy" @click="openForm(item)">
              {{ editingId === item.id ? '收起' : '编辑' }}
            </button>
            <button class="texty danger" type="button" :disabled="formBusy" @click="remove(item)">
              删除
            </button>
          </div>

          <!-- 该行正在编辑：表单展开在它下面 -->
          <DbForm
            v-if="editingId === item.id && formOpen"
            :model-value="form"
            editing
            :busy="formBusy"
            :error="formError"
            @update:model-value="(value) => (form = value)"
            @save="save"
            @cancel="cancelForm"
            @pick-file="pickSqliteFile"
          />
        </div>

        <!-- 新增：列表末尾的草稿行 -->
        <div v-if="formOpen && !editingId" class="db-inst-block">
          <div class="db-inst draft">
            <span class="db-inst-name">{{ form.name.trim() || '新连接' }}</span>
            <span class="db-inst-meta">{{ KIND_LABELS[form.kind] }}</span>
            <span class="db-inst-url">{{ draftUrl }}</span>
            <span class="meta">未保存</span>
          </div>
          <DbForm
            :model-value="form"
            :editing="false"
            :busy="formBusy"
            :error="formError"
            @update:model-value="(value) => (form = value)"
            @save="save"
            @cancel="cancelForm"
            @pick-file="pickSqliteFile"
          />
        </div>
      </div>
    </div>

    <p v-if="notice" class="db-notice">{{ notice }}</p>
    <p v-if="error" class="db-error">{{ error }}</p>

    <!-- 没配置时的引导 -->
    <div v-if="noInstances && !settingsOpen" class="db-guide">
      <p>还没有配置数据库连接</p>
      <p class="hint">
        支持 PostgreSQL、MySQL / MariaDB、SQL Server、SQLite、MongoDB。密码加密后只保存在本机。
      </p>
      <button class="ghost primary" type="button" @click="openForm()">新增连接</button>
    </div>

    <!-- 主区：左栏表列表 + 右栏多标签 -->
    <div v-else-if="catalog" class="db-body">
      <aside class="db-col">
        <div class="db-col-head">
          <SearchSelect
            v-if="catalog.databases.length > 1"
            :model-value="catalog.current"
            :options="databaseOptions"
            class="db-dbselect"
            @update:model-value="switchDatabase"
          />
          <b v-else>{{ catalog.current }}</b>
          <span class="meta">{{ catalog.tables.length }}</span>
        </div>

        <!--
          表搜索：表多时（40+）靠滚动找很慢。
          输入即过滤，同时左栏只显示命中项 —— 比弹窗轻，也不打断浏览。
        -->
        <div class="db-search">
          <input v-model="tableKeyword" type="text" placeholder="搜索表名" spellcheck="false" />
          <button
            v-if="tableKeyword"
            class="db-search-clear"
            type="button"
            @click="tableKeyword = ''"
          >
            ×
          </button>
        </div>

        <div class="db-col-body">
          <p v-if="catalog.tables.length === 0" class="db-empty">
            {{ isDocument ? '这个库里没有集合' : '这个库里没有表' }}
          </p>
          <p v-else-if="visibleTables.length === 0" class="db-empty">没有匹配的表</p>
          <button
            v-for="table in visibleTables"
            :key="table.name"
            class="db-row"
            type="button"
            :class="{ on: tab.table?.name === table.name }"
            :title="table.name"
            @click="openTable(table)"
          >
            <span class="db-row-icon" :class="{ view: table.kind === 'view' }">
              {{ isDocument ? '集' : table.kind === 'view' ? '视' : '表' }}
            </span>
            <span class="db-row-name">{{ table.label }}</span>
            <span v-if="multiSchema" class="db-row-schema">{{ table.schema }}</span>
          </button>
        </div>
      </aside>

      <section class="db-main">
        <!-- 标签栏 -->
        <div class="db-tabs">
          <button
            v-for="item in tabs"
            :key="item.id"
            class="db-tab"
            type="button"
            :class="{ on: item.id === activeTabId }"
            :title="item.title"
            @click="activeTabId = item.id"
          >
            <span class="db-tab-title">{{ item.title }}</span>
            <span
              class="db-tab-x"
              role="button"
              tabindex="0"
              :aria-label="`关闭 ${item.title}`"
              @click.stop="closeTab(item.id)"
              @keydown.enter.stop="closeTab(item.id)"
              >×</span
            >
          </button>
          <button class="db-tab-add" type="button" title="新建查询" @click="addTab">+</button>
        </div>

        <div v-if="tab.table && !isDocument && tab.columns.length > 0" class="db-filters">
          <!--
            折叠头：始终显示。条件多时收起成一行摘要，把高度还给结果表格。
            条件数量、组数都在这行里，不用展开也知道筛了什么。
          -->
          <button
            class="db-filters-head"
            type="button"
            :aria-expanded="!filtersCollapsed"
            @click="filtersCollapsed = !filtersCollapsed"
          >
            <svg
              class="db-filters-caret"
              :class="{ collapsed: filtersCollapsed }"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
            <span class="db-filters-title">筛选条件</span>
            <span class="db-filters-summary">{{ filtersSummary }}</span>
            <span class="db-filters-hint">{{ filtersCollapsed ? '展开' : '收起' }}</span>
          </button>

          <div v-show="!filtersCollapsed" class="db-filters-body">
            <div v-if="hasFilters" class="db-filter-list">
              <!--
                条件组：组内 AND、组间 OR。
                组之间那条 "OR" 是真实语义，不是装饰 —— 生成的 SQL 也是 `(...) OR (...)`。
              -->
              <template v-for="(group, groupIndex) in tab.filterGroups" :key="group.id">
                <div v-if="groupIndex > 0" class="db-filter-or">
                  <span class="db-filter-or-line" />
                  <span class="db-filter-or-label">OR</span>
                  <span class="db-filter-or-line" />
                </div>

                <div class="db-filter-group">
                  <div
                    v-for="(filter, filterIndex) in group.filters"
                    :key="filterIndex"
                    class="db-filter"
                  >
                    <span v-if="filterIndex > 0" class="db-filter-and">AND</span>
                    <SearchSelect
                      :model-value="filter.column"
                      :options="columnOptions"
                      :min-width="130"
                      search-placeholder="搜索列名"
                      @update:model-value="(value: string) => (filter.column = value)"
                    />
                    <SearchSelect
                      :model-value="filter.op"
                      :options="OP_OPTIONS"
                      :min-width="88"
                      :searchable="false"
                      @update:model-value="(value: string) => (filter.op = value as DbFilterOp)"
                    />
                    <input
                      v-if="filter.op !== 'notnull' && filter.op !== 'null'"
                      v-model="filter.value"
                      class="db-filter-val"
                      type="text"
                      placeholder="值"
                      @keydown.enter.prevent="applyFilters"
                    />
                    <button
                      class="texty danger"
                      type="button"
                      @click="removeFilter(groupIndex, filterIndex)"
                    >
                      移除
                    </button>
                  </div>
                  <div class="db-filter-group-foot">
                    <button class="texty" type="button" @click="addFilterToGroup(groupIndex)">
                      + 组内条件
                    </button>
                    <button
                      v-if="tab.filterGroups.length > 1"
                      class="texty danger"
                      type="button"
                      @click="removeFilterGroup(groupIndex)"
                    >
                      删掉这组
                    </button>
                  </div>
                </div>
              </template>

              <div class="db-filter-acts">
                <button
                  class="ghost primary"
                  type="button"
                  :disabled="running"
                  @click="applyFilters"
                >
                  应用筛选
                </button>
                <button class="texty" type="button" @click="addFilter('')">+ 添加条件</button>
                <button class="texty" type="button" @click="addFilterGroup">
                  + 添加条件组（OR）
                </button>
                <button v-if="hasFilters" class="texty" type="button" @click="clearFilters">
                  清空条件
                </button>
              </div>
            </div>
            <div v-else class="db-filter-empty">
              <button class="texty" type="button" @click="addFilter('')">+ 添加筛选条件</button>
            </div>
            <div class="db-filter-add">
              <span class="meta">快速按列</span>
              <button
                v-for="col in tab.columns.slice(0, 8)"
                :key="col.name"
                class="db-filter-chip"
                type="button"
                @click="addFilter(col.name)"
              >
                + {{ col.name }}
              </button>
            </div>
          </div>
        </div>
        <!-- 编辑器：语法高亮 + 智能补全 -->
        <SqlEditor
          :model-value="tab.sql"
          :placeholder="
            isDocument
              ? '{ &quot;status&quot;: &quot;active&quot; }   （JSON 查询，Ctrl+Enter 执行）'
              : 'SELECT * FROM ...   （Ctrl+Enter 执行）'
          "
          :tables="tableOptions"
          :columns="tab.columns"
          :document="isDocument"
          @update:model-value="setSql"
          @run="run()"
        />
        <div class="db-actions">
          <button class="ghost primary" type="button" :disabled="running" @click="run()">
            {{ running ? '执行中' : '执行' }}
          </button>
          <button class="texty" type="button" :disabled="!tab.sql.trim()" @click="setSql('')">
            清空
          </button>
          <button
            class="texty db-history-toggle"
            :class="{ on: historyOpen }"
            type="button"
            :title="'查看执行过的 SQL，可搜索、收藏、一键填入'"
            @click="toggleHistoryOpen"
          >
            SQL 历史（{{ history.length }}）
          </button>
          <span v-if="tab.table" class="meta">
            正在看 <b>{{ tab.table.label }}</b> · 偏移 {{ tab.offset }}
          </span>
          <!--
            编辑器里保留 `?` 占位符是刻意的：这份 SQL 会被原样送去参数化执行，
            把值拼进来就变成字符串拼接了。值在下面的「执行的 SQL」里能看到。
          -->
          <span v-if="tab.result" class="meta db-actions-right">
            {{ tab.result.rowCount }} 行 · {{ tab.result.durationMs }}ms
          </span>
        </div>

        <!-- 列筛选：只在看某张表时给，手写 SQL 时不叠筛选 -->

        <!-- 结果 -->
        <div class="db-result">
          <div v-if="tab.result && canExport" class="db-export">
            <span class="db-export-label">导出当前结果</span>
            <button
              v-if="canExportRows"
              class="db-export-btn"
              type="button"
              @click="copyResult('csv')"
            >
              复制 CSV
            </button>
            <button class="db-export-btn" type="button" @click="copyResult('json')">
              复制 JSON
            </button>
            <button
              v-if="canExportRows"
              class="db-export-btn"
              type="button"
              @click="copyResult('markdown')"
            >
              复制 Markdown
            </button>
            <span class="db-export-grow" />
            <button
              v-if="canExportRows"
              class="db-export-btn"
              type="button"
              :disabled="exporting"
              @click="saveResult('csv')"
            >
              保存 CSV
            </button>
            <button
              class="db-export-btn"
              type="button"
              :disabled="exporting"
              @click="saveResult('json')"
            >
              保存 JSON
            </button>
          </div>

          <p v-if="!tab.result" class="db-empty">
            {{
              isDocument
                ? '点左边的集合，然后在上面的框里写 JSON 查询'
                : '点左边的表，或在上面的框里写 SQL'
            }}
          </p>

          <!-- 文档库：可折叠的 JSON 树 -->
          <div v-else-if="tab.result.documents && tab.result.documents.length > 0" class="db-docs">
            <details
              v-for="(doc, index) in tab.result.documents"
              :key="index"
              class="db-doc"
              :open="index === 0"
            >
              <summary class="db-doc-head">文档 {{ tab.offset + index + 1 }}</summary>
              <pre class="db-doc-json">{{ doc }}</pre>
            </details>
          </div>

          <div v-else-if="tab.result.rows.length === 0" class="db-empty">没有返回行</div>
          <div v-else class="db-grid-wrap">
            <table class="db-grid">
              <thead>
                <tr>
                  <th v-for="col in tab.result.columns" :key="col.name">
                    <span class="db-col-name">{{ col.name }}</span>
                    <span
                      v-if="col.type && col.type !== 'other'"
                      class="db-col-type"
                      :class="typeClass(col.type)"
                      >{{ col.type }}</span
                    >
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in tab.result.rows" :key="index">
                  <td
                    v-for="(cell, cellIndex) in row"
                    :key="cellIndex"
                    :class="{ null: isNull(cell) }"
                    :title="String(cell ?? '')"
                  >
                    {{ showCell(cell) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 翻页：只在看表 / 集合时给，手写 SQL 时由用户自己控制 -->
          <div
            v-if="
              tab.table &&
              tab.result &&
              (tab.result.rows.length > 0 || tab.result.documents?.length)
            "
            class="db-pager"
          >
            <button
              class="texty"
              type="button"
              :disabled="tab.offset === 0 || running"
              @click="prevPage"
            >
              上一页
            </button>
            <span class="meta">偏移 {{ tab.offset }} · 每页 {{ limit }}</span>
            <button class="ghost" type="button" :disabled="running" @click="nextPage">
              下一页
            </button>
          </div>
        </div>

        <!-- 实际执行的语句：始终显示，可视化不是黑盒 -->
        <div v-if="tab.result" class="db-sqlbar">
          <span class="db-sqlbar-label">{{ isDocument ? '查询条件' : '执行的 SQL' }}</span>
          <!--
            显示内联值之后的完整语句 —— 光给 `LIKE ?` 会让人以为参数没传进去。
            值来自结果里的 params，仅用于展示；执行始终走参数化绑定。
          -->
          <code class="db-sqlbar-text">{{ executedSqlText }}</code>
        </div>
      </section>
    </div>

    <p v-else-if="loading" class="db-empty">正在连接…</p>
    <p v-else class="db-empty">先在上面选一个连接</p>

    <!-- SQL 历史抽屉：搜索、收藏、回填 -->
    <aside v-if="historyOpen && catalog" class="db-history" aria-label="SQL 历史">
      <div class="db-history-head">
        <b>SQL 历史</b>
        <span class="meta">{{ history.length }} 条</span>
        <span class="grow" />
        <button class="texty" type="button" @click="toggleHistoryOpen">关闭</button>
      </div>
      <div class="db-history-tools">
        <input
          v-model="historyQuery"
          type="search"
          placeholder="搜索 SQL、连接名或库名"
          spellcheck="false"
        />
        <div class="db-history-scope" role="group" aria-label="历史范围">
          <button
            v-for="option in SCOPE_OPTIONS"
            :key="option.id"
            type="button"
            :class="{ on: historyScope === option.id }"
            :aria-pressed="historyScope === option.id"
            @click="historyScope = option.id"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
      <div class="db-history-list">
        <p v-if="visibleHistory.length === 0" class="empty">
          {{
            historyScope === 'favorite'
              ? '还没有收藏的 SQL'
              : historyQuery.trim()
                ? '没有匹配的记录'
                : historyScope === 'current'
                  ? '当前连接还没有执行记录'
                  : '还没有历史，手动执行过的 SQL 会记在这里'
          }}
        </p>
        <div
          v-for="item in visibleHistory"
          :key="item.id"
          class="db-history-item"
          :class="{ fav: item.favorite }"
        >
          <div class="db-history-meta">
            <span
              class="db-history-dot"
              :class="{ bad: !item.ok }"
              :title="item.ok ? '执行成功' : '执行失败'"
            />
            <span class="db-history-when">{{ formatHistoryTime(item.at) }}</span>
            <span class="meta">{{ item.durationMs }} ms</span>
            <span v-if="item.rowCount !== null" class="meta">{{ item.rowCount }} 行</span>
            <span
              class="meta db-history-conn"
              :title="item.instanceName + (item.database ? ' / ' + item.database : '')"
            >
              {{ item.instanceName }}{{ item.database ? ' / ' + item.database : '' }}
            </span>
            <span class="grow" />
            <button
              class="db-history-star"
              :class="{ on: item.favorite }"
              type="button"
              :title="item.favorite ? '取消收藏' : '收藏'"
              :aria-pressed="item.favorite"
              @click="toggleHistoryFavorite(item.id)"
            >
              {{ item.favorite ? '★' : '☆' }}
            </button>
          </div>
          <button class="db-history-sql" type="button" :title="item.sql" @click="useHistory(item)">
            {{ item.sql }}
          </button>
          <div class="db-history-acts">
            <button class="texty" type="button" @click="useHistory(item)">填入编辑器</button>
            <button class="texty" type="button" @click="copyHistorySql(item)">复制</button>
            <button class="texty danger" type="button" @click="deleteHistory(item.id)">删除</button>
          </div>
        </div>
      </div>
      <div class="db-history-foot">
        <button
          class="texty danger"
          type="button"
          :disabled="!historyHasNonFavorite"
          @click="clearHistory"
        >
          {{ historyClearPending ? '再点一次确认清空' : '清空非收藏' }}
        </button>
        <span class="grow" />
        <span class="meta">收藏会保留</span>
      </div>
    </aside>

    <!-- 危险语句确认 -->
    <div v-if="pendingDanger" class="db-confirm">
      <p class="db-confirm-title">{{ pendingDanger.message }}</p>
      <code class="db-confirm-sql">{{ pendingDanger.sql }}</code>
      <div class="toolbar">
        <button class="ghost danger" type="button" @click="confirmDanger">仍然执行</button>
        <button class="texty" type="button" @click="pendingDanger = null">取消</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* ============================================================
   数据库
   ------------------------------------------------------------
   视觉基准与全局一致：字号只用 token、行高走 --lh-tight、
   行内边距用 --row-pad-y、控件高 --ctl-h。
   左栏骨架照 DiskPage 的 col-head / col-body。
   ============================================================ */
.db {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--gap-row);
  min-height: 0;
  height: 100%;
}

/* ---------- SQL 历史抽屉 ---------- */
.db-history-toggle.on {
  color: var(--accent);
}

.db-history {
  position: absolute;
  top: 42px;
  right: 0;
  bottom: 0;
  z-index: 12;
  display: flex;
  flex-direction: column;
  width: min(340px, 52vw);
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--bg-2);
  box-shadow: var(--sh-2);
}

.db-history-head {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line-1);
}

.db-history-head b {
  color: var(--ink);
  font-size: var(--fs-title);
}

.db-history-head .meta {
  color: var(--faint);
  font-size: var(--fs-caption);
}

.db-history .grow {
  flex: 1;
}

.db-history-tools {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-1);
}

.db-history-tools input {
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--line-2);
  border-radius: 5px;
  background: var(--bg-1);
  color: var(--ink);
  font-size: var(--fs-meta);
  outline: none;
}

.db-history-tools input:focus {
  border-color: var(--accent);
}

.db-history-scope {
  display: flex;
  gap: 4px;
}

.db-history-scope button {
  flex: 1;
  height: 24px;
  border: 1px solid var(--line-1);
  border-radius: 5px;
  background: var(--bg-1);
  color: var(--muted);
  font-size: var(--fs-caption);
}

.db-history-scope button:hover {
  color: var(--ink);
}

.db-history-scope button.on {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent);
}

.db-history-list {
  flex: 1;
  min-height: 0;
  padding: 4px 0;
  overflow-y: auto;
}

.db-history-list .empty {
  padding: 20px 12px;
}

.db-history-item {
  padding: 8px 10px;
  border-bottom: 1px solid var(--line-1);
}

.db-history-item.fav {
  background: color-mix(in srgb, var(--warn-soft) 45%, transparent);
}

.db-history-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--faint);
  font-size: var(--fs-caption);
  line-height: 16px;
}

.db-history-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ok);
}

.db-history-dot.bad {
  background: var(--danger);
}

.db-history-when {
  flex: none;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.db-history-conn {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-history-star {
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--faint);
  font-size: 14px;
  line-height: 1;
}

.db-history-star:hover,
.db-history-star.on {
  color: var(--warn);
}

.db-history-sql {
  display: block;
  width: 100%;
  max-height: 4.8em;
  margin: 5px 0 4px;
  padding: 5px 7px;
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: 5px;
  background: var(--bg-1);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: 17px;
  text-align: left;
  white-space: pre-wrap;
  word-break: break-word;
  transition:
    border-color 0.1s,
    background 0.1s;
}

.db-history-sql:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
}

.db-history-acts {
  display: flex;
  gap: 10px;
}

.db-history-acts .texty {
  font-size: var(--fs-caption);
}

.db-history-foot {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-top: 1px solid var(--line-1);
}

.db-history-foot .meta {
  color: var(--faint);
  font-size: var(--fs-caption);
}

:global(.content:has(> .db)) {
  overflow: hidden;
}

/* 连接下拉：宽度由组件自己的 min-width 控制，这里只限制上限避免过长 */
.db-select {
  max-width: 220px;
}

/* ---------- 设置面板 ---------- */
.db-panel {
  flex: none;
  padding: 2px 0 10px;
  border-bottom: 1px solid var(--line);
}

/* 表单样式在 DbForm.vue 里，这里不再定义 */

.db-error {
  margin: 8px 0;
  color: var(--danger);
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  white-space: pre-wrap;
}

.db-notice {
  flex: none;
  margin: 0;
  padding: 9px 13px;
  border: 1px solid rgba(0, 95, 184, 0.2);
  border-radius: var(--radius-card);
  background: var(--ok-soft);
  color: var(--ok-ink);
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
}

/* 实例列表：每行可展开编辑 */
.db-inst-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
  overflow: hidden;
}

/* 一条连接：行 + 它下面可能展开的表单 */
.db-inst-block {
  display: flex;
  flex-direction: column;
}

.db-inst-block + .db-inst-block {
  border-top: 1px solid rgba(0, 0, 0, 0.04);
}

.db-inst {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: var(--row-pad-y) 12px;
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  transition: background 0.12s;
}

.db-inst:hover {
  background: rgba(0, 0, 0, 0.025);
}

/* 正在编辑的那一行：左侧青色竖条，和展开的表单连成一块 */
.db-inst.editing {
  background: rgba(0, 95, 184, 0.07);
  box-shadow: inset 2px 0 0 var(--ok);
}

/* 新增时的草稿行：虚线感 + 压暗，表示还没落盘 */
.db-inst.draft {
  background: rgba(0, 0, 0, 0.015);
}

.db-inst.draft .db-inst-name {
  color: var(--muted);
  font-style: italic;
}

.db-inst-name {
  flex: none;
  color: var(--ink);
  font-weight: 700;
}

.db-inst-meta {
  flex: none;
  color: var(--accent);
  font-size: var(--fs-caption);
}

.db-inst-url {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---------- 引导与空状态 ---------- */
.db-guide {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--dim);
  font-size: var(--fs-meta);
  text-align: center;
}

.db-guide .hint {
  max-width: 460px;
  margin: 0 0 6px;
}

.db-empty {
  padding: 20px 0;
  color: var(--dim);
  font-size: var(--fs-meta);
  text-align: center;
}

/* ---------- 主区：左栏 + 右栏 ---------- */
.db-body {
  display: grid;
  /* 左栏按比例给：主内容区宽度随窗口变，写死宽度会把右栏挤扁 */
  grid-template-columns: clamp(200px, 24%, 260px) minmax(0, 1fr);
  gap: var(--gap-row);
  flex: 1;
  min-height: 0;
}

/* ---------- 左栏（骨架照 DiskPage） ---------- */
.db-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.db-col-head {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
  padding: 10px 13px;
  border-bottom: 1px solid var(--line);
}

.db-col-head b {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-title);
  font-weight: 700;
  line-height: var(--lh-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-col-head .meta {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.db-dbselect {
  flex: 1;
  min-width: 0;
}

/* 表搜索：贴在 col-head 下面，和列表同宽 */
.db-search {
  position: relative;
  flex: none;
  padding: 6px 8px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.04);
}

.db-search input {
  width: 100%;
  height: var(--ctl-h);
  padding: 0 var(--ctl-pad-x-sm);
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg-1);
  color: var(--ink);
  font-size: var(--fs-meta);
  outline: none;
}

.db-search input:focus {
  border-color: var(--ctl-focus-line);
  box-shadow: var(--ctl-focus-ring);
}

.db-search-clear {
  position: absolute;
  top: 50%;
  right: 14px;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  color: var(--faint);
  font-size: var(--fs-meta);
  line-height: 1;
  transform: translateY(-50%);
}

.db-search-clear:hover {
  background: rgba(0, 0, 0, 0.06);
  color: var(--ink);
}

.db-col-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 10px;
  /*
   * 滚动条再收细一档。
   *
   * 全局是 8px（可见 4px），但左栏只有 220px 宽，8px 占掉 3.6% 显得抢眼。
   * 这里覆盖成 6px（可见 2px），视觉上退到边缘。
   */
  scrollbar-width: thin;
}

.db-col-body::-webkit-scrollbar {
  width: 6px;
}

/* 表行：与全局 .row 同尺寸 */
.db-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: var(--row-pad-y) 8px;
  border-radius: var(--radius-ctl);
  color: var(--muted);
  font-size: var(--fs-body);
  line-height: var(--lh-tight);
  text-align: left;
  transition: background 0.12s;
}

.db-row:hover {
  background: rgba(0, 0, 0, 0.035);
}

.db-row.on {
  background: linear-gradient(100deg, rgba(0, 95, 184, 0.14), rgba(0, 0, 0, 0.015));
  box-shadow: inset 2px 0 0 var(--ok);
  color: var(--ink);
}

.db-row-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  background: rgba(0, 95, 184, 0.16);
  color: var(--accent);
  font-size: var(--fs-caption);
  font-weight: 700;
}

.db-row-icon.view {
  background: rgba(0, 95, 184, 0.18);
  color: var(--accent);
}

.db-row-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-row.on .db-row-name {
  color: var(--ink);
}

.db-row-schema {
  flex: none;
  color: var(--dim);
  font-size: var(--fs-caption);
}

/* ---------- 右栏 ---------- */
.db-main {
  display: flex;
  flex-direction: column;
  gap: var(--gap-row);
  min-height: 0;
  /*
   * 极端情况的兜底：筛选区 + 编辑器 + 结果区的 min-height 加起来仍可能超过
   * 容器高度（窗口拉得很矮）。这时让整个右栏能滚，而不是把内容裁掉看不见。
   * 正常情况下不会出现滚动条。
   */
  overflow-y: auto;
}

/* 标签栏 */
.db-tabs {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: none;
}

.db-tabs::-webkit-scrollbar {
  height: 0;
}

.db-tab {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  height: var(--ctl-h);
  max-width: 200px;
  padding: 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: rgba(0, 0, 0, 0.025);
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: var(--lh-tight);
  white-space: nowrap;
}

.db-tab:hover {
  border-color: var(--line-strong);
  color: var(--ink);
}

.db-tab.on {
  border-color: rgba(0, 95, 184, 0.44);
  background: rgba(0, 95, 184, 0.13);
  color: var(--accent);
}

.db-tab-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.db-tab-x {
  flex: none;
  color: var(--dim);
  font-size: var(--fs-meta);
  cursor: pointer;
}

.db-tab-x:hover {
  color: var(--danger);
}

.db-tab.on .db-tab-x {
  color: var(--accent);
}

.db-tab-add {
  flex: none;
  display: grid;
  place-items: center;
  width: var(--ctl-h);
  height: var(--ctl-h);
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-ctl);
  color: var(--dim);
  font-size: var(--fs-meta);
}

.db-tab-add:hover {
  border-color: rgba(0, 95, 184, 0.4);
  color: var(--accent);
}

/* 编辑器样式在 SqlEditor.vue 里，这里不再定义 */

.db-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
}

.db-actions .meta {
  color: var(--faint);
  font-size: var(--fs-caption);
}

.db-actions .meta b {
  color: var(--ink);
}

.db-actions-right {
  margin-left: auto;
}

/* 结果区 */
.db-export {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
}

.db-export-label {
  margin-right: 2px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.db-export-grow {
  flex: 1;
}

.db-export-btn {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--ctl-line);
  border-radius: 4px;
  background: var(--bg-2);
  color: var(--ink);
  font-size: var(--fs-meta);
  line-height: 1;
  white-space: nowrap;
  transition:
    background 0.1s,
    border-color 0.1s;
}

.db-export-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.db-export-btn:disabled {
  opacity: 0.6;
}

.db-result {
  flex: 1;
  min-height: 0;
  /*
   * 兜底：给一个最小高度。
   *
   * 正常情况 flex: 1 会吃掉剩余空间；但如果上面的筛选区 + 编辑器加起来
   * 已经超过容器高度（窗口很小、或条件极多），没有这条就会被压成 0 ——
   * 用户看到的是「表格消失了」。有它至少能看到表头和几行。
   */
  min-height: 120px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.db-grid-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.db-grid {
  width: 100%;
  border-collapse: collapse;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
}

.db-grid th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line);
  background: var(--bg-2);
  text-align: left;
  white-space: nowrap;
  line-height: var(--lh-tight);
}

.db-col-name {
  color: var(--ink);
  font-weight: 700;
}

.db-col-type {
  margin-left: 6px;
  font-size: var(--fs-caption);
  opacity: 0.7;
}

.db-col-type.t-number {
  color: var(--ok);
}

.db-col-type.t-text {
  color: var(--accent);
}

.db-col-type.t-time {
  color: var(--warn);
}

.db-col-type.t-boolean {
  color: var(--accent);
}

.db-col-type.t-json {
  color: var(--danger);
}

.db-col-type.t-binary {
  color: var(--dim);
}

.db-grid td {
  max-width: 320px;
  overflow: hidden;
  padding: 5px 10px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.035);
  color: var(--muted);
  line-height: var(--lh-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-grid td.null {
  color: var(--faint);
  font-style: italic;
}

.db-grid tr:hover td {
  background: rgba(0, 0, 0, 0.02);
}

.db-pager {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  padding: 7px 12px;
  border-top: 1px solid var(--line);
}

.db-pager .meta {
  margin: 0 auto;
  color: var(--faint);
  font-size: var(--fs-caption);
}

/* ---------- 列筛选 ---------- */
.db-filters {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 7px;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: rgba(0, 0, 0, 0.015);
}

/*
 * 折叠头。
 *
 * 整行都是点击区（button），不用瞄准一个小三角。右侧「展开 / 收起」是提示，
 * 让人知道这行能点。
 */
.db-filters-head {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 0;
  border: none;
  background: none;
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  text-align: left;
}

.db-filters-head:hover {
  color: var(--ink);
}

.db-filters-caret {
  flex: none;
  width: 13px;
  height: 13px;
  color: var(--faint);
  transition: transform 0.15s;
}

/* 收起时箭头指右，展开时指下 */
.db-filters-caret.collapsed {
  transform: rotate(-90deg);
}

.db-filters-title {
  flex: none;
  color: var(--ink);
  font-weight: 700;
}

.db-filters-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--accent);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.db-filters-hint {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

/*
 * 展开后的内容区。
 *
 * 加 max-height + 内部滚动作为兜底：即使折叠功能被忽略、条件多到几十行，
 * 也不会把结果表格挤成 0 —— 表格才是主体，条件区最多占到这里为止。
 *
 * 用 vh 而不是固定 px：窗口小的时候上限跟着变小，给表格留活路。
 * 32vh 在 760px 高的窗口里约 243px，能放下 5 行条件。
 */
.db-filters-body {
  display: flex;
  flex-direction: column;
  gap: 7px;
  max-height: 32vh;
  overflow-y: auto;
}

.db-filter-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/*
 * 条件组。
 *
 * 左边一条竖线把「组内条件」框在一起，和组间那条 OR 分隔线在视觉上区分开 ——
 * 一眼能看出哪些是 AND、哪些是 OR。
 */
.db-filter-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-left: 9px;
  border-left: 2px solid rgba(0, 95, 184, 0.28);
}

.db-filter-group-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-left: 1px;
}

/* 组间的 OR 分隔：两侧细线 + 中间标签 */
.db-filter-or {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 1px 0;
}

.db-filter-or-line {
  flex: 1;
  height: 1px;
  background: linear-gradient(
    90deg,
    rgba(196, 43, 28, 0.05),
    rgba(196, 43, 28, 0.32),
    rgba(196, 43, 28, 0.05)
  );
}

.db-filter-or-label {
  flex: none;
  color: var(--danger);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.12em;
}

/* 组内第二行起的 AND 标记 */
.db-filter-and {
  flex: none;
  width: 34px;
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-align: right;
}

.db-filter {
  display: flex;
  align-items: center;
  gap: 6px;
}

.db-filter-val {
  flex: 1;
  min-width: 80px;
}

.db-filter-acts {
  display: flex;
  align-items: center;
  gap: 6px;
}

.db-filter-empty {
  display: flex;
  justify-content: center;
}

.db-filter-add {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.db-filter-add .meta {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.db-filter-chip {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-pill);
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  white-space: nowrap;
}

.db-filter-chip:hover {
  border-color: rgba(0, 95, 184, 0.4);
  color: var(--accent);
}

/* ---------- 文档树（MongoDB） ---------- */
.db-docs {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
}

.db-doc {
  margin-bottom: 6px;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: var(--bg-1);
}

.db-doc-head {
  padding: 6px 10px;
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  cursor: pointer;
}

.db-doc-head:hover {
  color: var(--accent);
}

.db-doc-json {
  margin: 0;
  padding: 0 10px 9px;
  overflow-x: auto;
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: var(--lh-tight);
  white-space: pre;
}

/* 底部 SQL 条 */
.db-sqlbar {
  display: flex;
  flex: none;
  align-items: baseline;
  gap: 9px;
  padding: 7px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: var(--bg-1);
}

.db-sqlbar-label {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.db-sqlbar-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--accent);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---------- 危险确认 ---------- */
.db-confirm {
  position: absolute;
  right: 32px;
  bottom: 24px;
  z-index: 20;
  width: min(520px, calc(100% - 64px));
  padding: 13px 15px;
  border: 1px solid #f0c4c1;
  border-radius: var(--radius-card);
  background: var(--danger-soft);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
}

.db-confirm-title {
  margin: 0 0 8px;
  color: var(--danger);
  font-size: var(--fs-body);
  font-weight: 700;
  line-height: var(--lh-tight);
}

.db-confirm-sql {
  display: block;
  max-height: 96px;
  margin-bottom: 10px;
  overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: 7px;
  background: var(--bg-2);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: var(--lh-tight);
  white-space: pre-wrap;
}
</style>
