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

test('条目提示：记录的目标与来源不同时补来源，有参数补参数', () => {
  assert.equal(
    boxItemTooltip({
      id: 'e1',
      name: 'WorkBuddy.lnk',
      path: 'C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      target: 'D:\\WorkBuddy\\WorkBuddy.exe',
      targetArgs: '--hidden'
    }),
    [
      'WorkBuddy.lnk',
      'D:\\WorkBuddy\\WorkBuddy.exe',
      '来源：C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      '参数：--hidden'
    ].join('\n')
  )
  assert.equal(
    boxItemTooltip({ id: 'e2', name: 'photo.png', path: 'D:\\photo.png', target: 'D:\\photo.png' }),
    'photo.png\nD:\\photo.png'
  )
})

test('视觉同名区分：WorkBuddy 与 WorkBuddy AI 截断后相同，取目录短名区分', () => {
  const items = [
    {
      id: 'e1',
      name: 'WorkBuddy AI.lnk',
      path: 'D:\\Desktop\\WorkBuddy AI.lnk',
      target: 'D:\\WorkBuddyAI\\WorkBuddyAI.exe'
    },
    {
      id: 'e2',
      name: 'WorkBuddy.lnk',
      path: 'C:\\Users\\Public\\Desktop\\WorkBuddy.lnk',
      target: 'D:\\WorkBuddy\\WorkBuddy.exe'
    },
    {
      id: 'e3',
      name: 'Toolset.lnk',
      path: 'D:\\Desktop\\Toolset.lnk',
      target: 'D:\\Toolset\\Toolset.exe'
    }
  ]
  const hints = duplicateNameHints(items)
  // 短标签「WorkBuddyAI」「WorkBuddy」截断后也能看出差别
  assert.equal(hints.get('e1'), 'WorkBuddyAI')
  assert.equal(hints.get('e2'), 'WorkBuddy')
  assert.equal(hints.get('e3'), undefined)
})

test('视觉同名区分：目录短名也相同时退回父目录全路径', () => {
  const hints = duplicateNameHints([
    { id: 'e1', name: 'same.lnk', path: 'D:\\Desktop\\same.lnk', target: 'D:\\Desktop\\same.lnk' },
    {
      id: 'e2',
      name: 'same.lnk',
      path: 'C:\\Users\\Public\\Desktop\\same.lnk',
      target: 'C:\\Users\\Public\\Desktop\\same.lnk'
    }
  ])
  assert.equal(hints.get('e1'), 'D:\\Desktop')
  assert.equal(hints.get('e2'), 'C:\\Users\\Public\\Desktop')
})

test('视觉同名区分：同目录里前缀相同但文件名不同，退回文件名', () => {
  const hints = duplicateNameHints([
    {
      id: 'e1',
      name: '季度报告-2025.pdf',
      path: 'D:\\文档\\季度报告-2025.pdf',
      target: 'D:\\文档\\季度报告-2025.pdf'
    },
    {
      id: 'e2',
      name: '季度报告-2026.pdf',
      path: 'D:\\文档\\季度报告-2026.pdf',
      target: 'D:\\文档\\季度报告-2026.pdf'
    }
  ])
  assert.equal(hints.get('e1'), '季度报告-2025.pdf')
  assert.equal(hints.get('e2'), '季度报告-2026.pdf')
})

test('视觉同名区分：网址快捷方式用主机名区分', () => {
  const hints = duplicateNameHints([
    { id: 'e1', name: '收藏.url', path: 'D:\\收藏.url', target: 'https://a.example.com/path' },
    { id: 'e2', name: '收藏.url', path: 'C:\\收藏.url', target: 'https://b.example.com/path' }
  ])
  assert.equal(hints.get('e1'), 'a.example.com')
  assert.equal(hints.get('e2'), 'b.example.com')
})
