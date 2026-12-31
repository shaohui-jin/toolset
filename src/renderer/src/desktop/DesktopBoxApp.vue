<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type {
  DesktopBoxItem,
  DesktopBoxPartitionState,
  DesktopBoxState,
  Result
} from '../../../shared/contract'
import { boxItemTooltip, duplicateNameHints } from '../../../shared/desktop-item-hints'
import DesktopBoxMenu from './DesktopBoxMenu.vue'
import type { BoxMenuItem } from './menu-types'

/**
 * 桌面悬浮收纳盒的渲染进程（独立入口 desktop.html，单窗口多分区）。
 *
 * 只负责画与交互：主进程管窗口、记录落盘、图标与快捷方式解析。分区堆叠展示，可新建 / 改名 / 删除；
 * 条目是自包含记录（名称、图标、打开位置），可拖入、拖拽排序、跨分区移动、右键菜单、盒内重命名；
 * 双击按记录的目标打开，重命名 / 移出只改盒内记录，不碰桌面文件。
 * 主题写到 documentElement 的 data-theme，复用主应用的 styles.css 变量与滚动条。
 */

interface DropTarget {
  partitionId: string
  itemId: string | null
  after: boolean
}

interface MenuState {
  x: number
  y: number
  items: BoxMenuItem[]
  handler: (id: string) => void | Promise<void>
}

const state = ref<DesktopBoxState | null>(null)
const toast = ref<{ kind: 'error' | 'notice'; text: string } | null>(null)

const editingTitle = ref(false)
const titleDraft = ref('')
const titleInput = ref<HTMLInputElement | null>(null)

const editingPartitionId = ref<string | null>(null)
const partitionDraft = ref('')
const confirmDeleteId = ref<string | null>(null)

const renaming = ref<DesktopBoxItem | null>(null)
const renameDraft = ref('')
const renameInput = ref<HTMLInputElement | null>(null)

const dragItem = ref<{ id: string; partitionId: string } | null>(null)
const dropTarget = ref<DropTarget | null>(null)
const menu = shallowRef<MenuState | null>(null)

let toastTimer: ReturnType<typeof setTimeout> | undefined
let stopListen: (() => void) | undefined

const partitions = computed<DesktopBoxPartitionState[]>(() => state.value?.partitions ?? [])
const totalCount = computed(() =>
  partitions.value.reduce((sum, partition) => sum + partition.items.length, 0)
)
/** 视觉同名条目才显示能彼此区分的短标签（如 WorkBuddyAI / WorkBuddy）。 */
const duplicateHints = computed(() =>
  duplicateNameHints(partitions.value.flatMap((partition) => partition.items))
)

function itemHint(item: DesktopBoxItem): string {
  return duplicateHints.value.get(item.id) ?? ''
}

function itemTitle(item: DesktopBoxItem): string {
  return `${boxItemTooltip(item)}\n双击打开，右键或 ⋯ 更多操作`
}

watch(
  () => state.value?.theme,
  (theme) => {
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light'
  },
  { immediate: true }
)

watch(
  () => state.value?.collapsed,
  (collapsed) => {
    if (collapsed) {
      menu.value = null
      editingTitle.value = false
      editingPartitionId.value = null
      confirmDeleteId.value = null
      renaming.value = null
    }
  }
)

function showToast(text: string, kind: 'error' | 'notice' = 'error'): void {
  toast.value = { kind, text }
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(
    () => {
      toast.value = null
      toastTimer = undefined
    },
    kind === 'error' ? 4000 : 2000
  )
}

function applyState(result: Result<DesktopBoxState>): boolean {
  if (result.ok) {
    state.value = result.data
    return true
  }
  showToast(result.error)
  return false
}

async function act(promise: Promise<Result<DesktopBoxState>>): Promise<boolean> {
  return applyState(await promise)
}

async function load(): Promise<void> {
  applyState(await window.toolset.desktopBoxState())
}

/* ---------- 标题 / 分区名就地编辑 ---------- */

function editWindowTitle(): void {
  if (!state.value) return
  titleDraft.value = state.value.title
  editingTitle.value = true
  void nextTick(() => {
    titleInput.value?.focus()
    titleInput.value?.select()
  })
}

function cancelWindowTitle(): void {
  editingTitle.value = false
}

