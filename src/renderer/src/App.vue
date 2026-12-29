<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import type { CSSProperties } from 'vue'
import ToolIcon from './components/ToolIcon.vue'
import UpdateButton from './components/UpdateButton.vue'
import SettingsPage from './pages/SettingsPage.vue'
import { installSelectAllGuard } from './select-all'
import { detectClipboard, type ClipAction, type ClipHint } from '../../shared/clipboard-detect'
import type { Result, Settings, ThemeMode } from '../../shared/contract'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from './tools/nav'
import { OpenSettingsKey, SettingsKey, SettingsTabKey, type SettingsTab } from './settings-context'
import { DEFAULT_TOOL, entries, groupColor, groupTools, type ToolEntry } from './tools'

const all = entries()
const total = all.length

type View = 'home' | 'tool' | 'settings'
const view = ref<View>('home')
const page = ref(DEFAULT_TOOL)
/** 跳到工具页时携带的参数；普通打开时为 null。 */
const payload = ref<ToolPayload | null>(null)

/* ---------------- 主题与偏好 ---------------- */
const THEME_CACHE_KEY = 'toolset.theme'

/** 首帧先用上次的主题，避免暗色用户启动时闪一下亮色；真正的偏好仍以 settings.json 为准。 */
function cachedTheme(): ThemeMode {
  try {
    return localStorage.getItem(THEME_CACHE_KEY) === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

const initialTheme = cachedTheme()
document.documentElement.dataset.theme = initialTheme

/**
 * 所有开关默认都是开的：Settings 的默认值就是全开，读盘失败也按全开跑。
 * 主题默认亮色，可在「设置 → 偏好设置」里切到暗色。
 */
const settings = ref<Settings>({
  theme: initialTheme,
  copyHint: true,
  copyHintStyle: 'card',
  copyHintKinds: {
    json: true,
    jwt: true,
    url: true,
    target: true,
    path: true,
    timestamp: true,
    base64: true,
    color: true
  },
  disabledTools: []
})
const settingsTab = ref<SettingsTab>('features')

watch(
  () => settings.value.theme,
  (theme) => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem(THEME_CACHE_KEY, theme)
    } catch {
      /* 缓存写不了只影响下次启动的首帧，不影响主题本身 */
    }
  }
)

const disabledSet = computed(() => new Set(settings.value.disabledTools))
const enabledTools = computed(() => all.filter((tool) => !disabledSet.value.has(tool.id)))
/** 首页泳道：只留有已启用功能的分组，关空的分组自动收起。 */
const homeGroups = computed(() => groupTools(enabledTools.value))

async function loadSettings(): Promise<void> {
  try {
    const result = await window.toolset.settingsGet()
    if (result.ok) settings.value = result.data
  } catch {
    // 读不到偏好就按「全部开启」跑，不挡启动。
  }
}

async function updateSettings(patch: Partial<Settings>): Promise<Result<Settings>> {
  const result = await window.toolset.settingsSet(patch)
  if (result.ok) settings.value = result.data
  return result
}

function laneStyle(name: string): CSSProperties {
  return { '--g': groupColor(name) }
}

/** 当前工具，用于顶部面包屑与页面挂载。 */
const current = computed<ToolEntry>(() => all.find((item) => item.id === page.value) ?? all[0]!)

/* ---------------- 视图切换 ---------------- */
function goHome(): void {
  view.value = 'home'
  closePalette()
}

function openTool(id: string, next?: ToolPayload): void {
  const tool = all.find((item) => item.id === id)
  // 关掉的功能不出现在首页和命令面板里，也不允许被跳转打开。
  if (!tool || disabledSet.value.has(id)) return
  page.value = id
  payload.value = next ?? null
  view.value = 'tool'
  closePalette()
}

function openSettings(tab: SettingsTab = 'features'): void {
  settingsTab.value = tab
  view.value = 'settings'
  closePalette()
}

provide(OpenToolKey, openTool)
provide(ToolPayloadKey, payload)
provide(OpenSettingsKey, openSettings)
provide(SettingsTabKey, settingsTab)
provide(SettingsKey, { settings, update: updateSettings })

