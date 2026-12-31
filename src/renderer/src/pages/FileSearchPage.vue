<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref } from 'vue'
import type {
  ContentHit,
  DuplicateScanResult,
  FileHashResult,
  FileHit,
  IndexStatus
} from '../../../shared/contract'
import { defaultShortcuts, matchesShortcut } from '../../../shared/shortcuts'
import PageHead from '../components/PageHead.vue'
import { SettingsKey } from '../settings-context'

/**
 * 文件搜索。
 *
 * 索引在主进程后台建，这里只发查询。
 * 不能每次现扫：一个大盘现扫要几十秒，那不叫搜索。
 *
 * 结果行支持：单击选中、双击/Enter 打开、Ctrl+Enter 在资源管理器定位、
 * 行内按钮复制路径。所有文件动作都走主进程校验，这里只处理反馈。
 */

const settingsCtx = inject(SettingsKey, null)
const shortcuts = computed(() => settingsCtx?.settings.value.shortcuts ?? defaultShortcuts())

const rootRef = ref<HTMLElement | null>(null)
const mode = ref<'name' | 'content' | 'duplicates'>('name')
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

/** 最近一次「哈希」的结果，显示在结果列表上方。 */
const hashInfo = ref<(FileHashResult & { name: string }) | null>(null)
const hashing = ref<string | null>(null)

/* ---------- 按内容搜索（按需扫描，不依赖文件索引） ---------- */
const CONTENT_ROOT_KEY = 'toolset.fs.contentRoot'
const contentRoot = ref('')
const contentKeyword = ref('')
const useRegex = ref(false)
const caseSensitive = ref(false)
const contentHits = ref<ContentHit[]>([])
const contentBusy = ref(false)
const contentSearched = ref(false)
const contentCancelled = ref(false)
const contentNotice = ref<string | null>(null)

const activeHit = computed<FileHit | ContentHit | null>(() => {
  if (mode.value === 'name') return hits.value[activeIndex.value] ?? null
  if (mode.value === 'content') return contentHits.value[activeIndex.value] ?? null
  return null
})
const visibleCount = computed(() => {
  if (mode.value === 'name') return hits.value.length
  if (mode.value === 'content') return contentHits.value.length
  return 0
})

/* ---------- 重复文件（在索引里找，按需触发） ---------- */
const dupBusy = ref(false)
const dupResult = ref<DuplicateScanResult | null>(null)
const dupError = ref<string | null>(null)

const dupWasted = computed(() =>
  (dupResult.value?.groups ?? []).reduce((sum, group) => sum + group.wastedBytes, 0)
)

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
    // 索引变了，之前扫出来的重复文件不再作数。
    dupResult.value = null
    if (keyword.value.trim() || extList.value.length > 0) await search()
  } else {
    error.value = result.error
  }
}

async function scanDuplicates(): Promise<void> {
  if (dupBusy.value) return
  dupBusy.value = true
  dupError.value = null
  actionError.value = null
  clearNotice()
  let result
  try {
    result = await window.toolset.duplicatesScan()
  } catch (err) {
    dupBusy.value = false
    dupError.value = err instanceof Error ? err.message : String(err)
    return
  }
  dupBusy.value = false
  if (!result.ok) {
    dupError.value = result.error
    return
  }
  dupResult.value = result.data
}

function switchMode(next: 'name' | 'content' | 'duplicates'): void {
  if (mode.value === next) return
  mode.value = next
  activeIndex.value = -1
  error.value = null
  actionError.value = null
  clearNotice()
}

function rememberRoot(path: string): void {
  contentRoot.value = path
  try {
    localStorage.setItem(CONTENT_ROOT_KEY, path)
  } catch {
    /* 缓存不了只影响下次预填 */
  }
}

async function pickRoot(): Promise<void> {
  error.value = null
  const picked = await window.toolset.diskPickDir()
  if (!picked.ok) {
    error.value = picked.error
    return
  }
  if (picked.data) rememberRoot(picked.data)
}

