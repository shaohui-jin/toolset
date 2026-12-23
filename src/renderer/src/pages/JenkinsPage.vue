<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  JenkinsBuild,
  JenkinsBuildState,
  JenkinsInstance,
  JenkinsJob,
  JenkinsJobHit,
  JenkinsParam
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import SearchSelect from '../components/SearchSelect.vue'
import JenkinsForm from '../components/JenkinsForm.vue'

/**
 * Jenkins：不开网页也能打包。
 *
 * 分工和其他页面一致：Token、HTTP、crumb、证书处理全在主进程，
 * 这里只负责把 Jenkins 给的 job 和参数摆成能点的东西。
 *
 * 布局是左右两栏，不是上下堆叠：
 *   左边固定放 job 列表（搜索 + 浏览），右边是选中 job 的构建面板。
 *   上下堆叠时，配置区一占就把 job 列表压没了 —— 而 job 列表才是
 *   每天真正要点的地方。
 *
 * 四个取舍：
 *   1. 实例信息压成一行，不占卡片位。改配置要点「设置」才展开。
 *   2. 搜索走主进程跨层级遍历整棵树，不是只过滤当前层 ——
 *      「我只记得名字」比「我知道它在哪个文件夹」常见得多。
 *   3. 参数表单完全由 Jenkins 的 parameterDefinitions 生成，
 *      不在页面里写死任何 job 的参数名。
 *   4. 日志「增量追加 + 用户往上滚就暂停跟随」，不然狂刷时看不了。
 */

/* ---------- 实例 ---------- */

const instances = ref<JenkinsInstance[]>([])
const activeId = ref('')
const active = computed(() => instances.value.find((item) => item.id === activeId.value) ?? null)

/** 实例下拉的选项。 */
const instanceOptions = computed(() =>
  instances.value.map((item) => ({ value: item.id, label: item.name }))
)

/** 设置面板：平时收起来，只在改配置时展开。 */
const settingsOpen = ref(false)
const formOpen = ref(false)
const editingId = ref('')
const form = ref({ name: '', url: '', username: '', token: '', allowInsecureTls: false })
const formBusy = ref(false)
const formError = ref<string | null>(null)

const error = ref<string | null>(null)
const notice = ref<string | null>(null)

/* ---------- job 浏览与搜索 ---------- */

/** 当前展开的层级路径（文件夹 URL 栈），空数组表示根。 */
const trail = ref<{ name: string; url: string }[]>([])
const jobs = ref<JenkinsJob[]>([])
const jobsLoading = ref(false)

/** 搜索词。非空时列表切换成「跨层级搜索结果」。 */
const keyword = ref('')
const searching = ref(false)
const hits = ref<JenkinsJobHit[]>([])
const searchTruncated = ref(false)
const searchVisited = ref(0)

/** 搜索是异步的，连续输入要丢掉过期结果。 */
let searchSeq = 0
let searchTimer: number | undefined

const inSearchMode = computed(() => keyword.value.trim().length > 0)

/** 当前列表：搜索模式看 hits，浏览模式看 jobs。 */
const listedJobs = computed<JenkinsJobHit[]>(() => {
  if (inSearchMode.value) return hits.value
  return jobs.value.map((job) => ({ ...job, path: job.name }))
})

/* ---------- 参数与构建 ---------- */

const selected = ref<JenkinsJob | null>(null)
const params = ref<JenkinsParam[]>([])
const values = ref<Record<string, string>>({})
const paramsLoading = ref(false)

const buildState = ref<JenkinsBuildState | null>(null)
const building = ref(false)
const watching = ref(false)

const logText = ref('')
const logBox = ref<HTMLElement | null>(null)
/** 用户往上滚了就别再自动贴底，否则看日志时会被不断拽下去。 */
const follow = ref(true)

/* ---------- 构建历史 ---------- */

/**
 * 日志区两个 tab。
 *
 * live 是当前跟进的构建（自己点的、别人点的、或者刚恢复的那次），
 * history 是最近构建列表。两者共用同一个日志框，切 tab 换内容。
 */
const logTab = ref<'live' | 'history'>('live')

const history = ref<JenkinsBuild[]>([])
const historyLoading = ref(false)
/** 历史列表里点开的那次构建。null 表示还没点。 */
const viewingNumber = ref<number | null>(null)
/** 历史构建的日志。和实时日志分开存，切 tab 才不会互相覆盖。 */
const historyLog = ref('')
const historyState = ref<JenkinsBuildState | null>(null)
/** 正在读取日志的构建号，用来给那一行加个「读取中」。 */
const historyLoadingId = ref<number | null>(null)
/**
 * 读取序号。
 *
 * 快速连点两个构建时，先发出的请求可能后返回 —— 只比对构建号不够，
 * 因为两次点击的号不同、都能通过。用递增序号认领最后一次点击。
 */
let historySeq = 0

/** 当前该显示哪份日志。 */
const shownLog = computed(() => (logTab.value === 'live' ? logText.value : historyLog.value))

/** 正在看历史时，顶部显示的是那一次构建的状态。 */
const shownState = computed(() => (logTab.value === 'live' ? buildState.value : historyState.value))

/**
 * 日志区没有内容时说什么。
 *
 * 三种情况分开说，别让人对着「选一次构建」发愣 ——
 * 尤其是点了正在跑的那次：日志本来就还没落定，该去看「当前」。
 */
const logEmptyText = computed(() => {
  if (logTab.value === 'live') return '还没有日志。点「开始构建」后会实时出现。'
  if (historyLoadingId.value !== null) return '正在读取日志…'
  const state = historyState.value
  if (state && (state.phase === 'queue' || state.phase === 'running')) {
    return `#${state.number ?? '?'} 还在跑，切到「当前」看实时日志`
  }
  return '选一次构建看日志'
})

/** 历史列表里正在跑的那一行：Jenkins 报 building，或者就是本地正在跟的那次。 */
function isHistoryRunning(item: JenkinsBuild): boolean {
  return item.building || (activeBuild.value && item.number === buildState.value?.number)
}

/**
 * 「正在跑」= 还在跟进，且构建没结束。
 *
 * 必须带上 watching：点了「停止跟进」之后构建可能还在 Jenkins 上跑，
 * 但本地已经不管了，按钮不能一直锁着（否则这一页就再也发不了新构建）。
 */
const running = computed(
  () =>
    watching.value && (buildState.value?.phase === 'queue' || buildState.value?.phase === 'running')
)

/**
 * 构建在 Jenkins 上是否还没结束。
 *
 * 与 running 的区别：停止跟进之后本地不再轮询，但构建可能还在跑，
 * 这时仍然要允许「中止构建」，否则人只能回去开网页。
 */
const activeBuild = computed(
  () => buildState.value?.phase === 'queue' || buildState.value?.phase === 'running'
)

