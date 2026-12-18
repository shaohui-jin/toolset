<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  JenkinsBuildState,
  JenkinsInstance,
  JenkinsJob,
  JenkinsJobHit,
  JenkinsParam
} from '../../../shared/contract'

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

function openForm(instance?: JenkinsInstance): void {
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
  settingsOpen.value = true
}

function closeForm(): void {
  formOpen.value = false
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
  formOpen.value = false
  settingsOpen.value = false
  notice.value = `已保存「${form.value.name}」`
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

/* ---------- 构建 ---------- */

function isChecked(name: string): boolean {
  return values.value[name] === 'true'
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
  })
  stopLog = window.toolset.onJenkinsLog((event) => {
    if (event.instanceId !== activeId.value) return
    if (event.jobUrl.replace(/\/+$/, '') !== selected.value?.url.replace(/\/+$/, '')) return
    void appendLog(event.chunk, event.reset)
  })
  void loadInstances()
  startAutoRefresh()
})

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
    <!-- 顶栏：实例 + 操作。压成一行，不占卡片位。 -->
    <header class="jhead">
      <div class="jhead-id">
        <b>{{ active?.name ?? 'Jenkins' }}</b>
        <span class="jurl">{{ active?.url ?? '还没有配置实例' }}</span>
      </div>
      <div class="jhead-act">
        <select
          v-if="instances.length > 0"
          class="jselect ctl-sm"
          :value="activeId"
          @change="switchInstance(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="item in instances" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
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
      </div>
    </header>

    <!-- 设置：平时收起，展开才占地方 -->
    <div v-if="settingsOpen" class="jpanel">
      <div class="toolbar jtoolbar">
        <button class="ghost" type="button" @click="openForm(active ?? undefined)">编辑</button>
        <button class="ghost" type="button" @click="openForm()">新增</button>
        <button
          v-if="active"
          class="texty danger"
          type="button"
          :disabled="formBusy"
          @click="removeInstance(active)"
        >
          删除
        </button>
        <button
          class="texty"
          type="button"
          :disabled="jobsLoading"
          @click="loadJobs(trail.at(-1)?.url)"
        >
          {{ jobsLoading ? '读取中' : '刷新 job' }}
        </button>
      </div>

      <div v-if="formOpen" class="jform">
        <div class="inline-fields">
          <label class="field">
            <span>名称</span>
            <input
              v-model="form.name"
              type="text"
              placeholder="例如：公司 CI"
              :disabled="formBusy"
            />
          </label>
          <label class="field wide">
            <span>地址</span>
            <input
              v-model="form.url"
              type="text"
              placeholder="https://jenkins.example.com"
              :disabled="formBusy"
            />
          </label>
          <label class="field">
            <span>用户名</span>
            <input v-model="form.username" type="text" :disabled="formBusy" />
          </label>
          <label class="field wide">
            <span>API Token</span>
            <input
              v-model="form.token"
              type="password"
              :placeholder="editingId ? '留空表示沿用已保存的' : '在个人设置里生成'"
              :disabled="formBusy"
            />
          </label>
        </div>
        <label class="checkline jform-check">
          <input
            type="checkbox"
            :checked="form.allowInsecureTls"
            :disabled="formBusy"
            @change="form.allowInsecureTls = ($event.target as HTMLInputElement).checked"
          />
          允许这个主机的自签证书
        </label>
        <p v-if="formError" class="notice danger">{{ formError }}</p>
        <div class="toolbar jtoolbar">
          <button class="ghost primary" type="button" :disabled="formBusy" @click="saveInstance">
            {{ formBusy ? '保存中' : '保存' }}
          </button>
          <button class="texty" type="button" :disabled="formBusy" @click="closeForm">取消</button>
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
              <select
                v-if="param.kind === 'choice'"
                v-model="values[param.name]"
                :disabled="running"
              >
                <option v-for="choice in param.choices" :key="choice" :value="choice">
                  {{ choice }}
                </option>
              </select>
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
          <div v-if="buildState" class="jstate">
            <span v-if="buildState.number" class="jstate-k">#{{ buildState.number }}</span>
            <span v-if="buildState.phase === 'queue'" class="jstate-v">
              排队中：{{ buildState.queueWhy ?? '等待中' }}
            </span>
            <span v-else class="jstate-v">
              已用 {{ formatDuration(shownDuration)
              }}<template v-if="buildState.estimatedMs">
                / 预计 {{ formatDuration(buildState.estimatedMs) }}</template
              >
            </span>
            <span v-if="buildState.error" class="jstate-v danger-text">{{ buildState.error }}</span>
          </div>

          <!-- 日志 -->
          <div class="jlog-wrap">
            <div class="jlog-head">
              <span>日志<span v-if="running" class="jmeta">实时追加</span></span>
              <button v-if="!follow && logText" class="texty" type="button" @click="resumeFollow">
                回到最新
              </button>
            </div>
            <pre v-if="logText" ref="logBox" class="log jlog" @scroll="onLogScroll">{{
              logText
            }}</pre>
            <p v-else class="empty">还没有日志。点「开始构建」后会实时出现。</p>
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
  gap: 10px;
}

/* ---------- 顶栏 ---------- */

.jhead {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
  padding-bottom: 9px;
  border-bottom: 1px solid var(--line);
}

.jhead-id {
  display: flex;
  align-items: baseline;
  gap: 9px;
  min-width: 0;
  flex: 1;
}

.jhead-id b {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--ink);
  white-space: nowrap;
}

.jurl {
  color: var(--faint);
  font-size: var(--fs-chip);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jhead-act {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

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

.jform {
  margin: 0 0 10px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.jform .inline-fields {
  margin: 0 0 10px;
}

/* 复选框一行，和上面的输入行、下面的按钮各留 10px，别一处贴一处松 */
.jform-check {
  margin: 0 0 10px;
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
  font-size: 10px;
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
  font-size: 11px;
  line-height: 1.4;
}

.jcrumb .texty {
  height: 20px;
  padding: 0 4px;
  font-size: 11px;
}

.jcrumb-meta {
  color: var(--faint);
  font-size: 10.5px;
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

.jscroll::-webkit-scrollbar {
  width: 7px;
}

.jscroll::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.13);
  border-radius: 4px;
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
  font-size: 12.5px;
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
     提到 11px 并换成 --faint，和正文拉开但不到正文的亮度。 */
  color: var(--faint);
  font-size: 11px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jitem-act {
  flex: none;
  color: var(--faint);
  font-size: 10px;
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
  font-size: 10.5px;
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
  font-size: 10.5px;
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

.jbuild::-webkit-scrollbar {
  width: 7px;
}

.jbuild::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.13);
  border-radius: 4px;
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
  font-size: 15px;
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

.jlog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex: none;
  padding-bottom: 5px;
  color: var(--faint);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.jmeta {
  margin-left: 7px;
  color: var(--faint);
  font-size: 10px;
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
