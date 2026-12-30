/**
 * 卸载命令解析。
 *
 * UninstallString 的写法不统一：有的带引号，有的是 msiexec，
 * 路径里还常有空格。拆错就会把参数当成路径，或者反过来。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  assertUninstallId,
  isMsiExec,
  parseUninstallString,
  uninstallLaunchable
} from '../../src/main/sysview-uninstall.ts'

test('带引号的路径：空格留在 exe 里，后面才是参数', () => {
  assert.deepEqual(parseUninstallString('"C:\\Program Files\\App\\uninstall.exe" /S'), {
    exe: 'C:\\Program Files\\App\\uninstall.exe',
    args: ['/S']
  })
})

test('msiexec /X：产品码整段作为参数', () => {
  assert.deepEqual(parseUninstallString('MsiExec.exe /X{12345678-1234-1234-1234-1234567890AB}'), {
    exe: 'MsiExec.exe',
    args: ['/X{12345678-1234-1234-1234-1234567890AB}']
  })
})

test('msiexec /I：维护入口也按官方卸载命令启动', () => {
  assert.deepEqual(
    parseUninstallString(
      '"C:\\Windows\\System32\\msiexec.exe" /I{12345678-1234-1234-1234-1234567890AB}'
    ),
    {
      exe: 'C:\\Windows\\System32\\msiexec.exe',
      args: ['/I{12345678-1234-1234-1234-1234567890AB}']
    }
  )
})

test('不带引号但路径里没有空格', () => {
  assert.deepEqual(parseUninstallString('C:\\Windows\\SysWOW64\\msiexec.exe /X{ABC}'), {
    exe: 'C:\\Windows\\SysWOW64\\msiexec.exe',
    args: ['/X{ABC}']
  })
})

test('空串拆不开', () => {
  assert.equal(parseUninstallString('   '), null)
})

test('msiexec 不依赖磁盘上的卸载程序文件', () => {
  assert.equal(isMsiExec('MsiExec.exe'), true)
  assert.equal(
    uninstallLaunchable(parseUninstallString('msiexec.exe /X{ABC}'), () => false),
    true
  )
})

test('卸载程序文件不在就不能启动', () => {
  assert.equal(
    uninstallLaunchable(parseUninstallString('"C:\\Gone\\uninstall.exe"'), () => false),
    false
  )
})

test('只接受卸载根下的直接子键', () => {
  assert.equal(
    assertUninstallId('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Git_is1'),
    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Git_is1'
  )
  assert.throws(() =>
    assertUninstallId('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\\x')
  )
  assert.throws(() =>
    assertUninstallId('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\..\\Run\\x')
  )
})
