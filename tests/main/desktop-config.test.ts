import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readConfig, writeConfig } from '../../src/main/desktop-config.ts'
import { DEFAULT_RULES, normalizeDesktopRules } from '../../src/shared/desktop-organize.ts'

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

test('整理配置：缺失或损坏时回退默认', async () => {
  const ctx = setup()
  try {
    const missing = await readConfig(ctx.file)
    assert.equal(missing.targetDir, null)
    assert.deepEqual(missing.rules, DEFAULT_RULES)

    writeFileSync(ctx.file, '{bad json', 'utf8')
    const broken = await readConfig(ctx.file)
    assert.equal(broken.targetDir, null)
    assert.deepEqual(broken.rules, DEFAULT_RULES)
  } finally {
    ctx.cleanup()
  }
})

test('整理配置：保存自定义规则并归一化', async () => {
  const ctx = setup()
  try {
    const saved = await writeConfig(
      ctx.file,
      { targetDir: null, rules: { image: ['.PSD', 'psd'], document: [] } },
      ctx.desktop
    )
    assert.equal(saved.targetDir, null)
    assert.deepEqual(saved.rules.image, ['psd'])
    assert.deepEqual(saved.rules.document, DEFAULT_RULES.document)
    assert.deepEqual(await readConfig(ctx.file), saved)
  } finally {
    ctx.cleanup()
  }
})

test('整理配置：targetDir 必须绝对路径、不能是桌面本身、被文件占用时报错', async () => {
  const ctx = setup()
  try {
    await assert.rejects(
      () =>
        writeConfig(
          ctx.file,
          { targetDir: 'relative\\dir', rules: normalizeDesktopRules(null) },
          ctx.desktop
        ),
      /必须是绝对路径/
    )
    await assert.rejects(
      () => writeConfig(ctx.file, { targetDir: ctx.desktop, rules: {} }, ctx.desktop),
      /不能是桌面本身/
    )

    const blocker = join(ctx.root, 'blocked')
    writeFileSync(blocker, 'not a dir')
    await assert.rejects(
      () => writeConfig(ctx.file, { targetDir: blocker, rules: {} }, ctx.desktop),
      /被同名文件占用/
    )

    const out = join(ctx.root, 'Out')
    mkdirSync(out)
    const saved = await writeConfig(ctx.file, { targetDir: out, rules: {} }, ctx.desktop)
    assert.equal(saved.targetDir, resolve(out))
    assert.equal((await readConfig(ctx.file)).targetDir, resolve(out))
  } finally {
    ctx.cleanup()
  }
})
