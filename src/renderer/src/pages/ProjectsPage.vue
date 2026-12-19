<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { ProjectInfo, ProjectScan, RepoCheck } from '../../../shared/contract'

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

/** 当前展开脚本面板的项目路径。同时只展开一个：一屏里塞不下两个输出区。 */
const expanded = ref<string | null>(null)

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

const dirtyTotal = computed(
  () => projects.value.filter((item) => (item.dirtyCount ?? 0) > 0).length
)

/** 已装依赖的项目数。只判断 node_modules 存不存在，不算体积。 */
const withDeps = computed(() => projects.value.filter((item) => item.hasDependencies).length)

/** 上次扫描的时间，只给个相对说法，精确到分钟没意义。 */
const scannedLabel = computed(() => {
  const at = scan.value?.scannedAt
  if (!at) return '未扫过'
  const mins = Math.floor((Date.now() - at) / 60000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  return `${Math.floor(mins / 60)} 小时前`
})

/** 只留路径最后两层，一屏里能看清是哪个项目又不至于把行撑爆。 */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('\\')
}

function runOf(path: string): RunState | undefined {
  return runs.value.get(path)
}

function isRunning(path: string): boolean {
  const run = runOf(path)
  return Boolean(run && !run.done)
}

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
  if (expanded.value === path) expanded.value = null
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
  expanded.value = project.path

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

function toggleExpand(path: string): void {
  expanded.value = expanded.value === path ? null : path
}

let stopOutput: (() => void) | undefined
let stopFound: (() => void) | undefined
let stopProgress: (() => void) | undefined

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
})

onUnmounted(() => {
  stopOutput?.()
  stopFound?.()
  stopProgress?.()
})
</script>

