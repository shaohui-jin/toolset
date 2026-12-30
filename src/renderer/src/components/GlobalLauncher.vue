<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ClipAction } from '../../../shared/clipboard-detect'
import { detectClipboard } from '../../../shared/clipboard-detect'
import type { ClipItem, FileHit, PortProcess } from '../../../shared/contract'
import {
  parseLauncherQuery,
  rankByQuery,
  sortLauncherGroups,
  type ParsedLauncherQuery
} from '../../../shared/launcher-search'
import { TEXT_TOOLS } from '../../../shared/text-tools'
import { tools, type ToolDef } from '../tools'
import { OpenToolKey } from '../tools/nav'
import { OpenSettingsKey, SettingsKey, type SettingsTab } from '../settings-context'
import ToolIcon from './ToolIcon.vue'

/**
 * 全局启动器。
 *
 * 以前的命令面板只搜 16 个工具名；这里把能直达的东西收进同一个输入框：
 * 工具与设置、文本实验台小工具、项目、文件、剪贴板历史、端口与进程；
 * 粘贴 JSON / JWT / URL / 路径 / 时间戳 / 颜色 / Base64 时，顶部直接给动作。
 *
 * 数据全部来自本机：项目清单、文件索引、剪贴板历史、端口列表；
 * 关掉的功能不会出现在结果里。
 */

const emit = defineEmits<{ (e: 'close'): void }>()

const ctx = inject(SettingsKey)!
const openTool = inject(OpenToolKey)!
const openSettings = inject(OpenSettingsKey)!

const disabledSet = computed(() => new Set(ctx.settings.value.disabledTools))
const allowed = (toolId: string): boolean => !disabledSet.value.has(toolId)

type RowType = 'tool' | 'settings' | 'texttool' | 'smart' | 'project' | 'file' | 'clip' | 'port'

interface LauncherRow {
  key: string
  type: RowType
  icon: string
  name: string
  sub: string
  meta: string
  mono?: boolean
  toolId?: string
  payload?: unknown
  action?: ClipAction
}

interface LauncherGroup {
  title: string
  topScore: number
  items: LauncherRow[]
}

const query = ref('')
const inputEl = ref<HTMLInputElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const activeIndex = ref(0)
const error = ref<string | null>(null)

/** 输入框下方的搜索前缀快捷入口：点一下就把前缀填进去，不用记写法。 */
const PREFIX_HINTS: { prefix: string; label: string; tip: string }[] = [
  { prefix: '>', label: '工具', tip: '只搜工具与设置' },
  { prefix: 'p ', label: '项目', tip: '只搜项目，例如 p shop' },
  { prefix: 'f ', label: '文件', tip: '只搜文件，例如 f package' },
  { prefix: 'c ', label: '剪贴板', tip: '只搜剪贴板历史，例如 c token' },
  { prefix: '#', label: '端口', tip: '只搜端口与进程，例如 #3000' }
]

function applyPrefix(prefix: string): void {
  query.value = prefix
  void nextTick(() => inputEl.value?.focus())
}

const projectPaths = ref<string[]>([])
const clips = ref<ClipItem[]>([])
const ports = ref<PortProcess[]>([])
const fileHits = ref<FileHit[]>([])
const filesLoading = ref(false)

let activeKey = ''
let disposed = false
let fileTimer: ReturnType<typeof setTimeout> | undefined
let fileSeq = 0

/* ---------------- 数据读取 ---------------- */

async function loadSources(): Promise<void> {
  const jobs: Promise<void>[] = []
  if (allowed('projects')) {
    jobs.push(
      window.toolset
        .projectsPaths()
        .then((result) => {
          if (!disposed && result.ok) projectPaths.value = result.data
        })
        .catch(() => {
          /* 读不到就只是少一组结果 */
        })
    )
  }
  if (allowed('clipboard')) {
    jobs.push(
      window.toolset
        .clipList()
        .then((result) => {
          if (!disposed && result.ok) {
            clips.value = result.data.filter((item) => item.kind === 'text' && item.text.trim())
          }
        })
        .catch(() => {
          /* 同上 */
        })
    )
  }
  if (allowed('local')) {
    jobs.push(
      window.toolset
        .listPorts()
        .then((result) => {
          if (!disposed && result.ok) ports.value = result.data
        })
        .catch(() => {
          /* 同上 */
        })
    )
  }
  await Promise.allSettled(jobs)
}

