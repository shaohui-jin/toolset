import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDirectory, moveBackToDir, moveIntoDir } from '../../src/main/desktop-box-store.ts'

function setup(): {
  root: string
  desktop: string
  partitionDir: string
  cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), 'toolset-box-store-'))
  const desktop = join(root, 'Desktop')
  mkdirSync(desktop)
  return {
    root,
    desktop,
    partitionDir: join(root, 'Desktop', '整理', '常用'),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('收纳目录：移入普通文件与文件夹，同名自动编号且原位置消失', async () => {
  const ctx = setup()
  try {
    const doc = join(ctx.desktop, '报告.txt')
    writeFileSync(doc, 'v1')
    const folder = join(ctx.desktop, '项目')
    mkdirSync(folder)
    writeFileSync(join(folder, 'a.md'), 'a')

    const movedDoc = await moveIntoDir(doc, ctx.partitionDir)
    assert.equal(movedDoc, join(ctx.partitionDir, '报告.txt'))
    assert.equal(existsSync(doc), false)
    assert.equal(readFileSync(movedDoc, 'utf8'), 'v1')

    const movedFolder = await moveIntoDir(folder, ctx.partitionDir)
    assert.equal(movedFolder, join(ctx.partitionDir, '项目'))
    assert.equal(existsSync(join(movedFolder, 'a.md')), true)
    assert.equal(existsSync(folder), false)

    writeFileSync(doc, 'v2')
    const second = await moveIntoDir(doc, ctx.partitionDir)
    assert.equal(second, join(ctx.partitionDir, '报告 (2).txt'))
    assert.equal(readFileSync(second, 'utf8'), 'v2')
  } finally {
    ctx.cleanup()
  }
})

test('收纳目录：目录被同名文件占用时拒绝移入', async () => {
  const ctx = setup()
  try {
    const blocked = join(ctx.root, 'blocked')
    writeFileSync(blocked, 'occupied')
    await assert.rejects(() => ensureDirectory(blocked), /收纳目录被同名文件占用/)
    const doc = join(ctx.desktop, 'a.txt')
    writeFileSync(doc, 'a')
    await assert.rejects(() => moveIntoDir(doc, blocked), /收纳目录被同名文件占用/)
    assert.equal(existsSync(doc), true)
  } finally {
    ctx.cleanup()
  }
})

test('收纳目录：移回原目录遇同名自动编号，原目录不存在退回兜底', async () => {
  const ctx = setup()
  try {
    const doc = join(ctx.desktop, 'note.txt')
    writeFileSync(doc, 'n')
    const stored = await moveIntoDir(doc, ctx.partitionDir)

    // 原位置又被同名占了 → 回桌面自动编号
    writeFileSync(doc, 'new')
    const back = await moveBackToDir(stored, ctx.desktop, ctx.desktop)
    assert.equal(back, join(ctx.desktop, 'note (2).txt'))
    assert.equal(readFileSync(back, 'utf8'), 'n')
    assert.equal(readFileSync(doc, 'utf8'), 'new')

    // 来源目录已不存在 → 退回兜底目录（桌面）
    const doc2 = join(ctx.desktop, 'b.txt')
    writeFileSync(doc2, 'b')
    const stored2 = await moveIntoDir(doc2, ctx.partitionDir)
    const back2 = await moveBackToDir(stored2, join(ctx.root, 'Gone'), ctx.desktop)
    assert.equal(back2, join(ctx.desktop, 'b.txt'))
    assert.equal(readFileSync(back2, 'utf8'), 'b')

    // 原目录与兜底都不存在 → 报错且实物仍留在收纳目录
    const storedFile = join(ctx.partitionDir, 'c.txt')
    writeFileSync(storedFile, 'c')
    await assert.rejects(
      () => moveBackToDir(storedFile, join(ctx.root, 'no1'), join(ctx.root, 'no2')),
      /原目录不存在/
    )
    assert.equal(existsSync(storedFile), true)
  } finally {
    ctx.cleanup()
  }
})
