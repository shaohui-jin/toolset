<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { UpdateState } from '../../../shared/contract'

const state = ref<UpdateState | null>(null)
const error = ref<string | null>(null)

let stop: (() => void) | undefined

const phase = computed(() => state.value?.phase ?? 'idle')
const percent = computed(() => {
  const value = state.value?.percent
  return typeof value === 'number' ? Math.round(Math.max(0, Math.min(100, value))) : 0
})

/** 按钮文案：每步只给一句，避免「有更新」和「下载中」同时出现。 */
const label = computed(() => {
  switch (phase.value) {
    case 'checking':
      return '检查中'
    case 'available':
      return '有新版本'
    case 'downloading':
      return `下载 ${percent.value}%`
    case 'downloaded':
      return '重启安装'
    case 'up-to-date':
      return '已是最新'
    case 'unsupported':
      return '开发模式'
    case 'error':
      return '重试'
    default:
      return '检查更新'
  }
})

const title = computed(() => {
  const current = state.value?.version ? `当前 ${state.value.version}` : ''
  const latest = state.value?.latest ? `最新 ${state.value.latest}` : ''
  const pair = [current, latest].filter(Boolean).join('，')
  switch (phase.value) {
    case 'available':
      return `${pair}。点一下开始下载。`
    case 'downloading':
      return `${pair}。正在下载 ${percent.value}%。`
    case 'downloaded':
      return `${pair}。点一下重启并安装。`
    case 'up-to-date':
      return `${pair}。已经是最新版本。`
    case 'error':
      return state.value?.message ?? '检查更新失败'
    case 'unsupported':
      return state.value?.message ?? '开发模式不检查更新'
    default:
      // idle 时 message 可能装着「还没有已发布的版本」这类说明，比空标题有用。
      return state.value?.message ?? pair ?? '检查更新'
  }
})

/** 只有这几种状态可点，其余禁用，避免重复触发。 */
const clickable = computed(() =>
  ['idle', 'available', 'downloaded', 'error', 'up-to-date'].includes(phase.value)
)

const spinning = computed(() => phase.value === 'checking')
const showRing = computed(() => ['downloading', 'downloaded'].includes(phase.value))
const ringStyle = computed(() => ({
  background: `conic-gradient(var(--ok) ${phase.value === 'downloaded' ? 360 : percent.value * 3.6}deg, rgba(255, 255, 255, 0.18) 0deg)`
}))

async function act(): Promise<void> {
  error.value = null
  if (phase.value === 'available') {
    const result = await window.toolset.updateDownload()
    if (!result.ok) error.value = result.error
    else state.value = result.data
    return
  }
  if (phase.value === 'downloaded') {
    const result = await window.toolset.updateInstall()
    if (!result.ok) error.value = result.error
    return
  }
  const result = await window.toolset.updateCheck()
  if (!result.ok) error.value = result.error
  else state.value = result.data
}

onMounted(async () => {
  stop = window.toolset.onUpdateState((next) => {
    state.value = next
  })
  const result = await window.toolset.updateState()
  if (result.ok) state.value = result.data
})

onUnmounted(() => {
  stop?.()
})
</script>

<template>
  <div class="updater">
    <button
      class="updater-btn"
      :class="{ active: phase === 'available' || phase === 'downloaded' }"
      type="button"
      :disabled="!clickable"
      :title="title"
      @click="act"
    >
      <span v-if="showRing" class="updater-ring" :style="ringStyle" aria-hidden="true" />
      <span v-else-if="spinning" class="updater-spin" aria-hidden="true" />
      <span class="updater-text">{{ label }}</span>
      <span v-if="state?.version" class="updater-version">v{{ state.version }}</span>
    </button>
    <p v-if="error" class="updater-error">{{ error }}</p>
  </div>
</template>
