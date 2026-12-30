<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import type {
  KillOutcome,
  KillRequestMode,
  KillTarget,
  PidMapData,
  PortProcess,
  ProcessTreeNode
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * 端口页。
 *
 * 两个视图：
 *   - 列表：一行一个监听进程，和原来一样，快。
 *   - 树：`pnpm → node → esbuild` 这条链路，用来回答「这个 3000 到底是谁拉起来的」。
 *
 * 树视图要多取一次整机进程表（几百条），所以只在切过去时拉，
 * 不拖慢默认打开的速度。
 *
 * embedded 为 true 时嵌在「端口与服务」页的标签里，不渲染自己的标题与说明 ——
 * 那时外层已经有页头了，重复出现两层标题会把内容挤下去。
 */
const props = defineProps<{ embedded?: boolean }>()

const payload = inject(ToolPayloadKey, null)
const openTool = inject(OpenToolKey, null)

/** 启动器 / 项目页带参跳进来时把端口号填进搜索框，直接筛出那一行。 */
function applyPayload(value: ToolPayload | null): void {
  if (!value) return
  const query = typeof value.query === 'string' ? value.query.trim() : ''
  if (query) keyword.value = query
}

watch(
  () => payload?.value,
  (value) => applyPayload(value ?? null)
)

type ViewMode = 'list' | 'tree'

const rows = ref<PortProcess[]>([])
const tree = ref<ProcessTreeNode[]>([])
const view = ref<ViewMode>('list')
const error = ref<string | null>(null)
const loading = ref(true)
const treeLoading = ref(false)
const keyword = ref('')
const busyPid = ref<number | null>(null)
const pending = ref<PortProcess | null>(null)
const notice = ref<string | null>(null)
const actionError = ref<string | null>(null)

/** 输入框回车查出来的结束目标。为 null 时表示没有待确认的查询。 */
const target = ref<KillTarget | null>(null)
const targetBusy = ref(false)

const query = computed(() => keyword.value.trim().toLowerCase())

/**
 * PID → 服务名。
 *
 * 服务页与端口页共用主进程那一份映射，这里只做查表。
 * 一个 PID 可能对应多个服务（svchost 里托管多个是常态），
 * 显示时用顿号连起来，超过两个截断。
 */
const servicesByPid = ref<Map<number, { name: string; display: string }[]>>(new Map())

function serviceOf(pid: number): string | null {
  const list = servicesByPid.value.get(pid)
  if (!list || list.length === 0) return null
  if (list.length === 1) return list[0]!.name
  if (list.length === 2) return `${list[0]!.name}、${list[1]!.name}`
  return `${list[0]!.name}、${list[1]!.name} 等 ${list.length} 个`
}

async function loadPidMap(): Promise<void> {
  const result = await window.toolset.sysPidMap()
  if (!result.ok) return
  const data: PidMapData = result.data
  const next = new Map<number, { name: string; display: string }[]>()
  for (const [pid, list] of data.servicesByPid) next.set(pid, list)
  servicesByPid.value = next
}

/**
 * 只看开发进程。
 *
 * 树里大部分节点是 Windows 系统服务（svchost、lsass、System……），
 * 它们的端口号小、排得靠前，把真正要找的 node / java 挤到下面去了。
 * 这个开关按可执行文件路径过滤，默认打开 —— 这个工具的用途是开发，
 * 不是系统管理。查系统进程时关掉即可。
 */
const devOnly = ref(true)

/**
 * 系统进程判定。
 *
 * 优先看 exe 路径；路径读不到时（提权进程的 ExecutablePath 常为空）
 * 退回进程名 —— 否则 lsass、services、svchost 这些会被当成开发进程，
 * 「只看开发进程」开关就形同虚设。
 */
const SYSTEM_NAMES = new Set([
  'system',
  'system idle process',
  'smss.exe',
  'csrss.exe',
  'wininit.exe',
  'winlogon.exe',
  'services.exe',
  'lsass.exe',
  'svchost.exe',
  'dwm.exe',
  'fontdrvhost.exe',
  'spoolsv.exe',
  'conhost.exe',
  'msmpeng.exe',
  'searchindexer.exe',
  'sihost.exe',
  'taskhostw.exe',
  'ctfmon.exe',
  'audiodg.exe',
  'runtimebroker.exe',
  'dllhost.exe',
  'wmiprvse.exe',
  'lsaiso.exe',
  'securityhealthservice.exe'
])

function isSystemProcess(node: ProcessTreeNode): boolean {
  const path = node.exePath.toLowerCase()
  if (path) {
    return (
      path.startsWith('c:\\windows\\') ||
      path.includes('\\windows\\system32\\') ||
      path.includes('\\windows\\syswow64\\')
    )
  }
  return SYSTEM_NAMES.has(node.name.toLowerCase())
}

const visibleRows = computed(() => {
  const q = query.value
  if (!q) return rows.value
  // 端口、进程名、地址、PID 都能命中：想按 PID 定位时直接输数字即可。
  return rows.value.filter((row) =>
    `${row.ports.join(' ')} ${row.name} ${row.pid} ${row.addresses.join(' ')} ${row.ownerProject ?? ''}`
      .toLowerCase()
      .includes(q)
  )
})

/**
 * 树视图的过滤。
 *
 * 只留命中的节点和它们的祖先：把父节点一起留住，缩进才有意义，
 * 否则一个 node 会孤零零地出现在顶层，看不出是被谁拉起来的。
 *
 * 搜索框在树视图下和列表视图共用同一个输入，所以 `name:chrome` 这种
 * 带前缀的写法也要能命中 —— 前缀在这里剥掉，只拿值去比。
 */
const visibleTree = computed(() => {
  const raw = query.value
  const needle = raw.replace(/^(name|pid|port)\s*[:：]\s*/, '')

  const keep = (node: ProcessTreeNode): ProcessTreeNode | null => {
    const children = node.children
      .map(keep)
      .filter((item): item is ProcessTreeNode => item !== null)

    // 「只看开发进程」时，系统进程本身藏起来，但它的子进程（可能是开发工具）要留着。
    const hidden = devOnly.value && isSystemProcess(node) && children.length === 0
    if (hidden) return null

    if (!needle) return { ...node, children }

    const hit = `${node.ports.join(' ')} ${node.name} ${node.pid} ${node.ownerProject ?? ''}`
      .toLowerCase()
      .includes(needle)
    if (!hit && children.length === 0) return null
    return { ...node, children }
  }

  return tree.value.map(keep).filter((item): item is ProcessTreeNode => item !== null)
})

/** 预览标题。拼成一个字符串再渲染，避免模板换行在「PID 1308」和逗号之间多出一个空格。 */
const targetHead = computed(() => {
  const current = target.value
  if (!current) return ''
  const label = current.label || '没有解析出目标'
  return current.processes.length > 0 ? `${label}，共 ${current.processes.length} 个进程` : label
})

async function load(): Promise<void> {
  loading.value = true
  const result = await window.toolset.listPorts()
  if (result.ok) {
    rows.value = result.data
    error.value = null
  } else {
    rows.value = []
    error.value = result.error
  }
  loading.value = false
}

async function loadTree(): Promise<void> {
  treeLoading.value = true
  const result = await window.toolset.portTree()
  treeLoading.value = false
  if (result.ok) {
    tree.value = result.data
    error.value = null
  } else {
    tree.value = []
    error.value = result.error
  }
}

/**
 * 切视图。
 *
 * 树是按需拉的，第一次切过去才付那一秒。
 *
 * 顺手清空搜索框：两个视图的过滤语义不同（列表看端口/地址，树看链路），
 * 留着上一次的关键词会让人以为切过去是空的，却看不出是被搜索过滤掉的。
 */
async function switchView(next: ViewMode): Promise<void> {
  view.value = next
  clearMessages()
  target.value = null
  pending.value = null
  keyword.value = ''
  if (next === 'tree') await loadTree()
  else await load()
}

async function refresh(): Promise<void> {
  // 映射跟着一起刷：服务可能刚被启停，端口归属会变。
  void loadPidMap()
  if (view.value === 'tree') await loadTree()
  else await load()
}

function clearMessages(): void {
  notice.value = null
  actionError.value = null
}

/* ---------- 结果带走：复制启动命令、打开程序位置 ---------- */

async function copyCommand(command: string): Promise<void> {
  clearMessages()
  const result = await window.toolset.copyText(command)
  if (!result.ok) {
    actionError.value = result.error
    return
  }
  notice.value = '已复制启动命令'
}

async function revealExe(path: string): Promise<void> {
  clearMessages()
  const result = await window.toolset.revealPath(path)
  if (!result.ok) {
    actionError.value = result.error
    return
  }
}

/** 回车：把当前输入解析成结束目标，先给人看会杀掉什么。 */
async function previewKill(): Promise<void> {
  const text = keyword.value.trim()
  clearMessages()
  pending.value = null
  target.value = null
  if (!text) {
    actionError.value = '先输入端口、PID 或进程名'
    return
  }
  targetBusy.value = true
  const result = await window.toolset.resolveKill(text)
  targetBusy.value = false
  if (!result.ok) {
    actionError.value = result.error
    return
  }
  target.value = result.data
}

function cancelQuery(): void {
  target.value = null
}

/** 确认执行。把预览里看到的 PID 一并送过去，避免这段时间里进程变了还照旧杀。 */
async function confirmQuery(): Promise<void> {
  const current = target.value
  if (!current || current.blocked || current.processes.length === 0) return
  const text = keyword.value.trim()
  const pids = current.processes.map((item) => item.pid)
  target.value = null
  targetBusy.value = true
  const result = await window.toolset.killByQuery(text, pids)
  targetBusy.value = false

  if (!result.ok) {
    actionError.value = result.error
    return
  }
  notice.value = describeOutcome(result.data)
  await refresh()
}

function askKill(row: PortProcess): void {
  clearMessages()
  target.value = null
  pending.value = row
}

function cancelKill(): void {
  pending.value = null
}

function describeOutcome(outcome: KillOutcome): string {
  const { killed, vanished, name, failed } = outcome

  // vanished 是「轮到自己之前就已经退出」的进程，按名批量结束时很常见：
  // 主进程一倒，子进程跟着散掉，Stop-Process 就会报「找不到进程」。
  // 它们确实已经关了，不能算失败，也不该显示成「没结束」。
  const head =
    killed === 0
      ? vanished > 0
        ? `${name || '进程'} 的进程都已经自行退出`
        : `没有结束任何 ${name || '进程'}`
      : killed === 1
        ? `已结束 ${name || '进程'}`
        : `已结束 ${killed} 个 ${name || '进程'}`

  const parts = [head]
  if (vanished > 0 && killed > 0) {
    parts.push(`另有 ${vanished} 个在轮到之前已自行退出`)
  }
  if (failed.length > 0) {
    // 失败原因照抄系统原文，权限不够居多（提权进程、系统服务）。
    const first = failed[0]!
    parts.push(`${failed.length} 个没结束，第一个（PID ${first.pid}）：${first.error}`)
  }
  return `${parts.join('；')}。`
}

async function confirmKill(mode: KillRequestMode): Promise<void> {
  const row = pending.value
  if (!row) return
  pending.value = null
  busyPid.value = row.pid
  const result = await window.toolset.killProcess(row.pid, mode)
  busyPid.value = null

  if (!result.ok) {
    actionError.value = result.error
    return
  }
  notice.value = describeOutcome(result.data)
  await refresh()
}

/** 树节点上的结束入口：和列表行共用同一个确认面板。 */
function askKillNode(node: ProcessTreeNode): void {
  askKill({
    pid: node.pid,
    name: node.name,
    exePath: node.exePath,
    addresses: [],
    ports: node.ports,
    sameNameCount: 1,
    parentPid: node.parentPid,
    commandLine: node.commandLine,
    ownerProject: node.ownerProject
  })
}

/** 子树里一共有多少个进程（含自己）。确认面板上要写清楚会带走几个。 */
function subtreeSize(node: ProcessTreeNode): number {
  let total = 1
  for (const child of node.children) total += subtreeSize(child)
  return total
}

/** 在树里按 PID 找节点。列表视图下树可能还没拉过，找不到就返回 null。 */
function findNode(pid: number, nodes: ProcessTreeNode[] = tree.value): ProcessTreeNode | null {
  for (const node of nodes) {
    if (node.pid === pid) return node
    const hit = findNode(pid, node.children)
    if (hit) return hit
  }
  return null
}

/**
 * 确认面板上的「整棵子树（N 个）」。
 *
 * 树没拉过时不知道有几个后代，就退回 1（只有自己）——
 * 主进程执行时会重新取一次树，所以这个数字只用于文案，不影响实际行为。
 */
function treeCount(pid: number): number {
  const node = findNode(pid)
  return node ? subtreeSize(node) : 1
}

/** 把树摊平成一维，模板里只遍历这一层，缩进靠 depth 算。 */
function flatten(nodes: ProcessTreeNode[], depth = 0): { node: ProcessTreeNode; depth: number }[] {
  const out: { node: ProcessTreeNode; depth: number }[] = []
  for (const node of nodes) {
    out.push({ node, depth })
    out.push(...flatten(node.children, depth + 1))
  }
  return out
}

const flatTree = computed(() => flatten(visibleTree.value))

onMounted(() => {
  applyPayload(payload?.value ?? null)
  void load()
  // 服务映射与端口列表并发取：两者互不依赖，串行会多等一次往返。
  void loadPidMap()
})
</script>

<template>
  <section class="page" :class="{ embedded: props.embedded }">
    <PageHead
      v-if="!props.embedded"
      icon="ports"
      title="端口"
      sub="结束的是整个进程。同一 PID 占了多个端口时会一起释放。"
    />

    <div class="toolbar">
      <div class="seg" role="group" aria-label="视图">
        <button type="button" :aria-pressed="view === 'list'" @click="switchView('list')">
          列表
        </button>
        <button
          type="button"
          :aria-pressed="view === 'tree'"
          :title="'按父子关系看链路'"
          @click="switchView('tree')"
        >
          进程树
        </button>
      </div>
      <input
        v-model="keyword"
        type="search"
        placeholder="查找并结束：端口 / PID / 进程名，回车确认"
        @keyup.enter="previewKill"
      />
      <button class="ghost" type="button" :disabled="loading || treeLoading" @click="refresh">
        {{ loading || treeLoading ? '刷新中' : '刷新' }}
      </button>
    </div>
    <p class="hint">
      纯数字先当端口查，查不到再当 PID。要明确指定就写
      <code>pid:1234</code>、<code>port:5173</code>、<code>name:chrome</code>。
    </p>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="actionError" class="notice danger">{{ actionError }}</p>

    <!-- 回车之后的预览：先看清会结束哪些进程，再决定点不点确认 -->
    <div v-if="target" class="confirm">
      <p>
        <b>{{ targetHead }}</b>
      </p>
      <p v-if="target.note" class="meta">{{ target.note }}</p>
      <p v-if="target.blocked" class="meta danger-text">{{ target.blocked }}</p>
      <div v-if="target.processes.length > 0" class="target-list">
        <div v-for="item in target.processes" :key="item.pid" class="target-row">
          <span class="target-pid">PID {{ item.pid }}</span>
          <span class="target-name">{{ item.name }}</span>
          <span class="target-ports">{{
            item.listening ? `端口 ${item.ports.join(', ')}` : '未监听端口'
          }}</span>
        </div>
      </div>
      <div class="toolbar">
        <button
          v-if="target.processes.length > 0 && !target.blocked"
          class="ghost danger"
          type="button"
          :disabled="targetBusy"
          @click="confirmQuery"
        >
          确认结束 {{ target.processes.length }} 个
        </button>
        <button class="texty" type="button" @click="cancelQuery">取消</button>
      </div>
    </div>

    <!-- 列表视图 -->
    <template v-if="view === 'list'">
      <p v-if="visibleRows.length === 0" class="empty">{{ error ?? '没有监听中的端口' }}</p>
      <div v-for="row in visibleRows" :key="row.pid" class="row" :title="row.exePath">
        <span class="port">{{ row.ports.join(', ') }}</span>
        <span class="rowtext">
          <b>{{ row.name }}</b>
          <span
            v-if="row.sameNameCount > 1"
            class="badge muted"
            :title="`本机同名进程 ${row.sameNameCount} 个`"
          >
            {{ row.sameNameCount }} 个
          </span>
          <button
            v-if="row.ownerProject"
            class="badge owner-badge"
            type="button"
            :title="`打开项目：${row.ownerProject}`"
            @click="openTool?.('projects', { path: row.ownerProject })"
          >
            {{ row.ownerProject.split(/[\\/]/).filter(Boolean).slice(-1)[0] }}
          </button>
          <span
            v-if="serviceOf(row.pid)"
            class="badge svc-badge"
            :title="`这个 PID 对应的服务：${serviceOf(row.pid)}`"
          >
            {{ serviceOf(row.pid) }}
          </span>
          <span class="rowmeta">
            {{ row.addresses.join(', ') }} · PID {{ row.pid
            }}<template v-if="row.exePath"> · {{ row.exePath }}</template>
          </span>
        </span>
        <div class="port-acts">
          <button
            v-if="row.commandLine"
            class="texty"
            type="button"
            title="复制这个进程的启动命令"
            @click="copyCommand(row.commandLine)"
          >
            复制命令
          </button>
          <button
            v-if="row.exePath"
            class="texty"
            type="button"
            title="在资源管理器中定位程序"
            @click="revealExe(row.exePath)"
          >
            打开位置
          </button>
          <button
            class="texty danger"
            type="button"
            :disabled="busyPid === row.pid"
            @click="askKill(row)"
          >
            {{ busyPid === row.pid ? '结束中' : '结束' }}
          </button>
        </div>
      </div>
    </template>

    <!-- 树视图 -->
    <template v-else>
      <div class="toolbar tree-toolbar">
        <label class="checkline">
          <input v-model="devOnly" type="checkbox" />
          <span>只看开发进程</span>
        </label>
        <span class="hint inline">
          隐藏 C:\Windows 下的系统进程。它们的端口号小、排得靠前，会盖住要找的 node / java。
        </span>
      </div>
      <p v-if="treeLoading" class="empty">正在读取进程表</p>
      <p v-else-if="flatTree.length === 0" class="empty">
        {{
          error ?? (devOnly ? '没有开发进程在监听端口，取消勾选可以看全部' : '没有可显示的进程链路')
        }}
      </p>
      <div
        v-for="item in flatTree"
        :key="item.node.pid"
        class="row tree-row"
        :class="{ 'tree-leaf': !item.node.listening }"
        :style="{ paddingLeft: `${6 + item.depth * 18}px` }"
        :title="item.node.commandLine || item.node.exePath"
      >
        <span v-if="item.depth > 0" class="tree-elbow" aria-hidden="true">└</span>
        <span v-if="item.node.ports.length > 0" class="port">
          {{ item.node.ports.join(', ') }}
        </span>
        <span v-else class="port port-off">—</span>
        <span class="rowtext">
          <b>{{ item.node.name }}</b>
          <button
            v-if="item.node.ownerProject"
            class="badge owner-badge"
            type="button"
            :title="`打开项目：${item.node.ownerProject}`"
            @click="openTool?.('projects', { path: item.node.ownerProject })"
          >
            {{ item.node.ownerProject.split(/[\\/]/).filter(Boolean).slice(-1)[0] }}
          </button>
          <span
            v-if="serviceOf(item.node.pid)"
            class="badge svc-badge"
            :title="`这个 PID 对应的服务：${serviceOf(item.node.pid)}`"
          >
            {{ serviceOf(item.node.pid) }}
          </span>
          <span class="rowmeta">PID {{ item.node.pid }}</span>
          <span v-if="item.node.commandLine" class="meta tree-cmd">{{
            item.node.commandLine
          }}</span>
        </span>
        <div class="port-acts">
          <button
            v-if="item.node.commandLine"
            class="texty"
            type="button"
            title="复制这个进程的启动命令"
            @click="copyCommand(item.node.commandLine)"
          >
            复制命令
          </button>
          <button
            v-if="item.node.exePath"
            class="texty"
            type="button"
            title="在资源管理器中定位程序"
            @click="revealExe(item.node.exePath)"
          >
            打开位置
          </button>
          <button
            class="texty danger"
            type="button"
            :disabled="busyPid === item.node.pid"
            @click="askKillNode(item.node)"
          >
            {{ busyPid === item.node.pid ? '结束中' : '结束' }}
          </button>
        </div>
      </div>
    </template>

    <div v-if="pending" class="confirm">
      <p>
        结束 <b>{{ pending.name }}</b>（PID {{ pending.pid }}）？
      </p>
      <p v-if="pending.sameNameCount > 1" class="meta">
        {{ pending.name }} 在本机共有 {{ pending.sameNameCount }}
        个进程。只结束这一个，通常会被重新拉起来。
      </p>
      <p v-else-if="pending.ports.length > 0" class="meta">
        端口 {{ pending.ports.join(', ') }} 会一起释放，没保存的工作会丢失。
      </p>
      <p v-else class="meta">这个进程没有监听端口，是链路里的中间环节。</p>
      <div class="toolbar">
        <button class="ghost" type="button" @click="confirmKill('single')">
          {{ pending.sameNameCount > 1 ? '只结束这一个' : '确认结束' }}
        </button>
        <button
          v-if="pending.sameNameCount > 1"
          class="ghost danger"
          type="button"
          @click="confirmKill('all-by-name')"
        >
          结束全部 {{ pending.sameNameCount }} 个
        </button>
        <button class="ghost danger" type="button" @click="confirmKill('tree')">
          结束整棵子树（{{ treeCount(pending.pid) }} 个）
        </button>
        <button class="texty" type="button" @click="cancelKill">取消</button>
      </div>
      <p class="meta">会从最末端的子进程开始结束，避免先杀父进程后留下孤儿进程继续占着端口。</p>
    </div>
  </section>
</template>

<style scoped>
.owner-badge {
  cursor: pointer;
  font: inherit;
  font-size: var(--fs-meta);
  transition: background 0.1s;
}

.owner-badge:hover {
  background: var(--accent);
  color: var(--on-accent);
}

.port-acts {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
}
</style>
