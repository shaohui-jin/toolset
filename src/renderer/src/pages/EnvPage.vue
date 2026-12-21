<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { ProxyActual, ProxyEditInput, ProxyPlan, ProxyState } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 代理与 npm 源。
 *
 * 四项配置写在同一套用户配置里：
 *   系统代理   注册表 Internet Settings
 *   git 代理   ~/.gitconfig
 *   npm 代理   ~/.npmrc 的 proxy / https-proxy
 *   npm 源     ~/.npmrc 的 registry
 * 对用户来说它们是同一类东西，只是 npm 源的值从候选里挑而不是手输。
 *
 * 只有一份配置，没有「方案」这一层。
 * 原来要先建方案再应用，多了一步命名和管理 —— 而代理本身只有一份当前状态。
 * 现在：双击某行就地改，点「应用」时只写改过的那几项。
 */

const state = ref<ProxyState | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)

type RowKey = 'system' | 'git' | 'npm' | 'registry'

/** 正在编辑的那一行。null 表示没有在编辑。 */
const editingRow = ref<RowKey | null>(null)

/**
 * 编辑中的值，只服务当前这一行。
 *
 * 不用 draft 而用单独一个 ref：draft 会在每次 load() 时被实际值重写，
 * 用户打字打到一半时如果后台刷新一次，输入就被冲掉了。
 * 编辑框绑这个独立变量，只有点保存才合并回 draft。
 */
const editValue = ref('')

/** 要写入的值。四项，加载时从实际值灌入。 */
const draft = ref<ProxyEditInput>({
  http: '',
  https: '',
  noProxy: '',
  registry: '',
  targets: { system: true, git: true, npm: true }
})

/** 预览结果：只算差异，不写盘。 */
const plan = ref<ProxyPlan | null>(null)

/** 当前实际值，用作「没在编辑时」的显示。 */
const actual = computed<ProxyActual>(
  () => state.value?.actual ?? { system: '', git: '', npm: '', registry: '' }
)

const speeds = computed(() => state.value?.speeds ?? [])
const testing = ref(false)

function load(next: ProxyState): void {
  state.value = next
  /*
   * 把实际值灌进草稿。
   *
   * 三处代理共用一个地址：代理服务器就一个，拆成三份分别填反而容易
   * 填出不一致（系统走 A、git 走 B，很难查）。所以草稿里 http 和 https
   * 都取「当前实际生效的那个地址」——优先 system，为空时退到 git / npm，
   * 避免出现「系统没配代理，于是把 git 的代理也一起清掉」。
   */
  const address = next.actual.system || next.actual.git || next.actual.npm
  draft.value = {
    http: address,
    https: address,
    noProxy: '',
    registry: next.actual.registry,
    targets: { ...draft.value.targets }
  }
}

async function refresh(): Promise<void> {
  const result = await window.toolset.proxyState()
  if (result.ok) load(result.data)
  else error.value = result.error
}

function startEdit(row: RowKey): void {
  editingRow.value = row
  // 编辑框从这个独立变量起步，不受后续 load() 影响
  editValue.value = row === 'registry' ? draft.value.registry : draft.value.http
  error.value = null
  notice.value = null
  plan.value = null
  void focusInput()
}

function cancelEdit(): void {
  editingRow.value = null
  editValue.value = ''
  plan.value = null
  error.value = null
  void refresh()
}

/**
 * 回车 = 保存。
 *
 * 原来回车只算预览，然后要再点一次「应用」，用户容易卡在「下一步该点哪」。
 * 代理改动是可逆的（有备份、可还原），没必要强制二次确认 ——
 * 所以回车直接写盘，写完在顶部给出结果，差异面板仍然显示刚才改了什么。
 */