/* ---------------- 剪贴板识别 ---------------- */
/** 首页的剪贴板快捷条：认出 JSON / JWT / 链接 / host:port 时给一个主动作。 */
const clipHint = ref<ClipHint | null>(null)
const clipDismissed = ref(false)
/** 动作对应的功能被关掉时不给这个动作；直接动作不依赖工具开关。 */
const clipActions = computed<ClipAction[]>(() => {
  const hint = clipHint.value
  if (!hint) return []
  return hint.actions.filter((action) => {
    if (action.direct) return true
    return Boolean(action.toolId) && !disabledSet.value.has(action.toolId!)
  })
})

async function refreshClipHint(): Promise<void> {
  try {
    const result = await window.toolset.clipReadText()
    clipHint.value = result.ok ? detectClipboard(result.data) : null
  } catch {
    clipHint.value = null
  }
}

async function runClipAction(action: ClipAction): Promise<void> {
  if (action.direct) {
    if (action.direct.kind === 'reveal') {
      await window.toolset.revealPath(action.direct.path)
    } else {
      await window.toolset.copyText(action.direct.text)
    }
    return
  }
  if (action.toolId) openTool(action.toolId, action.params)
}

watch(view, (value) => {
  if (value === 'home') void refreshClipHint()
})

/* ---------------- 命令面板 ---------------- */
const paletteOpen = ref(false)
const palQuery = ref('')
const palIndex = ref(0)
const palInput = ref<HTMLInputElement | null>(null)

interface PalItem {
  key: string
  kind: 'tool' | 'settings'
  id: string
  name: string
  hint: string
  group: string
  icon: string
  badge?: string
}

interface PalGroup {
  name: string
  items: PalItem[]
}

const filteredGroups = computed<PalGroup[]>(() => {
  const q = palQuery.value.trim().toLowerCase()
  const match = (hay: string): boolean => !q || hay.toLowerCase().includes(q)
  const out: PalGroup[] = []
  for (const group of groupTools(enabledTools.value)) {
    const items = group.items
      .filter((tool) => match(`${tool.name} ${tool.id} ${tool.group} ${tool.hint}`))
      .map<PalItem>((tool) => ({
        key: tool.id,
        kind: 'tool',
        id: tool.id,
        name: tool.name,
        hint: tool.hint,
        group: tool.group,
        icon: tool.icon,
        badge: tool.badge
      }))
    if (items.length > 0) out.push({ name: group.name, items })
  }
  // 设置不是工具，但命令面板里能搜到，Enter 直接进设置视图。
  const settingsWords = '设置 偏好 功能开关'
  if (!q || settingsWords.includes(q) || q.includes('设置')) {
    out.push({
      name: '设置',
      items: [
        {
          key: 'settings',
          kind: 'settings',
          id: 'settings',
          name: '设置',
          hint: '功能开关、复制提示等本机偏好',
          group: '系统',
          icon: 'settings'
        }
      ]
    })
  }
  return out
})

const flatResults = computed<PalItem[]>(() => filteredGroups.value.flatMap((group) => group.items))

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

function pick(item: PalItem): void {
  if (item.kind === 'settings') openSettings('features')
  else openTool(item.id)
}