/* ---------------- 行构造 ---------------- */

function projectName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function shortTime(at: number): string {
  const diff = Date.now() - at
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function toolRow(tool: ToolDef): LauncherRow {
  return {
    key: `tool:${tool.id}`,
    type: 'tool',
    icon: tool.icon,
    name: tool.name,
    sub: tool.hint,
    meta: tool.group,
    toolId: tool.id
  }
}

function settingsRow(): LauncherRow {
  const q = query.value.trim().toLowerCase()
  let tab: SettingsTab = 'features'
  if (/快捷键|shortcut/i.test(q)) tab = 'shortcuts'
  else if (/偏好|主题|外观|复制|提示|theme|copy/i.test(q)) tab = 'preferences'
  return {
    key: 'settings',
    type: 'settings',
    icon: 'settings',
    name: '设置',
    sub: '功能开关、偏好设置、快捷键',
    meta: '系统',
    payload: tab
  }
}

function projectRow(path: string): LauncherRow {
  return {
    key: `project:${path.toLowerCase()}`,
    type: 'project',
    icon: 'projects',
    name: projectName(path),
    sub: path,
    meta: '项目',
    payload: path
  }
}

function fileRow(hit: FileHit): LauncherRow {
  return {
    key: `file:${hit.path.toLowerCase()}`,
    type: 'file',
    icon: 'file',
    name: hit.name,
    sub: hit.path,
    meta: '文件',
    payload: hit
  }
}

function clipRow(item: ClipItem): LauncherRow {
  return {
    key: `clip:${item.id}`,
    type: 'clip',
    icon: 'clipboard',
    name: item.text,
    sub: `${item.pinned ? '置顶 · ' : ''}${shortTime(item.at)}`,
    meta: '剪贴板',
    payload: item,
    mono: true
  }
}

function portRow(port: PortProcess): LauncherRow {
  const addresses = port.addresses.length ? ` · ${port.addresses.join(', ')}` : ''
  return {
    key: `port:${port.pid}:${port.ports.join('-')}`,
    type: 'port',
    icon: 'system',
    name: `${port.ports.join(' / ')} · ${port.name}`,
    sub: `PID ${port.pid} · ${port.ownerProject ? projectName(port.ownerProject) : '未关联项目'}${addresses}`,
    meta: '端口',
    payload: port
  }
}

function smartMeta(action: ClipAction): string {
  if (action.direct?.kind === 'reveal') return '资源管理器'
  if (action.direct?.kind === 'copy') return '剪贴板'
  if (action.toolId === 'network') return '网络诊断'
  if (action.toolId === 'text') return '文本实验台'
  return action.toolId ?? ''
}

function smartIcon(action: ClipAction): string {
  if (action.direct?.kind === 'reveal') return 'projects'
  if (action.direct?.kind === 'copy') return 'clipboard'
  if (action.toolId === 'network') return 'network'
  return 'text'
}

/* ---------------- 搜索与分组 ---------------- */

const parsedQuery = computed<ParsedLauncherQuery>(() => parseLauncherQuery(query.value))

const view = computed<{ parsed: ParsedLauncherQuery; groups: LauncherGroup[]; total: number }>(
  () => {
    const parsed = parsedQuery.value
    const mode = parsed.mode
    const q = parsed.q
    const raw = query.value.trim()
    const groups: LauncherGroup[] = []

    if (mode === 'all' && !q) {
      if (allowed('projects') && projectPaths.value.length > 0) {
        groups.push({
          title: '项目',
          topScore: 0,
          items: projectPaths.value.slice(0, 6).map(projectRow)
        })
      }
      const recentIds = ['text', 'network', 'local', 'database', 'health', 'projects']
      const items = recentIds
        .map((id) => tools.find((tool) => tool.id === id && allowed(id)))
        .filter((tool): tool is ToolDef => Boolean(tool))
        .map(toolRow)
      if (items.length > 0) groups.push({ title: '常用工具', topScore: 0, items })
      return { parsed, groups, total: countRows(groups) }
    }

    const drafts: LauncherGroup[] = []

    if (mode === 'all') {
      const hint = detectClipboard(raw)
      if (hint) {
        const items: LauncherRow[] = []
        hint.actions.forEach((action, index) => {
          if (!action.direct) {
            if (!action.toolId || !allowed(action.toolId)) return
          }
          items.push({
            key: `smart:${hint.kind}:${index}`,
            type: 'smart',
            icon: smartIcon(action),
            name: action.label,
            sub: hint.preview,
            meta: smartMeta(action),
            action
          })
        })
        if (items.length > 0) drafts.push({ title: '识别到的内容', topScore: 110, items })
      }
    }

    if (mode === 'all' || mode === 'tools') {
      const candidates: { row: LauncherRow; fields: string[] }[] = []
      for (const tool of tools) {
        if (!allowed(tool.id)) continue
        candidates.push({
          row: toolRow(tool),
          fields: [tool.name, tool.hint, tool.group, tool.id, tool.badge ?? '']
        })
      }
      const settings = settingsRow()
      candidates.push({
        row: settings,
        fields: [settings.name, settings.sub, '设置 偏好 功能开关 快捷键 外观 主题 复制提示 关于']
      })
      const ranked = rankByQuery(candidates, q, (entry) => entry.fields)
      if (ranked.length > 0) {
        drafts.push({
          title: '工具与设置',
          topScore: ranked[0]!.score,
          items: ranked.slice(0, mode === 'tools' ? 30 : 6).map((entry) => entry.item.row)
        })
      }
    }

    if (mode === 'all' && allowed('text')) {
      const ranked = rankByQuery(TEXT_TOOLS, q, (tool) => [
        tool.name,
        tool.hint,
        tool.group,
        tool.id
      ])
      if (ranked.length > 0) {
        drafts.push({
          title: '文本工具',
          topScore: ranked[0]!.score,
          items: ranked.slice(0, 6).map((entry) => ({
            key: `text:${entry.item.id}`,
            type: 'texttool' as const,
            icon: 'text',
            name: entry.item.name,
            sub: entry.item.hint,
            meta: '文本实验台',
            toolId: 'text',
            payload: entry.item
          }))
        })
      }
    }

    if ((mode === 'all' || mode === 'projects') && allowed('projects')) {
      const ranked = rankByQuery(projectPaths.value, q, (path) => [projectName(path), path])
      if (ranked.length > 0) {
        drafts.push({
          title: '项目',
          topScore: ranked[0]!.score,
          items: ranked
            .slice(0, mode === 'projects' ? 20 : 4)
            .map((entry) => projectRow(entry.item))
        })
      }
    }

    if ((mode === 'all' || mode === 'files') && allowed('filesearch') && q) {
      const ranked = rankByQuery(fileHits.value, q, (hit) => [hit.name, hit.path])
      if (ranked.length > 0) {
        drafts.push({
          title: '文件',
          topScore: ranked[0]!.score,
          items: ranked.slice(0, mode === 'files' ? 20 : 5).map((entry) => fileRow(entry.item))
        })
      }
    }

    if ((mode === 'all' || mode === 'clips') && allowed('clipboard')) {
      const ranked = rankByQuery(clips.value, q, (item) => [item.text, item.kind])
      if (ranked.length > 0) {
        drafts.push({
          title: '剪贴板历史',
          topScore: ranked[0]!.score,
          items: ranked.slice(0, mode === 'clips' ? 10 : 4).map((entry) => clipRow(entry.item))
        })
      }
    }

    if ((mode === 'all' || mode === 'ports') && allowed('local')) {
      const ranked = rankByQuery(ports.value, q, (item) => [
        item.ports.join(' '),
        item.name,
        String(item.pid),
        item.ownerProject ?? '',
        item.commandLine
      ])
      if (ranked.length > 0) {
        drafts.push({
          title: '端口与进程',
          topScore: ranked[0]!.score,
          items: ranked.slice(0, mode === 'ports' ? 20 : 5).map((entry) => portRow(entry.item))
        })
      }
    }

    const ordered = sortLauncherGroups(drafts, Boolean(q))
    return { parsed, groups: ordered, total: countRows(ordered) }
  }
)

function countRows(groups: LauncherGroup[]): number {
  return groups.reduce((total, group) => total + group.items.length, 0)
}

const flatRows = computed<LauncherRow[]>(() => view.value.groups.flatMap((group) => group.items))

const activeRowKey = computed(() => flatRows.value[activeIndex.value]?.key ?? '')

const emptyState = computed<{ title: string; sub: string }>(() => {
  const parsed = parsedQuery.value
  if (parsed.mode === 'files' && !parsed.q) {
    return { title: '输入文件名关键词', sub: '例如 package.json、config；按 f 进入文件范围' }
  }
  if (filesLoading.value) {
    return { title: '正在搜索文件…', sub: '' }
  }
  if (!query.value.trim()) {
    return { title: '没有可用的结果', sub: '检查「设置 → 功能开关」是否把功能都关掉了' }
  }
  if (parsed.mode === 'projects' && projectPaths.value.length === 0) {
    return { title: '还没有添加项目', sub: '到「项目」页添加一个目录后再试' }
  }
  return {
    title: `没有匹配「${query.value.trim()}」的结果`,
    sub: '可搜工具、文本小工具、项目、文件、剪贴板、端口，或粘贴 URL / JSON'
  }
})

/* ---------------- 选中与滚动 ---------------- */

watch(query, () => {
  activeIndex.value = 0
  activeKey = ''
  error.value = null
})

watch(flatRows, (rows) => {
  if (rows.length === 0) {
    activeIndex.value = 0
    activeKey = ''
    return
  }
  if (activeKey) {
    const found = rows.findIndex((row) => row.key === activeKey)
    if (found >= 0) {
      activeIndex.value = found
      return
    }
  }
  activeIndex.value = Math.min(activeIndex.value, rows.length - 1)
  activeKey = rows[activeIndex.value]?.key ?? ''
})

function scrollToActive(): void {
  void nextTick(() => {
    listEl.value?.querySelector<HTMLElement>('.lp-row.is-on')?.scrollIntoView({
      block: 'nearest'
    })
  })
}

function setActive(index: number): void {
  const rows = flatRows.value
  if (index < 0 || index >= rows.length) return
  activeIndex.value = index
  activeKey = rows[index]!.key
}

function moveActive(delta: number): void {
  const rows = flatRows.value
  if (rows.length === 0) return
  setActive((activeIndex.value + delta + rows.length) % rows.length)
  scrollToActive()
}

function activateRow(row: LauncherRow): void {
  const index = flatRows.value.findIndex((item) => item.key === row.key)
  if (index >= 0 && index !== activeIndex.value) setActive(index)
}

/* ---------------- 文件搜索结果（异步、防抖） ---------------- */

function scheduleFileSearch(): void {
  if (fileTimer) clearTimeout(fileTimer)
  const parsed = parsedQuery.value
  const allowedMode = parsed.mode === 'all' || parsed.mode === 'files'
  const keyword = parsed.q
  if (!allowed('filesearch') || !allowedMode || !keyword || keyword.length > 120) {
    fileSeq += 1
    fileHits.value = []
    filesLoading.value = false
    return
  }
  filesLoading.value = true
  const seq = ++fileSeq
  fileTimer = setTimeout(() => {
    void window.toolset
      .indexSearch({ keyword, limit: 8 })
      .then((result) => {
        if (seq !== fileSeq) return
        fileHits.value = result.ok ? result.data : []
        filesLoading.value = false
      })
      .catch(() => {
        if (seq !== fileSeq) return
        fileHits.value = []
        filesLoading.value = false
      })
  }, 120)
}

watch([query, disabledSet], scheduleFileSearch)

/* ---------------- 执行 ---------------- */

async function runClipAction(action: ClipAction): Promise<void> {
  if (action.direct) {
    const result =
      action.direct.kind === 'reveal'
        ? await window.toolset.revealPath(action.direct.path)
        : await window.toolset.copyText(action.direct.text)
    if (!result.ok) {
      error.value = result.error
      return
    }
    emit('close')
    return
  }
  if (action.toolId) openTool(action.toolId, action.params)
  else emit('close')
}

async function runRow(row: LauncherRow): Promise<void> {
  error.value = null
  try {
    await runRowInner(row)
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : '执行失败'
  }
}

async function runRowInner(row: LauncherRow): Promise<void> {
  if (row.type === 'tool') {
    openTool(row.toolId ?? '')
    return
  }
  if (row.type === 'settings') {
    openSettings((row.payload as SettingsTab | undefined) ?? 'features')
    return
  }
  if (row.type === 'texttool') {
    const tool = row.payload as { id: string }
    openTool('text', { tool: tool.id })
    return
  }
  if (row.type === 'project') {
    openTool('projects', { path: String(row.payload ?? '') })
    return
  }
  if (row.type === 'port') {
    const port = row.payload as PortProcess
    openTool('local', { tab: 'ports', query: String(port.ports[0] ?? port.pid) })
    return
  }
  if (row.type === 'file') {
    const hit = row.payload as FileHit
    const result = await window.toolset.fileOpen(hit.path)
    if (!result.ok) {
      error.value = result.error
      return
    }
    emit('close')
    return
  }
  if (row.type === 'clip') {
    const item = row.payload as ClipItem
    const result = await window.toolset.copyText(item.text)
    if (!result.ok) {
      error.value = result.error
      return
    }
    emit('close')
    return
  }
  if (row.type === 'smart' && row.action) await runClipAction(row.action)
}

function runActive(): void {
  const row = flatRows.value[activeIndex.value]
  if (!row) return
  void runRow(row)
}

/* ---------------- 键盘 ---------------- */

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.isComposing) return
  const key = (event.key || '').toLowerCase()
  if (key === 'escape') {
    event.preventDefault()
    emit('close')
    return
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (key === 'arrowdown') {
    event.preventDefault()
    moveActive(1)
    return
  }
  if (key === 'arrowup') {
    event.preventDefault()
    moveActive(-1)
    return
  }
  if (key === 'enter') {
    event.preventDefault()
    runActive()
  }
}

