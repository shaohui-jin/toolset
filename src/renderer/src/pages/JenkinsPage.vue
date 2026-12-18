<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  JenkinsBuildState,
  JenkinsInstance,
  JenkinsJob,
  JenkinsParam
} from '../../../shared/contract'

/**
 * Jenkins：不开网页也能打包。
 *
 * 分工和其他页面一致：Token、HTTP、crumb、证书处理全在主进程，
 * 这里只负责把 Jenkins 给的 job 和参数摆成能点的东西。
 *
 * 三个取舍：
 *   1. 文件夹懒加载。大实例根目录下几百个 job，一次拉完既慢又没必要，
 *      点开文件夹才请求下一层。
 *   2. 参数表单完全由 Jenkins 的 parameterDefinitions 生成，不在页面里
 *      写死任何 job 的参数名 —— 换个 job 就换一套表单。
 *   3. 日志用「增量追加 + 用户往上滚就暂停跟随」，不然狂刷时根本看不了。
 */

/* ---------- 实例 ---------- */

const instances = ref<JenkinsInstance[]>([])
const activeId = ref('')
const active = computed(() => instances.value.find((item) => item.id === activeId.value) ?? null)

const formOpen = ref(false)
const editingId = ref('')
const form = ref({ name: '', url: '', username: '', token: '', allowInsecureTls: false })
const formBusy = ref(false)
const formError = ref<string | null>(null)

const error = ref<string | null>(null)
const notice = ref<string | null>(null)

/* ---------- job 树 ---------- */

/** 当前展开的层级路径（文件夹 URL 栈），空数组表示根。 */
const trail = ref<{ name: string; url: string }[]>([])
const jobs = ref<JenkinsJob[]>([])
const jobsLoading = ref(false)
const filter = ref('')

