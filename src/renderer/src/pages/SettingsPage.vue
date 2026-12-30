<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CopyHintKind, CopyHintStyle, Settings, ThemeMode } from '../../../shared/contract'
import {
  SHORTCUT_DEFS,
  defaultShortcuts,
  eventToAccelerator,
  findShortcutConflict,
  shortcutConflicts,
  type ShortcutDef,
  type ShortcutId
} from '../../../shared/shortcuts'
import ToolIcon from '../components/ToolIcon.vue'
import UpdateButton from '../components/UpdateButton.vue'
import { OpenSettingsKey, SettingsKey, SettingsTabKey, type SettingsTab } from '../settings-context'
import { groupTools, tools, type ToolDef } from '../tools'

/**
 * 设置。独立视图，不占工具磁贴。
 *
 * 左侧分区：功能开关 / 偏好设置 / 关于。功能开关与复制提示默认都是开启的，
 * 主题默认亮色；改一项存一项，首页、界面配色与复制提示立刻跟着变。
 */

const ctx = inject(SettingsKey)!
const openSettings = inject(OpenSettingsKey)!
const tab = inject(SettingsTabKey)!

const settings = ctx.settings
const saving = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const featureQuery = ref('')
const version = ref('')
let noticeTimer: ReturnType<typeof setTimeout> | null = null

const TABS: { id: SettingsTab; name: string }[] = [
  { id: 'features', name: '功能开关' },
  { id: 'preferences', name: '偏好设置' },
  { id: 'shortcuts', name: '快捷键' },
  { id: 'about', name: '关于' }
]

const THEME_OPTIONS: { id: ThemeMode; name: string; desc: string }[] = [
  { id: 'light', name: '亮色', desc: '默认，浅色界面' },
  { id: 'dark', name: '暗色', desc: '深色界面，夜间更柔和' }
]

const STYLE_OPTIONS: { id: CopyHintStyle; name: string; desc: string }[] = [
  { id: 'card', name: '卡片', desc: '带内容预览与次要动作，信息更全' },
  { id: 'pill', name: '胶囊', desc: '只留类型与主动作，最轻' }
]

/** 复制提示支持的内容类型；界面逐项列出，默认全部勾选开启。 */
const HINT_KINDS: { id: CopyHintKind; name: string; desc: string }[] = [
  { id: 'json', name: 'JSON', desc: '格式化 JSON / 数据查看' },
  { id: 'xml', name: 'XML', desc: '格式化 XML / 数据查看' },
  { id: 'jwt', name: 'JWT', desc: '解码，只显示前缀' },
  { id: 'url', name: 'http(s) 链接', desc: '网络诊断，含解码 URL' },
  { id: 'target', name: 'host:port', desc: '网络诊断' },
  { id: 'path', name: '文件路径', desc: '打开位置 / 复制 WSL 路径' },
  { id: 'timestamp', name: '时间戳', desc: '转为日期时间' },
  { id: 'base64', name: 'Base64', desc: '解码为可读文本' },
  { id: 'color', name: '颜色值', desc: 'HEX / RGB 互转' }
]

const disabled = computed(() => new Set(settings.value.disabledTools))
const enabledCount = computed(() => tools.filter((tool) => !disabled.value.has(tool.id)).length)
const anyKindEnabled = computed(() => Object.values(settings.value.copyHintKinds).some(Boolean))

const featureGroups = computed(() => {
  const q = featureQuery.value.trim().toLowerCase()
  const matched = tools.filter((tool) =>
    q ? `${tool.name} ${tool.hint} ${tool.group}`.toLowerCase().includes(q) : true
  )
  return groupTools(matched).map((group) => ({
    name: group.name,
    items: group.items,
    onCount: group.items.filter((tool) => !disabled.value.has(tool.id)).length
  }))
})

function flash(message: string): void {
  if (noticeTimer) clearTimeout(noticeTimer)
  notice.value = message
  noticeTimer = setTimeout(() => {
    notice.value = null
    noticeTimer = null
  }, 1800)
}

function pickTab(next: SettingsTab): void {
  openSettings(next)
}

async function persist(patch: Partial<Settings>, message?: string): Promise<boolean> {
  if (saving.value) return false
  saving.value = true
  error.value = null
  const result = await ctx.update(patch)
  saving.value = false
  if (!result.ok) {
    error.value = result.error
    return false
  }
  if (message) flash(message)
  return true
}

async function toggleTool(tool: ToolDef): Promise<void> {
  const ids = settings.value.disabledTools
  const next = ids.includes(tool.id) ? ids.filter((id) => id !== tool.id) : [...ids, tool.id]
  await persist({ disabledTools: next })
}