/**
 * 当前选中 job 是否正在被构建（可能是别人触发的）。
 *
 * 优先看列表数据（`selected.building` 由 `listJobs` 的 `lastBuild.building` 得来，
 * 也由事件实时更新），其次看本地跟进状态 —— 自己刚点的构建，列表可能还没刷新。
 */
const selectedBuilding = computed(() => {
  if (!selected.value) return false
  if (selected.value.building) return true
  return activeBuild.value
})

/** 正在构建的构建号：本地跟进优先，否则用列表里的 lastNumber。 */
const selectedBuildingNumber = computed(
  () => buildState.value?.number ?? selected.value?.lastNumber ?? null
)

let stopBuild: (() => void) | undefined
let stopLog: (() => void) | undefined

/**
 * 已用时。
 *
 * 不能用 buildState.durationMs：真实 Jenkins 在构建结束前 duration 是 0，
 * 一路显示「—」。这里按「开始构建那一刻」自己算，每 500ms 走一格，
 * 构建结束后换成 Jenkins 报的准确值。
 */
const elapsedMs = ref(0)
let ticker: number | undefined

function startTicker(): void {
  stopTicker()
  const began = Date.now()
  elapsedMs.value = 0
  ticker = window.setInterval(() => {
    elapsedMs.value = Date.now() - began
  }, 500)
}

function stopTicker(): void {
  if (ticker !== undefined) window.clearInterval(ticker)
  ticker = undefined
}

/** 界面显示用的耗时：结束以 Jenkins 为准，进行中看本地计时。 */
const shownDuration = computed(() => {
  /*
   * 看历史时不要用本地计时。
   *
   * elapsedMs 是「这次本地跟进的起点到现在」，对一次已经跑完的旧构建
   * 毫无意义 —— 直接读 Jenkins 给的 duration。
   */
  if (logTab.value === 'history') return historyState.value?.durationMs ?? 0

  const state = buildState.value
  if (!state) return 0
  if (state.phase === 'done' || state.phase === 'failed') return state.durationMs ?? elapsedMs.value
  /*
   * 进行中：取「本地计时」与「Jenkins 报的已用时长」中较大的那个。
   *
   * 切走再切回来时本地计时是从 0 重新起的，只信它会把已经跑了两分钟的
   * 构建显示成 3 秒。Jenkins 的 duration 在构建中确实会增长（只是结束时
   * 才落定），所以两者取大最接近真实。
   */
  return Math.max(elapsedMs.value, state.durationMs ?? 0)
})

/* ---------- 实例管理 ---------- */

/**
 * 打开/收起某个实例的行内表单。
 *
 * 传 instance = 编辑它（再点一次同一行则收起）；不传 = 新增。
 * 「收起」这个行为很重要：同一行反复点不该反复重填。
 */
function openForm(instance?: JenkinsInstance): void {
  settingsOpen.value = true

  // 点的是正在编辑的那一行 → 收起
  if (instance && formOpen.value && editingId.value === instance.id) {
    closeForm()
    return
  }

  editingId.value = instance?.id ?? ''
  form.value = {
    name: instance?.name ?? '',
    url: instance?.url ?? '',
    username: instance?.username ?? '',
    // 已保存的 Token 不回传，编辑时留空表示沿用。
    token: '',
    allowInsecureTls: instance?.allowInsecureTls ?? false
  }
  formError.value = null
  formOpen.value = true
}

function closeForm(): void {
  formOpen.value = false
  editingId.value = ''
  formError.value = null
}

async function loadInstances(): Promise<void> {
  const result = await window.toolset.jenkinsInstances()
  if (!result.ok) {
    error.value = result.error
    return
  }
  instances.value = result.data
  if (!activeId.value || !result.data.some((item) => item.id === activeId.value)) {
    activeId.value = result.data[0]?.id ?? ''
  }
  error.value = null
}

async function saveInstance(): Promise<void> {
  if (formBusy.value) return
  formBusy.value = true
  formError.value = null
  const result = await window.toolset.jenkinsSaveInstance({
    id: editingId.value,
    name: form.value.name,
    url: form.value.url,
    username: form.value.username,
    token: form.value.token,
    allowInsecureTls: form.value.allowInsecureTls
  })
  formBusy.value = false
  if (!result.ok) {
    formError.value = result.error
    return
  }
  instances.value = result.data
  activeId.value = editingId.value || (result.data.at(-1)?.id ?? '')
  const savedName = form.value.name.trim()
  // 只收起表单，设置面板留着 —— 刚保存完通常还要看一眼列表或接着改
  closeForm()
  notice.value = `已保存「${savedName}」`
}

async function removeInstance(instance: JenkinsInstance): Promise<void> {
  const result = await window.toolset.jenkinsRemoveInstance(instance.id)
  if (!result.ok) {
    error.value = result.error
    return
  }
  instances.value = result.data
  if (activeId.value === instance.id) activeId.value = result.data[0]?.id ?? ''
  notice.value = `已删除「${instance.name}」`
}

/** 只验证地址、账号、Token，不要求根目录里有 job。 */
const testing = ref(false)

async function testConnection(): Promise<void> {
  if (!active.value || testing.value) return
  testing.value = true
  error.value = null
  notice.value = null
  const result = await window.toolset.jenkinsTest(active.value.id)
  testing.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value = `连接正常。根目录下可见 ${result.data.jobCount} 个条目`
}

/* ---------- job 浏览 ---------- */

/**
 * 列表自动刷新。
 *
 * 别人的构建开始/结束时不会给我们推事件，只能自己问。
 * 只在页面可见、且没在搜索时刷 —— 搜索要遍历整棵树，成本高得多，
 * 不该跟着这个节奏走。
 */
let refreshTimer: number | undefined
const REFRESH_MS = 15_000

function startAutoRefresh(): void {
  stopAutoRefresh()
  refreshTimer = window.setInterval(() => {
    if (jobsLoading.value || searching.value) return
    if (typeof document !== 'undefined' && document.hidden) return
    void loadJobs(trail.value.at(-1)?.url, { silent: true })
  }, REFRESH_MS)
}

function stopAutoRefresh(): void {
  if (refreshTimer !== undefined) window.clearInterval(refreshTimer)
  refreshTimer = undefined
}

/**
 * @param silent 自动刷新时为 true：不显示「读取中」、不因为空列表弹提示，
 *               否则每 15 秒界面闪一下，比不刷新还烦。
 */
