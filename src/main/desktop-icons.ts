import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { spawn } from 'node:child_process'
import { app, shell } from 'electron'
import type { DesktopBoxItem } from '../shared/contract.ts'

/**
 * 桌面收纳盒条目的图标。
 *
 * 根因：Windows 上 Electron 的 app.getFileIcon 不解析 .lnk 快捷方式的目标，
 * 不同快捷方式都会返回同一张通用空白页图标（实测四个快捷方式字节完全一致）。
 *
 * 做法：
 *   - .lnk / .url / .exe / .ico 交给 PowerShell 批量解析（.lnk 读 IconLocation / 目标路径，
 *     .url 读 IconFile），用 ExtractIconEx 取出真实图标转成 PNG base64；
 *   - 一次 buildBoxItems 里的所有特殊路径合并成一个 PowerShell 进程处理（本机 PowerShell
 *     启动就要近 2 秒，按图标各起一个进程在首次加载时会把机器压慢导致超时）；
 *   - 同一路径同时只允许一个进行中的 Promise，多个并发快照（did-finish-load /
 *     ready-to-show / 渲染进程拉取）共享结果，不会重复起进程；
 *   - 提取成功才按路径缓存；提取失败退回 app.getFileIcon 兜底但不缓存，下次刷新会重试，
 *     避免一次超时就把通用空白图标永久缓存下来；
 *   - 其余普通文件与文件夹仍走 app.getFileIcon。
 */