async function enableAll(): Promise<void> {
  if (settings.value.disabledTools.length === 0) {
    flash('已开启全部功能')
    return
  }
  await persist({ disabledTools: [] }, '已开启全部功能')
}

async function pickTheme(theme: ThemeMode): Promise<void> {
  if (settings.value.theme === theme) return
  const name = THEME_OPTIONS.find((item) => item.id === theme)?.name ?? theme
  await persist({ theme }, `已切换为${name}主题`)
}

async function toggleHint(): Promise<void> {
  const next = !settings.value.copyHint
  await persist({ copyHint: next }, next ? '已开启复制提示' : '已关闭复制提示')
}

async function toggleKind(kind: CopyHintKind): Promise<void> {
  const current = settings.value.copyHintKinds
  const next = !current[kind]
  const name = HINT_KINDS.find((item) => item.id === kind)?.name ?? kind
  await persist(
    { copyHintKinds: { ...current, [kind]: next } },
    `${next ? '已开启' : '已关闭'}「${name}」复制提示`
  )
}

async function pickStyle(style: CopyHintStyle): Promise<void> {
  if (settings.value.copyHintStyle === style) return
  const name = STYLE_OPTIONS.find((item) => item.id === style)?.name ?? style
  await persist({ copyHintStyle: style }, `提示样式已切换为「${name}」`)
}

/* ---------------- 快捷键 ---------------- */

const capturingId = ref<ShortcutId | null>(null)
const captureError = ref<string | null>(null)
const shortcutStatuses = ref<Record<string, { registered: boolean; error: string | null }>>({})

const shortcutGroups = computed(() => {
  const groups: { name: string; items: ShortcutDef[] }[] = []
  for (const def of SHORTCUT_DEFS) {
    const last = groups[groups.length - 1]
    if (last && last.name === def.group) last.items.push(def)
    else groups.push({ name: def.group, items: [def] })
  }
  return groups
})

const conflictMap = computed(() => shortcutConflicts(settings.value.shortcuts))

async function loadShortcutStatus(): Promise<void> {
  try {
    const result = await window.toolset.shortcutsStatus()
    if (!result.ok) return
    const next: Record<string, { registered: boolean; error: string | null }> = {}
    for (const item of result.data) {
      next[item.id] = { registered: item.registered, error: item.error }
    }
    shortcutStatuses.value = next
  } catch {
    /* 状态读不到不影响设置本身 */
  }
}

function toggleCapture(id: ShortcutId): void {
  if (capturingId.value === id) {
    stopCapture()
    return
  }
  window.removeEventListener('keydown', onCaptureKey, true)
  capturingId.value = id
  captureError.value = null
  window.addEventListener('keydown', onCaptureKey, true)
  window.addEventListener('mousedown', onCaptureMousedown, true)
}

function stopCapture(): void {
  capturingId.value = null
  captureError.value = null
  window.removeEventListener('keydown', onCaptureKey, true)
  window.removeEventListener('mousedown', onCaptureMousedown, true)
}

/** 录制过程中点到别的区域就取消录制，避免一直拦着全应用的键盘。 */
function onCaptureMousedown(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  if (target?.closest('.sc-key')) return
  stopCapture()
}

async function saveShortcut(id: ShortcutId, accelerator: string, message: string): Promise<void> {
  stopCapture()
  const next = { ...settings.value.shortcuts, [id]: accelerator }
  const ok = await persist({ shortcuts: next }, message)
  if (ok) void loadShortcutStatus()
}

function onCaptureKey(event: KeyboardEvent): void {
  const id = capturingId.value
  if (!id) return
  event.preventDefault()
  event.stopPropagation()
  if (event.isComposing) return
  const noModifier = !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey
  if (noModifier && (event.key === 'Escape' || event.code === 'Escape')) {
    stopCapture()
    return
  }
  if (noModifier && (event.key === 'Backspace' || event.key === 'Delete')) {
    void saveShortcut(id, '', '已清除快捷键')
    return
  }
  const accelerator = eventToAccelerator(event)
  if (!accelerator) {
    captureError.value = '请同时按 Ctrl 或 Alt 再加一个键'
    return
  }
  const conflict = findShortcutConflict(id, accelerator, settings.value.shortcuts)
  if (conflict) {
    captureError.value = `「${accelerator}」与「${conflict.name}」冲突，换一个组合`
    return
  }
  const def = SHORTCUT_DEFS.find((item) => item.id === id)
  void saveShortcut(id, accelerator, `「${def?.name ?? ''}」已设为 ${accelerator}`)
}

async function resetShortcut(def: ShortcutDef): Promise<void> {
  const conflict = findShortcutConflict(def.id, def.defaultKey, settings.value.shortcuts)
  if (conflict) {
    captureError.value = `默认键 ${def.defaultKey} 与「${conflict.name}」冲突，先调整那一项`
    return
  }
  await saveShortcut(def.id, def.defaultKey, `「${def.name}」已恢复默认`)
}