async function loadJobs(folderUrl?: string, options: { silent?: boolean } = {}): Promise<void> {
  if (!activeId.value) return
  if (!options.silent) {
    jobsLoading.value = true
    error.value = null
  }
  const result = await window.toolset.jenkinsJobs(activeId.value, folderUrl ?? '')
  if (!options.silent) jobsLoading.value = false
  if (!result.ok) {
    // 自动刷新失败不打扰人：可能只是网络抖了一下，下一轮会自己好。
    if (!options.silent) {
      error.value = result.error
      jobs.value = []
    }
    return
  }
  jobs.value = result.data
  // 选中项跟着列表数据走，否则「跟进 #N」按钮会一直用旧的 building 值。
  if (selected.value) {
    const fresh = result.data.find(
      (item) => item.url.replace(/\/+$/, '') === selected.value?.url.replace(/\/+$/, '')
    )
    if (fresh) selected.value = fresh
  }
}

function enterFolder(job: JenkinsJob): void {
  trail.value.push({ name: job.name, url: job.url })
  void loadJobs(job.url)
}

function backTo(index: number): void {
  trail.value = trail.value.slice(0, index)
  void loadJobs(trail.value.at(-1)?.url)
}

/* ---------- 跨层级搜索 ---------- */

function clearSearch(): void {
  keyword.value = ''
  onKeywordInput()
}

function onKeywordInput(): void {
  if (searchTimer !== undefined) window.clearTimeout(searchTimer)
  const value = keyword.value.trim()
  if (!value) {
    // 清空搜索就回到当前层的浏览列表，不用再请求一次。
    searching.value = false
    hits.value = []
    searchTruncated.value = false
    searchVisited.value = 0
    return
  }
  // 打字时不要每个字符都往 Jenkins 打一轮，停 350ms 再发。
  searchTimer = window.setTimeout(() => void runSearch(), 350)
}

async function runSearch(): Promise<void> {
  if (!activeId.value || !keyword.value.trim()) return
  const seq = ++searchSeq
  searching.value = true
  error.value = null
  const result = await window.toolset.jenkinsSearch(activeId.value, keyword.value)
  // 输入已经变了，这次结果作废。
  if (seq !== searchSeq) return
  searching.value = false
  if (!result.ok) {
    error.value = result.error
    hits.value = []
    return
  }
  hits.value = result.data.items
  searchTruncated.value = result.data.truncated
  searchVisited.value = result.data.visitedFolders
}

/* ---------- 选中 job ---------- */

async function pickJob(job: JenkinsJob): Promise<void> {
  if (job.folder) {
    // 搜索模式下进文件夹，先退出搜索，否则列表还是搜索结果。
    keyword.value = ''
    hits.value = []
    enterFolder(job)
    return
  }

  /*
   * 切 job 不停跟进循环。
   *
   * 早先在这里 stopWatch，结果是「点了构建去看别的 job，回来日志全没了、
   * 结束也不弹通知」。现在循环按 job 独立活在主进程里，切走只是不再看它，
   * 切回来用 jenkinsRestore 把状态和日志捞回来。
   */
  selected.value = job
  params.value = []
  values.value = {}
  buildState.value = null
  logText.value = ''
  watching.value = false
  stopTicker()
  // 换了 job，历史列表和点开的那次都不再适用
  logTab.value = 'live'
  history.value = []
  viewingNumber.value = null
  historyLog.value = ''
  historyState.value = null
  paramsLoading.value = true
  error.value = null

  const result = await window.toolset.jenkinsParams(activeId.value, job.url)
  paramsLoading.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  params.value = result.data
  const initial: Record<string, string> = {}
  for (const param of result.data) initial[param.name] = param.defaultValue
  values.value = initial

  await restore(job.url)
}

/**
 * 恢复某个 job 的现场。
 *
 * 主进程里那条循环可能还在跑（别人在构建、或者自己刚点的还没结束），
 * 也可能已经结束了 —— 两种情况都要把最后的状态和日志拿回来。
 */
async function restore(jobUrl: string): Promise<void> {
  const result = await window.toolset.jenkinsRestore(activeId.value, jobUrl)
  // 期间可能已经切到别的 job 了，别把结果贴错地方。
  if (selected.value?.url !== jobUrl) return
  if (!result.ok || !result.data) return

  const { state, log, live } = result.data
  buildState.value = state
  logText.value = cleanLog(log)

  /*
   * 只有循环还活着、且构建没结束，才算「正在跟」。
   *
   * 循环结束时会留一份记录供恢复，那时 live 是 false —— 不能再把它当
   * 正在构建，否则按钮会一直锁着，中止按钮也会一直显示。
   */
  const unfinished = state.phase === 'queue' || state.phase === 'running'
  watching.value = live && unfinished
  if (watching.value) startTicker()
  if (follow.value) void nextTick().then(scrollToBottom)
}

/* ---------- 构建历史 ---------- */

/** 切 tab。切到历史时刷新列表；实时日志一直都在 logText 里，不用搬运。 */
async function switchLogTab(next: 'live' | 'history'): Promise<void> {
  if (logTab.value === next) return
  logTab.value = next
  if (next === 'history') {
    await loadHistory()
    return
  }
  follow.value = true
  const job = selected.value
  if (job) await restore(job.url)
}

/** 拉最近构建列表。 */
async function loadHistory(): Promise<void> {
  const job = selected.value
  if (!job || historyLoading.value) return
  historyLoading.value = true
  const result = await window.toolset.jenkinsBuilds(activeId.value, job.url, 20)
  historyLoading.value = false
  // 期间切走了 job 或实例，这份列表已经不属于当前页面
  if (selected.value?.url !== job.url) return
  if (!result.ok) {
    error.value = result.error
    history.value = []
    return
  }
  history.value = result.data.builds
  // 还没点过任何一次时，默认选中最近那次，省一次点击
  if (viewingNumber.value === null) {
    const first = result.data.builds[0]
    if (first) await openBuild(first.number)
  }
}

/**
 * 打开某一次构建的日志。
 *
 * 走只读的 jenkinsBuildLog，不是 jenkinsWatch：
 * watch 会重启同一个 job 的跟进循环，用户在看历史时正在跑的构建就会被
 * 打断（不通知、日志断掉）。历史构建的日志是静态的，一次读完就够。
 *
 * 如果点的那次其实还在跑，不在这里跟 —— 提示人切回「当前」，
 * 那边本来就在实时追加。
 */
