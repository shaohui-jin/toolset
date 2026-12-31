import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addEntriesToPartition,
  addPartition,
  defaultBoxState,
  moveBoxEntry,
  nextEntryIds,
  nextPartitionId,
  removeEntryFromPartitions,
  removePartition,
  renameEntryInPartitions,
  renamePartition,
  sanitizeBoxState,
  sanitizeBoxTitle,
  type DesktopBoxEntry,
  type DesktopBoxPartition
} from '../../src/shared/desktop-box-state.ts'

function entry(id: string, path: string, name?: string, target?: string): DesktopBoxEntry {
  return {
    id,
    path,
    name: name ?? path.split(/[\\/]/).pop() ?? path,
    target: target ?? path,
    icon: null
  }
}

test('收纳盒状态：缺省与脏数据回退默认值', () => {
  const defaults = defaultBoxState()
  assert.deepEqual(sanitizeBoxState(null), defaults)
  assert.deepEqual(sanitizeBoxState('nope'), defaults)
  assert.deepEqual(sanitizeBoxState({ visible: 'yes', pinned: 'no' }), defaults)
  assert.equal(defaults.version, 4)
  assert.deepEqual(defaults.partitions, [{ id: 'p1', title: '常用', entries: [] }])

  const state = sanitizeBoxState({
    title: '  我的常用  ',
    visible: true,
    collapsed: true,
    pinned: false,
    bounds: { x: 10.4, y: -20, width: 50, height: 9999 },
    expandedHeight: 400,
    items: ['C:\\a.txt', 'c:\\A.TXT', '', 3, 'D:\\b.txt']
  })
  assert.equal(state.version, 4)
  assert.equal(state.title, '我的常用')
  assert.equal(state.visible, true)
  assert.equal(state.collapsed, true)
  assert.equal(state.pinned, false)
  assert.equal(state.bounds.x, 10)
  assert.equal(state.bounds.y, -20)
  assert.equal(state.bounds.width, 220)
  assert.equal(state.expandedHeight, 400)
  // 旧版单盒 items 自动迁移成「常用」分区里的待补全记录
  assert.deepEqual(state.partitions, [
    {
      id: 'p1',
      title: '常用',
      entries: [
        {
          id: 'e1',
          path: 'C:\\a.txt',
          name: 'a.txt',
          target: 'C:\\a.txt',
          icon: null,
          resolved: false
        },
        {
          id: 'e2',
          path: 'D:\\b.txt',
          name: 'b.txt',
          target: 'D:\\b.txt',
          icon: null,
          resolved: false
        }
      ]
    }
  ])
})

test('收纳盒状态：旧版多分区 items 迁移为记录、跨分区去重与分区 id 修正', () => {
  const state = sanitizeBoxState({
    partitions: [
      { id: 'p1', title: '工作', items: ['C:\\a.txt', 'D:\\b.txt'] },
      { id: 'p1', title: '', items: ['d:\\B.TXT', '', 'E:\\c.txt'] }
    ]
  })
  assert.equal(state.partitions.length, 2)
  assert.equal(state.partitions[0]!.title, '工作')
  assert.equal(state.partitions[1]!.id, 'p2')
  assert.equal(state.partitions[1]!.title, '分区 2')
  assert.deepEqual(
    state.partitions[0]!.entries.map((item) => [item.id, item.path, item.name, item.resolved]),
    [
      ['e1', 'C:\\a.txt', 'a.txt', false],
      ['e2', 'D:\\b.txt', 'b.txt', false]
    ]
  )
  assert.deepEqual(
    state.partitions[1]!.entries.map((item) => [item.id, item.path]),
    [['e3', 'E:\\c.txt']]
  )
})

