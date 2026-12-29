<script setup lang="ts">
import { iconOf } from '../tools/icons'

/**
 * 页头：图标 + 标题 + 副标题 + 右侧动作。
 * 返回首页由上方命令条的面包屑承担，这里不再重复放返回按钮。
 */
withDefaults(
  defineProps<{
    /** 图标 id，对应 tools/icons.ts 的键。 */
    icon: string
    title: string
    sub?: string
  }>(),
  { sub: '' }
)
</script>

<template>
  <div class="page-head">
    <span class="page-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
        <template v-for="(shape, index) in iconOf(icon)" :key="index">
          <path v-if="shape.tag === 'path'" v-bind="shape.attrs" />
          <circle v-else-if="shape.tag === 'circle'" v-bind="shape.attrs" />
          <rect v-else v-bind="shape.attrs" />
        </template>
      </svg>
    </span>
    <div class="page-head-text">
      <h1>{{ title }}</h1>
      <p v-if="sub" class="sub">{{ sub }}</p>
    </div>
    <div v-if="$slots.actions" class="page-head-act">
      <slot name="actions" />
    </div>
  </div>
</template>
