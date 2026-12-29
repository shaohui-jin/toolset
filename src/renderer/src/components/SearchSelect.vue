<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'

/**
 * 可搜索下拉。
 *
 * 为什么不用原生 `<select>`：
 *
 *   1. **下拉面板是系统绘制的**，`::-webkit-scrollbar` 管不到它 ——
 *      全局那条 8px 细滚动条规则对原生下拉无效，展开后是系统那条粗的。
 *   2. Windows 原生下拉是白底 + 系统箭头，和深色玻璃主题完全不搭。
 *   3. 选项多了不能搜索，只能滚。
 *
 * 这个组件把三件事一起解决：深色面板、走全局滚动条 token、输入即过滤。
 *
 * 面板为什么 Teleport 到 body：
 *   调用方常有 `overflow: hidden` 的祖先（为了圆角裁切），absolute 面板会被裁掉，
 *   表现为「下拉撑起容器高度」或「只露出一截」。`backdrop-filter` / `transform`
 *   的祖先还会把 `position: fixed` 的包含块改掉。挂到 body 下用 fixed + 视口坐标，
 *   这两个问题一起没了。
 *
 * 交互约定：
 *   - 点触发器展开；再点箭头或点面板外收起
 *   - 展开后焦点在触发器上的输入框里，直接打字即过滤（中文输入法正常）
 *   - ↑↓ 移动高亮，Enter 选中，Esc 收起
 *   - 选中项与当前值相同时不高亮（避免误以为没切换）
 */

export interface SelectOption {
  /** 值，必须唯一。 */
  value: string
  /** 显示文字。 */
  label: string
  /** 右侧次要说明，例如类型、数量。 */
  hint?: string
}

const props = withDefaults(
  defineProps<{
    modelValue: string
    options: SelectOption[]
    /** 未选中时的占位文字。 */
    placeholder?: string
    /** 面板最小宽度。选项文字长时会被撑开。 */
    minWidth?: number
    disabled?: boolean
    /** 搜索框占位文字（没选中任何项时显示）。 */
    searchPlaceholder?: string
    /** 是否可输入过滤。选项很少时（如操作符）关掉更清爽。 */
    searchable?: boolean
  }>(),
  {
    placeholder: '请选择',
    minWidth: 160,
    disabled: false,
    searchPlaceholder: '输入以过滤',
    searchable: true
  }
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const open = ref(false)
const keyword = ref('')
/** 键盘高亮的下标。 */
const activeIndex = ref(0)
const rootRef = ref<HTMLElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)

/** 打开且可搜索时，才在触发器上盖输入框。 */
const showInput = computed(() => open.value && props.searchable)

/**
 * 是否让触发器文字让位。
 *
 * 只在**真的输入了关键词**时隐藏 —— 刚展开时关键词是空的，此时输入框透明，
 * 底下触发器里的选中值应当照常显示（不然一打开选中值就变灰，像值丢了）。
 */
const veilTrigger = computed(() => showInput.value && keyword.value.length > 0)

/** 当前选中项，用于触发器上显示文字。 */
const selected = computed(
  () => props.options.find((item) => item.value === props.modelValue) ?? null
)

/**
 * 过滤后的选项。
 *
 * 匹配 label 与 hint（后者常放表名/schema，用户可能按那个搜）。
 * 大小写不敏感。
 */
const filtered = computed(() => {
  const key = keyword.value.trim().toLowerCase()
  if (!key) return props.options
  return props.options.filter(
    (item) =>
      item.label.toLowerCase().includes(key) || (item.hint ?? '').toLowerCase().includes(key)
  )
})

/* ---------- 面板定位（fixed，相对视口） ---------- */

const dropStyle = ref({ top: '0px', left: '0px', minWidth: '0px' })

/**
 * 按触发器位置算面板坐标。
 *
 * 面板高度要等渲染后才知道，所以「下面放不下就往上翻」的判断放在这里：
 * 先按下方算，量到实际高度后发现会超出视口底，就改成贴着触发器上沿。
 */
function updatePosition(): void {
  const trigger = rootRef.value
  if (!trigger || typeof window === 'undefined') return

  const rect = trigger.getBoundingClientRect()
  const width = Math.max(rect.width, props.minWidth)
  const maxLeft = Math.max(8, window.innerWidth - width - 8)
  const left = Math.min(Math.max(8, rect.left), maxLeft)

  const panelHeight = panelRef.value?.offsetHeight ?? 0
  const below = rect.bottom + 4
  const overflows = panelHeight > 0 && below + panelHeight > window.innerHeight - 8
  const above = rect.top - panelHeight - 4

  dropStyle.value = {
    top: `${overflows && above > 8 ? above : below}px`,
    left: `${left}px`,
    minWidth: `${width}px`
  }
}

