import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyDesktop,
  desktopOverview,
  planDesktop,
  scanDesktop,
  undoDesktop
} from '../../src/main/desktop.ts'
import { DEFAULT_RULES } from '../../src/shared/desktop-organize.ts'

function setup(): { root: string; desktop: string; log: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'toolset-desktop-'))
  const desktop = join(root, 'Desktop')
  mkdirSync(desktop)
  return {
    root,
    desktop,
    log: join(root, 'organize-log.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('scanDesktop：分类、跳过隐藏/系统文件，文件夹与快捷方式不可整理', async () => {
  const ctx = setup()
  try {
    writeFileSync(join(ctx.desktop, 'photo.PNG'), 'img')
    writeFileSync(join(ctx.desktop, 'report.pdf'), 'doc')
    writeFileSync(join(ctx.desktop, 'app.lnk'), 'lnk')
    writeFileSync(join(ctx.desktop, 'desktop.ini'), 'ini')
    writeFileSync(join(ctx.desktop, '.hidden.txt'), 'hidden')
    mkdirSync(join(ctx.desktop, '项目'))

    const items = await scanDesktop(ctx.desktop)
    assert.deepEqual(
      items.map((item) => item.name),
      ['项目', 'app.lnk', 'photo.PNG', 'report.pdf']
    )
    assert.equal(items[0]!.category, 'folder')
    assert.equal(items[0]!.movable, false)
    assert.equal(items[1]!.category, 'shortcut')
    assert.equal(items[1]!.movable, false)
    assert.equal(items[2]!.category, 'image')
    assert.equal(items[2]!.movable, true)
    assert.equal(items[3]!.category, 'document')

    await assert.rejects(() => scanDesktop(join(ctx.root, 'nope')), /桌面目录不存在/)
    await assert.rejects(() => scanDesktop(join(ctx.desktop, 'photo.PNG')), /不是文件夹/)
  } finally {
    ctx.cleanup()
  }
})

test('planDesktop：预览只读；移动目标落在 整理/<类别>，跳过项有原因', async () => {
  const ctx = setup()
  try {
    writeFileSync(join(ctx.desktop, '看板.png'), 'a')
    writeFileSync(join(ctx.desktop, '报告.pdf'), 'b')
    writeFileSync(join(ctx.desktop, '资料.zip'), 'c')
    writeFileSync(join(ctx.desktop, '安装包.exe'), 'd')
    writeFileSync(join(ctx.desktop, '视频.mp4'), 'e')
    writeFileSync(join(ctx.desktop, 'readme'), 'f')
    writeFileSync(join(ctx.desktop, 'app.lnk'), 'g')
    mkdirSync(join(ctx.desktop, '文件夹'))

    const plan = await planDesktop(ctx.desktop)
    assert.equal(plan.moves.length, 6)
    assert.ok(plan.moves.some((move) => move.to.endsWith(join('整理', '图片', '看板.png'))))
    assert.ok(plan.moves.some((move) => move.to.endsWith(join('整理', '文档', '报告.pdf'))))
    assert.ok(plan.moves.some((move) => move.to.endsWith(join('整理', '压缩包', '资料.zip'))))
    assert.ok(plan.moves.some((move) => move.to.endsWith(join('整理', '安装包', '安装包.exe'))))
    assert.ok(plan.moves.some((move) => move.to.endsWith(join('整理', '音视频', '视频.mp4'))))
    assert.ok(plan.moves.some((move) => move.to.endsWith(join('整理', '其他', 'readme'))))
    assert.deepEqual(plan.skipped.map((item) => item.name).sort(), ['app.lnk', '文件夹'].sort())
    // 预览不落盘
    assert.equal(existsSync(join(ctx.desktop, '整理')), false)
    assert.equal(existsSync(join(ctx.desktop, '看板.png')), true)
  } finally {
    ctx.cleanup()
  }
})

test('applyDesktop：移动、防覆盖自动加 (2)、日志与撤销', async () => {
  const ctx = setup()
  try {
    writeFileSync(join(ctx.desktop, 'a.png'), 'new-a')
    writeFileSync(join(ctx.desktop, 'b.txt'), 'new-b')
    mkdirSync(join(ctx.desktop, '整理', '图片'), { recursive: true })
    writeFileSync(join(ctx.desktop, '整理', '图片', 'a.png'), 'old-a')

    const overviewBefore = await desktopOverview(ctx.desktop, ctx.log)
    // 桌面上已有「整理」目录（文件夹，不计入可整理）
    assert.equal(overviewBefore.total, 3)
    assert.equal(overviewBefore.movable, 2)
    assert.deepEqual(overviewBefore.runs, [])

    const applied = await applyDesktop(ctx.desktop, ctx.log)
    assert.equal(applied.moved, 2)
    assert.deepEqual(applied.failed, [])
    assert.equal(existsSync(join(ctx.desktop, 'a.png')), false)
    assert.equal(existsSync(join(ctx.desktop, 'b.txt')), false)
    // 已有同名文件不被覆盖，新文件变成 a (2).png
    assert.equal(readFileSync(join(ctx.desktop, '整理', '图片', 'a.png'), 'utf8'), 'old-a')
    assert.equal(readFileSync(join(ctx.desktop, '整理', '图片', 'a (2).png'), 'utf8'), 'new-a')
    assert.equal(readFileSync(join(ctx.desktop, '整理', '文档', 'b.txt'), 'utf8'), 'new-b')

    const overviewAfter = await desktopOverview(ctx.desktop, ctx.log)
    assert.equal(overviewAfter.movable, 0)
    assert.equal(overviewAfter.runs.length, 1)
    assert.equal(overviewAfter.runs[0]?.count, 2)

    const again = await applyDesktop(ctx.desktop, ctx.log)
    assert.equal(again.moved, 0)

    const undone = await undoDesktop(ctx.desktop, ctx.log)
    assert.equal(undone.restored, 2)
    assert.deepEqual(undone.skipped, [])
    assert.equal(readFileSync(join(ctx.desktop, 'a.png'), 'utf8'), 'new-a')
    assert.equal(readFileSync(join(ctx.desktop, 'b.txt'), 'utf8'), 'new-b')
    // 原本就在整理目录里的同名文件保持不动
    assert.equal(readFileSync(join(ctx.desktop, '整理', '图片', 'a.png'), 'utf8'), 'old-a')
    assert.deepEqual((await desktopOverview(ctx.desktop, ctx.log)).runs, [])
    await assert.rejects(() => undoDesktop(ctx.desktop, ctx.log), /没有可撤销的整理记录/)
  } finally {
    ctx.cleanup()
  }
})