async function clearShortcut(def: ShortcutDef): Promise<void> {
  await saveShortcut(def.id, '', `已清除「${def.name}」`)
}

async function resetAllShortcuts(): Promise<void> {
  stopCapture()
  const ok = await persist({ shortcuts: defaultShortcuts() }, '已恢复默认快捷键')
  if (ok) void loadShortcutStatus()
}

function shortcutProblem(def: ShortcutDef): string | null {
  const conflicts = conflictMap.value[def.id]
  if (conflicts && conflicts.length > 0) {
    return `与「${conflicts.map((item) => item.name).join('、')}」冲突`
  }
  if (def.scope !== 'global') return null
  const status = shortcutStatuses.value[def.id]
  if (!status || status.registered) return null
  if (!settings.value.shortcuts[def.id]) return null
  return status.error ?? '未能注册'
}

watch(tab, (value) => {
  if (value === 'shortcuts') void loadShortcutStatus()
  else stopCapture()
})

onMounted(async () => {
  try {
    const result = await window.toolset.updateState()
    if (result.ok) version.value = result.data.version
  } catch {
    // 拿不到版本号就不显示，不影响设置本身。
  }
  void loadShortcutStatus()
})

onUnmounted(() => {
  if (noticeTimer) clearTimeout(noticeTimer)
  stopCapture()
})
</script>

