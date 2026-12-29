<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  ProjectInfo,
  ProjectScan,
  RepoCheck,
  RunningProjectService
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * 项目总览：把机器上的项目摆到一屏，看状态、跑脚本。
 *
 * 和其他页面的分工：磁盘页回答「什么占了空间」，这里回答
 * 「我手头这些仓库能不能直接干活」—— 分支脏不脏、依赖装没装、
 * 用哪个包管理器、有哪些脚本可以点。
 *
 * 两个刻意的取舍：
 *   1. 打开页面只读不写。跑脚本必须是人点出来的，不能一进来就跑。
 *   2. 扫描边扫边长：扫 D:\ 这种根目录要几十秒，等全部扫完才显示
 *      等于让用户干等，所以主进程找到一个就推一个。
 */

const scan = ref<ProjectScan | null>(null)
/** 扫描过程中逐个进来的项目，扫完用 scan.items 覆盖。 */
const streaming = ref<ProjectInfo[]>([])
const scanning = ref(false)
const visitedDirs = ref(0)
const error = ref<string | null>(null)

/**
 * 左列选中的项目。
 *
 * 双栏布局里「选中看详情」和「跑脚本」是两件事：
 * 选中只决定右栏显示谁，跑脚本才需要日志区。
 */
const selected = ref<string | null>(null)
/** 左列过滤词。名字和路径都能命中，和文件搜索页的习惯一致。 */
const keyword = ref('')
const payload = inject(ToolPayloadKey, null)
const openTool = inject(OpenToolKey, null)

interface RunState {
  script: string
  lines: string[]
  done: boolean
  code: number | null
  stopped: boolean
}

/** 项目路径 -> 正在跑（或刚跑完）的脚本状态。 */
const runs = ref<Map<string, RunState>>(new Map())

/** 项目路径 -> 就绪检查结果。按需触发，不是自动跑。 */
const checks = ref<Map<string, RepoCheck>>(new Map())
const checking = ref<string | null>(null)

const projects = computed(() => scan.value?.items ?? streaming.value)

/** 右栏显示的项目。选中项被移除或还没选时落到第一个。 */
const current = computed<ProjectInfo | null>(() => {
  const list = projects.value
  if (list.length === 0) return null
  return list.find((item) => item.path === selected.value) ?? list[0]!
})

const dirtyTotal = computed(
  () => projects.value.filter((item) => (item.dirtyCount ?? 0) > 0).length
)

/** 已装依赖的项目数。只判断 node_modules 存不存在，不算体积。 */
const withDeps = computed(() => projects.value.filter((item) => item.hasDependencies).length)

const visibleProjects = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return projects.value
  return projects.value.filter(
    (item) => item.name.toLowerCase().includes(q) || item.path.toLowerCase().includes(q)
  )
})

