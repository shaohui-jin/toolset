<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { groupTools, tools } from './catalog'
import UpdateButton from './components/UpdateButton.vue'
import DiskPage from './pages/DiskPage.vue'
import HostsPage from './pages/HostsPage.vue'
import ImagePage from './pages/ImagePage.vue'
import JenkinsPage from './pages/JenkinsPage.vue'
import NodePage from './pages/NodePage.vue'
import PortsPage from './pages/PortsPage.vue'
import ProjectsPage from './pages/ProjectsPage.vue'
import RegistryPage from './pages/RegistryPage.vue'

const page = ref('ports')
const groups = computed(() => groupTools(tools))

/** 当前工具，用于顶部面包屑。 */
const current = computed(() => tools.find((item) => item.id === page.value) ?? tools[0]!)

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
            <svg
              class="nav-icon"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.7"
              aria-hidden="true"
            >
              <template v-if="tool.id === 'projects'">
                <path
                  d="M3 7.6A2.6 2.6 0 0 1 5.6 5h3.1a2 2 0 0 1 1.6.8l1 1.4h7.1A2.6 2.6 0 0 1 21 9.8v7.6A2.6 2.6 0 0 1 18.4 20H5.6A2.6 2.6 0 0 1 3 17.4z"
                />
              </template>
              <template v-else-if="tool.id === 'jenkins'">
                <rect x="3.4" y="4.2" width="17.2" height="15.6" rx="2.6" />
                <path d="M3.4 9.2h17.2" />
                <circle cx="6.6" cy="6.7" r=".7" fill="currentColor" stroke="none" />
                <circle cx="9.2" cy="6.7" r=".7" fill="currentColor" stroke="none" />
                <path d="M7.6 13.4h3.4M7.6 16.4h6.6" stroke-linecap="round" />
                <path d="M16.2 12.6l1.6 1.6-1.6 1.6" stroke-linecap="round" />
              </template>
              <template v-else-if="tool.id === 'ports'">
                <circle cx="12" cy="12" r="2.6" />
                <path
                  d="M12 2.6v3.2M12 18.2v3.2M2.6 12h3.2M18.2 12h3.2M5.4 5.4l2.2 2.2M16.4 16.4l2.2 2.2M18.6 5.4l-2.2 2.2M7.6 16.4l-2.2 2.2"
                  stroke-linecap="round"
                />
              </template>
              <template v-else-if="tool.id === 'hosts'">
                <circle cx="12" cy="12" r="9" />
                <path
                  d="M3 12h18M12 3c2.5 2.4 4 5.6 4 9s-1.5 6.6-4 9c-2.5-2.4-4-5.6-4-9s1.5-6.6 4-9z"
                />
              </template>
              <template v-else-if="tool.id === 'node'">
                <path d="M12 3l7.5 4.3v9.4L12 21l-7.5-4.3V7.3z" />
                <circle cx="12" cy="12" r="2.6" />
              </template>
              <template v-else-if="tool.id === 'registry'">
                <path d="M4 16.5a8 8 0 1 1 16 0" />
                <path d="M12 12.5l3.6-3.6" stroke-linecap="round" />
                <circle cx="12" cy="12.5" r="1.2" />
              </template>
              <template v-else-if="tool.id === 'disk'">
                <rect x="3" y="6" width="18" height="12" rx="2.4" />
                <path d="M3 12.4h18" />
                <circle cx="16.8" cy="15.2" r=".9" fill="currentColor" stroke="none" />
              </template>
              <template v-else-if="tool.id === 'image'">
                <rect x="3.2" y="4.6" width="17.6" height="14.8" rx="2.4" />
                <circle cx="8.6" cy="9.4" r="1.5" />
                <path
                  d="m3.6 16.4 4.2-3.8c.6-.5 1.5-.5 2.1 0l3 2.7 1.6-1.4c.6-.5 1.5-.5 2 .1l2.7 2.6"
                />
              </template>
            </svg>
            <span>{{ tool.name }}</span>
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
        <ProjectsPage v-if="page === 'projects'" />
        <JenkinsPage v-else-if="page === 'jenkins'" />
        <PortsPage v-else-if="page === 'ports'" />
        <HostsPage v-else-if="page === 'hosts'" />
        <RegistryPage v-else-if="page === 'registry'" />
        <DiskPage v-else-if="page === 'disk'" />
        <ImagePage v-else-if="page === 'image'" />
        <NodePage v-else />
      </main>
    </div>
  </div>
</template>
