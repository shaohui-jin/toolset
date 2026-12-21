<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { ProxyPlan, ProxyProfile, ProxyState, ProxyTargets } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 代理切换。
 *
 * 三处（系统 / git / npm）各自独立，方案里勾哪几处就写哪几处。
 * 界面的顺序固定为「先看差异，再点应用」：不看差异直接写，
 * 出问题的时候没人说得清改了什么。
 *
 * 全部在 HKCU 与用户目录下，不需要管理员权限，所以没有 UAC 弹窗。
 */

const state = ref<ProxyState | null>(null)
const error = ref<string | null>(null)
const notice = ref<string | null>(null)
const busy = ref(false)

/** 当前正在编辑/预览的方案。 */
const selectedId = ref<string>('')
const plan = ref<ProxyPlan | null>(null)

const editing = computed(() => Boolean(selectedId.value))
const selected = computed<ProxyProfile | null>(
  () => state.value?.profiles.find((item) => item.id === selectedId.value) ?? null
)

/* ---------- 编辑表单 ---------- */
const nameInput = ref('')
const httpInput = ref('')
const httpsInput = ref('')
const noProxyInput = ref('')
const targets = ref<ProxyTargets>({ system: true, git: true, npm: true })

function load(next: ProxyState): void {
  state.value = next
}

async function refresh(): Promise<void> {
  const result = await window.toolset.proxyState()
  if (result.ok) load(result.data)
  else error.value = result.error
}

function fill(profile: ProxyProfile | null): void {
  nameInput.value = profile?.name ?? ''
  httpInput.value = profile?.http ?? ''
  httpsInput.value = profile?.https ?? ''
  noProxyInput.value = profile?.noProxy ?? ''
  targets.value = {
    system: profile?.targets.system ?? true,
    git: profile?.targets.git ?? true,
    npm: profile?.targets.npm ?? true
  }
}

function startNew(): void {
  selectedId.value = ''
  plan.value = null
  fill(null)
  error.value = null
  notice.value = null
}

function startEdit(profile: ProxyProfile): void {
  selectedId.value = profile.id
  plan.value = null
  fill(profile)
  error.value = null
  notice.value = null
}

/**
 * 预览：把「当前值 → 目标值」算出来。
 *
 * 先保存再预览，保证看到的就是磁盘上那一份。不保存直接算的话，
 * 用户改了输入框却没点保存，预览结果和实际执行会对不上。
 */
async function preview(): Promise<void> {
  if (busy.value) return
  const name = nameInput.value.trim()
  if (!name) {
    error.value = '方案名不能为空'
    return
  }

  busy.value = true
  error.value = null
  notice.value = null

  const saved = await window.toolset.proxySaveProfile({
    id: selectedId.value,
    name,
    http: httpInput.value,
    https: httpsInput.value,
    noProxy: noProxyInput.value,
    targets: targets.value
  })
  if (!saved.ok) {
    busy.value = false
    error.value = saved.error
    return
  }
  load(saved.data)

  // 新建时 id 是主进程生成的，这里要拿到它才能预览。
  const profile =
    saved.data.profiles.find((item) => item.id === selectedId.value) ??
    saved.data.profiles.find((item) => item.name === name)
  if (!profile) {
    busy.value = false
    error.value = '保存后找不到这个方案，刷新页面再试'
    return
  }
  selectedId.value = profile.id

  const result = await window.toolset.proxyPlan(profile.id)
  busy.value = false
  if (result.ok) plan.value = result.data
  else error.value = result.error
}

/** 应用。必须先有预览结果 —— 没看差异就不让写。 */
async function apply(): Promise<void> {
  const profile = selected.value
  const current = plan.value
  if (!profile || !current || busy.value) return
  if (current.blockers.length > 0) {
    error.value = current.blockers.join('；')
    return
  }

  busy.value = true
  error.value = null
  const result = await window.toolset.proxyApply(profile.id)
  busy.value = false

  if (!result.ok) {
    error.value = result.error
    return
  }

  const failed = result.data.applied.filter((item) => !item.ok)
  if (failed.length > 0) {
    error.value = failed.map((item) => `${labelOf(item.target)}：${item.error}`).join('；')
  } else {
    notice.value = `已应用「${profile.name}」`
  }
  await refresh()
  plan.value = null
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
    notice.value = '已恢复为第一次改动之前的备份'
  }
  await refresh()
  plan.value = null
}

async function remove(profile: ProxyProfile): Promise<void> {
  if (busy.value) return
  busy.value = true
  const result = await window.toolset.proxyDeleteProfile(profile.id)
  busy.value = false
  if (result.ok) {
    load(result.data)
    if (selectedId.value === profile.id) startNew()
    notice.value = `已删除方案「${profile.name}」`
  } else {
    error.value = result.error
  }
}

function labelOf(target: 'system' | 'git' | 'npm'): string {
  return target === 'system' ? '系统代理' : target === 'git' ? 'git 代理' : 'npm 代理'
}

/** 差异表里「有没有真改动」：没有差异时应用按钮没意义。 */
const changed = computed(() => (plan.value?.changes ?? []).some((item) => item.from !== item.to))

onMounted(() => {
  void refresh()
})
</script>

