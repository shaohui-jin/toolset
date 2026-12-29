<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { defaultShortcuts, matchesShortcut } from '../../../shared/shortcuts'
import { SettingsKey } from '../settings-context'
import CompletionPanel, { type CompletionItem } from './CompletionPanel.vue'

/**
 * SQL 编辑器：语法高亮 + 智能补全。
 *
 * 为什么不用 CodeMirror / Monaco：
 * 这个项目一直保持零运行时依赖，而这里需要的只是「关键字变色 + 补全」，
 * 引一个 400KB 的编辑器来做这两件事不划算。
 *
 * 高亮的实现是**两层叠放**：
 *   ┌──────────────────────────┐
 *   │ <pre>   彩色文字          │  底层，不可交互
 *   │ <textarea> 透明文字 + 光标 │  上层，接收输入
 *   └──────────────────────────┘
 * textarea 的文字设成 transparent、只留 caret，用户看到的是下面那层的彩色文字。
 * 两层必须用**完全相同**的字体、字号、行高、内边距，否则字会错位 —— 这是这种
 * 方案唯一的坑，所有尺寸都从同一组变量取，不各写各的。
 */

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    /** 补全数据源：当前库的表。 */
    tables?: { name: string; label: string }[]
    /** 补全数据源：当前表的列。 */
    columns?: { name: string; type: string }[]
    /** 文档库时补全不给 SQL 关键字。 */
    document?: boolean
  }>(),
  {
    placeholder: '',
    tables: () => [],
    columns: () => [],
    document: false
  }
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  /** 快捷键命中时执行（默认 Ctrl+Enter）。 */
  run: []
}>()

const settingsCtx = inject(SettingsKey, null)
const shortcuts = computed(() => settingsCtx?.settings.value.shortcuts ?? defaultShortcuts())

const textareaRef = ref<HTMLTextAreaElement | null>(null)
const highlightRef = ref<HTMLElement | null>(null)
/** 组件根元素，用来判断「点外面」。 */
const rootRef = ref<HTMLElement | null>(null)

/* ---------- 高亮 ---------- */

const KEYWORDS = [
  'SELECT',
  'FROM',
  'WHERE',
  'ORDER',
  'BY',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'OUTER',
  'ON',
  'AS',
  'AND',
  'OR',
  'NOT',
  'NULL',
  'IS',
  'IN',
  'LIKE',
  'BETWEEN',
  'EXISTS',
  'UNION',
  'ALL',
  'DISTINCT',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'ALTER',
  'DROP',
  'TABLE',
  'VIEW',
  'INDEX',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'ASC',
  'DESC',
  'TRUE',
  'FALSE'
]

/** 关键字集合，判断大小写不敏感。 */
const KEYWORD_SET = new Set(KEYWORDS)

/** 把文本转成 HTML 片段。用转义后的纯文本拼接，不插用户 HTML。 */
function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 生成高亮 HTML。
 *
 * 顺序很关键：**先把字符串与注释挖成占位符**，再对剩余部分套关键字正则。
 * 反过来的话，`'select'` 里的 select 会被当成关键字染色 —— 这是这类
 * 简易高亮最常见的 bug。
 *
 * 占位符用 `\uE000` 起头的私用区字符：正常 SQL 里不会出现，
 * 也不会被关键字正则匹配到。
 */
