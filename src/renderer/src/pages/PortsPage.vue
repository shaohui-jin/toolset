<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { KillMode, KillOutcome, KillTarget, PortProcess } from '../../../shared/contract'

const rows = ref<PortProcess[]>([])
const error = ref<string | null>(null)
const loading = ref(true)
const keyword = ref('')
const busyPid = ref<number | null>(null)
const pending = ref<PortProcess | null>(null)
const notice = ref<string | null>(null)
const actionError = ref<string | null>(null)

/** 输入框回车查出来的结束目标。为 null 时表示没有待确认的查询。 */
const target = ref<KillTarget | null>(null)
const targetBusy = ref(false)

const visibleRows = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return rows.value
  // 端口、进程名、地址、PID 都能命中：想按 PID 定位时直接输数字即可。
  return rows.value.filter((row) =>
    `${row.ports.join(' ')} ${row.name} ${row.pid} ${row.addresses.join(' ')}`
      .toLowerCase()
      .includes(q)
  )
})

/** 预览标题。拼成一个字符串再渲染，避免模板换行在「PID 1308」和逗号之间多出一个空格。 */
const targetHead = computed(() => {
  const current = target.value
  if (!current) return ''
  const label = current.label || '没有解析出目标'
  return current.processes.length > 0 ? `${label}，共 ${current.processes.length} 个进程` : label
})

async function load(): Promise<void> {
  loading.value = true
  const result = await window.toolset.listPorts()
  if (result.ok) {
    rows.value = result.data
    error.value = null
  } else {
    rows.value = []
    error.value = result.error
  }
  loading.value = false
}

function clearMessages(): void {
  notice.value = null
  actionError.value = null
}

/** 回车：把当前输入解析成结束目标，先给人看会杀掉什么。 */
async function previewKill(): Promise<void> {
  const query = keyword.value.trim()
  clearMessages()
  pending.value = null
  target.value = null
  if (!query) {
    actionError.value = '先输入端口、PID 或进程名'
    return
  }
  targetBusy.value = true
  const result = await window.toolset.resolveKill(query)
  targetBusy.value = false
  if (!result.ok) {
    actionError.value = result.error
    return
  }
  target.value = result.data
}

function cancelQuery(): void {
  target.value = null
}

/** 确认执行。把预览里看到的 PID 一并送过去，避免这段时间里进程变了还照旧杀。 */
async function confirmQuery(): Promise<void> {
  const current = target.value
  if (!current || current.blocked || current.processes.length === 0) return
  const query = keyword.value.trim()
  const pids = current.processes.map((item) => item.pid)
  target.value = null
  targetBusy.value = true
  const result = await window.toolset.killByQuery(query, pids)
  targetBusy.value = false

  if (!result.ok) {
    actionError.value = result.error
    return
  }
  notice.value = describeOutcome(result.data)
  await load()
}

function askKill(row: PortProcess): void {
  clearMessages()
  target.value = null
  pending.value = row
}

function cancelKill(): void {
  pending.value = null
}

function describeOutcome(outcome: KillOutcome): string {
  const { killed, vanished, name, failed } = outcome

  // vanished 是「轮到自己之前就已经退出」的进程，按名批量结束时很常见：
  // 主进程一倒，子进程跟着散掉，Stop-Process 就会报「找不到进程」。
  // 它们确实已经关了，不能算失败，也不该显示成「没结束」。
  const head =
    killed === 0
      ? vanished > 0
        ? `${name} 的进程都已经自行退出`
        : `没有结束任何 ${name} 进程`
      : killed === 1
        ? `已结束 ${name}`
        : `已结束 ${killed} 个 ${name} 进程`

  const parts = [head]
  if (vanished > 0 && killed > 0) {
    parts.push(`另有 ${vanished} 个在轮到之前已自行退出`)
  }
  if (failed.length > 0) {
    // 失败原因照抄系统原文，权限不够居多（提权进程、系统服务）。
    const first = failed[0]
    parts.push(`${failed.length} 个没结束，第一个（PID ${first.pid}）：${first.error}`)
  }
  return `${parts.join('；')}。`
}