/** 上次扫描的时间，只给个相对说法，精确到分钟没意义。 */
const scannedLabel = computed(() => {
  const at = scan.value?.scannedAt
  if (!at) return '未扫过'
  const mins = Math.floor((Date.now() - at) / 60000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  return `${Math.floor(mins / 60)} 小时前`
})

function runOf(path: string): RunState | undefined {
  return runs.value.get(path)
}

function isRunning(path: string): boolean {
  const run = runOf(path)
  return Boolean(run && !run.done)
}

/* ---------- 运行中的服务端口（来自主进程进程树） ---------- */

const services = ref<RunningProjectService[]>([])
const servicesBusy = ref(false)

/** 当前项目正在跑时，主进程返回的端口与进程数。 */
const currentService = computed<RunningProjectService | null>(() => {
  const project = current.value
  if (!project) return null
  const key = pathKey(project.path)
  return services.value.find((item) => pathKey(item.path) === key) ?? null
})

async function loadServices(): Promise<void> {
  if (servicesBusy.value) return
  servicesBusy.value = true
  try {
    const result = await window.toolset.projectsPorts()
    if (result.ok) services.value = result.data
  } catch {
    /* 端口读不到时保留上一次结果，不打断跑脚本 */
  } finally {
    servicesBusy.value = false
  }
}

function openPort(port: number): void {
  openTool?.('local', { tab: 'ports', query: String(port) })
}

function applyPayload(value: ToolPayload | null): void {
  if (!value) return
  const path = typeof value.path === 'string' ? value.path.trim() : ''
  if (!path) return
  selected.value = path
  keyword.value = ''
}

watch(
  () => payload?.value,
  (value) => applyPayload(value ?? null),
  { immediate: true }
)

/**
 * 读清单，把每个项目的当前状态读出来。
 *
 * 打开页面走这条：不扫任何目录，只看清单里已经加过什么。
 * 其他用户的机器上可能一个项目都还没加，所以不能自动去扫某个路径。
 */
async function loadProjects(): Promise<void> {
  if (scanning.value) return
  scanning.value = true
  error.value = null
  streaming.value = []
  visitedDirs.value = 0
  const result = await window.toolset.projectsScan()
  scanning.value = false
  if (result.ok) {
    scan.value = result.data
    streaming.value = []
  } else {
    error.value = result.error
  }
}

/** 重新扫描：只重读清单里各项目的状态，不发现新项目。 */
async function refreshProjects(): Promise<void> {
  if (scanning.value) return
  scanning.value = true
  error.value = null
  streaming.value = []
  visitedDirs.value = 0
  const result = await window.toolset.projectsRefresh()
  scanning.value = false
  if (result.ok) {
    scan.value = result.data
    streaming.value = []
  } else {
    error.value = result.error
  }
}

/** 加一个目录：把下面发现的项目追加进清单，已有的不重复加。 */
async function addRoot(): Promise<void> {
  if (scanning.value) return
  scanning.value = true
  error.value = null
  streaming.value = []
  visitedDirs.value = 0
  const result = await window.toolset.projectsAddRoot()
  scanning.value = false
  if (result.ok) {
    scan.value = result.data
    streaming.value = []
  } else {
    error.value = result.error
  }
}

/**
 * 路径比对键，和主进程 keyOf() 保持一致。
 *
 * Windows 路径大小写不敏感，直接字符串比会漏判，
 * 界面和主进程用的规则必须一样，否则会出现「界面删了磁盘没删」。
 */
function pathKey(path: string): string {
  return path.replace(/\//g, '\\').toLowerCase()
}

/**
 * 从清单移除一个项目。只动清单，磁盘上的文件不删。
 *
 * 主进程只返回删完的路径列表，不重读各项目状态（那要一两秒）。
 * 这里先在内存里摘掉这一条，界面立刻响应；再清掉它的展开与运行状态。
 */
async function removeProject(path: string): Promise<void> {
  if (scanning.value) return

  const target = pathKey(path)
  // 先本地摘掉，点击即生效，不等主进程。
  const before = scan.value
  if (before) {
    scan.value = {
      ...before,
      projects: before.projects.filter((item) => pathKey(item) !== target),
      items: before.items.filter((item) => pathKey(item.path) !== target)
    }
  }
  if (selected.value === path) selected.value = null
  if (runs.value.has(path)) {
    const next = new Map(runs.value)
    next.delete(path)
    runs.value = next
  }
  if (checks.value.has(path)) {
    const next = new Map(checks.value)
    next.delete(path)
    checks.value = next
  }

  const result = await window.toolset.projectsRemoveProject(path)
  if (!result.ok) {
    // 失败就回滚，避免界面和磁盘不一致。
    if (before) scan.value = before
    error.value = result.error
    return
  }
  // 用主进程返回的清单校准一次（只更新路径，不覆盖已渲染的 items）。
  if (scan.value) {
    scan.value = { ...scan.value, projects: result.data.projects }
  }
}

/**
 * 跑一个脚本。
 *
 * 输出靠主进程逐行推回来，这里只管把行追加到对应项目。
 * 长驻脚本（dev / watch）不会自己结束，所以必须给停止入口。
 */
async function runScript(project: ProjectInfo, script: string): Promise<void> {
  if (isRunning(project.path)) return
  error.value = null
  const next = new Map(runs.value)
  next.set(project.path, { script, lines: [], done: false, code: null, stopped: false })
  runs.value = next
  // 跑脚本时把右栏切到它：输出就在右栏，不切过去等于让人自己找
  selected.value = project.path
  // 给脚本一点启动时间，再读一次端口；后续由 anyRunning 的定时器补
  if (servicesDelayTimer) clearTimeout(servicesDelayTimer)
  servicesDelayTimer = setTimeout(() => {
    servicesDelayTimer = undefined
    void loadServices()
  }, 1800)

  const result = await window.toolset.projectsRun(project.path, script)
  const final = new Map(runs.value)
  const current = final.get(project.path)
  const lines = current?.lines ?? []
  if (result.ok) {
    final.set(project.path, {
      script,
      lines: result.data.stopped ? [...lines, `（已停止 ${script}）`] : lines,
      done: true,
      code: result.data.code,
      stopped: result.data.stopped
    })
  } else {
    final.set(project.path, {
      script,
      lines: [...lines, `✗ ${result.error}`],
      done: true,
      code: null,
      stopped: false
    })
  }
  runs.value = final
}

async function stopScript(project: ProjectInfo): Promise<void> {
  await window.toolset.projectsStop(project.path)
  // 进程树收掉后端口列表会变，稍等一下再读
  if (servicesDelayTimer) clearTimeout(servicesDelayTimer)
  servicesDelayTimer = setTimeout(() => {
    servicesDelayTimer = undefined
    void loadServices()
  }, 800)
}

/**
 * 跑一次就绪检查。
 *
 * 单项目按需触发：全查一遍要跑几次 node --version、git、读一堆文件，
 * 41 个项目就是几十秒。点哪个查哪个。
 */
async function checkProject(project: ProjectInfo): Promise<void> {
  if (checking.value) return
  checking.value = project.path
  error.value = null
  const result = await window.toolset.projectsCheck(project.path)
  checking.value = null
  if (!result.ok) {
    error.value = result.error
    return
  }
  const next = new Map(checks.value)
  next.set(project.path, result.data)
  checks.value = next
}

/** 检查结果里的三档计数，卡片上给一个小徽标。 */
function checkSummary(path: string): { fail: number; warn: number } | null {
  const check = checks.value.get(path)
  if (!check) return null
  return {
    fail: check.items.filter((item) => item.level === 'fail').length,
    warn: check.items.filter((item) => item.level === 'warn').length
  }
}

/**
 * 左列点击：只切右栏显示谁，不动日志区。
 *
 * 之前卡片是「点一下同时展开脚本和输出」，一屏里放不下两个，
 * 所以点开一个就得关掉另一个。双栏之后右栏只有一个，不用再互斥。
 */
function select(path: string): void {
  selected.value = path
}

/**
 * 状态归类，决定左列的状态点和右栏的徽标。
 *
 * 读不动优先于缺依赖，缺依赖优先于有改动：前一个问题不解决，
 * 后面的问题也没法验证。
 */
function stateOf(item: ProjectInfo): { dot: string; label: string } {
  if (item.problem) return { dot: 'err', label: '读不动' }
  if (!item.hasDependencies) return { dot: 'err', label: '未装依赖' }
  if ((item.dirtyCount ?? 0) > 0) return { dot: 'dirty', label: `${item.dirtyCount} 处改动` }
  return { dot: 'ok', label: '可干活' }
}

/**
 * 脚本按用途分组。
 *
 * 原来的做法是把 package.json 里所有脚本平铺成一排同款按钮，
 * build/dev/test 长得一模一样，看不出哪个是天天点的。
 * 分组之后「常跑」排第一，组内第一个给主色。
 */
function scriptGroups(item: ProjectInfo): { label: string; scripts: string[] }[] {
  const groups = [
    { label: '常跑', test: /^(dev|start|serve|watch)/, scripts: [] as string[] },
    {
      label: '构建',
      test: /^(build|clean|prebuild|prepack|prepare|pack|bundle)/,
      scripts: [] as string[]
    },
    { label: '检查', test: /^(test|lint|format|typecheck|check|tsc)/, scripts: [] as string[] },
    { label: '其它', test: /.*/, scripts: [] as string[] }
  ]
  for (const name of item.scripts) {
    // 从上往下第一个匹配的组收走，避免 test:units 同时落进两个组
    const group = groups.find((entry) => entry.test.test(name))
    group?.scripts.push(name)
  }
  return groups
    .filter((entry) => entry.scripts.length > 0)
    .map(({ label, scripts }) => ({ label, scripts }))
}

let stopOutput: (() => void) | undefined
let stopFound: (() => void) | undefined
let stopProgress: (() => void) | undefined
let servicesDelayTimer: ReturnType<typeof setTimeout> | undefined
let servicesInterval: ReturnType<typeof setInterval> | undefined

const anyRunning = computed(() => [...runs.value.values()].some((run) => !run.done))

watch(anyRunning, (running) => {
  if (running) {
    if (!servicesInterval) {
      servicesInterval = setInterval(() => {
        if (!document.hidden) void loadServices()
      }, 8000)
    }
  } else if (servicesInterval) {
    clearInterval(servicesInterval)
    servicesInterval = undefined
    void loadServices()
  }
})

onMounted(() => {
  stopOutput = window.toolset.onProjectOutput(({ path, line }) => {
    const current = runs.value.get(path)
    if (!current) return
    const next = new Map(runs.value)
    next.set(path, { ...current, lines: [...current.lines, line] })
    runs.value = next
  })

  // 边扫边插：按路径深浅排，浅的先出现，和主进程的排序规则一致。
  stopFound = window.toolset.onProjectFound((item) => {
    const list = streaming.value.filter((x) => x.path !== item.path)
    const at = list.findIndex((x) => x.depth > item.depth)
    if (at < 0) list.push(item)
    else list.splice(at, 0, item)
    streaming.value = list
  })

  stopProgress = window.toolset.onProjectProgress((count) => {
    visitedDirs.value = count
  })

  // 打开页面只读清单：不扫任何目录。其他机器上可能一个项目都还没加。
  void loadProjects()
  // 可能有之前启动还在跑的脚本：读一次端口，顺便把「运行中的服务」显示出来。
  void loadServices()
})

onUnmounted(() => {
  stopOutput?.()
  stopFound?.()
  stopProgress?.()
  if (servicesDelayTimer) clearTimeout(servicesDelayTimer)
  if (servicesInterval) clearInterval(servicesInterval)
})
</script>

<template>
  <section class="page proj-page">
    <PageHead
      icon="projects"
      title="项目"
      sub="指定几个父目录，自动找出下面的项目。只看状态、跑脚本，不动项目里的任何文件。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="scanning" @click="addRoot">
          {{ scanning ? '扫描中' : '添加目录' }}
        </button>
        <button class="ghost primary" type="button" :disabled="scanning" @click="refreshProjects()">
          重新扫描
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>

    <!-- 统计横条：原来四张 100px 高的卡压成一行，把高度让给下面的列表 -->
    <div class="proj-strip">
      <span class="k">项目</span>
      <b class="v cy">{{ projects.length }}</b>
      <span class="sep" aria-hidden="true" />
      <span class="k">待处理</span>
      <b class="v am">{{ dirtyTotal }}</b>
      <span class="sep" aria-hidden="true" />
      <span class="k">已装依赖</span>
      <b class="v vi"
        >{{ withDeps }}<small> / {{ projects.length }}</small></b
      >
      <span class="sep" aria-hidden="true" />
      <span class="k">{{ scanning ? '正在读取' : '上次刷新' }}</span>
      <b class="v plain">{{ scanning ? visitedDirs : scannedLabel }}</b>
      <span class="right">{{ scanning ? '个目录' : '刷新时间' }}</span>
    </div>

    <p v-if="!scanning && projects.length === 0" class="empty">
      还没有项目。点「添加目录」选一个放项目的位置，会自动找出里面的项目。
    </p>

    <p v-if="scan && scan.truncated" class="notice">
      目录层数较多，只扫描了前几层。把更靠里的目录单独加一次可以看全。
    </p>

    <!-- 双栏工作台：左列挑项目，右列看详情、跑脚本、读输出 -->
    <div v-if="projects.length > 0" class="proj-body">
      <aside class="proj-list">
        <input v-model="keyword" type="search" placeholder="过滤项目" />
        <div class="proj-list-scroll">
          <div v-if="visibleProjects.length === 0" class="split-empty">
            <p>没有匹配的项目</p>
            <span>换个关键词再试</span>
          </div>
          <div v-for="item in visibleProjects" :key="item.path" class="proj-item-wrap">
            <button
              class="proj-item"
              type="button"
              :class="{ 'proj-item-on': current?.path === item.path }"
              :title="item.path"
              @click="select(item.path)"
            >
              <span class="check-dot" :class="`check-${stateOf(item).dot}`" aria-hidden="true" />
              <span class="proj-item-text">
                <b>{{ item.name }}</b>
                <span class="proj-item-meta">
                  {{ item.branch ?? '非 git' }} · {{ item.packageManager }}
                </span>
              </span>
              <span v-if="isRunning(item.path)" class="spinner" aria-hidden="true" />
              <span v-else-if="(item.dirtyCount ?? 0) > 0" class="proj-item-count">
                {{ item.dirtyCount }}
              </span>
            </button>
            <button
              class="proj-item-remove"
              type="button"
              :disabled="scanning"
              :title="`从清单移除 ${item.name}（只移除条目，不删磁盘文件）`"
              @click.stop="removeProject(item.path)"
            >
              移除
            </button>
          </div>
        </div>
      </aside>

      <section v-if="current" class="proj-detail">
        <div class="proj-dhead">
          <div class="proj-dtitle">
            <b>{{ current.name }}</b>
            <span class="badge muted">{{ current.packageManager }}</span>
            <span v-if="current.branch" class="badge muted">{{ current.branch }}</span>
            <span class="badge" :class="current.hasDependencies ? 'muted' : 'danger'">
              {{ current.hasDependencies ? '已装依赖' : '未装依赖' }}
            </span>
            <span v-if="(current.dirtyCount ?? 0) > 0" class="badge warn">
              {{ current.dirtyCount }} 处改动
            </span>
            <span v-if="current.problem" class="badge danger">读不动</span>
            <span class="proj-dnode">{{
              current.nodeRange
                ? `Node ${current.nodeRange}`
                : current.nodePin
                  ? `Node ${current.nodePin}`
                  : '未声明 Node'
            }}</span>
          </div>
          <span class="proj-dpath">{{ current.path }}</span>

          <p v-if="current.problem" class="hint danger-text">{{ current.problem }}</p>

          <!-- 就绪检查：回答「现在能不能直接干活」，只读 -->
          <div class="proj-check">
            <button
              class="ghost"
              type="button"
              :disabled="checking !== null"
              @click="checkProject(current)"
            >
              {{ checking === current.path ? '检查中' : '就绪检查' }}
            </button>
            <span v-if="checkSummary(current.path)?.fail" class="badge danger">
              {{ checkSummary(current.path)?.fail }} 项阻塞
            </span>
            <span v-else-if="checkSummary(current.path)?.warn" class="badge warn">
              {{ checkSummary(current.path)?.warn }} 项注意
            </span>
            <span v-else-if="checkSummary(current.path)" class="badge muted">全部通过</span>
            <span v-else class="proj-check-hint">还没查过，点一下看看缺什么</span>
          </div>

          <!-- 检查明细只留前三条，多出来的给个总数，不把右栏顶长 -->
          <template v-if="checks.get(current.path)">
            <div
              v-for="row in (checks.get(current.path)?.items ?? []).slice(0, 3)"
              :key="row.id"
              class="row"
              :class="`check-${row.level}`"
            >
              <span class="check-dot" aria-hidden="true" />
              <span class="rowtext">
                <b>{{ row.title }}</b>
                <span class="rowmeta">{{ row.detail }}</span>
                <span v-if="row.fix" class="meta">建议：{{ row.fix }}</span>
              </span>
            </div>
            <p v-if="(checks.get(current.path)?.items.length ?? 0) > 3" class="hint">
              还有 {{ (checks.get(current.path)?.items.length ?? 0) - 3 }} 项未展开
            </p>
          </template>
        </div>

        <!-- 脚本按用途分组，常跑的第一个给主色 -->
        <div class="proj-scripts">
          <div v-if="current.scripts.length === 0" class="split-empty compact">
            <p>没有可运行的脚本</p>
            <span>package.json 里没有 scripts</span>
          </div>
          <template v-else>
            <div
              v-for="group in scriptGroups(current)"
              :key="group.label"
              class="proj-script-group"
            >
              <span class="proj-script-label">{{ group.label }}</span>
              <i class="proj-script-line" aria-hidden="true" />
              <button
                v-for="(script, index) in group.scripts"
                :key="script"
                class="chip"
                :class="{ primary: group.label === '常跑' && index === 0 }"
                type="button"
                :disabled="isRunning(current.path)"
                @click="runScript(current, script)"
              >
                {{ script }}
              </button>
            </div>
          </template>
        </div>

        <!-- 运行中的服务：端口与子进程来自主进程的进程树，可一键停止 -->
        <div v-if="isRunning(current.path) || currentService" class="proj-services">
          <div class="proj-services-head">
            <b>运行中的服务</b>
            <span v-if="currentService?.script || runOf(current.path)?.script" class="badge muted">
              {{ currentService?.script || runOf(current.path)?.script }}
            </span>
            <span v-if="servicesBusy" class="meta">读取端口…</span>
            <span v-else-if="currentService && currentService.ports.length === 0" class="meta">
              已运行，还没有监听端口
            </span>
            <span v-else-if="currentService" class="meta">
              {{ currentService.processCount }} 个进程
            </span>
            <span v-else class="meta">正在等待端口…</span>
            <span class="proj-services-grow" />
            <button class="texty" type="button" :disabled="servicesBusy" @click="loadServices">
              刷新
            </button>
            <button class="texty danger" type="button" @click="stopScript(current)">
              停止服务
            </button>
          </div>
          <div v-if="currentService && currentService.ports.length > 0" class="proj-service-ports">
            <button
              v-for="item in currentService.ports"
              :key="`${item.pid}-${item.port}`"
              class="proj-port-chip"
              type="button"
              :title="`在「端口与服务」中查看 ${item.port}`"
              @click="openPort(item.port)"
            >
              <b>{{ item.port }}</b>
              <span>{{ item.process }}</span>
            </button>
          </div>
        </div>

        <!-- 输出区占满剩余高度，自己滚，不再把整页撑长 -->
        <div class="proj-logwrap">
          <div class="proj-logbar">
            <template v-if="runOf(current.path)">
              <b>{{ runOf(current.path)?.script }}</b>
              <span class="proj-logstate">
                <template v-if="isRunning(current.path)">运行中</template>
                <template v-else-if="runOf(current.path)?.stopped">已停止</template>
                <template v-else-if="runOf(current.path)?.code === 0">完成</template>
                <template v-else>退出码 {{ runOf(current.path)?.code }}</template>
              </span>
              <span class="proj-logact">
                <button
                  v-if="isRunning(current.path)"
                  class="ghost"
                  type="button"
                  @click="stopScript(current)"
                >
                  停止
                </button>
              </span>
            </template>
            <template v-else>
              <b class="proj-logidle">输出</b>
              <span class="proj-logstate">点上面的脚本开始跑</span>
            </template>
          </div>
          <pre v-if="(runOf(current.path)?.lines.length ?? 0) > 0" class="log proj-log">{{
            (runOf(current.path)?.lines ?? []).join('\n')
          }}</pre>
          <div v-else class="split-empty">
            <p>{{ runOf(current.path) ? '还没有输出' : '这个项目还没跑过脚本' }}</p>
            <span v-if="runOf(current.path) && isRunning(current.path)">脚本正在运行</span>
          </div>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
.proj-services {
  flex: none;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-1);
  background: var(--bg-1);
}

.proj-services-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.proj-services-head b {
  color: var(--ink);
  font-size: var(--fs-meta);
  font-weight: 600;
}

.proj-services-grow {
  flex: 1;
}

.proj-services .texty {
  font-size: var(--fs-meta);
}

.proj-service-ports {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.proj-port-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--accent-line);
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-meta);
  transition:
    background 0.1s,
    color 0.1s;
}

.proj-port-chip:hover {
  background: var(--accent);
  color: var(--on-accent);
}

.proj-port-chip b {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.proj-port-chip span {
  opacity: 0.85;
}
</style>
