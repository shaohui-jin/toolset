<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type {
  ProxyActual,
  ProxyEditInput,
  ProxyPlan,
  ProxyState,
  ProxyTarget
} from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 代理与 hosts。
 *
 * 五项配置写在同一套用户环境里：
 *   系统代理   注册表 Internet Settings
 *   git 代理   ~/.gitconfig
 *   npm 代理   ~/.npmrc 的 proxy / https-proxy
 *   npm 源     ~/.npmrc 的 registry
 *   hosts      C:\Windows\System32\drivers\etc\hosts 的托管块
 * 对用户来说它们是同一类东西：改一处环境配置、有备份可还原。
 *
 * 五项**各自独立**：双击哪一行就只改哪一行。改系统代理不会连带改 git 的地址 ——
 * 用户可能就想让 git 走 A、系统走 B，那是合法配置。
 * 只有一份配置，没有「方案」这一层（hosts 也一样，不再有多个方案可切换）。
 *
 * 空值是合法的：把内容删干净再保存就是清空那一项（直连 / 删掉那一行 /
 * 清空托管块），不需要先打个空格来「表示空」。
 *
 * hosts 和其它四项唯一的差别：写盘要提权，会弹管理员确认框。
 */

const state = ref<ProxyState | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)

/** 正在编辑的那一行。null 表示没有在编辑。 */
const editingRow = ref<ProxyTarget | null>(null)

/**
 * 编辑中的值，只服务当前这一行。
 *
 * 不用 draft 而用单独一个 ref：draft 会在每次 load() 时被实际值重写，
 * 用户打字打到一半时如果后台刷新一次，输入就被冲掉了。
 * 编辑框绑这个独立变量，只有点保存才提交给主进程。
 */
const editValue = ref('')

/** 预览结果：只算差异，不写盘。 */
const plan = ref<ProxyPlan | null>(null)

/** 当前实际值，用作「没在编辑时」的显示。 */
const actual = computed<ProxyActual>(
  () => state.value?.actual ?? { system: '', git: '', npm: '', registry: '', hosts: '' }
)

/** hosts 托管块的行数，显示在「当前值」列。 */
const hostsCount = computed(() => {
  const text = actual.value.hosts
  return text ? text.split('\n').filter((line) => line.trim() !== '').length : 0
})

/**
 * 代理三项里有没有配过的。
 *
 * 「还原代理」现在等于「全部清空」，所以判断条件是「有没有东西可清」，
 * 而不是「有没有备份」。都没配时按钮置灰 —— 点了也没事发生。
 */
const hasAnyProxy = computed(() =>
  Boolean(actual.value.system || actual.value.git || actual.value.npm)
)

const speeds = computed(() => state.value?.speeds ?? [])
const testing = ref(false)

function load(next: ProxyState): void {
  state.value = next
}

async function refresh(): Promise<void> {
  const result = await window.toolset.proxyState()
  if (result.ok) load(result.data)
  else error.value = result.error
}