<template>
  <div class="settings-layout">
    <aside class="set-nav" aria-label="设置分区">
      <div class="set-nav-label">设置</div>
      <button
        v-for="item in TABS"
        :key="item.id"
        class="set-nav-item"
        :class="{ on: tab === item.id }"
        type="button"
        :aria-current="tab === item.id ? 'page' : undefined"
        @click="pickTab(item.id)"
      >
        <svg
          v-if="item.id === 'features'"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          aria-hidden="true"
        >
          <rect x="3.4" y="5" width="17.2" height="6" rx="1.8" />
          <rect x="3.4" y="13" width="17.2" height="6" rx="1.8" />
          <circle cx="6.8" cy="8" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="6.8" cy="16" r="0.8" fill="currentColor" stroke="none" />
        </svg>
        <svg
          v-else-if="item.id === 'preferences'"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          aria-hidden="true"
        >
          <path
            d="M4 6.5h6.4M14.8 6.5H20M4 12h10.4M18.8 12H20M4 17.5h3.4M11.8 17.5H20"
            stroke-linecap="round"
          />
          <circle cx="12.6" cy="6.5" r="2.2" />
          <circle cx="16.6" cy="12" r="2.2" />
          <circle cx="9.6" cy="17.5" r="2.2" />
        </svg>
        <svg
          v-else-if="item.id === 'shortcuts'"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          aria-hidden="true"
        >
          <rect x="2.8" y="6" width="18.4" height="12" rx="2.4" />
          <path
            d="M6.4 10h.01M9.6 10h.01M12.8 10h.01M16 10h.01M7.4 14.2h9.2"
            stroke-linecap="round"
          />
        </svg>
        <svg
          v-else
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v5M12 7.6v.4" stroke-linecap="round" />
        </svg>
        {{ item.name }}
        <span v-if="item.id === 'features'" class="nav-cnt">
          {{ enabledCount }} / {{ tools.length }}
        </span>
      </button>
      <div class="set-nav-foot">偏好只保存在这台电脑上，<br />不上传、不需要登录。</div>
    </aside>

    <div class="set-main">
      <p v-if="error" class="notice danger">{{ error }}</p>

      <!-- 功能开关 -->
      <div v-show="tab === 'features'" class="set-panel">
        <h2 class="set-title">功能开关</h2>
        <p class="set-desc">关掉的功能不会出现在首页和命令面板里，也不能被打开；随时可以再打开。</p>
        <div class="feat-bar">
          <input
            v-model="featureQuery"
            class="feat-search"
            type="search"
            placeholder="搜索功能名称或说明"
            autocomplete="off"
          />
          <span class="stat">已启用 {{ enabledCount }} / {{ tools.length }}</span>
          <button class="link-btn" type="button" @click="enableAll">全部开启</button>
        </div>

        <div v-if="featureGroups.length === 0" class="feat-empty">
          没有匹配「{{ featureQuery }}」的功能
        </div>
        <div v-for="group in featureGroups" :key="group.name" class="feat-group">
          <div class="feat-group-head">
            <b>{{ group.name }}</b>
            <span>{{ group.onCount }} / {{ group.items.length }} 已启用</span>
            <span class="line" />
          </div>
          <div class="feat-list">
            <div
              v-for="tool in group.items"
              :key="tool.id"
              class="feat-row"
              :class="{ off: disabled.has(tool.id) }"
              :title="`${tool.name} · ${tool.hint}`"
            >
              <span class="feat-ico"><ToolIcon :id="tool.icon" /></span>
              <div class="feat-text">
                <span class="name">
                  {{ tool.name }}
                  <span v-if="tool.badge" class="mini-badge muted">{{ tool.badge }}</span>
                </span>
                <span class="hint">{{ tool.hint }}</span>
              </div>
              <button
                class="switch"
                :class="{ on: !disabled.has(tool.id) }"
                type="button"
                role="switch"
                :aria-checked="!disabled.has(tool.id)"
                :aria-label="tool.name"
                :disabled="saving"
                @click="toggleTool(tool)"
              >
                <i />
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 偏好设置：外观主题 + 复制提示 -->
      <div v-show="tab === 'preferences'" class="set-panel">
        <h2 class="set-title">偏好设置</h2>
        <p class="set-desc">外观与复制提示。改一项存一项，立即生效。</p>
        <div class="pref-card">
          <div class="pref-text">
            <b>外观主题</b>
            <span>切换整个应用的亮暗配色，复制提示小窗会跟着变。</span>
          </div>
          <div class="style-opts theme-opts" role="group" aria-label="外观主题">
            <button
              v-for="option in THEME_OPTIONS"
              :key="option.id"
              class="style-opt theme-opt"
              :class="['theme-' + option.id, { on: settings.theme === option.id }]"
              type="button"
              :disabled="saving"
              :aria-pressed="settings.theme === option.id"
              @click="pickTheme(option.id)"
            >
              <div class="style-stage theme-stage" aria-hidden="true">
                <div class="theme-mock">
                  <div class="tm-top"><i /><i /><i /></div>
                  <div class="tm-body">
                    <div class="tm-side"><i /><i /><i /></div>
                    <div class="tm-main"><i /><i /><i /><i /></div>
                  </div>
                </div>
              </div>
              <div class="style-meta">
                <span class="radio-dot" aria-hidden="true"><i /></span>
                <div>
                  <b>{{ option.name }}</b>
                  <span>{{ option.desc }}</span>
                </div>
              </div>
            </button>
          </div>

          <div class="pref-divider" />

          <div class="pref-row">
            <div class="pref-text">
              <b>复制后快捷提示</b>
              <span>
                在其他程序里复制 JSON、JWT、链接、host:port、路径、时间戳、颜色值或 Base64
                时，在光标旁弹出快捷操作。普通文本和密码类内容不会出现。
              </span>
            </div>
            <button
              class="switch"
              :class="{ on: settings.copyHint }"
              type="button"
              role="switch"
              :aria-checked="settings.copyHint"
              aria-label="复制后快捷提示"
              :disabled="saving"
              @click="toggleHint"
            >
              <i />
            </button>
          </div>

          <div class="pref-divider" />

          <div class="pref-text">
            <b>支持的内容</b>
            <span>选择复制后需要弹出提示的内容。</span>
          </div>
          <div
            class="kind-opts"
            :class="{ off: !settings.copyHint }"
            role="group"
            aria-label="支持的内容"
          >
            <button
              v-for="kind in HINT_KINDS"
              :key="kind.id"
              class="kind-opt"
              :class="{ on: settings.copyHintKinds[kind.id] }"
              type="button"
              role="checkbox"
              :aria-checked="settings.copyHintKinds[kind.id]"
              :title="`${kind.name} · ${kind.desc}`"
              :disabled="saving"
              @click="toggleKind(kind.id)"
            >
              <span class="kind-check" aria-hidden="true">
                <svg
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                >
                  <path d="M2.6 6.3 5 8.7l4.5-5" />
                </svg>
              </span>
              <span class="kind-text">
                <b>{{ kind.name }}</b>
                <span>{{ kind.desc }}</span>
              </span>
            </button>
          </div>
          <p v-if="!anyKindEnabled" class="kind-note">都没有勾选：复制时不会弹出快捷提示。</p>

          <div class="pref-divider" />

          <div class="pref-text">
            <b>提示样式</b>
            <span>点一下立即生效，下一次复制就按新样式出现。</span>
          </div>
          <div class="style-opts" :class="{ off: !settings.copyHint }">
            <button
              v-for="option in STYLE_OPTIONS"
              :key="option.id"
              class="style-opt"
              :class="{ on: settings.copyHintStyle === option.id }"
              type="button"
              :disabled="saving"
              :aria-pressed="settings.copyHintStyle === option.id"
              @click="pickStyle(option.id)"
            >
              <div class="style-stage">
                <div v-if="option.id === 'card'" class="mock-card">
                  <div class="mock-row">
                    <span class="mock-badge">{ }</span>
                    <div class="mock-text">
                      <b>JSON · 可格式化</b>
                      <span>{"name":"店铺","ok":true,…}</span>
                    </div>
                    <span class="mock-act">格式化 JSON</span>
                    <span class="mock-x">×</span>
                  </div>
                  <div class="mock-timer"><i /></div>
                </div>
                <div v-else class="mock-pill">
                  <span class="mock-badge sm">{ }</span>
                  <b>JSON · 可格式化</b>
                  <span class="mock-act">格式化 JSON</span>
                  <span class="mock-x">×</span>
                </div>
              </div>
              <div class="style-meta">
                <span class="radio-dot" aria-hidden="true"><i /></span>
                <div>
                  <b>{{ option.name }}</b>
                  <span>{{ option.desc }}</span>
                </div>
              </div>
            </button>
          </div>
        </div>
      </div>

      <!-- 快捷键：全局呼出 + 面板 + 页面内动作 -->
      <div v-show="tab === 'shortcuts'" class="set-panel">
        <div class="sc-head">
          <div>
            <h2 class="set-title">快捷键</h2>
            <p class="set-desc sc-head-desc">
              点右侧按键后直接按下新的组合键；需要带 Ctrl 或 Alt。全局热键在后台也生效，面板 /
              页面内快捷键只在对应界面生效。
            </p>
          </div>
          <button class="ghost" type="button" :disabled="saving" @click="resetAllShortcuts">
            全部恢复默认
          </button>
        </div>
        <p v-if="captureError" class="notice danger">{{ captureError }}</p>

        <div v-for="group in shortcutGroups" :key="group.name" class="sc-group">
          <div class="sc-group-head">
            <b>{{ group.name }}</b>
            <span class="line" />
          </div>
          <div class="sc-list">
            <div
              v-for="def in group.items"
              :key="def.id"
              class="sc-row"
              :class="{
                'is-capturing': capturingId === def.id,
                'has-error': Boolean(shortcutProblem(def))
              }"
            >
              <div class="sc-text">
                <b>{{ def.name }}</b>
                <span>{{ def.desc }}</span>
                <span v-if="shortcutProblem(def)" class="sc-err">{{ shortcutProblem(def) }}</span>
              </div>
              <div class="sc-ctrl">
                <button
                  class="sc-key"
                  :class="{
                    'is-capturing': capturingId === def.id,
                    'is-empty': !settings.shortcuts[def.id]
                  }"
                  type="button"
                  :title="`点击后按下新组合键；默认 ${def.defaultKey}`"
                  @click="toggleCapture(def.id)"
                >
                  {{
                    capturingId === def.id
                      ? '按下新快捷键…'
                      : settings.shortcuts[def.id] || '未设置'
                  }}
                </button>
                <button
                  v-if="settings.shortcuts[def.id] !== def.defaultKey"
                  class="texty"
                  type="button"
                  :disabled="saving"
                  @click="resetShortcut(def)"
                >
                  恢复默认
                </button>
                <button
                  v-if="settings.shortcuts[def.id]"
                  class="texty"
                  type="button"
                  :disabled="saving"
                  @click="clearShortcut(def)"
                >
                  清除
                </button>
              </div>
            </div>
          </div>
        </div>
        <p class="sc-tip">
          录制时按 Backspace / Delete 清除、Esc 取消；方向键、Enter、Esc
          这类基础操作键保持固定。全局热键被系统或其它程序占用时会在这一行标出原因。
        </p>
      </div>

      <!-- 关于 -->
      <div v-show="tab === 'about'" class="set-panel">
        <h2 class="set-title">关于</h2>
        <p class="set-desc">Windows 桌面开发工具集，托盘常驻、随时呼出，所有计算在本机完成。</p>
        <div class="about-list">
          <div class="about-row">
            <b>工具集</b><span>{{ version ? `版本 ${version}` : '版本未知' }}</span>
          </div>
          <div class="about-row">
            <span>更新</span>
            <UpdateButton />
          </div>
        </div>
        <p class="set-desc about-note">
          点首页右上角的齿轮随时进入设置；呼出与打开设置的快捷键可在「快捷键」里改。
        </p>
      </div>
    </div>

    <div v-if="notice" class="set-toast" role="status">{{ notice }}</div>
  </div>
