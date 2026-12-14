<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { PortProcess } from '../../../shared/contract'

const rows = ref<PortProcess[]>([])
const error = ref<string | null>(null)
const loading = ref(true)
const keyword = ref('')
const busyPid = ref<number | null>(null)
const pending = ref<PortProcess | null>(null)
const notice = ref<string | null>(null)
const actionError = ref<string | null>(null)

const visibleRows = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter((row) =>
    `${row.ports.join(' ')} ${row.name} ${row.addresses.join(' ')}`.toLowerCase().includes(q)
  )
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

function askKill(row: PortProcess): void {
  notice.value = null
  actionError.value = null
  pending.value = row
}

function cancelKill(): void {
  pending.value = null
}

async function confirmKill(): Promise<void> {
  const row = pending.value
  if (!row) return
  pending.value = null
  busyPid.value = row.pid
  const result = await window.toolset.killProcess(row.pid)
  busyPid.value = null
  if (result.ok) {
    notice.value = `已结束 ${row.name}（PID ${row.pid}），占用的端口一起释放了。`
    actionError.value = null
    await load()
  } else {
    notice.value = null
    actionError.value = result.error
  }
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
      <input v-model="keyword" type="search" placeholder="按端口或进程名过滤" />
      <button class="ghost" type="button" :disabled="loading" @click="load">刷新</button>
    </div>
    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="actionError" class="notice danger">{{ actionError }}</p>
    <p v-if="visibleRows.length === 0" class="empty">{{ error ?? '没有监听中的端口' }}</p>
    <div v-for="row in visibleRows" :key="row.pid" class="row" :title="row.exePath">
      <span class="port">{{ row.ports.join(', ') }}</span>
      <span class="rowtext">
        <b>{{ row.name }}</b>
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
        结束 <b>{{ pending.name }}</b>（PID {{ pending.pid }}）？<br />
        端口 {{ pending.ports.join(', ') }} 会一起释放，该进程没保存的工作会丢失。
      </p>
      <div class="toolbar">
        <button class="ghost" type="button" @click="confirmKill">确认结束</button>
        <button class="texty" type="button" @click="cancelKill">取消</button>
      </div>
    </div>
  </section>
</template>