async function commitWindowTitle(): Promise<void> {
  if (!editingTitle.value) return
  editingTitle.value = false
  const next = titleDraft.value.trim()
  if (!next || !state.value || next === state.value.title) return
  await act(window.toolset.desktopBoxRename(next))
}

function startEditPartition(partition: { id: string; title: string }): void {
  partitionDraft.value = partition.title
  editingPartitionId.value = partition.id
  void nextTick(() => {
    const input = document.querySelector<HTMLInputElement>('.partition .title-input')
    input?.focus()
    input?.select()
  })
}

async function togglePinned(): Promise<void> {
  await act(window.toolset.desktopBoxPinned(!(state.value?.pinned ?? true)))
}

async function toggleCollapsed(): Promise<void> {
  await act(window.toolset.desktopBoxCollapsed(!(state.value?.collapsed ?? false)))
}

async function hideBox(): Promise<void> {
  await act(window.toolset.desktopBoxShow(false))
}

function cancelPartitionTitle(): void {
  editingPartitionId.value = null
}

async function commitPartitionTitle(partition: { id: string; title: string }): Promise<void> {
  if (editingPartitionId.value !== partition.id) return
  editingPartitionId.value = null
  const next = partitionDraft.value.trim()
  if (!next || next === partition.title) return
  await act(window.toolset.desktopBoxRenamePartition(partition.id, next))
}

/* ---------- 菜单 ---------- */

function openMenu(
  event: MouseEvent,
  items: BoxMenuItem[],
  handler: (id: string) => void | Promise<void>
): void {
  event.preventDefault()
  event.stopPropagation()
  menu.value = { x: event.clientX, y: event.clientY, items, handler }
}

async function onMenuSelect(id: string): Promise<void> {
  const current = menu.value
  menu.value = null
  if (current) await current.handler(id)
}

async function openOrganize(): Promise<void> {
  const result = await window.toolset.desktopOpenOrganize()
  if (!result.ok) showToast(result.error)
}

function openItemMenu(event: MouseEvent, item: DesktopBoxItem, partitionId: string): void {
  const others = partitions.value.filter((partition) => partition.id !== partitionId)
  const isUrl = item.targetKind === 'url'
  const items: BoxMenuItem[] = [
    { id: 'open', label: '打开', disabled: !item.exists },
    { id: 'rename', label: '重命名…' },
    { id: 'reveal', label: '在资源管理器中显示', disabled: !item.exists || isUrl },
    { id: 'copy', label: '复制路径' }
  ]
  if (item.path && item.path !== item.target) {
    items.push({ id: 'copy-source', label: '复制来源路径' })
  }
  items.push({ id: 'sep1', label: '', divider: true })
  for (const other of others) {
    items.push({ id: `move:${other.id}`, label: `移到「${other.title}」` })
  }
  if (others.length > 0) items.push({ id: 'sep2', label: '', divider: true })
  items.push({ id: 'remove', label: '移出盒子', danger: true })

  openMenu(event, items, async (id) => {
    if (id === 'open') {
      await openItem(item)
      return
    }
    if (id === 'rename') {
      startRename(item)
      return
    }
    if (id === 'reveal') {
      const result = await window.toolset.revealPath(item.target)
      if (!result.ok) showToast(result.error)
      return
    }
    if (id === 'copy') {
      const result = await window.toolset.copyText(item.target)
      if (result.ok) showToast('已复制路径', 'notice')
      else showToast(result.error)
      return
    }
    if (id === 'copy-source') {
      const result = await window.toolset.copyText(item.path)
      if (result.ok) showToast('已复制来源路径', 'notice')
      else showToast(result.error)
      return
    }
    if (id === 'remove') {
      await removeItem(item.id)
      return
    }
    if (id.startsWith('move:')) {
      const toPartitionId = id.slice('move:'.length)
      const target = partitions.value.find((partition) => partition.id === toPartitionId)
      if (!target) return
      await act(
        window.toolset.desktopBoxMoveItem({
          id: item.id,
          toPartitionId,
          index: target.items.length
        })
      )
    }
  })
}

/* ---------- 分区 / 条目操作 ---------- */