</template>

<style scoped>
.settings-layout {
  display: flex;
  flex: 1;
  gap: 12px;
  min-height: 0;
  padding: 12px;
}

.set-nav {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 2px;
  width: 168px;
  padding: 4px;
}

.set-nav-label {
  margin: 4px 8px 6px;
  color: var(--dim);
  font-size: 10px;
  letter-spacing: 0.04em;
}

.set-nav-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  font-size: var(--fs-ctl);
  text-align: left;
  transition:
    background 0.1s,
    color 0.1s;
}

.set-nav-item:hover {
  background: var(--bg-hover);
  color: var(--ink);
}

.set-nav-item.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.set-nav-item svg {
  flex: none;
  width: 15px;
  height: 15px;
}

.set-nav-item .nav-cnt {
  margin-left: auto;
  color: var(--faint);
  font-size: 10px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}

.set-nav-item.on .nav-cnt {
  color: var(--accent);
}

.set-nav-foot {
  margin-top: auto;
  padding: 8px;
  color: var(--dim);
  font-size: 10px;
  line-height: 15px;
}

.set-main {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 14px 16px 18px;
  border: 1px solid var(--line-1);
  border-radius: 10px;
  background: var(--bg-2);
}

.set-title {
  margin: 0;
  color: var(--ink);
  font-size: var(--fs-title);
  font-weight: 650;
}