async function commit(): Promise<void> {
  /*
   * 守卫必须在清 notice 之前。
   *
   * 保存按钮点一次会触发 commit，紧接着状态更新又可能触发一次；
   * 如果先清 notice 再被守卫挡住，上一次的成功提示就被擦掉了 ——
   * 表现是「操作了但界面什么都没说」。
   */
  if (busy.value) return
  if (editingRow.value === null) return

  busy.value = true
  error.value = null
  /*
   * 这里不清 notice。
   *
   * 清在 startEdit 里做（用户开始下一次编辑时）。如果每次 commit 开头都清，
   * 一次操作可能触发两次 commit（回车 + 状态更新），第二次会把第一次的
   * 成功提示擦掉 —— 表现就是「明明写进去了但界面什么都没说」。
   */

  /*
   * 整个流程包在 try/finally 里。
   *
   * 任何一步抛异常（IPC 失败、主进程报错）都必须把 busy 放掉，
   * 否则后续所有保存都会被第一句 `if (busy) return` 挡住，
   * 表现就是「点了保存没反应」——这正是之前踩过的坑。
   */
  try {
    /*
     * payload 直接用 editValue 构造，不经过 draft。
     *
     * draft 会在每次 load() 时被实际值整体替换。如果两次 await 之间
     * 恰好有一次后台刷新（refresh），draft 就被换回旧值 ——
     * 表现是「明明输入了新地址，写进去的还是上一次的」。
     * 编辑框里的值才是用户此刻的意图，直接用它。
     */
    const isRegistryRow = editingRow.value === 'registry'
    const address = isRegistryRow ? draft.value.http : editValue.value || draft.value.http
    const registry = isRegistryRow ? editValue.value : draft.value.registry

    /*
     * 深拷贝成纯对象再送 IPC。
     *
     * draft 是 Vue 的响应式对象（Proxy），结构化克隆不认 Proxy，
     * 直接传会抛「An object could not be cloned」。targets 是嵌套对象，
     * 浅展开外层不够，必须把里层也摊平。
     */
    const payload: ProxyEditInput = {
      http: address,
      https: address,
      noProxy: draft.value.noProxy,
      registry,
      targets: {
        system: draft.value.targets.system,
        git: draft.value.targets.git,
        npm: draft.value.targets.npm
      }
    }
    const previewed = await window.toolset.proxyPreview(payload)
    if (!previewed.ok) {
      error.value = previewed.error
      return
    }

    // 有阻塞问题：不写盘，把原因摊开
    if (previewed.data.blockers.length > 0) {
      plan.value = previewed.data
      error.value = previewed.data.blockers.join('；')
      editingRow.value = null
      return
    }

    // 没变化就别写盘，也别假装成功
    const willChange = previewed.data.changes.some((item) => item.from !== item.to)
    if (!willChange) {
      plan.value = null
      editingRow.value = null
      notice.value = '没有改动'
      return
    }

    const result = await window.toolset.proxyApplyEdit(payload)
    if (!result.ok) {
      error.value = result.error
      return
    }

    /*
     * 结果里可能没有 applied 数组（主进程返回异常时 data 为 null）。
     * 不加防护会抛 TypeError，被 catch 吞成一句看不懂的报错，
     * 而写盘其实已经成功 —— 表现就是「界面没反应但配置变了」。
     */
    const applied = result.data?.applied ?? []
    const failed = applied.filter((item) => !item.ok)
    if (failed.length > 0) {
      error.value = failed.map((item) => `${labelOf(item.target)}：${item.error}`).join('；')
      plan.value = null
      return
    }

    // 写成功：把刚写进去的几项列出来，让人确认确实生效了
    const done = previewed.data.changes.filter((item) => item.from !== item.to)
    notice.value = `已写入 ${done.length} 项：${done.map((item) => labelOf(item.target)).join('、')}`
    // 留着这次写了哪几项，让表格里对应的行亮一下
    plan.value = previewed.data
  } catch (thrown) {
    error.value = thrown instanceof Error ? thrown.message : String(thrown)
  } finally {
    /*
     * 编辑态和刷新都放在 finally。
     *
     * 刷新放 try 里的话，只要它抛错就跳过收尾，编辑框会一直留着 ——
     * 表现是「点了保存没反应」。而写盘已经成功，界面却还停在编辑态，
     * 最容易让人以为没生效。
     */
    editingRow.value = null
    editValue.value = ''
    busy.value = false
    await refresh().catch(() => undefined)
  }
}

/**
 * 点保存：和 npm 源选候选走同一条路。
 *
 * 单独包一层而不是直接绑 commit，是为了避免把 DOM 事件对象传进去 ——
 * 虽然 commit 不接参数，但绑裸函数时 Vue 会传 event，
 * 一旦将来给 commit 加参数就会拿到一个 MouseEvent 而不是预期值。
 */
async function saveEdit(): Promise<void> {
  await commit()
}

/**
 * npm 源选完即写。
 *
 * 这一行没有输入框，点候选就是「选好了」的意思，
 * 再让人点一次保存是多余的一步。所以直接赋值后走 commit。
 */
async function pickRegistry(url: string): Promise<void> {
  if (busy.value) return
  editValue.value = url
  await commit()
}

