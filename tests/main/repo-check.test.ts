/**
 * 仓库就绪检查的测试。
 *
 * 两条主线：
 *   - 纯函数（版本范围、.env 键差异）单独测，不碰磁盘
 *   - checkRepo 用临时目录造真实结构，验证每条检查项的判定
 *
 * 重点是「不误报」：读不到的东西要降级成 warn/skip，不能报成 fail。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkRepo,
  diffEnvKeys,
  satisfiesNode,
  EMPTY_CONTEXT,
  type RepoContext
} from '../../src/main/repo-check.ts'

/* ---------- 纯函数 ---------- */

test('纯大版本写法', () => {
  assert.equal(satisfiesNode('20', '20.11.0'), true)
  assert.equal(satisfiesNode('20', '22.1.0'), false)
  assert.equal(satisfiesNode('20.x', '20.1.2'), true)
  assert.equal(satisfiesNode('20.*', '21.0.0'), false)
})

test('>= 与 <= 比较大版本', () => {
  assert.equal(satisfiesNode('>=20', '24.9.0'), true)
  assert.equal(satisfiesNode('>=20', '18.20.8'), false)
  assert.equal(satisfiesNode('<=22', '24.9.0'), false)
})

test('^ 允许同大版本的更高小版本', () => {
  assert.equal(satisfiesNode('^20.11.0', '20.12.0'), true)
  assert.equal(satisfiesNode('^20.11.0', '21.0.0'), false)
})

test('多段 || 任意一段满足即可', () => {
  assert.equal(satisfiesNode('20 || 22', '22.5.0'), true)
  assert.equal(satisfiesNode('20 || 22', '24.9.0'), false)
})

test('认不出的写法返回 null，不猜', () => {
  assert.equal(satisfiesNode('lts', '24.9.0'), null)
  assert.equal(satisfiesNode('', '24.9.0'), null)
  assert.equal(satisfiesNode('workspace:*', '24.9.0'), null)
})

test('.env 键差异只比键名', () => {
  const example = ['# 注释', 'API_URL=', 'TOKEN=xxx', 'export PORT=3000'].join('\n')
  const actual = ['API_URL=http://local', 'PORT=5173'].join('\n')

  const { missing, extra } = diffEnvKeys(example, actual)
  assert.deepEqual(missing, ['TOKEN'])
  assert.deepEqual(extra, [])
})

test('.env 有额外键时也报出来', () => {
  const { missing, extra } = diffEnvKeys('A=1\n', 'A=1\nB=2\n')
  assert.deepEqual(missing, [])
  assert.deepEqual(extra, ['B'])
})

/* ---------- 真实目录 ---------- */

/** 造一个临时项目目录。返回路径与清理函数。 */
async function fixture(
  files: Record<string, string>
): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'toolset-check-'))
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, content, 'utf8')
  }
  return { dir, done: () => rm(dir, { recursive: true, force: true }) }
}

function context(overrides: Partial<RepoContext> = {}): RepoContext {
  return { ...EMPTY_CONTEXT, nodeVersion: '24.9.0', ...overrides }
}

test('Node 版本不满足时是 fail', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x', engines: { node: '>=20 <22' } }),
    'node_modules/.keep': ''
  })
  try {
    const items = await checkRepo(dir, context())
    const node = items.find((item) => item.id === 'node')!
    assert.equal(node.level, 'fail')
    assert.match(node.detail, /24\.9\.0/)
  } finally {
    await done()
  }
})

test('.nvmrc 写具体版本时按大版本比对', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    '.nvmrc': '24',
    'node_modules/.keep': ''
  })
  try {
    const items = await checkRepo(dir, context())
    assert.equal(items.find((item) => item.id === 'node')!.level, 'ok')
  } finally {
    await done()
  }
})

test('没装依赖时是 fail', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'package-lock.json': '{}'
  })
  try {
    const items = await checkRepo(dir, context())
    assert.equal(items.find((item) => item.id === 'deps')!.level, 'fail')
  } finally {
    await done()
  }
})

test('没有 .env 但有 .env.example 时是 fail，并列出缺的键', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'node_modules/.keep': '',
    '.env.example': 'A=1\nB=2\n'
  })
  try {
    const items = await checkRepo(dir, context())
    const env = items.find((item) => item.id === 'env')!
    assert.equal(env.level, 'fail')
    assert.match(env.detail, /2 个键/)
  } finally {
    await done()
  }
})

test('.env 缺键时是 warn，缺几个报几个', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'node_modules/.keep': '',
    '.env.example': 'A=1\nB=2\nC=3\n',
    '.env': 'A=1\n'
  })
  try {
    const items = await checkRepo(dir, context())
    const env = items.find((item) => item.id === 'env')!
    assert.equal(env.level, 'warn')
    assert.match(env.detail, /B/)
    assert.match(env.detail, /C/)
  } finally {
    await done()
  }
})

test('同时有两个 lockfile 时提醒', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'node_modules/.keep': '',
    'package-lock.json': '{}',
    'pnpm-lock.yaml': ''
  })
  try {
    const items = await checkRepo(dir, context())
    const manager = items.find((item) => item.id === 'manager')!
    assert.equal(manager.level, 'warn')
    assert.match(manager.detail, /package-lock\.json/)
  } finally {
    await done()
  }
})

test('packageManager 与 lockfile 不一致时提醒', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x', packageManager: 'pnpm@9.0.0' }),
    'node_modules/.keep': '',
    'package-lock.json': '{}'
  })
  try {
    const items = await checkRepo(dir, context({ managerVersions: { npm: '10.0.0' } }))
    const manager = items.find((item) => item.id === 'manager')!
    assert.equal(manager.level, 'warn')
    assert.match(manager.detail, /pnpm/)
  } finally {
    await done()
  }
})

test('不是 git 仓库时 git 检查项是 ok 而不是失败', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'node_modules/.keep': ''
  })
  try {
    const items = await checkRepo(dir, context())
    assert.equal(items.find((item) => item.id === 'git')!.level, 'ok')
  } finally {
    await done()
  }
})

test('有未推送提交时是 warn', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'node_modules/.keep': '',
    '.git/HEAD': 'ref: refs/heads/main\n'
  })
  try {
    const items = await checkRepo(dir, context({ aheadCount: 3, stashCount: 1 }))
    const git = items.find((item) => item.id === 'git')!
    assert.equal(git.level, 'warn')
    assert.match(git.detail, /3 个提交未推送/)
    assert.match(git.detail, /1 条 stash/)
  } finally {
    await done()
  }
})

test('读不到 Node 版本时降级成 warn，不报 fail', async () => {
  const { dir, done } = await fixture({
    'package.json': JSON.stringify({ name: 'x' }),
    'node_modules/.keep': ''
  })
  try {
    const items = await checkRepo(dir, { ...EMPTY_CONTEXT })
    assert.equal(items.find((item) => item.id === 'node')!.level, 'warn')
  } finally {
    await done()
  }
})