.set-desc {
  margin: 4px 0 12px;
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 17px;
}

.feat-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

/* 全局 input 基础规则带四个 :not([type=...])，优先级比单个类高，这里用更长选择器压过 */
.settings-layout .feat-bar input.feat-search[type='search'] {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--line-2);
  border-radius: 5px;
  background: var(--bg-2);
  font-size: var(--fs-meta);
  outline: none;
}

.settings-layout .feat-bar input.feat-search[type='search']:hover {
  background: var(--bg-2);
}

.settings-layout .feat-bar input.feat-search[type='search']:focus {
  padding: 0 9px;
  border: 1px solid var(--accent);
  box-shadow: 0 0 0 2px var(--accent-track);
}

.feat-bar .stat {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-meta);
  font-variant-numeric: tabular-nums;
}

.link-btn {
  flex: none;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: var(--fs-meta);
}

.link-btn:hover {
  text-decoration: underline;
}

.feat-group {
  margin-bottom: 12px;
}

.feat-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 2px 5px;
}

.feat-group-head b {
  color: var(--ink);
  font-size: var(--fs-meta);
  font-weight: 600;
}

.feat-group-head span {
  color: var(--faint);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.feat-group-head .line {
  flex: 1;
  height: 1px;
  background: var(--line-1);
}

/* 功能开关：三列卡片网格，与「支持的内容」保持同一套排版 */
.feat-list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px 8px;
}

@media (max-width: 980px) {
  .feat-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.feat-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  min-height: 44px;
  padding: 6px 9px;
  border: 1px solid var(--line-1);
  border-radius: 6px;
  background: var(--bg-2);
  transition:
    border-color 0.12s,
    background 0.12s;
}

.feat-row:hover {
  border-color: var(--line-2);
  background: var(--row-hover);
}

.feat-ico {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  background: var(--bg-0);
  color: var(--ink);
  transition:
    opacity 0.12s,
    color 0.12s;
}

.feat-ico :deep(.nav-icon) {
  width: 16px;
  height: 16px;
}

.feat-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  transition: opacity 0.12s;
}

.feat-text .name {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.feat-text .hint {
  overflow: hidden;
  color: var(--faint);
  font-size: 10px;
  line-height: 15px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mini-badge {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 9px;
  line-height: 15px;
  font-weight: 500;
}

.mini-badge.muted {
  background: var(--bg-hover);
  color: var(--muted);
}

.feat-row.off .feat-ico,
.feat-row.off .feat-text {
  opacity: 0.42;
}

.switch {
  position: relative;
  flex: none;
  width: 38px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--line-2);
  border-radius: 10px;
  background: var(--bg-hover);
  transition:
    background 0.15s,
    border-color 0.15s;
}

.switch i {
  position: absolute;
  top: 50%;
  left: 3px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--muted);
  transform: translateY(-50%);
  transition:
    left 0.15s,
    background 0.15s;
}

.switch.on {
  border-color: var(--accent);
  background: var(--accent);
}

.switch.on i {
  left: 21px;
  background: #ffffff;
}

.switch:disabled {
  opacity: 0.6;
}

.feat-empty {
  padding: 28px 12px;
  color: var(--muted);
  font-size: var(--fs-meta);
  text-align: center;
}

/* 复制提示面板 */
.pref-card {
  padding: 12px 14px 14px;
  border: 1px solid var(--line-1);
  border-radius: 9px;
  background: var(--bg-1);
}

.pref-row {
  display: flex;
  align-items: flex-start;
  gap: 16px;
}

.pref-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.pref-text b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.pref-text span {
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 17px;
}

.pref-divider {
  height: 1px;
  margin: 12px 0;
  background: var(--line-1);
}

.style-opts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 10px;
  transition: opacity 0.15s;
}

.style-opts.off {
  opacity: 0.55;
}

