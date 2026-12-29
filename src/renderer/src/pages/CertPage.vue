<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { CertItem, CertStore } from '../../../shared/contract'
import PageHead from '../components/PageHead.vue'

/**
 * 证书查看。只读。
 * 左边选存储，右边列证书；点一行看详情。按存储加载，不一次拉全机。
 */

const stores = ref<CertStore[]>([])
const storeId = ref('')
const certs = ref<CertItem[]>([])
const selected = ref('')
const keyword = ref('')
const loading = ref(true)
const error = ref<string | null>(null)

const visible = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return certs.value
  return certs.value.filter((item) =>
    [item.friendlyName, item.subject, item.issuer, item.thumbprint]
      .join('\n')
      .toLowerCase()
      .includes(q)
  )
})

const current = computed(
  () => visible.value.find((item) => item.thumbprint === selected.value) ?? null
)

function displayName(item: CertItem): string {
  if (item.friendlyName.trim()) return item.friendlyName.trim()
  const match = item.subject.match(/CN\s*=\s*([^,]+)/i)
  return match?.[1]?.trim() || item.subject || '（无名称）'
}

function statusText(item: CertItem): string {
  if (item.status === 'expired') return '已过期'
  if (item.status === 'soon') return `${item.daysLeft} 天后到期`
  return `${item.daysLeft} 天`
}

async function loadStores(): Promise<void> {
  const result = await window.toolset.certStores()
  if (!result.ok) {
    error.value = result.error
    loading.value = false
    return
  }
  stores.value = result.data
  if (!storeId.value && result.data[0]) storeId.value = result.data[0].id
  if (!storeId.value) loading.value = false
}

async function loadCerts(): Promise<void> {
  if (!storeId.value) {
    loading.value = false
    return
  }
  loading.value = true
  error.value = null
  const result = await window.toolset.certList(storeId.value)
  loading.value = false
  if (!result.ok) {
    error.value = result.error
    certs.value = []
    return
  }
  certs.value = result.data
  selected.value = result.data[0]?.thumbprint ?? ''
}

onMounted(async () => {
  await loadStores()
  await loadCerts()
})

watch(storeId, () => {
  void loadCerts()
})
</script>

<template>
  <section class="page split-page">
    <PageHead
      icon="cert"
      title="证书查看"
      sub="只读。左边选存储，右边按到期时间排列；即将过期和已过期会标出来。"
    >
      <template #actions>
        <button class="ghost" type="button" :disabled="loading" @click="loadCerts">
          {{ loading ? '读取中' : '刷新' }}
        </button>
      </template>
    </PageHead>

    <p v-if="error" class="notice danger">{{ error }}</p>

    <div class="split-body">
      <aside class="split-list">
        <div v-if="stores.length" class="split-scroll">
          <button
            v-for="item in stores"
            :key="item.id"
            type="button"
            class="split-item"
            :aria-current="storeId === item.id ? 'true' : undefined"
            @click="storeId = item.id"
          >
            <b>{{ item.name }}</b>
            <span>{{ item.scope }}</span>
          </button>
        </div>
        <div v-else class="split-empty">
          <p>{{ loading ? '正在读取…' : '没有可用的证书存储' }}</p>
        </div>
      </aside>

      <div class="split-work">
        <div class="split-work-head">
          <input
            v-model="keyword"
            class="ctl-sm"
            type="search"
            placeholder="按名称、颁发者、指纹过滤"
          />
          <span>{{ visible.length }} 张</span>
        </div>
        <div class="split-cert">
          <div v-if="visible.length" class="split-scroll">
            <button
              v-for="item in visible"
              :key="item.thumbprint"
              type="button"
              class="split-item"
              :class="{ soon: item.status === 'soon', expired: item.status === 'expired' }"
              :aria-current="selected === item.thumbprint ? 'true' : undefined"
              @click="selected = item.thumbprint"
            >
              <b>{{ displayName(item) }}</b>
              <span>{{ statusText(item) }}</span>
            </button>
          </div>
          <div v-else class="split-empty">
            <p v-if="loading">正在读取…</p>
            <template v-else-if="keyword.trim()">
              <p>没有匹配的证书</p>
              <span>换个关键词再试</span>
            </template>
            <template v-else>
              <p>这个存储里没有证书</p>
            </template>
          </div>
          <div v-if="current" class="split-detail">
            <p><b>主题</b>{{ current.subject }}</p>
            <p><b>颁发者</b>{{ current.issuer }}</p>
            <p><b>生效</b>{{ current.notBefore }}</p>
            <p><b>到期</b>{{ current.notAfter }}</p>
            <p><b>指纹</b>{{ current.thumbprint }}</p>
            <p><b>私钥</b>{{ current.hasPrivateKey ? '有' : '无' }}</p>
          </div>
          <div v-else-if="!loading" class="split-empty">
            <p>未选择证书</p>
            <span>选中列表里的证书后显示详情</span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
