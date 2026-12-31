import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, writeConfig } from '../../src/main/desktop-config.ts'
import { DEFAULT_RULES } from '../../src/shared/desktop-organize.ts'

function setup(): { root: string; desktop: string; file: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'toolset-desktop-config-'))
  const desktop = join(root, 'Desktop')
  mkdirSync(desktop)
  return {
    root,
    desktop,
    file: join(root, 'desktop-organize-config.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('桌面整理配置：缺省与脏数据兜底，旧配置里多余的仓库字段被忽略', async () => {
  const ctx = setup()
  try {
    const missing = await readConfig(ctx.file)
    assert.equal(missing.targetDir, null)

    writeFileSync(
      ctx.file,
      JSON.stringify({
        targetDir: 'relative\\dir',
        boxStoreDir: 'C:\\old-store',
        rules: DEFAULT_RULES
      }),
      'utf8'
    )
    const dirty = await readConfig(ctx.file)
    assert.equal(dirty.targetDir, null)
    assert.equal('boxStoreDir' in dirty, false)
  } finally {
    ctx.cleanup()
  }
})

test('桌面整理配置：保存整理目录并拒绝非法路径', async () => {
  const ctx = setup()
  try {
    const target = join(ctx.root, '整理目录')
    mkdirSync(target)
    const saved = await writeConfig(
      ctx.file,
      { targetDir: target, rules: DEFAULT_RULES },
      ctx.desktop
    )
    assert.equal(saved.targetDir, target)

    const loaded = await readConfig(ctx.file)
    assert.equal(loaded.targetDir, target)

    await assert.rejects(
      () =>
        writeConfig(ctx.file, { targetDir: 'relative\\dir', rules: DEFAULT_RULES }, ctx.desktop),
      /整理目录必须是绝对路径/
    )
    await assert.rejects(
      () => writeConfig(ctx.file, { targetDir: ctx.desktop, rules: DEFAULT_RULES }, ctx.desktop),
      /整理目录不能是桌面本身/
    )
    const blocked = join(ctx.root, 'blocked')
    writeFileSync(blocked, 'x')
    await assert.rejects(
      () => writeConfig(ctx.file, { targetDir: blocked, rules: DEFAULT_RULES }, ctx.desktop),
      /整理目录被同名文件占用/
    )

    const reset = await writeConfig(
      ctx.file,
      { targetDir: null, rules: DEFAULT_RULES },
      ctx.desktop
    )
    assert.equal(reset.targetDir, null)
  } finally {
    ctx.cleanup()
  }
})
