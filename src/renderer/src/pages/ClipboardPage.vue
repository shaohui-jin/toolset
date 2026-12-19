<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { ClipItem } from '../../../shared/contract'

/**
 * 剪贴板历史。
 *
 * 数据由主进程后台轮询写入，这里只读 + 搜索 + 回填。
 * 页面不负责监听剪贴板 —— 那必须在主进程做，窗口隐藏时也要工作。
 */

const items = ref<ClipItem[]>([])
const keyword = ref('')
const paused = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)

/** 图片的 data URL 缓存。按需拉，不一次拉全部 —— 几十张截图会很慢。 */
const images = ref<Map<string, string>>(new Map())

const visible = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter((item) => item.text.toLowerCase().includes(q))
})

/** 文本条目给一个单行摘要：换行压成空格，太长截断。 */
function summary(item: ClipItem): string {
  if (item.kind === 'image') return `图片 ${item.text}`
  const oneLine = item.text.replace(/\s+/g, ' ').trim()
  return oneLine.length > 160 ? `${oneLine.slice(0, 160)}…` : oneLine
}

/** 时间显示成「刚刚 / N 分钟前 / 日期」，精确到秒没意义。 */
function when(at: number): string {
  const diff = Date.now() - at
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return new Date(at).toLocaleDateString('zh-CN')
}

async function load(): Promise<void> {
  const result = await window.toolset.clipList()
  if (result.ok) items.value = result.data
  else error.value = result.error

  const state = await window.toolset.clipPaused()
  if (state.ok) paused.value = state.data
}

/** 图片按需加载。已经在缓存里就直接返回。 */
async function ensureImage(thumb: string): Promise<void> {
  if (!thumb || images.value.has(thumb)) return
  const result = await window.toolset.clipImage(thumb)
  if (!result.ok) return
  const next = new Map(images.value)
  next.set(thumb, result.data)
  images.value = next
}

async function copy(item: ClipItem): Promise<void> {
  busy.value = true
  const result = await window.toolset.clipCopy(item.id)
  busy.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value = '已复制到剪贴板'
  // 提示自动消失，避免一直占着一行。
  setTimeout(() => (notice.value = null), 1800)
}

async function remove(item: ClipItem): Promise<void> {
  const result = await window.toolset.clipRemove(item.id)
  if (result.ok) items.value = result.data
  else error.value = result.error
}

async function pin(item: ClipItem): Promise<void> {
  const result = await window.toolset.clipTogglePin(item.id)
  if (result.ok) items.value = result.data
  else error.value = result.error
}

async function clearAll(): Promise<void> {
  busy.value = true
  const result = await window.toolset.clipClear()
  busy.value = false
  if (result.ok) {
    items.value = result.data
    images.value = new Map()
    notice.value = '已清空（置顶项也一起删了）'
  } else {
    error.value = result.error
  }
}

async function togglePause(): Promise<void> {
  const result = await window.toolset.clipTogglePause()
  if (result.ok) paused.value = result.data
}

let stopChanged: (() => void) | undefined

onMounted(() => {
  void load()
  stopChanged = window.toolset.onClipChanged((next) => {
    items.value = next
  })
})

onUnmounted(() => {
  stopChanged?.()
})
</script>

<template>
  <section class="page">
    <div class="page-head">
      <span class="page-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <rect x="7" y="4" width="10" height="4" rx="1.4" />
          <path
            d="M8.6 6H6.4A2.4 2.4 0 0 0 4 8.4v9.2A2.4 2.4 0 0 0 6.4 20h11.2a2.4 2.4 0 0 0 2.4-2.4V8.4A2.4 2.4 0 0 0 17.6 6h-2.2"
          />
        </svg>
      </span>
      <div class="page-head-text">
        <h1>剪贴板</h1>
        <p class="sub">关掉窗口也在记录。密码、私钥、Token 不会被记下。</p>
      </div>
      <div class="page-head-act">
        <button class="ghost" type="button" :disabled="busy" @click="togglePause">
          {{ paused ? '继续记录' : '暂停记录' }}
        </button>
        <button
          class="ghost danger"
          type="button"
          :disabled="busy || items.length === 0"
          @click="clearAll"
        >
          清空
        </button>
      </div>
    </div>

    <p v-if="paused" class="notice">记录已暂停。托盘菜单里也能恢复。</p>
    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="toolbar">
      <input v-model="keyword" type="search" placeholder="搜索历史内容" />
      <span class="rowmeta">{{ visible.length }} / {{ items.length }} 条</span>
    </div>

    <p v-if="visible.length === 0" class="empty">
      {{ items.length === 0 ? '还没有记录。复制点东西就会出现在这里。' : '没有匹配的内容' }}
    </p>

    <div
      v-for="item in visible"
      :key="item.id"
      class="row clip-row"
      :class="{ 'clip-pinned': item.pinned }"
    >
      <span class="clip-kind" :class="item.kind">
        {{ item.kind === 'image' ? '图' : '文' }}
      </span>
      <span class="rowtext">
        <span v-if="item.kind === 'image'" class="clip-thumb-wrap">
          <img
            v-if="images.get(item.thumb)"
            class="clip-thumb"
            :src="images.get(item.thumb)"
            alt=""
            @load="ensureImage(item.thumb)"
          />
          <button v-else class="texty" type="button" @click="ensureImage(item.thumb)">
            查看图片
          </button>
        </span>
        <b v-else class="clip-text">{{ summary(item) }}</b>
        <span class="rowmeta">{{ when(item.at) }}</span>
      </span>
      <button class="texty" type="button" :disabled="busy" @click="copy(item)">复制</button>
      <button class="texty" type="button" :disabled="busy" @click="pin(item)">
        {{ item.pinned ? '取消置顶' : '置顶' }}
      </button>
      <button class="texty danger" type="button" :disabled="busy" @click="remove(item)">
        删除
      </button>
    </div>
  </section>
</template>