function startEdit(row: ProxyTarget): void {
  editingRow.value = row
  // 从这个独立变量起步，不受后续 load() 影响。
  // 空值就是空串，用户看到的是「真的没配」，而不是一个占位值。
  editValue.value = actual.value[row]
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
   * 这里不清 notice。清在 startEdit 里做（用户开始下一次编辑时）。
   * 如果每次 commit 开头都清，一次操作可能触发两次 commit（回车 + 状态更新），
   * 第二次会把第一次的成功提示擦掉。
   */

  /*
   * 整个流程包在 try/finally 里。
   *
   * 任何一步抛异常（IPC 失败、主进程报错）都必须把 busy 放掉，
   * 否则后续所有保存都会被第一句 `if (busy) return` 挡住，
   * 表现就是「点了保存没反应」。
   */
  try {
    /*
     * payload 直接用 editValue 构造，不回退到旧值。
     *
     * 原来这里写的是 `editValue.value || 旧值`，于是「把内容删干净再回车」
     * 会被当成「没改」而静默失败，用户只能先打一个空格才能清空。
     * 现在空串就是空串，主进程按「清空这一项」处理。
     */
    const payload: ProxyEditInput = {
      target: editingRow.value,
      value: editValue.value.trim()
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
    if (!previewed.data.changes.some((item) => item.from !== item.to)) {
      plan.value = null
      editingRow.value = null
      notice.value = '没有改动'
      return
    }

    /*
     * hosts 写盘要提权，会弹管理员确认框。
     *
     * 提示必须在 await 之前给：写盘期间界面是 busy 状态、什么都不动，
     * 用户看着没反应会以为卡死了。先告诉他「去点系统弹窗的允许」。
     */
    if (payload.target === 'hosts') {
      notice.value = '正在请求管理员权限，请在系统弹窗里允许…'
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

    // 写成功：说清写了哪一项、写成了什么
    if (payload.target === 'hosts') {
      // hosts 的「值」是多行映射，整段贴进提示里没法读，改成报条数
      const count = payload.value ? payload.value.split('\n').filter((l) => l.trim()).length : 0
      notice.value = count
        ? `已写入 hosts 托管块：${count} 条映射`
        : '已清空 hosts 托管块，块外你自己的内容没动'
    } else {
      const to = previewed.data.changes[0]?.to ?? ''
      notice.value = to
        ? `已写入${labelOf(payload.target)}：${to}`
        : `已清空${labelOf(payload.target)}，之后走直连`
    }
    // 留着这次改了什么，让表格里对应的行亮一下
    plan.value = previewed.data
  } catch (thrown) {
    error.value = thrown instanceof Error ? thrown.message : String(thrown)
  } finally {
    /*
     * 编辑态和刷新都放在 finally。
     *
     * 刷新放 try 里的话，只要它抛错就跳过收尾，编辑框会一直留着 ——
     * 表现是「点了保存没反应」。而写盘已经成功，界面却还停在编辑态。
     */
    editingRow.value = null
    editValue.value = ''
    busy.value = false
    await refresh().catch(() => undefined)
  }
}

/** 点保存：和回车走同一条路。单独包一层，避免把 DOM 事件对象传进去。 */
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

/**
 * 还原代理 = 把三项都清空，回到没配过的状态。
 *
 * 不是「回到某份历史备份」：那个语义会让人点了还原还看到旧地址
 * （备份里存的就是当时的地址）。对用户来说默认就是空的。
 */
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
    notice.value = '已清空系统代理、git 代理、npm 代理，现在走直连（npm 源没动）'
  }
  plan.value = null
  await refresh()
}

/** 还原 hosts。会弹 UAC，所以提示要先说清。 */
async function restoreHosts(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = null
  notice.value = '正在请求管理员权限，请在系统弹窗里允许…'
  const result = await window.toolset.hostsRestore()
  busy.value = false

  if (!result.ok) {
    notice.value = null
    error.value = result.error
    return
  }
  notice.value = `hosts 已还原为首次改动之前的备份，当前托管 ${result.data.managed.length} 行`
  plan.value = null
  await refresh()
}

