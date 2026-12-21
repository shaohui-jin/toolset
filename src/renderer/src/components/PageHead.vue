<script setup lang="ts">
import { iconOf } from '../tools/icons'

/**
 * 页头：图标 + 标题 + 副标题 + 右侧动作。
 *
 * 之前 13 个页面里有三种写法并存：带图标的、只有裸 <h1> 的、
 * 以及 Jenkins 自成一派的顶栏。同一个位置三种外观，切换页面时
 * 标题的字号、图标的有无都在变，看起来像几个不同的应用拼在一起。
 *
 * 现在统一走这里。图标复用侧栏那份数据（tools/icons.ts），
 * 不再每页手写 SVG —— 原先项目页和压缩包页的 path 是复制粘贴的，
 * 改一处必然漏另一处。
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
