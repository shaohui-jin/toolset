/**
 * 「只记录用户复制的内容」的判据测试。
 *
 * 这里守两条边界：
 *   1. 命令行工具写的剪贴板要挡住（乱码来源）
 *   2. 正常程序（浏览器、微信、终端里手动 Ctrl+C）写的要照记
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  looksUnreadable,
  normalizeProcessName,
  shouldIgnoreOwner
} from '../../src/main/clipboard-owner.ts'

test('进程名归一：去路径、去 .exe、转小写', () => {
  assert.equal(
    normalizeProcessName('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    'powershell'
  )
  assert.equal(normalizeProcessName('PowerShell.EXE'), 'powershell')
  assert.equal(normalizeProcessName('node'), 'node')
  assert.equal(normalizeProcessName('C:/tools/pwsh.exe'), 'pwsh')
})

test('命令行工具写的剪贴板要忽略', () => {
  assert.equal(shouldIgnoreOwner('powershell'), true)
  assert.equal(shouldIgnoreOwner('PowerShell.EXE'), true)
  assert.equal(shouldIgnoreOwner('pwsh'), true)
  assert.equal(shouldIgnoreOwner('cmd'), true)
  assert.equal(shouldIgnoreOwner('conhost'), true)
  assert.equal(shouldIgnoreOwner('node'), true)
  assert.equal(shouldIgnoreOwner('python'), true)
  assert.equal(shouldIgnoreOwner('wsl'), true)
})

test('正常程序写的剪贴板照常记录', () => {
  assert.equal(shouldIgnoreOwner('chrome'), false)
  assert.equal(shouldIgnoreOwner('msedge'), false)
  assert.equal(shouldIgnoreOwner('Weixin'), false)
  assert.equal(shouldIgnoreOwner('Code'), false)
  assert.equal(shouldIgnoreOwner('WindowsTerminal'), false)
  assert.equal(shouldIgnoreOwner('explorer'), false)
  assert.equal(shouldIgnoreOwner('notepad'), false)
})

test('拿不到所有者时不判为命令行（要靠内容兜底）', () => {
  // clip.exe 写完立刻退出，GetClipboardOwner 返回 NO-OWNER
  assert.equal(shouldIgnoreOwner(null), false)
  assert.equal(shouldIgnoreOwner(undefined), false)
  assert.equal(shouldIgnoreOwner(''), false)
})

test('内容判据：正常文本不拦', () => {
  assert.equal(looksUnreadable('拖图片到这里追加'), false)
  assert.equal(looksUnreadable('这是一段普通的中文，带标点。'), false)
  assert.equal(looksUnreadable('npm run build'), false)
  assert.equal(looksUnreadable('function hello() {\n  return 1\n}'), false)
  // 多行日志
  assert.equal(looksUnreadable('line1\nline2\nline3\nline4'), false)
})

test('内容判据：控制字符密集的拦下', () => {
  assert.equal(looksUnreadable('\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008'), true)
  assert.equal(
    looksUnreadable('\u0001\u0002\u0003\u0004\u0005\u0006\u0007\u0008\u000b\u000c'),
    true
  )
})

test('内容判据：私用区字符密集的拦下', () => {
  assert.equal(looksUnreadable('\uE000\uE001\uE002\uE003\uE004\uE005\uE006\uE007'), true)
})

test('内容判据：过短的文本不判', () => {
  assert.equal(looksUnreadable(''), false)
  assert.equal(looksUnreadable('\u0001\u0002'), false)
  assert.equal(looksUnreadable('abc'), false)
})

test('内容判据：正常文本里夹一个控制字符不拦', () => {
  // 一条正常的日志偶尔带个 \u0007（响铃），不该整条丢掉
  assert.equal(looksUnreadable('这是一段很长的正常文本内容用来测试阈值判断是否合理\u0007'), false)
})