function labelOf(target: ProxyTarget): string {
  if (target === 'system') return '系统代理'
  if (target === 'git') return 'git 代理'
  if (target === 'npm') return 'npm 代理'
  if (target === 'hosts') return 'hosts'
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
function onDoubleClick(row: ProxyTarget): void {
  startEdit(row)
}

const inputRef = ref<HTMLInputElement | HTMLTextAreaElement | null>(null)

async function focusInput(): Promise<void> {
  await nextTick()
  inputRef.value?.focus()
  // textarea 也支持 select()，一行输入框和 hosts 的多行框共用这一段
  inputRef.value?.select()
}

/** 某一行在最近一次提交里是否被改动，用来加绿条。 */
function willChange(row: ProxyTarget): boolean {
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
      title="代理"
      sub="五项各自独立：双击某一行只改那一行，留空保存即清空。hosts 写盘会弹管理员确认框。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="testing || busy" @click="runTest">
          {{ testing ? '测速中' : '测速' }}
        </button>
        <button
          class="ghost danger"
          type="button"
          :disabled="busy || !hasAnyProxy"
          title="把系统、git、npm 代理都清掉，回到没配过的状态"
          @click="restore"
        >
          还原代理
        </button>
        <button
          class="ghost danger"
          type="button"
          :disabled="busy || !state?.hosts.hasBackup"
          @click="restoreHosts"
        >
          还原 hosts
        </button>
      </template>
    </PageHead>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="env-body">
      <!-- 五项配置：同一张表，双击就地编辑 -->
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
              placeholder="http://127.0.0.1:7890，留空即清空"
              @keydown.enter.prevent="commit"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ unset: !actual.system }">
              {{ actual.system || '（未配置，直连）' }}
            </span>
            <span class="hintcol">
              <template v-if="editingRow === 'system'">
                <button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存
                </button>
                <button class="env-cancel" type="button" @click="cancelEdit">取消</button>
              </template>
              <template v-else>双击修改</template>
            </span>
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
              placeholder="http://127.0.0.1:7890，留空即清空"
              @keydown.enter.prevent="commit"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ unset: !actual.git }">
              {{ actual.git || '（未配置，直连）' }}
            </span>
            <span class="hintcol">
              <template v-if="editingRow === 'git'">
                <button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存
                </button>
                <button class="env-cancel" type="button" @click="cancelEdit">取消</button>
              </template>
              <template v-else>双击修改</template>
            </span>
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
              placeholder="http://127.0.0.1:7890，留空即清空"
              @keydown.enter.prevent="commit"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ unset: !actual.npm }">
              {{ actual.npm || '（未配置，直连）' }}
            </span>
            <span class="hintcol">
              <template v-if="editingRow === 'npm'">
                <button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存
                </button>
                <button class="env-cancel" type="button" @click="cancelEdit">取消</button>
              </template>
              <template v-else>双击修改</template>
            </span>
          </div>

          <!-- npm 源：这一行的编辑方式是「从候选里挑」 -->
          <div
            class="env-row"
            :class="{ editing: editingRow === 'registry', changed: willChange('registry') }"
            @dblclick="onDoubleClick('registry')"
          >
            <span class="name">npm 源</span>
            <span class="where">~/.npmrc</span>
            <span v-if="editingRow !== 'registry'" class="cur" :class="{ unset: !actual.registry }">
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
                清空
              </button>
            </div>
            <span class="hintcol">{{
              editingRow === 'registry' ? '点一个即保存' : '双击修改'
            }}</span>
          </div>

          <!--
            hosts：多行内容，编辑时行内展开 textarea。
            这一行会临时变高（textarea 是多行的），其余四行保持 42px。
          -->
          <div
            class="env-row"
            :class="{
              editing: editingRow === 'hosts',
              changed: willChange('hosts'),
              multiline: editingRow === 'hosts'
            }"
            @dblclick="onDoubleClick('hosts')"
          >
            <span class="name">hosts</span>
            <span class="where">C:\Windows\System32\drivers\etc\hosts</span>
            <textarea
              v-if="editingRow === 'hosts'"
              ref="inputRef"
              v-model="editValue"
              class="env-textarea"
              rows="5"
              spellcheck="false"
              :disabled="busy || !state?.hosts.readable"
              placeholder="127.0.0.1 api.example.com&#10;127.0.0.1 admin.example.com"
              @keydown.esc.prevent="cancelEdit"
            />
            <span v-else class="cur" :class="{ unset: hostsCount === 0 }">
              {{
                hostsCount > 0
                  ? `${hostsCount} 条映射`
                  : state?.hosts.readable
                    ? '（未配置，托管块是空的）'
                    : '（读不到 hosts 文件）'
              }}
            </span>
            <span class="hintcol">
              <template v-if="editingRow === 'hosts'">
                <button class="env-save" type="button" :disabled="busy" @click="saveEdit">
                  保存
                </button>
                <button class="env-cancel" type="button" @click="cancelEdit">取消</button>
              </template>
              <template v-else>双击修改</template>
            </span>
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
        双击任意一行只改那一项：回车保存，留空保存即清空。五项互不影响，hosts
        保存时会弹管理员确认框。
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
  /*
   * 行高基准：控件高 + 上下内边距。
   *
   * 之前每行是 min-height，实际高度由内容撑：已配置行是一行文字、
   * 编辑态是 26px 输入框、npm 源展开候选时换行成两排 —— 三种高度各不相同，
   * 于是「未配置」的两行看着明显矮一截。
   * 现在钉成一个值，四种状态共用：内容再高也不撑行，而是自己滚。
   */
  --env-row-h: calc(var(--ctl-h) + var(--row-pad-y) * 2);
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
  /*
   * 轨道固定成一行、且等于行高。
   *
   * 只写 align-items: center 是不够的：轨道高度由内容撑，任何一个子元素
   * 变高（比如误命中带 padding 的全局类），轨道就超过行高，居中变成
   * 「在超高轨道里居中」= 文字整体下沉。钉死轨道高度，子元素再高也只在
   * 这一行里居中，不会改变行内基线。
   */
  grid-template-rows: 100%;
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
  /* 固定高度：未配置、已配置、编辑中、候选展开四种状态都一样高 */
  flex: none;
  height: var(--env-row-h);
  min-height: var(--env-row-h);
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

/* 刚改过：绿色左条 */
.env-row.changed {
  background: rgba(52, 211, 153, 0.06);
  box-shadow: inset 2px 0 0 rgba(52, 211, 153, 0.7);
}

