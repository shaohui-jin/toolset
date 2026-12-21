<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { HostsProfile, HostsSnapshot } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * hosts 速查与切换。
 *
 * 布局是左列表 + 右详情（主从双栏）：
 *   左列挑方案，右栏看当前托管块、编辑、以及块外的其他内容。
 *
 * 两个刻意的取舍：
 *   1. 编辑区默认收起。新建/改映射是低频操作，常驻展开会占掉四成高度，
 *      把最该看的托管块和 hosts 预览挤到屏幕外 —— 上一版就是这样。
 *   2. 选中只看，应用才写。点方案不会触发 UAC，写盘必须人明确点「应用」。
 */

const snapshot = ref<HostsSnapshot | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)

/** 左列选中的方案 id。null 表示「新建」或还没选。 */
const selectedId = ref<string | null>(null)
/** 编辑区是否展开。 */
const editingOpen = ref(false)
const editingId = ref<string>('')
const nameInput = ref('')
const entriesInput = ref('')

const profiles = computed(() => snapshot.value?.profiles ?? [])

/** 右栏显示哪个方案。选中项被删或没选时落到已应用的那个，其次第一个。 */
const current = computed<HostsProfile | null>(() => {
  const list = profiles.value
  if (list.length === 0) return null
  const picked = list.find((item) => item.id === selectedId.value)
  if (picked) return picked
  const applied = list.find((item) => item.id === snapshot.value?.appliedProfileId)
  return applied ?? list[0]!
})

const editing = computed(() => Boolean(editingId.value))

/** 当前方案的条目，供预览用。 */
const currentEntries = computed(() => current.value?.entries ?? [])

/**
 * diff 视图的每一行。
 *
 * 不再把 hosts 拆成「当前托管块 / 应用后 / 其他内容」三块让人脑内拼接，
 * 而是拼出整份文件，逐行标出状态：
 *   own    这行属于本工具的托管块
 *   state  same 不变 / add 应用后新增 / del 应用后删除
 *   kind   comment 注释 / entry 映射 / marker 标记行 / blank 空行
 *
 * 行号是「应用后」的编号 —— 因为右侧看的是改动结果，行号要能对上未来那份文件。
 * 删除行不占号，用前一个号，视觉上和 git diff 一致。
 */
interface DiffLine {
  no: number | null
  kind: 'comment' | 'entry' | 'marker' | 'blank'
  own: boolean
  state: 'same' | 'add' | 'del'
  text: string
}

const BEGIN = '# >>> toolset managed >>>'
const END = '# <<< toolset managed <<<'

function kindOf(text: string): DiffLine['kind'] {
  const trimmed = text.trim()
  if (!trimmed) return 'blank'
  if (trimmed === BEGIN || trimmed === END) return 'marker'
  if (trimmed.startsWith('#')) return 'comment'
  return 'entry'
}

const diffLines = computed<DiffLine[]>(() => {
  const snap = snapshot.value
  if (!snap) return []

  const managed = snap.managed
  const target = currentEntries.value
  const applied = current.value?.id === snap.appliedProfileId

  /*
   * 整份文件 = 块前内容 + 托管块 + 块后内容。
   *
   * managedAt 是主进程给的「块前有几行」；-1 表示文件里还没有托管块，
   * 这时整份就是 others，块追加到末尾（和 compose 落盘的行为一致）。
   */
  const at = snap.managedAt >= 0 ? snap.managedAt : snap.others.length
  const head = snap.others.slice(0, at)
  const tail = snap.others.slice(at)

  const out: DiffLine[] = []
  let no = 1

  for (const text of head) {
    out.push({ no: no++, kind: kindOf(text), own: false, state: 'same', text })
  }

  out.push({ no: no++, kind: 'marker', own: true, state: 'same', text: BEGIN })

  if (!applied) {
    // 未应用：先列出会被删掉的旧行，再列出会新增的新行
    for (const text of managed) {
      out.push({ no: null, kind: 'entry', own: true, state: 'del', text })
    }
    for (const text of target) {
      out.push({ no: no++, kind: 'entry', own: true, state: 'add', text })
    }
  } else {
    // 已应用：托管块就是目标内容，没有变化
    for (const text of managed) {
      out.push({ no: no++, kind: 'entry', own: true, state: 'same', text })
    }
  }

  out.push({ no: no++, kind: 'marker', own: true, state: 'same', text: END })

  for (const text of tail) {
    out.push({ no: no++, kind: kindOf(text), own: false, state: 'same', text })
  }

  return out
})

