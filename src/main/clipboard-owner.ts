/**
 * 判断剪贴板内容是不是「用户主动复制的」。
 *
 * 背景：剪贴板历史里混进过大量乱码，追查下来是命令行工具写剪贴板造成的
 * —— 不是用户复制的东西。记录它们既没意义，又会被当成「工具坏了」。
 *
 * 做法是看剪贴板的所有者进程：Windows 的 GetClipboardOwner 能拿到写入方。
 * 但这条路有个天花板 —— 它分不清「用户在 PowerShell 里选中文字按 Ctrl+C」
 * 和「脚本把输出塞进剪贴板」。前者该记，后者不该。所以这里只排除
 * 那些「几乎不可能是人在复制」的进程，宁可漏挡也不误挡。
 *
 * 单独一个文件、不引 electron：这样能被 node 直接测。
 */

/**
 * 命令行/脚本宿主的进程名（小写，不带 .exe）。
 *
 * 这些进程往剪贴板写东西，绝大多数是脚本行为而不是人复制：
 *   - powershell / pwsh / cmd / conhost：Set-Clipboard、clip.exe
 *   - wsl / bash / sh：wsl 里跑 clip.exe
 *   - node / python / pythonw：脚本调用剪贴板 API
 *   - cscript / wscript：VBS 脚本
 *
 * 刻意不包含：Windows Terminal、VS Code、各类终端模拟器 ——
 * 那些是用户真的在里面按 Ctrl+C，必须记。
 */
const SCRIPT_HOSTS = new Set([
  'powershell',
  'pwsh',
  'cmd',
  'conhost',
  'wsl',
  'wslhost',
  'bash',
  'sh',
  'node',
  'nodejs',
  'python',
  'pythonw',
  'python3',
  'cscript',
  'wscript'
])

/** 进程名归一：去掉路径、去掉 .exe、转小写。 */
export function normalizeProcessName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name
  return base.replace(/\.exe$/i, '').toLowerCase()
}

/**
 * 这个进程写的剪贴板要不要忽略。
 *
 * `ownerName` 为空表示拿不到所有者 —— 这种情况**不能靠进程判断**：
 * 实测 `clip.exe` 写完立刻退出，GetClipboardOwner 返回 NO-OWNER。
 * 那条路要靠下面的内容检查兜底。
 */
export function shouldIgnoreOwner(ownerName: string | null | undefined): boolean {
  if (!ownerName) return false
  return SCRIPT_HOSTS.has(normalizeProcessName(ownerName))
}

/**
 * 内容是否「不像人复制的东西」—— 拿不到所有者时的兜底判据。
 *
 * 这里刻意保守：只拦明显不可能的内容，宁可漏挡也不误挡。
 * 真正的乱码（PUA 型）已经在 clipboard-encoding 里处理了，
 * 这里管的是「还原后仍然是怪字符」那一类。
 *
 * 判据：控制字符（换行/制表除外）占比高，或者私用区字符密集。
 * 正常的代码、日志、中文都不会命中。
 */
export function looksUnreadable(text: string): boolean {
  if (!text) return false
  const chars = [...text]
  if (chars.length < 8) return false

  let bad = 0
  for (const char of chars) {
    const code = char.codePointAt(0) ?? 0
    // 换行、回车、制表是正常的
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    // 其他控制字符 + 私用区 + 替换字符：都不是人写的东西
    if (code < 0x20 || code === 0x7f) bad++
    else if (code >= 0xe000 && code <= 0xf8ff) bad++
    else if (code === 0xfffd) bad++
  }

  // 超过三成是这些字符，基本可以断定不是正常内容
  return bad / chars.length > 0.3
}