onMounted(() => {
  void nextTick(() => inputEl.value?.focus())
  window.addEventListener('keydown', onWindowKeydown)
  void loadSources()
  scheduleFileSearch()
})

onUnmounted(() => {
  disposed = true
  window.removeEventListener('keydown', onWindowKeydown)
  if (fileTimer) clearTimeout(fileTimer)
})
</script>

<template>
  <div class="lp-overlay" @mousedown.self="emit('close')">
    <div class="lp-pal" role="dialog" aria-label="全局启动器">
      <div class="lp-in">
        <span class="lp-ico" aria-hidden="true">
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
          ref="inputEl"
          v-model="query"
          type="text"
          placeholder="搜工具、项目、文件、剪贴板、端口，或粘贴 URL / JSON…"
          autocomplete="off"
          spellcheck="false"
        />
        <span v-if="view.parsed.label" class="lp-scope">{{ view.parsed.label }}</span>
        <span class="kbd">ESC</span>
      </div>

      <div v-if="view.parsed.mode === 'all'" class="lp-hints" aria-label="搜索前缀">
        <span class="lp-hints-label">前缀</span>
        <button
          v-for="hint in PREFIX_HINTS"
          :key="hint.label"
          class="lp-hint"
          type="button"
          :title="hint.tip"
          @mousedown.prevent
          @click="applyPrefix(hint.prefix)"
        >
          <span class="kbd">{{ hint.prefix.trim() }}</span>{{ hint.label }}
        </button>
      </div>

      <div ref="listEl" class="lp-list">
        <p v-if="error" class="lp-error">{{ error }}</p>
        <template v-if="flatRows.length > 0">
          <template v-for="group in view.groups" :key="group.title">
            <div class="lp-g">
              <span>{{ group.title }}</span>
              <span class="lp-cnt">{{ group.items.length }}</span>
            </div>
            <button
              v-for="row in group.items"
              :key="row.key"
              class="lp-row"
              :class="{ 'is-on': activeRowKey === row.key }"
              type="button"
              role="option"
              :aria-selected="activeRowKey === row.key"
              @click="runRow(row)"
              @mouseenter="activateRow(row)"
            >
              <span class="lp-row-ico"><ToolIcon :id="row.icon" /></span>
              <span class="lp-row-main">
                <span class="lp-row-name" :class="{ mono: row.mono }">{{ row.name }}</span>
                <span class="lp-row-sub">{{ row.sub }}</span>
              </span>
              <span class="lp-row-meta">{{ row.meta }}</span>
            </button>
          </template>
        </template>
        <div v-else class="lp-empty">
          <b>{{ emptyState.title }}</b>
          <span v-if="emptyState.sub">{{ emptyState.sub }}</span>
        </div>
      </div>

      <div class="lp-foot">
        <span class="lp-keys">
          <span class="kbd">↑</span><span class="kbd">↓</span> 选择
          <span class="lp-sep">·</span>
          <span class="kbd">Enter</span> 执行
          <span class="lp-sep">·</span>
          <span class="kbd">Esc</span> 关闭
        </span>
        <span class="lp-total">
          <template v-if="filesLoading">正在搜索文件…</template>
          {{ view.total }} 项
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lp-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 72px;
  background: var(--overlay-bg);
}