/** diff 统计，给顶部那行用。 */
const diffStat = computed(() => {
  let add = 0
  let del = 0
  for (const line of diffLines.value) {
    if (line.state === 'add') add++
    else if (line.state === 'del') del++
  }
  return { add, del, total: diffLines.value.length }
})

function load(state: HostsSnapshot): void {
  snapshot.value = state
  // 选中项已经不在了（被删或换了一批），清掉让 current 自己回落
  if (selectedId.value && !state.profiles.some((item) => item.id === selectedId.value)) {
    selectedId.value = null
  }
}

async function refresh(): Promise<void> {
  const result = await window.toolset.hostsSnapshot()
  if (result.ok) load(result.data)
  else error.value = result.error
}

/** 点左列：只切右栏显示谁，不碰编辑区。 */
function select(profile: HostsProfile): void {
  selectedId.value = profile.id
  // 切了方案就收起编辑区，避免「看着 A 却在改 B」的错觉
  if (editingOpen.value && editingId.value !== profile.id) editingOpen.value = false
}

/** 展开新建表单。 */
function startNew(): void {
  editingId.value = ''
  nameInput.value = ''
  entriesInput.value = ''
  editingOpen.value = true
  notice.value = null
  error.value = null
}

/** 展开编辑当前方案。 */
function startEdit(profile: HostsProfile): void {
  editingId.value = profile.id
  nameInput.value = profile.name
  entriesInput.value = profile.entries.join('\n')
  editingOpen.value = true
  notice.value = null
  error.value = null
}

function cancelEdit(): void {
  editingOpen.value = false
  editingId.value = ''
  nameInput.value = ''
  entriesInput.value = ''
  error.value = null
}

async function saveProfile(): Promise<void> {
  if (busy.value) return
  const name = nameInput.value.trim()
  if (!name) {
    error.value = '方案名不能为空'
    return
  }
  busy.value = true
  error.value = null
  const result = await window.toolset.hostsSaveProfile({
    id: editingId.value,
    name,
    entries: entriesInput.value.split(/\r?\n/)
  })
  busy.value = false
  if (result.ok) {
    load(result.data)
    notice.value = `已保存方案「${name}」`
    editingOpen.value = false
    // 新建完成后选中它，右栏直接显示刚存的东西
    const saved = result.data.profiles.find((item) => item.name === name)
    if (saved) selectedId.value = saved.id
    editingId.value = ''
  } else {
    error.value = result.error
  }
}

async function removeProfile(profile: HostsProfile): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = null
  const result = await window.toolset.hostsDeleteProfile(profile.id)
  busy.value = false
  if (result.ok) {
    load(result.data)
    notice.value = `已删除方案「${profile.name}」`
    if (editingId.value === profile.id) cancelEdit()
  } else {
    error.value = result.error
  }
}

async function apply(profile: HostsProfile): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = null
  notice.value = '正在请求管理员权限，请在系统弹窗里允许…'
  const result = await window.toolset.hostsApply(profile.id)
  busy.value = false
  if (result.ok) {
    await refresh()
    notice.value = `已应用「${profile.name}」，当前托管 ${result.data.managed.length} 行`
  } else {
    notice.value = null
    error.value = result.error
  }
}

