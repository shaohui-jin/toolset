<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { HostsProfile, HostsSnapshot } from '../../../shared/contract'

const snapshot = ref<HostsSnapshot | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)

const editingId = ref<string>('')
const nameInput = ref('')
const entriesInput = ref('')

const editing = computed(() => Boolean(editingId.value))

function load(state: HostsSnapshot): void {
  snapshot.value = state
}

async function refresh(): Promise<void> {
  const result = await window.toolset.hostsSnapshot()
  if (result.ok) load(result.data)
  else error.value = result.error
}

function startNew(): void {
  editingId.value = ''
  nameInput.value = ''
  entriesInput.value = ''
  notice.value = null
  error.value = null
}

function startEdit(profile: HostsProfile): void {
  editingId.value = profile.id
  nameInput.value = profile.name
  entriesInput.value = profile.entries.join('\n')
  notice.value = null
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
    editingId.value = ''
  } else {
    error.value = result.error
  }
}

async function removeProfile(profile: HostsProfile): Promise<void> {
  if (busy.value) return
  busy.value = true
  const result = await window.toolset.hostsDeleteProfile(profile.id)
  busy.value = false
  if (result.ok) {
    load(result.data)
    notice.value = `已删除方案「${profile.name}」`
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

onMounted(() => {
  void refresh()
})
</script>

<template>
  <section class="page">
    <h1>hosts</h1>
    <p class="sub">
      只改自己那一段托管块，你的其他内容一个字都不动。写入需要管理员权限，会弹系统确认框。
    </p>

    <div class="facts">
      <div class="fact wide">
        文件<b>{{ snapshot?.file ?? '—' }}</b>
      </div>
      <div class="fact">
        可读<b>{{ snapshot?.readable ? '是' : '否' }}</b>
      </div>
      <div class="fact">
        托管行<b>{{ snapshot?.managed.length ?? 0 }}</b>
      </div>
    </div>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <h2 class="sect">方案<span class="meta">选中后可应用</span></h2>
    <p v-if="!snapshot || snapshot.profiles.length === 0" class="empty">还没有方案，先新建一个</p>

    <div
      v-for="profile in snapshot?.profiles ?? []"
      :key="profile.id"
      class="row"
      :class="{ active: snapshot?.appliedProfileId === profile.id }"
    >
      <span class="rowtext">
        <b>{{ profile.name }}</b>
        <span v-if="snapshot?.appliedProfileId === profile.id" class="badge">已应用</span>
        <span class="rowmeta">{{ profile.entries.length }} 条映射</span>
      </span>
      <button class="texty" type="button" :disabled="busy" @click="startEdit(profile)">编辑</button>
      <button class="texty" type="button" :disabled="busy" @click="apply(profile)">应用</button>
      <button class="texty danger" type="button" :disabled="busy" @click="removeProfile(profile)">
        删除
      </button>
    </div>

    <h2 class="sect">{{ editing ? '编辑方案' : '新建方案' }}</h2>
    <div class="inline-fields">
      <label class="field wide">
        <span>名称</span>
        <input v-model="nameInput" type="text" placeholder="例如：指向本地前端" :disabled="busy" />
      </label>
    </div>
    <textarea
      v-model="entriesInput"
      class="code-input"
      rows="6"
      spellcheck="false"
      placeholder="127.0.0.1 api.example.com&#10;127.0.0.1 admin.example.com"
      :disabled="busy"
    />
    <p class="hint">每行一条，格式是「IP 域名」，一个 IP 后面可以跟多个域名。</p>

    <div class="toolbar">
      <button class="ghost" type="button" :disabled="busy" @click="saveProfile">
        {{ editing ? '保存修改' : '新建方案' }}
      </button>
      <button v-if="editing" class="texty" type="button" :disabled="busy" @click="startNew">
        取消编辑
      </button>
      <button
        class="ghost danger"
        type="button"
        :disabled="busy || !snapshot?.hasBackup"
        @click="restore"
      >
        恢复备份
      </button>
    </div>
    <p v-if="!snapshot?.hasBackup" class="hint">
      还没有备份。第一次应用方案时会自动备份原 hosts，之后才可以用「恢复」。
    </p>

    <h2 class="sect">当前托管块</h2>
    <p v-if="!snapshot || snapshot.managed.length === 0" class="empty">还没有写入任何映射</p>
    <pre v-else class="log">{{ snapshot.managed.join('\n') }}</pre>

    <h2 class="sect">你的其他内容<span class="meta">只读，不会被修改</span></h2>
    <p v-if="!snapshot || snapshot.others.length === 0" class="empty">没有其他内容</p>
    <pre v-else class="log">{{ snapshot.others.join('\n') }}</pre>
  </section>
</template>