async function newPartition(): Promise<void> {
  const result = await window.toolset.desktopBoxAddPartition()
  if (!result.ok) {
    showToast(result.error)
    return
  }
  state.value = result.data
  const last = result.data.partitions[result.data.partitions.length - 1]
  if (last) startEditPartition(last)
}

async function confirmDeletePartition(id: string): Promise<void> {
  confirmDeleteId.value = null
  await act(window.toolset.desktopBoxRemovePartition(id))
}

async function removeItem(id: string): Promise<void> {
  await act(window.toolset.desktopBoxRemove(id))
}

function startRename(item: DesktopBoxItem): void {
  renaming.value = item
  renameDraft.value = item.name
  void nextTick(() => {
    renameInput.value?.focus()
    renameInput.value?.select()
  })
}

function cancelRename(): void {
  renaming.value = null
}

async function commitRename(): Promise<void> {
  const item = renaming.value
  if (!item) return
  renaming.value = null
  const next = renameDraft.value.trim()
  if (!next || next === item.name) return
  await act(window.toolset.desktopBoxRenameItem(item.id, next))
}

async function openItem(item: DesktopBoxItem): Promise<void> {
  if (!item.exists) {
    showToast(item.targetKind === 'url' ? '链接不可用' : `目标不存在：${item.target}`)
    return
  }
  const result = await window.toolset.desktopBoxOpen(item.id)
  if (!result.ok) {
    showToast(result.error)
    return
  }
  if (result.data.target && result.data.target !== item.path) {
    showToast(`已打开 ${item.name}（目标：${result.data.target}）`, 'notice')
  }
}

/* ---------- 拖拽：内部排序 / 跨分区 / 外部文件 ---------- */

function hasFilePayload(event: DragEvent): boolean {
  const types = event.dataTransfer?.types
  return types ? Array.from(types).includes('Files') : false
}

function onItemDragStart(event: DragEvent, item: DesktopBoxItem, partitionId: string): void {
  dragItem.value = { id: item.id, partitionId }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', item.target)
  }
}

function onItemDragEnd(): void {
  dragItem.value = null
  dropTarget.value = null
}

function onItemDragOver(event: DragEvent, item: DesktopBoxItem, partitionId: string): void {
  if (!dragItem.value && !hasFilePayload(event)) return
  event.preventDefault()
  event.stopPropagation()
  if (event.dataTransfer) event.dataTransfer.dropEffect = dragItem.value ? 'move' : 'copy'
  const el = event.currentTarget as HTMLElement | null
  let after = false
  if (el) {
    const rect = el.getBoundingClientRect()
    after = event.clientY > rect.top + rect.height / 2
  }
  dropTarget.value = { partitionId, itemId: item.id, after }
}

