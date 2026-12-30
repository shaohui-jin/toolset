<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { DesktopBoxItem, DesktopBoxState, Result } from '../../../shared/contract'

/**
 * 桌面悬浮收纳盒的渲染进程（独立入口 desktop.html）。
 *
 * 只负责画与交互：主进程管窗口、状态落盘与图标；这里把拖入 / 添加 / 移出 / 折叠 / 置顶
 * 交给 IPC，双击打开条目。条目只存路径引用，不移动或删除任何文件。
 * 主题写到 documentElement 的 data-theme，复用主应用的 styles.css 变量与滚动条。
 */

const state = ref<DesktopBoxState | null>(null)
const dragging = ref(false)
const error = ref<string | null>(null)

let errorTimer: ReturnType<typeof setTimeout> | undefined
let stopListen: (() => void) | undefined

const items = computed(() => state.value?.items ?? [])

watch(
  () => state.value?.theme,
  (theme) => {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light'
  },
  { immediate: true }
)

function showError(message: string): void {
  error.value = message
  if (errorTimer) clearTimeout(errorTimer)
  errorTimer = setTimeout(() => {
    error.value = null
    errorTimer = undefined
  }, 4000)
}

function applyResult(result: Result<DesktopBoxState>): void {
  if (result.ok) state.value = result.data
  else showError(result.error)
}

async function load(): Promise<void> {
  applyResult(await window.toolset.desktopBoxState())
}

async function pick(kind: 'files' | 'folders'): Promise<void> {
  applyResult(await window.toolset.desktopBoxPick(kind))
}

async function togglePinned(): Promise<void> {
  applyResult(await window.toolset.desktopBoxPinned(!(state.value?.pinned ?? true)))
}

async function toggleCollapsed(): Promise<void> {
  applyResult(await window.toolset.desktopBoxCollapsed(!(state.value?.collapsed ?? false)))
}

async function hide(): Promise<void> {
  applyResult(await window.toolset.desktopBoxShow(false))
}

async function remove(path: string): Promise<void> {
  applyResult(await window.toolset.desktopBoxRemove(path))
}

async function open(item: DesktopBoxItem): Promise<void> {
  if (!item.exists) {
    showError('文件不存在，可能已被移动或删除')
    return
  }
  const result = await window.toolset.desktopBoxOpen(item.path)
  if (!result.ok) showError(result.error)
}

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  dragging.value = true
}

function onDragLeave(): void {
  dragging.value = false
}

async function onDrop(event: DragEvent): Promise<void> {
  event.preventDefault()
  dragging.value = false
  const files = event.dataTransfer?.files
  if (!files || files.length === 0) return
  const paths: string[] = []
  for (const file of Array.from(files)) {
    const path = window.toolset.desktopPathForFile(file)
    if (path) paths.push(path)
  }
  if (paths.length === 0) {
    showError('拿不到拖入文件的路径，请用底部按钮添加')
    return
  }
  applyResult(await window.toolset.desktopBoxAdd(paths))
}

onMounted(() => {
  void load()
  stopListen = window.toolset.onDesktopBoxState((next) => {
    state.value = next
  })
})

onUnmounted(() => {
  stopListen?.()
  if (errorTimer) clearTimeout(errorTimer)
})
</script>

<template>
  <div
    class="box"
    :class="{ 'is-drag': dragging, 'is-collapsed': state?.collapsed }"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <header class="box-head">
      <span class="box-title">{{ state?.title ?? '桌面收纳' }}</span>
      <span v-if="!state?.collapsed" class="box-count">{{ items.length }}</span>
      <span class="box-gap" />
      <button
        class="box-btn"
        type="button"
        :class="{ 'is-on': state?.pinned }"
        :title="state?.pinned ? '已置顶，点击取消' : '未置顶，点击置顶'"
        @click="togglePinned"
      >
        钉
      </button>
      <button
        class="box-btn"
        type="button"
        :title="state?.collapsed ? '展开' : '折叠'"
        @click="toggleCollapsed"
      >
        {{ state?.collapsed ? '▾' : '▴' }}
      </button>
      <button
        class="box-btn box-close"
        type="button"
        title="隐藏收纳盒（不删除条目）"
        @click="hide"
      >
        ×
      </button>
    </header>

    <template v-if="!state?.collapsed">
      <div class="box-body">
        <div v-if="items.length === 0" class="box-empty">
          <b>把文件 / 文件夹 / 快捷方式拖到这里</b>
          <span>也可以点下面的按钮添加；双击打开，悬停 × 移出盒子</span>
        </div>
        <div v-else class="box-grid">
          <div
            v-for="item in items"
            :key="item.path"
            class="box-item"
            :class="{ 'is-missing': !item.exists }"
            role="button"
            tabindex="0"
            :aria-label="`打开 ${item.name}`"
            :title="`${item.path}\n双击打开，右上角 × 移出盒子`"
            @dblclick="open(item)"
            @keydown.enter.prevent="open(item)"
          >
            <span class="item-ico">
              <img v-if="item.icon" :src="item.icon" alt="" draggable="false" />
              <span v-else class="item-fallback">{{ item.name.slice(0, 1).toUpperCase() }}</span>
            </span>
            <span class="item-name">{{ item.name }}</span>
            <button
              class="item-x"
              type="button"
              title="移出盒子（不删除文件）"
              @click.stop="remove(item.path)"
            >
              ×
            </button>
          </div>
        </div>
      </div>
      <footer class="box-foot">
        <button class="foot-btn" type="button" @click="pick('files')">＋ 文件</button>
        <button class="foot-btn" type="button" @click="pick('folders')">＋ 文件夹</button>
      </footer>
    </template>

    <p v-if="error" class="box-error">{{ error }}</p>
  </div>
