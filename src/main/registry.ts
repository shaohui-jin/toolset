import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RegistrySource, RegistrySpeed, RegistryState } from '../shared/contract'
import { ensureUnifiedBackup, hasUnifiedBackup, readUnifiedBackup } from './proxy'

/**
 * npm 源测速与切换。
 *
 * 测速分两段，因为它们是两件不同的事：
 *   - 元数据：装包时要先拉 package 文档，走 npm 的 abbreviated 格式（1/3 体积）
 *   - tarball：真正下包
 * 只用其中一项都会失真。这里两段都测，但 tarball 用 Range 只取 1MB，
 * 否则官方源下一个 4MB 包要 23 秒，页面会卡到没法用。
 *
 * 切换只改 ~/.npmrc 里的 registry 那一行。其余行（scope 源、electron_mirror 之类）
 * 必须逐字保留 —— 那是用户自己配的，覆盖掉等于破坏环境。
 */

const USER_NPMRC = join(homedir(), '.npmrc')

/** 测速用的包：体积够大能测出差异，又是几乎所有项目都会装的。 */
const PROBE_PACKAGE = 'typescript/-/typescript-5.9.3.tgz'
const PROBE_BYTES = 1024 * 1024
const TIMEOUT_MS = 10_000
const ROUNDS = 2

export const SOURCES: RegistrySource[] = [
  { id: 'npmjs', name: 'npmjs 官方', url: 'https://registry.npmjs.org' },
  { id: 'npmmirror', name: 'npmmirror', url: 'https://registry.npmmirror.com' },
  { id: 'tencent', name: '腾讯云', url: 'https://mirrors.cloud.tencent.com/npm' },
  { id: 'huawei', name: '华为云', url: 'https://mirrors.huaweicloud.com/repository/npm' }
]

/**
 * 读 ~/.npmrc。
 *
 * 「文件不存在」与「读了但失败」必须区分：前者可以安全地当成空文件，
 * 后者若也返回空串，setRegistry 会把整份配置覆盖成只有 registry 一行，
 * 而且因为内容为空连备份都不会生成，用户的 scope 源与 token 就永久丢了。
 */
function readNpmrc(): string {
  if (!existsSync(USER_NPMRC)) return ''
  try {
    return readFileSync(USER_NPMRC, 'utf8')
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    throw new Error(`读不了 ${USER_NPMRC}，为了不覆盖你的配置，已中止：${text}`)
  }
}

/** 从 npmrc 文本里取 registry。没有配置时返回 null，不猜默认源。 */
export function readRegistry(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*registry\s*=\s*(.+?)\s*$/)
    if (match) return match[1] ?? null
  }
  return null
}

/**
 * 把 npmrc 里的 registry 换成目标值，其他行原样保留。
 * 没有 registry 行时追加到末尾；有多个时只改第一处。
 */
export function writeRegistry(text: string, url: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  let replaced = false
  const next = lines.map((line) => {
    if (replaced) return line
    if (/^\s*registry\s*=/.test(line)) {
      replaced = true
      return `registry=${url}`
    }
    return line
  })
  if (!replaced) next.push(`registry=${url}`)

  /*
   * 末尾的空串要清掉再统一补一个换行。
   * 原文本以换行结尾时 split 会多出一个 ''，不去掉的话
   * 每次切换都会多长一个空行（幂等测试就是卡在这里）。
   */
  while (next.length > 0 && next[next.length - 1] === '') next.pop()
  return `${next.join(eol)}${eol}`
}

export function assertRegistryUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) throw new Error('源地址不能为空')
  return validateRegistryUrl(url)
}

/**
 * 校验源地址，允许空串。
 *
 * 空串在「直接改配置」的语境里是合法值，表示「这一项不参与，保持现状」。
 * 和 assertRegistryUrl 的区别只有这一条 —— 切换源必须给地址，
 * 但保存一份代理配置时可以不碰源。
 */
export function validateRegistryUrl(url: unknown): string {
  if (typeof url !== 'string') throw new Error('源地址必须是字符串')
  const value = url.trim()
  if (!value) return ''
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('源地址不是合法的 URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('源地址只支持 http 或 https')
  }
  return value.replace(/\/+$/, '')
}

async function timedFetch(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    return await fetchWithRedirects(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** npm 镜像常见 302，fetch 默认跟随，这里显式写出来免得依赖默认行为。 */
async function fetchWithRedirects(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'follow' })
}

