import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { app, shell } from 'electron'

/**
 * 桌面收纳盒条目的图标与快捷方式解析。
 *
 * 图标根因：Windows 上 Electron 的 app.getFileIcon 不解析 .lnk 快捷方式的目标，
 * 不同快捷方式都会返回同一张通用空白页图标（实测四个快捷方式字节完全一致）。
 *
 * 做法：
 *   - .lnk / .url / .exe / .ico 交给 PowerShell 批量解析（.lnk 读 IconLocation / 目标路径，
 *     .url 读 IconFile），用 ExtractIconEx 取出真实图标转成 PNG base64；
 *   - 一次 resolveBoxIcons 里的所有特殊路径合并成一个 PowerShell 进程处理（本机 PowerShell
 *     启动就要近 2 秒，按图标各起一个进程在首次加载时会把机器压慢导致超时）；
 *   - 图标大小归一化：不同来源的图标透明边距不一样（实测有效内容 21–32px），直接显示视觉大小
 *     参差不齐。所有图标统一裁掉透明边距、等比缩放居中到 32×32 画布的 28×28 内容区；
 *     特殊路径在提取脚本内部归一化，系统图标（文件夹、普通文件、提取失败兜底）批量过一次
 *     PowerShell 归一化；
 *   - 提取成功才按路径缓存；提取失败退回 app.getFileIcon 兜底但不缓存，下次刷新会重试，
 *     避免一次超时就把通用空白图标永久缓存下来；
 *   - 其余普通文件与文件夹仍走 app.getFileIcon。
 *
 * 图标只在「加入收纳盒」或旧数据迁移时取一次并随记录落盘，之后打开/重命名/刷新都不再依赖来源文件。
 */

/** 归一化参数：画布 32×32，有效内容最大边 28（四周留 2px 统一边距）。 */
const ICON_CANVAS = 32
const ICON_CONTENT = 28

/**
 * 图标归一化的 C# 实现（System.Drawing）：
 * 扫描 alpha 找到有效内容包围盒，裁掉透明边距后等比缩放、居中画到 32×32 透明画布上。
 * 全透明或异常时原样返回，不破坏原图。
 */
const NORMALIZER_CS = `
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class ToolsetIcon {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern uint ExtractIconEx(string file, int index, IntPtr[] large, IntPtr[] small, uint count);
  [DllImport("user32.dll")]
  public static extern bool DestroyIcon(IntPtr hIcon);

  public static byte[] NormalizePng(byte[] png, int canvas, int content) {
    try {
      using (MemoryStream input = new MemoryStream(png))
      using (Bitmap source = new Bitmap(input)) {
        int w = source.Width;
        int h = source.Height;
        int minX = w, minY = h, maxX = -1, maxY = -1;
        BitmapData bits = source.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try {
          int stride = bits.Stride;
          byte[] buffer = new byte[stride * h];
          Marshal.Copy(bits.Scan0, buffer, 0, buffer.Length);
          for (int y = 0; y < h; y++) {
            int row = y * stride;
            for (int x = 0; x < w; x++) {
              if (buffer[row + x * 4 + 3] > 8) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }
        } finally {
          source.UnlockBits(bits);
        }
        if (maxX < minX || maxY < minY) return png;
        int bw = maxX - minX + 1;
        int bh = maxY - minY + 1;
        double scale = Math.Min((double)content / bw, (double)content / bh);
        int dw = Math.Max(1, (int)Math.Round(bw * scale));
        int dh = Math.Max(1, (int)Math.Round(bh * scale));
        int dx = (canvas - dw) / 2;
        int dy = (canvas - dh) / 2;
        using (Bitmap output = new Bitmap(canvas, canvas, PixelFormat.Format32bppArgb)) {
          using (Graphics g = Graphics.FromImage(output)) {
            g.Clear(Color.Transparent);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.DrawImage(source, new Rectangle(dx, dy, dw, dh), new Rectangle(minX, minY, bw, bh), GraphicsUnit.Pixel);
          }
          using (MemoryStream ms = new MemoryStream()) {
            output.Save(ms, ImageFormat.Png);
            return ms.ToArray();
          }
        }
      }
    } catch {
      return png;
    }
  }
}
`.trim()