async function restore(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = null
  const result = await window.toolset.proxyRestore()
  busy.value = false

  if (!result.ok) {
    error.value = result.error
    return
  }
  const failed = result.data.applied.filter((item) => !item.ok)
  if (failed.length > 0) {
    error.value = failed.map((item) => `${labelOf(item.target)}：${item.error}`).join('；')
  } else {
    notice.value = '已还原为第一次改动之前的配置'
  }
  plan.value = null
  await refresh()
}

function labelOf(target: RowKey): string {
  if (target === 'system') return '系统代理'
  if (target === 'git') return 'git 代理'
  if (target === 'npm') return 'npm 代理'
  return 'npm 源'
}

/** 当前源在候选里显示名字，不在候选里就原样显示地址。 */
function registryLabel(url: string): string {
  if (!url) return ''
  const hit = state.value?.sources.find(
    (item) => item.url.replace(/\/+$/, '') === url.replace(/\/+$/, '')
  )
  return hit?.name ?? url
}

function speedOf(url: string): string {
  const hit = speeds.value.find((item) => item.url.replace(/\/+$/, '') === url.replace(/\/+$/, ''))
  if (!hit) return ''
  if (hit.mbps !== null) return `${hit.mbps.toFixed(2)} MB/s`
  return hit.error ? '失败' : ''
}

async function runTest(): Promise<void> {
  if (testing.value) return
  testing.value = true
  error.value = null
  const result = await window.toolset.registryTest()
  testing.value = false
  if (!result.ok) {
    error.value = result.error
    return
  }
  await refresh()
  notice.value = '测速完成'
}

/** 双击进入编辑。用 dblclick 而不是单击：单击要留给将来可能的选中动作。 */
function onDoubleClick(row: RowKey): void {
  startEdit(row)
}

const inputRef = ref<HTMLInputElement | null>(null)

async function focusInput(): Promise<void> {
  await nextTick()
  inputRef.value?.focus()
  inputRef.value?.select()
}

/** 某一行在最近一次提交里是否被改动，用来加绿条。 */
function willChange(row: RowKey): boolean {
  return Boolean(plan.value?.changes.some((item) => item.target === row && item.from !== item.to))
}

onMounted(() => {
  void refresh()
})
</script>