async function openBuild(number: number): Promise<void> {
  const job = selected.value
  if (!job) return
  const seq = ++historySeq
  viewingNumber.value = number
  /*
   * 这里刻意不清空 historyState / historyLog。
   *
   * 清空会让 v-if="shownState" 把整个状态条卸载，等数据回来再挂上 ——
   * 表现为切换记录时上面那条「已完成 · 耗时」闪一下。留着上一次的内容，
   * 新数据到了原地替换文字，容器始终在，切换是连续的。
   *
   * 代价是几百毫秒里显示的是上一次的号，所以用 historyLoadingId 在
   * 列表那一行标个「…」，让人知道正在读。
   */
  historyLoadingId.value = number
  follow.value = true
  error.value = null

  const result = await window.toolset.jenkinsBuildLog(activeId.value, job.url, number)
  // 期间点了别的构建、切走了 job、或换了实例，这次结果作废
  if (seq !== historySeq || selected.value?.url !== job.url) return
  historyLoadingId.value = null
  if (!result.ok) {
    error.value = result.error
    return
  }

  historyState.value = result.data.state
  historyLog.value = cleanLog(result.data.log)
  /*
   * 点的那次还在跑：不在这里跟，日志留空。
   *
   * 不给顶部提示 —— 状态条里已经有「#号 / 构建中」，
   * 历史列表那一行也带着脉动点，再来一条横幅是重复的。
   */
  if (result.data.building) {
    historyLog.value = ''
    return
  }
  if (follow.value) void nextTick().then(scrollToBottom)
}

/** 历史列表里的一次构建，结果对应的文字色。 */
function historyTone(item: JenkinsBuild): string {
  if (item.building) return 'ok'
  return resultTone(item.result)
}

/** 相对时间：今天只显示时分，更早显示日期。 */
function historyTime(ts: number): string {
  if (!ts) return '—'
  const date = new Date(ts)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  const pad = (n: number): string => String(n).padStart(2, '0')
  if (sameDay) return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/* ---------- 构建 ---------- */

function isChecked(name: string): boolean {
  return values.value[name] === 'true'
}

/** choice 类参数的候选。 */
function choicesOf(param: JenkinsParam): { value: string; label: string }[] {
  return param.choices.map((choice) => ({ value: choice, label: choice }))
}

function toggle(name: string, checked: boolean): void {
  values.value[name] = checked ? 'true' : 'false'
}

async function start(): Promise<void> {
  const job = selected.value
  if (!job || building.value) return
  building.value = true
  error.value = null
  notice.value = null
  logText.value = ''
  // 自己点了构建，视线应该回到实时日志
  logTab.value = 'live'
  viewingNumber.value = null
  historyLog.value = ''
  historyState.value = null
  follow.value = true

  // values 是 Vue 的响应式对象（Proxy），直接过 IPC 会抛
  // 「An object could not be cloned」——结构化克隆不认 Proxy，必须先摊平。
  const payload = { ...values.value }
  const result = await window.toolset.jenkinsBuild(activeId.value, job.url, payload)
  building.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  buildState.value = result.data
  watching.value = true
  startTicker()
}

async function stopWatching(): Promise<void> {
  const job = selected.value
  if (!job) return
  await window.toolset.jenkinsStopWatch(activeId.value, job.url)
  watching.value = false
  stopTicker()
}

async function abortBuild(): Promise<void> {
  const job = selected.value
  const state = buildState.value
  if (!job || !state?.number) return
  const result = await window.toolset.jenkinsAbort(activeId.value, job.url, state.number)
  if (!result.ok) error.value = result.error
  else notice.value = `已请求中止 #${state.number}`
}

/**
 * 跟进一个不是自己触发的构建。
 *
 * 列表里看到「构建中」但没有本地循环时用 —— 比如同事刚点了构建，
 * 你也想看进度和日志。走 jenkinsWatch 从构建号跟起，不排队阶段。
 */
async function followRemote(number: number): Promise<void> {
  const job = selected.value
  if (!job) return
  error.value = null
  logText.value = ''
  logTab.value = 'live'
  viewingNumber.value = null
  historyLog.value = ''
  historyState.value = null
  follow.value = true
  const result = await window.toolset.jenkinsWatch(activeId.value, job.url, number)
  if (!result.ok) {
    error.value = result.error
    return
  }
  watching.value = true
  startTicker()
}

/**
 * 清掉日志里的控制噪声。
 *
 * 真实 Jenkins 的 console 输出带三类东西，直接显示是乱码：
 *   1. AnsiColor 插件的 `\x1b[8mha:////...` 隐藏前缀（一段混淆的哈希）
 *   2. 普通 ANSI 颜色转义 `\x1b[1;34m`
 *   3. 回车覆盖 `\r` —— 进度条会把自己反复重画，留下大量残片
 *
 * 只做清理，不做渲染：日志是用来读的，不是用来炫的。
 */
function cleanLog(chunk: string): string {
  // 用 \u001b 转义而不是字面 ESC，编辑器里看得见。
  const ESC = '\u001b'
  return (
    chunk
      // AnsiColor 的隐藏段：ESC[8m 到 ESC[0m 之间的东西，整段丢掉
      .replace(new RegExp(`${ESC}\\[8m[\\s\\S]*?${ESC}\\[0m`, 'g'), '')
      // 其余 ANSI 转义（颜色、光标移动）
      .replace(new RegExp(`${ESC}\\[[0-9;]*[A-Za-z]`, 'g'), '')
      // 进度条靠 \r 覆盖同一行，只留最后一次
      .replace(/^.*\r(?=\S)/gm, '')
  )
}

function scrollToBottom(): void {
  const box = logBox.value
  if (!box) return
  box.scrollTop = box.scrollHeight
}

function onLogScroll(): void {
  const box = logBox.value
  if (!box) return
  // 离底 24px 内算「在看最新」，否则视为用户往回翻。
  follow.value = box.scrollHeight - box.scrollTop - box.clientHeight < 24
}

/** 点「回到最新」：恢复跟随并立刻贴底。 */
function resumeFollow(): void {
  follow.value = true
  void nextTick().then(scrollToBottom)
}

async function appendLog(chunk: string, reset: boolean): Promise<void> {
  // 直接拼字符串，不按 \n 切行：一个 chunk 可能停在半行中间，
  // 切开再拼会在边界处硬生生断行。
  if (reset) logText.value = ''
  logText.value += cleanLog(chunk)
  // 构建日志可以几万行，超过就砍掉头部，界面不会因为 DOM 太大而卡。
  if (logText.value.length > 400_000) {
    logText.value = logText.value.slice(-400_000)
  }
  if (!follow.value) return
  await nextTick()
  scrollToBottom()
}

/* ---------- 展示辅助 ---------- */

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '—'
  const total = Math.round(ms / 1000)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return mins > 0 ? `${mins} 分 ${secs} 秒` : `${secs} 秒`
}

/** Jenkins 的 color 是 blue / blue_anime / red / greyed / disabled 这一套。 */
function dotOf(job: JenkinsJob): string {
  // 正在构建时优先级最高：脉动圆点比静态色点更该被看见。
  if (job.building) return 'busy'
  const color = job.color.replace(/_anime$/, '')
  if (color === 'blue') return 'ok'
  if (color === 'red') return 'danger'
  if (color === 'yellow') return 'warn'
  if (color === 'disabled' || color === 'aborted') return 'muted'
  return 'muted'
}

