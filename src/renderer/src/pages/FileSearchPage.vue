<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { FileHashResult, FileHit, IndexStatus } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 文件搜索。
 *
 * 索引在主进程后台建，这里只发查询。
 * 不能每次现扫：一个大盘现扫要几十秒，那不叫搜索。
 *
 * 结果行支持：单击选中、双击/Enter 打开、Ctrl+Enter 在资源管理器定位、
 * 行内按钮复制路径。所有文件动作都走主进程校验，这里只处理反馈。
 */

const rootRef = ref<HTMLElement | null>(null)
const status = ref<IndexStatus | null>(null)
const hits = ref<FileHit[]>([])
const keyword = ref('')
const extInput = ref('')
const error = ref<string | null>(null)
const busy = ref(false)
const building = ref(false)

/** 当前选中的结果下标，-1 表示没有结果。 */
const activeIndex = ref(-1)
const actionError = ref<string | null>(null)
const actionNotice = ref<string | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

const activeHit = computed(() => hits.value[activeIndex.value] ?? null)

/** 最近一次「哈希」的结果，显示在结果列表上方。 */
const hashInfo = ref<(FileHashResult & { name: string }) | null>(null)
const hashing = ref<string | null>(null)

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
    activeIndex.value = -1
    actionError.value = null
    clearNotice()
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
    activeIndex.value = result.data.length > 0 ? 0 : -1
    hashInfo.value = null
    error.value = null
    actionError.value = null
    clearNotice()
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
  actionError.value = null
  clearNotice()
  const result = await window.toolset.indexBuild()
  building.value = false
  if (result.ok) {
    status.value = result.data
    if (keyword.value.trim() || extList.value.length > 0) await search()
  } else {
    error.value = result.error
  }
}

/* ---------- 文件动作 ---------- */

function clearNotice(): void {
  actionNotice.value = null
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
}

function showNotice(text: string): void {
  if (noticeTimer) clearTimeout(noticeTimer)
  actionNotice.value = text
  noticeTimer = setTimeout(() => {
    actionNotice.value = null
    noticeTimer = null
  }, 1600)
}

async function openHit(hit: FileHit): Promise<void> {
  actionError.value = null
  clearNotice()
  const result = await window.toolset.fileOpen(hit.path)
  if (!result.ok) actionError.value = result.error
}

async function revealHit(hit: FileHit): Promise<void> {
  actionError.value = null
  clearNotice()
  const result = await window.toolset.fileReveal(hit.path)
  if (!result.ok) actionError.value = result.error
}

async function copyPath(hit: FileHit): Promise<void> {
  actionError.value = null
  const result = await window.toolset.fileCopyPath(hit.path)
  if (result.ok) showNotice('已复制路径')
  else actionError.value = result.error
}

async function hashHit(hit: FileHit): Promise<void> {
  actionError.value = null
  clearNotice()
  hashing.value = hit.path
  const result = await window.toolset.fileHash(hit.path)
  hashing.value = null
  if (!result.ok) {
    actionError.value = result.error
    return
  }
  hashInfo.value = { ...result.data, name: hit.name }
}

async function copyHash(text: string, label: string): Promise<void> {
  actionError.value = null
  const result = await window.toolset.copyText(text)
  if (result.ok) showNotice(`已复制 ${label}`)
  else actionError.value = result.error
}

/* ---------- 键盘选择 ---------- */

function moveActive(delta: number): void {
  if (hits.value.length === 0) return
  const next = activeIndex.value + delta
  if (next < 0 || next >= hits.value.length) return
  activeIndex.value = next
  void nextTick(() => {
    document.querySelector('.fs-row.is-on')?.scrollIntoView({ block: 'nearest' })
  })
}