const EXTRACT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
$raw = [Console]::In.ReadToEnd()
$paths = @()
if ($raw -and $raw.Trim()) {
  $parsed = $raw | ConvertFrom-Json
  foreach ($item in $parsed) { $paths += [string]$item }
}
function Convert-IconToBase64([System.Drawing.Icon]$icon) {
  if ($null -eq $icon) { return $null }
  $bmp = $icon.ToBitmap()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return [Convert]::ToBase64String($ms.ToArray())
}
function Get-IconExBase64([string]$file, [int]$index) {
  if (-not ('ToolsetIcon' -as [type])) {
    Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ToolsetIcon {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern uint ExtractIconEx(string file, int index, IntPtr[] large, IntPtr[] small, uint count);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);
}
"@
  }
  $large = New-Object IntPtr[] 1
  $small = New-Object IntPtr[] 1
  $count = [ToolsetIcon]::ExtractIconEx($file, $index, $large, $small, 1)
  if ($count -gt 0 -and $large[0] -ne [IntPtr]::Zero) {
    $icon = [System.Drawing.Icon]::FromHandle($large[0])
    $bmp = $icon.ToBitmap()
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    [ToolsetIcon]::DestroyIcon($large[0]) | Out-Null
    return [Convert]::ToBase64String($ms.ToArray())
  }
  return $null
}
$results = @()
foreach ($target in $paths) {
  $base = $null
  if ($target -and (Test-Path -LiteralPath $target)) {
    try {
      $kind = [System.IO.Path]::GetExtension($target).TrimStart('.').ToLowerInvariant()
      $iconFile = $target
      $iconIndex = 0
      if ($kind -eq 'lnk') {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($target)
        $loc = [string]$shortcut.IconLocation
        $resolved = $false
        if ($loc -and $loc.Trim()) {
          $parts = $loc.Split(',')
          $candidate = [Environment]::ExpandEnvironmentVariables($parts[0].Trim().Trim('"'))
          $idx = 0
          if ($parts.Length -gt 1) { [void][int]::TryParse($parts[1].Trim(), [ref]$idx) }
          if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            $iconFile = $candidate
            $iconIndex = $idx
            $resolved = $true
          }
        }
        if (-not $resolved -and $shortcut.TargetPath -and (Test-Path -LiteralPath $shortcut.TargetPath)) {
          $iconFile = $shortcut.TargetPath
          $iconIndex = 0
        }
      } elseif ($kind -eq 'url') {
        $lines = Get-Content -LiteralPath $target -ErrorAction SilentlyContinue
        foreach ($line in $lines) {
          if ($line -like 'IconFile=*') {
            $candidate = [Environment]::ExpandEnvironmentVariables($line.Substring(9).Trim().Trim('"'))
            if ($candidate -and (Test-Path -LiteralPath $candidate)) {
              $iconFile = $candidate
              $iconIndex = 0
            }
          }
        }
      }
      if (Test-Path -LiteralPath $iconFile) {
        if ($iconIndex -eq 0) {
          if ($iconFile.ToLowerInvariant().EndsWith('.ico')) {
            $ico = New-Object System.Drawing.Icon($iconFile, 32, 32)
            $base = Convert-IconToBase64 $ico
          } else {
            $assoc = [System.Drawing.Icon]::ExtractAssociatedIcon($iconFile)
            if ($assoc) { $base = Convert-IconToBase64 $assoc }
          }
        }
        if (-not $base) {
          $base = Get-IconExBase64 $iconFile $iconIndex
        }
      }
    } catch {
      $base = $null
    }
  }
  $results += [pscustomobject]@{ path = $target; icon = $base }
}
ConvertTo-Json -InputObject @($results) -Compress -Depth 3
`.trim()

/** 需要用 PowerShell 解析真实图标的扩展名（快捷方式与图标文件）。 */
const EXTRACT_EXTENSIONS = new Set(['lnk', 'url', 'exe', 'ico'])
const EXTRACT_TIMEOUT = 20000
const CACHE_LIMIT = 500

const cache = new Map<string, string>()
const pending = new Map<string, Promise<string | null>>()

function extensionOf(path: string): string {
  const dot = path.lastIndexOf('.')
  if (dot <= 0) return ''
  return path.slice(dot + 1).toLowerCase()
}

function remember(target: string, url: string): void {
  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(target, url)
}

function shellFileIcon(target: string): Promise<string | null> {
  try {
    return app
      .getFileIcon(target, { size: 'normal' })
      .then((image) => (image.isEmpty() ? null : image.toDataURL()))
      .catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

function runExtractBatch(paths: string[]): Promise<Map<string, string | null>> {
  return new Promise((resolve) => {
    const extracted = new Map<string, string | null>()
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', EXTRACT_SCRIPT],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
      )
    } catch {
      resolve(extracted)
      return
    }
    let settled = false
    const chunks: Buffer[] = []
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const stdout = Buffer.concat(chunks).toString('utf8').trim()
        if (stdout) {
          const parsed = JSON.parse(stdout) as unknown
          const rows = Array.isArray(parsed) ? parsed : [parsed]
          for (const row of rows) {
            if (!row || typeof row !== 'object') continue
            const entry = row as { path?: unknown; icon?: unknown }
            if (typeof entry.path !== 'string') continue
            const base64 = typeof entry.icon === 'string' ? entry.icon.trim() : ''
            const valid = base64.length > 0 && /^[A-Za-z0-9+/=]+$/.test(base64)
            extracted.set(entry.path, valid ? `data:image/png;base64,${base64}` : null)
          }
        }
      } catch {
        // 解析失败按全部失败处理，由调用方退回 app.getFileIcon
      }
      resolve(extracted)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 进程可能已经退出
      }
      finish()
    }, EXTRACT_TIMEOUT)
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', finish)
    child.on('close', finish)
    try {
      child.stdin?.write(JSON.stringify(paths), 'utf8')
      child.stdin?.end()
    } catch {
      finish()
    }
  })
}

/** 同一轮事件循环里排队的特殊路径合并成一次 PowerShell 批量提取。 */
const batchQueue: string[] = []
const batchWaiters = new Map<string, Array<(value: string | null) => void>>()
let batchScheduled = false

function queueExtract(target: string): Promise<string | null> {
  return new Promise((resolve) => {
    batchQueue.push(target)
    const list = batchWaiters.get(target) ?? []
    list.push(resolve)
    batchWaiters.set(target, list)
    if (!batchScheduled) {
      batchScheduled = true
      queueMicrotask(() => {
        void flushBatch()
      })
    }
  })
}

async function flushBatch(): Promise<void> {
  batchScheduled = false
  const paths = Array.from(new Set(batchQueue))
  batchQueue.length = 0
  if (paths.length === 0) return
  const extracted = await runExtractBatch(paths)
  for (const path of paths) {
    const waiters = batchWaiters.get(path)
    batchWaiters.delete(path)
    const fromBatch = extracted.get(path) ?? null
    if (fromBatch) remember(path, fromBatch)
    const value = fromBatch ?? (await shellFileIcon(path))
    pending.delete(path)
    if (waiters) for (const resolve of waiters) resolve(value)
  }
}

function resolveIcon(target: string): Promise<string | null> {
  const cached = cache.get(target)
  if (cached) return Promise.resolve(cached)
  const active = pending.get(target)
  if (active) return active
  let promise: Promise<string | null>
  if (EXTRACT_EXTENSIONS.has(extensionOf(target))) {
    promise = queueExtract(target)
  } else {
    promise = shellFileIcon(target).then((value) => {
      pending.delete(target)
      if (value) remember(target, value)
      return value
    })
  }
  pending.set(target, promise)
  return promise
}

/** 读取 `.lnk` 的真实目标；失败或非 Windows 时返回空对象，不影响图标与打开。 */
export function readShortcutTarget(target: string): { target?: string; targetArgs?: string } {
  if (process.platform !== 'win32' || extensionOf(target) !== 'lnk') return {}
  try {
    const detail = shell.readShortcutLink(target)
    const resolved = detail.target?.trim()
    const args = detail.args?.trim()
    return {
      ...(resolved ? { target: resolved } : {}),
      ...(args ? { targetArgs: args } : {})
    }
  } catch {
    return {}
  }
}

export async function buildBoxItems(paths: string[]): Promise<DesktopBoxItem[]> {
  return Promise.all(
    paths.map(async (path) => {
      const exists = existsSync(path)
      return {
        path,
        name: basename(path),
        exists,
        icon: exists ? await resolveIcon(path) : null,
        ...(exists ? readShortcutTarget(path) : {})
      }
    })
  )
}
