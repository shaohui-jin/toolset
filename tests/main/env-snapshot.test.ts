import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  formatSnapshot,
  redactProxyUrl,
  type SnapshotData
} from '../../src/main/env-snapshot-format.ts'

const BASE: SnapshotData = {
  generatedAt: new Date(2026, 11, 29, 15, 30).getTime(),
  os: 'Windows 10.0.26100 (x64)',
  nodeCurrent: '24.9.0',
  nodeInstalled: ['24.9.0', '22.11.0'],
  nodeMirror: 'https://npmmirror.com/mirrors/node/',
  gitVersion: 'git version 2.45.1.windows.1',
  proxy: {
    system: 'http://user:secret@127.0.0.1:7890',
    git: 'http://127.0.0.1:7890',
    npm: '',
    registry: 'https://registry.npmmirror.com/'
  },
  path: {
    entries: [
      { path: 'C:/nodejs', exists: true, duplicate: false },
      { path: 'C:/old', exists: false, duplicate: false }
    ],
    commands: [
      { name: 'node', matches: ['C:/nodejs/node.exe', 'C:/other/node.exe'] },
      { name: 'git', matches: ['C:/Git/git.exe'] }
    ],
    error: null
  },
  globalPackages: [{ name: 'pnpm', version: '9.0.0' }],
  report: {
    checkedAt: 1,
    counts: { ok: 6, warn: 1, error: 0, unknown: 1 },
    items: [
      {
        id: 'git',
        title: 'Git',
        level: 'ok',
        summary: '已安装 Git',
        detail: '',
        toolId: 'node',
        toolParams: null,
        command: null
      },
      {
        id: 'path',
        title: 'PATH 环境变量',
        level: 'warn',
        summary: 'PATH 需留意：1 个失效目录',
        detail: '',
        toolId: null,
        toolParams: null,
        command: null
      }
    ]
  }
}

test('代理地址打码，不把账号密码写进快照', () => {
  assert.equal(redactProxyUrl('http://user:secret@127.0.0.1:7890'), 'http://***@127.0.0.1:7890')
  assert.equal(redactProxyUrl('socks5://abc@host:1080'), 'socks5://***@host:1080')
  assert.equal(redactProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(redactProxyUrl(''), '')
})

test('快照 Markdown：包含系统、运行时、全局包、脱敏代理、PATH 与体检摘要', () => {
  const md = formatSnapshot(BASE)
  assert.match(md, /^# 开发环境快照/)
  assert.match(md, /生成时间：2026-12-29 15:30/)
  assert.match(md, /Windows 10\.0\.26100 \(x64\)/)
  assert.match(md, /Node 当前版本：24\.9\.0/)
  assert.match(md, /已安装的 Node：24\.9\.0、22\.11\.0/)
  assert.match(md, /Git：git version 2\.45\.1/)
  assert.match(md, /pnpm@9\.0\.0/)
  assert.match(md, /系统代理：http:\/\/\*\*\*@127\.0\.0\.1:7890/)
  assert.doesNotMatch(md, /secret/)
  assert.match(md, /npm 代理：未设置/)
  assert.match(md, /npm 源：https:\/\/registry\.npmmirror\.com\//)
  assert.match(md, /目录数：2（失效 1，重复 0）/)
  assert.match(md, /失效目录：C:\/old/)
  assert.match(md, /node → C:\/nodejs\/node\.exe（共 2 处，生效第一个/)
  assert.match(md, /\[警告\] PATH 环境变量：PATH 需留意：1 个失效目录/)
  assert.doesNotMatch(md, /\[通过\] Git/)
})

test('快照 Markdown：数据缺失时明确写未读取，不抛错', () => {
  const md = formatSnapshot({
    generatedAt: Date.now(),
    os: 'Windows',
    nodeCurrent: null,
    nodeInstalled: [],
    nodeMirror: null,
    gitVersion: null,
    proxy: null,
    path: { entries: [], commands: [], error: '读取 PATH 超时' },
    globalPackages: [],
    report: null
  })
  assert.match(md, /Node 当前版本：未安装 \/ 未检测到 nvm/)
  assert.match(md, /全局 npm 包（当前 Node）：无 \/ 未读取/)
  assert.match(md, /未能读取代理配置/)
  assert.match(md, /未能读取 PATH：读取 PATH 超时/)
  assert.match(md, /体检摘要\n- 未执行体检/)
})