function onKeydown(event: KeyboardEvent): void {
  // 页面切回首页后组件仍挂载（v-show），此时不接管按键
  if (!rootRef.value || rootRef.value.offsetParent === null) return
  if (event.isComposing || hits.value.length === 0) return
  const target = event.target as HTMLElement | null
  // 命令面板等浮层里的按键交给浮层
  if (target?.closest?.('.overlay')) return

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      if (!target.closest('.fs-page')) return
    }
    event.preventDefault()
    if (activeIndex.value < 0) activeIndex.value = 0
    else moveActive(event.key === 'ArrowDown' ? 1 : -1)
    return
  }

  if (event.key === 'Enter') {
    // 焦点在行内按钮上时，回车应触发那个按钮本身
    if (target?.closest('button')) return
    const hit = activeHit.value ?? hits.value[0]
    if (!hit) return
    event.preventDefault()
    if (event.ctrlKey || event.metaKey) void revealHit(hit)
    else void openHit(hit)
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
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  stopProgress?.()
  if (debounce) clearTimeout(debounce)
  clearNotice()
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <section ref="rootRef" class="page fs-page">
    <PageHead
      icon="search"
      title="文件搜索"
      sub="索引在后台建好，搜的是文件名。跳过 node_modules、.git 这些目录。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="building" @click="rebuild">
          {{ building ? '建索引中' : hasIndex ? '重建索引' : '建立索引' }}
        </button>
      </template>
    </PageHead>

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
        <span v-if="hits.length > 0 && !busy" class="fs-tip">双击打开 · ↑↓ 选择</span>
      </div>

      <p v-if="actionError" class="notice danger">{{ actionError }}</p>
      <p v-if="actionNotice" class="notice">{{ actionNotice }}</p>

      <div v-if="hashInfo" class="fs-hash">
        <div class="fs-hash-head">
          <b>{{ hashInfo.name }}</b>
          <span class="rowmeta">{{ formatSize(hashInfo.size) }}</span>
          <span class="grow" />
          <button class="fs-act" type="button" @click="hashInfo = null">关闭</button>
        </div>
        <div class="fs-hash-row">
          <span class="fs-hash-label">SHA-256</span>
          <code class="fs-hash-code">{{ hashInfo.sha256 }}</code>
          <button class="fs-act" type="button" @click="copyHash(hashInfo.sha256, 'SHA-256')">
            复制
          </button>
        </div>
        <div class="fs-hash-row">
          <span class="fs-hash-label">MD5</span>
          <code class="fs-hash-code">{{ hashInfo.md5 }}</code>
          <button class="fs-act" type="button" @click="copyHash(hashInfo.md5, 'MD5')">复制</button>
        </div>
      </div>

      <p v-if="hits.length === 0" class="empty">
        {{ keyword.trim() || extList.length > 0 ? '没有匹配的文件' : '输入关键词开始搜索' }}
      </p>

      <div v-else class="fs-list" role="listbox" aria-label="搜索结果">
        <div
          v-for="(hit, index) in hits"
          :key="hit.path"
          class="row fs-row"
          :class="{ 'is-on': index === activeIndex }"
          role="option"
          :aria-selected="index === activeIndex"
          :title="hit.path"
          @click="activeIndex = index"
          @dblclick="openHit(hit)"
        >
          <span class="rowtext">
            <b>{{ hit.name }}</b>
            <span class="rowmeta">{{ formatSize(hit.size) }}</span>
            <span class="meta">{{ shortPath(hit.path) }}</span>
          </span>
          <div class="fs-acts" @dblclick.stop>
            <button
              class="fs-act"
              type="button"
              title="用默认程序打开（Enter）"
              @click.stop="openHit(hit)"
            >
              打开
            </button>
            <button
              class="fs-act"
              type="button"
              title="在资源管理器中显示（Ctrl+Enter）"
              @click.stop="revealHit(hit)"
            >
              定位
            </button>
            <button class="fs-act" type="button" title="复制完整路径" @click.stop="copyPath(hit)">
              复制路径
            </button>
            <button
              class="fs-act"
              type="button"
              title="计算 SHA-256 与 MD5"
              :disabled="hashing === hit.path"
              @click.stop="hashHit(hit)"
            >
              {{ hashing === hit.path ? '计算中' : '哈希' }}
            </button>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.fs-tip {
  flex: none;
  color: var(--dim);
  font-size: var(--fs-caption);
  white-space: nowrap;
}

.fs-list {
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  background: var(--bg-2);
}

.fs-row {
  gap: 10px;
  padding: 6px 10px;
  cursor: default;
  user-select: none;
}

.fs-row:last-child {
  border-bottom: 0;
}

.fs-row.is-on,
.fs-row.is-on:hover {
  background: var(--accent-soft);
  box-shadow: inset 2px 0 0 var(--accent);
}

.fs-acts {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s;
}

.fs-row:hover .fs-acts,
.fs-row.is-on .fs-acts,
.fs-row:focus-within .fs-acts {
  opacity: 1;
  pointer-events: auto;
}

.fs-act {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--ctl-line);
  border-radius: 4px;
  background: var(--bg-2);
  color: var(--ink);
  font-size: var(--fs-meta);
  line-height: 1;
  white-space: nowrap;
  transition:
    background 0.1s,
    border-color 0.1s;
}

.fs-act:hover {
  background: var(--bg-hover);
}

.fs-act:active {
  background: var(--bg-active);
}

.fs-hash {
  flex: none;
  margin: 6px 0;
  padding: 8px 10px;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-2);
}

.fs-hash-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.fs-hash-head b {
  overflow: hidden;
  color: var(--ink);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fs-hash-head .rowmeta {
  flex: none;
  margin-left: 0;
}

.fs-hash-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
}

.fs-hash-label {
  flex: none;
  width: 56px;
  color: var(--faint);
  font-size: var(--fs-meta);
}

.fs-hash-code {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  white-space: nowrap;
  user-select: text;
}
</style>