const highlighted = computed(() => {
  const text = props.modelValue
  if (!text) return ''

  const slots: string[] = []
  const hold = (html: string): string => {
    slots.push(html)
    /*
     * 占位符用「私用区字符 + 字母」而不是数字。
     *
     * 用数字会出问题：`\uE0000\uE001` 里的 `0` 在 token 切分时被识别成数字，
     * 包成 <span class="hl-num">0</span>，占位符就被劈开、替换不回来了 ——
     * 表现为「字符串和注释完全不高亮」。字母不会被 \d 匹配，避开这个坑。
     */
    const key = `Z${slots.length - 1}Z`
    return `\uE000${key}\uE001`
  }

  let work = text

  // 1. 字符串（单引号，支持 '' 转义）
  work = work.replace(/'(?:[^']|'')*'/g, (match) =>
    hold(`<span class="hl-str">${escapeHtml(match)}</span>`)
  )
  // 2. 双引号标识符
  work = work.replace(/"(?:[^"]|"")*"/g, (match) =>
    hold(`<span class="hl-quoted">${escapeHtml(match)}</span>`)
  )
  // 3. 块注释
  work = work.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    hold(`<span class="hl-comment">${escapeHtml(match)}</span>`)
  )
  // 4. 行注释（到行尾）
  work = work.replace(/--[^\n]*/g, (match) =>
    hold(`<span class="hl-comment">${escapeHtml(match)}</span>`)
  )

  // 剩下的部分按 token 切：单词 / 数字 / 其它
  let out = ''
  const tokenPattern = /([A-Za-z_][A-Za-z0-9_$]*)|(\d+(?:\.\d+)?)|([^\w]+)/g
  let match: RegExpExecArray | null
  while ((match = tokenPattern.exec(work)) !== null) {
    const [piece, word, num] = match
    if (word) {
      const upper = word.toUpperCase()
      if (KEYWORD_SET.has(upper)) {
        out += `<span class="hl-kw">${escapeHtml(piece)}</span>`
      } else if (props.columns.some((col) => col.name === word)) {
        // 列名用略亮的颜色区分，方便扫读
        out += `<span class="hl-col">${escapeHtml(piece)}</span>`
      } else {
        out += escapeHtml(piece)
      }
    } else if (num) {
      out += `<span class="hl-num">${escapeHtml(piece)}</span>`
    } else {
      out += escapeHtml(piece)
    }
  }

  // 把占位符换回真正的 HTML
  out = out.replace(/\uE000Z(\d+)Z\uE001/g, (_, index: string) => slots[Number(index)] ?? '')

  // 末尾补一个换行，否则最后一行是空行时 pre 不会撑出高度，滚动会错位
  return `${out}\n`
})

/* ---------- 滚动同步 ---------- */

function syncScroll(): void {
  const area = textareaRef.value
  const layer = highlightRef.value
  if (!area || !layer) return
  layer.scrollTop = area.scrollTop
  layer.scrollLeft = area.scrollLeft
}

/* ---------- 补全 ---------- */

const panelOpen = ref(false)
const candidates = ref<CompletionItem[]>([])
const activeIndex = ref(0)
/** 补全面板的屏幕坐标。 */
const panelPos = ref({ top: 0, left: 0 })
/** 当前正在替换的词的范围（相对文本的下标）。 */
const replaceRange = ref({ start: 0, end: 0 })

/** 隐藏的测量 div，用来算光标坐标（textarea 不暴露光标位置）。 */
const mirrorRef = ref<HTMLElement | null>(null)

/**
 * 补全面板的组件实例。
 *
 * 面板已经 Teleport 到 body，不在 `.se` 的 DOM 子树里，判断「点外面」时
 * 要单独问它要面板元素，所以这里持有实例引用。
 */
const panelCompRef = ref<InstanceType<typeof CompletionPanel> | null>(null)

/** 取面板的真实 DOM 元素（用于判断点击是否落在面板内）。 */
function panelElement(): HTMLElement | null {
  return panelCompRef.value?.panelRef ?? null
}

let debounceTimer: number | null = null

/** 取光标前最后一个「词」以及它前面的上下文。 */
function contextAt(text: string, caret: number): { word: string; prefix: string } {
  // 从光标往前找连续标识符字符
  let start = caret
  while (start > 0 && /[A-Za-z0-9_$.]/.test(text[start - 1]!)) start -= 1
  const word = text.slice(start, caret)
  // 再往前取一个字符判断是不是 `表名.`
  const before = text.slice(0, start)
  const dotMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\.$/)
  const prefix = dotMatch ? dotMatch[1]! : ''
  return { word, prefix }
}

/**
 * 算光标在 textarea 里的像素坐标（相对 textarea 内容区的左上角）。
 *
 * textarea 没有 `getCaretRect()`，标准做法是：用一个样式完全一致的隐藏 div，
 * 把光标前的文本塞进去、末尾放一个 span，读 span 的 offsetTop/offsetLeft。
 *
 * 四个必须做对的点：
 *   1. **不要写 `mirror.style.font = style.font`** —— getComputedStyle 的 font
 *      简写在部分情况下返回空串，会把后面设的 fontFamily/fontSize 一起清掉，
 *      字号退回默认值，算出的坐标全错。逐项设。
 *   2. mirror 必须与 textarea 同原点（top: 0 / left: 0，见样式），
 *      否则 offsetTop 是相对最近定位祖先的，会和 textarea 的 padding 差一截。
 *   3. 宽度要减掉左右 padding，否则换行位置和 textarea 不一致。
 *   4. mirror 自己也设了 padding，所以 `marker.offsetTop` **已经含了 padding**，
 *      不要再加一次 padTop —— 加了就是固定多偏一个 padding（本项目 9px）。
 */
