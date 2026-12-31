<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import type { ImageFormat, PickedImage } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { ToolPayloadKey, type ToolPayload } from '../tools/nav'

/**
 * 图片压缩。
 *
 * 编解码放在渲染进程：Chromium 自带 webp 编码，比在 Node 侧塞一个 sharp 省事得多，
 * 也不用为这个功能增加原生依赖。主进程只负责读文件给我、把我编码好的字节写回去。
 * 也支持被别的页面（如压缩包「查看」）按路径带进来直接预览。
 */

const payload = inject(ToolPayloadKey, null)

interface Row {
  source: PickedImage
  /** 原始像素尺寸，解码后才知道。 */
  width: number
  height: number
  /** 输出尺寸，按最大宽度等比缩放后得到。 */
  outWidth: number
  outHeight: number
  /** 这一行编码时用的格式。保存必须用它，不能用当前下拉框的值。 */
  encodedAs: ImageFormat | null
  /** 编码后的字节数，null 表示还没压。 */
  size: number | null
  /** 编码后的 base64，交给主进程写盘。 */
  base64: string | null
  saving: boolean
  saved: string | null
  error: string | null
}

const rows = ref<Row[]>([])
const format = ref<ImageFormat>('webp')
const quality = ref(80)
const maxWidth = ref(0)
const busy = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

/**
 * 当前在右侧预览的是哪一张。null 表示抽屉收起。
 *
 * 按对象引用记，不按下标：删掉一行时下标会整体前移，用下标会指到别的图上。
 */
const previewRow = ref<Row | null>(null)

/** 预览里显示压缩后还是原图。 */
const previewAfter = ref(true)

/** 抽屉是否展开。有选中项才展开。 */
const drawerOpen = computed(
  () => previewRow.value !== null && rows.value.includes(previewRow.value)
)

/** 拖拽是否正悬停在投放区上（决定高亮）。 */
const dragging = ref(false)

/** 参数面板是否展开。默认收起，常驻区只显示参数摘要。 */
const settingsOpen = ref(false)

const qualityEnabled = computed(() => format.value !== 'png')

const totalBefore = computed(() => rows.value.reduce((sum, row) => sum + row.source.size, 0))
const totalAfter = computed(() =>
  rows.value.reduce((sum, row) => sum + (row.size ?? row.source.size), 0)
)
const savedPercent = computed(() => {
  if (totalBefore.value <= 0) return 0
  const diff = totalBefore.value - totalAfter.value
  return Math.round((diff / totalBefore.value) * 100)
})

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取编码结果失败'))
    reader.onload = () => {
      const text = String(reader.result ?? '')
      const comma = text.indexOf(',')
      resolve(comma >= 0 ? text.slice(comma + 1) : text)
    }
    reader.readAsDataURL(blob)
  })
}

/**
 * 解一张图，按最大宽度等比缩放，再编码成目标格式。
 *
 * 记下这行用的格式：保存时不能读当前下拉框的值。
 * 用户压完 webp 再把下拉框切到 png，保存出来会是 .png 扩展名却装着 webp 字节。
 */
async function encode(row: Row): Promise<void> {
  row.error = null
  const useFormat = format.value
  try {
    const binary = atob(row.source.base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const bitmap = await createImageBitmap(new Blob([bytes], { type: row.source.mime }))

    row.width = bitmap.width
    row.height = bitmap.height

    const limit = maxWidth.value
    const scale = limit > 0 && bitmap.width > limit ? limit / bitmap.width : 1
    row.outWidth = Math.round(bitmap.width * scale)
    row.outHeight = Math.round(bitmap.height * scale)

    const canvas = new OffscreenCanvas(row.outWidth, row.outHeight)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建画布')
    // jpeg 不支持透明，先铺白底，否则透明区域会变黑。
    if (useFormat === 'jpeg') {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, row.outWidth, row.outHeight)
    }
    ctx.drawImage(bitmap, 0, 0, row.outWidth, row.outHeight)
    bitmap.close()

    const blob = await canvas.convertToBlob({
      type: `image/${useFormat}`,
      quality: useFormat === 'png' ? undefined : quality.value / 100
    })
    row.size = blob.size
    row.base64 = await blobToBase64(blob)
    row.encodedAs = useFormat
  } catch (err) {
    row.error = err instanceof Error ? err.message : '压缩失败'
    row.size = null
    row.base64 = null
    row.encodedAs = null
  }
}

