import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { TunnelProvider, TunnelSession, TunnelStartInput } from '../shared/contract'
import {
  buildTunnelArgs,
  explainSshError,
  extractTunnelUrl,
  isPreferredTunnelUrl,
  normalizeCustomUrl,
  parseCustomTarget,
  type ParsedCustomTarget
} from '../shared/tunnel.ts'
import { startProxy, type ProxyHandle } from './tunnel-proxy.ts'
import { startStaticServer, type StaticServerHandle } from './static-server.ts'

/**
 * SSH 隧道预览：用系统自带 ssh 的反向转发把本机端口暴露到公网。
 *
 * 链路：手机/浏览器 → 隧道服务（HTTPS）→ ssh -R → 本机 127.0.0.1 临时代理端口
 * → 目标 dev server。代理只监听回环地址，不向局域网开放，也不改任何系统配置。
 */

const PROVIDERS: TunnelProvider[] = ['localhost.run', 'pinggy', 'custom']
const URL_TIMEOUT_MS = 30_000
/** 自定义目标直接填了公网地址时，等 ssh 稳定这么久没有退出就算连上。 */
const CUSTOM_URL_GRACE_MS = 1_500

interface NormalizedStart {
  targetPort: number | null
  staticDir: string | null
  provider: TunnelProvider
  custom?: ParsedCustomTarget
  customRemotePort: number
  customUrl: string
}

interface ActiveTunnel {
  session: TunnelSession
  staticDir: string | null
  custom?: ParsedCustomTarget
  customRemotePort: number
  customUrl: string
  child: ChildProcess
  proxy: ProxyHandle
  staticServer: StaticServerHandle | null
}

let state: ActiveTunnel | null = null

function parsePort(input: unknown): number {
  const value = typeof input === 'number' ? input : Number(String(input ?? '').trim())
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('端口号无效，应为 1–65535')
  }
  return value
}

function normalizeStart(input: unknown): NormalizedStart {
  const raw = (
    typeof input === 'object' && input !== null ? input : {}
  ) as Partial<TunnelStartInput>
  const staticDir = typeof raw.staticDir === 'string' ? raw.staticDir.trim() : ''
  const targetPort = staticDir ? null : parsePort(raw.targetPort)
  let provider: TunnelProvider = 'pinggy'
  if (raw.provider !== undefined) {
    if (!PROVIDERS.includes(raw.provider)) throw new Error('不支持的隧道服务')
    provider = raw.provider
  }
  let custom: ParsedCustomTarget | undefined
  let customRemotePort = 80
  let customUrl = ''
  if (provider === 'custom') {
    custom = parseCustomTarget(typeof raw.customTarget === 'string' ? raw.customTarget : '')
    if (raw.customRemotePort !== undefined && raw.customRemotePort !== null) {
      const value = Number(raw.customRemotePort)
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        throw new Error('远端端口无效，应为 1–65535')
      }
      customRemotePort = value
    }
    customUrl = normalizeCustomUrl(typeof raw.customUrl === 'string' ? raw.customUrl : '')
  }
  return {
    targetPort,
    staticDir: staticDir || null,
    provider,
    custom,
    customRemotePort,
    customUrl
  }
}

function sameCustom(a?: ParsedCustomTarget, b?: ParsedCustomTarget): boolean {
  if (!a || !b) return a === b
  return a.user === b.user && a.host === b.host && a.port === b.port
}

/**
 * Pinggy 免费隧道会弹一次密码提示（直接回车即可）。Windows OpenSSH 的密码提示
 * 读的是控制台而不是管道，用 SSH_ASKPASS 指向一个只输出空行的脚本来自动回车。
 */
function tunnelEnv(provider: TunnelProvider): NodeJS.ProcessEnv {
  if (provider !== 'pinggy') return process.env
  try {
    const isWindows = process.platform === 'win32'
    const file = join(tmpdir(), isWindows ? 'toolset-ssh-askpass.cmd' : 'toolset-ssh-askpass.sh')
    writeFileSync(file, isWindows ? '@echo off\r\necho.\r\n' : '#!/bin/sh\nprintf "\\n"\n', {
      mode: 0o700
    })
    return {
      ...process.env,
      SSH_ASKPASS: file,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY || ':0'
    }
  } catch {
    return process.env
  }
}