const EXTRACT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
${NORMALIZER_CS}
"@ -ReferencedAssemblies System.Drawing
$raw = [Console]::In.ReadToEnd()
$paths = @()
if ($raw -and $raw.Trim()) {
  $parsed = $raw | ConvertFrom-Json
  foreach ($item in $parsed) { $paths += [string]$item }
}
function Convert-BitmapToBase64([System.Drawing.Bitmap]$bmp) {
  if ($null -eq $bmp) { return $null }
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $bytes = [ToolsetIcon]::NormalizePng($ms.ToArray(), ${ICON_CANVAS}, ${ICON_CONTENT})
  return [Convert]::ToBase64String($bytes)
}
function Convert-IconToBase64([System.Drawing.Icon]$icon) {
  if ($null -eq $icon) { return $null }
  return Convert-BitmapToBase64 ($icon.ToBitmap())
}
function Get-IconExBase64([string]$file, [int]$index) {
  $large = New-Object IntPtr[] 1
  $small = New-Object IntPtr[] 1
  $count = [ToolsetIcon]::ExtractIconEx($file, $index, $large, $small, 1)
  if ($count -gt 0 -and $large[0] -ne [IntPtr]::Zero) {
    $icon = [System.Drawing.Icon]::FromHandle($large[0])
    $bmp = $icon.ToBitmap()
    [ToolsetIcon]::DestroyIcon($large[0]) | Out-Null
    return Convert-BitmapToBase64 $bmp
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

/** 把采集到的原始 PNG（系统图标 / 旧数据里存的图标）统一归一化；失败的项返回 null。 */
const NORMALIZE_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
${NORMALIZER_CS}
"@ -ReferencedAssemblies System.Drawing
$raw = [Console]::In.ReadToEnd()
$list = @()
if ($raw -and $raw.Trim()) {
  $parsed = $raw | ConvertFrom-Json
  foreach ($item in $parsed) { $list += [string]$item }
}
$results = @()
foreach ($b64 in $list) {
  $out = $null
  if ($b64) {
    try {
      $bytes = [Convert]::FromBase64String($b64)
      $fixed = [ToolsetIcon]::NormalizePng($bytes, ${ICON_CANVAS}, ${ICON_CONTENT})
      if ($fixed) { $out = [Convert]::ToBase64String($fixed) }
    } catch {
      $out = $null
    }
  }
  $results += $out
}
ConvertTo-Json -InputObject @($results) -Compress -Depth 3
`.trim()

/** 需要用 PowerShell 解析真实图标的扩展名（快捷方式与图标文件）。 */
const EXTRACT_EXTENSIONS = new Set(['lnk', 'url', 'exe', 'ico'])
const EXTRACT_TIMEOUT = 20000
const CACHE_LIMIT = 500
const PNG_DATA_PREFIX = 'data:image/png;base64,'

const cache = new Map<string, string>()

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

/** 运行一段从 stdin 读 JSON、向 stdout 输出 JSON 的 PowerShell 脚本。 */
function runPowerShell(script: string, input: string): Promise<string> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
      )
    } catch {
      resolve('')
      return
    }
    let settled = false
    const chunks: Buffer[] = []
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8').trim())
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
      child.stdin?.write(input, 'utf8')
      child.stdin?.end()
    } catch {
      finish()
    }
  })
}

async function runExtractBatch(paths: string[]): Promise<Map<string, string | null>> {
  const extracted = new Map<string, string | null>()
  const stdout = await runPowerShell(EXTRACT_SCRIPT, JSON.stringify(paths))
  if (!stdout) return extracted
  try {
    const parsed = JSON.parse(stdout) as unknown
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const entry = row as { path?: unknown; icon?: unknown }
      if (typeof entry.path !== 'string') continue
      const base64 = typeof entry.icon === 'string' ? entry.icon.trim() : ''
      const valid = base64.length > 0 && /^[A-Za-z0-9+/=]+$/.test(base64)
      extracted.set(entry.path, valid ? `${PNG_DATA_PREFIX}${base64}` : null)
    }
  } catch {
    // 解析失败按全部失败处理，由调用方退回 app.getFileIcon
  }
  return extracted
}

/** 批量归一化 PNG data URL（裁透明边距、缩放到统一内容区）；失败或非 PNG 的项不在结果里。 */
async function runNormalizeBatch(dataUrls: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const unique = Array.from(new Set(dataUrls))
  const inputs = unique.map((url) =>
    url.startsWith(PNG_DATA_PREFIX) ? url.slice(PNG_DATA_PREFIX.length) : ''
  )
  if (!inputs.some((item) => item.length > 0)) return result
  const stdout = await runPowerShell(NORMALIZE_SCRIPT, JSON.stringify(inputs))
  if (!stdout) return result
  try {
    const parsed = JSON.parse(stdout) as unknown
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    unique.forEach((url, index) => {
      if (!url.startsWith(PNG_DATA_PREFIX)) return
      const base64 = rows[index]
      if (typeof base64 !== 'string' || base64.length === 0) return
      if (!/^[A-Za-z0-9+/=]+$/.test(base64)) return
      result.set(url, `${PNG_DATA_PREFIX}${base64}`)
    })
  } catch {
    // 解析失败按全部失败处理，由调用方保留原始图标
  }
  return result
}

export interface ShortcutInfo {
  /** 实际打开位置：`.lnk` 的真实目标或 `.url` 里的 URL。 */
  target?: string
  targetArgs?: string
  targetKind?: 'url'
}

/**
 * 读取快捷方式记录的真实目标：
 * - `.lnk` 取真实目标与参数（仅 Windows，失败返回空对象）；
 * - `.url` 取 `URL=` 一行并按网址记录（不依赖 Windows）。
 * 普通文件返回空对象，由调用方按自身路径记录。
 */
export function readShortcutTarget(target: string): ShortcutInfo {
  const ext = extensionOf(target)
  if (ext === 'lnk') {
    if (process.platform !== 'win32') return {}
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
  if (ext === 'url') {
    try {
      const lines = readFileSync(target, 'utf8').split(/\r?\n/)
      for (const line of lines) {
        const match = /^URL\s*=\s*(.+)$/i.exec(line.trim())
        const url = match?.[1]?.trim()
        if (url) return { target: url, targetKind: 'url' }
      }
    } catch {
      // 读不到按普通文件处理
    }
  }
  return {}
}

/** 批量归一化已存的图标 data URL（旧数据迁移用）；返回 原始→归一化 映射，失败项不在结果里。 */
export async function normalizeIconDataUrls(dataUrls: string[]): Promise<Map<string, string>> {
  return runNormalizeBatch(dataUrls)
}

/**
 * 批量取一组路径的快照图标（data URL）；不存在的路径为 null。
 *
 * 无论来源（快捷方式提取 / 系统图标），最终图标都归一化到同一尺寸；缓存只记成功结果，
 * 特殊路径提取失败用系统图标兜底（同样归一化）但不缓存，下次刷新会重试。
 */
export async function resolveBoxIcons(paths: string[]): Promise<Map<string, string | null>> {
  const unique = Array.from(new Set(paths))
  const results = new Map<string, string | null>()
  const jobs: string[] = []
  for (const path of unique) {
    if (!existsSync(path)) {
      results.set(path, null)
      continue
    }
    const cached = cache.get(path)
    if (cached) {
      results.set(path, cached)
      continue
    }
    jobs.push(path)
  }
  if (jobs.length === 0) return results

  const special = jobs.filter((path) => EXTRACT_EXTENSIONS.has(extensionOf(path)))
  const extracted =
    special.length > 0 ? await runExtractBatch(special) : new Map<string, string | null>()

  // 普通文件（以及特殊路径提取失败兜底）走系统图标，再统一归一化
  const shellTargets = jobs.filter(
    (path) => !(EXTRACT_EXTENSIONS.has(extensionOf(path)) && extracted.get(path))
  )
  const rawIcons = new Map<string, string>()
  if (shellTargets.length > 0) {
    const pairs = await Promise.all(
      shellTargets.map(async (path): Promise<[string, string | null]> => [
        path,
        await shellFileIcon(path)
      ])
    )
    for (const [path, raw] of pairs) {
      if (raw) rawIcons.set(path, raw)
    }
  }
  const normalized =
    rawIcons.size > 0
      ? await runNormalizeBatch(Array.from(rawIcons.values()))
      : new Map<string, string>()

  for (const path of jobs) {
    const isSpecial = EXTRACT_EXTENSIONS.has(extensionOf(path))
    if (isSpecial) {
      const fromExtract = extracted.get(path) ?? null
      if (fromExtract) {
        remember(path, fromExtract)
        results.set(path, fromExtract)
        continue
      }
      // 提取失败：系统图标兜底，不写缓存（下次刷新重试提取）
      const raw = rawIcons.get(path)
      results.set(path, raw ? (normalized.get(raw) ?? raw) : null)
      continue
    }
    const raw = rawIcons.get(path)
    const value = raw ? (normalized.get(raw) ?? raw) : null
    if (value) remember(path, value)
    results.set(path, value)
  }
  return results
}