function addPicked(list: PickedImage[]): Row[] {
  const added: Row[] = list.map((source) => ({
    source,
    width: 0,
    height: 0,
    outWidth: 0,
    outHeight: 0,
    encodedAs: null,
    size: null,
    base64: null,
    saving: false,
    saved: null,
    error: null
  }))
  rows.value = [...rows.value, ...added]
  return added
}

async function pick(): Promise<void> {
  error.value = null
  notice.value = null
  const result = await window.toolset.imagePick()
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (result.data.length === 0) return
  addPicked(result.data)
  await compressAll()
}

/** 被其他页面按路径带进来（如压缩包提取后「查看」）：直接读图、压缩并打开预览。 */
async function openFromPath(path: string): Promise<void> {
  error.value = null
  notice.value = null
  const result = await window.toolset.imagePickPaths([path])
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (result.data.length === 0) {
    error.value = '这个文件不是可预览的图片格式（支持 png / jpg / gif / webp / bmp）'
    return
  }
  const added = addPicked(result.data)
  await compressAll()
  if (added[0]) previewRow.value = added[0]
}

function applyPayload(value: ToolPayload | null): void {
  if (!value) return
  const path = typeof value.path === 'string' ? value.path.trim() : ''
  if (path) void openFromPath(path)
}

onMounted(() => applyPayload(payload?.value ?? null))
watch(
  () => payload?.value,
  (value) => applyPayload(value ?? null)
)

async function compressAll(): Promise<void> {
  if (busy.value) return
  busy.value = true
  for (const row of rows.value) {
    if (row.error && row.size === null) row.error = null
    await encode(row)
  }
  busy.value = false
}

async function save(row: Row): Promise<void> {
  if (!row.base64 || row.size === null || !row.encodedAs) return
  row.saving = true
  const result = await window.toolset.imageSave({
    sourcePath: row.source.path,
    // 用这行自己编码时的格式，不是当前下拉框的值。
    format: row.encodedAs,
    base64: row.base64
  })
  row.saving = false
  if (result.ok) {
    row.saved = result.data.path
    notice.value = `已保存 ${result.data.path}（${human(result.data.size)}）`
  } else {
    row.error = result.error
  }
}

async function saveAll(): Promise<void> {
  for (const row of rows.value) {
    if (row.base64 && !row.saved) await save(row)
  }
}

async function remove(row: Row): Promise<void> {
  // 删的正好是预览中的那张，抽屉一起收起
  if (previewRow.value === row) previewRow.value = null
  rows.value = rows.value.filter((item) => item !== row)
}

function clearAll(): void {
  rows.value = []
  previewRow.value = null
  notice.value = null
  error.value = null
}
/** 点某一行：右侧抽屉显示这一张。再点一次同一行收起。 */
function togglePreview(row: Row): void {
  if (previewRow.value === row) {
    previewRow.value = null
    return
  }
  previewRow.value = row
  // 每次换图都回到「压缩后」——那才是这个功能要回答的问题
  previewAfter.value = true
}

/** 这一行的节省百分比。没压完时返回 null。 */
function gainOf(row: Row): number | null {
  if (row.size === null || row.source.size <= 0) return null
  return Math.round((1 - row.size / row.source.size) * 100)
}

/**
 * 拖放选图。
 *
 * 浏览器拖进来的 File 拿不到原始路径（安全限制），所以这里只用来判断
 * 「有没有文件被拖进来」，真正的选图仍然走主进程的对话框 ——
 * 那条路才拿得到可写回的 path。
 */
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
  // File 对象没有 path，只能提示走对话框；这里直接唤起选择
  await pick()
}
</script>