<template>
  <section class="page">
    <PageHead
      icon="proxy"
      title="代理"
      sub="系统、git、npm 三处一起切。全部在用户配置里，不需要管理员权限，也不会弹 UAC。"
    />

    <div class="facts">
      <div class="fact">
        系统<b>{{ state?.actual.system || '直连' }}</b>
      </div>
      <div class="fact">
        git<b>{{ state?.actual.git || '直连' }}</b>
      </div>
      <div class="fact">
        npm<b>{{ state?.actual.npm || '直连' }}</b>
      </div>
    </div>

    <p v-if="notice" class="notice">{{ notice }}</p>
    <p v-if="error" class="notice danger">{{ error }}</p>

    <h2 class="sect">方案<span class="meta">选中后预览差异</span></h2>
    <p v-if="!state || state.profiles.length === 0" class="empty">还没有方案，先在下面新建一个</p>

    <div
      v-for="profile in state?.profiles ?? []"
      :key="profile.id"
      class="row"
      :class="{ active: state?.appliedProfileId === profile.id }"
    >
      <span class="rowtext">
        <b>{{ profile.name }}</b>
        <span v-if="state?.appliedProfileId === profile.id" class="badge">已应用</span>
        <span class="rowmeta">{{ profile.http || '直连' }}</span>
        <span class="rowmeta">
          {{
            [
              profile.targets.system ? '系统' : '',
              profile.targets.git ? 'git' : '',
              profile.targets.npm ? 'npm' : ''
            ]
              .filter(Boolean)
              .join(' / ') || '未选任何位置'
          }}
        </span>
      </span>
      <button class="texty" type="button" :disabled="busy" @click="startEdit(profile)">编辑</button>
      <button class="texty danger" type="button" :disabled="busy" @click="remove(profile)">
        删除
      </button>
    </div>

    <h2 class="sect">{{ editing ? '编辑方案' : '新建方案' }}</h2>
    <div class="inline-fields">
      <label class="field wide">
        <span>名称</span>
        <input
          v-model="nameInput"
          type="text"
          placeholder="例如：公司代理 / 本地直连"
          :disabled="busy"
        />
      </label>
    </div>
    <div class="inline-fields">
      <label class="field">
        <span>HTTP 代理</span>
        <input
          v-model="httpInput"
          type="text"
          placeholder="http://127.0.0.1:7890"
          :disabled="busy"
        />
      </label>
      <label class="field">
        <span>HTTPS 代理</span>
        <input v-model="httpsInput" type="text" placeholder="留空则沿用 HTTP" :disabled="busy" />
      </label>
      <label class="field wide">
        <span>不走代理</span>
        <input
          v-model="noProxyInput"
          type="text"
          placeholder="localhost,127.0.0.1,*.internal"
          :disabled="busy"
        />
      </label>
    </div>

    <div class="checks">
      <label class="checkline">
        <input v-model="targets.system" type="checkbox" :disabled="busy" />
        <span>系统代理（注册表，浏览器跟着变）</span>
      </label>
      <label class="checkline">
        <input v-model="targets.git" type="checkbox" :disabled="busy" />
        <span>git 代理（~/.gitconfig）</span>
      </label>
      <label class="checkline">
        <input v-model="targets.npm" type="checkbox" :disabled="busy" />
        <span>npm 代理（~/.npmrc）</span>
      </label>
    </div>

    <div class="toolbar">
      <button class="ghost" type="button" :disabled="busy" @click="preview">
        {{ busy ? '处理中' : '预览差异' }}
      </button>
      <button v-if="editing" class="texty" type="button" :disabled="busy" @click="startNew">
        新建一个
      </button>
      <button
        class="ghost danger"
        type="button"
        :disabled="busy || !state?.hasBackup"
        @click="restore"
      >
        恢复备份
      </button>
    </div>
    <p v-if="!state?.hasBackup" class="hint">
      还没有备份。第一次应用方案时会自动记下三处原值，之后才可以用「恢复备份」。
    </p>

    <!-- 差异预览：这是应用前唯一的一次确认机会 -->
    <template v-if="plan">
      <h2 class="sect">将要改动<span class="meta">确认后才写入</span></h2>
      <p v-if="plan.blockers.length > 0" class="notice danger">
        {{ plan.blockers.join('；') }}
      </p>
      <p v-for="(item, index) in plan.warnings" :key="`w-${index}`" class="notice">
        {{ item }}
      </p>
      <p v-if="plan.changes.length === 0" class="empty">没有勾选任何要写入的位置</p>

      <div v-for="change in plan.changes" :key="change.target" class="row">
        <span class="rowtext">
          <b>{{ labelOf(change.target) }}</b>
          <span class="rowmeta">{{ change.where }}</span>
          <span class="meta">
            {{ change.from || '（空）' }} → {{ change.to || '（清空，直连）' }}
          </span>
        </span>
        <span v-if="change.from === change.to" class="badge muted">无变化</span>
      </div>

      <div class="toolbar">
        <button
          class="ghost primary"
          type="button"
          :disabled="busy || plan.blockers.length > 0 || !changed"
          @click="apply"
        >
          确认写入
        </button>
        <button class="texty" type="button" :disabled="busy" @click="plan = null">取消</button>
      </div>
    </template>

    <template v-if="state && state.env.length > 0">
      <h2 class="sect">环境变量<span class="meta">只读，不由这里写入</span></h2>
      <div v-for="item in state.env" :key="item.key" class="row">
        <span class="rowtext">
          <b>{{ item.key }}</b>
          <span class="rowmeta">{{ item.value }}</span>
        </span>
      </div>
      <p class="hint">
        环境变量只影响新开的进程，改了容易让人误判「为什么没生效」，所以这里只展示不写。
      </p>
    </template>
  </section>
</template>
