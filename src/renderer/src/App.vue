<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { tools } from './catalog'
import UpdateButton from './components/UpdateButton.vue'
import NodePage from './pages/NodePage.vue'
import PortsPage from './pages/PortsPage.vue'

const page = ref('ports')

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

onMounted(() => {
  stopMaximized = window.toolset.onWindowMaximized((value) => {
    maximized.value = value
  })
})

onUnmounted(() => {
  stopMaximized?.()
})
</script>

<template>
  <div class="shell" :class="{ maximized }">
    <aside class="side">
      <p class="brand drag">工具集</p>
      <nav class="nav">
        <button
          v-for="tool in tools"
          :key="tool.id"
          type="button"
          :aria-current="page === tool.id ? 'page' : undefined"
          @click="page = tool.id"
        >
          {{ tool.name }}
        </button>
      </nav>
      <UpdateButton />
    </aside>
    <main class="content">
      <div class="window-controls">
        <button type="button" @click="minimize">最小化</button>
        <button type="button" @click="toggleMaximize">最大化</button>
        <button type="button" class="close" @click="closeWindow">关闭</button>
      </div>
      <PortsPage v-if="page === 'ports'" />
      <NodePage v-else />
    </main>
  </div>
</template>
