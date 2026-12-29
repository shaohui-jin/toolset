<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import type { HealthItem, HealthLevel, HealthReport } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'
import { OpenToolKey } from '../tools/nav'

/**
 * 环境体检。
 *
 * 只读：主进程把 Node、Git、代理、证书、残留、磁盘与索引各查一遍，
 * 这里只负责把结果按严重程度排好。不自动修任何东西 ——
 * 能跳去对应工具页的给按钮，能敲命令的给可复制的命令。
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

onMounted(() => {
  void run()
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
      sub="只读诊断。把 Node、Git、PATH、代理、证书、残留、磁盘与索引收成一页，回答这台机器能不能直接干活。"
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
</style>
