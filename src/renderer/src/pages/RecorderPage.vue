<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { RecordSourceInfo } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 屏幕录制。
 *
 * 主进程用 desktopCapturer 列出屏幕与窗口，渲染进程用 getUserMedia 拿到对应桌面流，
 * 再用 MediaRecorder 录成 webm（无音频）。停录后本地预览，点保存才写文件；
 * 不驻留后台，离开页面会自动停止录制并释放轨道。
 */

const BITRATES = [
  { id: 'high', name: '高清 8 Mbps', value: 8_000_000 },
  { id: 'standard', name: '标准 4 Mbps', value: 4_000_000 },
  { id: 'light', name: '轻量 1.5 Mbps', value: 1_500_000 }
]

/** 与主进程 recorder.ts 的上限保持一致；超过就不走 IPC 传 base64。 */
const MAX_SAVE_BYTES = 200 * 1024 * 1024

const sources = ref<RecordSourceInfo[]>([])
const loadingSources = ref(false)
const selectedId = ref('')
const quality = ref('standard')

const recording = ref(false)
const elapsed = ref(0)
const previewUrl = ref<string | null>(null)
const resultSize = ref<number | null>(null)
const saving = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)

let recorder: MediaRecorder | null = null
let stream: MediaStream | null = null
let chunks: Blob[] = []
let timer: ReturnType<typeof setInterval> | undefined
let lastBlob: Blob | null = null
let disposed = false

const selected = computed(() => sources.value.find((item) => item.id === selectedId.value) ?? null)
const screenSources = computed(() => sources.value.filter((item) => item.kind === 'screen'))
const windowSources = computed(() => sources.value.filter((item) => item.kind === 'window'))

const elapsedLabel = computed(() => {
  const mins = Math.floor(elapsed.value / 60)
  const secs = elapsed.value % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
})

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function clearMessages(): void {
  error.value = null
  notice.value = null
}

function clearPreview(): void {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value)
  previewUrl.value = null
  resultSize.value = null
  lastBlob = null
}

function stopStream(): void {
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
}

async function loadSources(): Promise<void> {
  if (loadingSources.value || recording.value) return
  loadingSources.value = true
  clearMessages()
  const result = await window.toolset.recordSources()
  loadingSources.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  sources.value = result.data
  if (!sources.value.some((item) => item.id === selectedId.value)) {
    selectedId.value = sources.value[0]?.id ?? ''
  }
}

function pickSource(item: RecordSourceInfo): void {
  if (recording.value) return
  selectedId.value = item.id
}

function pickMime(): string {
  const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? ''
}

async function startRecording(): Promise<void> {
  if (recording.value) return
  const source = selected.value
  if (!source) {
    error.value = '先选一个屏幕或窗口'
    return
  }
  clearMessages()
  clearPreview()
  const constraints = {
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: source.id,
        maxFrameRate: 30
      }
    }
  } as unknown as Parameters<typeof navigator.mediaDevices.getUserMedia>[0]
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints)
  } catch (caught) {
    stream = null
    error.value = caught instanceof Error ? `无法开始录制：${caught.message}` : '无法开始录制'
    return
  }
  const bitrate = BITRATES.find((item) => item.id === quality.value)?.value ?? 4_000_000
  const mime = pickMime()
  const recorderOptions = {
    videoBitsPerSecond: bitrate,
    ...(mime ? { mimeType: mime } : {})
  }
  try {
    recorder = new MediaRecorder(stream, recorderOptions)
  } catch (caught) {
    stopStream()
    recorder = null
    error.value = caught instanceof Error ? `无法创建录制器：${caught.message}` : '无法创建录制器'
    return
  }
  const active = recorder
  chunks = []
  active.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data)
  }
  active.onstop = () => {
    const blob = new Blob(chunks, { type: mime || 'video/webm' })
    chunks = []
    recorder = null
    stopStream()
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    recording.value = false
    if (disposed) return
    if (blob.size === 0) {
      error.value = '没有录到画面数据'
      return
    }
    lastBlob = blob
    resultSize.value = blob.size
    previewUrl.value = URL.createObjectURL(blob)
  }
  active.start(1000)
  recording.value = true
  elapsed.value = 0
  timer = setInterval(() => {
    elapsed.value += 1
  }, 1000)
}

function stopRecording(): void {
  const active = recorder
  if (!active || active.state === 'inactive') return
  active.stop()
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取录屏数据失败'))
    reader.onload = () => {
      const text = String(reader.result ?? '')
      const comma = text.indexOf(',')
      resolve(comma >= 0 ? text.slice(comma + 1) : text)
    }
    reader.readAsDataURL(blob)
  })
}

async function saveRecording(): Promise<void> {
  const blob = lastBlob
  if (!blob || saving.value) return
  clearMessages()
  if (blob.size > MAX_SAVE_BYTES) {
    error.value = `录屏超过 ${Math.round(MAX_SAVE_BYTES / 1024 / 1024)} MB，请分段录制`
    return
  }
  saving.value = true
  try {
    const base64 = await blobToBase64(blob)
    const result = await window.toolset.recordSave({ base64 })
    if (!result.ok) {
      error.value = result.error
      return
    }
    if (result.data.saved) {
      notice.value = `已保存到 ${result.data.path}（${formatSize(result.data.size)}）`
    }
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : '保存录屏失败'
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void loadSources()
})