.lp-pal {
  display: flex;
  flex-direction: column;
  width: 660px;
  max-width: calc(100% - 32px);
  max-height: 560px;
  overflow: hidden;
  border: 1px solid var(--line-1);
  border-radius: 10px;
  background: var(--bg-2);
  box-shadow: var(--sh-2);
}

.lp-in {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  height: 46px;
  padding: 0 12px;
  border-bottom: 1px solid var(--line-1);
}

.lp-ico {
  display: flex;
  flex: none;
  color: var(--dim);
}

.lp-in input {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0;
  border: 0;
  border-radius: 0;
  outline: none;
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-title);
}

.lp-in input::placeholder {
  color: var(--dim);
  font-size: var(--fs-meta);
}

.lp-scope {
  flex: none;
  padding: 1px 6px;
  border: 1px solid var(--accent-line);
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-caption);
}

.lp-hints {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding: 0 12px 9px;
}

.lp-hints-label {
  margin-right: 1px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.lp-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px 0 3px;
  border: 1px solid var(--line-1);
  border-radius: 5px;
  background: var(--bg-1);
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 1;
  transition:
    background 0.1s,
    border-color 0.1s,
    color 0.1s;
}

.lp-hint:hover {
  border-color: var(--accent-line);
  background: var(--accent-soft);
  color: var(--accent);
}