/** 视口尺寸变了、页面滚了，面板都要跟着触发器走。 */
function onViewportChange(): void {
  if (open.value) updatePosition()
}

function toggle(): void {
  if (props.disabled) return
  if (open.value) {
    close()
    return
  }
  open.value = true
  keyword.value = ''
  // 展开时把高亮落到当前选中项上，键盘操作接得上
  const index = filtered.value.findIndex((item) => item.value === props.modelValue)
  activeIndex.value = index >= 0 ? index : 0

  void nextTick(() => {
    updatePosition()
    /*
     * 可搜索时把焦点交给输入框（真实 input 才能拿到输入法的 composition 事件，
     * 纯 keydown 接管会吞掉中文）。不可搜索时聚焦面板本身，让键盘事件接得上。
     */
    if (showInput.value) inputRef.value?.focus()
    else panelRef.value?.focus()
    // 面板渲染出来才量得到高度，再算一次「往上翻」
    updatePosition()
  })
}

function close(): void {
  open.value = false
  keyword.value = ''
}

function pick(option: SelectOption): void {
  emit('update:modelValue', option.value)
  close()
}

/**
 * 键盘：上下移动、回车选中、Esc 收起。
 *
 * 可搜索时文本由输入框原生处理（v-model 接管 keyword），这里**不再拦截可打印字符** ——
 * 拦了就轮不到输入法。只处理导航键。
 *
 * 事件只挂两处：根元素（输入框在里面）与面板（已 Teleport 出去，不在根元素里）。
 * 两者互不包含，所以不会一次按键触发两次。
 */
function onKeydown(event: KeyboardEvent): void {
  // 输入法组合中，方向键和回车属于输入法，不能抢
  if (event.isComposing) return

  if (event.key === 'Escape') {
    if (!open.value) return
    event.preventDefault()
    close()
    return
  }

  /*
   * 面板没展开时，只接管「向下」把面板打开。
   * Enter 交给原生 —— 触发器是 button，原生就会触发 click 展开。
   */
  if (!open.value) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      toggle()
    }
    return
  }

  if (event.key === 'ArrowDown') {
    event.preventDefault()
    // 已经在最后一项就不再动，避免反复触发 scrollActiveIntoView
    if (activeIndex.value < filtered.value.length - 1) {
      activeIndex.value += 1
      scrollActiveIntoView()
    }
    return
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault()
    if (activeIndex.value > 0) {
      activeIndex.value -= 1
      scrollActiveIntoView()
    }
    return
  }

  if (event.key === 'Enter') {
    event.preventDefault()
    const option = filtered.value[activeIndex.value]
    if (option) pick(option)
  }
}

/** 键盘移动时让高亮项保持在可视区。 */
function scrollActiveIntoView(): void {
  void nextTick(() => {
    const panel = panelRef.value
    const active = panel?.querySelector('.ss-option.on')
    if (panel && active instanceof HTMLElement) {
      const top = active.offsetTop
      const bottom = top + active.offsetHeight
      if (top < panel.scrollTop) panel.scrollTop = top
      else if (bottom > panel.scrollTop + panel.clientHeight) {
        panel.scrollTop = bottom - panel.clientHeight
      }
    }
  })
}

/** 关键词变化时把高亮拉回第一项，避免指向不存在的下标。 */
watch(keyword, () => {
  activeIndex.value = 0
  void nextTick(updatePosition)
})

/** 点面板外收起。面板已 Teleport 到 body，要单独判它自己的子树。 */
function onDocumentPointerDown(event: PointerEvent): void {
  if (!open.value) return
  const target = event.target as Node | null
  if (!target) return
  if (rootRef.value?.contains(target)) return
  if (panelRef.value?.contains(target)) return
  close()
}

if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  // capture 阶段监听，才能收到内部滚动容器的滚动
  window.addEventListener('scroll', onViewportChange, true)
  window.addEventListener('resize', onViewportChange)
}

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('pointerdown', onDocumentPointerDown)
    window.removeEventListener('scroll', onViewportChange, true)
    window.removeEventListener('resize', onViewportChange)
  }
})
</script>

