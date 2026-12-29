import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseList, resolveCurrentVersion } from './nvm.ts'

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