/** 上一次构建结果对应的文字色。 */
function resultTone(result: string | null): string {
  if (result === 'SUCCESS') return 'ok'
  if (result === 'UNSTABLE') return 'warn'
  if (result === 'ABORTED') return 'muted'
  if (result) return 'danger'
  return 'muted'
}

const phaseLabel = computed(() => {
  const state = buildState.value
  if (!state) return ''
  if (state.phase === 'queue') return '排队中'
  if (state.phase === 'running') return `构建中 #${state.number ?? '?'}`
  if (state.phase === 'done') return `成功 #${state.number ?? '?'}`
  if (state.phase === 'failed') return `未成功 #${state.number ?? '?'}`
  return ''
})

async function switchInstance(next: string): Promise<void> {
  if (next === activeId.value) return
  // 旧实例的循环留着不动：它可能正在构建，切回去还要看日志。
  // 主进程按「实例 + job」存，不切也不冲突。
  watching.value = false
  stopTicker()
  activeId.value = next
}

watch(activeId, () => {
  trail.value = []
  jobs.value = []
  selected.value = null
  params.value = []
  values.value = {}
  buildState.value = null
  logText.value = ''
  logTab.value = 'live'
  history.value = []
  viewingNumber.value = null
  historyLog.value = ''
  historyState.value = null
  keyword.value = ''
  hits.value = []
  notice.value = null
  error.value = null
  void loadJobs()
})

onMounted(() => {
  stopBuild = window.toolset.onJenkinsBuild((event) => {
    if (event.instanceId !== activeId.value) return

    /*
     * 列表里的「构建中」标记跟着事件走，不管当前选中哪个 job。
     * 这样切到别的 job 时，左边照样能看出哪个还在跑。
     */
    syncJobBuilding(event.jobUrl, event.state)

    if (event.jobUrl.replace(/\/+$/, '') !== selected.value?.url.replace(/\/+$/, '')) return
    buildState.value = event.state
    if (event.state.phase === 'done' || event.state.phase === 'failed') {
      watching.value = false
      stopTicker()
    }
    // 历史列表里那一行的「构建中」也跟着走，不用等下次刷新列表
    syncHistoryBuilding(event.state)
  })
  stopLog = window.toolset.onJenkinsLog((event) => {
    if (event.instanceId !== activeId.value) return
    if (event.jobUrl.replace(/\/+$/, '') !== selected.value?.url.replace(/\/+$/, '')) return
    /*
     * 日志只属于实时跟进的那次构建。
     *
     * 历史构建的日志是一次性读完的静态内容，不会走这条通道。
     * 所以这里不用管当前在哪个 tab：在历史 tab 里时实时日志照旧
     * 攒进 logText，切回「当前」就能看到完整的一份。
     */
    void appendLog(event.chunk, event.reset)
  })
  void loadInstances()
  startAutoRefresh()
})

/** 把事件里的构建状态同步到历史列表，让那一行的「构建中」实时更新。 */
function syncHistoryBuilding(state: JenkinsBuildState): void {
  if (state.number === null) return
  const item = history.value.find((entry) => entry.number === state.number)
  if (!item) return
  const building = state.phase === 'queue' || state.phase === 'running'
  item.building = building
  if (state.result !== null) item.result = state.result
  if (state.durationMs !== null) item.durationMs = state.durationMs
}

/** 把事件里的构建状态同步到列表项，保证左栏的标记不过期。 */
function syncJobBuilding(jobUrl: string, state: JenkinsBuildState): void {
  const key = jobUrl.replace(/\/+$/, '')
  const building = state.phase === 'queue' || state.phase === 'running'
  for (const job of jobs.value) {
    if (job.url.replace(/\/+$/, '') !== key) continue
    job.building = building
    if (state.number !== null) job.lastNumber = state.number
    if (state.result !== null) job.lastResult = state.result
  }
  for (const job of hits.value) {
    if (job.url.replace(/\/+$/, '') !== key) continue
    job.building = building
    if (state.number !== null) job.lastNumber = state.number
    if (state.result !== null) job.lastResult = state.result
  }
}

onUnmounted(() => {
  stopBuild?.()
  stopLog?.()
  stopTicker()
  stopAutoRefresh()
  if (searchTimer !== undefined) window.clearTimeout(searchTimer)
  /*
   * 页面卸载时也不停跟进循环。
   *
   * 循环活在主进程里，切到别的工具页再回来，构建还在跑、日志还在攒，
   * 回来用 jenkinsRestore 接上。停掉才是丢通知的原因。
   */
})
</script>