<template>
  <div
    ref="rootRef"
    class="ss"
    :class="{ open, disabled }"
    :style="{ '--ss-min': `${minWidth}px` }"
    @keydown="onKeydown"
  >
    <button
      class="ss-trigger"
      type="button"
      :disabled="disabled"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="toggle"
    >
      <span class="ss-value" :class="{ placeholder: !selected, veil: veilTrigger }">
        {{ selected?.label ?? placeholder }}
      </span>
      <span v-if="selected?.hint" class="ss-hint" :class="{ veil: veilTrigger }">
        {{ selected.hint }}
      </span>
      <svg class="ss-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>

    <!--
      打开时盖在触发器文字上，直接打字过滤。
      用真实 input 而不是 keydown 拼字符串：中文输入法要有 composition 事件，
      纯键盘事件拿不到，表名/连接名都是中文，那条路会失效。
    -->
    <input
      v-if="showInput"
      ref="inputRef"
      v-model="keyword"
      class="ss-input"
      type="text"
      autocomplete="off"
      spellcheck="false"
      :placeholder="selected ? '' : searchPlaceholder"
    />

    <Teleport to="body">
      <div
        v-if="open"
        ref="panelRef"
        class="ss-drop"
        :style="dropStyle"
        role="listbox"
        tabindex="-1"
        @keydown="onKeydown"
      >
        <p v-if="filtered.length === 0" class="ss-empty">没有匹配项</p>
        <button
          v-for="(option, index) in filtered"
          :key="option.value"
          class="ss-option"
          type="button"
          role="option"
          :class="{ on: index === activeIndex, picked: option.value === modelValue }"
          :aria-selected="option.value === modelValue"
          @click="pick(option)"
          @mouseenter="activeIndex = index"
        >
          <span class="ss-option-label">{{ option.label }}</span>
          <span v-if="option.hint" class="ss-option-hint">{{ option.hint }}</span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.ss {
  position: relative;
  min-width: var(--ss-min);
}

/* 触发器：和全局控件基线同高同圆角 */
.ss-trigger {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: var(--ctl-h);
  padding: 0 var(--ctl-pad-x);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-ctl);
  background: var(--ctl-bg);
  color: var(--ink);
  font-size: var(--fs-ctl);
  line-height: var(--lh-tight);
  text-align: left;
  transition:
    border-color 0.15s,
    box-shadow 0.15s,
    background 0.15s;
}

.ss-trigger:hover:not(:disabled) {
  border-color: rgba(0, 0, 0, 0.15);
}

.ss.open .ss-trigger {
  border-color: var(--ctl-focus-line);
  background: var(--ctl-bg-focus);
  box-shadow: var(--ctl-focus-ring);
}

.ss.disabled .ss-trigger {
  opacity: 0.5;
  cursor: not-allowed;
}

.ss-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ss-value.placeholder {
  color: var(--faint);
}

/* 输入框盖上来时，触发器里的文字让位（否则会和关键词重影） */
.veil {
  visibility: hidden;
}

.ss-hint {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 5px;
  border: 1px solid var(--line-1);
  border-radius: 3px;
  background: var(--bg-1);
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: 1;
}

.ss-arrow {
  flex: none;
  width: 14px;
  height: 14px;
  color: var(--faint);
  transition: transform 0.15s;
}

.ss.open .ss-arrow {
  transform: rotate(180deg);
  color: var(--accent);
}

/*
 * 覆盖在触发器文字区的输入框。
 * right 让出箭头那一段，点箭头仍然是 toggle（能收起）。
 */
.ss-input {
  position: absolute;
  top: 1px;
  right: 28px;
  bottom: 1px;
  left: 1px;
  padding: 0 calc(var(--ctl-pad-x) - 1px);
  border: none;
  border-radius: var(--radius-ctl);
  background: transparent;
  color: var(--ink);
  font-family: inherit;
  font-size: var(--fs-ctl);
  line-height: var(--lh-tight);
  outline: none;
}

.ss-input::placeholder {
  color: var(--faint);
}

/* ---------- 面板（Teleport 到 body，fixed 定位） ---------- */
.ss-drop {
  position: fixed;
  z-index: 60;
  /* 宽度由 dropStyle 内联给（触发器宽度 / minWidth 取大者）。
     这里不能写 min-width: 100% —— 已 Teleport 到 body，100% 会按 body 算。 */
  max-height: calc((var(--ctl-h) + 8px) * 8 + 12px);
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--line-2);
  border-radius: 6px;
  background: var(--bg-2);
  box-shadow:
    0 8px 24px rgba(0, 0, 0, 0.14),
    0 0 0 1px rgba(0, 0, 0, 0.03);
  /* 面板自己接收键盘（不可搜索时），不要画默认焦点框 */
  outline: none;
}

.ss-empty {
  margin: 0;
  padding: 10px 8px;
  color: var(--dim);
  font-size: var(--fs-meta);
  text-align: center;
}

.ss-option {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 8px;
  border-radius: 4px;
  color: var(--ink);
  font-size: var(--fs-ctl);
  line-height: var(--lh-tight);
  text-align: left;
  white-space: nowrap;
}

.ss-option.on {
  background: var(--bg-hover);
  color: var(--ink);
}

.ss-option.picked {
  color: var(--accent);
  font-weight: 600;
}

.ss-option.picked::before {
  content: '';
  flex: none;
  width: 3px;
  height: 12px;
  border-radius: 2px;
  background: var(--accent);
}

.ss-option-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ss-option-hint {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}
</style>