function caretPosition(area: HTMLTextAreaElement): { top: number; left: number } {
  const mirror = mirrorRef.value
  if (!mirror) return { top: 0, left: 0 }

  const style = window.getComputedStyle(area)
  const borderX =
    (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)

  // 逐项设置，不用 font 简写（见上面第 1 点）
  mirror.style.fontFamily = style.fontFamily
  mirror.style.fontSize = style.fontSize
  mirror.style.fontWeight = style.fontWeight
  mirror.style.lineHeight = style.lineHeight
  mirror.style.letterSpacing = style.letterSpacing
  mirror.style.padding = style.padding
  mirror.style.border = `${style.borderTopWidth} solid transparent`
  mirror.style.boxSizing = style.boxSizing
  /*
   * 宽度要等于 textarea 的「border box」宽。
   *
   * 全局是 `box-sizing: border-box`，mirror 也继承了它，所以设的 width
   * 是含 padding 与边框的总宽。textarea 的 clientWidth 是「内容 + padding」
   * （不含边框、不含滚动条），补上两侧边框正好对齐。
   * 少算的话 mirror 内容更窄，长行会提前换行，算出的坐标就跑到别的行去了。
   */
  mirror.style.width = `${area.clientWidth + borderX}px`
  mirror.style.whiteSpace = 'pre-wrap'
  mirror.style.wordBreak = 'break-word'
  mirror.style.overflowWrap = 'break-word'

  const caret = area.selectionStart
  mirror.textContent = area.value.slice(0, caret)
  const marker = document.createElement('span')
  marker.textContent = '\u200b'
  mirror.appendChild(marker)

  /*
   * offsetTop/offsetLeft 相对 mirror 的 padding box（mirror 与 textarea 同原点），
   * 已经含 padding，减去滚动量就是 textarea 里看到的位置。
   */
  const top = marker.offsetTop - area.scrollTop
  const left = marker.offsetLeft - area.scrollLeft
  mirror.textContent = ''
  return { top, left }
}

/** 收集候选。 */
function collect(word: string, prefix: string): CompletionItem[] {
  const lower = word.toLowerCase()
  if (!lower) return []

  // `别名.` 之后只提示列名
  if (prefix) {
    return props.columns
      .filter((col) => col.name.toLowerCase().startsWith(lower))
      .map((col) => ({ value: col.name, label: col.name, hint: col.type, kind: 'column' as const }))
  }

  const items: CompletionItem[] = []

  // 表名
  for (const table of props.tables) {
    if (table.label.toLowerCase().startsWith(lower)) {
      items.push({ value: table.label, label: table.label, hint: '表', kind: 'table' })
    }
  }
  // 列名
  for (const col of props.columns) {
    if (col.name.toLowerCase().startsWith(lower)) {
      items.push({ value: col.name, label: col.name, hint: col.type, kind: 'column' })
    }
  }
  // 关键字（文档库不提示 SQL 关键字）
  if (!props.document && lower.length >= 2) {
    for (const kw of KEYWORDS) {
      if (kw.toLowerCase().startsWith(lower)) {
        items.push({ value: kw, label: kw, hint: '关键字', kind: 'keyword' })
      }
    }
  }

  // 前缀完全相同的排前面（`us` 时 users 优于 user_log）
  items.sort((a, b) => {
    const aExact = a.value.toLowerCase() === lower ? 0 : 1
    const bExact = b.value.toLowerCase() === lower ? 0 : 1
    if (aExact !== bExact) return aExact - bExact
    return a.value.length - b.value.length
  })

  return items.slice(0, 12)
}

/**
 * 把面板坐标算到「光标那一行的下沿」。
 *
 * `top` 取的是行高而不是硬编码的 20px —— 行高变了（字号/主题）面板就会
 * 和光标错开。`caretPosition` 返回的是行顶，加一个行高就落到下一行。
 */
function reposition(): void {
  const area = textareaRef.value
  if (!area) return
  const pos = caretPosition(area)
  const rect = area.getBoundingClientRect()
  const lineHeight = parseFloat(window.getComputedStyle(area).lineHeight) || 20
  panelPos.value = {
    top: rect.top + pos.top + lineHeight,
    left: rect.left + pos.left
  }
}

/** 根据当前输入刷新补全。 */
function refreshCompletion(force = false): void {
  const area = textareaRef.value
  if (!area) return

  const caret = area.selectionStart
  const text = area.value
  const { word, prefix } = contextAt(text, caret)

  // 太短不弹（除非手动触发）
  if (!force && word.length < 1) {
    closePanel()
    return
  }
  // 在字符串里不弹 —— 那里补全没意义
  if (!force && insideString(text, caret)) {
    closePanel()
    return
  }

  const items = collect(word, prefix)
  if (items.length === 0) {
    closePanel()
    return
  }

  candidates.value = items
  activeIndex.value = 0
  replaceRange.value = { start: caret - word.length, end: caret }

  reposition()
  panelOpen.value = true
}