async function restore(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = null
  notice.value = '正在请求管理员权限，请在系统弹窗里允许…'
  const result = await window.toolset.hostsRestore()
  busy.value = false
  if (result.ok) {
    await refresh()
    notice.value = '已恢复为首次应用前的备份'
  } else {
    notice.value = null
    error.value = result.error
  }
}

/** 方案名过长时左列要截断，悬停看全。 */
function isApplied(profile: HostsProfile): boolean {
  return snapshot.value?.appliedProfileId === profile.id
}

onMounted(() => {
  void refresh()
})
</script>

<template>
  <section class="page hosts-page">
    <PageHead
      icon="hosts"
      title="hosts"
      sub="只改自己那一段托管块，你的其他内容一个字都不动。写入需要管理员权限，会弹系统确认框。"
    >
      <template #actions>
        <button
          class="ghost danger"
          type="button"
          :disabled="busy || !snapshot?.hasBackup"
          @click="restore"
        >
          恢复备份
        </button>
      </template>
    </PageHead>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="hosts-body">
      <!-- 左列：方案列表 -->
      <aside class="hosts-list">
        <div class="hosts-list-head">
          <b>方案</b>
          <button class="texty" type="button" :disabled="busy" @click="startNew">+ 新建</button>
        </div>
        <div class="hosts-list-scroll">
          <p v-if="profiles.length === 0" class="empty">还没有方案</p>
          <button
            v-for="profile in profiles"
            :key="profile.id"
            class="hosts-item"
            type="button"
            :class="{ on: current?.id === profile.id }"
            :title="profile.name"
            @click="select(profile)"
          >
            <span class="hosts-item-t">
              <b>{{ profile.name }}</b>
              <span v-if="isApplied(profile)" class="badge">已应用</span>
            </span>
            <span class="hosts-item-m">{{ profile.entries.length }} 条映射</span>
          </button>
        </div>
      </aside>

      <!-- 右栏：详情 -->
      <section v-if="current" class="hosts-detail">
        <div class="hosts-dhead">
          <div class="hosts-dtitle">
            <b>{{ current.name }}</b>
            <span v-if="isApplied(current)" class="badge">已应用</span>
            <span class="hosts-dacts">
              <button
                class="ghost primary"
                type="button"
                :disabled="busy || isApplied(current)"
                @click="apply(current)"
              >
                {{ isApplied(current) ? '已生效' : '应用' }}
              </button>
              <button class="texty" type="button" :disabled="busy" @click="startEdit(current)">
                编辑
              </button>
              <button
                class="texty danger"
                type="button"
                :disabled="busy"
                @click="removeProfile(current)"
              >
                删除
              </button>
            </span>
          </div>
          <span class="hosts-dmeta">
            {{ current.entries.length }} 条映射 · 应用后托管块会整体替换
          </span>
        </div>

        <div class="hosts-dbody">
          <!-- 编辑区：默认收起 -->
          <div v-if="editingOpen" class="hosts-edit">
            <div class="hosts-edit-head">
              <b>{{ editing ? '编辑方案' : '新建方案' }}</b>
              <button class="texty" type="button" :disabled="busy" @click="cancelEdit">收起</button>
            </div>
            <label class="field">
              <span>名称</span>
              <input
                v-model="nameInput"
                type="text"
                placeholder="例如：指向本地前端"
                :disabled="busy"
              />
            </label>
            <label class="field">
              <span>映射条目</span>
              <textarea
                v-model="entriesInput"
                rows="5"
                spellcheck="false"
                placeholder="127.0.0.1 api.example.com&#10;127.0.0.1 admin.example.com"
                :disabled="busy"
              />
            </label>
            <p class="hint">每行一条，格式是「IP 域名」，一个 IP 后面可以跟多个域名。</p>
            <div class="toolbar">
              <button class="ghost primary" type="button" :disabled="busy" @click="saveProfile">
                {{ editing ? '保存修改' : '新建方案' }}
              </button>
              <button class="texty" type="button" :disabled="busy" @click="cancelEdit">取消</button>
            </div>
          </div>

          <!-- 整份文件 + 行级 diff：一眼看出哪段归工具管、应用后会变成什么 -->
          <div class="hosts-diffwrap">
            <div class="hosts-diffsum">
              <span v-if="diffStat.add" class="k add"><i></i>应用后新增 {{ diffStat.add }} 行</span>
              <span v-if="diffStat.del" class="k del"><i></i>删除 {{ diffStat.del }} 行</span>
              <span class="k own"><i></i>本工具管理</span>
              <span class="hosts-diffpath">{{ snapshot?.file ?? '' }}</span>
            </div>
            <div class="hosts-diff">
              <div
                v-for="(line, index) in diffLines"
                :key="index"
                class="hosts-ln"
                :class="[
                  line.kind,
                  { own: line.own, add: line.state === 'add', del: line.state === 'del' }
                ]"
              >
                <span class="hosts-no">{{ line.no ?? '' }}</span>
                <span class="hosts-mk">{{
                  line.state === 'add' ? '+' : line.state === 'del' ? '−' : ''
                }}</span>
                <span class="hosts-tx">{{ line.text || ' ' }}</span>
              </div>
              <p v-if="diffLines.length === 0" class="empty">读不到 hosts 文件</p>
            </div>
          </div>
        </div>
      </section>

      <!-- 一个方案都没有时的引导 -->
      <section v-else class="hosts-detail hosts-empty">
        <p>还没有方案</p>
        <p class="hint">新建一个，填好「IP 域名」，点应用就会写进托管块。</p>
        <button class="ghost primary" type="button" :disabled="busy" @click="startNew">
          新建方案
        </button>
      </section>
    </div>
  </section>