function moveSel(dir: number): void {
  const count = flatResults.value.length
  if (count === 0) return
  palIndex.value = Math.max(0, Math.min(count - 1, palIndex.value + dir))
  void nextTick(() => {
    const el = document.querySelector<HTMLElement>('.pal-row.is-on')
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function onKeydown(e: KeyboardEvent): void {
  const key = (e.key || '').toLowerCase()

  if ((e.ctrlKey || e.metaKey) && (key === ',' || e.code === 'Comma')) {
    e.preventDefault()
    openSettings('features')
    return
  }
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
    if (item) pick(item)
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
  void loadSettings()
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
    // 新复制的内容重新出现快捷条（之前点过 × 的也恢复）。
    clipDismissed.value = false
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
      <!-- 首页：分组泳道，只展示已启用的功能 -->
      <section v-show="view === 'home'" class="view-home">
        <div class="home">
          <div class="home-inner">
            <div class="home-top">
              <div class="home-brand">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                  <rect x="3.4" y="4.4" width="17.2" height="15.2" rx="3.4" />
                  <path d="M8 9.4h8M8 13.6h5" stroke-linecap="round" />
                </svg>
                工具集
              </div>
              <button
                class="home-gear"
                type="button"
                title="设置（Ctrl+,）"
                aria-label="设置"
                @click="openSettings('features')"
              >
                <ToolIcon id="settings" />
              </button>
            </div>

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
              <span class="ch-ph">搜索已启用的工具或输入命令</span>
              <span class="ch-hint"><span class="kbd">Ctrl</span> <span class="kbd">K</span></span>
            </button>

            <!-- 剪贴板里认出了 JSON / JWT / 链接 / host:port：直接给主动作 -->
            <div v-if="clipHint && clipActions.length > 0 && !clipDismissed" class="clip-hint">
              <div class="clip-hint-main">
                <span class="clip-hint-tag">剪贴板</span>
                <span class="clip-hint-title">{{ clipHint.title }}</span>
                <span class="clip-hint-preview">{{ clipHint.preview }}</span>
              </div>
              <div class="clip-hint-acts">
                <button
                  v-for="action in clipActions"
                  :key="action.label"
                  class="ghost primary"
                  type="button"
                  @click="runClipAction(action)"
                >
                  {{ action.label }}
                </button>
              </div>
              <button
                class="clip-hint-x"
                type="button"
                title="关闭"
                aria-label="关闭"
                @click="clipDismissed = true"
              >
                ×
              </button>
            </div>

            <div class="sec-head">
              <div class="sec-title">
                全部工具<span class="cnt">{{ enabledTools.length }} 个</span>
              </div>
            </div>

            <div v-if="enabledTools.length === 0" class="empty-state">
              所有功能都关掉了 · 去设置里重新打开
            </div>
            <div v-else class="ln-list">
              <div
                v-for="group in homeGroups"
                :key="group.name"
                class="ln-lane"
                :style="laneStyle(group.name)"
              >
                <div class="ln-label">
                  <span class="ln-name">{{ group.name }}</span>
                  <span class="ln-cnt">{{ group.items.length }} 个</span>
                </div>
                <div class="ln-tools">
                  <button
                    v-for="tool in group.items"
                    :key="tool.id"
                    class="ln-tile"
                    type="button"
                    :title="tool.hint"
                    @click="openTool(tool.id)"
                  >
                    <span class="tile-ico"><ToolIcon :id="tool.icon" /></span>
                    <span v-if="tool.badge" class="tile-badge">{{ tool.badge }}</span>
                    <span class="tile-txt">
                      <span class="tile-name">{{ tool.name }}</span>
                      <span class="tile-sub">{{ tool.hint }}</span>
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div class="home-foot">
              <span class="foot-stat">
                已启用 <b>{{ enabledTools.length }}</b> / {{ total }} 个功能 ·
                <button class="link-btn" type="button" @click="openSettings('features')">
                  管理功能
                </button>
              </span>
              <UpdateButton />
            </div>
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

      <!-- 设置视图：独立于工具，不占首页磁贴 -->
      <section v-show="view === 'settings'" class="view-settings">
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
              <span>首页</span>
            </button>
            <span class="crumb-sep">/</span>
            <span class="crumb-cur">设置</span>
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
              <circle cx="7" cy="7" r="3.9" />
              <path d="M10 10 13.4 13.4" stroke-linecap="round" />
            </svg>
            <span>面板</span>
            <span class="kbd">Ctrl</span><span class="kbd">K</span>
          </button>
        </div>
        <SettingsPage />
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
              placeholder="搜索已启用的工具，或输入「设置」"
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
                :key="item.key"
                class="pal-row"
                :class="{ 'is-on': flatResults[palIndex]?.key === item.key }"
                type="button"
                @click="pick(item)"
                @mouseenter="palIndex = flatResults.findIndex((entry) => entry.key === item.key)"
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
            <span>{{ filteredCount }} 项</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