<template>
  <section class="page img-page">
    <PageHead
      icon="image"
      title="图片压缩"
      sub="拖进来追加，点任意一行看这一张压完的效果。原图不动，输出到同目录的 .min 文件。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="busy || rows.length === 0" @click="saveAll">
          全部保存
        </button>
      </template>
    </PageHead>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <!--
      投放区是常驻的：有图没图都在这一块，只是文案从「开始」变成「追加」。
      用大拖放区的形态（留白足、图标居中、参数收在底部），
      而不是一条细边 —— 它是这个页面最主要的入口动作。
    -->
    <div
      class="dropzone-panel"
      :class="{ dragging }"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <span class="dz-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <path d="M12 16V4" />
          <path d="M7.5 8.5 12 4l4.5 4.5" />
          <path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15" />
        </svg>
      </span>
      <span class="dz-title">
        把图片拖到这里<em>{{ rows.length > 0 ? '追加' : '' }}</em>
      </span>
      <span class="dz-sub"> png / jpg / webp 均可多选；原图不动，输出到同目录的 .min 文件 </span>
      <span class="dz-foot">
        <span class="dz-pill accent">{{ format }}</span>
        <span class="dz-pill">{{ qualityEnabled ? `质量 ${quality}` : '无损' }}</span>
        <span class="dz-pill">{{ maxWidth > 0 ? `宽 ≤ ${maxWidth}` : '原尺寸' }}</span>
        <button class="texty" type="button" :disabled="busy" @click="settingsOpen = !settingsOpen">
          调整参数
        </button>
        <button class="ghost primary" type="button" :disabled="busy" @click="pick">
          {{ busy ? '压缩中' : '选择图片' }}
        </button>
      </span>
    </div>

    <!-- 参数：默认收起，点了「调整参数」才展开，不占常驻高度 -->
    <div v-if="settingsOpen" class="settings-panel">
      <label class="field">
        <span>格式</span>
        <select v-model="format" :disabled="busy">
          <option value="webp">webp</option>
          <option value="jpeg">jpeg</option>
          <option value="png">png</option>
        </select>
      </label>
      <label class="field">
        <span>质量 {{ quality }}</span>
        <input
          v-model.number="quality"
          type="range"
          min="10"
          max="100"
          step="5"
          :disabled="!qualityEnabled || busy"
        />
      </label>
      <label class="field">
        <span>最大宽度</span>
        <input v-model.number="maxWidth" type="number" min="0" step="10" :disabled="busy" />
      </label>
      <button
        class="ghost"
        type="button"
        :disabled="busy || rows.length === 0"
        @click="compressAll"
      >
        {{ busy ? '压缩中' : '重新压缩' }}
      </button>
      <button class="texty" type="button" :disabled="rows.length === 0" @click="clearAll">
        清空
      </button>
    </div>
    <p v-if="settingsOpen && !qualityEnabled" class="hint">
      png 是无损格式，没有质量可调；要压小请选 webp 或 jpeg。
    </p>

    <div v-if="rows.length > 0" class="facts">
      <div class="fact">
        原始总计<b>{{ human(totalBefore) }}</b>
      </div>
      <div class="fact">
        压缩后<b>{{ human(totalAfter) }}</b>
      </div>
      <div class="fact">
        节省<b class="gain">{{ savedPercent }}%</b>
      </div>
    </div>

    <p v-if="rows.length === 0" class="empty">还没有选择图片</p>

    <!-- 列表 + 右侧预览抽屉：点任意一行看这一张压完的效果 -->
    <div v-if="rows.length > 0" class="list-preview" :class="{ 'with-drawer': drawerOpen }">
      <div>
        <div
          v-for="row in rows"
          :key="row.source.path"
          class="img-row clickable"
          :class="{ on: previewRow === row }"
          @click="togglePreview(row)"
        >
          <span class="thumb" aria-hidden="true" />
          <span class="rowtext">
            <b>{{ row.source.name }}</b>
            <span class="rowmeta">
              <template v-if="row.width > 0">
                {{ row.width }}×{{ row.height }} → {{ row.outWidth }}×{{ row.outHeight }}
              </template>
              <template v-else>解码中</template>
              · {{ human(row.source.size) }} →
              {{ row.size === null ? '—' : human(row.size) }}
              <template v-if="gainOf(row) !== null">
                （<span class="gain">{{ gainOf(row) }}%</span>）
              </template>
            </span>
            <span v-if="row.saved" class="rowmeta">已保存 {{ row.saved }}</span>
            <span v-if="row.error" class="rowmeta danger-text">{{ row.error }}</span>
          </span>
          <span class="row-hint">{{ previewRow === row ? '在看' : '看效果' }}</span>
          <button
            class="texty"
            type="button"
            :disabled="!row.base64 || row.saving || Boolean(row.saved)"
            @click.stop="save(row)"
          >
            {{ row.saving ? '保存中' : row.saved ? '已保存' : '保存' }}
          </button>
          <button
            class="texty danger"
            type="button"
            :disabled="row.saving"
            @click.stop="remove(row)"
          >
            移除
          </button>
        </div>
      </div>

      <!-- 预览抽屉：压缩后 / 原图可切，下面给前后对比 -->
      <aside v-if="drawerOpen && previewRow" class="preview-drawer">
        <div class="drawer-head">
          <b>{{ previewRow.source.name }}</b>
          <button class="texty" type="button" @click="previewRow = null">收起</button>
        </div>

        <div class="preview-canvas" :class="{ 'is-before': !previewAfter }">
          <img
            v-if="previewRow.base64"
            class="canvas-img"
            :src="`data:image/${previewRow.encodedAs ?? format};base64,${previewRow.base64}`"
            alt=""
          />
          <span v-else class="canvas-placeholder">还没压完</span>
          <span class="canvas-tag">
            <template v-if="previewAfter">
              压缩后 · {{ previewRow.outWidth }}×{{ previewRow.outHeight }} ·
              {{ previewRow.encodedAs ?? format }}
            </template>
            <template v-else>
              原图 · {{ previewRow.width }}×{{ previewRow.height }} · {{ previewRow.source.name }}
            </template>
          </span>
        </div>

        <div class="preview-toggle">
          <button type="button" :aria-pressed="previewAfter" @click="previewAfter = true">
            压缩后
          </button>
          <button type="button" :aria-pressed="!previewAfter" @click="previewAfter = false">
            原图
          </button>
        </div>

        <div class="compare">
          <div class="compare-cell">
            <span class="k">原始</span>
            <span class="v">{{ human(previewRow.source.size) }}</span>
            <span class="s"> {{ previewRow.width || '—' }}×{{ previewRow.height || '—' }} </span>
          </div>
          <div class="compare-cell after">
            <span class="k">压缩后</span>
            <span class="v">
              {{ previewRow.size === null ? '—' : human(previewRow.size) }}
            </span>
            <span class="s">
              {{ previewRow.outWidth || '—' }}×{{ previewRow.outHeight || '—' }} ·
              {{ previewRow.encodedAs ?? format }}
            </span>
          </div>
        </div>

        <div class="toolbar">
          <button
            class="ghost primary"
            type="button"
            :disabled="!previewRow.base64 || previewRow.saving || Boolean(previewRow.saved)"
            @click="save(previewRow)"
          >
            {{ previewRow.saved ? '已保存' : previewRow.saving ? '保存中' : '保存这一张' }}
          </button>
          <button class="texty danger" type="button" @click="remove(previewRow)">移除</button>
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
/* ============================================================
   图片压缩
   ------------------------------------------------------------
   常驻投放区 + 列表 + 右侧预览抽屉。
   字号/行高/控件高全部走全局 token，不写裸 px。
   ============================================================ */