function onPartitionDragOver(event: DragEvent, partitionId: string): void {
  if (!dragItem.value && !hasFilePayload(event)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = dragItem.value ? 'move' : 'copy'
  const current = dropTarget.value
  if (current && current.partitionId === partitionId && current.itemId !== null) return
  dropTarget.value = { partitionId, itemId: null, after: true }
}

function onPartitionDragLeave(event: DragEvent, partitionId: string): void {
  const current = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (current && related && current.contains(related)) return
  if (dropTarget.value?.partitionId === partitionId) dropTarget.value = null
}

async function onPartitionDrop(event: DragEvent, partitionId: string): Promise<void> {
  event.preventDefault()
  event.stopPropagation()
  const target = dropTarget.value
  const dragged = dragItem.value
  dragItem.value = null
  dropTarget.value = null

  if (dragged) {
    const toPartitionId = target?.partitionId ?? partitionId
    const targetPartition = partitions.value.find((partition) => partition.id === toPartitionId)
    if (!targetPartition) return
    const rest = targetPartition.items.filter((item) => item.id !== dragged.id)
    let index = rest.length
    if (target && target.partitionId === toPartitionId && target.itemId) {
      const position = rest.findIndex((item) => item.id === target.itemId)
      if (position >= 0) index = target.after ? position + 1 : position
    }
    await act(
      window.toolset.desktopBoxMoveItem({
        id: dragged.id,
        toPartitionId,
        index
      })
    )
    return
  }

  const files = event.dataTransfer?.files
  if (!files || files.length === 0) return
  const paths: string[] = []
  for (const file of Array.from(files)) {
    const path = window.toolset.desktopPathForFile(file)
    if (path) paths.push(path)
  }
  if (paths.length === 0) {
    showToast('拿不到拖入文件的路径，请从资源管理器拖入文件或文件夹')
    return
  }
  await act(window.toolset.desktopBoxAdd(paths, partitionId))
}

function isDropBefore(item: DesktopBoxItem, partitionId: string): boolean {
  const target = dropTarget.value
  return Boolean(
    target && target.partitionId === partitionId && target.itemId === item.id && !target.after
  )
}

function isDropAfter(item: DesktopBoxItem, partitionId: string): boolean {
  const target = dropTarget.value
  return Boolean(
    target && target.partitionId === partitionId && target.itemId === item.id && target.after
  )
}

onMounted(() => {
  void load()
  stopListen = window.toolset.onDesktopBoxState((next) => {
    state.value = next
  })
})

onUnmounted(() => {
  stopListen?.()
  if (toastTimer) clearTimeout(toastTimer)
})
</script>

<template>
  <div class="box" :class="{ 'is-collapsed': state?.collapsed }" @dragover.prevent @drop.prevent>
    <header class="box-head">
      <input
        v-if="editingTitle"
        ref="titleInput"
        v-model="titleDraft"
        class="title-input"
        type="text"
        maxlength="30"
        spellcheck="false"
        aria-label="重命名窗口"
        @keydown.enter.prevent="commitWindowTitle"
        @keydown.esc.prevent="cancelWindowTitle"
        @blur="commitWindowTitle"
      />
      <span v-else class="box-title" title="双击重命名" @dblclick="editWindowTitle">
        {{ state?.title ?? '桌面收纳' }}
      </span>
      <span v-if="!state?.collapsed" class="box-count">{{ totalCount }}</span>
      <span class="box-gap" />
      <button
        class="box-btn"
        type="button"
        :title="state?.collapsed ? '展开' : '折叠'"
        :aria-label="state?.collapsed ? '展开' : '折叠'"
        @click="toggleCollapsed"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path v-if="state?.collapsed" d="M6 9l6 6 6-6" />
          <path v-else d="M6 15l6-6 6 6" />
        </svg>
      </button>
      <button
        class="box-btn"
        type="button"
        :class="{ 'is-on': state?.pinned }"
        :title="state?.pinned ? '已置顶，点击取消' : '未置顶，点击置顶'"
        :aria-label="state?.pinned ? '取消置顶' : '置顶'"
        @click="togglePinned"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M12 17v5" />
          <path
            d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1 1 1 0 0 1 1 1z"
          />
        </svg>
      </button>
      <button
        class="box-btn"
        type="button"
        title="打开设置（桌面整理）"
        aria-label="打开设置"
        @click="openOrganize"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path
            d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
          />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>
      <button
        class="box-btn box-close"
        type="button"
        title="隐藏收纳盒（不删除条目）"
        aria-label="隐藏收纳盒"
        @click="hideBox"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6 6l12 12" />
          <path d="M18 6L6 18" />
        </svg>
      </button>
    </header>

    <template v-if="!state?.collapsed">
      <div class="box-body">
        <section
          v-for="group in partitions"
          :key="group.id"
          class="partition"
          :class="{ 'is-drop': dropTarget?.partitionId === group.id }"
          @dragover="onPartitionDragOver($event, group.id)"
          @dragleave="onPartitionDragLeave($event, group.id)"
          @drop="onPartitionDrop($event, group.id)"
        >
          <div v-if="confirmDeleteId === group.id" class="partition-confirm">
            <span class="partition-confirm-text">
              删除分区「{{ group.title }}」？只移出条目，不删文件
            </span>
            <button
              class="mini-btn is-danger"
              type="button"
              @click="confirmDeletePartition(group.id)"
            >
              删除
            </button>
            <button class="mini-btn" type="button" @click="confirmDeleteId = null">取消</button>
          </div>
          <template v-else>
            <header class="partition-head">
              <input
                v-if="editingPartitionId === group.id"
                v-model="partitionDraft"
                class="title-input"
                type="text"
                maxlength="20"
                spellcheck="false"
                aria-label="重命名分区"
                @keydown.enter.prevent="commitPartitionTitle(group)"
                @keydown.esc.prevent="cancelPartitionTitle"
                @blur="commitPartitionTitle(group)"
              />
              <span
                v-else
                class="partition-title"
                title="双击重命名"
                @dblclick="startEditPartition(group)"
              >
                {{ group.title }}
              </span>
              <span class="partition-count">{{ group.items.length }}</span>
              <span class="partition-gap" />
              <button
                v-if="partitions.length > 1"
                class="partition-btn is-remove"
                type="button"
                title="删除分区（只移出条目，不删文件）"
                @click.stop="confirmDeleteId = group.id"
              >
                ×
              </button>
            </header>

            <div v-if="group.items.length === 0" class="partition-empty">
              拖文件到这里添加到「{{ group.title }}」
            </div>
            <div v-else class="box-grid">
              <div
                v-for="item in group.items"
                :key="item.id"
                class="box-item"
                :class="{
                  'is-missing': !item.exists,
                  'is-dragging': dragItem?.id === item.id,
                  'is-drop-before': isDropBefore(item, group.id),
                  'is-drop-after': isDropAfter(item, group.id)
                }"
                role="button"
                tabindex="0"
                draggable="true"
                :aria-label="`打开 ${item.name}`"
                :title="itemTitle(item)"
                @dragstart="onItemDragStart($event, item, group.id)"
                @dragend="onItemDragEnd"
                @dragover="onItemDragOver($event, item, group.id)"
                @drop="onPartitionDrop($event, group.id)"
                @dblclick="openItem(item)"
                @keydown.enter.prevent="openItem(item)"
                @contextmenu.prevent="openItemMenu($event, item, group.id)"
              >
                <span class="item-ico">
                  <img v-if="item.icon" :src="item.icon" alt="" draggable="false" />
                  <span v-else class="item-fallback">
                    {{ item.name.slice(0, 1).toUpperCase() }}
                  </span>
                </span>
                <span class="item-name">{{ item.name }}</span>
                <span v-if="itemHint(item)" class="item-hint" :title="itemHint(item)">
                  {{ itemHint(item) }}
                </span>
                <span class="item-actions">
                  <button
                    class="item-act"
                    type="button"
                    title="条目操作"
                    @click.stop="openItemMenu($event, item, group.id)"
                  >
                    ⋯
                  </button>
                  <button
                    class="item-act is-remove"
                    type="button"
                    title="移出盒子（只删记录，不碰文件）"
                    @click.stop="removeItem(item.id)"
                  >
                    ×
                  </button>
                </span>
              </div>
            </div>
          </template>
        </section>
      </div>

      <footer class="box-foot">
        <button class="foot-btn" type="button" @click="newPartition">＋ 新分区</button>
      </footer>
    </template>

    <p v-if="toast" class="box-toast" :class="`is-${toast.kind}`" role="status">
      {{ toast.text }}
    </p>

    <DesktopBoxMenu
      v-if="menu"
      :x="menu.x"
      :y="menu.y"
      :items="menu.items"
      @select="onMenuSelect"
      @close="menu = null"
    />

    <div v-if="renaming" class="rename-layer" @pointerdown.self="cancelRename">
      <div class="rename-card" role="dialog" aria-modal="true" aria-label="重命名条目">
        <p class="rename-title">重命名条目（只改盒内显示名）</p>
        <input
          ref="renameInput"
          v-model="renameDraft"
          class="rename-input"
          type="text"
          maxlength="60"
          spellcheck="false"
          aria-label="条目名称"
          @keydown.enter.prevent="commitRename"
          @keydown.esc.prevent="cancelRename"
        />
        <div class="rename-actions">
          <button class="mini-btn" type="button" @click="cancelRename">取消</button>
          <button class="mini-btn is-primary" type="button" @click="commitRename">保存</button>
        </div>
      </div>
    </div>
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
  border-bottom-color: transparent;
}