async function runContentSearch(): Promise<void> {
  if (contentBusy.value) return
  const root = contentRoot.value.trim()
  const keyword = contentKeyword.value.trim()
  error.value = null
  actionError.value = null
  clearNotice()
  if (!root) {
    error.value = '先选择要搜索的目录'
    return
  }
  if (!keyword) {
    error.value = '输入要搜索的内容'
    return
  }
  contentBusy.value = true
  contentSearched.value = false
  contentCancelled.value = false
  contentNotice.value = null
  contentHits.value = []
  activeIndex.value = -1
  rememberRoot(root)
  let result
  try {
    result = await window.toolset.contentSearch({
      root,
      keyword,
      regex: useRegex.value,
      caseSensitive: caseSensitive.value,
      extensions: extList.value,
      limit: 200
    })
  } catch (err) {
    contentBusy.value = false
    error.value = err instanceof Error ? err.message : String(err)
    return
  }
  contentBusy.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  contentSearched.value = true
  contentHits.value = result.data.hits
  activeIndex.value = result.data.hits.length > 0 ? 0 : -1
  contentCancelled.value = result.data.cancelled
  if (result.data.cancelled) {
    contentNotice.value = '已取消搜索'
  } else if (result.data.truncated) {
    contentNotice.value = '结果可能不全；补充关键词或缩小目录可看全'
  }
}

async function cancelContentSearch(): Promise<void> {
  await window.toolset.contentSearchCancel()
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
  if (visibleCount.value === 0) return
  const next = activeIndex.value + delta
  if (next < 0 || next >= visibleCount.value) return
  activeIndex.value = next
  void nextTick(() => {
    document.querySelector('.fs-row.is-on')?.scrollIntoView({ block: 'nearest' })
  })
}

