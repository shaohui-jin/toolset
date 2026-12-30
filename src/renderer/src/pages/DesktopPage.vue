<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { DesktopBoxState, DesktopOverview, DesktopPlan } from '../../../shared/contract'
import { CATEGORY_LABELS } from '../../../shared/desktop-organize'
import PageHead from '../components/PageHead.vue'

/**
 * 桌面整理：悬浮收纳盒开关 + 桌面散落文件一键归类。
 *
 * 不做应用内文件看板：看板交给桌面上的悬浮小窗。这里只保留两个入口：
 * 显示 / 隐藏收纳盒；预览并一键整理桌面散落文件（可撤销）。
 */

const overview = ref<DesktopOverview | null>(null)
const box = ref<DesktopBoxState | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const plan = ref<DesktopPlan | null>(null)
const planning = ref(false)
const applying = ref(false)
const undoPrompt = ref(false)
const undoing = ref(false)
const boxBusy = ref(false)

function clearMessages(): void {
  error.value = null
  notice.value = null
}

async function load(): Promise<void> {
  loading.value = true
  const [overviewResult, boxResult] = await Promise.all([
    window.toolset.desktopOverview(),
    window.toolset.desktopBoxState()
  ])
  loading.value = false
  if (overviewResult.ok) overview.value = overviewResult.data
  else error.value = overviewResult.error
  if (boxResult.ok) box.value = boxResult.data
}

async function refresh(): Promise<void> {
  clearMessages()
  plan.value = null
  undoPrompt.value = false
  await load()
}

/* ---------- 悬浮收纳盒 ---------- */

async function toggleBox(): Promise<void> {
  if (boxBusy.value) return
  boxBusy.value = true
  clearMessages()
  const wantVisible = !(box.value?.visible ?? false)
  const result = await window.toolset.desktopBoxShow(wantVisible)
  boxBusy.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  box.value = result.data
  notice.value = wantVisible ? '收纳盒已显示：把文件拖进去，双击打开' : '收纳盒已隐藏'
}

/* ---------- 一键整理 ---------- */

async function requestPlan(): Promise<void> {
  if (planning.value || applying.value) return
  clearMessages()
  undoPrompt.value = false
  planning.value = true
  const result = await window.toolset.desktopPlan()
  planning.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  if (result.data.moves.length === 0) {
    notice.value = '桌面上没有可一键整理的散落文件'
    plan.value = null
    return
  }
  plan.value = result.data
}

function cancelPlan(): void {
  plan.value = null
}

function openUndo(): void {
  clearMessages()
  plan.value = null
  undoPrompt.value = true
}

async function applyPlan(): Promise<void> {
  if (applying.value || !plan.value) return
  applying.value = true
  clearMessages()
  const result = await window.toolset.desktopApply()
  applying.value = false
  plan.value = null
  if (!result.ok) {
    error.value = result.error
    return
  }
  const parts = [`已移动 ${result.data.moved} 个文件`]
  if (result.data.failed.length > 0) {
    const detail = result.data.failed.map((item) => `${item.name}（${item.error}）`).join('、')
    parts.push(`${result.data.failed.length} 个失败：${detail}`)
  }
  notice.value = parts.join('，')
  await load()
}

async function undo(): Promise<void> {
  if (undoing.value) return
  undoing.value = true
  clearMessages()
  const result = await window.toolset.desktopUndo()
  undoing.value = false
  undoPrompt.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  const parts = [`已还原 ${result.data.restored} 个文件`]
  if (result.data.skipped.length > 0) {
    const detail = result.data.skipped.map((item) => `${item.name}（${item.reason}）`).join('、')
    parts.push(`${result.data.skipped.length} 个跳过：${detail}`)
  }
  notice.value = parts.join('，')
  await load()
}

function moveName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

function shortTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const lastRunText = computed(() => {
  const last = overview.value?.lastRun
  return last ? `${shortTime(last.at)} · ${last.count} 个文件` : '还没有整理记录'
})

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="page desk-page">
    <PageHead
      icon="desktop"
      title="桌面整理"
      sub="悬浮收纳盒放常用文件；桌面散落文件可一键归类到「桌面\整理\类别」，先预览再移动，可撤销。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="loading" @click="refresh">
          {{ loading ? '刷新中' : '刷新' }}
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <div v-if="overview" class="facts">
      <div class="fact wide">
        桌面<b :title="overview.dir">{{ overview.dir }}</b>
      </div>
      <div class="fact">
        条目<b>{{ overview.total }} 个</b>
      </div>
      <div class="fact">
        可整理<b>{{ overview.movable }} 个</b>
      </div>
      <div class="fact">
        上次整理<b>{{ lastRunText }}</b>
      </div>
    </div>

    <div class="desk-card">
      <div class="desk-card-head">
        <b>悬浮收纳盒</b>
        <span class="desk-meta">
          {{ box?.visible ? `显示中 · ${box.items.length} 个条目` : '已隐藏' }}
        </span>
        <span class="desk-grow" />
        <button class="ghost primary" type="button" :disabled="boxBusy" @click="toggleBox">
          {{ box?.visible ? '隐藏收纳盒' : '显示收纳盒' }}
        </button>
      </div>
      <p class="desk-desc">
        一个独立的置顶小窗：把桌面上的文件、文件夹或快捷方式拖进去，或用小窗底部的按钮添加；双击打开，悬停
        × 移出盒子（不删除文件）。小窗可拖动、缩放、折叠与置顶切换；×
        只是隐藏，可从本页再次显示。只保存路径引用，不移动原文件。
      </p>
    </div>

    <div class="desk-card">
      <div class="desk-card-head">
        <b>一键整理</b>
        <span v-if="overview" class="desk-meta">
          可整理 {{ overview.movable }} / {{ overview.total }} 个条目
        </span>
        <span class="desk-grow" />
        <button
          class="ghost primary"
          type="button"
          :disabled="!overview || overview.movable === 0 || planning || applying"
          @click="requestPlan"
        >
          {{ planning ? '生成预览中…' : '预览并整理' }}
        </button>
        <button
          class="ghost"
          type="button"
          :disabled="!overview?.lastRun || undoing || applying"
          @click="openUndo"
        >
          {{ undoing ? '撤销中…' : '撤销上次整理' }}
        </button>
      </div>

      <p class="desk-desc">
        会把桌面根目录的散落文件按类型移到
        <code>{{ overview?.organizeRoot || '桌面\\整理' }}\类别\</code>
        （图片、文档、压缩包、安装包、音视频、其他）。文件夹、快捷方式与隐藏/系统文件不动；重名自动加
        <code> (2)</code>，绝不覆盖；不删除任何文件。整理记录保留最近 10 次。
      </p>

      <div v-if="plan" class="desk-panel">
        <div class="desk-panel-head">
          <b>将移动 {{ plan.moves.length }} 个文件</b>
          <span class="desk-meta">确认后才会写入磁盘</span>
        </div>
        <div class="desk-moves">
          <div
            v-for="move in plan.moves"
            :key="move.from"
            class="desk-move"
            :title="`${move.from}\n→ ${move.to}`"
          >
            <span class="desk-move-name">{{ moveName(move.from) }}</span>
            <span class="desk-arrow">→</span>
            <span class="desk-move-to">
              {{ CATEGORY_LABELS[move.category] }} / {{ moveName(move.to) }}
            </span>
          </div>
        </div>
        <p v-if="plan.skipped.length" class="desk-skip">
          另有 {{ plan.skipped.length }} 个条目不移动：{{
            plan.skipped.map((item) => item.name).join('、')
          }}
        </p>
        <div class="desk-panel-acts">
          <button class="ghost primary" type="button" :disabled="applying" @click="applyPlan">
            {{ applying ? '移动中…' : '确认移动' }}
          </button>
          <button class="ghost" type="button" :disabled="applying" @click="cancelPlan">取消</button>
        </div>
      </div>

      <div v-if="undoPrompt && overview?.lastRun" class="desk-panel">
        <div class="desk-panel-head">
          <b>撤销上次整理</b>
          <span class="desk-meta">{{ lastRunText }}</span>
        </div>
        <p class="desk-desc">
          将把上次整理的
          {{ overview.lastRun.count }}
          个文件移回桌面原位；原位已被占用或文件已不在整理目录的会跳过并列出。
        </p>
        <div class="desk-panel-acts">
          <button class="ghost primary" type="button" :disabled="undoing" @click="undo">
            {{ undoing ? '还原中…' : '确认撤销' }}
          </button>
          <button class="ghost" type="button" :disabled="undoing" @click="undoPrompt = false">
            取消
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.desk-page {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.desk-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-card);
  background: var(--bg-2);
}

.desk-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  color: var(--ink);
  font-size: var(--fs-title);
}

.desk-card-head b {
  font-weight: 600;
}

.desk-meta {
  color: var(--faint);
  font-size: var(--fs-meta);
  font-weight: 400;
}

.desk-grow {
  flex: 1;
}

.desk-desc {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 18px;
}

.desk-desc code {
  padding: 0 4px;
  border-radius: var(--radius-ctl);
  background: var(--inline-code-bg);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
}

.desk-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--accent-line);
  border-radius: var(--radius-card);
  background: var(--accent-soft);
}

.desk-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  color: var(--ink);
  font-size: var(--fs-ctl);
}

.desk-moves {
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
}

.desk-move {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-meta);
}

.desk-move:last-child {
  border-bottom: 0;
}

.desk-move-name {
  flex: 0 1 auto;
  overflow: hidden;
  color: var(--ink);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.desk-arrow {
  flex: none;
  color: var(--dim);
}

.desk-move-to {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--accent);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.desk-skip {
  margin: 0;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: 16px;
  word-break: break-word;
}

.desk-panel-acts {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
