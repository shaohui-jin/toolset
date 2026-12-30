import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addBoxItems,
  defaultBoxState,
  removeBoxItem,
  sanitizeBoxState
} from '../../src/shared/desktop-box-state.ts'

test('收纳盒状态：缺省与脏数据回退默认值', () => {
  const defaults = defaultBoxState()
  assert.deepEqual(sanitizeBoxState(null), defaults)
  assert.deepEqual(sanitizeBoxState('nope'), defaults)
  assert.deepEqual(sanitizeBoxState({ visible: 'yes', pinned: 'no' }), defaults)

  const state = sanitizeBoxState({
    title: '  我的常用  ',
    visible: true,
    collapsed: true,
    pinned: false,
    bounds: { x: 10.4, y: -20, width: 50, height: 9999 },
    expandedHeight: 400,
    items: ['C:\\a.txt', 'c:\\A.TXT', '', 3, 'D:\\b.txt']
  })
  assert.equal(state.title, '我的常用')
  assert.equal(state.visible, true)
  assert.equal(state.collapsed, true)
  assert.equal(state.pinned, false)
  assert.equal(state.bounds.x, 10)
  assert.equal(state.bounds.y, -20)
  assert.equal(state.bounds.width, 220)
  assert.equal(state.expandedHeight, 400)
  assert.deepEqual(state.items, ['C:\\a.txt', 'D:\\b.txt'])
})

test('收纳盒条目：去重追加与移出', () => {
  const added = addBoxItems(['C:\\a.txt'], ['c:\\A.txt', 'D:\\b.txt', ' D:\\b.txt '])
  assert.equal(added.added, 1)
  assert.deepEqual(added.items, ['C:\\a.txt', 'D:\\b.txt'])

  assert.deepEqual(removeBoxItem(['C:\\a.txt', 'D:\\b.txt'], 'c:\\a.txt'), ['D:\\b.txt'])
})
