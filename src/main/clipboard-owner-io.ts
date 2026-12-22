/**
 * 读剪贴板所有者进程名。
 *
 * Electron 没有这个 API，只能借 PowerShell 调 Win32 的 GetClipboardOwner。
 *
 * 性能考虑：每 500ms 起一个 PowerShell 会让轮询变成瓶颈（一次约 200ms）。
 * 所以这里只在「内容可疑」时才查，正常复制零开销。
 *
 * 实测的边界：
 *   - Set-Clipboard  → 所有者是 powershell，能查到
 *   - clip.exe       → NO-OWNER，进程写完立刻退出，查不到
 * 所以查不到时不能当「命令行工具」，要靠内容判据兜底。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * 一次性脚本：拿所有者进程名。
 *
 * 用 Add-Type 内联一段 C#，比每次编译整个程序集省事。
 * 输出格式是 `进程名` 或 `NO-OWNER`，失败时是 `ERROR`。
 */
const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ClipOwnerProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetClipboardOwner();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  public static string Describe() {
    IntPtr h = GetClipboardOwner();
    if (h == IntPtr.Zero) return "NO-OWNER";
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; }
    catch { return "NO-OWNER"; }
  }
}
'@
[ClipOwnerProbe]::Describe()
`.trim()

/** 缓存上一次的结果，避免同一段内容重复查。 */
let lastOwner: string | null = null
let lastOwnerAt = 0

/**
 * 查剪贴板所有者进程名。拿不到时返回 null。
 *
 * 500ms 内重复调用直接用缓存 —— 轮询间隔就是 500ms，
 * 同一轮里可能被问两次（文本分支 + 图片分支）。
 */
export async function readClipboardOwner(): Promise<string | null> {
  const now = Date.now()
  if (now - lastOwnerAt < 500) return lastOwner

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT],
      { windowsHide: true, timeout: 4000, encoding: 'utf8' }
    )
    const text = stdout.trim()
    lastOwner = text && text !== 'NO-OWNER' && text !== 'ERROR' ? text : null
  } catch {
    lastOwner = null
  }
  lastOwnerAt = now
  return lastOwner
}
