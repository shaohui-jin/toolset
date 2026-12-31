import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  boxItemTooltip,
  duplicateNameHints,
  shortcutTargetDir
} from '../../src/shared/desktop-item-hints.ts'

test('快捷方式目标目录：Windows 路径取父目录', () => {
  assert.equal(shortcutTargetDir('D:\\WorkBuddy\\WorkBuddy.exe'), 'D:\\WorkBuddy')
  assert.equal(shortcutTargetDir('D:\\WorkBuddyAI\\WorkBuddyAI.exe'), 'D:\\WorkBuddyAI')
  assert.equal(shortcutTargetDir('C:\\app.exe'), 'C:\\')
  assert.equal(shortcutTargetDir(''), '')
  assert.equal(shortcutTargetDir(undefined), '')
})

test('条目提示：快捷方式显示目标与参数，普通文件只显示路径', () => {
  assert.equal(
    boxItemTooltip({
      name: 'WorkBuddy.lnk',
      path: 'C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      target: 'D:\\WorkBuddy\\WorkBuddy.exe',
      targetArgs: '--hidden'
    }),
    [
      'WorkBuddy.lnk',
      'C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      '快捷方式 → D:\\WorkBuddy\\WorkBuddy.exe',
      '参数：--hidden'
    ].join('\n')
  )
  assert.equal(
    boxItemTooltip({ name: 'photo.png', path: 'D:\\photo.png' }),
    'photo.png\nD:\\photo.png'
  )
})

test('视觉同名区分：WorkBuddy 与 WorkBuddy AI 截断后相同，显示目标目录', () => {
  const items = [
    {
      name: 'WorkBuddy AI.lnk',
      path: 'D:\\Desktop\\WorkBuddy AI.lnk',
      target: 'D:\\WorkBuddyAI\\WorkBuddyAI.exe'
    },
    {
      name: 'WorkBuddy.lnk',
      path: 'C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      target: 'D:\\WorkBuddy\\WorkBuddy.exe'
    },
    { name: 'Toolset.lnk', path: 'D:\\Desktop\\Toolset.lnk', target: 'D:\\Toolset\\Toolset.exe' }
  ]
  const hints = duplicateNameHints(items)
  assert.equal(hints.get('D:\\Desktop\\WorkBuddy AI.lnk'), 'D:\\WorkBuddyAI')
  assert.equal(hints.get('C:\\Users\\Public\\Desktop\\WorkBuddy.lnk'), 'D:\\WorkBuddy')
  assert.equal(hints.get('D:\\Desktop\\Toolset.lnk'), undefined)
})

test('视觉同名区分：完全同名条目同样显示目标目录', () => {
  const duplicated = [
    { name: 'WorkBuddy.lnk', path: 'D:\\a\\WorkBuddy.lnk', target: 'D:\\WorkBuddy\\WorkBuddy.exe' },
    {
      name: 'WorkBuddy.lnk',
      path: 'C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      target: 'D:\\WorkBuddyAI\\WorkBuddyAI.exe'
    }
  ]
  const duplicatedHints = duplicateNameHints(duplicated)
  assert.equal(duplicatedHints.get('D:\\a\\WorkBuddy.lnk'), 'D:\\WorkBuddy')
  assert.equal(duplicatedHints.get('C:\\Users\\Public\\Desktop\\WorkBuddy.lnk'), 'D:\\WorkBuddyAI')
})

test('同名区分：没有目标时退回快捷方式所在目录', () => {
  const hints = duplicateNameHints([
    { name: 'same.lnk', path: 'D:\\Desktop\\same.lnk' },
    { name: 'same.lnk', path: 'C:\\Users\\Public\\Desktop\\same.lnk' }
  ])
  assert.equal(hints.get('D:\\Desktop\\same.lnk'), 'D:\\Desktop')
  assert.equal(hints.get('C:\\Users\\Public\\Desktop\\same.lnk'), 'C:\\Users\\Public\\Desktop')
})