.img-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* ---------- 常驻投放区 ---------- */
/*
 * 有图和没图都是这一块，只是文案从「开始」变成「追加」。
 * 用大拖放区的形态（留白足、图标居中、参数收在底部），
 * 而不是一条细边 —— 它是这个页面最主要的入口动作。
 */
.dropzone-panel {
  display: grid;
  flex: none;
  place-items: center;
  gap: 9px;
  padding: 30px 24px 26px;
  border: 1.5px dashed var(--accent-line);
  border-radius: var(--radius);
  background: var(--bg-2);
  text-align: center;
  transition:
    border-color 0.18s,
    background 0.18s;
}

.dropzone-panel.dragging {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.dropzone-panel.dragging .dz-icon {
  border-color: rgba(0, 95, 184, 0.62);
  color: var(--accent);
  box-shadow: 0 0 0 4px rgba(0, 95, 184, 0.13);
}

.dz-icon {
  display: grid;
  place-items: center;
  width: 46px;
  height: 46px;
  border: 1px solid var(--accent-line);
  border-radius: 14px;
  background: var(--accent-soft);
  color: var(--accent);
  transition:
    border-color 0.18s,
    color 0.18s,
    box-shadow 0.18s;
}

.dz-icon svg {
  width: 23px;
  height: 23px;
}

.dz-title {
  color: var(--ink);
  font-size: var(--fs-title);
  font-weight: 700;
  line-height: var(--lh-tight);
}

.dz-title em {
  color: var(--accent);
  font-style: normal;
}

.dz-sub {
  color: var(--faint);
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
}

/* 参数摘要 + 按钮：和投放区同一块，不另起一条 */
.dz-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  margin-top: 5px;
  padding-top: 12px;
  border-top: 1px solid rgba(0, 0, 0, 0.05);
}

.dz-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.05);
  color: var(--muted);
  font-size: var(--fs-caption);
  font-weight: 700;
  white-space: nowrap;
}

.dz-pill.accent {
  background: rgba(0, 95, 184, 0.14);
  color: var(--accent);
}

.dz-foot .ghost {
  margin-left: 6px;
}

/* ---------- 参数面板（点「调整参数」才展开） ---------- */
.settings-panel {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 12px;
  margin-top: 10px;
  padding: 11px 13px;
  border: 1px solid rgba(0, 95, 184, 0.22);
  border-radius: var(--radius-card);
  background: rgba(0, 95, 184, 0.05);
}

