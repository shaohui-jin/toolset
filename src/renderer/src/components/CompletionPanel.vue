<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'

/**
 * 补全候选面板。
 *
 * 与 SearchSelect 的区别：那个是「贴着触发器」的下拉，这个是**跟着光标浮动**的
 * 补全列表 —— 位置由父组件算好（textarea 不暴露光标坐标，要用镜像 div 算），
 * 这里只负责画。
 *
 * 为什么 Teleport 到 body：
 *   父组件传进来的坐标来自 `getBoundingClientRect()`，是**视口坐标**。
 *   但页面外层 `.content` 带 `backdrop-filter`（见 styles.css），它会让后代
 *   `position: fixed` 的包含块变成自己，而不是视口 —— 两套基准一错，面板就
 *   整体偏到 textarea 外面去了。挂到 body 下，包含块回到视口，坐标才对得上。
 *
 * 面板样式和 SearchSelect 保持一致：深色玻璃、青色描边、全局细滚动条。
 */

export interface CompletionItem {
  /** 插入到文本里的值。 */
  value: string
  /** 显示文字。 */
  label: string
  /** 右侧次要说明：类型、表/列/关键字。 */
  hint?: string
  kind?: 'table' | 'column' | 'keyword'
}

const props = defineProps<{
  items: CompletionItem[]
  activeIndex: number
  /** 屏幕坐标（fixed 定位，视口基准）。 */
  top: number
  left: number
}>()

const emit = defineEmits<{
  pick: [item: CompletionItem]
  hover: [index: number]
}>()

const panelRef = ref<HTMLElement | null>(null)
/** 面板真实高度。渲染后量，用于判断「下方放不下要往上翻」。 */
const panelHeight = ref(0)

const PANEL_WIDTH = 260
const PANEL_MAX_HEIGHT = 200
const GAP = 4

/**
 * 面板坐标。
 *
 * 两处防溢出：
 *   - 右侧：超出窗口就往左挪
 *   - 底部：放不下就翻到光标上方（父组件给的是光标行的下沿）
 */
const position = computed(() => {
  if (typeof window === 'undefined') {
    return { top: `${props.top}px`, left: `${props.left}px` }
  }
  const maxLeft = Math.max(8, window.innerWidth - PANEL_WIDTH - 12)
  const left = Math.min(Math.max(8, props.left), maxLeft)

  const height = panelHeight.value || PANEL_MAX_HEIGHT
  const overflows = props.top + height > window.innerHeight - 8
  // 翻上去时把面板底边贴到 top，再留一点间隙
  const top = overflows ? Math.max(8, props.top - height - GAP * 2) : props.top

  return { top: `${top}px`, left: `${left}px` }
})

/** 量一次真实高度，让 position 里的「往上翻」判断准确。 */
function measure(): void {
  const panel = panelRef.value
  if (!panel) return
  const height = panel.offsetHeight
  if (height > 0 && height !== panelHeight.value) panelHeight.value = height
}

onMounted(() => {
  void nextTick(measure)
})

// 候选变了高度也会变（12 项和 2 项差很多），重新量
watch(
  () => props.items,
  () => {
    void nextTick(measure)
  }
)

/** 高亮项滚动到可视区。 */
watch(
  () => props.activeIndex,
  () => {
    void nextTick(() => {
      const panel = panelRef.value
      if (!panel) return
      const active = panel.querySelector('.cp-item.on')
      if (!(active instanceof HTMLElement)) return
      const top = active.offsetTop
      const bottom = top + active.offsetHeight
      if (top < panel.scrollTop) panel.scrollTop = top
      else if (bottom > panel.scrollTop + panel.clientHeight) {
        panel.scrollTop = bottom - panel.clientHeight
      }
    })
  }
)

/** 类型标记的颜色。 */
function kindClass(kind: CompletionItem['kind']): string {
  return kind ? `k-${kind}` : ''
}

/*
 * 面板已经 Teleport 出去，不再是 SqlEditor 根元素的 DOM 子树。
 * 父组件判断「点外面」时要能查到它，所以把元素引用暴露出去。
 */
defineExpose({ panelRef })
</script>

<template>
  <Teleport to="body">
    <div ref="panelRef" class="cp" :style="position">
      <button
        v-for="(item, index) in items"
        :key="`${item.kind}-${item.value}`"
        class="cp-item"
        type="button"
        :class="{ on: index === activeIndex }"
        @click="emit('pick', item)"
        @mouseenter="emit('hover', index)"
      >
        <span class="cp-label">{{ item.label }}</span>
        <span v-if="item.hint" class="cp-hint" :class="kindClass(item.kind)">{{ item.hint }}</span>
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.cp {
  position: fixed;
  z-index: 60;
  width: 260px;
  max-height: 200px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid rgba(34, 211, 238, 0.26);
  border-radius: var(--radius-ctl);
  background: rgba(14, 18, 26, 0.98);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(18px);
}

.cp-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 6px;
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: var(--lh-tight);
  text-align: left;
  white-space: nowrap;
}

.cp-item.on {
  background: rgba(255, 255, 255, 0.06);
  color: var(--ink);
}

.cp-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cp-hint {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}

/* 表名用青色、列名用紫、关键字用灰 —— 一眼分得出候选来源 */
.cp-hint.k-table {
  color: var(--accent);
}

.cp-hint.k-column {
  color: #c4b5fd;
}

.cp-hint.k-keyword {
  color: var(--dim);
}
</style>
