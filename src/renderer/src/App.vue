<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import ToolIcon from './components/ToolIcon.vue'
import UpdateButton from './components/UpdateButton.vue'
import { installSelectAllGuard } from './select-all'
import { detectClipboard, type ClipAction, type ClipHint } from '../../shared/clipboard-detect'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from './tools/nav'
import { DEFAULT_TOOL, entries, groupTools, type ToolEntry } from './tools'

const all = entries()
const groups = computed(() => groupTools(all))

const view = ref<'home' | 'tool'>('home')
const page = ref(DEFAULT_TOOL)
/** 跳到工具页时携带的参数；普通打开时为 null。 */
const payload = ref<ToolPayload | null>(null)

/** 当前工具，用于顶部面包屑与页面挂载。 */
const current = computed<ToolEntry>(() => all.find((item) => item.id === page.value) ?? all[0]!)

/* ---------------- 最近使用 ---------------- */
const RECENT_KEY = 'toolset.recent.tools'
const FALLBACK_RECENT = ['clipboard', 'projects', 'database', 'local']
const recentIds = ref<string[]>([])

function loadRecent(): void {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : null
    recentIds.value = Array.isArray(list)
      ? list.filter((id): id is string => typeof id === 'string' && all.some((t) => t.id === id))
      : []
  } catch {
    recentIds.value = []
  }
  if (recentIds.value.length === 0) recentIds.value = [...FALLBACK_RECENT]
}

const recentTools = computed(() =>
  recentIds.value
    .map((id) => all.find((item) => item.id === id))
    .filter((item): item is ToolEntry => Boolean(item))
    .slice(0, 4)
)

function remember(id: string): void {
  const next = [id, ...recentIds.value.filter((item) => item !== id)].slice(0, 4)
  recentIds.value = next
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    /* 存不了就算了，不影响使用 */
  }
}

/* ---------------- 视图切换 ---------------- */
function goHome(): void {
  view.value = 'home'
  closePalette()
}

function openTool(id: string, next?: ToolPayload): void {
  if (!all.some((item) => item.id === id)) return
  page.value = id
  payload.value = next ?? null
  view.value = 'tool'
  remember(id)
  closePalette()
}

provide(OpenToolKey, openTool)
provide(ToolPayloadKey, payload)

/* ---------------- 剪贴板识别 ---------------- */
/** 首页的剪贴板快捷条：认出 JSON / JWT / 链接 / host:port 时给一个主动作。 */
const clipHint = ref<ClipHint | null>(null)

async function refreshClipHint(): Promise<void> {
  try {
    const result = await window.toolset.clipReadText()
    clipHint.value = result.ok ? detectClipboard(result.data) : null
  } catch {
    clipHint.value = null
  }
}

function runClipAction(action: ClipAction): void {
  openTool(action.toolId, action.params)
}

watch(view, (value) => {
  if (value === 'home') void refreshClipHint()
})

/* ---------------- 命令面板 ---------------- */
const paletteOpen = ref(false)
const palQuery = ref('')
const palIndex = ref(0)
const palInput = ref<HTMLInputElement | null>(null)

interface PalGroup {
  name: string
  items: ToolEntry[]
}

const filteredGroups = computed<PalGroup[]>(() => {
  const q = palQuery.value.trim().toLowerCase()
  return groups.value
    .map((group) => ({
      name: group.name,
      items: group.items.filter((item) => {
        if (!q) return true
        const hay = `${item.name} ${item.id} ${item.group} ${item.hint}`.toLowerCase()
        return hay.includes(q)
      })
    }))
    .filter((group) => group.items.length > 0)
})

const flatResults = computed<ToolEntry[]>(() =>
  filteredGroups.value.flatMap((group) => group.items)
)

const filteredCount = computed(() => flatResults.value.length)

watch([palQuery, paletteOpen], () => {
  palIndex.value = 0
})

function openPalette(): void {
  paletteOpen.value = true
  palQuery.value = ''
  palIndex.value = 0
  void nextTick(() => palInput.value?.focus())
}

function closePalette(): void {
  paletteOpen.value = false
  palQuery.value = ''
  palInput.value?.blur()
}

function pick(id: string): void {
  openTool(id)
}