test('收纳盒状态：v2 记录清洗与版本升级（字段兜底、去重、id 唯一、上限）', () => {
  const state = sanitizeBoxState({
    version: 2,
    partitions: [
      {
        id: 'p1',
        title: '工作',
        entries: [
          {
            id: 'e1',
            path: 'C:\\a.lnk',
            name: '   ',
            target: 'D:\\A\\a.exe',
            targetArgs: ' --run ',
            icon: 'data:image/png;base64,AAA'
          },
          { id: 'e1', path: 'C:\\b.lnk', name: '乙', target: '', icon: 'not-data' },
          { id: 'e9', path: 'c:\\A.LNK', name: '重复', target: 'D:\\dup.exe' },
          { path: '' }
        ]
      },
      {
        id: 'p1',
        title: '',
        entries: [{ id: 'e2', path: 'D:\\c.txt', name: '丙', target: 'D:\\c.txt', resolved: false }]
      }
    ]
  })

  assert.equal(state.version, 4)
  assert.equal(state.partitions[0]!.entries.length, 2)
  const [first, second] = state.partitions[0]!.entries
  assert.equal(first!.id, 'e1')
  assert.equal(first!.name, 'a.lnk')
  assert.equal(first!.target, 'D:\\A\\a.exe')
  assert.equal(first!.targetArgs, '--run')
  assert.equal(first!.icon, 'data:image/png;base64,AAA')
  assert.equal(second!.id, 'e2')
  assert.equal(second!.name, '乙')
  assert.equal(second!.target, 'C:\\b.lnk')
  assert.equal(second!.icon, null)

  assert.equal(state.partitions[1]!.id, 'p2')
  assert.equal(state.partitions[1]!.title, '分区 2')
  assert.deepEqual(state.partitions[1]!.entries, [
    { id: 'e3', path: 'D:\\c.txt', name: '丙', target: 'D:\\c.txt', icon: null, resolved: false }
  ])

  const many = sanitizeBoxState({
    version: 2,
    partitions: Array.from({ length: 12 }, (_, index) => ({
      id: `p${index + 1}`,
      title: `分区${index + 1}`,
      entries: []
    }))
  })
  assert.equal(many.partitions.length, 8)

  const crowded = sanitizeBoxState({
    version: 2,
    partitions: [
      {
        id: 'p1',
        title: '很多',
        entries: Array.from({ length: 250 }, (_, index) =>
          entry(`e${index + 1}`, `C:\\file-${index}.txt`)
        )
      }
    ]
  })
  assert.equal(crowded.partitions[0]!.entries.length, 200)

  assert.equal(nextPartitionId([]), 'p1')
  assert.equal(nextPartitionId([{ id: 'p3', title: 'x', entries: [] }]), 'p4')
  assert.deepEqual(
    nextEntryIds(
      [
        {
          id: 'p1',
          title: 'x',
          entries: [entry('e3', 'C:\\a'), entry('e7', 'C:\\b')]
        }
      ],
      2
    ),
    ['e8', 'e9']
  )
  assert.equal(sanitizeBoxTitle('  '), '桌面收纳')
  assert.equal(sanitizeBoxTitle('x'.repeat(40)).length, 30)
})

test('收纳盒状态：v4 托管条目标记保留，v3 记录仍按记录解析', () => {
  const state = sanitizeBoxState({
    version: 4,
    partitions: [
      {
        id: 'p1',
        title: '常用',
        entries: [
          {
            id: 'e1',
            path: 'C:\\Users\\me\\Desktop\\资料',
            name: '资料',
            target: 'C:\\Users\\me\\AppData\\Roaming\\toolset\\box-store\\资料',
            icon: null,
            managed: true
          }
        ]
      }
    ]
  })
  assert.equal(state.version, 4)
  const managed = state.partitions[0]!.entries[0]!
  assert.equal(managed.managed, true)
  assert.equal(managed.target, 'C:\\Users\\me\\AppData\\Roaming\\toolset\\box-store\\资料')

  const legacy = sanitizeBoxState({
    version: 3,
    partitions: [
      {
        id: 'p1',
        title: '常用',
        entries: [{ id: 'e1', path: 'D:\\a.txt', name: 'a.txt', target: 'D:\\a.txt', icon: null }]
      }
    ]
  })
  assert.equal(legacy.version, 4)
  assert.equal(legacy.partitions[0]!.entries[0]!.managed, undefined)
})

