import type { InjectionKey } from 'vue'

/**
 * 由 App.vue 提供：按工具 id 切到对应页面。
 *
 * 体检页的「去处理」要跳到别的工具页，页面自己拿不到 App 的 openTool，
 * 所以用一个注入 key 传下去，避免在页面里引 App 或搞全局事件。
 */
export const OpenToolKey: InjectionKey<(id: string) => void> = Symbol('toolset-open-tool')