.box-title {
  -webkit-app-region: no-drag;
  flex: 0 1 auto;
  overflow: hidden;
  font-size: var(--fs-ctl);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: text;
}

.title-input {
  -webkit-app-region: no-drag;
  flex: 0 1 auto;
  width: 118px;
  height: 22px;
  padding: 0 4px;
  border-radius: var(--radius-ctl);
  font-size: var(--fs-ctl);
  font-weight: 600;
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
  flex: none;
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

.box-btn svg {
  width: 15px;
  height: 15px;
  display: block;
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
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  padding: 6px;
  overflow-y: auto;
}

.partition {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  transition:
    border-color 0.1s,
    background 0.1s;
}

.partition.is-drop {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.partition-head {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding-left: 4px;
}

.partition-title {
  flex: 0 1 auto;
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: text;
}

.partition-count {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.partition-gap {
  flex: 1;
}

.partition-btn {
  display: grid;
  flex: none;
  place-items: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border-radius: var(--radius-ctl);
  background: transparent;
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 1;
  transition:
    background 0.1s,
    color 0.1s;
}

.partition-btn:hover {
  background: var(--bg-hover);
  color: var(--ink);
}

.partition-btn.is-remove:hover {
  background: var(--danger);
  color: var(--on-accent);
}

.partition-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.partition-empty {
  display: grid;
  place-items: center;
  min-height: 44px;
  padding: 6px;
  border: 1px dashed var(--line-2);
  border-radius: var(--radius-card);
  background: var(--surface-faint);
  color: var(--dim);
  font-size: var(--fs-caption);
  text-align: center;
}

.partition-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 2px;
}

.partition-confirm-text {
  flex: 1 1 100%;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}

.mini-btn {
  height: 20px;
  padding: 0 6px;
  border: 1px solid var(--ctl-line);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
  color: var(--muted);
  font-size: var(--fs-caption);
  transition:
    background 0.1s,
    color 0.1s;
}

.mini-btn:hover {
  background: var(--bg-hover);
  color: var(--ink);
}

.mini-btn.is-danger {
  color: var(--danger);
}

.mini-btn.is-danger:hover {
  border-color: var(--danger);
  background: var(--danger-soft);
}

.mini-btn.is-primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}

.mini-btn.is-primary:hover {
  border-color: var(--accent-hover);
  background: var(--accent-hover);
  color: var(--on-accent);
}

.rename-layer {
  position: fixed;
  z-index: 60;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 12px;
  background: rgba(0, 0, 0, 0.35);
}

.rename-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  padding: 8px;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  background: var(--bg-2);
  box-shadow: var(--sh-2);
}

