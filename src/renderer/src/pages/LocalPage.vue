<script setup lang="ts">
import { ref } from 'vue'
import PortsPage from './PortsPage.vue'
import SysViewPage from './SysViewPage.vue'

/**
 * 本机。
 *
 * 把「端口」与「系统视图」合成一页。它们本来各持有半个答案：
 * 端口页知道「3306 被 mysqld 占着」，服务页知道「MySQL80 在跑」，
 * 但两边用的是同一个 PID 空间，本来就该连起来看。
 *
 * 合并方式是两个页面各自以 embedded 模式嵌进来，而不是把它们的
 * 代码搬进这一个文件：
 *   - 端口页有进程树、回车解析、三种结束范围，是项目里最复杂的一页
 *   - 系统视图有四个子标签
 * 搬进来会让这个文件变成上千行，改动风险远大于收益。
 *
 * 两个子页各自渲染自己的工具栏与列表，这里只负责标签切换与页头。
 */

type Tab = 'ports' | 'system'

const tab = ref<Tab>('ports')

const tabs: { id: Tab; label: string; hint: string }[] = [
  {
    id: 'ports',
    label: '端口',
    hint: '监听端口的进程，可看链路、可结束。行上会标出对应的服务'
  },
  {
    id: 'system',
    label: '服务与自启',
    hint: '服务、启动项、计划任务、已装软件。服务行会标出占着的端口'
  }
]
</script>

<template>
  <section class="page local">
    <div class="page-head">
      <span class="page-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
          <rect x="3.4" y="5" width="17.2" height="6" rx="1.8" />
          <rect x="3.4" y="13" width="17.2" height="6" rx="1.8" />
          <circle cx="6.8" cy="8" r=".8" fill="currentColor" stroke="none" />
          <circle cx="6.8" cy="16" r=".8" fill="currentColor" stroke="none" />
        </svg>
      </span>
      <div class="page-head-text">
        <h1>本机</h1>
        <p class="sub">
          本机在跑什么、装了什么。端口和服务通过 PID
          关联：端口行标出对应服务，服务行标出占着的端口。
        </p>
      </div>
    </div>

    <div class="seg" role="group" aria-label="视图">
      <button
        v-for="item in tabs"
        :key="item.id"
        type="button"
        :title="item.hint"
        :aria-pressed="tab === item.id"
        @click="tab = item.id"
      >
        {{ item.label }}
      </button>
    </div>

    <!--
      用 v-show 而不是 v-if：两个子页都各自持有已加载的数据与搜索词，
      切回来时不该重新拉一遍。端口树尤其贵（整机进程表）。
    -->
    <PortsPage v-show="tab === 'ports'" embedded />
    <SysViewPage v-show="tab === 'system'" embedded />
  </section>
</template>