/** 光标是否在字符串字面量里（简单判断：数一下前面有几个未闭合的单引号）。 */
function insideString(text: string, caret: number): boolean {
  let count = 0
  for (let i = 0; i < caret; i++) {
    if (text[i] === "'") {
      // 连续两个单引号是转义，跳过
      if (text[i + 1] === "'") {
        i += 1
        continue
      }
      count += 1
    }
  }
  return count % 2 === 1
}

function closePanel(): void {
  panelOpen.value = false
  candidates.value = []
  activeIndex.value = 0
}

/** 选中某一项，替换掉正在输入的词。 */
function applyCompletion(item: CompletionItem): void {
  const area = textareaRef.value
  if (!area) return
  const { start, end } = replaceRange.value
  const text = area.value
  const next = `${text.slice(0, start)}${item.value}${text.slice(end)}`
  emit('update:modelValue', next)
  closePanel()

  // 光标落到插入词之后
  void nextTick(() => {
    const caret = start + item.value.length
    area.setSelectionRange(caret, caret)
    area.focus()
  })
}

/* ---------- 输入与键盘 ---------- */

function onInput(event: Event): void {
  const area = event.target as HTMLTextAreaElement
  emit('update:modelValue', area.value)

  if (debounceTimer !== null) window.clearTimeout(debounceTimer)
  debounceTimer = window.setTimeout(() => refreshCompletion(), 150)
}

function onKeydown(event: KeyboardEvent): void {
  // 执行（默认 Ctrl+Enter），任何时候都生效
  if (matchesShortcut(event, shortcuts.value.sqlExecute)) {
    event.preventDefault()
    closePanel()
    emit('run')
    return
  }

  // 手动唤出补全（默认 Ctrl+Space）
  if (matchesShortcut(event, shortcuts.value.sqlComplete)) {
    event.preventDefault()
    refreshCompletion(true)
    return
  }

  if (!panelOpen.value) return

  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = Math.min(activeIndex.value + 1, candidates.value.length - 1)
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = Math.max(activeIndex.value - 1, 0)
    return
  }
  if (event.key === 'Enter' || event.key === 'Tab') {
    const item = candidates.value[activeIndex.value]
    if (item) {
      event.preventDefault()
      applyCompletion(item)
    }
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    closePanel()
  }
}

/**
 * 点外面关掉补全。
 *
 * 要判**两处**：组件根元素 + 补全面板。
 *
 * 补全面板已经 Teleport 到 body，不再是 `.se` 的 DOM 子树 —— 只判
 * `rootRef.contains` 的话，点补全项会被当成「点外面」，mousedown 先把面板关了，
 * click 永远轮不到执行，表现为「鼠标点补全没反应，只能回车」。
 */
function onDocumentPointerDown(event: MouseEvent): void {
  if (!panelOpen.value) return
  const target = event.target as Node | null
  if (!target) return
  if (rootRef.value?.contains(target)) return
  if (panelElement()?.contains(target)) return
  closePanel()
}

/** textarea 自己滚动时，高亮层和补全面板都要跟着动。 */
function onAreaScroll(): void {
  syncScroll()
  if (panelOpen.value) reposition()
}

/**
 * 祖先容器（`.content` 是 overflow-y: auto）滚动、窗口缩放时，
 * textarea 在视口里的位置变了，面板坐标要重算。
 */
function onViewportChange(): void {
  if (panelOpen.value) reposition()
}

onMounted(() => {
  // 用 mousedown 而不是 pointerdown：pointerdown 在部分设备上早于 click，
  // 容易和面板项的 click 抢顺序。
  document.addEventListener('mousedown', onDocumentPointerDown)
  // capture 阶段才收得到内部滚动容器的滚动事件
  window.addEventListener('scroll', onViewportChange, true)
  window.addEventListener('resize', onViewportChange)
  const area = textareaRef.value
  if (area) area.addEventListener('scroll', onAreaScroll)
})

watch(
  () => props.modelValue,
  () => {
    void nextTick(syncScroll)
  }
)

/** 供父组件聚焦。 */
defineExpose({
  focus: () => textareaRef.value?.focus()
})

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocumentPointerDown)
  window.removeEventListener('scroll', onViewportChange, true)
  window.removeEventListener('resize', onViewportChange)
  if (debounceTimer !== null) window.clearTimeout(debounceTimer)
})
</script>

