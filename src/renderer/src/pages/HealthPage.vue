<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import type {
  HealthDiffEntry,
  HealthItem,
  HealthLevel,
  HealthReport,
  HealthSnapshotDiff,
  HealthSnapshotSummary
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey } from '../tools/nav'

/**
 * 环境体检。
 *
 * 只读：主进程把 Node、Git、代理、证书、残留、磁盘与索引各查一遍，
 * 这里只负责把结果按严重程度排好。不自动修任何东西 ——
 * 能跳去对应工具页的给按钮，能敲命令的给可复制的命令。
 *
 * 快照对比：把当前环境保存成快照（最近 20 份，落盘到 userData），
 * 之后可随时与实时环境对比，变差的排最前，回答「昨天还好，今天坏了什么」。
 */

const openTool = inject(OpenToolKey, null)

const report = ref<HealthReport | null>(null)
const loading = ref(true)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const snapshotBusy = ref(false)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

const LEVEL_TEXT: Record<HealthLevel, string> = {
  ok: '通过',
  warn: '警告',
  error: '问题',
  unknown: '未知'
}

const checkedLabel = computed(() => (report.value ? timeLabel(report.value.checkedAt, false) : '—'))

function showNotice(text: string): void {
  if (noticeTimer) clearTimeout(noticeTimer)
  notice.value = text
  noticeTimer = setTimeout(() => {
    notice.value = null
    noticeTimer = null
  }, 1800)
}

async function run(): Promise<void> {
  loading.value = true
  error.value = null
  const result = await window.toolset.healthCheck()
  loading.value = false
  if (result.ok) report.value = result.data
  else error.value = result.error
}

async function copyCommand(item: HealthItem): Promise<void> {
  if (!item.command) return
  const result = await window.toolset.copyText(item.command)
  if (result.ok) showNotice('已复制修复命令')
  else error.value = result.error
}

function go(item: HealthItem): void {
  if (item.toolId && openTool) openTool(item.toolId, item.toolParams ?? undefined)
}

function timeLabel(at: number, withDate: boolean): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  if (!withDate) return time
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
}