</template>

<style scoped>
.box {
  position: relative;
}

.box-head {
  -webkit-app-region: drag;
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  height: 36px;
  padding: 0 6px 0 10px;
  border-bottom: 1px solid var(--line-1);
}

.box.is-collapsed .box-head {
  height: 100%;
  border-bottom: 0;
}

.box-title {
  flex: 0 1 auto;
  overflow: hidden;
  font-size: var(--fs-ctl);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.box-count {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.box-gap {
  flex: 1;
}

.box-btn {
  -webkit-app-region: no-drag;
  display: grid;
  place-items: center;
  width: var(--ctl-h);
  height: var(--ctl-h);
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-ctl);
  background: transparent;
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 1;
  transition:
    background 0.1s,
    color 0.1s;
}

.box-btn:hover {
  background: var(--bg-hover);
  color: var(--ink);
}

.box-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.box-btn.is-on {
  background: var(--accent-soft);
  color: var(--accent);
}

.box-close:hover {
  background: var(--danger);
  color: var(--on-accent);
}

.box-body {
  flex: 1;
  min-height: 0;
  padding: 6px;
  overflow-y: auto;
}

.box-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 100%;
  padding: 12px;
  border: 1px dashed var(--line-2);
  border-radius: var(--radius-card);
  background: var(--surface-faint);
  text-align: center;
}

.box-empty b {
  color: var(--muted);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.box-empty span {
  color: var(--dim);
  font-size: var(--fs-caption);
  line-height: var(--lh-body);
}

.box-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(58px, 1fr));
  gap: 2px;
}

.box-item {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 6px 2px 4px;
  border-radius: var(--radius-ctl);
  cursor: default;
}

.box-item:hover {
  background: var(--bg-hover);
}

.box-item:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.box-item.is-missing {
  opacity: 0.45;
}

.item-ico {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
}

.item-ico img {
  width: 32px;
  height: 32px;
  object-fit: contain;
}

.item-fallback {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-ctl);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.item-name {
  width: 100%;
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-x {
  position: absolute;
  top: 1px;
  right: 1px;
  width: 16px;
  height: 16px;
  padding: 0;
  border-radius: 50%;
  background: var(--bg-active);
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: 16px;
  text-align: center;
  cursor: pointer;
  opacity: 0;
  transition:
    opacity 0.1s,
    background 0.1s,
    color 0.1s;
}

.box-item:hover .item-x,
.item-x:focus-visible {
  opacity: 1;
}

.item-x:hover {
  background: var(--danger);
  color: var(--on-accent);
}

.box-foot {
  display: flex;
  flex: none;
  gap: 6px;
  padding: 6px;
  border-top: 1px solid var(--line-1);
}

.foot-btn {
  flex: 1;
  height: var(--ctl-h);
  border: 1px solid var(--ctl-line);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
  color: var(--muted);
  font-size: var(--fs-meta);
  transition:
    background 0.1s,
    color 0.1s;
}

.foot-btn:hover {
  background: var(--bg-hover);
  color: var(--ink);
}

.foot-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.box-error {
  position: absolute;
  bottom: 40px;
  left: 50%;
  max-width: 90%;
  margin: 0;
  padding: 4px 10px;
  border: 1px solid var(--danger);
  border-radius: var(--radius-ctl);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  transform: translateX(-50%);
}
</style>
