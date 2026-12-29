import type { InjectionKey, Ref } from 'vue'
import type { Result, Settings } from '../../shared/contract'

/**
 * 设置是独立视图，不在工具注册表里。
 *
 * App.vue 持有唯一的偏好状态：首页按 disabledTools 过滤功能，设置页通过
 * 注入的上下文读写同一份数据，改一项首页立刻跟着变。
 */
export type SettingsTab = 'features' | 'preferences' | 'shortcuts' | 'about'

export interface SettingsContext {
  settings: Readonly<Ref<Settings>>
  /** 合并 patch 并落盘；成功后 App 里的 settings 会同步更新。 */
  update: (patch: Partial<Settings>) => Promise<Result<Settings>>
}

/** 打开设置视图；tab 省略时停在「功能开关」。 */
export type OpenSettings = (tab?: SettingsTab) => void

export const SettingsKey: InjectionKey<SettingsContext> = Symbol('toolset-settings')

export const OpenSettingsKey: InjectionKey<OpenSettings> = Symbol('toolset-open-settings')

/** 当前设置分区；设置页左侧导航通过 OpenSettings 切换。 */
export const SettingsTabKey: InjectionKey<Readonly<Ref<SettingsTab>>> =
  Symbol('toolset-settings-tab')