function moveSel(dir: number): void {
  const total = flatResults.value.length
  if (total === 0) return
  palIndex.value = Math.max(0, Math.min(total - 1, palIndex.value + dir))
  void nextTick(() => {
    const el = document.querySelector<HTMLElement>('.pal-row.is-on')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function onKeydown(e: KeyboardEvent): void {
  const key = (e.key || '').toLowerCase()

  if ((e.ctrlKey || e.metaKey) && key === 'k') {
    e.preventDefault()
    if (paletteOpen.value) closePalette()
    else openPalette()
    return
  }
  if (e.altKey && (e.code === 'Space' || key === ' ')) {
    e.preventDefault()
    openPalette()
    return
  }
  if (key === 'escape') {
    if (paletteOpen.value) {
      e.preventDefault()
      closePalette()
    }
    return
  }
  if (!paletteOpen.value) return

  if (key === 'arrowdown') {
    e.preventDefault()
    moveSel(1)
    return
  }
  if (key === 'arrowup') {
    e.preventDefault()
    moveSel(-1)
    return
  }
  if (key === 'enter') {
    e.preventDefault()
    const item = flatResults.value[palIndex.value]
    if (item) openTool(item.id)
  }
}

/* ---------------- 窗口控制 ---------------- */
function minimize(): void {
  void window.toolset.windowMinimize()
}

function toggleMaximize(): void {
  void window.toolset.windowToggleMaximize()
}

function closeWindow(): void {
  void window.toolset.windowClose()
}

const maximized = ref(false)
let stopMaximized: (() => void) | undefined
let stopSelectAll: (() => void) | undefined
let stopClip: (() => void) | undefined
let stopOpenTool: (() => void) | undefined

onMounted(() => {
  loadRecent()
  stopSelectAll = installSelectAllGuard()
  stopMaximized = window.toolset.onWindowMaximized((value) => {
    maximized.value = value
  })
  // 复制提示小窗点了动作：主进程唤起面板并通知切到指定工具页，参数与首页识别共用同一套。
  stopOpenTool = window.toolset.onOpenTool((request) => {
    openTool(request.id, request.params)
  })
  // 呼出面板会触发窗口 focus；剪贴板在页面显示期间变了也刷新一次。
  window.addEventListener('focus', refreshClipHint)
  stopClip = window.toolset.onClipChanged(() => {
    if (view.value === 'home') void refreshClipHint()
  })
  void refreshClipHint()
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  stopSelectAll?.()
  stopMaximized?.()
  stopClip?.()
  stopOpenTool?.()
  window.removeEventListener('focus', refreshClipHint)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="shell" :class="{ maximized }">
    <header class="titlebar">
      <div class="tb-left">
        <span class="tb-appicon" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
            <rect x="2.4" y="3" width="11.2" height="10" rx="2" />
            <path d="M5.4 6.4h5.2M5.4 9.4h3" stroke-linecap="round" />
          </svg>
        </span>
        <span class="tb-title">工具集</span>
      </div>
      <div class="window-controls">
        <button type="button" title="最小化" @click="minimize">最小化</button>
        <button
          type="button"
          :title="maximized ? '还原' : '最大化'"
          :aria-label="maximized ? '还原' : '最大化'"
          :data-restore="maximized ? 'true' : undefined"
          @click="toggleMaximize"
        >
          {{ maximized ? '还原' : '最大化' }}
        </button>
        <button type="button" class="close" title="关闭" @click="closeWindow">关闭</button>
      </div>
    </header>

    <div class="body">
      <!-- 首页态：命令条 + 最近使用 + 全部工具磁贴 -->
      <section v-show="view === 'home'" class="view-home">
        <div class="home">
          <div class="home-brand">工具集</div>

          <button
            class="cmd-home"
            type="button"
            title="打开命令面板（Ctrl+K）"
            @click="openPalette"
          >
            <span class="ch-ico" aria-hidden="true">
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
              >
                <circle cx="7" cy="7" r="3.9" />
                <path d="M10 10 13.4 13.4" stroke-linecap="round" />
              </svg>
            </span>
            <span class="ch-ph">搜索工具或输入命令</span>
            <span class="ch-hint"><span class="kbd">Ctrl</span> <span class="kbd">K</span></span>
          </button>

          <!-- 剪贴板里认出了 JSON / JWT / 链接 / host:port：直接给主动作 -->
          <div v-if="clipHint" class="clip-hint">
            <div class="clip-hint-main">
              <span class="clip-hint-tag">剪贴板</span>
              <span class="clip-hint-title">{{ clipHint.title }}</span>
              <span class="clip-hint-preview">{{ clipHint.preview }}</span>
            </div>
            <div class="clip-hint-acts">
              <button
                v-for="action in clipHint.actions"
                :key="action.label"
                class="ghost primary"
                type="button"
                @click="runClipAction(action)"
              >
                {{ action.label }}
              </button>
            </div>
          </div>

          <div class="home-sec">
            <div class="home-sec-h">
              最近使用<span class="count">{{ recentTools.length }}</span>
            </div>
            <div class="tiles">
              <button
                v-for="tool in recentTools"
                :key="tool.id"
                class="tile"
                type="button"
                :title="tool.hint"
                @click="openTool(tool.id)"
              >
                <span class="tile-ico"><ToolIcon :id="tool.icon" /></span>
                <span v-if="tool.badge" class="badge muted tile-badge">{{ tool.badge }}</span>
                <span class="tile-txt">
                  <span class="tile-name">{{ tool.name }}</span>
                  <span class="tile-sub">{{ tool.hint }}</span>
                </span>
              </button>
            </div>
          </div>

          <div class="home-sec">
            <div class="home-sec-h">
              全部工具<span class="count">{{ groups.length }} 分组 · {{ all.length }} 个</span>
            </div>
            <div class="tiles">
              <button
                v-for="tool in all"
                :key="tool.id"
                class="tile"
                type="button"
                :title="tool.hint"
                @click="openTool(tool.id)"
              >
                <span class="tile-ico"><ToolIcon :id="tool.icon" /></span>
                <span v-if="tool.badge" class="badge muted tile-badge">{{ tool.badge }}</span>
                <span class="tile-txt">
                  <span class="tile-name">{{ tool.name }}</span>
                  <span class="tile-sub">{{ tool.hint }}</span>
                </span>
              </button>
            </div>
          </div>

          <div class="home-foot">
            <UpdateButton />
          </div>
        </div>
      </section>

      <!-- 工具页态：紧凑命令条 + 页面 -->
      <section v-show="view === 'tool'" class="view-tool">
        <div class="cmdbar">
          <div class="cmd-crumb">
            <button class="crumb-back" type="button" title="返回首页" @click="goHome">
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M9.6 3.4 5 8l4.6 4.6" />
              </svg>
              <span>{{ current.group }}</span>
            </button>
            <span class="crumb-sep">/</span>
            <span class="crumb-cur">{{ current.name }}</span>
          </div>
          <button class="pal-btn" type="button" title="命令面板（Ctrl+K）" @click="openPalette">
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
            >
              <rect x="2.4" y="3" width="11.2" height="10" rx="2" />
              <path d="M5.4 6.4h5.2M5.4 9.4h3" stroke-linecap="round" />
            </svg>
            <span>面板</span>
            <span class="kbd">Ctrl</span><span class="kbd">K</span>
          </button>
        </div>
        <main class="content">
          <!-- 按 key 重建：切页时旧页面的定时器与事件订阅要跟着卸载 -->
          <Suspense>
            <component :is="current.component" :key="current.id" />
          </Suspense>
        </main>
      </section>

      <!-- 命令面板浮层 -->
      <div v-if="paletteOpen" class="overlay" @mousedown.self="closePalette">
        <div class="pal" role="dialog" aria-label="命令面板">
          <div class="pal-in">
            <span class="pi-ico" aria-hidden="true">
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
              >
                <circle cx="7" cy="7" r="3.9" />
                <path d="M10 10 13.4 13.4" stroke-linecap="round" />
              </svg>
            </span>
            <input
              ref="palInput"
              v-model="palQuery"
              type="text"
              placeholder="输入工具名、分组或说明，Enter 打开"
              autocomplete="off"
              spellcheck="false"
            />
            <span class="kbd">ESC</span>
          </div>
          <div class="pal-list">
            <template v-for="group in filteredGroups" :key="group.name">
              <div class="pal-g">{{ group.name }}</div>
              <button
                v-for="item in group.items"
                :key="item.id"
                class="pal-row"
                :class="{ 'is-on': flatResults[palIndex]?.id === item.id }"
                type="button"
                @click="pick(item.id)"
                @mouseenter="palIndex = flatResults.findIndex((entry) => entry.id === item.id)"
              >
                <span class="pal-ico"><ToolIcon :id="item.icon" /></span>
                <span class="pal-name">{{ item.name }}</span>
                <span v-if="item.badge" class="badge muted">{{ item.badge }}</span>
                <span class="pal-path">{{ item.group }} / {{ item.name }}</span>
              </button>
            </template>
            <div v-if="filteredCount === 0" class="pal-none">没有匹配「{{ palQuery }}」的工具</div>
          </div>
          <div class="pal-foot">
            <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
            <span>{{ filteredCount }} 个工具 · {{ groups.length }} 分组</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
