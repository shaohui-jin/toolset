import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addItemsToPartition,
  addPartition,
  defaultBoxState,
  moveBoxItem,
  nextPartitionId,
  removeItemFromPartitions,
  removePartition,
  renamePartition,
  sanitizeBoxState,
  sanitizeBoxTitle,
  sortPartitionByName,
  type DesktopBoxPartition
} from '../../src/shared/desktop-box-state.ts'

test('收纳盒状态：缺省与脏数据回退默认值', () => {
  const defaults = defaultBoxState()
  assert.deepEqual(sanitizeBoxState(null), defaults)
  assert.deepEqual(sanitizeBoxState('nope'), defaults)
  assert.deepEqual(sanitizeBoxState({ visible: 'yes', pinned: 'no' }), defaults)
  assert.deepEqual(defaults.partitions, [{ id: 'p1', title: '常用', items: [] }])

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
  // 旧版单盒 items 自动迁移成「常用」分区
  assert.deepEqual(state.partitions, [
    { id: 'p1', title: '常用', items: ['C:\\a.txt', 'D:\\b.txt'] }
  ])
})

test('收纳盒状态：分区清洗、跨分区去重与上限', () => {
  const state = sanitizeBoxState({
    partitions: [
      { id: 'p1', title: '工作', items: ['C:\\a.txt', 'D:\\b.txt'] },
      { id: 'p1', title: '', items: ['d:\\B.TXT', '', 'E:\\c.txt'] }
    ]
  })
  assert.equal(state.partitions.length, 2)
  assert.equal(state.partitions[0]!.title, '工作')
  // 重复 id 换新；缺省标题回退「分区 N」
  assert.equal(state.partitions[1]!.id, 'p2')
  assert.equal(state.partitions[1]!.title, '分区 2')
  // 跨分区全局去重
  assert.deepEqual(state.partitions[0]!.items, ['C:\\a.txt', 'D:\\b.txt'])
  assert.deepEqual(state.partitions[1]!.items, ['E:\\c.txt'])

  const many = sanitizeBoxState({
    partitions: Array.from({ length: 12 }, (_, index) => ({
      id: `p${index + 1}`,
      title: `分区${index + 1}`,
      items: []
    }))
  })
  assert.equal(many.partitions.length, 8)

  const crowded = sanitizeBoxState({
    partitions: [
      {
        id: 'p1',
        title: '很多',
        items: Array.from({ length: 250 }, (_, index) => `C:\\file-${index}.txt`)
      }
    ]
  })
  assert.equal(crowded.partitions[0]!.items.length, 200)

  assert.equal(nextPartitionId([]), 'p1')
  assert.equal(nextPartitionId([{ id: 'p3', title: 'x', items: [] }]), 'p4')
  assert.equal(sanitizeBoxTitle('  '), '桌面收纳')
  assert.equal(sanitizeBoxTitle('x'.repeat(40)).length, 30)
})

test('收纳盒条目：追加到指定分区、跨分区去重与移出', () => {
  const base: DesktopBoxPartition[] = [
    { id: 'p1', title: '常用', items: ['C:\\a.txt'] },
    { id: 'p2', title: '工具', items: [] }
  ]

  const added = addItemsToPartition(base, 'p2', ['c:\\A.txt', 'D:\\b.txt', ' D:\\b.txt '])
  assert.equal(added.added, 1)
  assert.deepEqual(added.partitions[1]!.items, ['D:\\b.txt'])
  // 原数组不被修改
  assert.deepEqual(base[1]!.items, [])

  const fallback = addItemsToPartition(base, 'missing', ['E:\\e.txt'])
  assert.deepEqual(fallback.partitions[0]!.items, ['C:\\a.txt', 'E:\\e.txt'])

  const removed = removeItemFromPartitions(added.partitions, 'd:\\B.txt')
  assert.deepEqual(removed[1]!.items, [])
})

test('收纳盒条目：拖拽排序、跨分区移动与按名称排序', () => {
  const base: DesktopBoxPartition[] = [
    { id: 'p1', title: '常用', items: ['C:\\c.txt', 'C:\\a.txt', 'C:\\b.txt'] },
    { id: 'p2', title: '工具', items: ['D:\\z.txt'] }
  ]

  // 同分区：把 c.txt 挪到末尾（摘除后列表为 [a,b]，index=2 即末尾）
  const reordered = moveBoxItem(base, { path: 'C:\\c.txt', toPartitionId: 'p1', index: 2 })
  assert.deepEqual(reordered[0]!.items, ['C:\\a.txt', 'C:\\b.txt', 'C:\\c.txt'])

  // 跨分区：把 a.txt 移到 p2 的 index 0
  const moved = moveBoxItem(base, { path: 'C:\\a.txt', toPartitionId: 'p2', index: 0 })
  assert.deepEqual(moved[0]!.items, ['C:\\c.txt', 'C:\\b.txt'])
  assert.deepEqual(moved[1]!.items, ['C:\\a.txt', 'D:\\z.txt'])

  // index 越界 clamp 到末尾
  const clamped = moveBoxItem(base, { path: 'C:\\a.txt', toPartitionId: 'p2', index: 99 })
  assert.deepEqual(clamped[1]!.items, ['D:\\z.txt', 'C:\\a.txt'])
  // 原数组不被修改
  assert.deepEqual(base[1]!.items, ['D:\\z.txt'])

  const sorted = sortPartitionByName(base, 'p1')
  assert.deepEqual(sorted[0]!.items, ['C:\\a.txt', 'C:\\b.txt', 'C:\\c.txt'])
})

test('收纳盒分区：新建、改名、删除与限制', () => {
  const defaults = defaultBoxState().partitions
  const created = addPartition(defaults)
  assert.equal(created.id, 'p2')
  assert.equal(created.partitions[1]!.title, '分区 2')
  assert.equal(created.partitions.length, 2)

  const named = addPartition(defaults, '  素材  ')
  assert.equal(named.partitions[1]!.title, '素材')

  const eight: DesktopBoxPartition[] = Array.from({ length: 8 }, (_, index) => ({
    id: `p${index + 1}`,
    title: `分区${index + 1}`,
    items: []
  }))
  assert.throws(() => addPartition(eight), /最多 8 个分区/)

  const renamed = renamePartition(basePartitions(), 'p1', '  新名字  ')
  assert.equal(renamed[0]!.title, '新名字')
  const blank = renamePartition(basePartitions(), 'p1', '   ')
  assert.equal(blank[0]!.title, '常用')
  const long = renamePartition(basePartitions(), 'p1', '长'.repeat(30))
  assert.equal(long[0]!.title.length, 20)

  const removed = removePartition(basePartitions(), 'p2')
  assert.deepEqual(
    removed.map((item) => item.id),
    ['p1']
  )
  assert.throws(
    () => removePartition([{ id: 'p1', title: '常用', items: [] }], 'p1'),
    /至少保留一个分区/
  )
})

function basePartitions(): DesktopBoxPartition[] {
  return [
    { id: 'p1', title: '常用', items: ['C:\\a.txt'] },
    { id: 'p2', title: '工具', items: [] }
  ]
}