function median(values: number[]): number | null {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (clean.length === 0) return null
  const mid = Math.floor(clean.length / 2)
  return clean.length % 2 === 0
    ? ((clean[mid - 1] ?? 0) + (clean[mid] ?? 0)) / 2
    : (clean[mid] ?? null)
}

async function measureMeta(source: RegistrySource): Promise<number> {
  const started = Date.now()
  const res = await timedFetch(`${source.url}/vue`, {
    headers: {
      // npm 实际用的精简文档，体积约为全量的 1/3。不带这个头测出来的是另一个东西。
      accept: 'application/vnd.npm.install-v1+json'
    }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  await res.arrayBuffer()
  return Date.now() - started
}

async function measureTarball(source: RegistrySource): Promise<number> {
  const started = Date.now()
  const res = await timedFetch(`${source.url}/${PROBE_PACKAGE}`, {
    headers: { range: `bytes=0-${PROBE_BYTES - 1}` }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buffer = await res.arrayBuffer()
  const seconds = Math.max((Date.now() - started) / 1000, 0.001)
  return buffer.byteLength / 1024 / 1024 / seconds
}

export async function test(
  onProgress?: (tested: number, total: number) => void
): Promise<RegistrySpeed[]> {
  const results: RegistrySpeed[] = []
  const total = SOURCES.length
  onProgress?.(0, total)

  for (const source of SOURCES) {
    const metaRuns: number[] = []
    const speedRuns: number[] = []
    let error: string | null = null

    for (let round = 0; round < ROUNDS; round++) {
      try {
        metaRuns.push(await measureMeta(source))
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
      try {
        speedRuns.push(await measureTarball(source))
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
      // 两轮之间喘一下，避免连续请求被限速，测出来的差距失真。
      if (round < ROUNDS - 1) await new Promise((done) => setTimeout(done, 300))
    }

    const metaMs = median(metaRuns)
    const mbps = median(speedRuns)
    results.push({
      id: source.id,
      name: source.name,
      url: source.url,
      metaMs: metaMs === null ? null : Math.round(metaMs),
      mbps: mbps === null ? null : Math.round(mbps * 100) / 100,
      error: metaMs === null && mbps === null ? (error ?? '连接失败') : null
    })
    onProgress?.(results.length, total)
  }

  // 快的排前面：先比 tarball 速度（装包体验的主要来源），再看元数据耗时。
  return results.sort((a, b) => {
    const speedA = a.mbps ?? -1
    const speedB = b.mbps ?? -1
    if (speedB !== speedA) return speedB - speedA
    return (a.metaMs ?? Number.MAX_SAFE_INTEGER) - (b.metaMs ?? Number.MAX_SAFE_INTEGER)
  })
}

let lastSpeeds: RegistrySpeed[] = []

export async function state(): Promise<RegistryState> {
  const text = readNpmrc()
  return {
    current: readRegistry(text),
    userconfig: USER_NPMRC,
    sources: SOURCES,
    speeds: lastSpeeds,
    /*
     * 备份现在统一由 proxy.ts 管（ProxyBackup 里含 registry 原值）。
     * 这里只报「能不能还原」，和代理页共用同一个判断。
     */
    hasBackup: await hasUnifiedBackup()
  }
}

export async function testAndRemember(
  onProgress?: (tested: number, total: number) => void
): Promise<RegistrySpeed[]> {
  lastSpeeds = await test(onProgress)
  return lastSpeeds
}

/**
 * 切换源（独立入口）。
 *
 * 合并页走的是 proxy.apply，这里保留是为了 IPC 兼容 ——
 * 单独调它时同样要在改动前记下原值，否则「还原」会变成回到上一次而不是原样。
 */
export async function setRegistry(url: unknown): Promise<RegistryState> {
  const value = assertRegistryUrl(url)
  const text = readNpmrc()
  await ensureUnifiedBackup()
  writeFileSync(USER_NPMRC, writeRegistry(text, value), 'utf8')
  return state()
}

/** 还原 registry 那一行。由 proxy.restore 统一调用，不单独暴露给界面。 */
export async function restoreRegistryOnly(original: string): Promise<void> {
  const text = readNpmrc()
  writeFileSync(USER_NPMRC, writeRegistry(text, original), 'utf8')
}

export async function restore(): Promise<RegistryState> {
  const backup = await readUnifiedBackup()
  if (!backup) throw new Error('还没有备份，先切换一次源才会生成备份')
  await restoreRegistryOnly(backup.registry)
  return state()
}