.style-opt {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
  border: 1px solid var(--line-1);
  border-radius: 9px;
  background: var(--bg-2);
  text-align: left;
  transition:
    border-color 0.12s,
    box-shadow 0.12s;
}

.style-opt:hover:not(:disabled) {
  border-color: var(--line-2);
}

.style-opt:disabled {
  opacity: 1;
}

.style-opt.on {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.style-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 92px;
  padding: 0 10px;
  overflow: hidden;
  border-radius: 7px;
  background:
    radial-gradient(220px 100px at 12% 0%, #d9e8fb 0%, transparent 70%),
    linear-gradient(135deg, #e6eef8 0%, #e8f2f2 100%);
}

.mock-card {
  width: 100%;
  max-width: 270px;
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-2);
  box-shadow:
    0 8px 18px rgba(15, 28, 48, 0.18),
    0 1px 3px rgba(15, 28, 48, 0.08);
}

.mock-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 6px 6px 7px;
}

.mock-badge {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 9px;
  font-weight: 700;
}

.mock-badge.sm {
  width: 18px;
  height: 18px;
  border-radius: 4px;
}

.mock-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
}

.mock-text b,
.mock-pill b {
  color: var(--ink);
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
}

.mock-text span {
  overflow: hidden;
  color: var(--faint);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 8px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mock-act {
  flex: none;
  padding: 3px 6px;
  border-radius: 4px;
  background: var(--accent);
  color: #ffffff;
  font-size: 9px;
  font-weight: 600;
  white-space: nowrap;
}

.mock-x {
  flex: none;
  color: var(--dim);
  font-size: 11px;
  line-height: 1;
}

.mock-timer {
  height: 2px;
  background: var(--accent-track);
}

.mock-timer i {
  display: block;
  width: 62%;
  height: 100%;
  background: var(--accent);
}

.mock-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 5px 4px 6px;
  border: 1px solid var(--line-1);
  border-radius: 7px;
  background: var(--bg-2);
  box-shadow:
    0 8px 18px rgba(15, 28, 48, 0.18),
    0 1px 3px rgba(15, 28, 48, 0.08);
}

.mock-pill .mock-act {
  padding: 2px 5px;
}

.style-meta {
  display: flex;
  align-items: flex-start;
  gap: 7px;
}

.radio-dot {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  margin-top: 2px;
  border: 1px solid var(--line-2);
  border-radius: 50%;
  background: var(--bg-2);
}

.radio-dot i {
  display: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
}

.style-opt.on .radio-dot {
  border-color: var(--accent);
}

.style-opt.on .radio-dot i {
  display: block;
}

.style-meta b {
  display: block;
  color: var(--ink);
  font-size: var(--fs-meta);
  font-weight: 600;
}

.style-meta span {
  display: block;
  color: var(--faint);
  font-size: 10px;
  line-height: 15px;
}

/* 关于面板 */
.about-list {
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: 8px;
}

.about-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 42px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-meta);
}

.about-row:last-child {
  border-bottom: 0;
}

.about-row span {
  flex: 1;
  color: var(--muted);
}

.about-row b {
  color: var(--ink);
  font-weight: 600;
}

.about-row :deep(.updater) {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 0;
}

.about-row :deep(.updater-error) {
  margin: 0;
}

.about-row :deep(.updater-btn) {
  width: auto;
  height: 24px;
  padding: 0 10px;
  border-color: var(--line-2);
  border-radius: 5px;
  background: var(--bg-2);
  color: var(--ink);
  font-size: var(--fs-meta);
}

.about-row :deep(.updater-btn:hover:not(:disabled)) {
  background: var(--bg-hover);
}

.about-note {
  margin-top: 12px;
  margin-bottom: 0;
}

/* 支持的内容：默认全选的复选卡，一行三项，标题与说明同排 */
.kind-opts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px 8px;
  margin-top: 8px;
  transition: opacity 0.15s;
}

