<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import ToolIcon from './components/ToolIcon.vue'
import UpdateButton from './components/UpdateButton.vue'
import { installSelectAllGuard } from './select-all'
import { DEFAULT_TOOL, entries, groupTools, type ToolEntry } from './tools'

const all = entries()
const page = ref(DEFAULT_TOOL)
const groups = computed(() => groupTools(all))

/** 当前工具，用于顶部面包屑与页面挂载。 */
const current = computed<ToolEntry>(() => all.find((item) => item.id === page.value) ?? all[0]!)

function minimize(): void {
  void window.toolset.windowMinimize()
}

function toggleMaximize(): void {
  void window.toolset.windowToggleMaximize()
}

function closeWindow(): void {
  void window.toolset.windowClose()
}

const maximized = ref(false)
let stopMaximized: (() => void) | undefined
let stopSelectAll: (() => void) | undefined

onMounted(() => {
  stopSelectAll = installSelectAllGuard()
  stopMaximized = window.toolset.onWindowMaximized((value) => {
    maximized.value = value
  })
})

onUnmounted(() => {
  stopSelectAll?.()
  stopMaximized?.()
})
</script>

<template>
  <div class="shell" :class="{ maximized }">
    <aside class="side">
      <p class="brand drag">工具集</p>
      <nav class="nav">
        <template v-for="group in groups" :key="group.name">
          <p class="grouplabel">{{ group.name }}</p>
          <button
            v-for="tool in group.items"
            :key="tool.id"
            type="button"
            :title="tool.hint"
            :aria-current="page === tool.id ? 'page' : undefined"
            @click="page = tool.id"
          >
            <ToolIcon :id="tool.icon" />
            <span>{{ tool.name }}</span>
            <span v-if="tool.badge" class="nav-badge">{{ tool.badge }}</span>
          </button>
        </template>
      </nav>
      <UpdateButton />
    </aside>
    <div class="main">
      <div class="titlebar">
        <div class="topcrumb">
          <span>{{ current.group }}</span>
          <span class="sep">/</span>
          <b>{{ current.name }}</b>
        </div>
        <div class="window-controls">
          <button type="button" title="最小化" @click="minimize">最小化</button>
          <button
            type="button"
            :title="maximized ? '还原' : '最大化'"
            :aria-label="maximized ? '还原' : '最大化'"
            :data-restore="maximized ? 'true' : undefined"
            @click="toggleMaximize"
          >
            {{ maximized ? '还原' : '最大化' }}
          </button>
          <button type="button" class="close" title="关闭" @click="closeWindow">关闭</button>
        </div>
      </div>
      <main class="content">
        <!-- 按 key 重建：切页时旧页面的定时器与事件订阅要跟着卸载 -->
        <Suspense>
          <component :is="current.component" :key="current.id" />
        </Suspense>
      </main>
    </div>
  </div>
</template>