const visibleJobs = computed(() => {
  const keyword = filter.value.trim().toLowerCase()
  if (!keyword) return jobs.value
  return jobs.value.filter((item) => item.name.toLowerCase().includes(keyword))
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
  return elapsedMs.value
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

/* ---------- job 列表 ---------- */

async function loadJobs(folderUrl?: string): Promise<void> {
  if (!activeId.value) return
  jobsLoading.value = true
  error.value = null
  const result = await window.toolset.jenkinsJobs(activeId.value, folderUrl ?? '')
  jobsLoading.value = false
  if (!result.ok) {
    error.value = result.error
    jobs.value = []
    return
  }
  jobs.value = result.data
  notice.value =
    result.data.length === 0
      ? '这个实例下没有可见的 job，或者 Token 没有读取权限'
      : `已连接，这一层有 ${result.data.length} 个条目`
}

function enterFolder(job: JenkinsJob): void {
  trail.value.push({ name: job.name, url: job.url })
  filter.value = ''
  void loadJobs(job.url)
}

function backTo(index: number): void {
  trail.value = trail.value.slice(0, index)
  const target = trail.value.at(-1)
  filter.value = ''
  void loadJobs(target?.url)
}

async function pickJob(job: JenkinsJob): Promise<void> {
  if (job.folder) {
    enterFolder(job)
    return
  }
  // 换 job 前先停掉上一条跟进循环，否则主进程还在为一个看不见的 job 轮询。
  if (watching.value && activeId.value) {
    await window.toolset.jenkinsStopWatch(activeId.value)
  }
  selected.value = job
  params.value = []
  values.value = {}
  buildState.value = null
  logText.value = ''
  // 换了 job 就不再跟旧的构建；不停的话按钮会显示成新 job 正在跟进。
  watching.value = false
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
  await window.toolset.jenkinsStopWatch(activeId.value)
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

/* ---------- 日志 ---------- */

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
  logText.value += chunk
  // 构建日志可以几万行，超过就砍掉头部，界面不会因为 DOM 太大而卡。
  if (logText.value.length > 400_000) {
    logText.value = logText.value.slice(-400_000)
  }
  if (!follow.value) return
  await nextTick()
  scrollToBottom()
}

/* ---------- 生命周期 ---------- */

function formatDuration(ms: number | null): string {
  if (!ms || ms <= 0) return '—'
  const total = Math.round(ms / 1000)
  const mins = Math.floor(total / 60)
  const secs = total % 60
  return mins > 0 ? `${mins} 分 ${secs} 秒` : `${secs} 秒`
}

/** Jenkins 的 color 是 blue / blue_anime / red / greyed / disabled 这一套。 */
function dotOf(job: JenkinsJob): string {
  const color = job.color.replace(/_anime$/, '')
  if (color === 'blue') return 'ok'
  if (color === 'red') return 'danger'
  if (color === 'yellow') return 'warn'
  if (color === 'disabled' || color === 'aborted') return 'muted'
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
  // 先停掉旧实例的跟进循环，再切。切完再停就找不到旧 id 了。
  if (activeId.value) await window.toolset.jenkinsStopWatch(activeId.value)
  watching.value = false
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
  notice.value = null
  error.value = null
  void loadJobs()
})

onMounted(() => {
  stopBuild = window.toolset.onJenkinsBuild((event) => {
    // 只认当前选中的 job：构建中途切走时，旧构建的进度不能落到新页面上。
    if (event.instanceId !== activeId.value) return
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
})

onUnmounted(() => {
  stopBuild?.()
  stopLog?.()
  stopTicker()
  // 页面走了就别在后台继续轮询。
  if (activeId.value) void window.toolset.jenkinsStopWatch(activeId.value)
})
</script>

<template>
  <section class="page">
    <h1>Jenkins</h1>
    <p class="sub">
      选 job、填参数、点构建，进度和日志都在这里看，不用开网页。Token 加密存在本机，只留在主进程里。
    </p>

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
      <p class="paths">Jenkins 2.129 之后不再接受登录密码做 API 认证，必须用 Token。</p>
      <div class="toolbar">
        <button class="ghost primary" type="button" @click="openForm()">添加实例</button>
      </div>
    </div>

    <template v-else>
      <!-- 实例选择。没有实例时（正在新建第一个）不渲染状态卡，免得一排「—」占地方。 -->
      <template v-if="active">
        <div class="facts">
          <div class="fact">
            实例<b>{{ active.name }}</b>
          </div>
          <div class="fact wide">
            地址<b>{{ active.url }}</b>
          </div>
          <div class="fact">
            用户名<b>{{ active.username }}</b>
          </div>
          <div class="fact">
            Token<b>{{ active.hasToken ? '已保存' : '未设置' }}</b>
          </div>
        </div>
      </template>

      <div v-if="instances.length > 0" class="toolbar">
        <select
          class="jselect"
          :value="activeId"
          @change="switchInstance(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="item in instances" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
        <button class="ghost" type="button" @click="openForm(active ?? undefined)">编辑</button>
        <button class="ghost" type="button" @click="openForm()">新增</button>
        <button
          v-if="active"
          class="ghost"
          type="button"
          :disabled="testing"
          @click="testConnection"
        >
          {{ testing ? '测试中' : '测试连接' }}
        </button>
        <button v-if="active" class="texty danger" type="button" @click="removeInstance(active)">
          删除
        </button>
        <button
          class="texty"
          type="button"
          :disabled="jobsLoading"
          @click="loadJobs(trail.at(-1)?.url)"
        >
          {{ jobsLoading ? '读取中' : '刷新' }}
        </button>
      </div>

      <p v-if="notice" class="notice">{{ notice }}</p>
      <p v-if="error" class="notice danger">{{ error }}</p>

      <!-- 实例表单 -->
      <div v-if="formOpen" class="confirm">
        <p>
          <b>{{ editingId ? '编辑实例' : '添加实例' }}</b>
        </p>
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
        <label class="checkline">
          <input
            type="checkbox"
            :checked="form.allowInsecureTls"
            :disabled="formBusy"
            @change="form.allowInsecureTls = ($event.target as HTMLInputElement).checked"
          />
          允许这个主机的自签证书
        </label>
        <p v-if="formError" class="notice danger">{{ formError }}</p>
        <div class="toolbar">
          <button class="ghost primary" type="button" :disabled="formBusy" @click="saveInstance">
            {{ formBusy ? '保存中' : '保存' }}
          </button>
          <button class="texty" type="button" :disabled="formBusy" @click="closeForm">取消</button>
        </div>
      </div>

      <!-- job 列表 -->
      <h2 class="sect">
        job
        <span class="meta">
          <button class="texty" type="button" @click="backTo(0)">根目录</button>
          <template v-for="(step, index) in trail" :key="step.url">
            /
            <button class="texty" type="button" @click="backTo(index + 1)">{{ step.name }}</button>
          </template>
        </span>
      </h2>
      <div class="toolbar">
        <input v-model="filter" type="text" placeholder="按名字过滤这一层" />
      </div>

      <p v-if="jobsLoading" class="empty">正在读取…</p>
      <p v-else-if="visibleJobs.length === 0" class="empty">这一层没有可显示的条目</p>
      <div
        v-for="job in visibleJobs"
        :key="job.url"
        class="row"
        :class="{ active: selected?.url === job.url }"
      >
        <span class="jdot" :class="dotOf(job)"></span>
        <span class="rowtext">
          <b>{{ job.name }}</b>
          <span v-if="job.folder" class="rowmeta">文件夹</span>
        </span>
        <button class="texty" type="button" @click="pickJob(job)">
          {{ job.folder ? '进入' : '选择' }}
        </button>
      </div>

      <!-- 参数与构建 -->
      <template v-if="selected">
        <h2 class="sect">
          {{ selected.name }}
          <span class="meta">{{ params.length }} 个参数</span>
        </h2>
        <p v-if="paramsLoading" class="empty">正在读参数…</p>
        <p v-else-if="params.length === 0" class="hint">这个 job 没有参数，点「开始构建」即可。</p>

        <div v-else class="inline-fields">
          <div
            v-for="param in params"
            :key="param.name"
            class="field"
            :class="{ wide: param.kind === 'text' }"
          >
            <span :title="param.type">{{ param.name }}</span>
            <select v-if="param.kind === 'choice'" v-model="values[param.name]" :disabled="running">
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

        <div class="toolbar">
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
          <span v-if="phaseLabel" class="badge" :class="{ danger: buildState?.phase === 'failed' }">
            {{ phaseLabel }}
          </span>
        </div>

        <div v-if="buildState" class="facts">
          <div v-if="buildState.phase === 'queue'" class="fact wide">
            排队原因<b>{{ buildState.queueWhy ?? '等待中' }}</b>
          </div>
          <div v-if="buildState.number" class="fact">
            构建号<b>#{{ buildState.number }}</b>
          </div>
          <div v-if="buildState.phase !== 'queue'" class="fact">
            已用时<b>{{ formatDuration(shownDuration) }}</b>
          </div>
          <div v-if="buildState.estimatedMs" class="fact">
            预计总时长<b>{{ formatDuration(buildState.estimatedMs) }}</b>
          </div>
          <div v-if="buildState.error" class="fact wide">
            结果<b class="danger-text">{{ buildState.error }}</b>
          </div>
        </div>

        <template v-if="logText.length > 0">
          <h2 class="sect">日志<span v-if="running" class="meta">实时追加</span></h2>
          <p v-if="!follow" class="hint">
            已经暂停跟随（你往上翻了）。
            <button class="texty" type="button" @click="resumeFollow">回到最新</button>
          </p>
          <pre ref="logBox" class="log jlog" @scroll="onLogScroll">{{ logText }}</pre>
        </template>
      </template>
    </template>
  </section>
</template>

<style scoped>
.jselect {
  height: var(--ctl-h);
  min-width: 140px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-ctl);
  padding: 0 11px;
  background: rgba(255, 255, 255, 0.045);
  color: var(--ink);
  font-size: var(--fs-meta);
  outline: none;
}

.jselect option {
  background: #14181f;
  color: var(--ink);
}

/* 状态点：Jenkins 的 color 字段映射成四种颜色 */
.jdot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: var(--dim);
}

.jdot.ok {
  background: #22d3ee;
  box-shadow: 0 0 8px rgba(34, 211, 238, 0.6);
}

.jdot.danger {
  background: #f43f5e;
  box-shadow: 0 0 8px rgba(244, 63, 94, 0.5);
}

.jdot.warn {
  background: #f59e0b;
}

/* 日志区比通用 .log 高一些：构建日志要能同时看上下文 */
.jlog {
  max-height: 340px;
}
</style>
