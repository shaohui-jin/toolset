import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SHORTCUT_DEFS,
  defaultShortcuts,
  eventToAccelerator,
  findShortcutConflict,
  matchesShortcut,
  mergeShortcuts,
  normalizeAccelerator,
  sanitizeShortcuts,
  shortcutConflicts,
  splitAccelerator
} from '../../src/shared/shortcuts.ts'

test('默认快捷键：Alt+Space / Alt+K 两枚全局热键，Ctrl+K / Ctrl+, 在面板内', () => {
  const defaults = defaultShortcuts()
  assert.equal(defaults.togglePanel, 'Alt+Space')
  assert.equal(defaults.togglePanelBackup, 'Alt+K')
  assert.equal(defaults.openLauncher, 'Ctrl+K')
  assert.equal(defaults.openSettings, 'Ctrl+,')
  assert.equal(defaults.fileReveal, 'Ctrl+Enter')
  assert.equal(defaults.sqlExecute, 'Ctrl+Enter')
  assert.equal(defaults.sqlComplete, 'Ctrl+Space')
  // 默认绑定本身没有冲突（文件搜索和数据库共用 Ctrl+Enter 不算冲突）
  assert.deepEqual(shortcutConflicts(defaults), {})
})

test('normalizeAccelerator：统一大小写与修饰键顺序，拒绝非法组合', () => {
  assert.equal(normalizeAccelerator('alt + k'), 'Alt+K')
  assert.equal(normalizeAccelerator('  option+SPACE '), 'Alt+Space')
  assert.equal(normalizeAccelerator('shift+ctrl+alt+a'), 'Ctrl+Alt+Shift+A')
  assert.equal(normalizeAccelerator('ctrl+,'), 'Ctrl+,')
  assert.equal(normalizeAccelerator('Control+Comma'), 'Ctrl+,')
  assert.equal(normalizeAccelerator('ctrl+return'), 'Ctrl+Enter')
  assert.equal(normalizeAccelerator('alt+f11'), 'Alt+F11')

  for (const bad of ['', 'k', 'Ctrl', 'Shift+A', 'K', 'Ctrl+Ctrl+K', 'Ctrl+Bogus', null, 42]) {
    assert.equal(normalizeAccelerator(bad), null, String(bad))
  }
})

test('按键事件转换与匹配：Ctrl / Meta 一视同仁，Alt+Space / Alt+K 可识别', () => {
  assert.equal(eventToAccelerator({ key: 'k', ctrlKey: true }), 'Ctrl+K')
  assert.equal(eventToAccelerator({ key: 'k', metaKey: true }), 'Ctrl+K')
  assert.equal(eventToAccelerator({ key: ' ', code: 'Space', altKey: true }), 'Alt+Space')
  assert.equal(eventToAccelerator({ key: 'K', altKey: true }), 'Alt+K')
  assert.equal(eventToAccelerator({ key: ',', code: 'Comma', ctrlKey: true }), 'Ctrl+,')
  assert.equal(eventToAccelerator({ key: 'Enter', ctrlKey: true }), 'Ctrl+Enter')
  assert.equal(eventToAccelerator({ key: ' ', ctrlKey: true }), 'Ctrl+Space')
  assert.equal(eventToAccelerator({ key: 'k' }), null)
  assert.equal(eventToAccelerator({ key: 'Shift', shiftKey: true }), null)

  assert.equal(matchesShortcut({ key: ' ', code: 'Space', altKey: true }, 'Alt+Space'), true)
  assert.equal(matchesShortcut({ key: ' ', code: 'Space', ctrlKey: true }, 'Alt+Space'), false)
  assert.equal(matchesShortcut({ key: 'k', ctrlKey: true }, 'Ctrl+K'), true)
  assert.equal(matchesShortcut({ key: 'k', ctrlKey: true }, ''), false)
  assert.equal(matchesShortcut({ key: 'k', ctrlKey: true }, 'bogus'), false)
})

test('sanitizeShortcuts：坏值回落默认，空串表示用户主动禁用', () => {
  assert.deepEqual(sanitizeShortcuts(null), defaultShortcuts())
  assert.deepEqual(sanitizeShortcuts('oops'), defaultShortcuts())
  const cleaned = sanitizeShortcuts({
    togglePanel: 'alt + k',
    togglePanelBackup: '',
    openLauncher: 'Shift+A',
    openSettings: 'Ctrl+,',
    bogus: 'Ctrl+X'
  })
  assert.equal(cleaned.togglePanel, 'Alt+K')
  assert.equal(cleaned.togglePanelBackup, '')
  // 非法值不采用，回到默认
  assert.equal(cleaned.openLauncher, 'Ctrl+K')
  assert.equal(cleaned.openSettings, 'Ctrl+,')
  assert.equal(Object.keys(cleaned).length, SHORTCUT_DEFS.length)
})

test('mergeShortcuts：只合并合法变更，保留其他项与空串禁用', () => {
  const base = defaultShortcuts()
  const next = mergeShortcuts(base, {
    togglePanelBackup: 'Alt+J',
    openLauncher: '',
    fileReveal: 'Shift+F',
    bogus: 'Ctrl+X'
  })
  assert.equal(next.togglePanelBackup, 'Alt+J')
  assert.equal(next.openLauncher, '')
  assert.equal(next.fileReveal, base.fileReveal)
  assert.equal(next.togglePanel, base.togglePanel)
})

test('冲突检测：全局 / 面板层互斥，不同页面可以共用同一个键', () => {
  const bindings = defaultShortcuts()
  // 面板快捷键和全局热键重复：冲突
  assert.equal(findShortcutConflict('openLauncher', 'Alt+K', bindings)?.id, 'togglePanelBackup')
  // 同一页面内重复：冲突
  assert.equal(findShortcutConflict('sqlComplete', 'Ctrl+Enter', bindings)?.id, 'sqlExecute')
  // 全局两枚之间重复：冲突
  assert.equal(findShortcutConflict('togglePanelBackup', 'Alt+Space', bindings)?.id, 'togglePanel')
  // 文件搜索 vs 数据库共用 Ctrl+Enter：不冲突
  assert.equal(findShortcutConflict('fileReveal', 'Ctrl+Enter', bindings), null)
  // 没被占用的组合：不冲突
  assert.equal(findShortcutConflict('togglePanel', 'Ctrl+Alt+L', bindings), null)

  const conflicts = shortcutConflicts({ ...bindings, openLauncher: 'Alt+Space' })
  assert.deepEqual(
    conflicts.openLauncher?.map((item) => item.id),
    ['togglePanel']
  )
  assert.deepEqual(
    conflicts.togglePanel?.map((item) => item.id),
    ['openLauncher']
  )
})

test('splitAccelerator 给界面画键帽', () => {
  assert.deepEqual(splitAccelerator('Ctrl+, '), ['Ctrl', ','])
  assert.deepEqual(splitAccelerator('Alt+Space'), ['Alt', 'Space'])
  assert.deepEqual(splitAccelerator(''), [])
  assert.deepEqual(splitAccelerator('bad'), [])
})