<template>
  <section class="jroot">
    <!-- 顶栏：页头统一样式，右侧放实例切换与设置 -->
    <PageHead icon="jenkins" title="Jenkins" :sub="active?.url ?? '还没有配置实例'">
      <template #actions>
        <SearchSelect
          v-if="instances.length > 0"
          :model-value="activeId"
          :options="instanceOptions"
          :min-width="150"
          class="jselect"
          @update:model-value="switchInstance"
        />
        <button
          v-if="active"
          class="texty"
          type="button"
          :disabled="testing"
          @click="testConnection"
        >
          {{ testing ? '测试中' : '测试连接' }}
        </button>
        <button class="texty" type="button" @click="settingsOpen = !settingsOpen">
          {{ settingsOpen ? '收起设置' : '设置' }}
        </button>
      </template>
    </PageHead>

    <!-- 设置：实例列表，编辑就地展开在该行下方 -->
    <div v-if="settingsOpen" class="jpanel">
      <div class="toolbar jtoolbar">
        <button class="ghost primary" type="button" @click="openForm()">新增实例</button>
        <span v-if="instances.length > 0" class="meta">共 {{ instances.length }} 个</span>
        <button
          class="texty"
          type="button"
          :disabled="jobsLoading"
          @click="loadJobs(trail.at(-1)?.url)"
        >
          {{ jobsLoading ? '读取中' : '刷新 job' }}
        </button>
      </div>

      <!--
        行内就地编辑：每个实例一行，点「编辑」在**该行下方**展开表单。
        新增时没有现成行，所以在列表末尾追加草稿行 —— 与数据库页同一套交互。
      -->
      <div v-if="instances.length > 0 || formOpen" class="jinst-list">
        <div v-for="item in instances" :key="item.id" class="jinst-block">
          <div class="jinst" :class="{ editing: editingId === item.id }">
            <span class="jinst-name">{{ item.name }}</span>
            <span v-if="item.id === activeId" class="jinst-badge">当前</span>
            <span class="jinst-url">{{ item.url }}</span>
            <span v-if="item.username" class="jinst-meta">{{ item.username }}</span>
            <span v-if="!item.hasToken" class="jinst-meta warn">未存 Token</span>
            <button class="texty" type="button" :disabled="formBusy" @click="openForm(item)">
              {{ editingId === item.id ? '收起' : '编辑' }}
            </button>
            <button
              class="texty danger"
              type="button"
              :disabled="formBusy"
              @click="removeInstance(item)"
            >
              删除
            </button>
          </div>

          <JenkinsForm
            v-if="editingId === item.id && formOpen"
            :model-value="form"
            editing
            :busy="formBusy"
            :error="formError"
            @update:model-value="(value) => (form = value)"
            @save="saveInstance"
            @cancel="closeForm"
          />
        </div>

        <!-- 新增：列表末尾的草稿行 -->
        <div v-if="formOpen && !editingId" class="jinst-block">
          <div class="jinst draft">
            <span class="jinst-name">{{ form.name.trim() || '新实例' }}</span>
            <span class="jinst-url">{{ form.url || '（还没填地址）' }}</span>
            <span class="meta">未保存</span>
          </div>
          <JenkinsForm
            :model-value="form"
            :editing="false"
            :busy="formBusy"
            :error="formError"
            @update:model-value="(value) => (form = value)"
            @save="saveInstance"
            @cancel="closeForm"
          />
        </div>
      </div>

      <p class="hint">
        Jenkins 2.129 之后不接受登录密码做 API 认证，必须用个人设置里生成的 Token。Token
        加密存在本机，只留在主进程里。
      </p>
    </div>

    <p v-if="notice" class="notice jnotice">{{ notice }}</p>
    <p v-if="error" class="notice danger jnotice">{{ error }}</p>

    <!-- 没有实例时的引导 -->
    <div v-if="instances.length === 0 && !formOpen" class="guide">
      <h2>还没有配置 Jenkins</h2>
      <ol>
        <li>
          在 Jenkins 右上角点自己的名字 → <code>Configure</code> →
          <code>API Token</code>，新增一个。
        </li>
        <li>点下面的「添加实例」，填地址、用户名和刚生成的 Token。</li>
        <li>
          内网用自签证书时，勾上「允许自签证书」——只对这一个主机名放行，别的站点仍走系统校验。
        </li>
      </ol>
      <div class="toolbar">
        <button class="ghost primary" type="button" @click="openForm()">添加实例</button>
      </div>
    </div>

    <!-- 主区：左列表，右构建 -->
    <div v-else class="jbody">
      <!-- 左栏：job 列表 -->
      <aside class="jlist">
        <div class="jsearch">
          <input
            v-model="keyword"
            class="ctl-sm ctl-deep"
            type="text"
            placeholder="搜 job 名，跨层级"
            @input="onKeywordInput"
          />
          <span v-if="searching" class="jsearch-state">搜索中</span>
          <button v-else-if="inSearchMode" class="texty" type="button" @click="clearSearch">
            清除
          </button>
        </div>

        <!-- 浏览模式：面包屑；搜索模式：结果说明 -->
        <div v-if="inSearchMode" class="jcrumb">
          <span class="jcrumb-meta">
            {{ hits.length }} 个结果<template v-if="searchTruncated">
              （扫了 {{ searchVisited }} 个文件夹，到上限了，可能不全）</template
            >
          </span>
        </div>
        <div v-else class="jcrumb">
          <button class="texty" type="button" @click="backTo(0)">根目录</button>
          <template v-for="(step, index) in trail" :key="step.url">
            <span class="jsep">/</span>
            <button class="texty" type="button" @click="backTo(index + 1)">{{ step.name }}</button>
          </template>
        </div>

        <div class="jscroll">
          <p v-if="jobsLoading || searching" class="empty">正在读取…</p>
          <p v-else-if="listedJobs.length === 0" class="empty">
            {{ inSearchMode ? '没有匹配的 job' : '这一层没有条目' }}
          </p>
          <button
            v-for="job in listedJobs"
            :key="job.url"
            class="jitem"
            type="button"
            :class="{ active: selected?.url === job.url }"
            :title="job.path"
            @click="pickJob(job)"
          >
            <span class="jdot" :class="dotOf(job)"></span>
            <span class="jitem-text">
              <b>{{ job.name }}</b>
              <span v-if="inSearchMode" class="jitem-path">{{ job.path }}</span>
              <span v-else-if="job.folder" class="jitem-path">文件夹</span>
            </span>
            <!-- 正在被别人构建：脉动圆点 + 文案，一眼看出这个 job 现在忙着 -->
            <span v-if="job.building" class="jbusy" title="正在构建">
              <span class="jbusy-dot"></span>构建中
            </span>
            <span v-else-if="job.lastNumber" class="jlast" :class="resultTone(job.lastResult)">
              #{{ job.lastNumber }}
            </span>
            <span class="jitem-act">{{ job.folder ? '进入' : '选择' }}</span>
          </button>
        </div>
      </aside>

      <!-- 右栏：构建面板 -->
      <main class="jbuild">
        <div v-if="!selected" class="jplaceholder">
          <p>从左边选一个 job</p>
          <p class="hint">不记得在哪个文件夹里，就在搜索框输名字，会跨层级找。</p>
        </div>

        <template v-else>
          <div class="jbuild-head">
            <h2>{{ selected.name }}</h2>
            <span
              v-if="phaseLabel"
              class="badge"
              :class="{ danger: buildState?.phase === 'failed' }"
            >
              {{ phaseLabel }}
            </span>
          </div>

          <!-- 参数 -->
          <p v-if="paramsLoading" class="empty">正在读参数…</p>
          <p v-else-if="params.length === 0" class="hint">这个 job 没有参数。</p>
          <div v-else class="inline-fields jparams">
            <div
              v-for="param in params"
              :key="param.name"
              class="field"
              :class="{ wide: param.kind === 'text' }"
            >
              <span :title="param.type">{{ param.name }}</span>
              <SearchSelect
                v-if="param.kind === 'choice'"
                :model-value="values[param.name] ?? ''"
                :options="choicesOf(param)"
                :min-width="140"
                :disabled="running"
                @update:model-value="(value: string) => (values[param.name] = value)"
              />
              <label v-else-if="param.kind === 'boolean'" class="checkline">
                <input
                  type="checkbox"
                  :checked="isChecked(param.name)"
                  :disabled="running"
                  @change="toggle(param.name, ($event.target as HTMLInputElement).checked)"
                />
                勾选表示 true
              </label>
              <input
                v-else
                v-model="values[param.name]"
                :type="param.kind === 'password' ? 'password' : 'text'"
                :disabled="running"
              />
              <span v-if="param.description" class="hint">{{ param.description }}</span>
            </div>
          </div>

          <!-- 操作 -->
          <div class="toolbar jtoolbar">
            <button
              class="ghost primary"
              type="button"
              :disabled="building || running"
              @click="start"
            >
              {{ building ? '正在触发' : '开始构建' }}
            </button>
            <button v-if="watching" class="texty" type="button" @click="stopWatching">
              停止跟进
            </button>
            <button
              v-if="activeBuild && buildState?.number"
              class="ghost danger"
              type="button"
              @click="abortBuild"
            >
              中止构建
            </button>
            <!-- 自己没在跟但 Jenkins 上有构建：说明是别人触发的，给个「跟一下」 -->
            <button
              v-else-if="!watching && selectedBuilding && selectedBuildingNumber"
              class="texty"
              type="button"
              @click="followRemote(selectedBuildingNumber)"
            >
              跟进 #{{ selectedBuildingNumber }}
            </button>
          </div>

          <!-- 进度 -->
          <div v-if="shownState" class="jstate">
            <span v-if="shownState.number" class="jstate-k">#{{ shownState.number }}</span>
            <span v-if="shownState.phase === 'queue'" class="jstate-v">
              排队中：{{ shownState.queueWhy ?? '等待中' }}
            </span>
            <span v-else-if="logTab === 'history'" class="jstate-v">
              已完成 · 耗时 {{ formatDuration(shownState.durationMs) }}
            </span>
            <span v-else class="jstate-v">
              已用 {{ formatDuration(shownDuration)
              }}<template v-if="shownState.estimatedMs">
                / 预计 {{ formatDuration(shownState.estimatedMs) }}</template
              >
            </span>
            <span v-if="shownState.error" class="jstate-v danger-text">{{ shownState.error }}</span>
          </div>

          <!-- 日志：当前构建 / 历史构建，共用同一个日志框 -->
          <div class="jlog-wrap">
            <div class="jlog-tabs">
              <button
                class="jlog-tab"
                type="button"
                :class="{ on: logTab === 'live' }"
                @click="switchLogTab('live')"
              >
                当前
                <span v-if="running" class="jmeta">实时</span>
              </button>
              <button
                class="jlog-tab"
                type="button"
                :class="{ on: logTab === 'history' }"
                @click="switchLogTab('history')"
              >
                历史
                <span v-if="history.length" class="jmeta">{{ history.length }}</span>
              </button>
              <button
                v-if="!follow && shownLog"
                class="texty jlog-latest"
                type="button"
                @click="resumeFollow"
              >
                回到最新
              </button>
            </div>

            <!-- 历史：最近构建列表 -->
            <div v-if="logTab === 'history'" class="jhistory">
              <p v-if="historyLoading" class="empty">正在读取…</p>
              <p v-else-if="history.length === 0" class="empty">这个 job 还没有构建记录</p>
              <button
                v-for="item in history"
                :key="item.number"
                class="jbuild-row"
                type="button"
                :class="{ on: viewingNumber === item.number }"
                @click="openBuild(item.number)"
              >
                <span class="jbuild-no" :class="historyTone(item)">#{{ item.number }}</span>
                <span class="jbuild-result" :class="historyTone(item)">
                  {{ item.building ? '构建中' : (item.result ?? '—') }}
                </span>
                <span class="jbuild-dur">{{ formatDuration(item.durationMs) }}</span>
                <span class="jbuild-time">{{ historyTime(item.timestamp) }}</span>
                <span v-if="historyLoadingId === item.number" class="jbuild-loading">…</span>
                <span v-else-if="isHistoryRunning(item)" class="jbusy-dot" aria-hidden="true" />
              </button>
            </div>

            <!-- 日志区始终留在 DOM 里：切记录时不清空，避免整块闪一下 -->
            <pre v-if="shownLog" ref="logBox" class="log jlog" @scroll="onLogScroll">{{
              shownLog
            }}</pre>
            <p v-else class="empty">{{ logEmptyText }}</p>
            <!-- 换记录时旧日志还在，给一条细提示说明正在读新的那份 -->
            <p v-if="shownLog && historyLoadingId !== null" class="jlog-loading">
              正在读取 #{{ historyLoadingId }} 的日志…
            </p>
          </div>
        </template>
      </main>
    </div>
  </section>
