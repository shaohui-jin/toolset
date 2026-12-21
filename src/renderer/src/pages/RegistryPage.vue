<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { RegistrySpeed, RegistryState } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

const state = ref<RegistryState | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const testing = ref(false)
const progress = ref<{ tested: number; total: number } | null>(null)
const customUrl = ref('')
const applying = ref<string | null>(null)

let stop: (() => void) | undefined

/** 最快的那条速度，用来把横条按比例拉开差距。 */
const fastest = computed(() =>
  Math.max(0, ...(state.value?.speeds ?? []).map((item) => item.mbps ?? 0))
)

const hasSpeeds = computed(() => (state.value?.speeds ?? []).length > 0)

function humanMs(ms: number | null): string {
  return ms === null ? '—' : `${ms} ms`
}

function humanSpeed(mbps: number | null): string {
  return mbps === null ? '—' : `${mbps.toFixed(2)} MB/s`
}

function barWidth(speed: RegistrySpeed): string {
  if (!speed.mbps || fastest.value <= 0) return '0%'
  return `${Math.max(3, Math.round((speed.mbps / fastest.value) * 100))}%`
}

function isCurrent(url: string): boolean {
  const current = state.value?.current
  if (!current) return false
  return current.replace(/\/+$/, '') === url.replace(/\/+$/, '')
}

function load(next: RegistryState): void {
  state.value = next
}

async function refresh(): Promise<void> {
  const result = await window.toolset.registryState()
  if (result.ok) load(result.data)
  else error.value = result.error
}

async function runTest(): Promise<void> {
  if (testing.value) return
  testing.value = true
  error.value = null
  notice.value = null
  progress.value = { tested: 0, total: state.value?.sources.length ?? 4 }
  const result = await window.toolset.registryTest()
  testing.value = false
  progress.value = null
  if (result.ok) {
    await refresh()
    notice.value = '测速完成。tarball 那一列是真正下包的速度，参考它更有意义。'
  } else {
    error.value = result.error
  }
}

async function apply(url: string): Promise<void> {
  if (applying.value) return
  applying.value = url
  error.value = null
  notice.value = null
  const result = await window.toolset.registrySet(url)
  applying.value = null
  if (result.ok) {
    load(result.data)
    notice.value = `已切换到 ${url}。新开的终端才生效，已经跑着的 npm 进程要重启。`
  } else {
    error.value = result.error
  }
}

async function applyCustom(): Promise<void> {
  const url = customUrl.value.trim()
  if (!url) {
    error.value = '先填一个源地址'
    return
  }
  await apply(url)
}

async function restore(): Promise<void> {
  error.value = null
  notice.value = null
  const result = await window.toolset.registryRestore()
  if (result.ok) {
    load(result.data)
    notice.value = '已恢复切换前的 ~/.npmrc'
  } else {
    error.value = result.error
  }
}

onMounted(() => {
  stop = window.toolset.onRegistryProgress((tested, total) => {
    progress.value = { tested, total }
  })
  void refresh()
})

onUnmounted(() => stop?.())
</script>

<template>
  <section class="page">
    <PageHead
      icon="registry"
      title="npm 源"
      sub="测速后一键切换。只改 ~/.npmrc 里的 registry 一行，其他配置原样保留。"
    />

    <div class="facts">
      <div class="fact wide">
        当前源<b>{{ state?.current ?? '没有配置（走 npm 默认）' }}</b>
      </div>
      <div class="fact">
        配置文件<b>{{ state?.userconfig ?? '—' }}</b>
      </div>
    </div>

    <div class="toolbar">
      <button class="ghost" type="button" :disabled="testing" @click="runTest">
        {{ testing ? `测速中 ${progress?.tested ?? 0}/${progress?.total ?? 4}` : '开始测速' }}
      </button>
      <button class="ghost danger" type="button" :disabled="!state?.hasBackup" @click="restore">
        恢复上次配置
      </button>
    </div>
    <p v-if="!state?.hasBackup" class="hint">
      还没有备份。第一次切换源时会自动把 ~/.npmrc 备份下来。
    </p>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <h2 class="sect">测速结果<span v-if="!hasSpeeds" class="meta">还没测过</span></h2>
    <p v-if="!hasSpeeds" class="empty">点「开始测速」看各源的实际速度</p>

    <div v-for="speed in state?.speeds ?? []" :key="speed.id" class="speed-row">
      <span class="rowtext">
        <b>{{ speed.name }}</b>
        <span v-if="isCurrent(speed.url)" class="badge">当前</span>
        <span class="rowmeta">
          元数据 {{ humanMs(speed.metaMs) }} · 下载 {{ humanSpeed(speed.mbps) }} ·
          {{ speed.url }}
        </span>
        <span v-if="speed.error" class="rowmeta danger-text">{{ speed.error }}</span>
        <span class="bar speed-bar">
          <span class="bar-fill" :style="{ width: barWidth(speed) }" />
        </span>
      </span>
      <button
        class="texty"
        type="button"
        :disabled="isCurrent(speed.url) || Boolean(applying)"
        @click="apply(speed.url)"
      >
        {{ isCurrent(speed.url) ? '使用中' : applying === speed.url ? '切换中' : '切换' }}
      </button>
    </div>

    <h2 class="sect">自定义源</h2>
    <div class="toolbar">
      <input v-model="customUrl" type="text" placeholder="https://registry.example.com" />
      <button class="ghost" type="button" :disabled="Boolean(applying)" @click="applyCustom">
        切换
      </button>
    </div>
    <p class="hint">
      只接受 http 或 https 地址。切换后如果装包异常，用上面的「恢复上次配置」退回。
    </p>
  </section>
</template>