<template>
  <section class="page env-page">
    <PageHead
      icon="proxy"
      title="代理与 npm 源"
      sub="四项配置写在同一套用户配置里：系统代理、git 代理、npm 代理、npm 源。双击某行即可修改。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="testing || busy" @click="runTest">
          {{ testing ? '测速中' : '测速' }}
        </button>
        <button
          class="ghost danger"
          type="button"
          :disabled="busy || !state?.hasBackup"
          @click="restore"
        >
          还原
        </button>
      </template>
    </PageHead>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="env-body">
      <!-- 四项配置：同一张表，双击就地编辑 -->
      <div class="env-table">
        <div class="env-thead">
          <span>配置项</span>
          <span>位置</span>
          <span>当前值</span>
          <span></span>
        </div>

        <div class="env-scroll">
          <!-- 系统代理 -->
          <div
            class="env-row"
            :class="{ editing: editingRow === 'system', changed: willChange('system') }"
            @dblclick="onDoubleClick('system')"
          >
            <span class="name">系统代理</span>
            <span class="where">注册表 Internet Settings</span>
            <input
              v-if="editingRow === 'system'"
              ref="inputRef"
              v-model="editValue"
              class="env-input"
              type="text"
              placeholder="http://127.0.0.1:7890，留空表示直连"
              @keydown.enter.prevent="commit"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ empty: !actual.system }">
              {{ actual.system || '（未配置，直连）' }}
            </span>
            <span class="hintcol"
              ><template v-if="editingRow === 'system'"
                ><button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存</button
                ><button class="env-cancel" type="button" @click="cancelEdit">
                  取消
                </button></template
              ><template v-else>双击修改</template></span
            >
          </div>

          <!-- git 代理 -->
          <div
            class="env-row"
            :class="{ editing: editingRow === 'git', changed: willChange('git') }"
            @dblclick="onDoubleClick('git')"
          >
            <span class="name">git 代理</span>
            <span class="where">~/.gitconfig</span>
            <input
              v-if="editingRow === 'git'"
              ref="inputRef"
              v-model="editValue"
              class="env-input"
              type="text"
              placeholder="与系统代理同一个地址"
              @keydown.enter.prevent="commit"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ empty: !actual.git }">
              {{ actual.git || '（未配置，直连）' }}
            </span>
            <span class="hintcol"
              ><template v-if="editingRow === 'git'"
                ><button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存</button
                ><button class="env-cancel" type="button" @click="cancelEdit">
                  取消
                </button></template
              ><template v-else>双击修改</template></span
            >
          </div>

          <!-- npm 代理 -->
          <div
            class="env-row"
            :class="{ editing: editingRow === 'npm', changed: willChange('npm') }"
            @dblclick="onDoubleClick('npm')"
          >
            <span class="name">npm 代理</span>
            <span class="where">~/.npmrc</span>
            <input
              v-if="editingRow === 'npm'"
              ref="inputRef"
              v-model="editValue"
              class="env-input"
              type="text"
              placeholder="与系统代理同一个地址"
              @keydown.enter.prevent="commit"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ empty: !actual.npm }">
              {{ actual.npm || '（未配置，直连）' }}
            </span>
            <span class="hintcol"
              ><template v-if="editingRow === 'npm'"
                ><button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存</button
                ><button class="env-cancel" type="button" @click="cancelEdit">
                  取消
                </button></template
              ><template v-else>双击修改</template></span
            >
          </div>

          <!-- npm 源：这一行的编辑方式是「从候选里挑」 -->
          <div
            class="env-row"
            :class="{ editing: editingRow === 'registry', changed: willChange('registry') }"
            @dblclick="onDoubleClick('registry')"
          >
            <span class="name">npm 源</span>
            <span class="where">~/.npmrc</span>
            <span v-if="editingRow !== 'registry'" class="cur" :class="{ empty: !actual.registry }">
              {{ actual.registry ? registryLabel(actual.registry) : '（未配置，走 npm 默认）' }}
              <span class="pick">选择</span>
            </span>
            <div v-else class="env-opts">
              <button
                v-for="source in state?.sources ?? []"
                :key="source.url"
                class="env-opt"
                type="button"
                :class="{ on: editValue === source.url }"
                :disabled="busy"
                @click="pickRegistry(source.url)"
              >
                {{ source.name }}
                <span v-if="speedOf(source.url)" class="sp">{{ speedOf(source.url) }}</span>
              </button>
              <button
                class="env-opt"
                type="button"
                :class="{ on: editValue === '' }"
                :disabled="busy"
                @click="pickRegistry('')"
              >
                不改
              </button>
            </div>
            <span class="hintcol">{{
              editingRow === 'registry' ? '点一个即保存' : '双击修改'
            }}</span>
          </div>
        </div>
      </div>

      <!-- 差异面板：只在有阻塞问题时出现，用来解释为什么没写 -->
      <div v-if="plan" class="env-plan">
        <div class="env-plan-head">
          <b>{{ plan.blockers.length > 0 ? '没有写入' : '刚写入的改动' }}</b>
          <span v-if="plan.blockers.length > 0" class="badge warn">需要修正</span>
          <span v-else class="badge">已生效</span>
          <span class="env-plan-acts">
            <button class="texty" type="button" @click="plan = null">知道了</button>
          </span>
        </div>
        <div class="env-plan-body">
          <div
            v-for="change in plan.changes"
            :key="change.target"
            class="env-change"
            :class="{ same: change.from === change.to }"
          >
            <span class="k">{{ labelOf(change.target) }}</span>
            <span class="pair">
              <span class="from">{{ change.from || '（空）' }}</span>
              <span class="arw">→</span>
              <span class="to">{{ change.to || '（清空，直连）' }}</span>
            </span>
          </div>
          <p v-for="(w, i) in plan.warnings" :key="`w${i}`" class="hint">{{ w }}</p>
          <p v-if="plan.blockers.length > 0" class="hint danger-text">
            {{ plan.blockers.join('；') }}
          </p>
        </div>
      </div>

      <!-- 未预览时的提示 -->
      <p v-else class="env-tip">
        双击任意一行修改它的值，回车保存改动，确认后点「应用」。只写你改过的那几项。
      </p>
    </div>
  </section>
</template>
<style scoped>
/* ============================================================
   整页
   ============================================================ */
.env-page {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}

:global(.content:has(> .env-page)) {
  overflow: hidden;
}

.env-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* ---------- 四项配置表 ---------- */
.env-table {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  background: var(--panel);
}

/* 四列固定：配置项 / 位置 / 当前值 / 提示 */
.env-thead,
.env-row {
  display: grid;
  grid-template-columns: 88px 168px 1fr 96px;
  align-items: center;
  gap: 10px;
  padding: 0 14px;
}

