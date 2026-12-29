<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import type {
  InstalledApp,
  PidMapData,
  ScheduledTask,
  ServiceItem,
  StartupItem
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { ToolPayloadKey } from '../tools/nav'

/**
 * 本机系统视图。
 *
 * 四个子视图共用一套「列表 + 搜索」。
 * 最有价值的输出是「残留」：启动项指向的文件没了、软件目录没了、
 * 服务可执行文件没了 —— 这些在 Windows 设置里看不到。
 *
 * 已装软件可以启动官方卸载程序。启动项、服务、计划任务仍然只读。
 *
 * embedded 为 true 时嵌在「端口与服务」页的标签里，不渲染自己的页头。
 */
const props = defineProps<{ embedded?: boolean }>()

type Tab = 'services' | 'startup' | 'tasks' | 'apps'

const payload = inject(ToolPayloadKey, null)

function viewFromPayload(): Tab {
  const view = payload?.value?.view
  return view === 'services' || view === 'startup' || view === 'tasks' || view === 'apps'
    ? view
    : 'startup'
}

const tab = ref<Tab>(viewFromPayload())
const keyword = ref('')
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const loading = ref(false)
const uninstalling = ref(false)
const pendingUninstall = ref<InstalledApp | null>(null)

const services = ref<ServiceItem[]>([])
const startup = ref<StartupItem[]>([])
const tasks = ref<ScheduledTask[]>([])
const apps = ref<InstalledApp[]>([])

/** 每个 tab 是否已经加载过，避免来回切时重复请求。 */
const loaded = ref<Set<Tab>>(new Set())

const tabs: { id: Tab; label: string; hint: string }[] = [
  { id: 'startup', label: '启动项', hint: '开机自动运行的程序，残留项排在最前' },
  { id: 'services', label: '服务', hint: '本机所有 Windows 服务' },
  { id: 'tasks', label: '计划任务', hint: '上次运行失败的排在最前' },
  { id: 'apps', label: '已装软件', hint: '安装目录已不存在的排在最前，可启动官方卸载' }
]

/** 残留项总数，页头显示成提醒。 */
const residue = computed(
  () =>
    startup.value.filter((item) => item.missing).length +
    apps.value.filter((item) => item.missing).length +
    services.value.filter((item) => item.missing).length
)

function match(text: string): boolean {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return true
  return text.toLowerCase().includes(q)
}

/**
 * PID → 端口。
 *
 * 与端口页共用主进程那一份映射。服务行显示它占着哪些端口，
 * 这样「MySQL80 在跑」和「3306 被占着」就是同一行里的两件事。
 */
const portsByPid = ref<Map<number, number[]>>(new Map())

function portsOf(pid: number): string | null {
  const list = portsByPid.value.get(pid)
  if (!list || list.length === 0) return null
  return list.join(', ')
}

async function loadPidMap(): Promise<void> {
  const result = await window.toolset.sysPidMap()
  if (!result.ok) return
  const data: PidMapData = result.data
  const next = new Map<number, number[]>()
  for (const [pid, ports] of data.portsByPid) next.set(pid, ports)
  portsByPid.value = next
}

const visibleServices = computed(() =>
  services.value.filter((item) => match(`${item.display} ${item.name} ${item.path}`))
)
const visibleStartup = computed(() =>
  startup.value.filter((item) => match(`${item.name} ${item.command} ${item.source}`))
)
const visibleTasks = computed(() =>
  tasks.value.filter((item) => match(`${item.name} ${item.path} ${item.author}`))
)
const visibleApps = computed(() =>
  apps.value.filter((item) => match(`${item.name} ${item.publisher} ${item.location}`))
)

async function loadTab(next: Tab, force = false): Promise<void> {
  if (!force && loaded.value.has(next)) return
  loading.value = true
  error.value = null

  try {
    if (next === 'services') {
      const result = await window.toolset.sysServices()
      if (result.ok) services.value = result.data
      else error.value = result.error
    } else if (next === 'startup') {
      const result = await window.toolset.sysStartup()
      if (result.ok) startup.value = result.data
      else error.value = result.error
    } else if (next === 'tasks') {
      const result = await window.toolset.sysTasks()
      if (result.ok) tasks.value = result.data
      else error.value = result.error
    } else {
      const result = await window.toolset.sysApps()
      if (result.ok) apps.value = result.data
      else error.value = result.error
    }

    if (!error.value) {
      const nextLoaded = new Set(loaded.value)
      nextLoaded.add(next)
      loaded.value = nextLoaded
    }
  } finally {
    loading.value = false
  }
}

async function switchTab(next: Tab): Promise<void> {
  tab.value = next
  keyword.value = ''
  pendingUninstall.value = null
  notice.value = null
  await loadTab(next)
}

async function refreshApps(): Promise<void> {
  pendingUninstall.value = null
  await loadTab('apps', true)
}

function askUninstall(item: InstalledApp): void {
  if (!item.canUninstall || uninstalling.value) return
  error.value = null
  notice.value = null
  pendingUninstall.value = item
}

async function confirmUninstall(): Promise<void> {
  const item = pendingUninstall.value
  if (!item || uninstalling.value) return
  uninstalling.value = true
  error.value = null
  notice.value = null

  try {
    const result = await window.toolset.sysAppsUninstall(item.id)
    if (!result.ok) {
      error.value = result.error
      return
    }
    notice.value = `已打开「${item.name}」的卸载程序，完成后可刷新列表。`
  } finally {
    uninstalling.value = false
    pendingUninstall.value = null
  }
}

/** 计划任务的结果码：0 成功，267011 表示还没跑过。 */
function taskResultText(code: number): string {
  if (code === 0) return '成功'
  if (code === 267011) return '还没跑过'
  return `失败（0x${code.toString(16).toUpperCase()}）`
}

// 体检页的残留项会带参数跳进来：直接切到有残留的那个子标签；普通打开回到启动项。
watch(
  () => payload?.value,
  () => {
    const next = viewFromPayload()
    if (next !== tab.value) void switchTab(next)
  }
)

// 首屏直接加载启动项（或跳转参数指定的子标签）：残留项是最常见的实际问题。
void loadTab(tab.value)
void loadPidMap()
</script>

<template>
  <section class="page" :class="{ embedded: props.embedded }">
    <PageHead
      v-if="!props.embedded"
      icon="system"
      title="系统视图"
      sub="本机到底装了什么、跑着什么。残留项（指向的文件已不存在）排在最前。"
    >
      <template #actions>
        <span v-if="residue > 0" class="badge danger">{{ residue }} 个残留</span>
      </template>
    </PageHead>

    <div class="seg" role="group" aria-label="视图">
      <button
        v-for="item in tabs"
        :key="item.id"
        type="button"
        :title="item.hint"
        :aria-pressed="tab === item.id"
        @click="switchTab(item.id)"
      >
        {{ item.label }}
      </button>
    </div>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <div class="toolbar">
      <input v-model="keyword" type="search" placeholder="搜索名称、路径、发布者" />
      <button
        v-if="tab === 'apps'"
        class="ghost"
        type="button"
        :disabled="loading || uninstalling"
        @click="refreshApps"
      >
        刷新
      </button>
      <span class="rowmeta">
        <template v-if="loading">读取中</template>
        <template v-else-if="tab === 'services'">{{ visibleServices.length }} 个服务</template>
        <template v-else-if="tab === 'startup'">{{ visibleStartup.length }} 项</template>
        <template v-else-if="tab === 'tasks'">{{ visibleTasks.length }} 个任务</template>
        <template v-else>{{ visibleApps.length }} 个软件</template>
      </span>
    </div>

    <!-- 启动项 -->
    <template v-if="tab === 'startup'">
      <p v-if="visibleStartup.length === 0" class="empty">
        {{ loading ? '读取中' : '没有启动项' }}
      </p>
      <div
        v-for="item in visibleStartup"
        :key="`${item.source}-${item.name}`"
        class="row"
        :class="{ 'sys-missing': item.missing }"
        :title="item.command"
      >
        <span class="rowtext">
          <b>{{ item.name }}</b>
          <span v-if="item.missing" class="badge danger">文件已不存在</span>
          <span class="rowmeta">{{ item.source }}</span>
          <span class="meta">{{ item.command }}</span>
        </span>
      </div>
    </template>

    <!-- 服务 -->
    <template v-else-if="tab === 'services'">
      <p v-if="visibleServices.length === 0" class="empty">
        {{ loading ? '读取中' : '没有服务' }}
      </p>
      <div
        v-for="item in visibleServices"
        :key="item.name"
        class="row"
        :class="{ 'sys-missing': item.missing }"
        :title="item.path"
      >
        <span
          class="sys-state"
          :class="item.state === 'Running' ? 'on' : 'off'"
          aria-hidden="true"
        />
        <span class="rowtext">
          <b>{{ item.display }}</b>
          <span v-if="item.missing" class="badge danger">文件已不存在</span>
          <span
            v-if="portsOf(item.pid)"
            class="badge svc-badge"
            :title="`这个服务占着端口 ${portsOf(item.pid)}`"
          >
            {{ portsOf(item.pid) }}
          </span>
          <span class="rowmeta">{{ item.state }} · {{ item.startMode }}</span>
          <span class="meta"
            >{{ item.name }}<template v-if="item.pid"> · PID {{ item.pid }}</template></span
          >
        </span>
      </div>
    </template>

    <!-- 计划任务 -->
    <template v-else-if="tab === 'tasks'">
      <p v-if="visibleTasks.length === 0" class="empty">
        {{ loading ? '读取中' : '没有计划任务' }}
      </p>
      <div v-for="item in visibleTasks" :key="`${item.path}${item.name}`" class="row">
        <span
          class="sys-state"
          :class="item.lastResult === 0 ? 'on' : item.lastResult === 267011 ? 'idle' : 'off'"
          aria-hidden="true"
        />
        <span class="rowtext">
          <b>{{ item.name }}</b>
          <span v-if="item.lastResult !== 0 && item.lastResult !== 267011" class="badge danger">
            {{ taskResultText(item.lastResult) }}
          </span>
          <span class="rowmeta">{{ item.state }}</span>
          <span class="meta">
            {{ item.path }}<template v-if="item.lastRun"> · 上次 {{ item.lastRun }}</template>
          </span>
        </span>
      </div>
    </template>

    <!-- 已装软件 -->
    <template v-else>
      <p v-if="visibleApps.length === 0" class="empty">
        {{ loading ? '读取中' : '没有已安装软件' }}
      </p>
      <div
        v-for="item in visibleApps"
        :key="item.id"
        class="row"
        :class="{ 'sys-missing': item.missing, 'sys-pending': pendingUninstall?.id === item.id }"
        :title="item.location"
      >
        <span class="rowtext">
          <b>{{ item.name }}</b>
          <span v-if="item.missing" class="badge danger">目录已不存在</span>
          <span v-if="item.version" class="rowmeta">{{ item.version }}</span>
          <span class="meta">
            {{ item.publisher || '未知发布者'
            }}<template v-if="item.installDate"> · {{ item.installDate }}</template>
          </span>
        </span>
        <template v-if="item.canUninstall && pendingUninstall?.id === item.id">
          <button
            class="ghost danger"
            type="button"
            :disabled="uninstalling"
            title="将打开这个软件自己的卸载界面，不会静默删除文件"
            @click="confirmUninstall"
          >
            {{ uninstalling ? '打开中' : '确认卸载' }}
          </button>
          <button
            class="texty"
            type="button"
            :disabled="uninstalling"
            @click="pendingUninstall = null"
          >
            取消
          </button>
        </template>
        <button
          v-else-if="item.canUninstall"
          class="texty danger"
          type="button"
          :disabled="uninstalling"
          @click="askUninstall(item)"
        >
          卸载
        </button>
      </div>
    </template>
  </section>
</template>
