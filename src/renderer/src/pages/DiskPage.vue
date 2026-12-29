<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  DiskDeleteResult,
  DiskListing,
  DiskNode,
  DiskVolumeInfo,
  FileHolder,
  MigrateLogEntry,
  MigratePlan,
  Suggestion
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 磁盘浏览、删除与迁移。
 *
 * 交互分三块：选盘 -> 逐层展开目录 -> 勾选后删除或迁移。
 * 迁移必须先出计划（用哪种策略、目标在哪、有什么阻塞），确认后才执行。
 */

const volumes = ref<DiskVolumeInfo[]>([])
/** 正在重新探测盘符（插拔 U 盘后手动刷新用）。 */
const volumesRefreshing = ref(false)
const listing = ref<DiskListing | null>(null)
const crumbs = ref<{ label: string; path: string }[]>([])

const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

/* ---- 推荐清理 ---- */
const suggestions = ref<Suggestion[]>([])
const suggesting = ref(false)
const suggestProgress = ref<{ done: number; total: number } | null>(null)
const suggestSelected = ref<Set<string>>(new Set())
/** 推荐项里正在删的 id -> 进度。与目录行的 rowDeleting 相互独立。 */
const suggestDeleting = ref<Map<string, { done: number; total: number }>>(new Map())
const suggestScanned = ref(false)

let stopSuggestProgress: (() => void) | undefined
let stopSuggestFound: (() => void) | undefined

const selected = ref<Set<string>>(new Set())
const showHidden = ref(false)

const deleteResults = ref<DiskDeleteResult[]>([])
const killingPid = ref<number | null>(null)

/**
 * 正在删除的路径 -> 该行自己的进度。逐行独立：
 * 一行在删（转圈、该行不可再操作）不影响其他行，也不影响切目录、刷新等操作。
 */
const rowDeleting = ref<Map<string, { done: number; total: number }>>(new Map())

/** 待确认的删除项。删除不可撤销，动手前先摆出来给人看。 */
const pendingDelete = ref<DiskNode[] | null>(null)

const busy = ref<'plan' | 'migrate' | null>(null)
const progress = ref<{ done: number; total: number } | null>(null)
const plan = ref<MigratePlan | null>(null)
const pendingSource = ref<string | null>(null)
const logs = ref<MigrateLogEntry[]>([])
/** 当前在浏览哪个盘的根：用来高亮盘符卡片，也避免同一盘重复点击触发重扫。 */
const activeVolume = ref<string | null>(null)
/** 体积全部统计完之后是否还需要按体积重排（避免边算边跳）。 */
const sortPending = ref(false)
/** 当前正在统计的节点路径集合（并发，可能同时有多个）。 */
const measuringPaths = ref<Set<string>>(new Set())

/** 正在算的项名，界面上并排显示，避免只看到一个名字误导。 */
const measuringNames = computed(() => {
  const names: string[] = []
  for (const path of measuringPaths.value) {
    const node = nodes.value.find((item) => item.path === path)
    if (node) names.push(node.name)
  }
  return names
})

let stop: (() => void) | undefined
let stopNodeSize: (() => void) | undefined
let stopMeasureStart: (() => void) | undefined

const nodes = computed(() => listing.value?.nodes ?? [])
const selectedNodes = computed(() => nodes.value.filter((item) => selected.value.has(item.path)))
const selectedSize = computed(() => selectedNodes.value.reduce((sum, n) => sum + (n.size ?? 0), 0))

/** 已统计出体积的项数。目录体积是后台逐个填的，界面靠它显示进度。 */
const sizedCount = computed(() => nodes.value.filter((node) => node.size !== null).length)

/**
 * 还在等体积的项数。
 *
 * 只算「应该被统计」的项：受保护目录（Windows、Program Files）不排队统计，
 * 它们的 size 永远是 null，如果算进来进度条就永远满不了、行也一直转圈。
 */
const pendingCount = computed(
  () =>
    nodes.value.filter(
      (node) => node.size === null && node.kind === 'dir' && node.state === 'normal'
    ).length
)
const measuring = computed(() => pendingCount.value > 0)

/** 这一层里有多少项的体积是命中缓存拿到的（没真正扫盘）。 */
const cachedCount = computed(() => nodes.value.filter((node) => node.fromCache).length)

/** 可迁移的：受保护和已是链接的不行；同卷的也迁不了（不腾空间）。 */
const migratableSelected = computed(() =>
  selectedNodes.value.filter((item) => item.state === 'normal')
)

/* ---- 推荐清理的计算与操作 ---- */

/** 可回收总量。 */
const suggestTotal = computed(() => suggestions.value.reduce((sum, item) => sum + item.size, 0))

/** 已勾选的推荐项。 */
const suggestSelectedItems = computed(() =>
  suggestions.value.filter((item) => suggestSelected.value.has(item.id) && item.deletable)
)

const suggestSelectedSize = computed(() =>
  suggestSelectedItems.value.reduce((sum, item) => sum + item.size, 0)
)

const suggestBusy = computed(() => suggestDeleting.value.size > 0)