</template>

<style scoped>
/* ============================================================
   整页：页头固定，下面两栏吃掉剩余高度
   ============================================================ */
.hosts-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

/* 页面铺满内容区，两栏才有确定高度可分 */
:global(.content:has(> .hosts-page)) {
  overflow: hidden;
}

.hosts-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 220px 1fr;
  gap: 12px;
}

/* ---------- 左列 ---------- */
.hosts-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

.hosts-list-head {
  display: flex;
  align-items: center;
  flex: none;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
}

.hosts-list-head b {
  color: var(--faint);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.hosts-list-head .texty {
  margin-left: auto;
}

.hosts-list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
}

.hosts-item {
  display: block;
  width: 100%;
  padding: 8px 9px;
  margin-bottom: 2px;
  border: 1px solid transparent;
  border-radius: 8px;
  color: inherit;
  text-align: left;
  transition:
    background 0.15s,
    border-color 0.15s;
}

.hosts-item:hover {
  background: rgba(255, 255, 255, 0.04);
}

.hosts-item.on {
  border-color: rgba(34, 211, 238, 0.34);
  background: linear-gradient(100deg, rgba(34, 211, 238, 0.13), rgba(255, 255, 255, 0.02));
}

.hosts-item-t {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.hosts-item-t b {
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hosts-item-m {
  display: block;
  margin-top: 2px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

/* ---------- 右列 ---------- */
.hosts-detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid rgba(34, 211, 238, 0.22);
  border-radius: var(--radius-card);
  background: linear-gradient(165deg, rgba(34, 211, 238, 0.07), rgba(255, 255, 255, 0.015) 42%);
}

.hosts-dhead {
  flex: none;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line);
}

.hosts-dtitle {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.hosts-dtitle > b {
  overflow: hidden;
  color: var(--ink);
  font-size: var(--fs-title);
  font-weight: 750;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hosts-dacts {
  margin-left: auto;
  display: flex;
  gap: 5px;
  flex: none;
}

.hosts-dmeta {
  display: block;
  margin-top: 3px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.hosts-dbody {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 14px 12px;
  overflow: auto;
}

/* ---------- 编辑区 ---------- */
.hosts-edit {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px 11px;
  border: 1px solid rgba(34, 211, 238, 0.26);
  border-radius: var(--radius-ctl);
  background: rgba(34, 211, 238, 0.06);
}

.hosts-edit-head {
  display: flex;
  align-items: center;
}

.hosts-edit-head b {
  color: var(--accent);
  font-size: var(--fs-meta);
  font-weight: 700;
}

.hosts-edit-head .texty {
  margin-left: auto;
}

.hosts-edit textarea {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: 1.7;
}

.hosts-edit .toolbar {
  margin: 0;
}

.hosts-edit .hint {
  margin: 0;
}

/* ---------- 整份文件 diff ---------- */
.hosts-diffwrap {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.hosts-diffsum {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
  margin-bottom: 6px;
  color: var(--faint);
  font-size: var(--fs-caption);
}

.hosts-diffsum .k {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.hosts-diffsum .k i {
  width: 6px;
  height: 6px;
  border-radius: 2px;
}

.hosts-diffsum .k.add i {
  background: rgba(52, 211, 153, 0.8);
}

.hosts-diffsum .k.del i {
  background: rgba(244, 63, 94, 0.8);
}

.hosts-diffsum .k.own i {
  background: rgba(34, 211, 238, 0.6);
}

.hosts-diffpath {
  margin-left: auto;
  overflow: hidden;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hosts-diff {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px 0;
  border: 1px solid var(--line);
  border-radius: var(--radius-ctl);
  background: rgba(0, 0, 0, 0.34);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 10.5px;
  line-height: 1.85;
}

/* 一行：行号 + 状态符 + 正文。正文列固定，三种状态都对齐。 */
.hosts-ln {
  display: flex;
  align-items: baseline;
  min-height: 19px;
  white-space: pre;
}

.hosts-ln .hosts-no {
  flex: none;
  width: 38px;
  padding-right: 10px;
  color: #3d4658;
  text-align: right;
  font-size: 9.5px;
  user-select: none;
}

.hosts-ln .hosts-mk {
  flex: none;
  width: 16px;
  text-align: center;
  font-weight: 700;
  user-select: none;
}

.hosts-ln .hosts-tx {
  flex: 1;
  padding-right: 12px;
  color: #c3cede;
}

/* 注释压暗：一眼分得出哪行是真配置 */
.hosts-ln.comment .hosts-tx {
  color: var(--dim);
}

/* 标记行再压一档，它是边界不是内容 */
.hosts-ln.marker .hosts-tx {
  color: #4e5769;
  font-style: italic;
}

/* 本工具管理的行：青色左条，即使没变化也标出来 */
.hosts-ln.own {
  background: rgba(34, 211, 238, 0.06);
  box-shadow: inset 2px 0 0 rgba(34, 211, 238, 0.45);
}

.hosts-ln.own .hosts-tx {
  color: #a5f3fc;
}

/* 应用后新增 */
.hosts-ln.add {
  background: rgba(52, 211, 153, 0.1);
  box-shadow: inset 2px 0 0 rgba(52, 211, 153, 0.75);
}

.hosts-ln.add .hosts-mk {
  color: #6ee7b7;
}

.hosts-ln.add .hosts-tx {
  color: #a7f3d0;
}

/* 应用后删除 */
.hosts-ln.del {
  background: rgba(244, 63, 94, 0.1);
  box-shadow: inset 2px 0 0 rgba(244, 63, 94, 0.75);
}

.hosts-ln.del .hosts-mk {
  color: #fda4af;
}

.hosts-ln.del .hosts-tx {
  color: #fecdd3;
  text-decoration: line-through;
}

/* ---------- 空状态 ---------- */
.hosts-empty {
  align-items: center;
  justify-content: center;
  gap: 6px;
  text-align: center;
  color: var(--dim);
  font-size: var(--fs-meta);
}

.hosts-empty .hint {
  margin: 0 0 6px;
}
</style>
