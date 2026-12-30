import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_RULES,
  categoryOf,
  extensionOf,
  isIgnoredDesktopName,
  normalizeDesktopRules,
  planDesktopMoves,
  uniqueTargetName
} from '../../src/shared/desktop-organize.ts'

test('桌面分类：扩展名大小写不敏感，快捷方式与文件夹分开', () => {
  assert.equal(extensionOf('Photo.PNG'), 'png')
  assert.equal(extensionOf('readme'), '')
  assert.equal(extensionOf('.gitkeep'), '')

  assert.equal(categoryOf({ name: 'photo.PNG', isDir: false, ext: 'png' }), 'image')
  assert.equal(categoryOf({ name: 'report.pdf', isDir: false, ext: 'pdf' }), 'document')
  assert.equal(categoryOf({ name: 'a.zip', isDir: false, ext: 'zip' }), 'archive')
  assert.equal(categoryOf({ name: 'setup.exe', isDir: false, ext: 'exe' }), 'installer')
  assert.equal(categoryOf({ name: 'v.mp4', isDir: false, ext: 'mp4' }), 'media')
  assert.equal(categoryOf({ name: 'readme', isDir: false, ext: '' }), 'other')
  assert.equal(categoryOf({ name: 'a.xyz', isDir: false, ext: 'xyz' }), 'other')
  assert.equal(categoryOf({ name: 'app.lnk', isDir: false, ext: 'lnk' }), 'shortcut')
  assert.equal(categoryOf({ name: 'site.url', isDir: false, ext: 'url' }), 'shortcut')
  assert.equal(categoryOf({ name: '项目', isDir: true, ext: '' }), 'folder')

  assert.equal(isIgnoredDesktopName('desktop.ini'), true)
  assert.equal(isIgnoredDesktopName('Thumbs.DB'), true)
  assert.equal(isIgnoredDesktopName('.hidden'), true)
  assert.equal(isIgnoredDesktopName('photo.png'), false)
})

test('桌面重名：在扩展名前追加 (2)/(3)，不区分大小写', () => {
  assert.equal(uniqueTargetName('照片.png', new Set(['照片.png'])), '照片 (2).png')
  assert.equal(uniqueTargetName('照片.png', new Set(['照片.png', '照片 (2).png'])), '照片 (3).png')
  assert.equal(uniqueTargetName('readme', new Set(['readme'])), 'readme (2)')
  assert.equal(uniqueTargetName('PHOTO.PNG', new Set(['photo.png'])), 'PHOTO (2).PNG')
  assert.equal(uniqueTargetName('fresh.png', new Set(['other.png'])), 'fresh.png')
})

test('桌面移动计划：只规划散落文件，跳过文件夹/快捷方式/隐藏文件', () => {
  const entries = [
    { name: 'b.txt', isDir: false, ext: 'txt' },
    { name: 'a.png', isDir: false, ext: 'png' },
    { name: '资料.zip', isDir: false, ext: 'zip' }
  ]
  const planned = planDesktopMoves(
    [
      ...entries,
      { name: 'my folder', isDir: true, ext: '' },
      { name: 'app.lnk', isDir: false, ext: 'lnk' },
      { name: '.hidden.txt', isDir: false, ext: 'txt' }
    ],
    { image: ['a.png'] }
  )
  // 按分类顺序：image -> document -> archive
  assert.deepEqual(
    planned.moves.map((move) => `${move.name}->${move.targetName}`),
    ['a.png->a (2).png', 'b.txt->b.txt', '资料.zip->资料.zip']
  )
  assert.deepEqual(
    planned.skipped.map((item) => item.name).sort(),
    ['.hidden.txt', 'app.lnk', 'my folder'].sort()
  )
  assert.ok(planned.skipped.some((item) => item.reason === '文件夹不移动'))
  assert.ok(planned.skipped.some((item) => item.reason === '快捷方式不移动'))
  assert.ok(planned.skipped.some((item) => item.reason === '隐藏或系统文件'))
})

test('规则配置：自定义扩展名清洗、跨类别去重、空列表回退默认', () => {
  const rules = normalizeDesktopRules({
    image: ['.PSD', 'psd', 'png', 'bad ext', '???'],
    document: ['png', 'pdf'],
    archive: []
  })
  assert.deepEqual(rules.image, ['psd', 'png'])
  assert.deepEqual(rules.document, ['pdf'])
  assert.deepEqual(rules.archive, DEFAULT_RULES.archive)
  assert.deepEqual(rules.media, DEFAULT_RULES.media)
  assert.deepEqual(rules.installer, DEFAULT_RULES.installer)

  // 把 mp4 挪到图片后，音视频的默认回退里不应再包含 mp4
  const moved = normalizeDesktopRules({ image: ['png', 'mp4'] })
  assert.ok(moved.image.includes('mp4'))
  assert.equal(moved.media.includes('mp4'), false)

  assert.deepEqual(normalizeDesktopRules(null), DEFAULT_RULES)

  assert.equal(categoryOf({ name: 'a.psd', isDir: false, ext: 'psd' }, rules), 'image')
  assert.equal(categoryOf({ name: 'b.pdf', isDir: false, ext: 'pdf' }, rules), 'document')
  assert.equal(categoryOf({ name: 'c.png', isDir: false, ext: 'png' }, rules), 'image')
})

test('移动计划：自定义规则生效', () => {
  const rules = normalizeDesktopRules({ image: ['psd', 'png'] })
  const planned = planDesktopMoves(
    [
      { name: 'cover.PSD', isDir: false, ext: 'psd' },
      { name: 'note.txt', isDir: false, ext: 'txt' }
    ],
    {},
    rules
  )
  assert.deepEqual(
    planned.moves.map((move) => `${move.name}:${move.category}`),
    ['cover.PSD:image', 'note.txt:document']
  )
})