</template>

<style scoped>
/* ============================================================
   整页布局：顶栏 + 主区（左列表 / 右构建）
   ------------------------------------------------------------
   用 grid 而不是 flex 堆叠：主区要吃掉剩下的全部高度，
   内部两栏各自滚动，页面本身不滚 —— 不然日志一长，
   job 列表就被顶到看不见的地方去了。
   ============================================================ */
.jroot {
  display: flex;
  flex-direction: column;
  /*
   * 铺满 .content 的整个 padding box（它已经是 position: relative）。
   * 用绝对定位而不是 height:100%：.content 带着 4px/28px/40px 的页面 padding，
   * 百分比高度算不到那里，负 margin 又要跟着 padding 一起改，容易失配。
   */
  position: absolute;
  inset: 0;
  padding: 4px 28px 16px;
  min-height: 0;
  gap: 8px;
}

/*
 * 页头自己带下边距（.page-head 的 padding-bottom），
 * 这里再让 gap 生效就多出一截，压掉。
 */
.jroot > .page-head {
  padding-bottom: 4px;
}

/* ---------- 页头 ---------- */

/* 页头里的实例下拉：页头是统一样式，这里只约束下拉宽度 */
.jselect {
  max-width: 180px;
}

/* ---------- 设置面板 ---------- */

.jpanel {
  flex: none;
  padding: 2px 0 10px;
  border-bottom: 1px solid var(--line);
}

.jpanel .toolbar,
.jtoolbar {
  margin: 0 0 10px;
}

.jpanel .hint {
  margin: 0;
}

/* 实例列表：每行可展开编辑 */
.jinst-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
  overflow: hidden;
}

/* 一个实例：行 + 它下面可能展开的表单 */
.jinst-block {
  display: flex;
  flex-direction: column;
}

.jinst-block + .jinst-block {
  border-top: 1px solid rgba(255, 255, 255, 0.05);
}

.jinst {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: var(--row-pad-y) 12px;
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  transition: background 0.12s;
}

.jinst:hover {
  background: rgba(255, 255, 255, 0.03);
}

/* 正在编辑的那一行：左侧青色竖条，和展开的表单连成一块 */
.jinst.editing {
  background: rgba(34, 211, 238, 0.07);
  box-shadow: inset 2px 0 0 var(--ok);
}

/* 新增时的草稿行：压暗 + 斜体，表示还没落盘 */
.jinst.draft {
  background: rgba(255, 255, 255, 0.02);
}

.jinst.draft .jinst-name {
  color: var(--muted);
  font-style: italic;
}

.jinst-name {
  flex: none;
  color: var(--ink);
  font-weight: 700;
}

.jinst-badge {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(34, 211, 238, 0.16);
  color: var(--accent);
  font-size: var(--fs-caption);
  font-weight: 700;
}

