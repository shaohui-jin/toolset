<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { DockerContainer, DockerStatus } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * Docker 面板。左边容器，右边日志。
 * 功能已经接上；侧栏「测试」表示这台机器还没跑通过。
 * 引擎不在时仍显示左右分栏，只把原因写在提示里。
 */

const status = ref<DockerStatus | null>(null)
const containers = ref<DockerContainer[]>([])
const selected = ref('')
const logs = ref('')
const inspect = ref('')
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const loading = ref(true)
const busy = ref(false)
const follow = ref(true)
const stick = ref(true)
const logEl = ref<HTMLElement | null>(null)

const current = computed(
  () => containers.value.find((item) => item.name === selected.value) ?? null
)
const engineDown = computed(() => status.value !== null && !status.value.available)

let stopLog: (() => void) | undefined

async function refresh(): Promise<void> {
  loading.value = true
  error.value = null
  const state = await window.toolset.dockerStatus()
  if (!state.ok) {
    loading.value = false
    error.value = state.error
    return
  }
  status.value = state.data
  if (!state.data.available) {
    loading.value = false
    containers.value = []
    selected.value = ''
    logs.value = ''
    inspect.value = ''
    error.value = state.data.error || '没有找到 docker。'
    return
  }
  const list = await window.toolset.dockerList()
  loading.value = false
  if (!list.ok) {
    error.value = list.error
    return
  }
  containers.value = list.data
  if (!list.data.some((item) => item.name === selected.value)) {
    selected.value = list.data[0]?.name ?? ''
  }
}

async function loadLogs(): Promise<void> {
  if (!selected.value) {
    logs.value = ''
    return
  }
  const result = await window.toolset.dockerLogs(selected.value)
  if (!result.ok) {
    error.value = result.error
    return
  }
  logs.value = result.data
  await nextTick()
  if (stick.value && logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight
}

async function startFollow(): Promise<void> {
  await window.toolset.dockerUnfollow()
  if (!follow.value || !selected.value) return
  const result = await window.toolset.dockerFollow(selected.value)
  if (!result.ok) error.value = result.error
}

async function act(kind: 'start' | 'stop'): Promise<void> {
  if (!selected.value) return
  busy.value = true
  error.value = null
  const result =
    kind === 'start'
      ? await window.toolset.dockerStart(selected.value)
      : await window.toolset.dockerStop(selected.value)
  busy.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  containers.value = result.data
  notice.value = kind === 'start' ? `已启动 ${selected.value}` : `已停止 ${selected.value}`
  await loadLogs()
  await startFollow()
}

async function showInspect(): Promise<void> {
  if (!selected.value) return
  const result = await window.toolset.dockerInspect(selected.value)
  if (!result.ok) {
    error.value = result.error
    return
  }
  inspect.value = result.data
}

function onLogScroll(): void {
  const el = logEl.value
  if (!el) return
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

function jumpLatest(): void {
  stick.value = true
  if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight
}

onMounted(async () => {
  stopLog = window.toolset.onDockerLog((event) => {
    if (event.name !== selected.value) return
    logs.value = (logs.value + event.chunk).slice(-400000)
    void nextTick(() => {
      if (stick.value && logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight
    })
  })
  await refresh()
})

onUnmounted(() => {
  stopLog?.()
  void window.toolset.dockerUnfollow()
})

watch(selected, async () => {
  inspect.value = ''
  stick.value = true
  await loadLogs()
  await startFollow()
})
</script>

<template>
  <section class="page split-page">
    <PageHead
      icon="docker"
      title="Docker"
      sub="左边选容器，右边看日志。启动和停止只作用于当前选中的容器。这一页功能未验证。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="loading" @click="refresh">
          {{ loading ? '读取中' : '刷新' }}
        </button>
      </template>
    </PageHead>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="split-body">
      <aside class="split-list">
        <div v-if="containers.length" class="split-scroll">
          <button
            v-for="item in containers"
            :key="item.id || item.name"
            type="button"
            class="split-item"
            :aria-current="selected === item.name ? 'true' : undefined"
            @click="selected = item.name"
          >
            <b>{{ item.name }}</b>
            <span>{{ item.state }} · {{ item.image }}</span>
          </button>
        </div>
        <div v-else class="split-empty">
          <p v-if="loading">正在读取…</p>
          <template v-else-if="engineDown">
            <p>还没有容器</p>
            <span>本机没有可用的 Docker 引擎</span>
          </template>
          <p v-else>没有容器</p>
        </div>
      </aside>

      <div class="split-work">
        <div class="split-work-head">
          <b>{{ current?.name || '未选择容器' }}</b>
          <span v-if="current">{{ current.status }} {{ current.ports }}</span>
          <button class="ghost" type="button" :disabled="!current || busy" @click="act('start')">
            启动
          </button>
          <button class="ghost" type="button" :disabled="!current || busy" @click="act('stop')">
            停止
          </button>
          <button class="ghost" type="button" :disabled="!current" @click="showInspect">
            查看详情
          </button>
          <label class="checkline">
            <input v-model="follow" type="checkbox" @change="startFollow" />
            跟随日志
          </label>
        </div>
        <div v-if="!current" class="split-empty">
          <p>未选择容器</p>
          <span>{{ engineDown ? '引擎可用后才能查看日志' : '选中左侧容器后显示日志' }}</span>
        </div>
        <template v-else>
          <pre ref="logEl" class="split-out docker-log" @scroll="onLogScroll">{{
            logs || '（还没有日志）'
          }}</pre>
          <button v-if="!stick" class="ghost" type="button" @click="jumpLatest">回到最新</button>
          <pre v-if="inspect" class="split-out">{{ inspect }}</pre>
        </template>
      </div>
    </div>
  </section>
</template>
