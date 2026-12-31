import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  diffSnapshots,
  redactSnapshotProxy,
  redactProxyUrl,
  type HealthSnapshotData
} from '../../src/shared/health-diff.ts'

function base(): HealthSnapshotData {
  return {
    generatedAt: 1_700_000_000_000,
    os: 'Windows 10.0.26100 (x64)',
    nodeCurrent: '24.9.0',
    nodeInstalled: ['24.9.0', '22.11.0'],
    nodeMirror: 'https://npmmirror.com/mirrors/node/',
    gitVersion: 'git version 2.45.1.windows.1',
    proxy: {
      system: 'http://127.0.0.1:7890',
      git: '',
      npm: '',
      registry: 'https://registry.npmmirror.com/'
    },
    path: {
      entries: [
        { path: 'C:\\nodejs', exists: true, duplicate: false },
        { path: 'C:\\old', exists: true, duplicate: false }
      ],
      commands: [
        { name: 'node', matches: ['C:\\nodejs\\node.exe'] },
        { name: 'git', matches: ['C:\\Git\\git.exe'] }
      ],
      error: null
    },
    globalPackages: [
      { name: 'pnpm', version: '9.0.0' },
      { name: 'typescript', version: '5.9.3' }
    ],
    report: {
      counts: { ok: 6, warn: 1, error: 0, unknown: 1 },
      items: [
        { id: 'git', title: 'Git', level: 'ok', summary: '已安装 Git' },
        { id: 'path', title: 'PATH 环境变量', level: 'warn', summary: 'PATH 需留意：1 个失效目录' }
      ]
    }
  }
}

test('diffSnapshots：两份完全相同的快照没有差异', () => {
  const result = diffSnapshots(base(), base())
  assert.deepEqual(result.entries, [])
  assert.deepEqual(result.summary, { better: 0, worse: 0, neutral: 0 })
})

test('diffSnapshots：体检项变差、PATH 新增失效目录排在最前，且标为 worse', () => {
  const before = base()
  const after = base()
  after.report = {
    counts: { ok: 5, warn: 1, error: 1, unknown: 1 },
    items: [
      { id: 'git', title: 'Git', level: 'error', summary: '未找到 git' },
      { id: 'path', title: 'PATH 环境变量', level: 'warn', summary: 'PATH 需留意：2 个失效目录' }
    ]
  }
  after.path!.entries.push({ path: 'C:\\gone', exists: false, duplicate: false })
  after.nodeCurrent = '22.11.0'
  after.globalPackages.push({ name: 'vite', version: '8.0.0' })

  const result = diffSnapshots(before, after)
  assert.equal(result.summary.worse, 3) // Git 级别、Git 摘要、新增失效目录
  assert.ok(result.summary.neutral >= 2) // Node 版本、新增全局包
  assert.equal(result.entries[0]!.direction, 'worse')

  const gitLevel = result.entries.find((entry) => entry.label === 'Git 级别')
  assert.deepEqual(gitLevel, {
    kind: 'changed',
    section: '体检项',
    label: 'Git 级别',
    before: '通过',
    after: '问题',
    direction: 'worse'
  })

  const missingDir = result.entries.find((entry) => entry.label.includes('C:\\gone'))
  assert.equal(missingDir?.kind, 'added')
  assert.equal(missingDir?.direction, 'worse')

  const node = result.entries.find((entry) => entry.label === 'Node 当前版本')
  assert.equal(node?.before, '24.9.0')
  assert.equal(node?.after, '22.11.0')

  const vite = result.entries.find((entry) => entry.label === 'vite')
  assert.equal(vite?.kind, 'added')
  assert.equal(vite?.section, '全局 npm 包')
})

test('diffSnapshots：问题恢复、失效目录恢复、重复项去掉标为 better', () => {
  const before = base()
  before.report!.items[0] = { id: 'git', title: 'Git', level: 'error', summary: '未找到 git' }
  before.path!.entries.push({ path: 'C:\\dup', exists: true, duplicate: true })
  before.path!.entries[1]!.exists = false

  const after = base()
  after.path!.entries.push({ path: 'C:\\dup', exists: true, duplicate: false })
  const result = diffSnapshots(before, after)
  assert.equal(result.summary.better, 4) // Git 级别、Git 摘要、失效目录恢复、重复目录去掉
  const restored = result.entries.find((entry) => entry.label.includes('C:\\old'))
  assert.equal(restored?.direction, 'better')
  assert.equal(restored?.after, '已恢复')

  const dedup = result.entries.find((entry) => entry.label.includes('C:\\dup'))
  assert.equal(dedup?.kind, 'changed')
  assert.equal(dedup?.before, '重复')
  assert.equal(dedup?.after, '已去重')
  assert.equal(dedup?.direction, 'better')
})