.lp-hint .kbd {
  height: 16px;
  min-width: 16px;
  padding: 0 4px;
  font-family: 'Cascadia Mono', Consolas, monospace;
}

.lp-hint:hover .kbd {
  border-color: var(--accent-line);
  color: var(--accent);
}

.lp-list {
  flex: 1;
  min-height: 0;
  padding: 4px 0 6px;
  overflow-y: auto;
}

.lp-error {
  margin: 0 12px 4px;
  padding: 5px 8px;
  border-radius: 5px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--fs-meta);
}

.lp-g {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  padding: 0 14px;
  color: var(--dim);
  font-size: var(--fs-meta);
}

.lp-cnt {
  color: var(--dim);
  font-size: var(--fs-caption);
  opacity: 0.8;
}

.lp-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 5px 14px 5px 11px;
  border-left: 3px solid transparent;
  color: var(--ink);
  text-align: left;
  transition: background 0.1s;
}

/*
 * 只由 is-on 表示选中，不再给 :hover 单独上背景。
 * 悬浮本来就会走 @mouseenter → activateRow 把那一行设为 is-on；
 * 若 CSS 再加一层 :hover，键盘移动选中后鼠标恰好停在另一行，
 * 就会出现「一条键盘选中 + 一条悬浮」两条同时高亮的假象。
 */