function onKeydown(event: KeyboardEvent): void {
  // 页面切回首页后组件仍挂载（v-show），此时不接管按键
  if (!rootRef.value || rootRef.value.offsetParent === null) return
  // 重复文件是分组列表，没有「当前行」的概念，不接管上下键与回车
  if (mode.value === 'duplicates') return
  if (event.isComposing || visibleCount.value === 0) return
  const target = event.target as HTMLElement | null
  // 命令面板等浮层里的按键交给浮层
  if (target?.closest?.('.overlay')) return
  // 内容搜索栏里的输入与按钮自己处理回车 / 空格，不抢结果打开逻辑
  if (mode.value === 'content' && target?.closest?.('.fs-content-bar')) return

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
    const hit = activeHit.value ?? (mode.value === 'name' ? hits.value[0] : contentHits.value[0])
    if (!hit) return
    const reveal = matchesShortcut(event, shortcuts.value.fileReveal)
    const bare = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    if (!reveal && !bare) return
    event.preventDefault()
    if (reveal) void revealHit(hit)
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
  try {
    contentRoot.value = localStorage.getItem(CONTENT_ROOT_KEY) ?? ''
  } catch {
    contentRoot.value = ''
  }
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
      :sub="
        mode === 'name'
          ? '搜的是文件名，跳过 node_modules、.git 这些目录。'
          : mode === 'content'
            ? '按文件内容搜索所选目录。'
            : '在索引里找内容完全相同的文件，只读不删。'
      "
    >
      <template #actions>
        <button
          v-if="mode === 'name'"
          class="ghost"
          type="button"
          :disabled="building"
          @click="rebuild"
        >
          {{ building ? '建索引中' : hasIndex ? '重建索引' : '建立索引' }}
        </button>
      </template>
    </PageHead>

    <div class="fs-modes">
      <div class="seg" role="group" aria-label="搜索方式">
        <button type="button" :aria-pressed="mode === 'name'" @click="switchMode('name')">
          按文件名
        </button>
        <button type="button" :aria-pressed="mode === 'content'" @click="switchMode('content')">
          按内容
        </button>
      </div>
    </div>

    <p v-if="error" class="notice danger">{{ error }}</p>

    <template v-if="mode === 'name'">
      <div class="facts">
        <div class="fact">
          已索引<b>{{ status?.entries ?? 0 }} 个文件</b>
        </div>
        <div class="fact">
          更新于<b>{{ builtLabel() }}</b>
        </div>
        <div v-if="hasIndex" class="fact">
          自动更新<b :class="status?.watching ? 'ok' : ''">{{
            status?.refreshing ? '刷新中' : status?.watching ? '已开启' : '未开启'
          }}</b>
        </div>
        <div v-if="status?.scanning" class="fact">
          正在扫<b>{{ status.currentRoot }}</b>
        </div>
      </div>

      <p v-if="status?.error" class="notice danger">{{ status.error }}</p>

      <p v-if="hasIndex && !status?.watching && !status?.scanning" class="notice">
        没有在监听文件变化（权限不足或所在磁盘不支持），新文件不会自动进入索引；可点「重建索引」刷新。
      </p>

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
            <button class="fs-act" type="button" @click="copyHash(hashInfo.md5, 'MD5')">
              复制
            </button>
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
    </template>

    <template v-else-if="mode === 'content'">
      <form class="fs-content-bar" @submit.prevent="runContentSearch">
        <div class="fs-root-row">
          <input
            v-model="contentRoot"
            class="ctl-sm fs-root"
            type="text"
            placeholder="要搜索的目录（可点右侧选择）"
            autocomplete="off"
            spellcheck="false"
          />
          <button class="ghost" type="button" :disabled="contentBusy" @click="pickRoot">
            选择目录
          </button>
        </div>
        <div class="toolbar">
          <input v-model="contentKeyword" type="search" placeholder="文件内容包含…（回车搜索）" />
          <input
            v-model="extInput"
            class="ctl-sm ext-input"
            type="text"
            placeholder="类型：ts,vue,md"
          />
          <label class="checkline">
            <input v-model="useRegex" type="checkbox" />
            正则
          </label>
          <label class="checkline">
            <input v-model="caseSensitive" type="checkbox" />
            区分大小写
          </label>
          <button class="ghost primary" type="submit" :disabled="contentBusy">
            {{ contentBusy ? '搜索中…' : '搜索' }}
          </button>
          <button v-if="contentBusy" class="ghost" type="button" @click="cancelContentSearch">
            取消
          </button>
          <span v-if="contentSearched && !contentBusy" class="rowmeta">
            {{ contentHits.length }} 条
          </span>
        </div>
      </form>

      <p v-if="contentBusy" class="notice loading-line">
        <span class="spinner" aria-hidden="true" />
        正在搜索文件内容…
      </p>
      <p v-if="contentNotice" class="notice">{{ contentNotice }}</p>

      <p v-if="actionError" class="notice danger">{{ actionError }}</p>
      <p v-if="actionNotice" class="notice">{{ actionNotice }}</p>

      <p
        v-if="contentSearched && !contentBusy && !contentCancelled && contentHits.length === 0"
        class="empty"
      >
        没有匹配的内容
      </p>

      <div v-if="contentHits.length > 0" class="fs-list" role="listbox" aria-label="内容搜索结果">
        <div
          v-for="(hit, index) in contentHits"
          :key="hit.path + ':' + hit.line"
          class="row fs-row"
          :class="{ 'is-on': index === activeIndex }"
          role="option"
          :aria-selected="index === activeIndex"
          :title="hit.path"
          @click="activeIndex = index"
          @dblclick="openHit(hit)"
        >
          <span class="rowtext fs-content-rowtext">
            <span class="fs-content-head">
              <b>{{ hit.name }}:{{ hit.line }}</b>
              <span class="rowmeta">{{ shortPath(hit.path) }}</span>
            </span>
            <code class="fs-snippet">{{ hit.text }}</code>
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
          </div>
        </div>
      </div>
      <p v-if="contentHits.length > 0 && !contentBusy" class="fs-tip fs-content-tip">
        双击打开 · ↑↓ 选择
      </p>
    </template>

    <template v-else>
      <div class="toolbar">
        <button
          class="ghost primary"
          type="button"
          :disabled="dupBusy || !hasIndex"
          @click="scanDuplicates"
        >
          {{ dupBusy ? '扫描中…' : dupResult ? '重新扫描' : '开始扫描' }}
        </button>
        <span v-if="!hasIndex" class="rowmeta">先建立文件索引，再扫描重复文件</span>
        <span v-else-if="dupResult && !dupBusy" class="rowmeta">
          {{ dupResult.groups.length }} 组 · 可回收 {{ formatSize(dupWasted) }} · 算了
          {{ dupResult.hashed }} 个文件的哈希（{{ (dupResult.elapsedMs / 1000).toFixed(1) }} 秒）
        </span>
      </div>

      <p v-if="dupError" class="notice danger">{{ dupError }}</p>
      <p v-if="actionError" class="notice danger">{{ actionError }}</p>
      <p v-if="actionNotice" class="notice">{{ actionNotice }}</p>
      <p v-if="dupBusy" class="notice loading-line">
        <span class="spinner" aria-hidden="true" />
        正在按体积挑候选、算哈希…
      </p>
      <p v-if="dupResult?.truncated && !dupBusy" class="notice">
        候选太多或文件太大，这次只算了一部分；结果可能不全。
      </p>

      <p v-if="dupResult && !dupBusy && dupResult.groups.length === 0" class="empty">
        没有发现内容完全相同的文件
      </p>

      <div
        v-if="dupResult && dupResult.groups.length > 0 && !dupBusy"
        class="fs-list"
        role="list"
        aria-label="重复文件分组"
      >
        <div v-for="group in dupResult.groups" :key="group.hash" class="fs-dup-group">
          <div class="fs-dup-head">
            <b>{{ formatSize(group.size) }} × {{ group.files.length }} 个</b>
            <span class="rowmeta">可回收 {{ formatSize(group.wastedBytes) }}</span>
          </div>
          <div v-for="file in group.files" :key="file.path" class="row fs-row" :title="file.path">
            <span class="rowtext">
              <b>{{ file.name }}</b>
              <span class="meta">{{ shortPath(file.path) }}</span>
            </span>
            <div class="fs-acts">
              <button class="fs-act" type="button" @click.stop="openHit(file)">打开</button>
              <button class="fs-act" type="button" @click.stop="revealHit(file)">定位</button>
              <button class="fs-act" type="button" @click.stop="copyPath(file)">复制路径</button>
            </div>
          </div>
        </div>
      </div>
      <p v-if="dupResult && dupResult.groups.length > 0 && !dupBusy" class="fs-tip fs-content-tip">
        只读：这里不删文件，要清理请到「磁盘清理」。
      </p>
    </template>
  </section>
</template>

<style scoped>
.fact b.ok {
  color: var(--ok);
}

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

.fs-dup-group + .fs-dup-group {
  border-top: 1px solid var(--line-1);
}

.fs-dup-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--line-1);
  background: var(--bg-1);
}

.fs-dup-head b {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 600;
}

.fs-dup-head .rowmeta {
  margin-left: 0;
}

.fs-dup-group .fs-row:last-child {
  border-bottom: 0;
}

.fs-modes {
  display: flex;
  flex: none;
  align-items: center;
  margin-bottom: 8px;
}

.fs-content-bar {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 8px;
  margin: 2px 0 8px;
}

.fs-content-bar .toolbar {
  flex-wrap: wrap;
  margin: 0;
}

.fs-root-row {
  display: flex;
  gap: 8px;
}

.fs-root {
  flex: 1;
  min-width: 0;
}

.fs-content-bar .checkline {
  flex: none;
  white-space: nowrap;
}

.fs-content-rowtext {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.fs-content-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.fs-content-head b {
  flex: none;
  color: var(--ink);
  font-weight: 600;
}

.fs-content-head .rowmeta {
  margin-left: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fs-snippet {
  overflow: hidden;
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: 17px;
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.fs-content-tip {
  margin: 6px 2px 0;
}
</style>
