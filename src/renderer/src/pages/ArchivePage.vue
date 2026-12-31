<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import type { ArchiveEntry, ArchiveListing } from '../../../shared/contract'
import { archiveViewKind } from '../../../shared/archive-view'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey } from '../tools/nav'

/**
 * 压缩包直接浏览。
 *
 * 不先解压就能看内部结构，挑一个文件单独提取；「查看」把单个文件提取到临时目录后
 * 直接送数据查看（配置 / 文本）或图片页预览，回答「这个 jar 里的配置写了什么」。
 */

const openTool = inject(OpenToolKey, null)

const listing = ref<ArchiveListing | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)
const keyword = ref('')

/** 压缩包里被选中的条目，用于「提取这个」。 */
const selected = ref<ArchiveEntry | null>(null)

const visible = computed(() => {
  const all = listing.value?.entries ?? []
  const q = keyword.value.trim().toLowerCase()
  if (!q) return all
  return all.filter((item) => item.path.toLowerCase().includes(q))
})

/** 压缩比。tar 拿不到解压后总大小，只在能算出时显示。 */
const ratio = computed(() => {
  const all = listing.value?.entries ?? []
  const total = all.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const packed = listing.value?.size ?? 0
  if (!total || !packed) return null
  return Math.round((packed / total) * 100)
})

async function pick(): Promise<void> {
  const result = await window.toolset.archivePick()
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (!result.data) return
  await open(result.data)
}

async function open(path: string): Promise<void> {
  busy.value = true
  error.value = null
  notice.value = null
  selected.value = null
  keyword.value = ''
  const result = await window.toolset.archiveList(path)
  busy.value = false
  if (result.ok) listing.value = result.data
  else {
    listing.value = null
    error.value = result.error
  }
}

/** 拖入文件。Electron 里通过 File.path 拿真实路径。 */
async function onDrop(event: DragEvent): Promise<void> {
  event.preventDefault()
  const file = event.dataTransfer?.files?.[0]
  if (!file) return
  // Electron 扩展了 File 类型，path 是真实绝对路径。
  const path = (file as File & { path?: string }).path
  if (!path) {
    error.value = '拿不到文件路径，请用「打开压缩包」按钮'
    return
  }
  await open(path)
}

async function extractOne(item: ArchiveEntry): Promise<void> {
  const current = listing.value
  if (!current || item.dir) return
  busy.value = true
  error.value = null
  const result = await window.toolset.archiveExtractOne(current.path, item.path)
  busy.value = false
  if (result.ok) {
    notice.value = `已提取到：${result.data}`
  } else {
    error.value = result.error
  }
}

/**
 * 提取单个文件并直接查看：图片送图片页预览，配置 / 文本送数据查看，二进制只给提取路径。
 * 复用单文件提取（只落临时目录），不整包解压。
 */
async function viewEntry(item: ArchiveEntry): Promise<void> {
  const current = listing.value
  if (!current || item.dir || busy.value) return
  busy.value = true
  error.value = null
  notice.value = null
  const result = await window.toolset.archiveExtractOne(current.path, item.path)
  busy.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  const tempPath = result.data
  const target = archiveViewKind(item.path)
  if (target === 'binary') {
    notice.value = `二进制文件已提取到：${tempPath}`
    return
  }
  if (!openTool) {
    notice.value = `已提取到：${tempPath}`
    return
  }
  openTool(target === 'image' ? 'image' : 'dataview', { path: tempPath })
}

async function extractAll(): Promise<void> {
  const current = listing.value
  if (!current) return
  busy.value = true
  error.value = null
  const result = await window.toolset.archiveExtractAll(current.path)
  busy.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  notice.value = result.data ? `已全部解压到：${result.data}` : ''
}

function formatSize(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 按层级缩进。和进程树同一套：树的逻辑放前端，主进程只给扁平列表。 */
function indentOf(path: string): number {
  return Math.max(0, path.split('/').length - 1)
}
</script>

<template>
  <section class="page" @dragover.prevent @drop="onDrop">
    <PageHead
      icon="archive"
      title="压缩包"
      sub="不先解压就能看内部结构，挑一个文件单独提取或直接「查看」（配置 / 文本送数据查看，图片直接预览）。也可以直接把包拖进来。"
    >
      <template #actions>
        <button class="ghost primary" type="button" :disabled="busy" @click="pick">
          {{ busy ? '读取中' : '打开压缩包' }}
        </button>
      </template>
    </PageHead>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <p v-if="!listing" class="empty">选一个压缩包，或把它拖到这个窗口里</p>

    <template v-else>
      <div class="facts">
        <div class="fact wide">
          文件<b>{{ listing.name }}</b>
        </div>
        <div class="fact">
          压缩后<b>{{ formatSize(listing.size) }}</b>
        </div>
        <div class="fact">
          条目<b>{{ listing.entries.length }}</b>
        </div>
        <div v-if="ratio !== null" class="fact">
          压缩比<b>{{ ratio }}%</b>
        </div>
        <div class="fact">
          格式<b>{{ listing.format }}</b>
        </div>
      </div>

      <div class="toolbar">
        <input v-model="keyword" type="search" placeholder="过滤包内路径" />
        <button class="ghost" type="button" :disabled="busy" @click="extractAll">
          全部解压到…
        </button>
      </div>

      <p v-if="visible.length === 0" class="empty">没有匹配的条目</p>

      <div
        v-for="item in visible"
        :key="item.path"
        class="row archive-row"
        :class="{ 'archive-dir': item.dir, 'archive-on': selected?.path === item.path }"
        :style="{ paddingLeft: `${6 + indentOf(item.path) * 16}px` }"
        @click="selected = item"
      >
        <span class="archive-mark" aria-hidden="true">{{ item.dir ? '▸' : '·' }}</span>
        <span class="rowtext">
          <b>{{ item.name }}</b>
          <span class="rowmeta">{{ item.dir ? '目录' : formatSize(item.size) }}</span>
          <span v-if="!item.dir" class="meta">{{ item.path }}</span>
        </span>
        <button
          v-if="!item.dir"
          class="texty"
          type="button"
          :disabled="busy"
          title="提取后直接在数据查看 / 图片页打开（二进制文件只给提取路径）"
          @click.stop="viewEntry(item)"
        >
          查看
        </button>
        <button
          v-if="!item.dir"
          class="texty"
          type="button"
          :disabled="busy"
          @click.stop="extractOne(item)"
        >
          提取
        </button>
      </div>
    </template>
  </section>
</template>
