<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type {
  DesktopBoxState,
  DesktopCategory,
  DesktopMove,
  DesktopOrganizeConfig,
  DesktopOverview,
  DesktopPlan,
  DesktopRuleCategory,
  DesktopRules
} from '../../../shared/contract'
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  DEFAULT_RULES,
  RULE_CATEGORIES
} from '../../../shared/desktop-organize'
import PageHead from '../components/PageHead.vue'

/**
 * 桌面整理：悬浮收纳盒（多分区）开关 + 桌面散落文件一键归类。
 *
 * 不做应用内文件看板：看板交给桌面上的悬浮小窗。这里保留两个入口：
 * 显示 / 隐藏收纳盒；预览并一键整理桌面散落文件（可改整理目录与分类规则、可逐次撤销）。
 */

interface PlanGroup {
  category: DesktopCategory
  label: string
  moves: DesktopMove[]
}

const overview = ref<DesktopOverview | null>(null)
const box = ref<DesktopBoxState | null>(null)
const config = ref<DesktopOrganizeConfig | null>(null)
const ruleDrafts = ref<Record<DesktopRuleCategory, string>>({
  image: DEFAULT_RULES.image.join(' '),
  document: DEFAULT_RULES.document.join(' '),
  archive: DEFAULT_RULES.archive.join(' '),
  installer: DEFAULT_RULES.installer.join(' '),
  media: DEFAULT_RULES.media.join(' ')
})

const loading = ref(false)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const plan = ref<DesktopPlan | null>(null)
const planning = ref(false)
const applying = ref(false)
const undoPrompt = ref(false)
const undoing = ref(false)
const boxBusy = ref(false)
const configBusy = ref(false)

const runs = computed(() => overview.value?.runs ?? [])
const lastRun = computed(() => runs.value[0] ?? null)

const boxStatusText = computed(() => {
  const current = box.value
  if (!current) return ''
  if (!current.visible) return '已隐藏'
  const total = current.partitions.reduce((sum, partition) => sum + partition.items.length, 0)
  return `显示中 · ${current.partitions.length} 个分区 · ${total} 个条目`
})

const planGroups = computed<PlanGroup[]>(() => {
  const current = plan.value
  if (!current) return []
  const groups: PlanGroup[] = []
  for (const category of CATEGORY_ORDER) {
    const moves = current.moves.filter((move) => move.category === category)
    if (moves.length > 0) {
      groups.push({ category, label: CATEGORY_LABELS[category], moves })
    }
  }
  return groups
})

const lastRunText = computed(() => {
  const run = lastRun.value
  return run ? `${shortTime(run.at)} · ${run.count} 个文件` : '还没有整理记录'
})

function clearMessages(): void {
  error.value = null
  notice.value = null
}

function fillRuleDrafts(rules: DesktopRules): void {
  const next = {} as Record<DesktopRuleCategory, string>
  for (const category of RULE_CATEGORIES) {
    next[category] = (rules[category] ?? DEFAULT_RULES[category]).join(' ')
  }
  ruleDrafts.value = next
}

function parseRuleDrafts(): DesktopRules {
  const rules = {} as DesktopRules
  for (const category of RULE_CATEGORIES) {
    const raw = ruleDrafts.value[category] ?? ''
    const list = raw
      .split(/[\s,，;；]+/)
      .map((item) => item.trim().replace(/^\.+/, '').toLowerCase())
      .filter(Boolean)
    rules[category] = list.length > 0 ? list : [...DEFAULT_RULES[category]]
  }
  return rules
}

