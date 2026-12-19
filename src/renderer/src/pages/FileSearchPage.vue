<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { FileHit, IndexStatus } from '../../../shared/contract'

/**
 * 文件搜索。
 *
 * 索引在主进程后台建，这里只发查询。
 * 不能每次现扫：一个大盘现扫要几十秒，那不叫搜索。
 */

const status = ref<IndexStatus | null>(null)
const hits = ref<FileHit[]>([])
const keyword = ref('')
const extInput = ref('')
const error = ref<string | null>(null)
const busy = ref(false)
const building = ref(false)

/** 输入停顿后再搜，避免每敲一个字母都发一次 IPC。 */
let debounce: ReturnType<typeof setTimeout> | null = null

const hasIndex = computed(() => Boolean(status.value?.builtAt))
const extList = computed(() =>
  extInput.value
    .split(/[\s,]+/)
    .map((item) => item.replace(/^\./, '').trim())
    .filter(Boolean)
)

async function loadStatus(): Promise<void> {
  const result = await window.toolset.indexStatus()
  if (result.ok) status.value = result.data
}

async function search(): Promise<void> {
  if (!hasIndex.value) return
  const q = keyword.value.trim()
  // 空关键词 + 无扩展名筛选时不搜：那样会把几十万条全倒出来，没意义。
  if (!q && extList.value.length === 0) {
    hits.value = []
    return
  }

  busy.value = true
  const result = await window.toolset.indexSearch({
    keyword: q,
    extensions: extList.value,
    limit: 300
  })
  busy.value = false
  if (result.ok) {
    hits.value = result.data
    error.value = null
  } else {
    error.value = result.error
  }
}

function onInput(): void {
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => {
    void search()
  }, 260)
}

async function rebuild(): Promise<void> {
  building.value = true
  error.value = null
  const result = await window.toolset.indexBuild()
  building.value = false
  if (result.ok) {
    status.value = result.data
    if (keyword.value.trim() || extList.value.length > 0) await search()
  } else {
    error.value = result.error
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 路径太长，只留最后两层，鼠标悬停看全文。 */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return path
  return `…\\${parts.slice(-2).join('\\')}`
}

function builtLabel(): string {
  const at = status.value?.builtAt
  if (!at) return '还没建立'
  const mins = Math.floor((Date.now() - at) / 60000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  return `${Math.floor(mins / 60)} 小时前`
}

let stopProgress: (() => void) | undefined

onMounted(() => {
  void loadStatus()
  stopProgress = window.toolset.onIndexProgress((next) => {
    status.value = next
  })
})

onUnmounted(() => {
  stopProgress?.()
  if (debounce) clearTimeout(debounce)
})
</script>

<template>
  <section class="page">
    <div class="page-head">
      <span class="page-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <circle cx="10.6" cy="10.6" r="6.4" />
          <path d="m15.4 15.4 4.4 4.4" stroke-linecap="round" />
        </svg>
      </span>
      <div class="page-head-text">
        <h1>文件搜索</h1>
        <p class="sub">索引在后台建好，搜的是文件名。跳过 node_modules、.git 这些目录。</p>
      </div>
      <div class="page-head-act">
        <button class="ghost" type="button" :disabled="building" @click="rebuild">
          {{ building ? '建索引中' : hasIndex ? '重建索引' : '建立索引' }}
        </button>
      </div>
    </div>

    <div class="facts">
      <div class="fact">
        已索引<b>{{ status?.entries ?? 0 }} 个文件</b>
      </div>
      <div class="fact">
        建立于<b>{{ builtLabel() }}</b>
      </div>
      <div v-if="status?.scanning" class="fact">
        正在扫<b>{{ status.currentRoot }}</b>
      </div>
    </div>

    <p v-if="status?.error" class="notice danger">{{ status.error }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <p v-if="!hasIndex && !status?.scanning" class="empty">
      还没有索引。点右上角「建立索引」，之后搜索才快。
    </p>

    <template v-if="hasIndex">
      <div class="toolbar">
        <input
          v-model="keyword"
          type="search"
          placeholder="文件名包含…（留空则只按类型筛）"
          @input="onInput"
        />
        <input
          v-model="extInput"
          class="ctl-sm ext-input"
          type="text"
          placeholder="类型：ts,vue,md"
          @input="onInput"
        />
        <span class="rowmeta">{{ busy ? '搜索中' : `${hits.length} 条` }}</span>
      </div>

      <p v-if="hits.length === 0" class="empty">
        {{ keyword.trim() || extList.length > 0 ? '没有匹配的文件' : '输入关键词开始搜索' }}
      </p>

      <div v-for="hit in hits" :key="hit.path" class="row" :title="hit.path">
        <span class="rowtext">
          <b>{{ hit.name }}</b>
          <span class="rowmeta">{{ formatSize(hit.size) }}</span>
          <span class="meta">{{ shortPath(hit.path) }}</span>
        </span>
      </div>
    </template>
  </section>
</template>