@media (max-width: 980px) {
  .kind-opts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.kind-opts.off {
  opacity: 0.55;
}

.kind-opt {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 6px 9px;
  border: 1px solid var(--line-1);
  border-radius: 6px;
  background: var(--bg-2);
  text-align: left;
  transition:
    border-color 0.12s,
    background 0.12s,
    box-shadow 0.12s;
}

.kind-opt:hover:not(:disabled) {
  border-color: var(--line-2);
  background: var(--row-hover);
}

.kind-opt:disabled {
  opacity: 1;
}

.kind-opt.on {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.kind-check {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border: 1px solid var(--line-2);
  border-radius: 4px;
  background: var(--bg-2);
  color: transparent;
  transition:
    background 0.12s,
    border-color 0.12s,
    color 0.12s;
}

.kind-check svg {
  width: 10px;
  height: 10px;
}

.kind-opt.on .kind-check {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}

.kind-text {
  display: flex;
  flex: 1;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.kind-text b {
  flex: none;
  color: var(--ink);
  font-size: var(--fs-meta);
  font-weight: 600;
  white-space: nowrap;
}

.kind-text span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--faint);
  font-size: 10px;
  line-height: 15px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kind-note {
  margin: 8px 2px 0;
  color: var(--warn);
  font-size: 10px;
  line-height: 15px;
}

.set-toast {
  position: fixed;
  bottom: 18px;
  left: 50%;
  z-index: 30;
  padding: 6px 12px;
  border-radius: 6px;
  background: var(--toast-bg);
  color: var(--toast-ink);
  font-size: var(--fs-meta);
  line-height: 16px;
  pointer-events: none;
  transform: translateX(-50%);
}

/* ---------- 外观主题预览：亮 / 暗两套固定配色，方便对比，不随当前主题变化 ---------- */
.theme-stage {
  background: linear-gradient(135deg, #e6eef8 0%, #e8f2f2 100%);
}

.theme-opt.theme-dark .theme-stage {
  background: linear-gradient(135deg, #141a23 0%, #1c252f 100%);
}

.theme-mock {
  width: 100%;
  max-width: 168px;
  overflow: hidden;
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: 7px;
  background: #ffffff;
  box-shadow: 0 6px 14px rgba(15, 28, 48, 0.16);
}

.theme-dark .theme-mock {
  border-color: rgba(255, 255, 255, 0.12);
  background: #2a2a2a;
  box-shadow: 0 8px 18px rgba(0, 0, 0, 0.4);
}

.tm-top {
  display: flex;
  gap: 4px;
  padding: 6px 7px;
  background: #f3f3f3;
}

.theme-dark .tm-top {
  background: #1b1b1b;
}

.tm-top i,
.tm-side i,
.tm-main i {
  display: block;
  border-radius: 2px;
  background: #d9d9d9;
  transition: background 0.12s;
}

.tm-top i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
}

.tm-top i:first-child {
  background: #005fb8;
}

.theme-dark .tm-top i {
  background: #4a4a4a;
}

.theme-dark .tm-top i:first-child {
  background: #3f8fdf;
}

.tm-body {
  display: flex;
  gap: 6px;
  padding: 7px;
}

.tm-side {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 30px;
}

.tm-side i {
  height: 5px;
  background: #e2e2e2;
}

.tm-side i:first-child {
  background: #b9d6f2;
}

.theme-dark .tm-side i {
  background: #3a3a3a;
}

.theme-dark .tm-side i:first-child {
  background: #2c5a8a;
}

.tm-main {
  display: grid;
  flex: 1;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.tm-main i {
  height: 14px;
  border: 1px solid #e3e3e3;
  background: #ececec;
}

.tm-main i:first-child {
  border-color: #b7d2ee;
  background: #e8f1fb;
}

.theme-dark .tm-main i {
  border-color: #3d3d3d;
  background: #333333;
}

.theme-dark .tm-main i:first-child {
  border-color: #2f6ba5;
  background: #1b3a58;
}

/* 快捷键分区 */
.sc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  margin-bottom: 6px;
}

.sc-head-desc {
  max-width: 660px;
  margin: 4px 0 0;
}

.sc-head > .ghost {
  flex: none;
  margin-top: 2px;
}

.sc-group {
  margin-top: 14px;
}

.sc-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.sc-group-head b {
  color: var(--muted);
  font-size: var(--fs-meta);
  font-weight: 600;
  white-space: nowrap;
}

.sc-group-head .line {
  flex: 1;
  height: 1px;
  background: var(--line-1);
}

.sc-list {
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-2);
}

.sc-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line-1);
}

.sc-row:last-child {
  border-bottom: 0;
}

.sc-row.is-capturing {
  background: var(--accent-soft);
}

.sc-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.sc-text b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.sc-text > span {
  color: var(--faint);
  font-size: var(--fs-meta);
  line-height: 16px;
}

.sc-text .sc-err {
  color: var(--danger);
}

.sc-ctrl {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

.sc-key {
  min-width: 112px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--line-2);
  border-radius: 6px;
  background: var(--bg-2);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-ctl);
  transition:
    border-color 0.1s,
    background 0.1s;
}

.sc-key:hover {
  border-color: var(--accent-line);
  background: var(--bg-hover);
}

.sc-key.is-capturing {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-family: inherit;
  font-size: var(--fs-meta);
}

.sc-key.is-empty {
  color: var(--dim);
}

.sc-row.has-error .sc-key {
  border-color: var(--danger);
}

.sc-tip {
  margin: 12px 2px 0;
  color: var(--dim);
  font-size: var(--fs-meta);
  line-height: 17px;
}

.sc-row .texty {
  font-size: var(--fs-meta);
}
</style>
