<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { BoxMenuItem } from './menu-types'

/**
 * 桌面收纳盒的弹出自绘菜单（全仓没有现成右键菜单组件）。
 *
 * 固定定位在点击位置；渲染后按窗口可视区 clamp 位置，超高时内部滚动（全局滚动条样式）；
 * 点外部 / Esc / 窗口失焦都会关闭。样式全部走 styles.css 的全局 token。
 */

const props = defineProps<{
  x: number
  y: number
  items: BoxMenuItem[]
}>()

const emit = defineEmits<{
  (event: 'select', id: string): void
  (event: 'close'): void
}>()

const rootEl = ref<HTMLElement | null>(null)
const left = ref(props.x)
const top = ref(props.y)

function place(): void {
  const el = rootEl.value
  if (!el) return
  const margin = 4
  const width = el.offsetWidth
  const height = el.offsetHeight
  left.value = Math.min(
    Math.max(margin, props.x),
    Math.max(margin, window.innerWidth - width - margin)
  )
  top.value = Math.min(
    Math.max(margin, props.y),
    Math.max(margin, window.innerHeight - height - margin)
  )
}

function onPointerDown(event: PointerEvent): void {
  const el = rootEl.value
  if (el && event.target instanceof Node && el.contains(event.target)) return
  emit('close')
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}

function onBlur(): void {
  emit('close')
}

function choose(item: BoxMenuItem): void {
  if (item.disabled) return
  emit('select', item.id)
}

watch(
  () => [props.x, props.y, props.items] as const,
  () => {
    left.value = props.x
    top.value = props.y
    void nextTick(place)
  }
)

onMounted(() => {
  void nextTick(place)
  document.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('blur', onBlur)
})

onUnmounted(() => {
  document.removeEventListener('pointerdown', onPointerDown, true)
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('blur', onBlur)
})
</script>

<template>
  <div
    ref="rootEl"
    class="box-menu"
    role="menu"
    :style="{ left: `${left}px`, top: `${top}px` }"
    @pointerdown.stop
  >
    <template v-for="item in items" :key="item.id || 'divider'">
      <div v-if="item.divider" class="box-menu-sep" role="separator" />
      <button
        v-else
        class="box-menu-item"
        :class="{ 'is-danger': item.danger }"
        type="button"
        role="menuitem"
        :disabled="item.disabled"
        @click="choose(item)"
      >
        {{ item.label }}
      </button>
    </template>
  </div>
</template>

<style scoped>
.box-menu {
  position: fixed;
  z-index: 50;
  min-width: 140px;
  max-width: 240px;
  max-height: calc(100vh - 8px);
  padding: 4px;
  overflow-y: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  background: var(--bg-2);
  box-shadow: var(--sh-2);
  color: var(--ink);
  font-size: var(--fs-meta);
}

.box-menu-item {
  display: block;
  width: 100%;
  padding: 4px 8px;
  border-radius: var(--radius-ctl);
  background: transparent;
  color: var(--ink);
  font-size: var(--fs-meta);
  line-height: 18px;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background 0.1s;
}

.box-menu-item:hover:not(:disabled) {
  background: var(--bg-hover);
}

.box-menu-item:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.box-menu-item.is-danger {
  color: var(--danger);
}

.box-menu-sep {
  height: 1px;
  margin: 4px 2px;
  background: var(--line-1);
}
</style>
