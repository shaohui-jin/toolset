<script setup lang="ts">
import { computed, inject, nextTick, onMounted, ref, watch } from 'vue'
import { TEXT_TOOLS, runTextTool, type TextToolId } from '../../../shared/text-tools'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey, ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * 文本实验台。纯前端，不走 IPC。
 * 左边选工具，右边输入和结果。
 *
 * 首页剪贴板识别会带参数跳进来：tool 指定工具、text 是内容，
 * 进来直接执行一次，不用再粘贴和点按钮。
 */

const payload = inject(ToolPayloadKey, null)
const openTool = inject(OpenToolKey, null)

const toolId = ref<TextToolId>('json-format')
const keyword = ref('')
const input = ref('')
const extra = ref('')
const output = ref('')
const error = ref<string | null>(null)
const inputEl = ref<HTMLTextAreaElement | null>(null)
const outputEl = ref<HTMLElement | null>(null)

const tool = computed(() => TEXT_TOOLS.find((item) => item.id === toolId.value) ?? TEXT_TOOLS[0]!)

/** 输出是 JSON / XML 且可以直接进树形查看的几个工具。 */
const VIEW_TOOLS: TextToolId[] = [
  'json-format',
  'json-minify',
  'yaml-json',
  'toml-json',
  'xml-format',
  'xml-minify'
]

const canOpenInViewer = computed(
  () => output.value.trim() !== '' && VIEW_TOOLS.includes(toolId.value)
)

function openInViewer(): void {
  if (!output.value.trim() || !openTool) return
  openTool('dataview', { text: output.value })
}

const groups = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  const map = new Map<string, typeof TEXT_TOOLS>()
  for (const item of TEXT_TOOLS) {
    if (q && !`${item.name} ${item.hint} ${item.group}`.toLowerCase().includes(q)) continue
    const list = map.get(item.group) ?? []
    list.push(item)
    map.set(item.group, list)
  }
  return [...map.entries()].map(([name, items]) => ({ name, items }))
})

async function focusInput(): Promise<void> {
  await nextTick()
  inputEl.value?.focus()
}

async function focusOutput(): Promise<void> {
  await nextTick()
  outputEl.value?.focus()
}

function run(): void {
  error.value = null
  try {
    output.value = runTextTool(tool.value.id, { text: input.value, extra: extra.value }).output
    void focusOutput()
  } catch (err) {
    output.value = ''
    error.value = err instanceof Error ? err.message : '转换失败'
    void focusInput()
  }
}

watch(toolId, () => {
  extra.value = ''
  output.value = ''
  error.value = null
  if (tool.value.extra === 'uuid') run()
  else void focusInput()
})

/** 应用跳转参数：切到指定工具、填入内容并直接运行。 */
function applyPayload(value: ToolPayload): void {
  const nextTool = value.tool
  if (nextTool && TEXT_TOOLS.some((item) => item.id === nextTool)) {
    toolId.value = nextTool as TextToolId
    keyword.value = ''
  }
  const hasText = typeof value.text === 'string'
  if (hasText) input.value = value.text ?? ''
  extra.value = ''
  output.value = ''
  error.value = null
  if (hasText) {
    void nextTick(() => run())
  } else {
    void focusInput()
  }
}

onMounted(() => {
  const value = payload?.value
  if (value) applyPayload(value)
  else void focusInput()
})

watch(
  () => payload?.value,
  (value) => {
    if (value) applyPayload(value)
  }
)
</script>

<template>
  <section class="page split-page">
    <PageHead icon="text" title="文本实验台" sub="打开就能用。左边选工具，右边输入和结果。" />

    <div class="split-body">
      <aside class="split-list">
        <div class="split-search">
          <input v-model="keyword" class="ctl-sm" type="search" placeholder="过滤工具" />
        </div>
        <div v-if="groups.length" class="split-scroll">
          <template v-for="group in groups" :key="group.name">
            <p class="split-group">{{ group.name }}</p>
            <button
              v-for="item in group.items"
              :key="item.id"
              type="button"
              class="split-item"
              :aria-current="toolId === item.id ? 'true' : undefined"
              @click="toolId = item.id"
            >
              <b>{{ item.name }}</b>
              <span>{{ item.hint }}</span>
            </button>
          </template>
        </div>
        <div v-else class="split-empty">
          <p>没有匹配的工具</p>
          <span>换个关键词再试</span>
        </div>
      </aside>

      <div class="split-work">
        <div class="split-work-head">
          <b>{{ tool.name }}</b>
          <span>{{ tool.hint }}</span>
          <button
            v-if="canOpenInViewer"
            class="ghost"
            type="button"
            title="用折叠树查看、搜索，不修改结果"
            @click="openInViewer"
          >
            在数据查看中打开
          </button>
          <button class="ghost primary" type="button" @click="run">{{ tool.action }}</button>
        </div>
        <p v-if="error" class="notice danger">{{ error }}</p>
        <div class="split-io">
          <textarea
            v-if="tool.extra !== 'uuid'"
            ref="inputEl"
            v-model="input"
            :placeholder="tool.placeholder"
            spellcheck="false"
          />
          <textarea
            v-if="tool.extra === 'diff'"
            v-model="extra"
            placeholder="第二段"
            spellcheck="false"
          />
          <input
            v-if="tool.extra === 'regex'"
            v-model="extra"
            class="ctl-deep"
            placeholder="正则，例如 shop-\\d+"
          />
          <pre v-if="output" ref="outputEl" class="split-out" tabindex="0">{{ output }}</pre>
          <div v-else-if="error" class="split-empty">
            <p>没有结果</p>
            <span>先处理上面的错误</span>
          </div>
          <div v-else class="split-empty">
            <p>还没有结果</p>
            <span>输入内容后点「{{ tool.action }}」</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