<template>
  <section class="page">
    <!-- 页头：图标 + 标题 + 说明，右侧主行动 -->
    <div class="page-head">
      <span class="page-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <path
            d="M3 7.6A2.6 2.6 0 0 1 5.6 5h3.1a2 2 0 0 1 1.6.8l1 1.4h7.1A2.6 2.6 0 0 1 21 9.8v7.6A2.6 2.6 0 0 1 18.4 20H5.6A2.6 2.6 0 0 1 3 17.4z"
          />
        </svg>
      </span>
      <div class="page-head-text">
        <h1>项目</h1>
        <p class="sub">
          指定几个父目录，自动找出下面的项目。只看状态、跑脚本，不动项目里的任何文件。
        </p>
      </div>
      <div class="page-head-act">
        <button class="ghost" type="button" :disabled="scanning" @click="addRoot">
          {{ scanning ? '扫描中' : '添加目录' }}
        </button>
        <button class="ghost primary" type="button" :disabled="scanning" @click="refreshProjects()">
          重新扫描
        </button>
      </div>
    </div>

    <p v-if="error" class="notice danger">{{ error }}</p>

    <!-- 统计卡：一屏顶部的关键数字 -->
    <div class="stats">
      <div class="stat">
        <span class="stat-k">项目</span>
        <b class="stat-v cy">{{ projects.length }}</b>
        <span class="stat-s">{{ projects.length > 0 ? '已加入清单' : '还没加项目' }}</span>
      </div>
      <div class="stat">
        <span class="stat-k">待处理</span>
        <b class="stat-v am">{{ dirtyTotal }}</b>
        <span class="stat-s">有未提交改动</span>
      </div>
      <div class="stat">
        <span class="stat-k">已装依赖</span>
        <b class="stat-v vi">{{ withDeps }} / {{ projects.length }}</b>
        <span class="stat-s">有 node_modules</span>
      </div>
      <div class="stat">
        <span class="stat-k">{{ scanning ? '正在读取' : '上次刷新' }}</span>
        <b class="stat-v ro">{{ scanning ? visitedDirs : scannedLabel }}</b>
        <span class="stat-s">{{ scanning ? '个目录' : '刷新时间' }}</span>
      </div>
    </div>

    <p v-if="!scanning && projects.length === 0" class="empty">
      还没有项目。点「添加目录」选一个放项目的位置，会自动找出里面的项目。
    </p>

    <p v-if="scan && scan.truncated" class="notice">
      目录层数较多，只找到第 3 层为止。把更靠里的目录单独加一次可以看全。
    </p>

    <!-- 项目卡片网格 -->
    <div class="proj-grid">
      <div v-for="item in projects" :key="item.path" class="proj-wrap">
        <!-- 移除按钮放在卡片外面：.proj 本身是 button，按钮不能嵌按钮 -->
        <button
          class="proj-remove"
          type="button"
          :disabled="scanning"
          :title="`从清单移除 ${item.name}（只移除条目，不删磁盘文件）`"
          @click.stop="removeProject(item.path)"
        >
          移除
        </button>
        <button
          class="proj"
          type="button"
          :class="{ 'proj-on': expanded === item.path, 'proj-busy': isRunning(item.path) }"
          @click="toggleExpand(item.path)"
        >
          <span
            class="proj-stripe"
            :class="item.problem ? 'err' : (item.dirtyCount ?? 0) > 0 ? 'dirty' : 'ok'"
            aria-hidden="true"
          />
          <span class="proj-top">
            <b class="proj-name">{{ item.name }}</b>
            <span class="badge muted">{{ item.packageManager }}</span>
            <span v-if="item.branch" class="badge muted">{{ item.branch }}</span>
            <span v-if="(item.dirtyCount ?? 0) > 0" class="badge warn">
              {{ item.dirtyCount }} 处改动
            </span>
            <span v-if="item.problem" class="badge danger">读不动</span>
            <span v-if="isRunning(item.path)" class="badge row-progress">
              <span class="spinner" aria-hidden="true" />
              {{ runOf(item.path)?.script }}
            </span>
          </span>
          <span class="proj-path" :title="item.path">{{ shortPath(item.path) }}</span>
          <span class="proj-foot">
            <span>{{
              item.nodeRange
                ? `Node ${item.nodeRange}`
                : item.nodePin
                  ? `Node ${item.nodePin}`
                  : '未声明 Node'
            }}</span>
            <span class="proj-size">{{ item.hasDependencies ? '已装依赖' : '未装依赖' }}</span>
          </span>
        </button>
        <!-- 展开：脚本按钮 + 就绪检查 + 该项目的输出区 -->
        <template v-if="expanded === item.path">
          <p v-if="item.problem" class="hint danger-text">{{ item.problem }}</p>

          <!-- 就绪检查：回答「现在能不能直接干活」，只读 -->
          <div class="toolbar">
            <button
              class="ghost"
              type="button"
              :disabled="checking !== null"
              @click="checkProject(item)"
            >
              {{ checking === item.path ? '检查中' : '就绪检查' }}
            </button>
            <span v-if="checkSummary(item.path)?.fail" class="badge danger">
              {{ checkSummary(item.path)?.fail }} 项阻塞
            </span>
            <span v-else-if="checkSummary(item.path)?.warn" class="badge warn">
              {{ checkSummary(item.path)?.warn }} 项注意
            </span>
            <span v-else-if="checkSummary(item.path)" class="badge muted"> 全部通过 </span>
          </div>

          <template v-if="checks.get(item.path)">
            <div
              v-for="row in checks.get(item.path)?.items ?? []"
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
          </template>

          <p v-if="item.scripts.length === 0" class="hint">package.json 里没有脚本</p>
          <div v-else class="toolbar">
            <button
              v-for="script in item.scripts"
              :key="script"
              class="ghost"
              type="button"
              :disabled="isRunning(item.path)"
              @click="runScript(item, script)"
            >
              {{ script }}
            </button>
          </div>

          <template v-if="runOf(item.path)">
            <p class="hint">
              {{ runOf(item.path)?.script }}：
              <template v-if="isRunning(item.path)">运行中</template>
              <template v-else-if="runOf(item.path)?.stopped">已停止</template>
              <template v-else-if="runOf(item.path)?.code === 0">完成</template>
              <template v-else-if="runOf(item.path)?.done">
                退出码 {{ runOf(item.path)?.code }}
              </template>
              <button
                v-if="isRunning(item.path)"
                class="texty danger"
                type="button"
                @click="stopScript(item)"
              >
                停止
              </button>
            </p>
            <pre class="log">{{
              (runOf(item.path)?.lines ?? []).join('\n') || '（还没有输出）'
            }}</pre>
          </template>
        </template>
      </div>
    </div>
  </section>
</template>