/** 把报告拼成一份能直接贴到群里求助的 Markdown。 */
function reportMarkdown(value: HealthReport): string {
  const lines: string[] = []
  lines.push(`# 环境体检报告（${timeLabel(value.checkedAt, true)}）`, '')
  lines.push(
    `通过 ${value.counts.ok} · 警告 ${value.counts.warn} · 问题 ${value.counts.error} · 未知 ${value.counts.unknown}`,
    ''
  )
  for (const item of value.items) {
    lines.push(`## [${LEVEL_TEXT[item.level]}] ${item.title}`)
    lines.push(item.summary)
    if (item.detail) {
      for (const row of item.detail.split('\n')) lines.push(`- ${row}`)
    }
    if (item.command) {
      lines.push('', '```', item.command, '```')
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

async function copyReport(): Promise<void> {
  if (!report.value) return
  error.value = null
  const result = await window.toolset.copyText(reportMarkdown(report.value))
  if (result.ok) showNotice('已复制 Markdown 报告')
  else error.value = result.error
}

/** 导出开发环境快照（Markdown 文件）：运行时、PATH、代理、全局包与体检摘要。 */
async function exportSnapshot(): Promise<void> {
  if (!report.value || snapshotBusy.value) return
  error.value = null
  snapshotBusy.value = true
  try {
    const result = await window.toolset.healthSnapshot()
    if (!result.ok) {
      error.value = result.error
      return
    }
    const now = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
    const saved = await window.toolset.saveTextFile({
      name: `环境快照-${stamp}.md`,
      content: result.data,
      filterName: 'Markdown',
      extensions: ['md']
    })
    if (!saved.ok) {
      error.value = saved.error
      return
    }
    if (saved.data.saved) showNotice(`已保存到 ${saved.data.path}`)
  } finally {
    snapshotBusy.value = false
  }
}

/* ---------- 环境快照：保存、列表、与当前实时环境对比 ---------- */

const snapshots = ref<HealthSnapshotSummary[]>([])
const snapError = ref<string | null>(null)
const savingSnapshot = ref(false)
const diffBusy = ref(false)
const diffBaselineId = ref<string | null>(null)
const diff = ref<HealthSnapshotDiff | null>(null)

function diffBadge(entry: HealthDiffEntry): string {
  if (entry.direction === 'worse') return '变差'
  if (entry.direction === 'better') return '变好'
  if (entry.kind === 'added') return '新增'
  if (entry.kind === 'removed') return '移除'
  return '变化'
}

async function loadSnapshots(): Promise<void> {
  const result = await window.toolset.healthSnapshots()
  if (result.ok) snapshots.value = result.data
  else snapError.value = result.error
}

async function saveCurrentSnapshot(): Promise<void> {
  if (savingSnapshot.value) return
  savingSnapshot.value = true
  snapError.value = null
  try {
    const result = await window.toolset.healthSnapshotSave()
    if (!result.ok) {
      snapError.value = result.error
      return
    }
    snapshots.value = result.data
    showNotice('已保存当前环境快照')
  } finally {
    savingSnapshot.value = false
  }
}

async function compareSnapshot(id: string): Promise<void> {
  if (diffBusy.value) return
  diffBusy.value = true
  diffBaselineId.value = id
  snapError.value = null
  try {
    const result = await window.toolset.healthSnapshotDiff(id)
    if (!result.ok) {
      snapError.value = result.error
      return
    }
    diff.value = result.data
  } finally {
    diffBusy.value = false
  }
}

async function removeSnapshot(id: string): Promise<void> {
  if (savingSnapshot.value) return
  snapError.value = null
  const result = await window.toolset.healthSnapshotRemove(id)
  if (!result.ok) {
    snapError.value = result.error
    return
  }
  snapshots.value = result.data
  if (diff.value && (diff.value.baseline.id === id || diff.value.current?.id === id)) {
    diff.value = null
    diffBaselineId.value = null
  }
}

onMounted(() => {
  void run()
  void loadSnapshots()
})

onUnmounted(() => {
  if (noticeTimer) clearTimeout(noticeTimer)
})
</script>

<template>
  <section class="page health-page">
    <PageHead
      icon="health"
      title="环境体检"
      sub="只读诊断。把 Node、Git、PATH、代理、证书、残留、磁盘与索引收成一页，回答这台机器能不能直接干活。可保存环境快照并与当前对比，看「昨天还好，今天坏了什么」。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="!report" @click="copyReport">
          复制报告
        </button>
        <button
          class="ghost"
          type="button"
          :disabled="!report || snapshotBusy"
          @click="exportSnapshot"
        >
          {{ snapshotBusy ? '生成中…' : '导出快照' }}
        </button>
        <button class="ghost" type="button" :disabled="loading" @click="run">
          {{ loading ? '检查中' : '重新体检' }}
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <template v-if="report">
      <div class="facts">
        <div class="fact">
          通过<b>{{ report.counts.ok }}</b>
        </div>
        <div class="fact">
          警告<b class="warn">{{ report.counts.warn }}</b>
        </div>
        <div class="fact">
          问题<b class="danger">{{ report.counts.error }}</b>
        </div>
        <div class="fact">
          未知<b>{{ report.counts.unknown }}</b>
        </div>
        <div class="fact">
          检查于<b>{{ checkedLabel }}</b>
        </div>
      </div>

      <p v-if="loading" class="notice loading-line">
        <span class="spinner" aria-hidden="true" />
        正在重新检查本机，需要几秒
      </p>

      <div class="health-list">
        <div v-for="item in report.items" :key="item.id" class="health-item" :class="item.level">
          <span class="health-pill" :class="item.level">{{ LEVEL_TEXT[item.level] }}</span>
          <div class="health-main">
            <div class="health-head">
              <b>{{ item.title }}</b>
              <span class="health-summary">{{ item.summary }}</span>
            </div>
            <pre v-if="item.detail" class="health-detail">{{ item.detail }}</pre>
          </div>
          <div v-if="item.toolId || item.command" class="health-acts">
            <button
              v-if="item.command"
              class="ghost"
              type="button"
              title="复制修复命令"
              @click="copyCommand(item)"
            >
              复制命令
            </button>
            <button
              v-if="item.toolId && item.level !== 'ok'"
              class="ghost"
              type="button"
              @click="go(item)"
            >
              去处理
            </button>
          </div>
        </div>
      </div>
      <div class="snap-panel">
        <div class="snap-head">
          <div class="snap-head-text">
            <b>环境快照对比</b>
            <span class="snap-sub"
              >保存当前环境，之后与实时状态对比，回答「昨天还好，今天坏了什么」；只保留最近 20
              份，只读采集、不改系统。</span
            >
          </div>
          <button
            class="ghost"
            type="button"
            :disabled="savingSnapshot || loading"
            @click="saveCurrentSnapshot"
          >
            {{ savingSnapshot ? '保存中…' : '保存当前快照' }}
          </button>
        </div>

        <p v-if="snapError" class="notice danger">{{ snapError }}</p>
        <p v-if="snapshots.length === 0" class="empty">还没有保存过快照</p>
        <div v-else class="snap-list">
          <div
            v-for="snap in snapshots"
            :key="snap.id"
            class="snap-row"
            :class="{ active: diffBaselineId === snap.id }"
          >
            <div class="snap-main">
              <b>{{ timeLabel(snap.at, true) }}</b>
              <span class="snap-meta">
                <template v-if="snap.counts"
                  >通过 {{ snap.counts.ok }} · 警告 {{ snap.counts.warn }} · 问题
                  {{ snap.counts.error }} · 未知 {{ snap.counts.unknown }}</template
                >
                <template v-else>未执行体检</template>
                · Node {{ snap.nodeCurrent || '未检测到' }}
                <template v-if="snap.gitVersion"> · {{ snap.gitVersion }}</template>
              </span>
            </div>
            <div class="snap-acts">
              <button
                class="ghost"
                type="button"
                :disabled="diffBusy"
                @click="compareSnapshot(snap.id)"
              >
                {{ diffBusy && diffBaselineId === snap.id ? '对比中…' : '对比当前' }}
              </button>
              <button
                class="ghost"
                type="button"
                :disabled="savingSnapshot"
                @click="removeSnapshot(snap.id)"
              >
                删除
              </button>
            </div>
          </div>
        </div>

        <div v-if="diff" class="snap-diff">
          <div class="snap-diff-head">
            <b>对比结果</b>
            <span class="snap-meta">
              {{ timeLabel(diff.baseline.at, true) }} →
              {{
                diff.current
                  ? timeLabel(diff.current.at, true)
                  : `当前（${timeLabel(diff.currentAt, true)}）`
              }}
            </span>
            <span class="snap-summary">
              <span class="diff-badge worse">变差 {{ diff.summary.worse }}</span>
              <span class="diff-badge better">变好 {{ diff.summary.better }}</span>
              <span class="diff-badge neutral">其他变化 {{ diff.summary.neutral }}</span>
            </span>
          </div>
          <p v-if="diff.entries.length === 0" class="empty">与这份快照相比没有变化</p>
          <ul v-else class="snap-entries">
            <li
              v-for="(entry, index) in diff.entries"
              :key="`${index}-${entry.label}`"
              class="snap-entry"
              :class="entry.direction"
            >
              <span class="diff-badge" :class="entry.direction">{{ diffBadge(entry) }}</span>
              <div class="snap-entry-main">
                <div class="snap-entry-title">{{ entry.section }} · {{ entry.label }}</div>
                <div class="snap-entry-change">
                  <span class="snap-before">{{ entry.before }}</span>
                  <span class="snap-arrow">→</span>
                  <span class="snap-after">{{ entry.after }}</span>
                </div>
              </div>
            </li>
          </ul>
        </div>
      </div>
    </template>

    <p v-else-if="loading" class="empty loading-line health-loading">
      <span class="spinner" aria-hidden="true" />
      正在检查本机，需要几秒…
    </p>
  </section>
</template>

<style scoped>
.health-page {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.fact b.warn {
  color: var(--warn);
}

.fact b.danger {
  color: var(--danger);
}

.health-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
}

.health-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-2);
}

.health-item.warn {
  border-left: 2px solid var(--warn);
}

.health-item.error {
  border-left: 2px solid var(--danger);
}

.health-pill {
  flex: none;
  min-width: 40px;
  height: 20px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: var(--fs-meta);
  line-height: 20px;
  text-align: center;
  white-space: nowrap;
}

.health-pill.ok {
  background: var(--ok-soft);
  color: var(--ok);
}

.health-pill.warn {
  background: var(--warn-soft);
  color: var(--warn);
}

.health-pill.error {
  background: var(--danger-soft);
  color: var(--danger);
}

.health-pill.unknown {
  background: var(--bg-hover);
  color: var(--muted);
}

.health-main {
  flex: 1;
  min-width: 0;
}

.health-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
}