async function confirmKill(mode: KillMode): Promise<void> {
  const row = pending.value
  if (!row) return
  pending.value = null
  busyPid.value = row.pid
  const result = await window.toolset.killProcess(row.pid, mode)
  busyPid.value = null

  if (!result.ok) {
    actionError.value = result.error
    return
  }
  notice.value = describeOutcome(result.data)
  await load()
}

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="page">
    <h1>端口</h1>
    <p class="sub">结束的是整个进程。同一 PID 占了多个端口时会一起释放。</p>
    <div class="toolbar">
      <input
        v-model="keyword"
        type="search"
        placeholder="查找并结束：端口 / PID / 进程名，回车确认"
        @keyup.enter="previewKill"
      />
      <button class="ghost" type="button" :disabled="loading" @click="load">刷新</button>
    </div>
    <p class="hint">
      纯数字先当端口查，查不到再当 PID。要明确指定就写
      <code>pid:1234</code>、<code>port:5173</code>、<code>name:chrome</code>。
    </p>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="actionError" class="notice danger">{{ actionError }}</p>

    <!-- 回车之后的预览：先看清会结束哪些进程，再决定点不点确认 -->
    <div v-if="target" class="confirm">
      <p>
        <b>{{ targetHead }}</b>
      </p>
      <p v-if="target.note" class="meta">{{ target.note }}</p>
      <p v-if="target.blocked" class="meta danger-text">{{ target.blocked }}</p>
      <div v-if="target.processes.length > 0" class="target-list">
        <div v-for="item in target.processes" :key="item.pid" class="target-row">
          <span class="target-pid">PID {{ item.pid }}</span>
          <span class="target-name">{{ item.name }}</span>
          <span class="target-ports">{{
            item.listening ? `端口 ${item.ports.join(', ')}` : '未监听端口'
          }}</span>
        </div>
      </div>
      <div class="toolbar">
        <button
          v-if="target.processes.length > 0 && !target.blocked"
          class="ghost danger"
          type="button"
          :disabled="targetBusy"
          @click="confirmQuery"
        >
          确认结束 {{ target.processes.length }} 个
        </button>
        <button class="texty" type="button" @click="cancelQuery">取消</button>
      </div>
    </div>

    <p v-if="visibleRows.length === 0" class="empty">{{ error ?? '没有监听中的端口' }}</p>
    <div v-for="row in visibleRows" :key="row.pid" class="row" :title="row.exePath">
      <span class="port">{{ row.ports.join(', ') }}</span>
      <span class="rowtext">
        <b>{{ row.name }}</b>
        <span
          v-if="row.sameNameCount > 1"
          class="badge muted"
          :title="`本机同名进程 ${row.sameNameCount} 个`"
        >
          {{ row.sameNameCount }} 个
        </span>
        <span class="rowmeta">
          {{ row.addresses.join(', ') }} · PID {{ row.pid
          }}<template v-if="row.exePath"> · {{ row.exePath }}</template>
        </span>
      </span>
      <button
        class="texty danger"
        type="button"
        :disabled="busyPid === row.pid"
        @click="askKill(row)"
      >
        {{ busyPid === row.pid ? '结束中' : '结束' }}
      </button>
    </div>

    <div v-if="pending" class="confirm">
      <p>
        结束 <b>{{ pending.name }}</b>（PID {{ pending.pid }}）？
      </p>
      <p v-if="pending.sameNameCount > 1" class="meta">
        {{ pending.name }} 在本机共有 {{ pending.sameNameCount }}
        个进程。只结束这一个，通常会被重新拉起来。
      </p>
      <p v-else class="meta">
        端口 {{ pending.ports.join(', ') }} 会一起释放，没保存的工作会丢失。
      </p>
      <div class="toolbar">
        <button class="ghost" type="button" @click="confirmKill('single')">
          {{ pending.sameNameCount > 1 ? '只结束这一个' : '确认结束' }}
        </button>
        <button
          v-if="pending.sameNameCount > 1"
          class="ghost danger"
          type="button"
          @click="confirmKill('all-by-name')"
        >
          结束全部 {{ pending.sameNameCount }} 个
        </button>
        <button class="texty" type="button" @click="cancelKill">取消</button>
      </div>
    </div>
  </section>
</template>