test('diffSnapshots：代理 / npm 源、Git 版本与命令生效路径变化为中性，且代理打码', () => {
  const before = base()
  before.proxy!.system = 'http://user:secret@127.0.0.1:7890'
  const after = base()
  after.proxy!.system = 'http://127.0.0.1:7890'
  after.proxy!.registry = 'https://registry.npmjs.org/'
  after.gitVersion = 'git version 2.46.0'
  after.path!.commands[0] = { name: 'node', matches: ['C:\\other\\node.exe'] }

  const result = diffSnapshots(before, after)
  assert.equal(result.summary.worse, 0)
  assert.equal(result.summary.better, 0)
  const proxy = result.entries.find((entry) => entry.label === '系统代理')
  assert.equal(proxy?.before, 'http://***@127.0.0.1:7890')
  assert.equal(proxy?.direction, 'neutral')
  const registry = result.entries.find((entry) => entry.label === 'npm 源')
  assert.equal(registry?.after, 'https://registry.npmjs.org/')
  const command = result.entries.find((entry) => entry.label === '命令 node 生效路径')
  assert.equal(command?.before, 'C:\\nodejs\\node.exe')
  assert.equal(command?.after, 'C:\\other\\node.exe')
  assert.ok(result.entries.some((entry) => entry.label === 'Git 版本'))
})

test('diffSnapshots：Node 版本增删、包删除、体检项增删与数据缺失', () => {
  const before = base()
  const after = base()
  after.nodeInstalled = ['24.9.0']
  after.globalPackages = [{ name: 'pnpm', version: '10.0.0' }]
  after.report!.items = [
    { id: 'git', title: 'Git', level: 'ok', summary: '已安装 Git' },
    { id: 'new', title: '证书', level: 'warn', summary: '证书即将过期' }
  ]

  const result = diffSnapshots(before, after)
  assert.ok(
    result.entries.some((entry) => entry.label === 'Node 版本 22.11.0' && entry.kind === 'removed')
  )
  const pnpm = result.entries.find((entry) => entry.label === 'pnpm')
  assert.equal(pnpm?.kind, 'changed')
  assert.equal(pnpm?.before, '9.0.0')
  assert.equal(pnpm?.after, '10.0.0')
  assert.ok(
    result.entries.some((entry) => entry.label === 'typescript' && entry.kind === 'removed')
  )
  const added = result.entries.find((entry) => entry.label === '证书')
  assert.equal(added?.kind, 'added')
  assert.equal(added?.direction, 'worse')
  const removed = result.entries.find((entry) => entry.label === 'PATH 环境变量')
  assert.equal(removed?.kind, 'removed')
  assert.equal(removed?.direction, 'better')

  const missing = base()
  missing.report = null
  missing.path = null
  const missingResult = diffSnapshots(base(), missing)
  assert.ok(missingResult.entries.some((entry) => entry.label === '体检'))
  assert.ok(missingResult.entries.some((entry) => entry.label === 'PATH 读取'))
})

test('redactProxyUrl 与 redactSnapshotProxy：代理凭据不落盘', () => {
  assert.equal(redactProxyUrl('http://user:pass@host:8080'), 'http://***@host:8080')
  const data = base()
  data.proxy = {
    system: 'http://u:p@127.0.0.1:7890',
    git: 'socks5://u:p@127.0.0.1:1080',
    npm: '',
    registry: 'https://u:p@registry.example.com/'
  }
  const safe = redactSnapshotProxy(data)
  assert.equal(safe.proxy?.system, 'http://***@127.0.0.1:7890')
  assert.equal(safe.proxy?.git, 'socks5://***@127.0.0.1:1080')
  assert.equal(safe.proxy?.registry, 'https://***@registry.example.com/')
  assert.equal(safe.proxy?.npm, '')
  // 不改原对象
  assert.equal(data.proxy?.system, 'http://u:p@127.0.0.1:7890')
})