test('undoDesktop：原位被占用时跳过并列出；整理根目录被同名文件占用时报错', async () => {
  const ctx = setup()
  try {
    writeFileSync(join(ctx.desktop, 'a.png'), 'a')
    writeFileSync(join(ctx.desktop, 'b.txt'), 'b')
    await applyDesktop(ctx.desktop, ctx.log)
    writeFileSync(join(ctx.desktop, 'a.png'), 'blocker')
    const undone = await undoDesktop(ctx.desktop, ctx.log)
    assert.equal(undone.restored, 1)
    assert.deepEqual(
      undone.skipped.map((item) => `${item.name}:${item.reason}`),
      ['a.png:原位已被占用']
    )
    assert.equal(existsSync(join(ctx.desktop, 'b.txt')), true)
    assert.equal(existsSync(join(ctx.desktop, '整理', '图片', 'a.png')), true)
  } finally {
    ctx.cleanup()
  }

  const blocked = setup()
  try {
    writeFileSync(join(blocked.desktop, '整理'), 'not-a-dir')
    writeFileSync(join(blocked.desktop, 'a.png'), 'a')
    await assert.rejects(() => applyDesktop(blocked.desktop, blocked.log), /整理目录被同名文件占用/)
  } finally {
    blocked.cleanup()
  }
})

test('自定义整理目录与分类规则：预览/移动/撤销都按配置走', async () => {
  const ctx = setup()
  try {
    const out = join(ctx.root, 'Out')
    mkdirSync(out)
    const config = {
      targetDir: out,
      rules: { ...DEFAULT_RULES, image: ['psd'] }
    }
    writeFileSync(join(ctx.desktop, 'cover.PSD'), 'psd')
    writeFileSync(join(ctx.desktop, 'note.txt'), 'txt')

    const overview = await desktopOverview(ctx.desktop, ctx.log, config)
    assert.equal(overview.organizeRoot, out)
    assert.equal(overview.movable, 2)

    const plan = await planDesktop(ctx.desktop, config)
    assert.ok(plan.moves.some((move) => move.to === join(out, '图片', 'cover.PSD')))
    assert.ok(plan.moves.some((move) => move.to === join(out, '文档', 'note.txt')))
    // 默认目录不会被创建
    assert.equal(existsSync(join(ctx.desktop, '整理')), false)

    const applied = await applyDesktop(ctx.desktop, ctx.log, config)
    assert.equal(applied.moved, 2)
    assert.equal(existsSync(join(out, '图片', 'cover.PSD')), true)
    assert.equal(existsSync(join(out, '文档', 'note.txt')), true)

    const undone = await undoDesktop(ctx.desktop, ctx.log)
    assert.equal(undone.restored, 2)
    assert.equal(existsSync(join(ctx.desktop, 'cover.PSD')), true)
    assert.equal(existsSync(join(ctx.desktop, 'note.txt')), true)
  } finally {
    ctx.cleanup()
  }
})

test('整理记录：新→旧排列，可连续逐次撤销', async () => {
  const ctx = setup()
  try {
    writeFileSync(join(ctx.desktop, 'a.png'), 'a')
    await applyDesktop(ctx.desktop, ctx.log)
    writeFileSync(join(ctx.desktop, 'b.txt'), 'b')
    await applyDesktop(ctx.desktop, ctx.log)

    const overview = await desktopOverview(ctx.desktop, ctx.log)
    assert.equal(overview.runs.length, 2)
    // 最新的 b.txt 在前，较早的 a.png 在后
    assert.equal(overview.runs[0]!.count, 1)
    assert.equal(overview.runs[1]!.count, 1)
    assert.ok(overview.runs[0]!.at >= overview.runs[1]!.at)

    const firstUndo = await undoDesktop(ctx.desktop, ctx.log)
    assert.equal(firstUndo.restored, 1)
    assert.equal(existsSync(join(ctx.desktop, 'b.txt')), true)
    assert.equal(existsSync(join(ctx.desktop, 'a.png')), false)
    assert.equal((await desktopOverview(ctx.desktop, ctx.log)).runs.length, 1)

    const secondUndo = await undoDesktop(ctx.desktop, ctx.log)
    assert.equal(secondUndo.restored, 1)
    assert.equal(existsSync(join(ctx.desktop, 'a.png')), true)
    assert.deepEqual((await desktopOverview(ctx.desktop, ctx.log)).runs, [])
  } finally {
    ctx.cleanup()
  }
})