function toggleSuggest(id: string): void {
  const next = new Set(suggestSelected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  suggestSelected.value = next
}

function isSuggestSelected(id: string): boolean {
  return suggestSelected.value.has(id)
}

/** 扫一遍推荐清单。可重复调用（重新检查）。 */
async function scanSuggestions(): Promise<void> {
  if (suggesting.value) return
  suggesting.value = true
  error.value = null
  suggestions.value = []
  suggestSelected.value = new Set()
  suggestProgress.value = { done: 0, total: 0 }
  const result = await window.toolset.diskSuggestions()
  suggesting.value = false
  suggestProgress.value = null
  if (result.ok) {
    // 最终结果覆盖流式收到的，顺便按体积排好序。
    suggestions.value = result.data.items
    suggestScanned.value = true
  } else {
    error.value = result.error
  }
}

/**
 * 删除勾选的推荐项。逐项独立执行：
 * 一项在删不影响其他项，也不影响上下的目录浏览。
 */
async function deleteSuggestions(): Promise<void> {
  const items = suggestSelectedItems.value
  if (items.length === 0 || suggestBusy.value) return
  error.value = null
  notice.value = null
  // 删之前记一份可用空间，删完对比同盘符，提示里就能看到具体涨了多少。
  // 先重读一次，否则基线可能是上次进页面时的旧值，算出来的差值就不准。
  await loadVolumes()
  const before = volumes.value

  const next = new Map(suggestDeleting.value)
  for (const item of items) next.set(item.id, { done: 0, total: item.paths.length })
  suggestDeleting.value = next

  let freed = 0
  let failed = 0

  for (const item of items) {
    let itemFreed = 0
    for (let i = 0; i < item.paths.length; i++) {
      const result = await window.toolset.diskRemoveOne(item.paths[i]!)
      const map = new Map(suggestDeleting.value)
      map.set(item.id, { done: i + 1, total: item.paths.length })
      suggestDeleting.value = map
      if (result.ok) itemFreed += result.data.freed
      else failed += 1
    }
    freed += itemFreed
    const remain = new Map(suggestDeleting.value)
    remain.delete(item.id)
    suggestDeleting.value = remain
  }

  // 立刻重读可用空间，提示里才能带上删除后的真实数字。
  await loadVolumes()
  const delta = freeDelta(before)

  notice.value =
    failed === 0
      ? `已清理 ${items.length} 项，释放 ${human(freed)}${delta}`
      : freed > 0
        ? `释放 ${human(freed)}${delta}；有 ${failed} 个位置没删干净`
        : `有 ${failed} 个位置没删干净${delta}`

  // 删完重扫，体积归零的项会自动消失。
  await scanSuggestions()
}

const pendingDeleteSize = computed(() =>
  (pendingDelete.value ?? []).reduce((sum, item) => sum + (item.size ?? 0), 0)
)
const pendingDeleteFiles = computed(() =>
  (pendingDelete.value ?? []).reduce((sum, item) => sum + (item.files ?? 0), 0)
)

/** 体积还没算出来的项显示这个，而不是留空让人以为「没内容」。 */
function human(bytes: number | null): string {
  if (bytes === null) return '统计中'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function percent(free: number, total: number): number {
  if (total <= 0) return 0
  return Math.round((free / total) * 100)
}

function stateLabel(node: DiskNode): string {
  switch (node.state) {
    case 'protected':
      return '受保护'
    case 'link':
      return '链接'
    case 'sameVolume':
      return '同卷'
    default:
      return ''
  }
}

/**
 * 读盘符与可用空间。
 *
 * `refresh` 只在手动点刷新时才传：重新探测盘符要逐个 existsSync，
 * 断开的网络盘上会卡几秒，所以盘符表在主进程里缓存。
 * 剩余空间不论是否 refresh 都是实时的（主进程每次都 statfs）。
 */
async function loadVolumes(refresh = false): Promise<void> {
  const result = await window.toolset.diskVolumes(refresh)
  if (result.ok) volumes.value = result.data
  else error.value = result.error
}

/** 手动刷新：插拔 U 盘后点一下，重新探测有哪些盘。 */
async function refreshVolumes(): Promise<void> {
  if (volumesRefreshing.value) return
  volumesRefreshing.value = true
  await loadVolumes(true)
  volumesRefreshing.value = false
}

/**
 * 删除前后的可用空间对比，用于写进完成提示。
 *
 * 只列真正变了的盘：推荐清理可能同时动 C 和 D，
 * 把没变的盘也写进来只会让提示变长。
 *
 * 按格式化后的文字比，不按字节比：后台有几 KB 抖动时
 * 「26.07 GB → 26.07 GB」这种没意义的变化不应该出现在提示里。
 */
function freeDelta(before: DiskVolumeInfo[]): string {
  const parts: string[] = []
  for (const now of volumes.value) {
    const old = before.find((item) => item.letter === now.letter)
    if (!old) continue
    const from = human(old.freeBytes)
    const to = human(now.freeBytes)
    if (from === to) continue
    parts.push(`${now.letter} 剩余 ${from} → ${to}`)
  }
  return parts.length > 0 ? `（${parts.join('、')}）` : ''
}

/**
 * 列目录。用递增 token 丢弃过期结果：
 * 大目录扫描要几秒，先点大目录再点小目录时，先发的请求可能后返回，
 * 会把面包屑和列表搞成错位状态。
 */
let dirToken = 0

async function openDir(path: string, label: string, pushCrumb = true): Promise<void> {
  const token = ++dirToken
  loading.value = true
  error.value = null
  // 立刻清空上一条列表：否则停在旧目录的界面上，看起来像点了没反应。
  listing.value = null
  activeVolume.value = null
  const result = await window.toolset.diskList(path, showHidden.value)
  if (token !== dirToken) return
  loading.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  listing.value = result.data
  activeVolume.value = result.data.volume
  selected.value = new Set()
  sortPending.value = true
  if (pushCrumb) {
    crumbs.value = [...crumbs.value, { label, path }]
  }
}

async function openVolume(volume: DiskVolumeInfo): Promise<void> {
  crumbs.value = []
  // 每次选盘都重读一次剩余空间：上次进来之后删的东西、装的软件都要反映出来。
  void loadVolumes()
  await openDir(`${volume.letter}\\`, volume.letter)
}

async function pickDir(): Promise<void> {
  const picked = await window.toolset.diskPickDir()
  if (!picked.ok) {
    error.value = picked.error
    return
  }
  if (!picked.data) return
  crumbs.value = []
  await openDir(picked.data, picked.data)
}

async function jumpCrumb(index: number): Promise<void> {
  const target = crumbs.value[index]
  if (!target) return
  crumbs.value = crumbs.value.slice(0, index + 1)
  await openDir(target.path, target.label, false)
}

async function goUp(): Promise<void> {
  if (crumbs.value.length <= 1) return
  await jumpCrumb(crumbs.value.length - 2)
}

function toggle(path: string): void {
  const next = new Set(selected.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  selected.value = next
}

function isSelected(path: string): boolean {
  return selected.value.has(path)
}

/** 结束占用文件的进程，结束后再试一次删除那一项。 */
async function killHolder(holder: FileHolder, item: DiskDeleteResult): Promise<void> {
  if (killingPid.value) return
  killingPid.value = holder.pid
  error.value = null
  // 复用端口页那套结束逻辑：只传 PID，进程名由主进程反查。
  const killed = await window.toolset.killProcess(holder.pid, 'single')
  killingPid.value = null

  if (!killed.ok) {
    error.value = `结束 ${holder.name} 失败：${killed.error}`
    return
  }

  // 关掉之后再删一次，成功能立刻看到效果。
  await loadVolumes()
  const before = volumes.value
  const retry = await window.toolset.diskDelete([item.path])
  if (!retry.ok) {
    error.value = retry.error
    return
  }
  const updated = retry.data[0]
  if (updated && updated.failedCount === 0) {
    await loadVolumes()
    notice.value = `已结束 ${holder.name}，并删除 ${item.path}，释放 ${human(updated.freed)}${freeDelta(before)}`
    deleteResults.value = deleteResults.value.filter((row) => row.path !== item.path)
    const root = listing.value?.root
    if (root) await openDir(root, crumbs.value[crumbs.value.length - 1]?.label ?? root, false)
  } else {
    notice.value = `已结束 ${holder.name}，但 ${item.path} 仍没删掉`
  }
}

/**
 * 结束整条链路。
 *
 * 和上面那个的区别：只结束单个进程时，父进程（pnpm、npm run）会立刻
 * 再拉一个起来，文件照样被占着。整条链路一起结束才真正释放。
 */
async function killHolderTree(holder: FileHolder, item: DiskDeleteResult): Promise<void> {
  if (killingPid.value) return
  killingPid.value = holder.pid
  error.value = null
  const killed = await window.toolset.killProcess(holder.pid, 'tree')
  killingPid.value = null

  if (!killed.ok) {
    error.value = `结束整条链路失败：${killed.error}`
    return
  }

  await loadVolumes()
  const before = volumes.value
  const retry = await window.toolset.diskDelete([item.path])
  if (!retry.ok) {
    error.value = retry.error
    return
  }
  const updated = retry.data[0]
  if (updated && updated.failedCount === 0) {
    await loadVolumes()
    notice.value = `已结束 ${killed.data.killed} 个进程，并删除 ${item.path}，释放 ${human(updated.freed)}${freeDelta(before)}`
    deleteResults.value = deleteResults.value.filter((row) => row.path !== item.path)
    const root = listing.value?.root
    if (root) await openDir(root, crumbs.value[crumbs.value.length - 1]?.label ?? root, false)
  } else {
    notice.value = `已结束 ${killed.data.killed} 个进程，但 ${item.path} 仍没删掉`
  }
}

/** 清掉上一次的结果提示，避免新旧信息叠在一起。 */
function clearMessages(): void {
  error.value = null
  notice.value = null
}

/** 点删除：先摆出确认面板，不直接动手。 */
function askDelete(): void {
  const items = selectedNodes.value
  if (items.length === 0) return
  clearMessages()
  pendingDelete.value = items
}

function cancelDelete(): void {
  pendingDelete.value = null
}

/**
 * 确认删除。逐项独立执行：每行各自转圈，删完一行刷新一行，
 * 其他行与页面其他操作都不受影响。
 */
async function confirmDelete(): Promise<void> {
  const items = pendingDelete.value
  if (!items || items.length === 0) return
  pendingDelete.value = null
  clearMessages()
  // 删之前记一份可用空间，删完对比同盘符，提示里就能看到具体涨了多少。
  // 先重读一次，否则基线可能是上次进页面时的旧值，算出来的差值就不准。
  await loadVolumes()
  const before = volumes.value

  // 先把所有待删行标成删除中，让用户立刻看到哪些在动。
  const next = new Map(rowDeleting.value)
  for (const item of items) next.set(item.path, { done: 0, total: 1 })
  rowDeleting.value = next

  // 串行发，但每项独立回报。串行是为了不跟磁盘 IO 抢带宽，
  // 独立是保证一项失败/很慢时其他项照常推进。
  let freed = 0
  let failed = 0
  const results: DiskDeleteResult[] = []

  for (const item of items) {
    const result = await window.toolset.diskRemoveOne(item.path)
    const map = new Map(rowDeleting.value)
    map.delete(item.path)
    rowDeleting.value = map

    if (!result.ok) {
      failed += 1
      results.push({
        path: item.path,
        freed: 0,
        failedCount: 1,
        firstError: result.error,
        holders: []
      })
      continue
    }

    const row = result.data
    if (row.failedCount > 0) {
      // 删失败就点名占用者，并给出结束入口。
      const found = await window.toolset.diskHolders(row.path)
      row.holders = found.ok ? found.data : []
      failed += 1
    }
    freed += row.freed
    results.push(row)
  }

  // 只留没删掉的：删成功的已经体现在上面那句提示里，再列一遍是重复。
  // 失败项留着才有用——那是「结束占用进程再重试」的唯一入口。
  deleteResults.value = results.filter((row) => row.failedCount > 0)
  // 立刻重读可用空间，提示里才能带上删除后的真实数字。
  await loadVolumes()
  const delta = freeDelta(before)
  notice.value =
    failed === 0
      ? `已删除 ${items.length} 项，释放 ${human(freed)}${delta}`
      : freed > 0
        ? `释放 ${human(freed)}${delta}；有 ${failed} 项没删掉`
        : `有 ${failed} 项没删掉${delta}`

  // 只把删成功的行从列表里去掉，失败的留着方便重试。
  const gone = new Set(results.filter((row) => row.failedCount === 0).map((row) => row.path))
  if (listing.value) {
    listing.value = {
      ...listing.value,
      nodes: listing.value.nodes.filter((node) => !gone.has(node.path))
    }
  }
  selected.value = new Set()
}

/** 迁移第一步：选目标目录，算出计划给人看。 */
async function startMigrate(): Promise<void> {
  const targets = migratableSelected.value
  if (targets.length === 0) {
    error.value = '先勾选一项可迁移的内容（受保护的、已是链接的不能迁）'
    return
  }
  if (targets.length > 1) {
    error.value = '一次只能迁移一项，请只勾选一个'
    return
  }
  const source = targets[0]?.path
  if (!source) return

  error.value = null
  notice.value = null
  const picked = await window.toolset.diskPickDest()
  if (!picked.ok) {
    error.value = picked.error
    return
  }
  if (!picked.data) return

  busy.value = 'plan'
  const result = await window.toolset.diskPlanMigrate(source, picked.data)
  busy.value = null
  if (!result.ok) {
    error.value = result.error
    return
  }
  plan.value = result.data
  pendingSource.value = source
}

async function confirmMigrate(): Promise<void> {
  const current = plan.value
  const source = pendingSource.value
  if (!current || !source || current.blockers.length > 0) return

  busy.value = 'migrate'
  error.value = null
  notice.value = null
  progress.value = { done: 0, total: 100 }
  const result = await window.toolset.diskMigrate(source, current.destRoot)
  busy.value = null
  progress.value = null
  plan.value = null
  pendingSource.value = null

  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value =
    result.data.strategy === 'config'
      ? `已迁移到 ${result.data.dest}，配置已指向新位置。`
      : `已迁移到 ${result.data.dest}，原位已建 junction。`
  await loadLogs()
  const root = listing.value?.root
  if (root) await openDir(root, crumbs.value[crumbs.value.length - 1]?.label ?? root, false)
}

function cancelMigrate(): void {
  plan.value = null
  pendingSource.value = null
}

/** 清空体积缓存并重扫当前目录，让所有数字重新算一遍。 */
async function clearCache(): Promise<void> {
  if (loading.value) return
  error.value = null
  notice.value = null
  const result = await window.toolset.diskClearCache()
  if (!result.ok) {
    error.value = result.error
    return
  }
  const root = listing.value?.root
  notice.value = '已清除体积缓存，正在重新统计'
  if (root) await openDir(root, crumbs.value[crumbs.value.length - 1]?.label ?? root, false)
}

async function loadLogs(): Promise<void> {
  const result = await window.toolset.diskMigrateLog()
  if (result.ok) logs.value = result.data
}

async function doRestore(entry: MigrateLogEntry): Promise<void> {
  if (busy.value) return
  busy.value = 'migrate'
  error.value = null
  const result = await window.toolset.diskRestore(entry.source)
  await loadLogs()
  busy.value = null
  if (result.ok) {
    notice.value = `已还原 ${entry.source}`
    const root = listing.value?.root
    if (root) await openDir(root, crumbs.value[crumbs.value.length - 1]?.label ?? root, false)
  } else {
    error.value = result.error
  }
}

onMounted(() => {
  stopSuggestProgress = window.toolset.onSuggestionProgress((done, total) => {
    suggestProgress.value = { done, total }
  })
  // 边扫边显示：每算完一条就插进列表，按体积插到正确位置。
  stopSuggestFound = window.toolset.onSuggestionFound((item) => {
    const list = suggestions.value.filter((x) => x.id !== item.id)
    const at = list.findIndex((x) => x.size < item.size)
    if (at < 0) list.push(item)
    else list.splice(at, 0, item)
    suggestions.value = list
  })
  stop = window.toolset.onDiskProgress((path, done, total) => {
    // 进度带路径：更新对应行的转圈进度；同时兼容迁移那种整页进度。
    if (rowDeleting.value.has(path)) {
      const next = new Map(rowDeleting.value)
      next.set(path, { done, total })
      rowDeleting.value = next
    } else {
      progress.value = { done, total }
    }
  })

  // 后台算完一个节点的体积就填进对应行。只认当前列表的 root，
  // 切盘后旧的事件直接丢掉，避免把别的目录的数字填到这一屏。
  stopNodeSize = window.toolset.onDiskNodeSize((item) => {
    const current = listing.value
    if (!current || current.root !== item.root) return
    const index = current.nodes.findIndex((node) => node.path === item.path)
    if (index < 0) return
    const next = current.nodes.slice()
    next[index] = {
      ...next[index]!,
      size: item.size,
      files: item.files,
      fromCache: item.cached
    }
    listing.value = { ...current, nodes: next }
    // 这一项算完了，从「正在算」集合里摘掉。
    if (measuringPaths.value.has(item.path)) {
      const remain = new Set(measuringPaths.value)
      remain.delete(item.path)
      measuringPaths.value = remain
    }
  })

  // 知道正在算哪几项，进度提示才能具体到「正在算 Windows」而不是干等。
  stopMeasureStart = window.toolset.onDiskMeasureStart((item) => {
    const current = listing.value
    if (!current || current.root !== item.root) return
    const next = new Set(measuringPaths.value)
    next.add(item.path)
    measuringPaths.value = next
  })

  void loadVolumes()
  void loadLogs()
  // 进页面自动扫一遍已知缓存：不递归大目录，几秒出结果。
  void scanSuggestions()

  /*
   * 切回窗口时重读可用空间。
   *
   * 人常常在应用外面删文件、装软件，再切回来时界面上的数字必须对得上。
   * 只读 statfs，不重探盘符（那可能在断开的网络盘上卡住）。
   */
  window.addEventListener('focus', onWindowFocus)
})

function onWindowFocus(): void {
  void loadVolumes()
}

/*
 * 体积全部算完后按体积重排一次。
 * 不边算边排：数字一个个填进来时如果同时重排，行会不停跳动，根本没法点。
 */
watch(sizedCount, (count) => {
  const current = listing.value
  if (!current || !sortPending.value) return
  if (count < current.nodes.length) return
  sortPending.value = false
  listing.value = {
    ...current,
    nodes: current.nodes.slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  }
})

// 切换「显示隐藏项」后重新列当前目录，否则勾选没有效果。
watch(showHidden, () => {
  const root = listing.value?.root
  if (!root) return
  void openDir(root, crumbs.value[crumbs.value.length - 1]?.label ?? root, false)
})

onUnmounted(() => {
  stop?.()
  stopNodeSize?.()
  stopMeasureStart?.()
  stopSuggestProgress?.()
  stopSuggestFound?.()
  window.removeEventListener('focus', onWindowFocus)
})
</script>

<template>
  <section class="page disk-page">
    <PageHead
      icon="disk"
      title="磁盘"
      sub="左边是推荐清理，右边是磁盘浏览。两件事并行，不用来回滚。"
    />

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="disk-split">
      <!-- 左栏：推荐清理（窄、可独立滚动） -->
      <aside class="disk-col disk-col-sug">
        <div class="col-head">
          <b>推荐清理</b>
          <span v-if="suggesting" class="meta"
            >扫描中 {{ suggestProgress?.done ?? 0 }}/{{ suggestProgress?.total ?? 0 }}</span
          >
          <span v-else-if="suggestScanned" class="meta">可回收 {{ human(suggestTotal) }}</span>
        </div>

        <div class="col-body">
          <div class="toolbar col-toolbar">
            <button
              class="ghost"
              type="button"
              :disabled="suggesting || suggestBusy"
              @click="scanSuggestions"
            >
              {{ suggesting ? '扫描中' : '重新检查' }}
            </button>
            <button
              class="ghost danger"
              type="button"
              :disabled="suggestSelectedItems.length === 0 || suggestBusy || suggesting"
              @click="deleteSuggestions"
            >
              {{ suggestBusy ? '清理中' : `删除（${human(suggestSelectedSize)}）` }}
            </button>
          </div>
          <p v-if="suggestSelectedItems.length > 0" class="col-meta">
            已选 {{ suggestSelectedItems.length }} 项
          </p>

          <p v-if="suggesting && suggestions.length === 0" class="empty">正在检查已知缓存位置…</p>
          <p v-else-if="suggestScanned && suggestions.length === 0" class="empty">
            没有找到可回收的缓存。可能已经清理过了，或本机没装这些工具链。
          </p>

          <div
            v-for="item in suggestions"
            :key="item.id"
            class="sug-row"
            :class="{
              'sug-careful': item.risk === 'careful',
              'row-busy': suggestDeleting.has(item.id)
            }"
          >
            <label class="checkline">
              <input
                type="checkbox"
                :checked="isSuggestSelected(item.id)"
                :disabled="!item.deletable || suggestDeleting.has(item.id)"
                @change="toggleSuggest(item.id)"
              />
            </label>
            <span class="sug-size">{{ human(item.size) }}</span>
            <span class="rowtext" :title="item.reason">
              <b>{{ item.name }}</b>
              <span class="badge muted">{{ item.category }}</span>
              <span v-if="item.risk === 'careful'" class="badge warn">需留意</span>
              <span v-if="!item.deletable" class="badge muted">仅提示</span>
              <span v-if="suggestDeleting.has(item.id)" class="badge row-progress">
                <span class="spinner" aria-hidden="true" />
                清理中 {{ suggestDeleting.get(item.id)?.done }}/{{
                  suggestDeleting.get(item.id)?.total
                }}
              </span>
              <span class="rowmeta">{{ item.impact }}</span>
              <span class="rowmeta">{{ item.reason }}</span>
            </span>
          </div>
        </div>
      </aside>

      <!-- 右栏：磁盘浏览 -->
      <section class="disk-col disk-col-browse">
        <div class="col-head">
          <b>磁盘</b>
          <button
            class="texty"
            type="button"
            :disabled="volumesRefreshing"
            title="重新探测有哪些盘（插拔 U 盘后点这里）"
            @click="refreshVolumes"
          >
            {{ volumesRefreshing ? '刷新中' : '刷新' }}
          </button>
        </div>

        <div class="col-body">
          <div class="vol-row">
            <button
              v-for="volume in volumes"
              :key="volume.letter"
              class="vol-card"
              :class="{ active: activeVolume === `${volume.letter}\\` }"
              type="button"
              :disabled="loading"
              @click="openVolume(volume)"
            >
              <span class="vol-name">{{ volume.letter }}</span>
              <span class="vol-free">{{ human(volume.freeBytes) }} 可用</span>
              <span class="bar">
                <span
                  class="bar-fill vol-fill"
                  :style="{ width: `${100 - percent(volume.freeBytes, volume.totalBytes)}%` }"
                />
              </span>
            </button>
            <button class="vol-card vol-pick" type="button" :disabled="loading" @click="pickDir">
              选目录
            </button>
          </div>

          <!-- 打开目录本身就很快，这一步的等待单独提示，别和体积统计混在一起 -->
          <p v-if="loading" class="notice loading-line">
            <span class="spinner" aria-hidden="true" />
            正在读取目录…
          </p>

          <div v-if="crumbs.length > 0" class="toolbar crumb-bar">
            <button class="texty" type="button" :disabled="crumbs.length <= 1" @click="goUp">
              上一级
            </button>
            <span class="crumbs">
              <button
                v-for="(crumb, index) in crumbs"
                :key="crumb.path"
                class="crumb"
                type="button"
                @click="jumpCrumb(index)"
              >
                {{ crumb.label }}
              </button>
            </span>
            <label class="checkline">
              <input v-model="showHidden" type="checkbox" />
              <span>显示隐藏项</span>
            </label>
          </div>

          <template v-if="listing">
            <div class="toolbar">
              <button
                class="ghost"
                type="button"
                :disabled="selected.size === 0 || rowDeleting.size > 0"
                @click="askDelete"
              >
                删除选中（{{ human(selectedSize) }}）
              </button>
              <button
                class="ghost"
                type="button"
                :disabled="selected.size === 0 || Boolean(busy) || rowDeleting.size > 0"
                @click="startMigrate"
              >
                {{ busy === 'plan' ? '计算中' : '迁移选中' }}
              </button>
              <button
                class="ghost"
                type="button"
                :disabled="loading || Boolean(busy) || rowDeleting.size > 0"
                title="清空已记住的体积，下次进入重新扫盘统计"
                @click="clearCache"
              >
                清除缓存
              </button>
              <span v-if="selected.size > 0" class="meta">已选 {{ selected.size }} 项</span>
            </div>

            <!-- 体积来源：命中缓存时明说，避免和「刚扫完」混淆 -->
            <p v-if="cachedCount > 0 && !measuring" class="notice cache-line">
              这一层的体积来自缓存（{{ cachedCount }} 项），点「清除缓存」可重新统计
            </p>

            <!-- 体积统计进度：目录要递归子树，大目录要几十秒，必须让人看到在动 -->
            <p v-if="measuring" class="notice loading-line">
              <span class="spinner" aria-hidden="true" />
              正在统计体积，还有 {{ pendingCount }} 项<template v-if="measuringNames.length > 0">
                （当前：{{ measuringNames.join('、') }}）</template
              >，可以边统计边操作
            </p>

            <p v-if="nodes.length === 0" class="empty">这个目录是空的</p>

            <div
              v-for="node in nodes"
              :key="node.path"
              class="row disk-row"
              :class="{ 'row-busy': rowDeleting.has(node.path) }"
            >
              <label class="checkline">
                <input
                  type="checkbox"
                  :checked="isSelected(node.path)"
                  :disabled="node.state === 'protected' || rowDeleting.has(node.path)"
                  @change="toggle(node.path)"
                />
              </label>
              <span class="disk-size">
                <!--
            三种情况要分开：
              size 有值        → 显示体积
              普通目录、还没算 → 转圈
              受保护/链接目录  → 不统计，显示「—」
            第三类如果也转圈，会永远转下去（它们不进统计队列）。
          -->
                <template v-if="node.size !== null">{{ human(node.size) }}</template>
                <template v-else-if="node.kind === 'dir' && node.state === 'normal'">
                  <span class="spinner" aria-hidden="true" />
                </template>
                <template v-else>—</template>
              </span>
              <span class="rowtext" :title="node.path">
                <b>
                  <button
                    v-if="node.expandable"
                    class="disk-name link-name"
                    type="button"
                    :disabled="rowDeleting.has(node.path)"
                    @click="openDir(node.path, node.name)"
                  >
                    {{ node.name }}/
                  </button>
                  <span v-else>{{ node.name }}</span>
                </b>
                <span v-if="stateLabel(node)" class="badge muted">{{ stateLabel(node) }}</span>
                <!-- 这一行正在删：只锁这一行，其他行和页面其他操作照常 -->
                <span v-if="rowDeleting.has(node.path)" class="badge row-progress">
                  <span class="spinner" aria-hidden="true" />
                  {{
                    (rowDeleting.get(node.path)?.total ?? 1) > 1
                      ? `删除中 ${rowDeleting.get(node.path)?.done}/${rowDeleting.get(node.path)?.total}`
                      : '删除中'
                  }}
                </span>
                <span class="rowmeta">
                  <template v-if="node.files !== null">{{ node.files }} 个文件</template>
                  <template v-else-if="node.kind === 'dir' && node.state === 'normal'"
                    >统计中</template
                  >
                  <template v-else>不统计</template>
                  <template v-if="node.note"> · {{ node.note }}</template>
                </span>
              </span>
            </div>
          </template>

          <p v-else class="empty">选一个磁盘或目录开始浏览</p>

          <!-- 删除确认：列清将要删掉什么，尤其是文件多的时候给个耗时预期 -->
          <div v-if="pendingDelete" class="confirm">
            <p>
              <b>确认删除 {{ pendingDelete.length }} 项？</b>
            </p>
            <p class="meta">
              合计 {{ human(pendingDeleteSize) }} · {{ pendingDeleteFiles }} 个文件
            </p>
            <div class="target-list">
              <div v-for="item in pendingDelete" :key="item.path" class="target-row">
                <span class="target-name">{{ item.name }}</span>
                <span class="target-ports">{{ human(item.size) }}</span>
              </div>
            </div>
            <p v-if="pendingDeleteFiles > 1000" class="meta">
              文件较多，删除会比较久。每一行会显示自己的进度，期间可以继续操作页面。
            </p>
            <p class="meta danger-text">删除不可恢复，不进回收站。</p>
            <div class="toolbar">
              <button class="ghost danger" type="button" @click="confirmDelete">确认删除</button>
              <button class="texty" type="button" @click="cancelDelete">取消</button>
            </div>
          </div>

          <!-- 迁移计划：先看清用哪种策略、目标在哪、有没有阻塞 -->
          <div v-if="plan" class="confirm migrate-plan">
            <p>
              <b>迁移计划</b>
            </p>
            <p class="meta">
              源：{{ plan.source }}<br />
              目标：{{ plan.dest }}<br />
              大小：{{ human(plan.bytes) }} · 策略：{{
                plan.strategy === 'config'
                  ? '改配置（不留链接）'
                  : plan.strategy === 'move'
                    ? '直接移动（不留链接）'
                    : '移动 + 建 junction'
              }}
            </p>
            <p v-if="plan.configHint" class="meta">
              将写入 {{ plan.configHint.file }}：<code
                >{{ plan.configHint.key }}={{ plan.configHint.value }}</code
              >
            </p>
            <p v-for="item in plan.warnings" :key="item" class="meta">{{ item }}</p>
            <p v-for="item in plan.blockers" :key="item" class="meta danger-text">{{ item }}</p>
            <div class="toolbar">
              <button
                class="ghost danger"
                type="button"
                :disabled="plan.blockers.length > 0 || Boolean(busy)"
                @click="confirmMigrate"
              >
                {{ busy === 'migrate' ? `迁移中 ${progress?.done ?? 0}%` : '确认迁移' }}
              </button>
              <button class="texty" type="button" @click="cancelMigrate">取消</button>
            </div>
          </div>

          <!-- 删除失败才有这块：点名占用者，给「结束进程再重试」的入口。删成功不列，避免和上面的提示重复 -->
          <template v-if="deleteResults.length > 0">
            <h2 class="sect">没删掉的<span class="meta">被占用，结束占用进程后可自动重试</span></h2>
            <div v-for="item in deleteResults" :key="item.path" class="row">
              <span class="rowtext" :title="item.path">
                <b>{{ item.path }}</b>
                <span class="rowmeta danger-text">{{ item.firstError }}</span>
                <span v-if="item.holders && item.holders.length > 0" class="rowmeta">
                  占用者：{{
                    item.holders
                      .map((h) =>
                        h.chain.length > 1
                          ? `${h.name}（PID ${h.pid}）· ${h.chain.join(' → ')}`
                          : `${h.name}（PID ${h.pid}）`
                      )
                      .join('、')
                  }}
                </span>
                <span v-if="item.holders && item.holders.length > 0" class="holder-actions">
                  <button
                    v-for="h in item.holders"
                    :key="h.pid"
                    class="texty danger"
                    type="button"
                    :disabled="Boolean(killingPid)"
                    :title="h.subtree > 1 ? `这条链路一共 ${h.subtree} 个进程` : undefined"
                    @click="killHolder(h, item)"
                  >
                    {{ killingPid === h.pid ? '结束中' : `结束 ${h.name}` }}
                  </button>
                  <!--
              只结束单个进程时，父进程会立刻再拉一个起来。
              有子树时才给这个按钮：没有子进程的话它和上面那个没区别。
            -->
                  <button
                    v-for="h in item.holders.filter((x) => x.subtree > 1)"
                    :key="`tree-${h.pid}`"
                    class="texty danger"
                    type="button"
                    :disabled="Boolean(killingPid)"
                    @click="killHolderTree(h, item)"
                  >
                    结束整条链路（{{ h.subtree }} 个）
                  </button>
                </span>
              </span>
            </div>
          </template>

          <template v-if="logs.length > 0">
            <h2 class="sect">迁移记录</h2>
            <div v-for="entry in logs" :key="`${entry.at}-${entry.source}`" class="row">
              <span class="rowtext" :title="entry.source">
                <b>{{ entry.source }}</b>
                <span class="rowmeta">
                  → {{ entry.dest }} · {{ human(entry.movedBytes) }} ·
                  {{ entry.strategy === 'config' ? '改配置' : 'junction' }}
                </span>
              </span>
              <button
                v-if="!entry.restored"
                class="texty"
                type="button"
                :disabled="Boolean(busy)"
                @click="doRestore(entry)"
              >
                还原
              </button>
              <span v-else class="badge muted">已还原</span>
            </div>
          </template>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
/* ============================================================
   磁盘页：左右分栏
   ------------------------------------------------------------
   左边推荐清理、右边磁盘浏览，两件事永远同时可见。
   两栏各自独立滚动：左栏条目多时不会把右栏的目录列表推下去。
   ============================================================ */
.disk-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

/* 页面铺满内容区，两栏才有确定高度可分 */
:global(.content:has(> .disk-page)) {
  overflow: hidden;
}

.disk-split {
  flex: 1;
  min-height: 0;
  display: grid;
  /*
   * 左栏宽度按比例给，不用 minmax(280px, 360px) —— 那个在有空间时
   * 会直接取上限 360，把右栏挤到只剩 280。主内容区宽度随窗口变
   * （侧栏固定 250px），这里用 clamp 让左栏占三成、封顶 340，
   * 剩下的都给右栏的目录列表。
   */
  grid-template-columns: clamp(260px, 32%, 340px) minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
}

.disk-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

/* 推荐清理那栏用主色描边，和右栏区分开 */
.disk-col-sug {
  border-color: var(--accent-line);
  background: var(--bg-2);
}

.col-head {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
  padding: 10px 13px;
  border-bottom: 1px solid var(--line);
}

.col-head b {
  color: var(--ink);
  font-size: var(--fs-title);
  font-weight: 700;
  line-height: var(--lh-tight);
}

.col-head .meta {
  margin: 0;
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 500;
}

.col-head .texty {
  margin-left: auto;
}

.col-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 10px;
}

.col-toolbar {
  margin: 4px 0 2px;
}

.col-meta {
  margin: 0 0 4px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

/* 右栏的目录列表和统计提示不需要额外上边距 */
.disk-col-browse .col-body {
  padding: 10px 12px 12px;
}

.disk-col-browse .col-body > .toolbar:first-child {
  margin-top: 0;
}

/* 左栏里的推荐行压紧一点：340px 宽放不下原来那么松的间距 */
.disk-col-sug .sug-row {
  gap: 8px;
  padding: var(--row-pad-y) 4px;
}

.disk-col-sug .sug-size {
  width: 62px;
}

/* 窄栏里把「名称+标签」「影响」「路径」拆成独立行，避免挤成一段 */
.disk-col-sug .sug-row .rowtext {
  overflow: visible;
  line-height: 17px;
  text-overflow: clip;
}

.disk-col-sug .sug-row .rowtext b {
  margin-right: 4px;
}

.disk-col-sug .sug-row .rowmeta {
  display: block;
  margin-left: 0;
  margin-top: 2px;
}

.disk-col-sug .sug-row .rowmeta:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 窄窗口：两栏改上下，避免各自被压得没法读。
 *
 * 阈值按「主内容区」的宽度算，不是窗口宽度：侧栏占 250px，
 * 窗口 1280 时主区只剩约 1030，左栏 340 + 右栏 690 刚好够。
 * 所以阈值定在 940 —— 再窄才真的放不下两栏。
 */
@media (max-width: 940px) {
  .disk-split {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(180px, 40%) minmax(0, 1fr);
  }
}
</style>