onUnmounted(() => {
  disposed = true
  if (timer) clearInterval(timer)
  timer = undefined
  const active = recorder
  recorder = null
  if (active && active.state !== 'inactive') active.stop()
  stopStream()
  clearPreview()
})
</script>

<template>
  <section class="page rec-page">
    <PageHead
      icon="record"
      title="屏幕录制"
      sub="选一个屏幕或窗口录成 webm 视频；停录后先本地预览，确认再保存到文件。"
    >
      <template #actions>
        <button
          class="ghost"
          type="button"
          :disabled="loadingSources || recording"
          @click="loadSources"
        >
          {{ loadingSources ? '刷新中' : '刷新来源' }}
        </button>
        <button
          v-if="!recording"
          class="ghost primary"
          type="button"
          :disabled="!selected"
          @click="startRecording"
        >
          开始录制
        </button>
        <button v-else class="ghost danger" type="button" @click="stopRecording">
          停止录制（{{ elapsedLabel }}）
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <div class="toolbar">
      <label class="checkline">
        <span>录制码率</span>
        <select v-model="quality" :disabled="recording" title="视频码率">
          <option v-for="item in BITRATES" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </label>
    </div>

    <p v-if="recording" class="notice loading-line">
      <span class="rec-dot" aria-hidden="true" />
      正在录制 · {{ elapsedLabel }} · 可最小化本窗口继续录
    </p>

    <template v-if="!recording">
      <div v-if="loadingSources && sources.length === 0" class="empty loading-line">
        <span class="spinner" aria-hidden="true" />
        正在读取屏幕与窗口…
      </div>
      <p v-else-if="sources.length === 0" class="empty">
        没有可录制的屏幕或窗口。点右上角「刷新来源」重试。
      </p>
      <template v-else>
        <p class="rec-group">屏幕</p>
        <div class="rec-grid">
          <button
            v-for="item in screenSources"
            :key="item.id"
            type="button"
            class="rec-source"
            :class="{ 'is-on': item.id === selectedId }"
            :title="item.name"
            @click="pickSource(item)"
          >
            <img v-if="item.thumbnail" class="rec-thumb" :src="item.thumbnail" alt="" />
            <span v-else class="rec-thumb rec-thumb-empty">无预览</span>
            <span class="rec-name">{{ item.name }}</span>
          </button>
        </div>
        <template v-if="windowSources.length > 0">
          <p class="rec-group">窗口</p>
          <div class="rec-grid">
            <button
              v-for="item in windowSources"
              :key="item.id"
              type="button"
              class="rec-source"
              :class="{ 'is-on': item.id === selectedId }"
              :title="item.name"
              @click="pickSource(item)"
            >
              <img v-if="item.thumbnail" class="rec-thumb" :src="item.thumbnail" alt="" />
              <span v-else class="rec-thumb rec-thumb-empty">无预览</span>
              <span class="rec-name">{{ item.name }}</span>
            </button>
          </div>
        </template>
      </template>

      <div v-if="previewUrl" class="rec-result">
        <div class="rec-result-head">
          <b>录制完成</b>
          <span v-if="resultSize !== null" class="meta">{{ formatSize(resultSize) }}</span>
          <span class="grow" />
          <button class="ghost primary" type="button" :disabled="saving" @click="saveRecording">
            {{ saving ? '保存中…' : '保存到文件…' }}
          </button>
          <button class="ghost" type="button" :disabled="saving" @click="clearPreview">丢弃</button>
        </div>
        <video class="rec-video" :src="previewUrl" controls playsinline />
      </div>
    </template>
  </section>
</template>

<style scoped>
.rec-page {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.rec-group {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: var(--fs-meta);
  font-weight: 600;
}

.rec-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 8px;
}

.rec-source {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  background: var(--bg-2);
  color: var(--ink);
  text-align: left;
  transition:
    border-color 0.1s,
    background 0.1s;
}

.rec-source:hover {
  background: var(--bg-hover);
}

.rec-source.is-on {
  border-color: var(--accent);
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.rec-thumb {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: var(--radius-ctl);
  background: var(--bg-1);
  object-fit: cover;
}

.rec-thumb-empty {
  display: grid;
  place-items: center;
  color: var(--dim);
  font-size: var(--fs-caption);
}

.rec-name {
  overflow: hidden;
  font-size: var(--fs-meta);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rec-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--danger);
}

.rec-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  background: var(--bg-2);
}

.rec-result-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-ctl);
  color: var(--ink);
}

.rec-result-head .meta {
  color: var(--dim);
  font-size: var(--fs-meta);
}

.rec-video {
  width: 100%;
  max-height: 420px;
  border-radius: var(--radius-ctl);
  background: #000;
}
</style>
