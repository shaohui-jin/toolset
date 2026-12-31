import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendHealthSnapshot,
  loadHealthSnapshots,
  MAX_HEALTH_SNAPSHOTS,
  removeHealthSnapshot,
  summarizeHealthSnapshot,
  type StoredHealthSnapshot
} from '../../src/main/health-snapshot-store.ts'
import {
  diffSnapshot,
  listSnapshots,
  removeSnapshot,
  saveSnapshot
} from '../../src/main/health-snapshots.ts'
import type { HealthSnapshotData } from '../../src/shared/health-diff.ts'

function snapshotData(at: number, overrides: Partial<HealthSnapshotData> = {}): HealthSnapshotData {
  return {
    generatedAt: at,
    os: 'Windows 10.0.26100 (x64)',
    nodeCurrent: '24.9.0',
    nodeInstalled: ['24.9.0'],
    nodeMirror: null,
    gitVersion: 'git version 2.45.1',
    proxy: {
      system: 'http://u:p@127.0.0.1:7890',
      git: '',
      npm: '',
      registry: 'https://registry.npmmirror.com/'
    },
    path: {
      entries: [{ path: 'C:\\nodejs', exists: true, duplicate: false }],
      commands: [{ name: 'node', matches: ['C:\\nodejs\\node.exe'] }],
      error: null
    },
    globalPackages: [{ name: 'pnpm', version: '9.0.0' }],
    report: {
      counts: { ok: 1, warn: 0, error: 0, unknown: 0 },
      items: [{ id: 'git', title: 'Git', level: 'ok', summary: '已安装 Git' }]
    },
    ...overrides
  }
}

test('store：追加、同毫秒 id 去重、超上限裁旧、删除与摘要', () => {
  let list: StoredHealthSnapshot[] = []
  list = appendHealthSnapshot(list, snapshotData(100), 2)
  list = appendHealthSnapshot(list, snapshotData(100), 2)
  assert.deepEqual(
    list.map((item) => item.id),
    ['100', '100-1']
  )
  list = appendHealthSnapshot(list, snapshotData(200), 2)
  assert.deepEqual(
    list.map((item) => item.id),
    ['100-1', '200']
  )

  const summary = summarizeHealthSnapshot(list[1]!)
  assert.equal(summary.id, '200')
  assert.deepEqual(summary.counts, { ok: 1, warn: 0, error: 0, unknown: 0 })
  assert.equal(summary.nodeCurrent, '24.9.0')
  assert.equal(summary.registry, 'https://registry.npmmirror.com/')
  assert.equal(summary.packages, 1)
  assert.equal(summary.pathEntries, 1)

  const left = removeHealthSnapshot(list, '100-1')
  assert.deepEqual(
    left.map((item) => item.id),
    ['200']
  )
  assert.equal(MAX_HEALTH_SNAPSHOTS, 20)
})

test('store：文件损坏或不存在时当空列表处理', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-health-snap-'))
  try {
    const file = join(root, 'health-snapshots.json')
    assert.deepEqual(await loadHealthSnapshots(file), [])
    writeFileSync(file, 'not json', 'utf8')
    assert.deepEqual(await loadHealthSnapshots(file), [])
    writeFileSync(file, JSON.stringify([{ id: 1 }, { id: 'ok', at: 1, data: { os: 'x' } }]), 'utf8')
    assert.deepEqual(await loadHealthSnapshots(file), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('service：保存当前快照、列表新的在前、代理凭据不落盘、删除', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-health-snap-'))
  try {
    const file = join(root, 'health-snapshots.json')
    const first = await saveSnapshot(file, async () => snapshotData(1000))
    assert.equal(first.length, 1)
    assert.equal(first[0]!.at, 1000)

    const second = await saveSnapshot(file, async () => snapshotData(2000))
    assert.deepEqual(
      second.map((item) => item.at),
      [2000, 1000]
    )

    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /u:p@/)

    const afterRemove = await removeSnapshot(file, second[0]!.id)
    assert.deepEqual(
      afterRemove.map((item) => item.at),
      [1000]
    )
    assert.deepEqual(await listSnapshots(file), afterRemove)
    await assert.rejects(() => removeSnapshot(file, ''), /缺少快照 id/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('service：快照对比可对比另一份快照，也可与当前实时采集对比', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-health-snap-'))
  try {
    const file = join(root, 'health-snapshots.json')
    const saved = await saveSnapshot(file, async () => snapshotData(1000))
    await saveSnapshot(file, async () =>
      snapshotData(2000, {
        nodeCurrent: '22.11.0',
        report: {
          counts: { ok: 0, warn: 1, error: 0, unknown: 0 },
          items: [{ id: 'git', title: 'Git', level: 'warn', summary: 'Git 版本较旧' }]
        }
      })
    )
    const list = await listSnapshots(file)
    const newer = list[0]!
    const older = saved[0]!

    // 两份快照互相对比：不调用采集
    const pair = await diffSnapshot(file, { beforeId: older.id, afterId: newer.id }, async () => {
      throw new Error('不应调用实时采集')
    })
    assert.equal(pair.baseline.id, older.id)
    assert.equal(pair.current?.id, newer.id)
    assert.equal(pair.currentAt, 2000)
    assert.ok(pair.summary.worse >= 2) // Node 版本变化中性，Git 级别与摘要变差
    assert.ok(
      pair.entries.some((entry) => entry.label === 'Git 级别' && entry.direction === 'worse')
    )

    // 与当前实时环境对比：调用注入的采集
    const live = await diffSnapshot(file, { beforeId: older.id }, async () =>
      snapshotData(3000, {
        globalPackages: [{ name: 'pnpm', version: '10.0.0' }]
      })
    )
    assert.equal(live.current, null)
    assert.equal(live.currentAt, 3000)
    assert.equal(live.summary.worse, 0)
    assert.ok(live.entries.some((entry) => entry.label === 'pnpm' && entry.after === '10.0.0'))

    const failCollect = async (): Promise<HealthSnapshotData> => snapshotData(9999)
    await assert.rejects(() => diffSnapshot(file, {}, failCollect), /缺少基准快照/)
    await assert.rejects(
      () => diffSnapshot(file, { beforeId: 'nope' }, failCollect),
      /基准快照不存在/
    )
    await assert.rejects(
      () => diffSnapshot(file, { beforeId: older.id, afterId: 'nope' }, failCollect),
      /对比快照不存在/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