.env-row .name {
  color: var(--ink);
  font-size: var(--fs-body);
  font-weight: 650;
  line-height: var(--lh-tight);
}

.env-row .where {
  overflow: hidden;
  color: var(--dim);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-caption);
  line-height: var(--lh-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 当前值：空值与有值共用同一套字号、字重、行高。
 *
 * 只靠颜色和斜体区分「没配」，不用更小的字号 —— 否则空行比有值行矮，
 * 就是「未配置的两行高度明显异常」的直接原因。
 */
.env-row .cur {
  display: flex;
  align-items: center;
  overflow: hidden;
  /*
   * padding 显式归零。
   *
   * 这个元素曾经因为命中全局 .empty 被加上 34px 上下内边距而撑高 83px。
   * 归零是第二道保险：以后哪怕再有别的全局类撞上来，也不会把行撑开。
   */
  padding: 0;
  color: var(--muted);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}

/*
 * 空值：只改颜色和斜体，绝不能用 .empty 这个类名。
 *
 * 全局 styles.css 里有个 .empty（空列表占位），带 padding: 34px 0。
 * 这里曾用 :class="{ empty: ... }" 表示「没配置」，于是空值行同时命中
 * 全局 .empty，被撑成 83px 高，把网格轨道顶到 68px —— 而 align-items: center
 * 是在那条超高的轨道里居中，表现就是「文字整体下沉、不居中」。
 * 换一个专属类名 unset，和全局语义类彻底分开。
 */
.env-row .cur.unset {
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
  line-height: var(--lh-tight);
  text-align: right;
  opacity: 0;
  transition: opacity 0.15s;
}

/* 编辑态的保存/取消：鼠标也能完成，不依赖键盘 */
.env-save {
  flex: none;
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
  flex: none;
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

/*
 * hosts 是多行内容，编辑时这一行要能长高。
 *
 * 其余四行钉死 42px（见上面的 grid-template-rows: 100%），
 * 只有 .multiline 把固定高度让给内容 —— 这是唯一的例外，
 * 因为一个能装下 5 行映射的编辑框不可能塞进 42px。
 */
.env-row.multiline {
  height: auto;
  min-height: var(--env-row-h);
  padding: 8px 14px;
  align-items: start;
}

/* hosts 编辑框：多行、等宽、和行内其他文字同字号 */
.env-textarea {
  width: 100%;
  min-height: 86px;
  padding: 5px var(--ctl-pad-x-sm);
  border: 1px solid rgba(34, 211, 238, 0.5);
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.3);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: var(--lh-body);
  resize: vertical;
  outline: none;
}

.env-textarea:focus {
  box-shadow: 0 0 0 3px rgba(34, 211, 238, 0.12);
}

.env-textarea::placeholder {
  color: var(--faint);
}

/* 位置那列的 hosts 路径很长，允许换行显示全 */
.env-row.multiline .where {
  white-space: normal;
  word-break: break-all;
}

.env-row:hover .hintcol,
.env-row.editing .hintcol {
  opacity: 1;
}

/*
 * 输入框和全局控件同高（--ctl-h = 24px）。
 *
 * 原来是 26px，比行里其他东西高一档，编辑时整行被顶高 ——
 * 双击前后高度不一样，看着像「页面在跳」。
 */
.env-input {
  width: 100%;
  height: var(--ctl-h);
  padding: 0 var(--ctl-pad-x-sm);
  border: 1px solid rgba(34, 211, 238, 0.5);
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.3);
  color: var(--ink);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: var(--fs-meta);
  line-height: var(--lh-tight);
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
  font-size: var(--fs-caption);
  font-weight: 700;
}

/*
 * npm 源的候选：一排横向排开，不换行。
 *
 * 换行的话候选多时这一行会变成两排，把行高顶起来 ——
 * 而它是同一张表里的一行，高度必须和其他三行一样。
 * 放不下就横向滚，代价比「整行突然变高」小得多。
 *
 * 滚动条要藏掉：行高是固定的 42px，露出 5px 的横条会把按钮挤掉一截。
 */
.env-opts {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 5px;
  overflow-x: auto;
  overflow-y: hidden;
  height: 100%;
  scrollbar-width: none;
}

.env-opts::-webkit-scrollbar {
  height: 0;
}

.env-opt {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  height: var(--ctl-h);
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.04);
  color: var(--muted);
  font-size: var(--fs-ctl);
  font-weight: 600;
  line-height: var(--lh-tight);
  white-space: nowrap;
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
  font-size: var(--fs-caption);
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
  font-size: var(--fs-meta);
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
