<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref } from 'vue'
import type { CopyHintPayload } from '../../../shared/contract'

/**
 * 复制提示小窗的渲染进程。
 *
 * 只负责画：主进程推来内容 -> 渲染卡片或胶囊 -> 量好尺寸报回去定位。
 * 计时、自动消失、动作执行都在主进程，这里只上报悬停与点击。
 */

const payload = ref<CopyHintPayload | null>(null)
const seq = ref(0)
const hovered = ref(false)
const rootEl = ref<HTMLElement | null>(null)

const BADGES: Record<CopyHintPayload['kind'], string> = {
  json: '{ }',
  xml: 'XML',
  jwt: 'JWT',
  url: 'URL',
  target: '主机',
  path: '路径',
  timestamp: '时间',
  base64: 'B64',
  color: '颜色'
}

let stop: (() => void) | undefined

onMounted(() => {
  stop = window.toolset.onHintShow((next) => {
    payload.value = next
    hovered.value = false
    seq.value += 1
    void nextTick(() => {
      const el = rootEl.value
      if (!el) return
      void window.toolset.hintLayout({
        width: Math.ceil(el.offsetWidth),
        height: Math.ceil(el.offsetHeight)
      })
    })
  })
})

onUnmounted(() => {
  stop?.()
})

function onEnter(): void {
  hovered.value = true
  void window.toolset.hintHover(true)
}

function onLeave(): void {
  hovered.value = false
  void window.toolset.hintHover(false)
}

function act(index: number): void {
  void window.toolset.hintAction(index)
}

function close(): void {
  void window.toolset.hintDismiss()
}
</script>

<template>
  <div v-if="payload" ref="rootEl" class="hint-root" :class="payload.style">
    <div
      :key="seq"
      class="hint-card"
      :class="payload.style"
      :data-kind="payload.kind"
      :data-theme="payload.theme"
      @pointerenter="onEnter"
      @pointerleave="onLeave"
    >
      <div class="hint-row">
        <span class="hint-badge">{{ BADGES[payload.kind] }}</span>
        <div class="hint-text">
          <b class="hint-title">{{ payload.title }}</b>
          <span class="hint-preview">{{ payload.preview }}</span>
        </div>
        <div class="hint-acts">
          <button
            v-for="(label, index) in payload.actions"
            :key="label"
            type="button"
            class="hint-act"
            :class="index === 0 ? 'primary' : 'secondary'"
            @click="act(index)"
          >
            {{ label }}
          </button>
        </div>
        <button type="button" class="hint-close" aria-label="关闭" @click="close">×</button>
      </div>
      <div class="hint-timer">
        <i :class="{ paused: hovered }" :style="{ animationDuration: `${payload.timeoutMs}ms` }" />
      </div>
    </div>
  </div>
</template>
