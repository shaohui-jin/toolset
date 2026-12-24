import { existsSync } from 'node:fs'

/**
 * 已装软件卸载：解析注册表里的 UninstallString，并校验条目标识。
 *
 * 页面只传注册表路径，不传命令。真正启动前由主进程按 id 重读该键，
 * 避免渲染进程塞进一条任意命令。
 */

export interface UninstallCommand {
  exe: string
  args: string[]
}

/** 只接受三处卸载根下的直接子键，避免把任意路径交给 PowerShell。 */
const UNINSTALL_ID =
  /^(HKLM|HKCU):\\Software\\(?:WOW6432Node\\)?Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\\]+$/i

export function assertUninstallId(id: unknown): string {
  if (typeof id !== 'string') {
    throw new Error('软件标识无效')
  }
  const value = id.trim()
  if (!value || value.includes('..') || !UNINSTALL_ID.test(value)) {
    throw new Error('软件标识无效')
  }
  return value
}

/** 把 UninstallString 拆成可执行文件和参数。拆不开就视为不能卸载。 */
export function parseUninstallString(raw: string): UninstallCommand | null {
  const text = raw.trim()
  if (!text) return null

  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1)
    if (end <= 1) return null
    return {
      exe: text.slice(1, end),
      args: splitUninstallArgs(text.slice(end + 1))
    }
  }

  const msi = /^(msiexec(?:\.exe)?)(?:\s+(.*))?$/i.exec(text)
  if (msi) {
    return {
      exe: msi[1] ?? 'msiexec.exe',
      args: splitUninstallArgs(msi[2] ?? '')
    }
  }

  const exe = /^(.+?\.exe)\b\s*(.*)$/i.exec(text)
  if (exe?.[1]) {
    return {
      exe: exe[1],
      args: splitUninstallArgs(exe[2] ?? '')
    }
  }

  return null
}

export function splitUninstallArgs(rest: string): string[] {
  const args: string[] = []
  const text = rest.trim()
  if (!text) return args

  const pattern = /"([^"]*)"|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    args.push(match[1] ?? match[2] ?? '')
  }
  return args
}

export function isMsiExec(exe: string): boolean {
  const base = exe.replace(/^.*[\\/]/, '').toLowerCase()
  return base === 'msiexec' || base === 'msiexec.exe'
}

/**
 * 卸载程序是否还能拉起来。
 *
 * msiexec 是系统自带的，不查文件。其余路径必须还在磁盘上 ——
 * 残留项最常见的情况就是卸载程序已经跟着目录一起没了。
 */
export function uninstallLaunchable(
  command: UninstallCommand | null,
  exists: (path: string) => boolean = existsSync
): boolean {
  if (!command?.exe) return false
  if (isMsiExec(command.exe)) return true
  try {
    return exists(command.exe)
  } catch {
    return false
  }
}

/** 注册表 DWORD：1 / '1' 视为打开。 */
export function registryFlagOn(value: unknown): boolean {
  return value === 1 || value === '1' || value === true
}
