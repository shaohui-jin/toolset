import type { InjectionKey, Ref } from 'vue'

/** 页面跳转时携带的参数，例如 `{ tool: 'jwt-decode', text: '...' }`、`{ store, attention }`。 */
export type ToolPayload = Record<string, string>

/**
 * 由 App.vue 提供：按工具 id 切到对应页面，可带一组参数。
 *
 * 体检页的「去处理」、首页剪贴板识别的「格式化 / 解码」都要跳到别的工具页
 * 并把上下文带过去，所以用一个注入 key 传下去。
 */
export const OpenToolKey: InjectionKey<(id: string, payload?: ToolPayload) => void> =
  Symbol('toolset-open-tool')

/** 最近一次跳转携带的参数；普通打开时为 null。目标页注入它来读取上下文。 */
export const ToolPayloadKey: InjectionKey<Readonly<Ref<ToolPayload | null>>> =
  Symbol('toolset-tool-payload')