.env-thead {
  flex: none;
  height: 30px;
  border-bottom: 1px solid var(--line);
  color: var(--dim);
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.env-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.env-row {
  min-height: 44px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  cursor: default;
}

.env-row:last-child {
  border-bottom: 0;
}

.env-row:hover {
  background: rgba(255, 255, 255, 0.025);
}

/* 正在编辑：整行高亮，输入框嵌在行里 */
.env-row.editing {
  background: rgba(34, 211, 238, 0.07);
  box-shadow: inset 2px 0 0 var(--ok);
}

/* 应用后会变：绿色左条 */
.env-row.changed {
  background: rgba(52, 211, 153, 0.06);
  box-shadow: inset 2px 0 0 rgba(52, 211, 153, 0.7);
}

.env-row .name {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 650;
}

.env-row .where {
  overflow: hidden;
  color: var(--dim);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 9.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.env-row .cur {
  overflow: hidden;
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.env-row .cur.empty {
  color: #3d4658;
  font-style: italic;
}

/* 双击提示：平时压暗，hover 或编辑时才显出来 */
.env-row .hintcol {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  color: var(--dim);
  font-size: var(--fs-caption);
  text-align: right;
  opacity: 0;
  transition: opacity 0.15s;
}

/* 编辑态的保存/取消：鼠标也能完成，不依赖键盘 */
.env-save {
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: rgba(34, 211, 238, 0.9);
  color: #05131a;
  font-size: var(--fs-caption);
  font-weight: 700;
}

.env-save:hover:not(:disabled) {
  background: var(--accent);
}

.env-cancel {
  height: 22px;
  padding: 0 6px;
  border-radius: 5px;
  color: var(--muted);
  font-size: var(--fs-caption);
}

.env-cancel:hover {
  background: rgba(255, 255, 255, 0.07);
  color: var(--ink);
}

.env-row:hover .hintcol,
.env-row.editing .hintcol {
  opacity: 1;
}

.env-input {
  width: 100%;
  height: 26px;
  padding: 0 9px;
  border: 1px solid rgba(34, 211, 238, 0.5);
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.3);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 10.5px;
  outline: none;
}

.env-input:focus {
  box-shadow: 0 0 0 3px rgba(34, 211, 238, 0.12);
}

/* npm 源那行的小标记：说明它是「挑」而不是「填」 */
.pick {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(34, 211, 238, 0.14);
  color: var(--accent);
  font-family: 'Segoe UI', sans-serif;
  font-size: 9px;
  font-weight: 700;
}

/* npm 源的候选 */
.env-opts {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.env-opt {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.04);
  color: var(--muted);
  font-size: var(--fs-ctl);
  font-weight: 600;
}

.env-opt:hover {
  border-color: rgba(34, 211, 238, 0.4);
  color: var(--ink);
}

.env-opt.on {
  border-color: rgba(34, 211, 238, 0.5);
  background: rgba(34, 211, 238, 0.14);
  color: var(--accent);
}

.env-opt .sp {
  color: var(--dim);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 9px;
  font-weight: 500;
}

.env-opt.on .sp {
  color: rgba(103, 232, 249, 0.7);
}

/* ---------- 差异预览 ---------- */
.env-plan {
  flex: none;
  overflow: hidden;
  border: 1px solid rgba(34, 211, 238, 0.24);
  border-radius: var(--radius-card);
  background: rgba(34, 211, 238, 0.05);
}

.env-plan-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 9px 12px;
  border-bottom: 1px solid rgba(34, 211, 238, 0.16);
}

.env-plan-head b {
  color: var(--accent);
  font-size: var(--fs-meta);
  font-weight: 700;
}

.env-plan-acts {
  margin-left: auto;
  display: flex;
  gap: 5px;
}

.env-plan-body {
  padding: 6px 12px 10px;
}

.env-change {
  display: grid;
  grid-template-columns: 76px 1fr;
  align-items: center;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 10.5px;
}

.env-change:last-child {
  border-bottom: 0;
}

.env-change.same {
  opacity: 0.55;
}

.env-change .k {
  color: var(--dim);
  font-family: 'Segoe UI', sans-serif;
  font-size: var(--fs-caption);
  font-weight: 700;
  letter-spacing: 0.08em;
}

.env-change .from {
  color: var(--faint);
  text-decoration: line-through;
}

.env-change .arw {
  margin: 0 6px;
  color: var(--dim);
}

.env-change .to {
  color: #6ee7b7;
}

.env-change.same .to {
  color: var(--faint);
}

/* ---------- 未预览时的提示 ---------- */
.env-tip {
  flex: none;
  margin: 0;
  color: var(--dim);
  font-size: var(--fs-meta);
  text-align: center;
}
</style>
