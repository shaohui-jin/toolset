<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ImageFormat, PickedImage } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 图片压缩。
 *
 * 编解码放在渲染进程：Chromium 自带 webp 编码，比在 Node 侧塞一个 sharp 省事得多，
 * 也不用为这个功能增加原生依赖。主进程只负责读文件给我、把我编码好的字节写回去。
 */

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

async function pick(): Promise<void> {
  error.value = null
  notice.value = null
  const result = await window.toolset.imagePick()
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (result.data.length === 0) return
  const added: Row[] = result.data.map((source) => ({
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
  await compressAll()
}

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

function remove(index: number): void {
  rows.value.splice(index, 1)
}

function clearAll(): void {
  rows.value = []
  notice.value = null
  error.value = null
}
</script>

<template>
  <section class="page">
    <PageHead
      icon="image"
      title="图片压缩"
      sub="转 webp / jpeg，或限制宽度。原图不动，输出到同目录的 .min 文件。"
    />

    <div class="toolbar">
      <button class="ghost" type="button" :disabled="busy" @click="pick">选择图片</button>
      <button
        class="ghost"
        type="button"
        :disabled="busy || rows.length === 0"
        @click="compressAll"
      >
        {{ busy ? '压缩中' : '重新压缩' }}
      </button>
      <button class="ghost" type="button" :disabled="busy || rows.length === 0" @click="saveAll">
        全部保存
      </button>
      <button class="texty" type="button" :disabled="rows.length === 0" @click="clearAll">
        清空
      </button>
    </div>

    <div class="inline-fields">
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
      <button class="texty" type="button" :disabled="busy" @click="compressAll">应用参数</button>
    </div>
    <p v-if="!qualityEnabled" class="hint">
      png 是无损格式，没有质量可调；要压小请选 webp 或 jpeg。
    </p>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div v-if="rows.length > 0" class="facts">
      <div class="fact">
        原始总计<b>{{ human(totalBefore) }}</b>
      </div>
      <div class="fact">
        压缩后<b>{{ human(totalAfter) }}</b>
      </div>
      <div class="fact">
        节省<b>{{ savedPercent }}%</b>
      </div>
    </div>

    <p v-if="rows.length === 0" class="empty">还没有选择图片</p>

    <div v-for="(row, index) in rows" :key="row.source.path + index" class="img-row">
      <span class="rowtext">
        <b>{{ row.source.name }}</b>
        <span class="rowmeta">
          <template v-if="row.width > 0">
            {{ row.width }}×{{ row.height }} → {{ row.outWidth }}×{{ row.outHeight }}
          </template>
          <template v-else>解码中</template>
          · {{ human(row.source.size) }} →
          {{ row.size === null ? '—' : human(row.size) }}
          <template v-if="row.size !== null && row.source.size > 0">
            （{{ Math.round((1 - row.size / row.source.size) * 100) }}%）
          </template>
        </span>
        <span v-if="row.saved" class="rowmeta">已保存 {{ row.saved }}</span>
        <span v-if="row.error" class="rowmeta danger-text">{{ row.error }}</span>
      </span>
      <button
        class="texty"
        type="button"
        :disabled="!row.base64 || row.saving || Boolean(row.saved)"
        @click="save(row)"
      >
        {{ row.saving ? '保存中' : row.saved ? '已保存' : '保存' }}
      </button>
      <button class="texty danger" type="button" :disabled="row.saving" @click="remove(index)">
        移除
      </button>
    </div>
  </section>
</template>
