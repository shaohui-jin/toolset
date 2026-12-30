import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertExistingFile, assertFilePath } from '../../src/main/file-actions.ts'

test('路径校验拒绝空值、非字符串与相对路径', () => {
  for (const bad of ['', '   ', null, undefined, 123, 'relative\\file.txt']) {
    assert.throws(() => assertFilePath(bad), /文件路径无效/)
    assert.throws(() => assertExistingFile(bad), /文件路径无效/)
  }
})

test('打开与定位要求文件存在且不是目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-file-actions-'))
  try {
    const file = join(root, 'note.txt')
    writeFileSync(file, 'hello', 'utf8')

    assert.equal(assertExistingFile(file), file)
    assert.throws(() => assertExistingFile(join(root, 'missing.txt')), /文件不存在/)
    assert.throws(() => assertExistingFile(root), /目标不是文件/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('复制路径接受已失效的绝对路径，但不接受相对路径', () => {
  const ghost = join(tmpdir(), 'toolset-file-actions-ghost', 'gone.txt')
  assert.equal(assertFilePath(ghost), ghost)
  assert.throws(() => assertFilePath('gone.txt'), /文件路径无效/)
})

test('目录存在性检查不要求可写', () => {
  const root = mkdtempSync(join(tmpdir(), 'toolset-file-actions-'))
  try {
    mkdirSync(join(root, 'sub'))
    assert.throws(() => assertExistingFile(join(root, 'sub')), /目标不是文件/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