.jinst-url {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jinst-meta {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.jinst-meta.warn {
  color: var(--warn);
}

.jnotice {
  flex: none;
  margin: 0;
}

/* ---------- 主区 ---------- */

.jbody {
  display: grid;
  grid-template-columns: 290px minmax(0, 1fr);
  gap: 14px;
  flex: 1;
  min-height: 0;
}

/* ---------- 左栏 ---------- */

.jlist {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
  overflow: hidden;
}

.jsearch {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
  padding: 9px 10px;
  border-bottom: 1px solid var(--line);
}

.jsearch input {
  flex: 1;
  min-width: 0;
}

.jsearch-state {
  color: var(--faint);
  font-size: var(--fs-caption);
  white-space: nowrap;
}

.jcrumb {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 1px;
  flex: none;
  padding: 7px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
  font-size: var(--fs-meta);
  line-height: 1.4;
}

.jcrumb .texty {
  height: 20px;
  padding: 0 4px;
  font-size: var(--fs-meta);
}

.jcrumb-meta {
  color: var(--faint);
  font-size: var(--fs-caption);
}

.jsep {
  color: var(--dim);
}

.jscroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 4px;
}

/* 列表项：整行可点，比「一行 + 右侧按钮」省一次精确点击 */
.jitem {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border-radius: 7px;
  color: var(--muted);
  font-size: var(--fs-body);
  text-align: left;
  transition: background 0.12s;
}

.jitem:hover {
  background: rgba(255, 255, 255, 0.05);
}

.jitem.active {
  background: rgba(34, 211, 238, 0.1);
  color: var(--ink);
}

.jitem-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow: hidden;
}

.jitem-text b {
  font-weight: 600;
  color: inherit;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jitem-path {
  /* 搜索结果的层级路径要能看清：原来 10px + --dim 在暗底上几乎糊成一片。
     现在统一到 caption 档，颜色用 --faint 和正文拉开。 */
  color: var(--faint);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jitem-act {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
  opacity: 0;
  transition: opacity 0.12s;
}

.jitem:hover .jitem-act,
.jitem.active .jitem-act {
  opacity: 1;
}

/* 「构建中」标记：脉动圆点 + 文字，比静态色点更容易在列表里被扫到 */
.jbusy {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(34, 211, 238, 0.14);
  color: var(--accent);
  font-size: var(--fs-caption);
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}

.jbusy-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: currentColor;
  animation: jpulse 1.4s ease-in-out infinite;
}

@keyframes jpulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.75);
  }
}

/* 上一次构建的号，颜色表示结果 */
.jlast {
  flex: none;
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
  color: var(--faint);
}

.jlast.ok {
  color: var(--ok-ink);
}

.jlast.warn {
  color: var(--warn);
}

.jlast.danger {
  color: var(--danger);
}

/* ---------- 右栏 ---------- */

.jbuild {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  padding-right: 2px;
}

.jplaceholder {
  margin: auto;
  text-align: center;
  color: var(--dim);
  font-size: var(--fs-meta);
}

.jplaceholder .hint {
  margin-top: 6px;
}

.jbuild-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  margin-bottom: 12px;
}

.jbuild-head h2 {
  font-size: var(--fs-title);
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--ink);
  word-break: break-all;
}

.jparams {
  margin: 0 0 4px;
}

/* 进度条：一行，不占卡片位 */
.jstate {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 9px;
  flex: none;
  margin: 0 0 12px;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: rgba(255, 255, 255, 0.035);
  font-size: var(--fs-meta);
}

.jstate-k {
  font-variant-numeric: tabular-nums;
  font-weight: 800;
  color: var(--accent);
}

.jstate-v {
  color: var(--muted);
}

/* 日志区：吃掉右栏剩余高度，且自己滚动 */
.jlog-wrap {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 180px;
}

/* 日志区 tab：当前 / 历史 */
.jlog-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 8px;
}

.jlog-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border-radius: 6px;
  color: var(--faint);
  font-size: var(--fs-ctl);
  font-weight: 600;
  transition:
    background 0.15s,
    color 0.15s;
}

.jlog-tab:hover {
  color: var(--muted);
  background: rgba(255, 255, 255, 0.04);
}

.jlog-tab.on {
  background: rgba(34, 211, 238, 0.12);
  color: var(--accent);
}

/* 「回到最新」靠右，只在往上翻过之后出现 */
.jlog-latest {
  margin-left: auto;
}

/* 历史构建列表 */
.jhistory {
  flex: none;
  max-height: 34%;
  overflow-y: auto;
  margin-bottom: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: rgba(0, 0, 0, 0.22);
}

.jbuild-row {
  display: grid;
  grid-template-columns: 54px 1fr 76px 92px 12px;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  color: var(--muted);
  font-size: var(--fs-body);
  text-align: left;
  transition: background 0.12s;
}

.jbuild-row:last-child {
  border-bottom: 0;
}

.jbuild-row:hover {
  background: rgba(255, 255, 255, 0.04);
}

.jbuild-row.on {
  background: rgba(34, 211, 238, 0.1);
}

.jbuild-no {
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  color: var(--faint);
}

.jbuild-result {
  overflow: hidden;
  font-size: var(--fs-meta);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jbuild-dur,
.jbuild-time {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-variant-numeric: tabular-nums;
}

.jbuild-time {
  text-align: right;
}

.jbuild-no.ok,
.jbuild-result.ok {
  color: var(--ok-ink);
}

.jbuild-no.warn,
.jbuild-result.warn {
  color: var(--warn);
}

.jbuild-no.danger,
.jbuild-result.danger {
  color: var(--danger);
}

.jbuild-no.muted,
.jbuild-result.muted {
  color: var(--faint);
}

.jbuild-loading {
  color: var(--accent);
  font-size: var(--fs-caption);
}

/* 换记录时的细提示：旧日志还在屏幕上，说明正在读新的那份 */
.jlog-loading {
  flex: none;
  margin: 6px 0 0;
  color: var(--accent);
  font-size: var(--fs-caption);
}

.jmeta {
  margin-left: 7px;
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 500;
  letter-spacing: 0;
  text-transform: none;
}

.jlog {
  flex: 1;
  min-height: 0;
  max-height: none;
  margin: 0;
}

/* 状态点：Jenkins 的 color 字段映射成四种颜色 */
.jdot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--dim);
}

.jdot.ok {
  background: #22d3ee;
  box-shadow: 0 0 7px rgba(34, 211, 238, 0.55);
}

.jdot.danger {
  background: #f43f5e;
  box-shadow: 0 0 7px rgba(244, 63, 94, 0.45);
}

.jdot.warn {
  background: #f59e0b;
}

/* 正在构建：圆点自己脉动，和「构建中」徽标同步 */
.jdot.busy {
  background: #22d3ee;
  box-shadow: 0 0 9px rgba(34, 211, 238, 0.8);
  animation: jpulse 1.4s ease-in-out infinite;
}
</style>
