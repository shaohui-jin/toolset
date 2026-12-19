<script setup lang="ts">
import { iconOf } from '../tools/icons'

/** 侧栏图标。形状数据在 tools/icons.ts，这里只负责渲染。 */
defineProps<{ id: string }>()
</script>

<template>
  <svg
    class="nav-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    aria-hidden="true"
  >
    <template v-for="(shape, index) in iconOf(id)" :key="index">
      <path v-if="shape.tag === 'path'" v-bind="shape.attrs" />
      <circle v-else-if="shape.tag === 'circle'" v-bind="shape.attrs" />
      <rect v-else v-bind="shape.attrs" />
    </template>
  </svg>
</template>
