import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertPackageName,
  assertRemovablePackage,
  parseList,
  readGlobalPackages,
  resolveCurrentVersion,
  versionDirOf
} from '../../src/main/nvm.ts'

test('解析 nvm list：星号行是当前版本', () => {
  const installed = parseList(
    '  * 22.20.0 (Currently using 64-bit executable)\r\n    20.19.5\r\n    18.20.8\r\n'
  )
  assert.deepEqual(installed, [
    { version: '22.20.0', current: true },
    { version: '20.19.5', current: false },
    { version: '18.20.8', current: false }
  ])
})

test('星号缺失时按软链接目标目录判断当前版本', () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-nvm-'))
  try {
    mkdirSync(join(root, 'v24.9.0'))
    const link = join(root, 'nodejs')
    symlinkSync(join(root, 'v24.9.0'), link, 'junction')

    const installed = parseList('    26.15.0\n    24.9.0\n')
    assert.equal(resolveCurrentVersion(link, installed), '24.9.0')
    // 没有软链接、也没有星号时保持未知
    assert.equal(resolveCurrentVersion(null, installed), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('软链接指向未安装的版本时不误报', () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-nvm-'))
  try {
    mkdirSync(join(root, 'v16.0.0'))
    const link = join(root, 'nodejs')
    symlinkSync(join(root, 'v16.0.0'), link, 'junction')

    const installed = parseList('    24.9.0\n')
    assert.equal(resolveCurrentVersion(link, installed), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function writeManifest(dir: string, data: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(data), 'utf8')
}

test('读取全局包：普通包、scoped 包、跳过点目录与坏 manifest、按名字排序', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-nvm-pkg-'))
  try {
    const versionDir = join(root, 'v24.9.0')
    const modules = join(versionDir, 'node_modules')
    writeManifest(join(modules, 'npm'), {
      name: 'npm',
      version: '11.6.0',
      description: 'pkg manager'
    })
    writeManifest(join(modules, 'corepack'), { name: 'corepack', version: '0.33.0' })
    writeManifest(join(modules, 'pnpm'), {
      name: 'pnpm',
      version: '10.0.0',
      description: 'fast package manager'
    })
    writeManifest(join(modules, '@scope', 'demo'), {
      name: '@scope/demo',
      version: '1.2.3',
      description: 'scoped'
    })
    // 缺少 name 时回退目录名
    writeManifest(join(modules, 'nameless'), { version: '0.1.0' })

    mkdirSync(join(modules, '.bin'), { recursive: true })
    writeFileSync(join(modules, '.bin', 'foo'), '', 'utf8')
    mkdirSync(join(modules, 'broken'), { recursive: true })
    writeFileSync(join(modules, 'broken', 'package.json'), '{not json', 'utf8')
    mkdirSync(join(modules, 'empty-dir'), { recursive: true })

    const packages = await readGlobalPackages(versionDir)
    assert.deepEqual(
      packages.map((item) => [item.name, item.version, item.description]),
      [
        ['@scope/demo', '1.2.3', 'scoped'],
        ['corepack', '0.33.0', ''],
        ['nameless', '0.1.0', ''],
        ['npm', '11.6.0', 'pkg manager'],
        ['pnpm', '10.0.0', 'fast package manager']
      ]
    )
    assert.equal(packages[0]?.manifest, join(modules, '@scope', 'demo', 'package.json'))
    assert.equal(packages[0]?.dir, join(modules, '@scope', 'demo'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没有 node_modules 时返回空列表', async () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-nvm-pkg-'))
  try {
    assert.deepEqual(await readGlobalPackages(join(root, 'v24.9.0')), [])
    mkdirSync(join(root, 'v24.9.0'))
    assert.deepEqual(await readGlobalPackages(join(root, 'v24.9.0')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('包名校验：拒绝空白、路径分隔符与非法字符', () => {
  assert.equal(assertPackageName('pnpm'), 'pnpm')
  assert.equal(
    assertPackageName('@shaohui_jin/git-cockpit-mcp-server'),
    '@shaohui_jin/git-cockpit-mcp-server'
  )
  for (const bad of [
    '',
    ' ',
    'foo bar',
    '../evil',
    'foo;rm',
    '@scope',
    '@scope/',
    '/foo',
    'a\\b'
  ]) {
    assert.throws(() => assertPackageName(bad), /包名无效/)
  }
})

test('卸载校验：内置包与不在列表里的包被拒绝', () => {
  const packages = [
    { name: 'npm', version: '11.0.0', description: '', dir: '', manifest: '' },
    { name: 'corepack', version: '0.33.0', description: '', dir: '', manifest: '' },
    { name: 'pnpm', version: '10.0.0', description: '', dir: '', manifest: '' }
  ]
  assert.equal(assertRemovablePackage('pnpm', packages), 'pnpm')
  assert.throws(() => assertRemovablePackage('npm', packages), /不能在这里卸载/)
  assert.throws(() => assertRemovablePackage('corepack', packages), /不能在这里卸载/)
  assert.throws(() => assertRemovablePackage('typescript', packages), /没有全局包 typescript/)
  assert.throws(() => assertRemovablePackage('npm', []), /不能在这里卸载/)
})

test('版本目录：非法版本号在找 nvm 之前就报错', () => {
  assert.throws(() => versionDirOf('lts'), /版本号无效/)
  assert.throws(() => versionDirOf('24.9'), /版本号无效/)
  assert.throws(() => versionDirOf(null), /版本号无效/)
})