.lp-row.is-on {
  border-left-color: var(--accent);
  background: var(--accent-soft);
  box-shadow: none;
}

.lp-row-ico {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  color: var(--muted);
}

.lp-row-ico :deep(svg) {
  width: 19px;
  height: 19px;
  opacity: 1;
}

.lp-row.is-on .lp-row-ico {
  color: var(--accent);
}

.lp-row-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.lp-row-name {
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 500;
  line-height: 17px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.lp-row-name.mono {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  font-weight: 400;
}

.lp-row-sub {
  overflow: hidden;
  color: var(--faint);
  font-size: var(--fs-meta);
  line-height: 15px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.lp-row-meta {
  flex: none;
  max-width: 150px;
  padding-left: 6px;
  overflow: hidden;
  color: var(--dim);
  font-size: var(--fs-caption);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.lp-row.is-on .lp-row-meta {
  color: var(--accent);
}

.lp-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 28px 18px 32px;
  text-align: center;
}

.lp-empty b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 500;
}

.lp-empty span {
  color: var(--faint);
  font-size: var(--fs-meta);
}

.lp-foot {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  height: 30px;
  padding: 0 12px;
  border-top: 1px solid var(--line-1);
  color: var(--dim);
  font-size: var(--fs-meta);
}

.lp-keys {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.lp-sep {
  margin: 0 3px;
  color: var(--dim);
}

.lp-total {
  display: flex;
  gap: 8px;
  white-space: nowrap;
}
</style>