test('收纳盒记录：追加到指定分区、跨分区去重与移出', () => {
  const base: DesktopBoxPartition[] = [
    { id: 'p1', title: '常用', entries: [entry('e1', 'C:\\a.txt')] },
    { id: 'p2', title: '工具', entries: [] }
  ]

  const incoming = [entry('e2', 'c:\\A.txt'), entry('e3', 'D:\\b.txt'), entry('e4', 'd:\\B.TXT')]
  const added = addEntriesToPartition(base, 'p2', incoming)
  assert.equal(added.added, 1)
  assert.deepEqual(added.partitions[1]!.entries, [entry('e3', 'D:\\b.txt')])
  // 原数组不被修改
  assert.deepEqual(base[1]!.entries, [])

  const fallback = addEntriesToPartition(base, 'missing', [entry('e2', 'E:\\e.txt')])
  assert.deepEqual(fallback.partitions[0]!.entries, [
    entry('e1', 'C:\\a.txt'),
    entry('e2', 'E:\\e.txt')
  ])

  const removed = removeEntryFromPartitions(added.partitions, 'e3')
  assert.deepEqual(removed[1]!.entries, [])
  // 不存在的 id 或空 id 不改变数据
  assert.deepEqual(removeEntryFromPartitions(added.partitions, 'e404'), added.partitions)
  assert.deepEqual(removeEntryFromPartitions(added.partitions, '  '), added.partitions)
})

test('收纳盒记录：重命名只改显示名，不动来源与目标', () => {
  const base: DesktopBoxPartition[] = [
    {
      id: 'p1',
      title: '常用',
      entries: [entry('e1', 'C:\\WorkBuddy.lnk', 'WorkBuddy.lnk', 'D:\\WorkBuddy\\WorkBuddy.exe')]
    }
  ]
  const renamed = renameEntryInPartitions(base, 'e1', '  工作搭子  ')
  const record = renamed[0]!.entries[0]!
  assert.equal(record.name, '工作搭子')
  assert.equal(record.path, 'C:\\WorkBuddy.lnk')
  assert.equal(record.target, 'D:\\WorkBuddy\\WorkBuddy.exe')
  // 原数组不被修改
  assert.equal(base[0]!.entries[0]!.name, 'WorkBuddy.lnk')

  const blank = renameEntryInPartitions(base, 'e1', '   ')
  assert.equal(blank[0]!.entries[0]!.name, 'WorkBuddy.lnk')
  const long = renameEntryInPartitions(base, 'e1', '长'.repeat(80))
  assert.equal(long[0]!.entries[0]!.name.length, 60)
  assert.deepEqual(renameEntryInPartitions(base, 'e404', '新名'), base)
})

test('收纳盒记录：拖拽排序、跨分区移动与按显示名排序', () => {
  const base: DesktopBoxPartition[] = [
    {
      id: 'p1',
      title: '常用',
      entries: [entry('e1', 'C:\\c.txt'), entry('e2', 'C:\\a.txt'), entry('e3', 'C:\\b.txt')]
    },
    { id: 'p2', title: '工具', entries: [entry('e4', 'D:\\z.txt')] }
  ]

  // 同分区：把 c.txt 挪到末尾（摘除后列表为 [a,b]，index=2 即末尾）
  const reordered = moveBoxEntry(base, { id: 'e1', toPartitionId: 'p1', index: 2 })
  assert.deepEqual(
    reordered[0]!.entries.map((item) => item.id),
    ['e2', 'e3', 'e1']
  )

  // 跨分区：把 a.txt 移到 p2 的 index 0
  const moved = moveBoxEntry(base, { id: 'e2', toPartitionId: 'p2', index: 0 })
  assert.deepEqual(
    moved[0]!.entries.map((item) => item.id),
    ['e1', 'e3']
  )
  assert.deepEqual(
    moved[1]!.entries.map((item) => item.id),
    ['e2', 'e4']
  )

  // index 越界 clamp 到末尾
  const clamped = moveBoxEntry(base, { id: 'e2', toPartitionId: 'p2', index: 99 })
  assert.deepEqual(
    clamped[1]!.entries.map((item) => item.id),
    ['e4', 'e2']
  )
  // 不存在的 id 不改变数据；原数组不被修改
  assert.deepEqual(moveBoxEntry(base, { id: 'e404', toPartitionId: 'p2', index: 0 }), base)
  assert.deepEqual(
    base[1]!.entries.map((item) => item.id),
    ['e4']
  )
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
    entries: []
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
    () => removePartition([{ id: 'p1', title: '常用', entries: [] }], 'p1'),
    /至少保留一个分区/
  )
})

function basePartitions(): DesktopBoxPartition[] {
  return [
    { id: 'p1', title: '常用', entries: [entry('e1', 'C:\\a.txt')] },
    { id: 'p2', title: '工具', entries: [] }
  ]
}
