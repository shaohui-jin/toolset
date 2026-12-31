import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archiveEntryExtension, archiveViewKind } from '../../src/shared/archive-view.ts'

test('archiveEntryExtension：取小写扩展名，兼容反斜杠与无扩展名', () => {
  assert.equal(archiveEntryExtension('BOOT-INF/classes/application.yml'), 'yml')
  assert.equal(archiveEntryExtension('a\\b\\Config.JSON'), 'json')
  assert.equal(archiveEntryExtension('dir/Makefile'), '')
  assert.equal(archiveEntryExtension('.gitignore'), '')
  assert.equal(archiveEntryExtension('trailing.'), '')
})

test('archiveViewKind：图片 / 文本 / 二进制分流', () => {
  assert.equal(archiveViewKind('images/logo.PNG'), 'image')
  assert.equal(archiveViewKind('icon.jpg'), 'image')
  assert.equal(archiveViewKind('a/b.webp'), 'image')

  assert.equal(archiveViewKind('BOOT-INF/classes/application.yml'), 'text')
  assert.equal(archiveViewKind('BOOT-INF/classes/application.properties'), 'text')
  assert.equal(archiveViewKind('data/config.json'), 'text')
  assert.equal(archiveViewKind('data/table.csv'), 'text')
  assert.equal(archiveViewKind('web.xml'), 'text')
  assert.equal(archiveViewKind('META-INF/MANIFEST.MF'), 'text')
  assert.equal(archiveViewKind('LICENSE'), 'text')

  assert.equal(archiveViewKind('BOOT-INF/lib/spring.jar'), 'binary')
  assert.equal(archiveViewKind('BOOT-INF/classes/com/App.class'), 'binary')
  assert.equal(archiveViewKind('native/app.dll'), 'binary')
  assert.equal(archiveViewKind('docs/manual.pdf'), 'binary')
  assert.equal(archiveViewKind('fonts/icon.woff2'), 'binary')
  assert.equal(archiveViewKind('media/demo.mp4'), 'binary')
  assert.equal(archiveViewKind('db/local.sqlite'), 'binary')
})