async function load(): Promise<void> {
  loading.value = true
  const [overviewResult, boxResult, configResult] = await Promise.all([
    window.toolset.desktopOverview(),
    window.toolset.desktopBoxState(),
    window.toolset.desktopConfigGet()
  ])
  loading.value = false
  if (overviewResult.ok) overview.value = overviewResult.data
  else error.value = overviewResult.error
  if (boxResult.ok) box.value = boxResult.data
  if (configResult.ok) {
    config.value = configResult.data
    fillRuleDrafts(configResult.data.rules)
  } else {
    error.value = configResult.error
  }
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

/* ---------- 整理设置（目标目录 + 分类规则） ---------- */

/** 转成纯对象再走 IPC：Vue 响应式代理不能直接结构化克隆（会抛 An object could not be cloned）。 */
function plainConfig(next: DesktopOrganizeConfig): DesktopOrganizeConfig {
  const rules = {} as DesktopRules
  for (const category of RULE_CATEGORIES) {
    rules[category] = [...(next.rules[category] ?? DEFAULT_RULES[category])]
  }
  return { targetDir: next.targetDir, rules }
}

async function saveConfig(next: DesktopOrganizeConfig, message: string): Promise<boolean> {
  if (configBusy.value) return false
  configBusy.value = true
  clearMessages()
  let result: Awaited<ReturnType<typeof window.toolset.desktopConfigSet>>
  try {
    result = await window.toolset.desktopConfigSet(plainConfig(next))
  } catch (cause) {
    configBusy.value = false
    error.value = `保存设置失败：${cause instanceof Error ? cause.message : String(cause)}`
    return false
  }
  configBusy.value = false
  if (!result.ok) {
    error.value = result.error
    return false
  }
  config.value = result.data.config
  fillRuleDrafts(result.data.config.rules)
  plan.value = null
  const notes = [message]
  if (result.data.relocated > 0) {
    notes.push(`已迁移 ${result.data.relocated} 个收纳条目到新目录`)
  }
  notice.value = notes.join('，')
  if (result.data.relocateFailed.length > 0) {
    const detail = result.data.relocateFailed
      .map((item) => `${item.name}（${item.error}）`)
      .join('、')
    error.value = `${result.data.relocateFailed.length} 个条目未能迁移（仍保留在原位置）：${detail}`
  }
  await load()
  return true
}

async function pickTargetDir(): Promise<void> {
  if (!config.value || configBusy.value) return
  clearMessages()
  const picked = await window.toolset.desktopPickOrganizeDir()
  if (!picked.ok) {
    error.value = picked.error
    return
  }
  if (!picked.data) return
  await saveConfig({ targetDir: picked.data, rules: config.value.rules }, '整理目录已更新')
}

async function resetTargetDir(): Promise<void> {
  if (!config.value) return
  await saveConfig({ targetDir: null, rules: config.value.rules }, '已恢复默认整理目录')
}

async function saveRules(): Promise<void> {
  if (!config.value) return
  await saveConfig(
    { targetDir: config.value.targetDir, rules: parseRuleDrafts() },
    '分类规则已保存'
  )
}

function resetRuleDrafts(): void {
  fillRuleDrafts(DEFAULT_RULES)
  notice.value = '已填入默认规则，点「保存规则」生效'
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

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="page desk-page">
    <PageHead
      icon="desktop"
      title="桌面整理"
      sub="多分区悬浮收纳盒放常用文件；桌面散落文件可一键归类，先预览再移动，可逐次撤销。"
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
        <span class="desk-meta">{{ boxStatusText }}</span>
        <span class="desk-grow" />
        <button class="ghost primary" type="button" :disabled="boxBusy" @click="toggleBox">
          {{ box?.visible ? '隐藏收纳盒' : '显示收纳盒' }}
        </button>
      </div>
      <p class="desk-desc">
        独立的置顶小窗：拖入文件、文件夹或快捷方式即可添加到分区。快捷方式只记录目标；文件夹与普通文件移入「整理设置」目标目录里按分区名建的子目录，桌面原件可以放心清理。双击打开，右键或
        ⋯
        可重命名、定位、复制路径、移到其它分区、移出盒子；支持拖拽排序、分区改名/删除、折叠与置顶，×
        只是隐藏。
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
          :disabled="!lastRun || undoing || applying"
          @click="openUndo"
        >
          {{ undoing ? '撤销中…' : '撤销上次整理' }}
        </button>
      </div>

      <p class="desk-desc">
        把桌面根目录的散落文件按类型移到
        <code>{{ overview?.organizeRoot || '桌面\\整理' }}\类别\</code>
        （图片、文档、压缩包、安装包、音视频、其他）；文件夹、快捷方式与隐藏/系统文件不动，重名自动加
        <code> (2)</code>，可先预览确认，支持逐次撤销。
      </p>

      <div v-if="plan" class="desk-panel">
        <div class="desk-panel-head">
          <b>将移动 {{ plan.moves.length }} 个文件</b>
          <span class="desk-meta"> 到 {{ overview?.organizeRoot }} · 确认后才会写入磁盘 </span>
        </div>
        <div class="desk-moves">
          <template v-for="group in planGroups" :key="group.category">
            <div class="desk-group-head">{{ group.label }} · {{ group.moves.length }} 个</div>
            <div
              v-for="move in group.moves"
              :key="move.from"
              class="desk-move"
              :title="`${move.from}\n→ ${move.to}`"
            >
              <span class="desk-move-name">{{ moveName(move.from) }}</span>
              <span class="desk-arrow">→</span>
              <span class="desk-move-to">{{ moveName(move.to) }}</span>
            </div>
          </template>
        </div>
        <details v-if="plan.skipped.length" class="desk-skipped">
          <summary>另有 {{ plan.skipped.length }} 个条目不移动（展开看原因）</summary>
          <div class="desk-skipped-list">
            <div v-for="item in plan.skipped" :key="item.name" class="desk-skipped-row">
              <span class="desk-skipped-name">{{ item.name }}</span>
              <span class="desk-skipped-reason">{{ item.reason }}</span>
            </div>
          </div>
        </details>
        <div class="desk-panel-acts">
          <button class="ghost primary" type="button" :disabled="applying" @click="applyPlan">
            {{ applying ? '移动中…' : '确认移动' }}
          </button>
          <button class="ghost" type="button" :disabled="applying" @click="cancelPlan">取消</button>
        </div>
      </div>

      <div v-if="undoPrompt && lastRun" class="desk-panel">
        <div class="desk-panel-head">
          <b>撤销上次整理</b>
          <span class="desk-meta">{{ lastRunText }}</span>
        </div>
        <p class="desk-desc">
          将把上次整理的 {{ lastRun.count }}
          个文件移回桌面原位；原位已被占用或文件已不在整理目录的会跳过并列出。撤销后可继续撤销下一条较早的记录。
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

      <div v-if="runs.length > 0" class="desk-history">
        <div class="desk-history-head">
          <b>整理记录</b>
          <span class="desk-meta">共 {{ runs.length }} 次 · 只能从最近一次开始逐次撤销</span>
        </div>
        <div class="desk-history-list">
          <div
            v-for="(run, index) in runs"
            :key="`${run.at}-${index}`"
            class="desk-run"
            :class="{ 'is-latest': index === 0 }"
          >
            <span class="desk-run-time">{{ shortTime(run.at) }}</span>
            <span class="desk-run-count">{{ run.count }} 个文件</span>
            <span class="desk-grow" />
            <span v-if="index === 0" class="desk-tag">最近一次 · 可撤销</span>
            <span v-else class="desk-run-note">先撤销更新的记录后可还原</span>
          </div>
        </div>
      </div>
    </div>

    <div class="desk-card">
      <div class="desk-card-head">
        <b>整理设置</b>
        <span class="desk-meta">悬浮收纳盒与一键整理共用</span>
        <span class="desk-grow" />
      </div>
      <p class="desk-desc">
        悬浮收纳盒按分区名建子目录（<code>{{ overview?.organizeRoot || '桌面\\整理' }}\分区名\</code
        >），一键整理按文件类型建子目录（<code
          >{{ overview?.organizeRoot || '桌面\\整理' }}\类别\</code
        >）；切换目录会迁移已托管的收纳条目。
      </p>

      <template v-if="config">
        <div class="desk-config-row">
          <span class="desk-config-label">目标目录</span>
          <code class="desk-path" :title="overview?.organizeRoot">
            {{ overview?.organizeRoot || config.targetDir || '…' }}
          </code>
          <span v-if="!config.targetDir" class="desk-tag">默认</span>
          <span class="desk-grow" />
          <button class="ghost" type="button" :disabled="configBusy" @click="pickTargetDir">
            选择目录…
          </button>
          <button
            class="ghost"
            type="button"
            :disabled="configBusy || !config.targetDir"
            @click="resetTargetDir"
          >
            恢复默认
          </button>
        </div>
        <p class="desk-skip">以下分类规则仅用于一键整理按文件类型建目录：</p>
        <div class="desk-rules">
          <div v-for="category in RULE_CATEGORIES" :key="category" class="desk-rule-row">
            <span class="desk-rule-label">{{ CATEGORY_LABELS[category] }}</span>
            <input
              v-model="ruleDrafts[category]"
              type="text"
              spellcheck="false"
              :placeholder="`扩展名，空格或逗号分隔（如 ${DEFAULT_RULES[category].slice(0, 3).join(' ')}）`"
            />
          </div>
        </div>
        <div class="desk-panel-acts">
          <button class="ghost primary" type="button" :disabled="configBusy" @click="saveRules">
            保存规则
          </button>
          <button class="ghost" type="button" :disabled="configBusy" @click="resetRuleDrafts">
            恢复默认规则
          </button>
        </div>
      </template>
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

.desk-tag {
  flex: none;
  padding: 1px 6px;
  border-radius: var(--radius-ctl);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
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

.desk-config-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.desk-config-label {
  flex: none;
  color: var(--muted);
  font-size: var(--fs-meta);
}

.desk-path {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  padding: 0 4px;
  overflow: hidden;
  border-radius: var(--radius-ctl);
  background: var(--inline-code-bg);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
  user-select: text;
}

.desk-rules {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.desk-rule-row {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}

.desk-rule-label {
  color: var(--muted);
  font-size: var(--fs-meta);
}

.desk-rule-row input {
  width: 100%;
}

.desk-moves {
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
}

.desk-group-head {
  padding: 4px 8px;
  border-bottom: 1px solid var(--line-1);
  background: var(--bg-1);
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 600;
  line-height: var(--lh-caption);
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

.desk-skipped summary {
  cursor: pointer;
  color: var(--muted);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}

.desk-skipped-list {
  max-height: 140px;
  margin-top: 4px;
  overflow: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
}

.desk-skipped-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 3px 8px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-caption);
  line-height: var(--lh-caption);
}

.desk-skipped-row:last-child {
  border-bottom: 0;
}

.desk-skipped-name {
  flex: 0 1 auto;
  overflow: hidden;
  color: var(--ink);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.desk-skipped-reason {
  flex: 1;
  min-width: 0;
  color: var(--faint);
  text-align: right;
}

.desk-panel-acts {
  display: flex;
  align-items: center;
  gap: 8px;
}

.desk-history {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.desk-history-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  color: var(--ink);
  font-size: var(--fs-ctl);
}

.desk-history-list {
  max-height: 180px;
  overflow: auto;
  border: 1px solid var(--line-1);
  border-radius: var(--radius-ctl);
  background: var(--bg-2);
}

.desk-run {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--line-1);
  font-size: var(--fs-meta);
}

.desk-run:last-child {
  border-bottom: 0;
}

.desk-run-time {
  flex: none;
  color: var(--ink);
}

.desk-run-count {
  flex: none;
  color: var(--muted);
}

.desk-run-note {
  flex: none;
  color: var(--faint);
  font-size: var(--fs-caption);
}
</style>