/** 找系统自带的 ssh：优先 Windows OpenSSH，其次 Git 自带的；都没有就提示去启用。 */
export function resolveSshPath(
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync
): string | null {
  const winDir = env.WINDIR || env.SystemRoot || 'C:\\Windows'
  const candidates = [
    join(winDir, 'System32', 'OpenSSH', 'ssh.exe'),
    'C:\\Program Files\\Git\\usr\\bin\\ssh.exe',
    '/usr/bin/ssh',
    '/usr/local/bin/ssh'
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return null
}

function waitForTunnelUrl(
  child: ChildProcess,
  provider: TunnelProvider,
  explicitUrl: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const tail: string[] = []
    let settled = false
    let timer: NodeJS.Timeout | null = null
    let pendingTimer: NodeJS.Timeout | null = null
    let pendingUrl: string | null = null

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (pendingTimer) clearTimeout(pendingTimer)
      fn()
    }

    // Pinggy 会先打印备用地址再打印主地址；先到的备用地址等一小会儿，主地址来了就用主地址。
    const offer = (found: string): void => {
      if (settled) return
      if (isPreferredTunnelUrl(found, provider)) {
        finish(() => resolve(found))
        return
      }
      if (!pendingUrl) {
        pendingUrl = found
        pendingTimer = setTimeout(() => finish(() => resolve(found)), 1_200)
      }
    }

    let buffered = ''
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString('utf8')
      const lines = buffered.split(/\r?\n/)
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed) {
          tail.push(trimmed)
          if (tail.length > 20) tail.shift()
        }
        // Pinggy 等服务的密码提示直接回车跳过
        if (/password/i.test(line) && child.stdin && !child.stdin.destroyed) {
          child.stdin.write('\n')
        }
        if (!settled && !explicitUrl) {
          const found = extractTunnelUrl(line, provider)
          if (found) offer(found)
        }
      }
      if (!settled && !explicitUrl && buffered) {
        const found = extractTunnelUrl(buffered, provider)
        if (found) offer(found)
      }
    }

    // 监听器故意不摘：隧道运行期间要持续读走 stdout/stderr，避免管道写满卡住 ssh。
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.stdin?.on('error', () => {
      /* 进程先退出时写 stdin 会 EPIPE，忽略 */
    })
    child.once('error', (error) => {
      finish(() => reject(new Error(`无法启动 SSH：${error.message}`)))
    })
    child.once('exit', (code) => {
      finish(() =>
        reject(new Error(explainSshError(tail.join('\n') || `ssh 提前退出（code ${code ?? '?'}）`)))
      )
    })

    if (explicitUrl) {
      timer = setTimeout(() => finish(() => resolve(explicitUrl)), CUSTOM_URL_GRACE_MS)
    } else {
      timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new Error(
                '等待隧道地址超时：隧道服务没有返回公网地址，可能网络不通或被防火墙拦截，可改用 Pinggy（443 端口）或自定义 SSH'
              )
            )
          ),
        URL_TIMEOUT_MS
      )
    }
  })
}

export async function start(input: unknown): Promise<TunnelSession> {
  const target = normalizeStart(input)
  if (
    state &&
    state.session.targetPort === target.targetPort &&
    state.staticDir === target.staticDir &&
    state.session.provider === target.provider &&
    sameCustom(state.custom, target.custom) &&
    state.customRemotePort === target.customRemotePort &&
    state.customUrl === target.customUrl
  ) {
    return state.session
  }
  await stop()

  let staticServer: StaticServerHandle | null = null
  let staticDir: string | null = null
  let proxy: ProxyHandle | null = null
  let child: ChildProcess | null = null
  try {
    if (target.staticDir) {
      const info = await stat(target.staticDir).catch(() => null)
      if (!info || !info.isDirectory()) {
        throw new Error(`目录不存在或不是文件夹：${target.staticDir}`)
      }
      staticDir = resolve(target.staticDir)
      staticServer = await startStaticServer(staticDir)
    }

    const proxyTargetPort = staticServer ? staticServer.port : target.targetPort!
    proxy = await startProxy(proxyTargetPort)

    const sshPath = resolveSshPath()
    if (!sshPath) {
      throw new Error('没有找到 ssh.exe，请先在 Windows「可选功能」里启用 OpenSSH 客户端')
    }
    const args = buildTunnelArgs(
      target.provider,
      proxy.port,
      target.custom,
      target.customRemotePort
    )
    child = spawn(sshPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: tunnelEnv(target.provider)
    })
    const url = await waitForTunnelUrl(child, target.provider, target.customUrl)
    const session: TunnelSession = {
      targetPort: target.targetPort,
      proxyPort: proxy.port,
      provider: target.provider,
      url,
      startedAt: Date.now()
    }
    if (staticDir) {
      session.staticDir = staticDir
      session.staticName = basename(staticDir)
    }
    const active: ActiveTunnel = {
      session,
      staticDir,
      custom: target.custom,
      customRemotePort: target.customRemotePort,
      customUrl: target.customUrl,
      child,
      proxy,
      staticServer
    }
    state = active
    child.on('exit', () => {
      if (state === active) {
        state = null
        void proxy?.close()
        if (staticServer) void staticServer.close()
      }
    })
    return active.session
  } catch (error) {
    if (child && !child.killed) {
      try {
        child.kill()
      } catch {
        /* 已经退出 */
      }
    }
    if (proxy) await proxy.close()
    if (staticServer) await staticServer.close()
    throw error
  }
}

export async function stop(): Promise<void> {
  const active = state
  if (!active) return
  state = null
  try {
    active.child.stdin?.destroy()
  } catch {
    /* 已经断开 */
  }
  try {
    active.child.kill()
  } catch {
    /* 已经退出 */
  }
  await active.proxy.close()
  if (active.staticServer) await active.staticServer.close()
}

export function status(): TunnelSession | null {
  return state ? { ...state.session } : null
}
