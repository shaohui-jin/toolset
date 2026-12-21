/**
 * Jenkins 响应的解析。
 *
 * 单独成一个文件，不 import electron：这样 `node --test` 能直接跑，
 * 不用为了测一个纯函数去启动 Electron 的 net / safeStorage。
 * jenkins.ts 负责 HTTP，这里负责把脏数据整理成契约里的形状。
 */
import type { JenkinsBuildsResult } from '../shared/contract'

/** 默认取最近多少次构建。 */
export const BUILD_HISTORY_DEFAULT = 20
/** 上限：再大对 Jenkins 是负担，界面上也看不过来。 */
export const BUILD_HISTORY_MAX = 100

/**
 * 把 limit 夹到合法区间。
 *
 * 值来自 IPC，可能是 undefined / NaN / 负数 / 小数。
 */
export function clampBuildLimit(limit: unknown): number {
  const value = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : NaN
  const wanted = Number.isFinite(value) ? value : BUILD_HISTORY_DEFAULT
  return Math.min(Math.max(1, wanted), BUILD_HISTORY_MAX)
}

/**
 * 把 Jenkins 的 builds 响应整理成列表。
 *
 * 真实实例上遇到过的脏数据：缺 number、duration 是 null、顺序不是倒序、
 * builds 整个字段缺失。任何一种都不该让页面崩或显示 undefined。
 */
export function parseBuilds(raw: unknown, limit = BUILD_HISTORY_DEFAULT): JenkinsBuildsResult {
  const data = (raw ?? {}) as {
    builds?: {
      number?: unknown
      result?: unknown
      building?: unknown
      timestamp?: unknown
      duration?: unknown
    }[]
  }

  const list = (Array.isArray(data.builds) ? data.builds : [])
    .filter((item) => item && typeof item.number === 'number' && Number.isFinite(item.number))
    .map((item) => ({
      number: item.number as number,
      result: typeof item.result === 'string' ? item.result : null,
      building: item.building === true,
      timestamp: typeof item.timestamp === 'number' ? item.timestamp : 0,
      durationMs:
        typeof item.duration === 'number' && Number.isFinite(item.duration) ? item.duration : 0
    }))
    .sort((a, b) => b.number - a.number)

  return { builds: list.slice(0, limit), total: list.length }
}