<template>
  <div ref="rootRef" class="se">
    <!--
      底层：高亮文字。
      v-html 在这里是安全的：highlighted 里的所有用户文本都过了 escapeHtml，
      标签只有本文件自己拼的那几个 span。关掉这条规则以免噪音。
    -->
    <!-- eslint-disable-next-line vue/no-v-html -->
    <pre ref="highlightRef" class="se-layer" aria-hidden="true"><code v-html="highlighted" /></pre>

    <!-- 上层：透明文字的输入框，只留光标 -->
    <textarea
      ref="textareaRef"
      class="se-input"
      :value="modelValue"
      :placeholder="placeholder"
      spellcheck="false"
      @input="onInput"
      @keydown="onKeydown"
      @click="refreshCompletion()"
      @scroll="onAreaScroll"
    />

    <!-- 测量光标坐标用，不可见 -->
    <div ref="mirrorRef" class="se-mirror" aria-hidden="true" />

    <CompletionPanel
      v-if="panelOpen"
      ref="panelCompRef"
      :items="candidates"
      :active-index="activeIndex"
      :top="panelPos.top"
      :left="panelPos.left"
      @pick="applyCompletion"
      @hover="(index: number) => (activeIndex = index)"
    />
  </div>
</template>

<style scoped>
/*
 * 两层共用的尺寸变量。
 *
 * 只在这里定义一次，.se-layer 与 .se-input 都从这里取 ——
 * 两层只要有一项不一致，字就会错位，而错位之后高亮完全没法看。
 */
.se {
  --se-font: 'Cascadia Mono', Consolas, monospace;
  --se-size: var(--fs-meta);
  --se-line: var(--lh-body);
  --se-pad-y: 9px;
  --se-pad-x: 11px;
  --se-border: 1px;

  position: relative;
  display: block;
  flex: none;
}

.se-layer,
.se-input {
  margin: 0;
  padding: var(--se-pad-y) var(--se-pad-x);
  border: var(--se-border) solid transparent;
  border-radius: var(--radius-ctl);
  font-family: var(--se-font);
  font-size: var(--se-size);
  line-height: var(--se-line);
  letter-spacing: normal;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: break-word;
  tab-size: 2;
}

/* 底层：显示彩色文字，不接收交互 */
.se-layer {
  min-height: 92px;
  overflow: hidden;
  background: var(--bg-1);
  border-color: var(--line-strong);
  color: var(--ink);
  pointer-events: none;
}

.se-layer code {
  font: inherit;
  white-space: inherit;
  word-break: inherit;
}

/* 上层：文字透明，只留光标与选区 */
.se-input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  min-height: 92px;
  /*
   * 必须显式关掉 resize。
   *
   * textarea 默认 `resize: both`，右下角会画一个拖拽手柄 —— 但这个元素是
   * `inset: 0` + `height: 100%`，尺寸完全由父容器决定，拖拽改了 height 也
   * 会被下一帧覆盖回来。表现就是「手柄能拖、松手弹回去」，比没有更迷惑。
   */
  resize: none;
  background: transparent;
  color: transparent;
  caret-color: var(--ink);
  outline: none;
}

/* 选区要看得见，否则选中文字像没反应 */
.se-input::selection {
  background: rgba(0, 95, 184, 0.28);
  color: transparent;
}

.se-input::placeholder {
  color: var(--faint);
}

.se-input:focus {
  border-color: var(--ctl-focus-line);
  box-shadow: var(--ctl-focus-ring);
}

/* ---------- 高亮配色 ---------- */
.se-layer :deep(.hl-kw) {
  color: var(--accent);
  font-weight: 700;
}

.se-layer :deep(.hl-str) {
  color: var(--ok);
}

.se-layer :deep(.hl-quoted) {
  color: #a5f3fc;
}

.se-layer :deep(.hl-num) {
  color: var(--warn);
}

.se-layer :deep(.hl-comment) {
  color: var(--dim);
  font-style: italic;
}

.se-layer :deep(.hl-col) {
  color: #c4b5fd;
}

/* 光标测量层：完全不可见，但参与布局计算 */
.se-mirror {
  position: absolute;
  /*
   * 必须归零到和 textarea 同一个原点。
   * 不设 top/left 的话 offsetTop 会相对最近定位祖先（就是 .se），
   * 和 textarea 的 padding 差一截，算出的坐标整体偏移。
   */
  top: 0;
  left: 0;
  visibility: hidden;
  pointer-events: none;
  overflow: hidden;
  z-index: -1;
}
</style>