.health-head b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.health-summary {
  color: var(--muted);
  font-size: var(--fs-body);
  line-height: 18px;
}

.health-detail {
  margin: 4px 0 0;
  color: var(--faint);
  font-family: inherit;
  font-size: var(--fs-meta);
  line-height: 17px;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}

.health-acts {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

.health-loading {
  justify-content: center;
  margin-top: 24px;
}

/* ---------- 环境快照对比 ---------- */

.snap-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 14px;
  padding: 12px;
  border: 1px solid var(--line-1);
  border-radius: 8px;
  background: var(--bg-2);
}

.snap-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.snap-head-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.snap-head-text b {
  color: var(--ink);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.snap-sub,
.snap-meta {
  color: var(--muted);
  font-size: var(--fs-meta);
  line-height: 17px;
}

.snap-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.snap-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 9px;
  border: 1px solid var(--line-1);
  border-radius: 6px;
  background: var(--bg-1);
}

.snap-row.active {
  border-color: var(--accent, var(--ink));
}

.snap-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.snap-main b {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 600;
}

.snap-acts {
  display: flex;
  flex: none;
  gap: 6px;
}

.snap-diff {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line-1);
}

.snap-diff-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.snap-diff-head b {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 600;
}

.snap-summary {
  display: flex;
  gap: 6px;
  margin-left: auto;
}

.diff-badge {
  flex: none;
  display: inline-block;
  min-width: 36px;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: var(--fs-meta);
  line-height: 17px;
  text-align: center;
  white-space: nowrap;
}

.diff-badge.worse {
  background: var(--danger-soft);
  color: var(--danger);
}

.diff-badge.better {
  background: var(--ok-soft);
  color: var(--ok);
}

.diff-badge.neutral {
  background: var(--bg-hover);
  color: var(--muted);
}

.snap-entries {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.snap-entry {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--line-1);
  border-radius: 6px;
  background: var(--bg-1);
}

.snap-entry.worse {
  border-left: 2px solid var(--danger);
}

.snap-entry.better {
  border-left: 2px solid var(--ok);
}

.snap-entry-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.snap-entry-title {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 600;
  word-break: break-all;
}

.snap-entry-change {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  color: var(--faint);
  font-size: var(--fs-meta);
  line-height: 17px;
  word-break: break-all;
  user-select: text;
}

.snap-before {
  color: var(--muted);
}

.snap-arrow {
  color: var(--faint);
}

.snap-after {
  color: var(--ink);
}
</style>