.rename-title {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}

.rename-input {
  width: 100%;
  height: 24px;
  padding: 0 6px;
  border-radius: var(--radius-ctl);
  font-size: var(--fs-meta);
}

.rename-actions {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
}

.mini-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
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

.box-item.is-dragging {
  opacity: 0.45;
}

.box-item.is-drop-before::before,
.box-item.is-drop-after::after {
  content: '';
  position: absolute;
  right: 3px;
  left: 3px;
  height: 2px;
  border-radius: 1px;
  background: var(--accent);
}

.box-item.is-drop-before::before {
  top: -1px;
}

.box-item.is-drop-after::after {
  bottom: -1px;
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

.item-hint {
  width: 100%;
  overflow: hidden;
  color: var(--dim);
  font-size: var(--fs-caption);
  line-height: 1.1;
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-actions {
  position: absolute;
  top: 0;
  right: 0;
  display: flex;
  gap: 1px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.1s;
}

.box-item:hover .item-actions,
.box-item:focus-within .item-actions {
  opacity: 1;
  pointer-events: auto;
}

.item-act {
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border-radius: var(--radius-ctl);
  background: var(--bg-active);
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: 1;
  transition:
    background 0.1s,
    color 0.1s;
}

.item-act:hover {
  background: var(--accent-soft);
  color: var(--accent);
}

.item-act.is-remove:hover {
  background: var(--danger);
  color: var(--on-accent);
}

.item-act:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
  opacity: 1;
}

.box-foot {
  flex: none;
  padding: 6px;
  border-top: 1px solid var(--line-1);
}

.foot-btn {
  width: 100%;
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

.box-toast {
  position: absolute;
  bottom: 40px;
  left: 50%;
  max-width: 90%;
  margin: 0;
  padding: 4px 10px;
  border: 1px solid var(--accent-line);
  border-radius: var(--radius-ctl);
  background: var(--accent-soft);
  color: var(--notice-ink);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
  overflow-wrap: anywhere;
  transform: translateX(-50%);
}

.box-toast.is-error {
  border-color: var(--danger);
  background: var(--danger-soft);
  color: var(--danger);
}
</style>
