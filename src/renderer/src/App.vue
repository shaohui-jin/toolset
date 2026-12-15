<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { groupTools, tools } from './catalog'
import UpdateButton from './components/UpdateButton.vue'
import DiskPage from './pages/DiskPage.vue'
import HostsPage from './pages/HostsPage.vue'
import ImagePage from './pages/ImagePage.vue'
import NodePage from './pages/NodePage.vue'
import PortsPage from './pages/PortsPage.vue'
import RegistryPage from './pages/RegistryPage.vue'

const page = ref('ports')
const groups = computed(() => groupTools(tools))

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
            {{ tool.name }}
          </button>
        </template>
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
      <HostsPage v-else-if="page === 'hosts'" />
      <RegistryPage v-else-if="page === 'registry'" />
      <DiskPage v-else-if="page === 'disk'" />
      <ImagePage v-else-if="page === 'image'" />
      <NodePage v-else />
    </main>
  </div>
</template>