.settings-panel .field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.settings-panel .field > span {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.08em;
  line-height: var(--lh-tight);
  text-transform: uppercase;
}

.settings-panel .field select {
  width: 108px;
}

.settings-panel .field input[type='number'] {
  width: 96px;
}

.settings-panel .field input[type='range'] {
  width: 168px;
  height: var(--ctl-h);
  accent-color: var(--ok);
}

.settings-panel .ghost,
.settings-panel .texty {
  margin-left: 0;
}

/* ---------- 统计 ---------- */
.img-page .facts .gain {
  color: var(--ok);
}

/* ---------- 列表 + 抽屉 ---------- */
.list-preview {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.list-preview.with-drawer {
  grid-template-columns: minmax(0, 1fr) 344px;
}

.img-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: var(--row-pad-y) 6px;
  border-top: 1px solid rgba(0, 0, 0, 0.035);
  border-radius: 8px;
  transition: background 0.12s;
}

.img-row:hover {
  background: rgba(0, 0, 0, 0.03);
}

.img-row.clickable {
  cursor: pointer;
}

.img-row.on {
  background: linear-gradient(100deg, rgba(0, 95, 184, 0.12), rgba(0, 0, 0, 0.015));
  box-shadow: inset 2px 0 0 var(--ok);
}

.rowtext {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  line-height: var(--lh-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rowtext b {
  color: var(--ink);
  font-weight: 700;
}

.rowmeta {
  margin-left: 6px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.rowmeta .gain {
  color: var(--ok);
}

.rowmeta.danger-text {
  color: var(--danger);
}

.row-hint {
  flex: none;
  color: var(--dim);
  font-size: var(--fs-caption);
}

.img-row.on .row-hint {
  color: var(--accent);
}

/* 缩略图占位：真实实现里换成 img */
.thumb {
  flex: none;
  width: 40px;
  height: 30px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg-1);
}

/* ---------- 预览抽屉 ---------- */
.preview-drawer {
  position: sticky;
  top: 0;
  padding: 12px 13px 13px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.drawer-head {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 10px;
}

.drawer-head b {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-title);
  font-weight: 750;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview-canvas {
  position: relative;
  display: grid;
  place-items: center;
  height: 168px;
  margin-bottom: 9px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background:
    linear-gradient(45deg, rgba(0, 0, 0, 0.035) 25%, transparent 25%) 0 0 / 16px 16px,
    linear-gradient(-45deg, rgba(0, 0, 0, 0.035) 25%, transparent 25%) 0 0 / 16px 16px,
    var(--bg-1);
  color: var(--faint);
  font-size: var(--fs-caption);
}

.canvas-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.canvas-placeholder {
  color: var(--dim);
}

/* 原图状态：画面更亮更饱和，暗示体积更大 */
.preview-canvas.is-before .canvas-img {
  filter: saturate(1.18) brightness(1.06);
}

.canvas-tag {
  position: absolute;
  bottom: 8px;
  left: 50%;
  z-index: 1;
  padding: 3px 8px;
  border: 1px solid var(--line-1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  color: var(--ink);
  font-size: var(--fs-caption);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);
  transform: translateX(-50%);
}

.preview-toggle {
  display: flex;
  gap: 2px;
  margin-bottom: 10px;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: rgba(0, 0, 0, 0.025);
}

.preview-toggle button {
  flex: 1;
  height: 22px;
  border-radius: 6px;
  color: var(--muted);
  font-size: var(--fs-caption);
  font-weight: 700;
}

.preview-toggle button[aria-pressed='true'] {
  background: rgba(0, 95, 184, 0.16);
  color: var(--accent);
}

.compare {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-bottom: 10px;
}

.compare-cell {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: var(--bg-1);
}

.compare-cell .k {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.compare-cell .v {
  display: block;
  margin-top: 5px;
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 800;
  font-variant-numeric: tabular-nums;
}

.compare-cell .s {
  display: block;
  margin-top: 2px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.compare-cell.after .v {
  color: var(--ok);
}

.preview-drawer .toolbar {
  margin: 0;
}

.preview-drawer .toolbar .ghost.primary {
  flex: 1;
  justify-content: center;
}

/*
 * 窄窗口：抽屉改成占满一行，避免列表被挤得没法读。
 *
 * 阈值按主内容区算：侧栏 250px，窗口 1280 时主区约 1030，
 * 列表 690 + 抽屉 344 刚好。再窄才真的放不下。
 */
@media (max-width: 940px) {
  .list-preview.with-drawer {
    grid-template-columns: minmax(0, 1fr);
  }

  .preview-drawer {
    position: static;
  }
}
</style>
